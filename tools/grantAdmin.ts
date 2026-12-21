import "dotenv/config";
import { parseArgs } from "node:util";
import { runTool } from "./shared";

/**
 * Grants (or revokes) the Admin permission bit on a web account. Since the
 * shared admin password was removed, this is how the first administrator is
 * bootstrapped.
 *
 *   bun tools/grantAdmin.ts <accountId>            # grant admin
 *   bun tools/grantAdmin.ts <accountId> --revoke   # revoke admin and every admin flag
 */

const USAGE = "Usage: bun tools/grantAdmin.ts <accountId> [--revoke]";

runTool(async () => {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			revoke: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	if (values.help) {
		console.log(USAGE);
		return;
	}
	const [accountId, ...extra] = positionals;
	if (!accountId || extra.length > 0) throw new Error(USAGE);

	// Loaded only now: opening the database needs DATABASE_URL, which
	// --help and a usage mistake should not.
	const { prisma } = await import("../lib/db/core.js");
	const { Permission, withAdminFlags } = await import("../lib/db/account.js");

	try {
		const account = await prisma.account.findUnique({
			where: { id: accountId },
		});
		if (!account) throw new Error(`No account with id ${accountId}`);
		const permission = values.revoke
			? // Every piece of web admin goes, not only the Admin bit
				withAdminFlags(account.permission, [])
			: account.permission | Permission.Admin | Permission.HasSettings;
		if (permission === account.permission) {
			console.log(
				`Account ${accountId} already ${values.revoke ? "has no admin" : "is an admin"}; nothing changed.`,
			);
			return;
		}
		await prisma.account.update({
			where: { id: accountId },
			data: { permission },
		});
		console.log(
			`${values.revoke ? "Revoked admin from" : "Granted admin to"} account ${accountId} (permission ${account.permission} -> ${permission})`,
		);
	} finally {
		await prisma.$disconnect();
	}
});
