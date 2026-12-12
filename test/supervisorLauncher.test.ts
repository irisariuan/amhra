import { describe, expect, test } from "bun:test";
import { shouldLaunch } from "../scripts/deploy/run";

describe("shouldLaunch", () => {
	test("a terminal run gets the launcher, so restarts stay in that terminal", () => {
		expect(shouldLaunch({}, true)).toBe(true);
		// macOS Terminal and iTerm set XPC_SERVICE_NAME as well.
		expect(shouldLaunch({ XPC_SERVICE_NAME: "0" }, true)).toBe(true);
		expect(shouldLaunch({ XPC_SERVICE_NAME: "application.com.apple.Terminal.123" }, false)).toBe(true);
	});
	test("launchd and systemd restart the supervisor themselves", () => {
		expect(shouldLaunch({ XPC_SERVICE_NAME: "com.amhra.bot" }, false)).toBe(false);
		expect(shouldLaunch({ INVOCATION_ID: "abc" }, false)).toBe(false);
	});
	test("a run with no terminal and no service manager still gets one", () => {
		expect(shouldLaunch({}, false)).toBe(true);
	});
	test("the supervisor the launcher starts never starts another", () => {
		expect(shouldLaunch({ AMHRA_LAUNCHER: "1" }, true)).toBe(false);
		expect(shouldLaunch({ AMHRA_LAUNCHER: "0" }, true)).toBe(false);
	});
});
