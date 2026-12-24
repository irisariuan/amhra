import { connect } from "node:net";
import { proxyList } from "./proxyStore";

/**
 * The ways out to YouTube, from the dashboard's Proxies card, or
 * `YOUTUBE_PROXIES` in `.env` while that is empty (proxyStore.ts).
 *
 * YouTube refuses some server addresses whichever client asks ("Sign in to
 * confirm you're not a bot"), and then only another outgoing address helps.
 * The list holds proxies, separated by commas or spaces, tried in that order;
 * `direct` stands for this machine's own address. The Rust programs are handed
 * it and read it themselves (`rust/amhra-fetch/src/proxy.rs`).
 */
export interface Route {
	/** For errors: `proxy 2`, by its place in the list. Empty with no list. */
	label: string;
	/** Undefined is a direct connection. */
	proxy?: URL;
}

/** The schemes yt-dlp and the Rust programs both take, and their usual ports */
const PORTS: Record<string, number> = {
	"http:": 80,
	"https:": 443,
	"socks5:": 1080,
	"socks5h:": 1080,
};

/** How long a proxy may take to accept a connection before it is passed over */
const REACH_TIMEOUT_MS = 3000;

/**
 * The routes to try, in order; never empty.
 *
 * A bad entry throws rather than being skipped, so a typing mistake does not
 * quietly send traffic another way. The error gives its place and does not
 * quote it, as it may hold a login.
 */
export function youtubeRoutes(list = proxyList()): Route[] {
	const entries = list.split(/[\s,]+/).filter(Boolean);
	if (entries.length === 0) return [{ label: "" }];
	return entries.map((entry, index) => {
		if (entry.toLowerCase() === "direct") return { label: "direct" };
		const proxy = URL.canParse(entry) ? new URL(entry) : undefined;
		if (!proxy?.hostname || !(proxy.protocol in PORTS)) {
			throw new Error(
				`Entry ${index + 1} of YOUTUBE_PROXIES is not a proxy address: use http://, https://, socks5:// or socks5h:// with a host and port, or the word direct`,
			);
		}
		return { label: `proxy ${index + 1}`, proxy };
	});
}

/**
 * One proxy's address as typed on the dashboard, tidied to go in a list: null
 * when it is not one. `direct` stays as it is.
 */
export function readProxy(text: string): string | null {
	const entry = text.trim();
	if (entry.toLowerCase() === "direct") return "direct";
	if (/\s/.test(entry) || !URL.canParse(entry)) return null;
	const { protocol, username, password, host, hostname, port } = new URL(entry);
	if (!(protocol in PORTS) || !hostname || /[,%]/.test(hostname)) return null;
	const login = username || password ? `${username}${password ? `:${password}` : ""}@` : "";
	// A comma would end the entry in a list.
	return `${protocol}//${login.replaceAll(",", "%2C")}${host}${port ? "" : `:${PORTS[protocol]}`}`;
}

/**
 * Tells apart routes that YouTube may see as different addresses. With the
 * username, as many providers pick the address by it.
 */
export function routeIdentity({ proxy }: Route): string {
	if (!proxy) return "direct";
	return `${proxy.protocol}//${proxy.username}@${proxy.hostname}:${proxy.port || PORTS[proxy.protocol]}`;
}

/** Whether the route's proxy accepts connections at all */
export function reachable({ proxy }: Route): Promise<boolean> {
	if (!proxy) return Promise.resolve(true);
	return new Promise((resolve) => {
		const socket = connect({
			// An IPv6 host is written in brackets, which only a URL wants.
			host: proxy.hostname.replace(/^\[|\]$/g, ""),
			port: Number(proxy.port) || PORTS[proxy.protocol],
		});
		const settle = (answer: boolean) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(answer);
		};
		const timer = setTimeout(() => settle(false), REACH_TIMEOUT_MS);
		socket.once("connect", () => settle(true));
		socket.on("error", () => settle(false));
	});
}

/**
 * The environment that makes yt-dlp take this route. Not `--proxy`, because
 * anyone on the machine can read a process's arguments.
 */
export function routeEnv({ proxy }: Route): NodeJS.ProcessEnv {
	if (!proxy) return process.env;
	return {
		...process.env,
		http_proxy: proxy.href,
		https_proxy: proxy.href,
		all_proxy: proxy.href,
		// An exception meant for other programs must not send YouTube around it.
		no_proxy: "",
		NO_PROXY: "",
	};
}

/** `text` with the route named, and without its proxy's login */
export function explainRoute({ label, proxy }: Route, text: string): string {
	const login = proxy?.href.match(/^[^/]*:\/\/([^/]+)@/)?.[1];
	const shown = login ? text.replaceAll(login, "***") : text;
	return label ? `[${label}] ${shown}` : shown;
}
