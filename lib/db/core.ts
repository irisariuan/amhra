import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { logger } from "../log/logger";
import { requireSecret } from "../secrets";

const log = logger("data");

/**
 * The database handle.
 *
 * Prisma 7 removed `url` from the datasource block, so the connection string is
 * handed to the client here through a driver adapter instead of being resolved
 * out of the schema. `requireSecret` means an unset DATABASE_URL fails at
 * startup with a message naming the variable, rather than at the first query.
 */
const adapter = new PrismaPg({
	connectionString: requireSecret("DATABASE_URL"),
});

export const prisma = new PrismaClient({ adapter });

process.on("exit", async () => {
	log.debug("Disconnecting from database");
	await prisma.$disconnect();
});
