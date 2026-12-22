import type { Express, Response } from "express";
import bodyParser from "body-parser";
import { Permission, hasPermission, type Account } from "../db/account";
import { prisma } from "../db/core";
import { logger } from "../log/logger";
import {
	NewTicketSchema,
	ReplySchema,
	StatusSchema,
	TICKET_STATUSES,
	forOwner,
	sortTickets,
	summary,
	type Refusal,
	type Ticket,
} from "../ticketPlan";
import {
	allTickets,
	openTicket,
	replyTo,
	setTicketStatus,
	sweepTickets,
	ticket,
	ticketsOf,
	waitingCount,
} from "../tickets";
import { auth, getRequestAccount } from "./auth";

const log = logger("dashboard");

/**
 * Help tickets, from the dashboard's /help page. Any signed-in web account
 * may open tickets and see its own; web admins with the Tickets flag see
 * and answer everyone's. Visitor links cannot: their accounts expire, and
 * the answer would have nowhere to go.
 */

const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;

const STATUS_OF: Record<Refusal, number> = {
	"too-many-open": 429,
	"too-many-today": 429,
	"too-many-messages": 409,
	"too-many-messages-today": 429,
	"not-found": 404,
};

function refuse(res: Response, refusal: Refusal) {
	return res.status(STATUS_OF[refusal]).json({ error: refusal });
}

const isStaff = (account: Account) => hasPermission(account, Permission.Tickets);

/** The ticket as this account may see it, or null if it may not. */
function visible(account: Account, found: Ticket | null) {
	if (!found) return null;
	if (isStaff(account)) return { ...found, view: "staff" as const };
	if (found.accountId === account.id) return { ...forOwner(found), view: "owner" as const };
	return null;
}

export function registerTicketRoutes(app: Express) {
	const jsonParser = bodyParser.json({ limit: "64kb" });

	const sweep = () => {
		try {
			const gone = sweepTickets();
			if (gone) log.info(`Deleted ${gone} help tickets closed over a year ago`);
		} catch (error) {
			log.error("Help ticket sweep failed", { error });
		}
	};
	sweep();
	setInterval(sweep, SWEEP_EVERY_MS).unref?.();

	/** Their own tickets, and for staff how many wait on the team. */
	app.get("/api/tickets", auth(Permission.User, false), (_req, res) => {
		const account = getRequestAccount(res)!;
		const mine = sortTickets(ticketsOf(account.id), "owner").map((t) => summary(t, "owner"));
		res.json({ tickets: mine, staff: isStaff(account), waiting: isStaff(account) ? waitingCount() : null });
	});

	app.post("/api/tickets", jsonParser, auth(Permission.User, false), async (req, res) => {
		const parsed = NewTicketSchema.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "invalid" });
		const account = getRequestAccount(res)!;
		const discord = await prisma.discordIdentity
			.findUnique({ where: { accountId: account.id }, select: { discordId: true, username: true } })
			.catch(() => null);
		const made = openTicket(
			{
				accountId: account.id,
				displayName: account.displayName,
				discordId: discord?.discordId ?? null,
				discordName: discord?.username ?? null,
			},
			parsed.data,
		);
		if (typeof made === "string") return refuse(res, made);
		log.info(`New help ticket ${made.id} (${made.category}): ${made.subject}`);
		res.status(201).json({ ...forOwner(made), view: "owner" });
	});

	/** Every ticket, for staff; `?status=open|answered|closed` to narrow. */
	app.get("/api/admin/tickets", auth(Permission.Tickets, false), (req, res) => {
		const status = typeof req.query.status === "string" ? req.query.status : null;
		if (status && !(TICKET_STATUSES as readonly string[]).includes(status)) return res.sendStatus(400);
		const list = allTickets().filter((t) => !status || t.status === status);
		res.json({ tickets: sortTickets(list, "staff").map((t) => summary(t, "staff")), waiting: waitingCount() });
	});

	app.get("/api/tickets/:id", auth(Permission.User, false), (req, res) => {
		const shown = visible(getRequestAccount(res)!, ticket(String(req.params.id)));
		if (!shown) return res.sendStatus(404);
		res.json(shown);
	});

	app.post("/api/tickets/:id/reply", jsonParser, auth(Permission.User, false), (req, res) => {
		const parsed = ReplySchema.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "invalid" });
		const account = getRequestAccount(res)!;
		const id = String(req.params.id);
		const found = ticket(id);
		if (!visible(account, found)) return res.sendStatus(404);
		// Staff answering someone else's ticket write as the team; in their own, as themselves
		const from = found!.accountId === account.id ? "user" : "staff";
		const after = replyTo(id, { from, accountId: account.id, authorName: account.displayName, body: parsed.data.body });
		if (typeof after === "string") return refuse(res, after);
		if (from === "user" && found!.status !== "open") {
			log.info(`Help ticket ${id} has a new message: ${after.subject}`);
		}
		res.json(visible(account, after));
	});

	app.post("/api/tickets/:id/status", jsonParser, auth(Permission.User, false), (req, res) => {
		const parsed = StatusSchema.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "invalid" });
		const account = getRequestAccount(res)!;
		const id = String(req.params.id);
		const found = ticket(id);
		if (!visible(account, found)) return res.sendStatus(404);
		// As in replies: staff in someone else's ticket act as the team, in their own as its owner
		const by = found!.accountId === account.id ? "user" : "staff";
		const after = setTicketStatus(id, parsed.data.status, undefined, by);
		if (typeof after === "string") return refuse(res, after);
		res.json(visible(account, after));
	});
}
