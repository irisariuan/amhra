import type { Express } from "express";
import bodyParser from "body-parser";
import { z } from "zod";
import { Permission } from "../db/account";
import { MissingHelperKey } from "../fleet/helpers";
import { applyProxies } from "../fleet/manager";
import { logger } from "../log/logger";
import { hasSecret } from "../secrets";
import {
	addProxy,
	envProxies,
	listProxies,
	MAX_PROXIES,
	orderProxies,
	type ProxyRecord,
	removeProxy,
	setProxyEnabled,
} from "../voice/proxyStore";
import { testProxy } from "../voice/proxyTest";
import { readProxy } from "../voice/youtubeProxy";
import { auth, getRequestAccount } from "./auth";

const log = logger("dashboard");

/**
 * The proxies YouTube downloads go through, for the dashboard's admin
 * Overview, managed like the helper bots and by the same admins. A login goes
 * in once and never comes back out.
 */

const AddSchema = z.object({
	address: z.string().min(1).max(500),
	label: z.string().max(60).optional(),
});
const EnableSchema = z.object({ enabled: z.boolean() });
const OrderSchema = z.object({ ids: z.array(z.string().max(64)).max(MAX_PROXIES) });

/** One proxy as the dashboard shows it. */
export interface ProxyView {
	id: string;
	label: string | null;
	enabled: boolean;
	/** `unreadable` was stored with another HELPER_TOKEN_KEY */
	kind: "proxy" | "direct" | "unreadable";
	/** Type, host and port, without the login */
	address: string | null;
	login: boolean;
}

export function proxyView({ address, ...rest }: ProxyRecord): ProxyView {
	if (!address) return { ...rest, kind: "unreadable", address: null, login: false };
	if (address === "direct") return { ...rest, kind: "direct", address: null, login: false };
	const [, scheme, login, host] = /^(\w+:\/\/)(?:(.*)@)?([^@]*)$/.exec(address) ?? [];
	return { ...rest, kind: "proxy", address: `${scheme}${host}`, login: login !== undefined };
}

export function registerProxyRoutes(app: Express) {
	const jsonParser = bodyParser.json();
	const operate = auth(Permission.Operate, false);

	app.get("/api/admin/proxies", operate, (_req, res) => {
		try {
			return res.json({
				// Without the key no address can be stored
				keySet: hasSecret("HELPER_TOKEN_KEY"),
				// How many `.env` lists; they count while there are none here
				fromEnv: envProxies().split(/[\s,]+/).filter(Boolean).length,
				max: MAX_PROXIES,
				proxies: listProxies().map(proxyView),
			});
		} catch (error) {
			log.error("Failed to list the proxies", { error });
			return res.sendStatus(500);
		}
	});

	app.post("/api/admin/proxies", jsonParser, operate, (req, res) => {
		const parsed = AddSchema.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "bad-request" });
		const address = readProxy(parsed.data.address);
		if (!address) return res.status(400).json({ error: "not-a-proxy" });
		try {
			const added = addProxy(address, parsed.data.label?.trim() || null);
			if ("error" in added) return res.status(409).json(added);
			applyProxies();
			log.info(`Proxy ${added.id} added from the dashboard by account ${getRequestAccount(res)?.id}`);
			return res.status(201).json(added);
		} catch (error) {
			if (error instanceof MissingHelperKey) return res.status(409).json({ error: "no-key" });
			log.error("Failed to add a proxy", { error });
			return res.sendStatus(500);
		}
	});

	// Before the routes with an id, which "order" would pass for
	app.post("/api/admin/proxies/order", jsonParser, operate, (req, res) => {
		const parsed = OrderSchema.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "bad-request" });
		try {
			if (!orderProxies(parsed.data.ids)) return res.status(409).json({ error: "changed" });
			applyProxies();
			log.info(`Proxies put in another order from the dashboard by account ${getRequestAccount(res)?.id}`);
			return res.sendStatus(200);
		} catch (error) {
			log.error("Failed to reorder the proxies", { error });
			return res.sendStatus(500);
		}
	});

	app.post("/api/admin/proxies/:id", jsonParser, operate, (req, res) => {
		const parsed = EnableSchema.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "bad-request" });
		const { enabled } = parsed.data;
		try {
			if (!setProxyEnabled(String(req.params.id), enabled)) return res.sendStatus(404);
			applyProxies();
			log.info(`Proxy ${req.params.id} turned ${enabled ? "on" : "off"} from the dashboard by account ${getRequestAccount(res)?.id}`);
			return res.sendStatus(200);
		} catch (error) {
			log.error("Failed to change a proxy", { error });
			return res.sendStatus(500);
		}
	});

	app.delete("/api/admin/proxies/:id", operate, (req, res) => {
		try {
			if (!removeProxy(String(req.params.id))) return res.sendStatus(404);
			applyProxies();
			log.info(`Proxy ${req.params.id} removed from the dashboard by account ${getRequestAccount(res)?.id}`);
			return res.sendStatus(200);
		} catch (error) {
			log.error("Failed to remove a proxy", { error });
			return res.sendStatus(500);
		}
	});

	app.post("/api/admin/proxies/:id/test", operate, async (req, res) => {
		try {
			const proxy = listProxies().find(({ id }) => id === req.params.id);
			if (!proxy) return res.sendStatus(404);
			if (!proxy.address) return res.status(409).json({ error: "unreadable" });
			return res.json(await testProxy(proxy.address));
		} catch (error) {
			log.error("Failed to test a proxy", { error });
			return res.sendStatus(500);
		}
	});
}
