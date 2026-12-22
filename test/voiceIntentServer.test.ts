import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createServer } from "node:net";
import { recentLog, resetLog } from "../lib/log/logger";
import type { Setting } from "../lib/setting";
import {
	defaultIntentModel,
	gemmaModel,
	IntentServer,
	intentRuntime,
	launchFor,
	modelEndpoint,
} from "../lib/voice/intentServer";

/**
 * The bot starting the voice command model's server itself, so nobody has to
 * keep one running beside it.
 */

describe("what it runs", () => {
	test("mlx_lm.server through uv on Apple silicon", () => {
		const model = defaultIntentModel("darwin", "arm64");
		expect(model).toBe("mlx-community/Qwen3-4B-4bit");
		expect(launchFor("http://127.0.0.1:8085/v1", model, "darwin", "arm64")).toEqual({
			command: "uv",
			args: [
				"run", "-q", "--python", "3.12", "--with", "mlx-lm",
				"mlx_lm.server", "--model", model, "--host", "127.0.0.1", "--port", "8085",
			],
		});
	});

	test("a Gemma recogniser is served by llama-server, on Apple silicon too", () => {
		const setting = { VOICE_RECOGNISER: "gemma-4-E4B" } as Setting;
		expect(gemmaModel(setting)).toBe("ggml-org/gemma-4-E4B-it-GGUF:Q4_0");
		expect(gemmaModel({ VOICE_RECOGNISER: "qwen3-1.7B" } as Setting)).toBeNull();
		const endpoint = modelEndpoint(setting, "darwin", "arm64");
		expect(endpoint).toEqual({
			url: "http://127.0.0.1:8085/v1",
			model: "ggml-org/gemma-4-E4B-it-GGUF:Q4_0",
			audio: true,
		});
		const launch = launchFor(endpoint!.url, endpoint!.model, "darwin", "arm64", undefined, true);
		expect(launch?.command).toBe("llama-server");
		expect(launch?.args.slice(0, 2)).toEqual(["-hf", "ggml-org/gemma-4-E4B-it-GGUF:Q4_0"]);
		// Room for the audio beside the instructions, and no thinking first.
		expect(launch?.args.join(" ")).toContain("-c 8192 --reasoning off");
		expect(launchFor(endpoint!.url, "m", "linux", "x64")?.args).not.toContain("--reasoning");
	});

	test("without a URL or a Gemma recogniser there is no server", () => {
		expect(modelEndpoint({} as Setting, "darwin", "arm64")).toBeNull();
		expect(modelEndpoint({ VOICE_INTENT_MODEL_URL: "http://127.0.0.1:8085/v1" } as Setting, "darwin", "arm64")).toEqual({
			url: "http://127.0.0.1:8085/v1",
			model: "mlx-community/Qwen3-4B-4bit",
			audio: false,
		});
	});

	test("llama-server anywhere else, serving under the name it is asked for", () => {
		const model = defaultIntentModel("linux", "arm64");
		expect(model).toBe("Qwen/Qwen3-4B-GGUF:Q4_K_M");
		const launch = launchFor("http://localhost:9000/v1/", model, "linux", "arm64");
		expect(launch?.command).toBe("llama-server");
		expect(launch?.args).toEqual([
			"-hf", model, "--alias", model, "--host", "localhost", "--port", "9000", "-c", "4096",
		]);
	});

	test("nothing for a server on another machine, or no URL at all", () => {
		expect(launchFor("http://192.168.1.20:8085/v1", "m", "linux", "arm64")).toBeNull();
		expect(launchFor("not a url", "m", "linux", "arm64")).toBeNull();
	});

	test("on the cpu, llama-server with nothing on the GPU, on Apple silicon too", () => {
		const model = defaultIntentModel("darwin", "arm64", "cpu");
		expect(model).toBe("Qwen/Qwen3-4B-GGUF:Q4_K_M");
		const launch = launchFor("http://127.0.0.1:8085/v1", model, "darwin", "arm64", "cpu");
		expect(launch?.command).toBe("llama-server");
		expect(launch?.args.slice(-2)).toEqual(["-ngl", "0"]);
	});

	test("on the gpu, MLX on Apple silicon and every layer elsewhere", () => {
		expect(launchFor("http://127.0.0.1:8085/v1", "m", "darwin", "arm64", "gpu")?.command).toBe("uv");
		expect(launchFor("http://127.0.0.1:8085/v1", "m", "linux", "x64", "gpu")?.args.slice(-2)).toEqual([
			"-ngl",
			"999",
		]);
	});

	test("coreml, which neither runtime has, is the cpu", () => {
		expect(intentRuntime({ VOICE_INTENT_PROVIDER: "coreml" } as Setting)).toBe("cpu");
		expect(intentRuntime({} as Setting)).toBeUndefined();
	});

	test("the IPv6 loopback is this machine too", () => {
		expect(launchFor("http://[::1]:8085/v1", "m", "linux", "x64")?.args).toContain("::1");
	});
});

