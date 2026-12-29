import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { type FetchLimits, ScheduledFetcher } from "../lib/scheduledFetch";

/** Against a real server on this machine, so that the times are real too. */

let asked: { path: string; at: number }[] = [];
let reply: (path: string) => Response | Promise<Response> = () => new Response("ok");
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch(request) {
		const path = new URL(request.url).pathname.slice(1);
		asked.push({ path, at: Date.now() });
		return reply(path);
	},
});
afterAll(() => server.stop(true));

const LIMITS: FetchLimits = {
	averageMs: 300,
	burst: 4,
	gapMs: 20,
	timeoutMs: 2_000,
	tries: 3,
	backoffMs: [200, 5_000],
	maxWaiting: 50,
};
let errors: unknown[] = [];
let tooFast = 0;
const fetcher = (limits: Partial<FetchLimits> = {}) =>
	new ScheduledFetcher({ ...LIMITS, ...limits }, (error) => errors.push(error), () => tooFast++);

/** One job that asks for `path`, and throws unless the answer is good. */
function get(from: ScheduledFetcher, path: string, urgent = false) {
	return from.schedule(path, urgent, async (fetch) => {
		const response = await fetch(`${server.url}${path}`);
		if (!response.ok) throw new Error(String(response.status));
	});
}
const paths = () => asked.map(({ path }) => path);
const refuse = (status: number, headers = {}) => new Response("", { status, headers });

beforeEach(() => {
	asked = [];
	errors = [];
	tooFast = 0;
	reply = () => new Response("ok");
});

describe("pace", () => {
	test("ten at once go out within a second, the rest one at a time, and never over ten in a second", async () => {
		const from = fetcher({ averageMs: 1_100, burst: 10, gapMs: 100 });
		await Promise.all(Array.from({ length: 12 }, (_, i) => get(from, `s${i}`)));
		const times = asked.map(({ at }) => at - asked[0]!.at);
		expect(times).toHaveLength(12);
		expect(times[9]!).toBeLessThan(1_050);
		expect(times[10]!).toBeGreaterThanOrEqual(1_050);
		expect(times[11]! - times[10]!).toBeGreaterThanOrEqual(1_050);
	});

	test("what is urgent goes ahead, also when it was already waiting", async () => {
		const from = fetcher({ burst: 1, averageMs: 50 });
		await Promise.all([get(from, "a"), get(from, "b"), get(from, "c"), get(from, "d", true), get(from, "c", true)]);
		// Nothing has gone out yet when all are in line but the first
		expect(paths()).toEqual(["a", "c", "d", "b"]);
	});

	test("a full line drops the oldest that nobody waits for", async () => {
		const from = fetcher({ burst: 1, averageMs: 50, maxWaiting: 2 });
		await Promise.all([get(from, "a"), get(from, "now", true), get(from, "b"), get(from, "c"), get(from, "d")]);
		expect(paths()).toEqual(["a", "now", "c", "d"]);
		expect(errors).toHaveLength(0);
	});

	test("a job that asks nothing takes no turn", async () => {
		const from = fetcher({ burst: 1, averageMs: 5_000 });
		await from.schedule("nothing", false, async () => {});
		await get(from, "a");
		expect(paths()).toEqual(["a"]);
	});
});

describe("refusals", () => {
	test("busy: everything waits as long as asked, then goes on in order at the same pace", async () => {
		reply = () => (asked.length === 1 ? refuse(503, { "retry-after": "1" }) : new Response("ok"));
		const from = fetcher({ gapMs: 100 });
		await Promise.all([get(from, "a"), get(from, "b"), get(from, "c")]);
		expect(paths()).toEqual(["a", "a", "b", "c"]);
		expect(asked[1]!.at - asked[0]!.at).toBeGreaterThanOrEqual(990);
		// Still a burst
		expect(asked[3]!.at - asked[1]!.at).toBeLessThan(290);
	});

	test("too fast: waits twice as long the second time, and stops bursts", async () => {
		reply = () => (asked.length <= 2 ? refuse(429) : new Response("ok"));
		const from = fetcher();
		await get(from, "a");
		await Promise.all([get(from, "b"), get(from, "c")]);
		const gaps = asked.slice(1).map(({ at }, i) => at - asked[i]!.at);
		expect(gaps[0]).toBeGreaterThanOrEqual(990);
		expect(gaps[0]).toBeLessThan(1_500);
		expect(gaps[1]).toBeGreaterThanOrEqual(1_990);
		expect(gaps[3]).toBeGreaterThanOrEqual(290);
		expect(tooFast).toBe(1);
	});

	test("requests of one burst refused together count once", async () => {
		reply = async () => {
			if (asked.length > 3) return new Response("ok");
			await Bun.sleep(100);
			return refuse(429);
		};
		const from = fetcher();
		await Promise.all([get(from, "a"), get(from, "b"), get(from, "c")]);
		expect(asked[3]!.at - asked[2]!.at).toBeLessThan(1_500);
	});

	test("the last try's refusal is the answer", async () => {
		reply = () => refuse(503, { "retry-after": "0" });
		await get(fetcher(), "a");
		expect(asked).toHaveLength(3);
		expect(String(errors[0])).toContain("503");
	});
});

describe("failures", () => {
	test("too fast fails the job after three tries, however many busy would get", async () => {
		reply = () => refuse(429);
		await get(fetcher({ tries: 10 }), "a");
		expect(asked).toHaveLength(3);
		expect(errors).toHaveLength(1);
	});

	test("a request refused after another failed is not sent again", async () => {
		reply = async (path) => {
			if (path === "a") return refuse(500);
			await Bun.sleep(150);
			return refuse(503, { "retry-after": "0" });
		};
		const from = fetcher({ backoffMs: [5_000] });
		await Promise.all([get(from, "a"), get(from, "b"), get(from, "c")]);
		await Bun.sleep(300);
		expect(asked.length).toBeLessThanOrEqual(3);
		expect(paths().filter((path) => path === "b").length).toBeLessThanOrEqual(1);
		expect(errors).toHaveLength(1);
	});

	test("a failed job leaves the service alone for a while, and drops what waits", async () => {
		reply = () => refuse(500);
		const from = fetcher({ burst: 1 });
		await Promise.all([get(from, "a"), get(from, "b")]);
		await get(from, "c");
		expect(paths()).toEqual(["a"]);
		reply = () => new Response("ok");
		await Bun.sleep(210);
		await get(from, "c");
		expect(paths()).toEqual(["a", "c"]);
	});

	test("a burst that fails together is one failure", async () => {
		reply = async () => {
			await Bun.sleep(80);
			return refuse(500);
		};
		const from = fetcher();
		await Promise.all([get(from, "a"), get(from, "b"), get(from, "c")]);
		expect(errors).toHaveLength(3);
		await Bun.sleep(210);
		await get(from, "d");
		expect(paths()).toContain("d");
	});
});
