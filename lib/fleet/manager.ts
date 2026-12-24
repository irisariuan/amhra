import type { CustomAudioPlayer, CustomClient } from "../custom";
import { languageText } from "../language";
import { logger } from "../log/logger";
import { withTimeout } from "../serverAccess";
import { helperSeatLost } from "../voice/alwaysOn";
import { bindHelperVoice, nativeVoiceActive } from "../voice/native";
import { bindHelperVoiceCommands } from "../voice/voiceCommands";
import { fleet, runningFleet, stopFleet, type Fleet } from "./fleet";
import { helperConfigs } from "./helpers";
import { proxyList } from "../voice/proxyStore";
import { type SidecarEvent, syncProxies } from "../voice/sidecar";

const log = logger("helpers");

/**
 * Starting the helper fleet and keeping its list of helpers in step with the
 * database.
 *
 * Helpers play through the Rust voice path only, so nothing starts unless that
 * path is on (`USE_RUST_VOICE`) and at least one helper is added. Adding or
 * removing one from the dashboard calls {@link refreshHelpers}, which logs the
 * new list in without a restart.
 */

let boundClient: CustomClient | null = null;
let boundFleet: Fleet | null = null;

/** Tell a helper's channel why its music stopped, when it was not asked to. */
function onHelperLeft(
	{ guildId, channelId }: { guildId: string; channelId: string },
	reason: string,
	player: CustomAudioPlayer | null,
	hadMusic: boolean,
) {
	helperSeatLost(guildId, channelId, reason);
	if (!player || !hadMusic || reason !== "moved") return;
	const channel = player.channel;
	if (!channel?.isSendable()) return;
	channel
		.send(languageText("helper_moved", player.currentLanguage))
		.catch((error) => log.warn("Could not say why a helper stopped", { error }));
}

/** How long one refresh waits for the database before giving up. */
const HELPER_READ_MS = 10_000;

/** The refresh running now, so the next one waits for it. */
let refreshing: Promise<void> = Promise.resolve();

/**
 * Load the helpers and start the fleet when there are any. Safe to call often:
 * refreshes run one at a time, so an older read never lands after a newer one.
 */
export function refreshHelpers(client: CustomClient | null = boundClient): Promise<void> {
	if (client) boundClient = client;
	refreshing = refreshing.then(applyHelpers, applyHelpers);
	return refreshing;
}

async function applyHelpers(): Promise<void> {
	if (!nativeVoiceActive()) return;
	let configs: Awaited<ReturnType<typeof helperConfigs>>;
	try {
		// Bounded, so one stuck read cannot hold up every later refresh
		const read = await withTimeout(helperConfigs(), HELPER_READ_MS);
		if (!read) throw new Error(`no answer in ${HELPER_READ_MS} ms`);
		configs = read;
	} catch (error) {
		log.error("Could not read the helper bots", { error });
		return;
	}
	if (!configs.length) {
		// Nothing to log in. A running fleet logs everyone out but stays up,
		// so adding one again is instant.
		runningFleet()?.setBots([]);
		return;
	}
	const running = fleet();
	if (!running) {
		log.warn("Helper bots are added but the amhra-fleet binary is missing. Build it with: bun run build:native");
		return;
	}
	if (boundFleet !== running) {
		boundFleet = running;
		bindHelperVoice(running, onHelperLeft);
		bindHelperVoiceCommands(running);
		// A helper's sidecar that has just started has the list the fleet
		// started with, which may be an old one.
		running.on("voice", ({ botId, event }: { botId: string; event: SidecarEvent }) => {
			if (event.type === "hello") running.voice(botId, { type: "setProxies", proxies: proxyList() });
		});
	}
	running.setBots(configs);
	log.info(`${configs.length} helper bot${configs.length === 1 ? "" : "s"} configured`);
}

/** Hand a changed list of proxies to everything that streams. */
export function applyProxies() {
	syncProxies();
	runningFleet()?.broadcast({ type: "setProxies", proxies: proxyList() });
}

export function stopHelpers() {
	stopFleet();
	boundFleet = null;
}