/** A port nothing is listening on. */
async function freePort() {
	return new Promise<number>((resolve) => {
		const probe = createServer();
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as { port: number };
			probe.close(() => resolve(port));
		});
	});
}

/** A stand-in for the model server: answers /v1/models, and its pid. */
function standIn(port: number) {
	return {
		command: process.execPath,
		args: [
			"-e",
			`Bun.serve({ port: ${port}, hostname: "127.0.0.1", fetch: () => Response.json({ data: [], pid: process.pid }) });`,
		],
	};
}

async function until(check: () => boolean | Promise<boolean>, ms = 10_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("timed out");
}

async function servingPid(url: string) {
	try {
		const body = (await (await fetch(`${url}/models`)).json()) as { pid: number };
		return body.pid;
	} catch {
		return undefined;
	}
}

describe("looking after it", () => {
	let server: IntentServer | undefined;
	afterEach(() => server?.stop());

	test("starts it, is ready once it answers, and stops it", async () => {
		const port = await freePort();
		const url = `http://127.0.0.1:${port}/v1`;
		server = new IntentServer(url, standIn(port));
		expect(server.ready).toBe(false);
		server.start();
		await until(() => server?.ready === true);
		expect(await servingPid(url)).toBeNumber();

		server.stop();
		await until(async () => (await servingPid(url)) === undefined);
	});

	test("starts it again when it dies", async () => {
		const port = await freePort();
		const url = `http://127.0.0.1:${port}/v1`;
		server = new IntentServer(url, standIn(port));
		server.start();
		await until(() => server?.ready === true);
		const first = (await servingPid(url)) as number;

		process.kill(first, "SIGKILL");
		await until(async () => {
			const pid = await servingPid(url);
			return pid !== undefined && pid !== first;
		});
		await until(() => server?.ready === true);
	});

	test("uses a server that already answers rather than starting another", async () => {
		const port = await freePort();
		const url = `http://127.0.0.1:${port}/v1`;
		const there = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => Response.json({ data: [] }) });
		try {
			server = new IntentServer(url, { command: "/nonexistent/should-not-run", args: [] });
			await server.start();
			expect(server.ready).toBe(true);
		} finally {
			there.stop(true);
		}
	});

	test("says why it exited", async () => {
		resetLog();
		const quiet = spyOn(console, "log").mockImplementation(() => {});
		const port = await freePort();
		server = new IntentServer(`http://127.0.0.1:${port}/v1`, {
			command: "sh",
			args: ["-c", "echo 'failed to load model: out of memory' >&2; exit 1"],
		});
		await server.start();
		const exited = () => recentLog().find((entry) => entry.message.startsWith("Command model exited (1)"));
		for (let i = 0; i < 40 && !exited(); i++) await Bun.sleep(25);
		expect(exited()?.detail).toBe("failed to load model: out of memory");
		quiet.mockRestore();
	});

	test("leaves out what it printed once it was answering, which can hold what someone said", async () => {
		resetLog();
		const quiet = spyOn(console, "log").mockImplementation(() => {});
		const port = await freePort();
		server = new IntentServer(`http://127.0.0.1:${port}/v1`, {
			command: process.execPath,
			args: ["-e", `
				console.error("loading");
				Bun.serve({ port: ${port}, hostname: "127.0.0.1", fetch: (req) => {
					if (req.url.endsWith("/leave")) { console.error("unparsed output: play my secret song"); setTimeout(() => process.exit(1), 50); }
					return Response.json({});
				} });`],
		});
		await server.start();
		await until(() => server?.ready === true);
		await fetch(`http://127.0.0.1:${port}/leave`);
		const exited = () => recentLog().find((entry) => entry.message.startsWith("Command model exited (1)"));
		await until(() => exited() !== undefined);
		expect(exited()?.detail).toBeUndefined();
		quiet.mockRestore();
	});

	test("gives up, once, when the runtime is not installed", async () => {
		const port = await freePort();
		server = new IntentServer(`http://127.0.0.1:${port}/v1`, {
			command: "/nonexistent/llama-server",
			args: [],
		});
		await server.start();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(server.ready).toBe(false);
		// Not tried again.
		await server.start();
		expect(server.ready).toBe(false);
	});
});
