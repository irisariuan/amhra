import { ChannelType, type VoiceBasedChannel, type VoiceState } from "discord.js";
import type { CustomClient } from "../custom";
import { JoinRefused, runningFleet } from "../fleet/fleet";
import { serverValue } from "../serverSetting";
import { logger } from "../log/logger";
import {
	channelsAwaitingBot,
	heldOff,
	helperUnused,
	noteAutoJoined,
	noteHelperJoin,
	passing,
	seatHelper,
} from "./alwaysOn";
import { HELPER_RETRY_MS } from "./alwaysOnPlan";
import { planFollow } from "./autoJoinPlan";
import { getAudioPlayer, getConnection, joinVoice } from "./core";
import { joinHelperVoice, pendingHelperChannels, voiceProblem, voiceReady } from "./native";
import { guildLanguage } from "./voiceCommands";

const log = logger("voice");

let boundClient: CustomClient | null = null;

/**
 * Follow members into voice, in guilds that turned on auto-join (dashboard Server settings).
 *
 * A bot already in a channel of the guild stays put, so someone opening a
 * second call never pulls it away from the first: a free helper goes there
 * instead (lib/voice/autoJoinPlan.ts). Call once at boot.
 */
export function bindAutoJoin(client: CustomClient) {
	if (boundClient === client) return;
	boundClient = client;
	client.on("voiceStateUpdate", (before, after) => follow(client, before, after));
}

function follow(client: CustomClient, before: VoiceState, after: VoiceState) {
	const channel = after.channel;
	if (!channel || before.channelId === after.channelId) return;
	if (after.member?.user.bot) return;
	const guild = after.guild;
	if (!serverValue(guild.id, "autoJoin")) return;
	if (channel.id === guild.afkChannelId || !channel.joinable) return;
	const ready = voiceReady();
	if (!ready && voiceProblem() === "missing") return;
	// The connection is registered the moment a join starts, so two members
	// arriving together still make one join between them.
	const connectedTo = getConnection(guild.id)?.channelId;
	const seatedIn = guild.members.me?.voice.channelId;
	const fleet = runningFleet();
	const awaiting = channelsAwaitingBot(client, guild.id);
	const planned = planFollow({
		channelId: channel.id,
		mainIn: [connectedTo, seatedIn].filter((id) => !!id) as string[],
		helpersIn: fleet?.seatedChannels(guild.id) ?? [],
		helpersGoing: pendingHelperChannels(guild.id),
		freeHelpers: fleet?.freeHelpers(guild.id) ?? 0,
		awaiting,
	});
	// Helpers have a voice program of their own, which works while the main bot's is down
	const bot = planned !== "main" || ready ? planned : fleet?.hasFreeHelper(guild.id) ? "helper" : null;
	if (bot === "main") sendMain(client, channel);
	else if (bot === "helper") sendHelper(client, channel, awaiting.includes(channel.id));
}

function sendMain(client: CustomClient, channel: VoiceBasedChannel) {
	const { guild } = channel;
	log.info(`Auto-joining channel ${channel.id}`, { guild: guild.id });
	joinVoice(channel);
	getAudioPlayer(client, guild.id, channel, guildLanguage(guild));
}

/** Channels a helper could not get into, and until when none is sent there. */
const refusedUntil = new Map<string, number>();

function sendHelper(client: CustomClient, channel: VoiceBasedChannel, awaited: boolean) {
	// A stage would take a helper in as audience
	if (channel.type !== ChannelType.GuildVoice) return;
	const guild = channel.guild.id;
	// Each try keeps a helper busy until it times out
	if (Date.now() < (refusedUntil.get(channel.id) ?? 0) || heldOff(guild, channel.id)) return;
	refusedUntil.delete(channel.id);
	log.info(`Auto-join: sending a helper to channel ${channel.id}`, { guild });
	joinHelperVoice(channel).then(
		(seat) => {
			if (awaited) noteHelperJoin(guild, channel.id);
			noteAutoJoined(seat);
			// After whoever shares this join has said so (callHelper): their
			// helper stays, even if they stepped out meanwhile
			setImmediate(() => {
				const empty = !channel.members.some((member) => !member.user.bot);
				if (empty && helperUnused(seat)) {
					log.info(`Auto-join: everyone left channel ${channel.id} meanwhile`, { guild });
					seat.disconnect();
				} else {
					seatHelper(client, seat);
				}
			});
		},
		(error: unknown) => {
			if (awaited) noteHelperJoin(guild, channel.id, error);
			// Another channel took the last one first: nothing is wrong
			if (error instanceof JoinRefused && error.reason === "noFreeBot") return;
			if (!passing(error)) refusedUntil.set(channel.id, Date.now() + HELPER_RETRY_MS);
			log.warn(`Auto-join: no helper could join channel ${channel.id}`, { guild, error });
		},
	);
}
