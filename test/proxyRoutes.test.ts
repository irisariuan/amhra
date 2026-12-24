import { afterAll, afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { MAX_PROXIES, proxyList, useProxyFile } from "../lib/voice/proxyStore";
import { youtubeRoutes } from "../lib/voice/youtubeProxy";

// The routes reach the database module, which only wants a URL to exist; nothing connects.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const authModule = await import("../lib/server/auth");
const { registerProxyRoutes } = await import("../lib/server/proxyRoutes");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const hadKey = process.env.HELPER_TOKEN_KEY;
const dir = mkdtempSync(join(tmpdir(), "amhra-proxies-"));
let files = 0;
let file: string;
let server: Server;
const asked: number[] = [];

const fresh = () => {
	file = join(dir, `${files++}.json`);
	useProxyFile(file);
	process.env.HELPER_TOKEN_KEY = "a key";
	delete process.env.YOUTUBE_PROXIES;
};

beforeAll(async () => {
	const spy = spyOn(authModule, "auth").mockImplementation(((flag: number) => {
		asked.push(flag);
		return (_req: unknown, _res: unknown, next: () => void) => next();
	}) as never);
	const app = express();
	registerProxyRoutes(app);
	spy.mockRestore();
	await new Promise<void>((done) => {
		server = app.listen(0, "127.0.0.1", () => done()) as unknown as Server;
	});
	fresh();
});
afterEach(fresh);
afterAll(() => {
	server.close();
	mock.restore();
	useProxyFile(`${process.cwd()}/data/youtubeProxies.json`);
	delete process.env.YOUTUBE_PROXIES;
	if (hadKey === undefined) delete process.env.HELPER_TOKEN_KEY;
	else process.env.HELPER_TOKEN_KEY = hadKey;
	rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path = "", body?: unknown) {
	const { port } = server.address() as AddressInfo;
	const res = await fetch(`http://127.0.0.1:${port}/api/admin/proxies${path}`, {
		method,
		headers: { "content-type": "application/json" },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
	const text = await res.text();
	return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : null };
}
const add = async (address: string, label?: string) => (await call("POST", "", { address, label })).json?.id as string;

test("every route asks for the Operate flag", async () => {
	const { Permission } = await import("../lib/db/permission");
	expect(asked.length).toBeGreaterThan(0);
	expect(new Set(asked)).toEqual(new Set([Permission.Operate]));
});

test("a login is used, and neither shown nor stored readable", async () => {
	await add(" http://user:se,cret@a.example:8080/ ", "Tokyo");
	expect(proxyList()).toBe("http://user:se%2Ccret@a.example:8080");
	expect(youtubeRoutes()[0].proxy?.password).toBe("se%2Ccret");
	const { text, json } = await call("GET");
	expect(json.proxies).toMatchObject([
		{ label: "Tokyo", enabled: true, kind: "proxy", address: "http://a.example:8080", login: true },
	]);
	for (const seen of [text, readFileSync(file, "utf8")]) {
		expect(seen).not.toContain("cret");
		expect(seen).not.toContain("user");
	}
});

test("order, turning off and removing change what is used at once", async () => {
	const a = await add("http://a.example");
	const direct = await add("Direct");
	const b = await add("socks5h://b.example:1080");
	expect(proxyList()).toBe("http://a.example:80,direct,socks5h://b.example:1080");

	expect((await call("POST", "/order", { ids: [b, a, direct] })).status).toBe(200);
	expect(proxyList()).toBe("socks5h://b.example:1080,http://a.example:80,direct");
	for (const ids of [[b, a], [b, a, a], [b, a, "x"], [b, a, direct, a]]) {
		expect((await call("POST", "/order", { ids })).status).toBe(409);
	}

	await call("POST", `/${b}`, { enabled: false });
	expect(proxyList()).toBe("http://a.example:80,direct");
	await call("DELETE", `/${a}`);
	expect(proxyList()).toBe("direct");
	expect((await call("DELETE", `/${a}`)).status).toBe(404);
	expect((await call("POST", `/${a}`, { enabled: true })).status).toBe(404);
});

test(".env counts only while the dashboard has none", async () => {
	process.env.YOUTUBE_PROXIES = "http://env.example:1,direct";
	expect((await call("GET")).json.fromEnv).toBe(2);
	expect(proxyList()).toBe("http://env.example:1,direct");
	const id = await add("http://a.example:80");
	expect(proxyList()).toBe("http://a.example:80");
	// Turned off is not the same as gone.
	await call("POST", `/${id}`, { enabled: false });
	expect(proxyList()).toBe("direct");
	await call("DELETE", `/${id}`);
	expect(proxyList()).toBe("http://env.example:1,direct");
});

test("what cannot be added says why", async () => {
	for (const address of ["a.example:80", "ftp://a.example", "http://", "http://a.example http://b.example", "socks5://a,b"]) {
		expect((await call("POST", "", { address })).json).toEqual({ error: "not-a-proxy" });
	}
	await add("http://a.example:80");
	expect((await call("POST", "", { address: "http://A.example" })).json).toEqual({ error: "already-added" });
	delete process.env.HELPER_TOKEN_KEY;
	expect((await call("POST", "", { address: "http://b.example" })).json).toEqual({ error: "no-key" });
	process.env.HELPER_TOKEN_KEY = "a key";
	for (let i = 1; i < MAX_PROXIES; i++) await add(`http://p${i}.example`);
	expect((await call("POST", "", { address: "http://more.example" })).json).toEqual({ error: "full" });
});

test("one stored with another key is left out, and said so", async () => {
	const id = await add("http://a.example");
	process.env.HELPER_TOKEN_KEY = "another key";
	await add("http://b.example");
	expect(proxyList()).toBe("http://b.example:80");
	expect((await call("GET")).json.proxies[0]).toMatchObject({ id, kind: "unreadable", address: null });
	expect((await call("POST", `/${id}/test`)).status).toBe(409);
});

test("a proxy nothing answers at fails its test", async () => {
	const id = await add("http://127.0.0.1:1");
	expect((await call("POST", `/${id}/test`)).json).toMatchObject({ ok: false, problem: "unreachable" });
});
