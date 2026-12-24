import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { explainRoute, routeEnv, youtubeRoutes } from "../lib/voice/youtubeProxy";
import { runYtdlp } from "../lib/voice/ytdlpProcess";

const path = process.env.PATH;
let dir: string;
let refused: Server;
let works: Server;

/** A port that accepts connections, which is all a proxy is asked for here */
async function listen(): Promise<Server> {
	const server = createServer((socket) => socket.destroy());
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return server;
}
const at = (server: Server) => `127.0.0.1:${(server.address() as AddressInfo).port}`;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "amhra-proxy-"));
	refused = await listen();
	works = await listen();
	// Works over one proxy; over anything else it is refused, quoting it.
	writeFileSync(
		join(dir, "yt-dlp"),
		`#!/bin/sh
case "$1 $https_proxy" in
  "partial "*) echo some; echo "ERROR: cut off" >&2; exit 1 ;;
  "hang "*) echo some; exec sleep 30 ;;
  *"${at(works)}"*) echo audio ;;
  *) echo "WARNING: x" >&2; echo "ERROR: refused via $https_proxy" >&2; exit 1 ;;
esac
`,
	);
	chmodSync(join(dir, "yt-dlp"), 0o755);
	process.env.PATH = `${dir}:${path}`;
});
afterAll(() => {
	process.env.PATH = path;
	refused.close();
	works.close();
	rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
	delete process.env.YOUTUBE_PROXIES;
});

async function read(run: ReturnType<typeof runYtdlp>) {
	let text = "";
	for await (const chunk of run.stdout) text += chunk;
	return { text, code: await run.exitCode, reason: run.reason() };
}

describe("YOUTUBE_PROXIES", () => {
	test("keeps its order, and may name the direct way", () => {
		const routes = youtubeRoutes("http://a.example:8080, socks5://u:p@b.example\nDirect,,https://c.example:444");
		expect(routes.map((route) => [route.label, route.proxy?.hostname])).toEqual([
			["proxy 1", "a.example"],
			["proxy 2", "b.example"],
			["direct", undefined],
			["proxy 4", "c.example"],
		]);
		expect(youtubeRoutes(" ")).toEqual([{ label: "" }]);
	});

	test("a bad entry is named by its place and not quoted", () => {
		for (const bad of ["user:secret@b.example:80", "ftp://b.example", "http://"]) {
			expect(() => youtubeRoutes(`http://a.example:80,${bad}`)).toThrow("Entry 2 of YOUTUBE_PROXIES");
			expect(() => youtubeRoutes(bad)).not.toThrow("secret");
		}
	});

	test("yt-dlp gets it in its environment, with nothing let around it", () => {
		const [route] = youtubeRoutes("socks5://user:pass@a.example:1080");
		const env = routeEnv(route);
		expect(env.https_proxy).toStartWith("socks5://user:pass@a.example:1080");
		expect(env.no_proxy).toBe("");
		expect(explainRoute(route, `no: ${env.https_proxy}`)).toStartWith("[proxy 1] no: socks5://***@a.example:1080");
		expect(routeEnv({ label: "" })).toBe(process.env);
	});
});

describe("yt-dlp over a list of proxies", () => {
	test("goes on to the next until one works", async () => {
		// Nothing listens on port 1.
		process.env.YOUTUBE_PROXIES = `http://127.0.0.1:1,http://u:secret@${at(refused)},http://${at(works)}`;
		const { text, code, reason } = await read(runYtdlp([]));
		expect(text).toBe("audio\n");
		expect(code).toBe(0);
		expect(reason).toContain("[proxy 1] cannot be reached; [proxy 2] ERROR: refused via http://***@");
	});

	test("says why each one failed when none works", async () => {
		process.env.YOUTUBE_PROXIES = `direct,http://${at(refused)}`;
		const { text, code, reason } = await read(runYtdlp([]));
		expect(text).toBe("");
		expect(code).toBe(1);
		expect(reason).toMatch(/^\[direct\] ERROR: refused via .*; \[proxy 2\] ERROR: refused via http/);
	});

	test("does not start over once audio was handed on", async () => {
		process.env.YOUTUBE_PROXIES = `http://${at(refused)},http://${at(works)}`;
		expect(await read(runYtdlp(["partial"]))).toEqual({
			text: "some\n",
			code: 1,
			reason: "[proxy 1] ERROR: cut off",
		});
	});

	test("stops yt-dlp when what reads it goes away", async () => {
		const run = runYtdlp(["hang"]);
		await new Promise((resolve) => run.stdout.once("data", resolve));
		const started = Date.now();
		run.stdout.destroy();
		expect(await run.exitCode).not.toBe(0);
		expect(Date.now() - started).toBeLessThan(5000);
	});

	test("a missing yt-dlp or a bad list breaks the stream off", async () => {
		process.env.YOUTUBE_PROXIES = "nonsense";
		expect(read(runYtdlp([]))).rejects.toThrow("Entry 1");
		delete process.env.YOUTUBE_PROXIES;
		process.env.PATH = join(dir, "nowhere");
		try {
			expect(existsSync(join(dir, "nowhere"))).toBe(false);
			await expect(read(runYtdlp([]))).rejects.toThrow();
		} finally {
			process.env.PATH = `${dir}:${path}`;
		}
	});
});
