import { z } from "zod";

/**
 * Help tickets: what people send from the dashboard's Help page (bug reports,
 * questions, privacy and data requests) and the answers web admins with the
 * Tickets flag give. Pure rules here; the file they are kept in is
 * lib/tickets.ts and the routes lib/server/ticketRoutes.ts.
 */

export const TICKET_CATEGORIES = ["help", "bug", "privacy", "other"] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

/**
 * open: waiting for an answer. answered: the team wrote last, waiting on them.
 * closed: done; reopened by anyone writing again.
 */
export const TICKET_STATUSES = ["open", "answered", "closed"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const SUBJECT_MAX = 120;
export const BODY_MAX = 4000;
/** Tickets one account may have not closed at once */
export const OPEN_PER_ACCOUNT = 5;
/** New tickets one account may open in a day */
export const NEW_PER_DAY = 10;
/** Messages in one ticket, so one thread cannot fill the file */
export const MESSAGES_PER_TICKET = 100;
/** Messages one account may write in its own tickets in a day */
export const MESSAGES_PER_DAY = 50;
/** Closed tickets are deleted this long after closing */
export const CLOSED_KEEP_MS = 365 * 24 * 60 * 60 * 1000;

export interface TicketMessage {
	id: string;
	/** user: the person who opened it. staff: a web admin answering. */
	from: "user" | "staff";
	/** The account that wrote it */
	accountId: string;
	/** Their dashboard name when they wrote it; staff names are shown to staff only */
	authorName: string | null;
	body: string;
	/** Epoch ms */
	at: number;
}

export interface Ticket {
	id: string;
	/** The web account that opened it, and the only non-staff one that may see it */
	accountId: string;
	/** Their dashboard name when they opened it */
	displayName: string | null;
	/** Linked Discord user when opened, so a data request can be matched to what the bot keeps */
	discordId: string | null;
	discordName: string | null;
	category: TicketCategory;
	subject: string;
	status: TicketStatus;
	createdAt: number;
	updatedAt: number;
	closedAt: number | null;
	messages: TicketMessage[];
}

const text = (max: number) =>
	z
		.string()
		.transform((s) => s.replace(/\r\n/g, "\n").trim())
		.pipe(z.string().min(1).max(max));

export const NewTicketSchema = z.object({
	category: z.enum(TICKET_CATEGORIES),
	// One line: the subject goes into the important log
	subject: text(SUBJECT_MAX).transform((s) => s.replace(/\s+/g, " ")),
	body: text(BODY_MAX),
});
export const ReplySchema = z.object({ body: text(BODY_MAX) });
export const StatusSchema = z.object({ status: z.enum(["open", "closed"]) });

export type Refusal =
	| "too-many-open"
	| "too-many-today"
	| "too-many-messages"
	| "too-many-messages-today"
	| "not-found";

/** Whether this account may have one more ticket not closed: a new one, or a closed one opened again. */
export function canHaveAnotherOpen(mine: readonly Ticket[]): Refusal | null {
	return mine.filter((t) => t.status !== "closed").length >= OPEN_PER_ACCOUNT ? "too-many-open" : null;
}

/** Whether this account may open another ticket now, and if not, why. */
export function canOpen(mine: readonly Ticket[], now: number): Refusal | null {
	const open = canHaveAnotherOpen(mine);
	if (open) return open;
	const dayAgo = now - 24 * 60 * 60 * 1000;
	if (mine.filter((t) => t.createdAt > dayAgo).length >= NEW_PER_DAY) return "too-many-today";
	return null;
}

/** Whether this account may write another message in its own tickets today. */
export function canWrite(mine: readonly Ticket[], accountId: string, now: number): Refusal | null {
	const dayAgo = now - 24 * 60 * 60 * 1000;
	const today = mine.reduce(
		(n, t) => n + t.messages.filter((m) => m.from === "user" && m.accountId === accountId && m.at > dayAgo).length,
		0,
	);
	return today >= MESSAGES_PER_DAY ? "too-many-messages-today" : null;
}

/**
 * The ticket after someone writes in it. The person writing reopens a closed
 * ticket and makes it wait on the team; the team writing makes it answered.
 */
export function withReply(ticket: Ticket, message: TicketMessage): Ticket | Refusal {
	if (ticket.messages.length >= MESSAGES_PER_TICKET) return "too-many-messages";
	return {
		...ticket,
		messages: [...ticket.messages, message],
		status: message.from === "staff" ? "answered" : "open",
		closedAt: null,
		updatedAt: message.at,
	};
}

/** Close, or open again. Opening again waits on the team. */
export function withStatus(ticket: Ticket, status: "open" | "closed", now: number): Ticket {
	if (status === "closed") {
		if (ticket.status === "closed") return ticket;
		return { ...ticket, status, closedAt: now, updatedAt: now };
	}
	if (ticket.status !== "closed") return ticket;
	return { ...ticket, status: "open", closedAt: null, updatedAt: now };
}

/** Closed tickets past their keep time, to delete. */
export function expired(tickets: readonly Ticket[], now: number): string[] {
	return tickets
		.filter((t) => t.status === "closed" && t.closedAt !== null && now - t.closedAt > CLOSED_KEEP_MS)
		.map((t) => t.id);
}

/** A ticket as its owner sees it: who on the team answered stays private. */
export function forOwner(ticket: Ticket) {
	return {
		...ticket,
		messages: ticket.messages.map(({ accountId: _a, authorName, ...m }) => ({
			...m,
			authorName: m.from === "user" ? authorName : null,
		})),
	};
}

/** The list row, without the messages. */
export function summary(ticket: Ticket, view: "owner" | "staff") {
	const { messages, ...rest } = ticket;
	const last = messages.at(-1);
	const base = {
		...rest,
		messageCount: messages.length,
		lastFrom: last?.from ?? "user",
		preview: (last?.body ?? "").slice(0, 140),
	};
	if (view === "staff") return base;
	const { discordId: _d, discordName: _n, ...owner } = base;
	return owner;
}

/** Newest activity first; for staff, tickets waiting on the team come first. */
export function sortTickets<T extends Pick<Ticket, "status" | "updatedAt">>(tickets: T[], view: "owner" | "staff"): T[] {
	const rank = (t: T) => (view === "staff" ? (t.status === "open" ? 0 : t.status === "answered" ? 1 : 2) : 0);
	return [...tickets].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
}
