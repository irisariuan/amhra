import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
 * Where help tickets are kept: data/tickets.json, a list keyed by ticket id.
 * A file rather than the database, like the other things people leave with
 * the bot, so a release that adds it needs no `prisma db push`.
 */

let file = `${process.cwd()}/data/tickets.json`;
let loaded: Record<string, Ticket> | null = null;

/** Read and write another file from now on, for tests. */
export function useTicketFile(path: string) {
	file = path;
	loaded = null;
}

function all(): Record<string, Ticket> {
	if (!loaded) loaded = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
	return loaded!;
}

function save() {
	// Written aside and renamed, so a crash mid-write cannot lose every ticket
	writeFileSync(`${file}.tmp`, JSON.stringify(all(), null, 4));
	renameSync(`${file}.tmp`, file);
}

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
	all()[ticket.id] = ticket;
	save();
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
	all()[id] = after;
	save();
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
	if (after !== before) {
		all()[id] = after;
		save();
	}
	return after;
}

/** Delete every ticket someone opened, when their account goes. Returns how many went. */
export function deleteTicketsOf(accountId: string): number {
	const gone = ticketsOf(accountId);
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
	return gone.length;
}
