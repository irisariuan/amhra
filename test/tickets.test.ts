import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CLOSED_KEEP_MS,
	MESSAGES_PER_TICKET,
	NEW_PER_DAY,
	NewTicketSchema,
	OPEN_PER_ACCOUNT,
	canOpen,
	forOwner,
	sortTickets,
	summary,
	withReply,
	withStatus,
	type Ticket,
} from "../lib/ticketPlan";
import {
	openTicket,
	replyTo,
	setTicketStatus,
	sweepTickets,
	ticket,
	ticketsOf,
	useTicketFile,
	waitingCount,
} from "../lib/tickets";

const DAY = 24 * 60 * 60 * 1000;
const dir = mkdtempSync(join(tmpdir(), "tickets-"));
const file = join(dir, "tickets.json");
useTicketFile(file);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function make(over: Partial<Ticket> = {}): Ticket {
	return {
		id: "t1",
		accountId: "a1",
		displayName: "Ann",
		discordId: "d1",
		discordName: "ann",
		category: "help",
		subject: "Hi",
		status: "open",
		createdAt: 0,
		updatedAt: 0,
		closedAt: null,
		messages: [{ id: "m1", from: "user", accountId: "a1", authorName: "Ann", body: "hello", at: 0 }],
		...over,
	};
}

describe("ticket rules", () => {
	test("input is trimmed and must not be empty or too long", () => {
		expect(NewTicketSchema.safeParse({ category: "bug", subject: "  x  ", body: "y\r\nz" }).data).toEqual({
			category: "bug",
			subject: "x",
			body: "y\nz",
		});
		expect(NewTicketSchema.safeParse({ category: "bug", subject: "   ", body: "y" }).success).toBe(false);
		expect(NewTicketSchema.safeParse({ category: "nope", subject: "x", body: "y" }).success).toBe(false);
		expect(NewTicketSchema.safeParse({ category: "bug", subject: "x", body: "y".repeat(4001) }).success).toBe(false);
	});

	test("an account may hold only so many open tickets, and open only so many a day", () => {
		const now = 10 * DAY;
		const open = Array.from({ length: OPEN_PER_ACCOUNT }, (_, i) => make({ id: `o${i}`, createdAt: 0 }));
		expect(canOpen(open, now)).toBe("too-many-open");
		expect(canOpen(open.slice(1), now)).toBeNull();
		const today = Array.from({ length: NEW_PER_DAY }, (_, i) => make({ id: `c${i}`, status: "closed", createdAt: now - 1000 }));
		expect(canOpen(today, now)).toBe("too-many-today");
		expect(canOpen(today, now + DAY)).toBeNull();
	});

	test("the team answering marks it answered; the person writing opens it again", () => {
		const closed = make({ status: "closed", closedAt: 5 });
		const staff = withReply(closed, { id: "m2", from: "staff", accountId: "s", authorName: "Sam", body: "ok", at: 9 });
		expect(staff).toMatchObject({ status: "answered", closedAt: null, updatedAt: 9 });
		const back = withReply(staff as Ticket, { id: "m3", from: "user", accountId: "a1", authorName: "Ann", body: "?", at: 10 });
		expect(back).toMatchObject({ status: "open" });
	});

	test("a ticket stops taking messages at the limit", () => {
		const full = make({ messages: Array.from({ length: MESSAGES_PER_TICKET }, () => make().messages[0]) });
		expect(withReply(full, { ...full.messages[0], id: "x" })).toBe("too-many-messages");
	});

	test("closing and opening again", () => {
		const closed = withStatus(make(), "closed", 7);
		expect(closed).toMatchObject({ status: "closed", closedAt: 7 });
		expect(withStatus(closed, "closed", 8)).toBe(closed);
		expect(withStatus(closed, "open", 9)).toMatchObject({ status: "open", closedAt: null });
		const answered = make({ status: "answered" });
		expect(withStatus(answered, "open", 9)).toBe(answered);
	});

	test("the owner does not see who on the team answered", () => {
		const t = withReply(make(), { id: "m2", from: "staff", accountId: "s", authorName: "Sam", body: "ok", at: 1 }) as Ticket;
		const shown = forOwner(t);
		expect(shown.messages[1]).toEqual({ id: "m2", from: "staff", authorName: null, body: "ok", at: 1 });
		expect(shown.messages[0].authorName).toBe("Ann");
		expect(JSON.stringify(shown)).not.toContain('"s"');
	});

	test("list rows: the owner's leaves out Discord, staff's keeps it", () => {
		expect(summary(make(), "owner")).not.toHaveProperty("discordId");
		expect(summary(make(), "staff")).toMatchObject({ discordId: "d1", messageCount: 1, lastFrom: "user", preview: "hello" });
		expect(summary(make(), "staff")).not.toHaveProperty("messages");
	});

	test("staff see tickets waiting on them first", () => {
		const list = [
			make({ id: "a", status: "closed", updatedAt: 9 }),
			make({ id: "b", status: "answered", updatedAt: 8 }),
			make({ id: "c", status: "open", updatedAt: 1 }),
			make({ id: "d", status: "open", updatedAt: 2 }),
		];
		expect(sortTickets(list, "staff").map((t) => t.id)).toEqual(["d", "c", "b", "a"]);
		expect(sortTickets(list, "owner").map((t) => t.id)).toEqual(["a", "b", "d", "c"]);
	});
});

describe("ticket file", () => {
	const owner = { accountId: "acc", displayName: "Ann", discordId: null, discordName: null };

	test("open, answer, close, and it is all on disk", () => {
		const made = openTicket(owner, { category: "privacy", subject: "Delete my data", body: "please" }, 1000);
		if (typeof made === "string") throw new Error(made);
		expect(ticketsOf("acc")).toHaveLength(1);
		expect(waitingCount()).toBe(1);
		const answered = replyTo(made.id, { from: "staff", accountId: "admin", authorName: "Sam", body: "done" }, 2000);
		expect(answered).toMatchObject({ status: "answered" });
		expect(waitingCount()).toBe(0);
		setTicketStatus(made.id, "closed", 3000);
		const onDisk = JSON.parse(readFileSync(file, "utf8"));
		expect(onDisk[made.id]).toMatchObject({ status: "closed", closedAt: 3000 });
		expect(onDisk[made.id].messages).toHaveLength(2);
	});

	test("unknown ids are refused, including names on Object's prototype", () => {
		expect(ticket("constructor")).toBeNull();
		expect(replyTo("nope", { from: "user", accountId: "acc", authorName: null, body: "x" })).toBe("not-found");
		expect(setTicketStatus("__proto__", "closed")).toBe("not-found");
	});

	test("closed tickets go a year after closing, others stay", () => {
		const kept = openTicket(owner, { category: "bug", subject: "still open", body: "x" }, 1000);
		if (typeof kept === "string") throw new Error(kept);
		expect(sweepTickets(3000 + CLOSED_KEEP_MS)).toBe(0);
		expect(sweepTickets(3001 + CLOSED_KEEP_MS)).toBe(1);
		expect(ticketsOf("acc").map((t) => t.id)).toEqual([kept.id]);
	});
});
