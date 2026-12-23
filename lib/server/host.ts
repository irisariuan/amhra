import { createServer, type Server } from "node:http";
import type { Express } from "express";
import type { CustomClient } from "../custom";
import { collectGarbage, signOutLegacySessions } from "../db/session";
import { makeApiWith } from "../hotUpgrade";
import { logger } from "../log/logger";
import { initServer } from "./core";
import { sweepOldTickets } from "./ticketRoutes";

const log = logger("dashboard");

const SWEEP_TICKETS_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * Keeps the API's port open for as long as the bot runs, whatever API is
 * behind it. An update that goes in without a restart (lib/hotUpgrade.ts)
 * makes the API again from the new code and puts it here; requests already
 * being answered, and pages listening for changes, stay with the old one.
 */
let api: Express | null = null;

/** What the API needs once per start, and then the port. */
export async function startApi(client: CustomClient, port: number): Promise<Server> {
	// One time only: drop logins whose tokens came from Math.random.
	try {
		const cleared = await signOutLegacySessions();
		if (cleared) {
			log.info(`Signed everyone out once: cleared ${cleared.sessions} sessions and expired ${cleared.anonymous} anonymous tokens`);
		}
	} catch (e) {
		log.error("One-time sign-out failed, will retry next boot", { error: e });
	}

	// Periodically prune expired sessions, challenges, and anonymous accounts.
	setInterval(() => collectGarbage().catch(() => {}), 1000 * 60 * 30);
	sweepOldTickets();
	setInterval(() => sweepOldTickets(), SWEEP_TICKETS_EVERY_MS).unref?.();

	api = initServer(client);
	makeApiWith(() => {
		const next = initServer(client);
		return () => {
			api = next;
		};
	});
	const server = createServer((req, res) => api?.(req, res));
	server.on("error", (error) => log.error(`API could not use port ${port}`, { error }));
	return server.listen(port, () => log.info(`API listening on port ${port}`));
}
