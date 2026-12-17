import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { statePath } from "./deploy";

/**
 * A short log of what the deploy did on this host, for the dashboard's CI/CD
 * page. The state file (lib/deploy.ts) only holds the present: what runs, what
 * is staged. This keeps the past: which releases were staged, applied, rolled
 * back or failed, and when.
 *
 * One JSON object per line, appended by whichever side did the thing (the
 * supervisor for staging and applying, the bot for Rust-only switches). An
 * append of one short line is a single write, so the two never interleave
 * halfway through a line, and a reader skips any line it cannot parse.
 */

export type DeployEventKind =
	/** A release was built and tested in staging, ready to apply. */
	| "staged"
	/** Building or testing a release in staging failed; it will not be tried again. */
	| "stage-failed"
	/** A staged release went live. */
	| "applied"
	/** Swapping a staged release in failed; the old version stayed. */
	| "apply-failed"
	/** A new version kept crashing, so the one before it was put back. */
	| "rolled-back"
	/** A new version kept crashing and could not be rolled back. */
	| "rollback-failed"
	/** A release the live checkout was already pulled past by hand; not applied. */
	| "skipped"
	/** The bot was restarted in place, with no version change. */
	| "restarted"
	/** Servers began moving to a release's Rust binaries, without a restart. */
	| "native-switched"
	/** New Rust binaries fell over, so the ones before were put back. */
	| "native-reverted"
	/** New Rust binaries would not start; they wait for the full upgrade. */
	| "native-refused";

export interface DeployEvent {
	/** ISO time it happened. */
	at: string;
	kind: DeployEventKind;
	/** Which part it is about: the bot when absent. */
	part?: "dashboard";
	/** The release it is about. */
	sha?: string;
	/** What ran before, for an apply or a rollback. */
	from?: string;
	tag?: string;
	subject?: string;
	/** The step that failed, for a failure. */
	step?: string;
	/** Anything else a person would want to read. */
	detail?: string;
}

/** How many events are kept once the file is trimmed. */
export const HISTORY_KEEP = 200;
/** The file is trimmed when it grows past this. */
const TRIM_BYTES = 128 * 1024;

export function historyPath(): string {
	return (
		process.env.AMHRA_DEPLOY_HISTORY ?? join(dirname(statePath()), "history.jsonl")
	);
}

function parse(line: string): DeployEvent | null {
	try {
		const value = JSON.parse(line) as Partial<DeployEvent>;
		if (typeof value?.at !== "string" || typeof value.kind !== "string") return null;
		return value as DeployEvent;
	} catch {
		return null;
	}
}

function readAll(path: string): DeployEvent[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(parse)
		.filter((e): e is DeployEvent => e !== null);
}

/**
 * Adds an event. Never throws: a history that cannot be written must not stop
 * an apply or a rollback halfway.
 */
export function recordDeployEvent(
	event: Omit<DeployEvent, "at"> & { at?: string },
): void {
	try {
		const path = historyPath();
		mkdirSync(dirname(path), { recursive: true });
		const line = JSON.stringify({ at: new Date().toISOString(), ...event });
		appendFileSync(path, `${line}\n`);
		if (statSync(path).size > TRIM_BYTES) {
			const kept = readAll(path).slice(-HISTORY_KEEP);
			const tmp = `${path}.${process.pid}.tmp`;
			writeFileSync(tmp, kept.map((e) => `${JSON.stringify(e)}\n`).join(""));
			renameSync(tmp, path);
		}
	} catch {
		// Best effort; see above.
	}
}

/** The newest `limit` events, newest first. */
export function readDeployHistory(limit = 50): DeployEvent[] {
	try {
		return readAll(historyPath()).slice(-limit).reverse();
	} catch {
		return [];
	}
}
