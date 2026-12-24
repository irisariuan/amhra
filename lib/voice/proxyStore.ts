import { randomUUID } from "node:crypto";
import { openToken, sealToken } from "../fleet/helpers";
import { logger } from "../log/logger";
import { secret } from "../secrets";
import { settingStore } from "../settingStore";

const log = logger("download");

/**
 * The proxies added on the dashboard, tried in their order.
 *
 * An address usually holds a login, so it is stored encrypted, as the helper
 * bots' tokens are and with the same key (HELPER_TOKEN_KEY). A file rather
 * than the database: a download should not wait on Postgres.
 */
interface StoredProxy {
	id: string;
	label: string | null;
	enabled: boolean;
	/** The address, encrypted. Left out for this machine's own address. */
	sealed?: string;
}

/** One proxy, with its address opened: for the bot only, never the dashboard. */
export interface ProxyRecord {
	id: string;
	label: string | null;
	enabled: boolean;
	/** `direct` for this machine's own; null when this key cannot open it */
	address: string | null;
}

export const MAX_PROXIES = 20;

const store = settingStore<{ proxies: StoredProxy[] }>(`${process.cwd()}/data/youtubeProxies.json`);
const ALL = "*";

/** Point the store at another file, for tests. */
export const useProxyFile = store.use;

const stored = () => store.get(ALL).proxies ?? [];
const save = (proxies: StoredProxy[]) => store.replace(ALL, proxies.length ? { proxies } : {});

export function listProxies(): ProxyRecord[] {
	return stored().map(({ sealed, ...rest }) => ({
		...rest,
		address: sealed === undefined ? "direct" : openToken(sealed),
	}));
}

/** `YOUTUBE_PROXIES` from `.env`, which counts while the dashboard has none. */
export const envProxies = () => secret("YOUTUBE_PROXIES") ?? "";

/**
 * The list in use, written like `YOUTUBE_PROXIES`. With all of the dashboard's
 * turned off, that is a direct connection and not the list in `.env`.
 */
export function proxyList(): string {
	const proxies = listProxies();
	if (!proxies.length) return envProxies();
	const unreadable = proxies.filter(({ enabled, address }) => enabled && !address).length;
	if (unreadable) {
		log.warn(`${unreadable} of the proxies cannot be read with this HELPER_TOKEN_KEY and are left out; add them again`);
	}
	return proxies.flatMap(({ enabled, address }) => (enabled && address ? [address] : [])).join(",") || "direct";
}

/**
 * Add one at the end. `address` comes from `readProxy`. Throws
 * `MissingHelperKey` when there is no key to encrypt it with.
 */
export function addProxy(address: string, label: string | null): { id: string } | { error: "already-added" | "full" } {
	const proxies = stored();
	if (proxies.length >= MAX_PROXIES) return { error: "full" };
	if (listProxies().some((proxy) => proxy.address === address)) return { error: "already-added" };
	const sealed = address === "direct" ? {} : { sealed: sealToken(address) };
	const proxy: StoredProxy = { id: randomUUID(), label, enabled: true, ...sealed };
	save([...proxies, proxy]);
	return { id: proxy.id };
}

export function setProxyEnabled(id: string, enabled: boolean): boolean {
	const proxies = stored();
	if (!proxies.some((proxy) => proxy.id === id)) return false;
	save(proxies.map((proxy) => (proxy.id === id ? { ...proxy, enabled } : proxy)));
	return true;
}

export function removeProxy(id: string): boolean {
	const proxies = stored();
	const rest = proxies.filter((proxy) => proxy.id !== id);
	if (rest.length === proxies.length) return false;
	save(rest);
	return true;
}

/** Put them in this order. False when `ids` are not exactly those there are. */
export function orderProxies(ids: string[]): boolean {
	const byId = new Map(stored().map((proxy) => [proxy.id, proxy]));
	const next = [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);
	if (next.length !== byId.size || ids.length !== byId.size) return false;
	save(next);
	return true;
}

