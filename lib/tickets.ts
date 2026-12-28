import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { dropRecords, iso, ms, putRecords, readRecordFile, type RecordStore, type Row, writeRecordFile } from "./records";
import {
	canHaveAnotherOpen,
	canOpen,
	canWrite,
	expired,
	withReply,
	withStatus,
	type Refusal,
	type Ticket,
	type TicketCategory,
	type TicketMessage,
} from "./ticketPlan";

/**
 * Where help tickets are kept: the database's HelpTicket table, through
 * lib/records.ts, and data/tickets.json, a list keyed by ticket id, until the
 * files are left.
 */

let file = `${process.cwd()}/data/tickets.json`;
let loaded: Record<string, Ticket> | null = null;
let lost = false;

/** Read and write another file from now on, for tests. */
export function useTicketFile(path: string) {
	file = path;
	loaded = null;
	lost = false;
}

function all(): Record<string, Ticket> {
	if (!loaded) {
		const saved = readRecordFile<Record<string, Ticket>>(file);
		loaded = saved.value ?? {};
		lost = saved.lost;
	}
	return loaded;
}

const save = () => writeRecordFile(file, all());

/** Keep a ticket that is new or changed. */
function keep(ticket: Ticket) {
	all()[ticket.id] = ticket;
	save();
	putRecords("helpTicket", [toRow(ticket)], true);
}

const toRow = ({ createdAt, updatedAt, closedAt, ...rest }: Ticket): Row => ({
	...rest,
	createdAt: iso(createdAt),
	updatedAt: iso(updatedAt),
	closedAt: closedAt === null ? null : iso(closedAt),
});

const fromRow = ({ createdAt, updatedAt, closedAt, ...rest }: Row) =>
	({
		...rest,
		createdAt: ms(createdAt),
		updatedAt: ms(updatedAt),
		closedAt: closedAt === null ? null : ms(closedAt),
	}) as unknown as Ticket;

export const ticketRecords: RecordStore = {
	table: "helpTicket",
	rows: () => Object.values(all()).map(toRow),
	lost: () => (all(), lost),
	restore(rows) {
		lost = false;
		if (!rows.length) return;
		loaded = { ...Object.fromEntries(rows.map((row) => [row.id, fromRow(row)])), ...all() };
		save();
	},
	replace(rows) {
		loaded = Object.fromEntries(rows.map((row) => [row.id, fromRow(row)]));
	},
	removeFiles: () => rmSync(file, { force: true }),
};

const newId = () => randomBytes(6).toString("base64url");

export function ticketsOf(accountId: string): Ticket[] {
	return Object.values(all()).filter((t) => t.accountId === accountId);
}

export function allTickets(): Ticket[] {
	return Object.values(all());
}

export function ticket(id: string): Ticket | null {
	return Object.hasOwn(all(), id) ? all()[id] : null;
}

/** How many tickets wait on the team, for the Help tab's count. */
export function waitingCount(): number {
	return Object.values(all()).filter((t) => t.status === "open").length;
}

export function openTicket(
	owner: { accountId: string; displayName: string | null; discordId: string | null; discordName: string | null },
	input: { category: TicketCategory; subject: string; body: string },
	now = Date.now(),
): Ticket | Refusal {
	const refused = canOpen(ticketsOf(owner.accountId), now);
	if (refused) return refused;
	const ticket: Ticket = {
		id: newId(),
		...owner,
		category: input.category,
		subject: input.subject,
		status: "open",
		createdAt: now,
		updatedAt: now,
		closedAt: null,
		messages: [
			{ id: newId(), from: "user", accountId: owner.accountId, authorName: owner.displayName, body: input.body, at: now },
		],
	};
	keep(ticket);
	return ticket;
}

export function replyTo(
	id: string,
	message: Omit<TicketMessage, "id" | "at">,
	now = Date.now(),
): Ticket | Refusal {
	const before = ticket(id);
	if (!before) return "not-found";
	if (message.from === "user") {
		// The owner writing opens a closed ticket again, which counts toward their open ones
		const mine = ticketsOf(before.accountId);
		const refused = canWrite(mine, before.accountId, now) ?? (before.status === "closed" ? canHaveAnotherOpen(mine) : null);
		if (refused) return refused;
	}
	const after = withReply(before, { ...message, id: newId(), at: now });
	if (typeof after === "string") return after;
	keep(after);
	return after;
}

/** `by`: the owner reopening counts toward their open tickets; the team reopening does not. */
export function setTicketStatus(
	id: string,
	status: "open" | "closed",
	now = Date.now(),
	by: "user" | "staff" = "user",
): Ticket | Refusal {
	const before = ticket(id);
	if (!before) return "not-found";
	if (by === "user" && status === "open" && before.status === "closed") {
		const refused = canHaveAnotherOpen(ticketsOf(before.accountId));
		if (refused) return refused;
	}
	const after = withStatus(before, status, now);
	if (after !== before) keep(after);
	return after;
}

/** Delete every ticket someone opened, when their account goes. Returns how many went. */
export function deleteTicketsOf(accountId: string): number {
	const gone = ticketsOf(accountId);
	// Asked of the database too, even if none are known here: it may not have been read yet
	dropRecords("helpTicket", { accountId }, true);
	if (!gone.length) return 0;
	for (const t of gone) delete all()[t.id];
	save();
	return gone.length;
}

/** Delete closed tickets past their keep time. Returns how many went. */
export function sweepTickets(now = Date.now()): number {
	const gone = expired(allTickets(), now);
	if (!gone.length) return 0;
	for (const id of gone) delete all()[id];
	save();
	dropRecords("helpTicket", { id: { in: gone } });
	return gone.length;
}
