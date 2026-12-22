import type { Express } from "express";
import { autoUpgradeEnabled, supervised } from "../autoUpgrade";
import { requestCheck } from "../deploy";
import { logger } from "../log/logger";
import { collectPipeline } from "../pipeline";
import { Permission } from "../db/account";
import { auth, getRequestAccount } from "./auth";

const log = logger("dashboard");

/**
 * The dashboard's CI/CD page (docs/DEPLOY.md, "In the dashboard"). Admins
 * only: it names commits, and the check button reaches the supervisor.
 */
const flags = () => ({ supervised: supervised(), autoUpgrade: autoUpgradeEnabled() });

export function registerPipelineRoutes(app: Express) {
	app.get("/api/admin/pipeline", auth(Permission.Operate, false), async (_req, res) => {
		try {
			return res.json(await collectPipeline(false, flags()));
		} catch (error) {
			log.error("Failed to collect the pipeline", { error });
			return res.sendStatus(500);
		}
	});

	// Asks the supervisor to look for a new release now, and reads GitHub
	// again. Staging never touches the running bot, so this is always safe;
	// applying stays with the Update card.
	app.post("/api/admin/pipeline/check", auth(Permission.Operate, false), async (_req, res) => {
		if (!supervised()) return res.status(409).json({ error: "not-supervised" });
		requestCheck();
		const account = getRequestAccount(res);
		log.info(`Release check asked for from the dashboard by account ${account?.id}`);
		try {
			return res.json(await collectPipeline(true, flags()));
		} catch (error) {
			log.error("Failed to collect the pipeline", { error });
			return res.sendStatus(500);
		}
	});
}
