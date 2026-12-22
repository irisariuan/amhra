import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which voice channel the person running a command is in, for the length of
 * that command.
 *
 * With helpers, one server can have several bots playing, one per channel.
 * Every command still says only "this server", so "the player" and "the
 * connection" have to mean the ones in the caller's channel. Rather than teach
 * every command that, the command runs inside this scope and the lookups in
 * lib/voice/core.ts consult it: a helper sitting in the caller's channel
 * answers, and otherwise the main bot does, exactly as before helpers.
 *
 * Anything outside a command (the dashboard, the sweeps) runs with no scope
 * and means the main bot. A voice command said to a helper runs in its scope.
 */
export interface VoiceScope {
	guildId: string;
	channelId: string;
}

const storage = new AsyncLocalStorage<VoiceScope>();

/** Run `body` as a command from someone in this voice channel. */
export function withVoiceScope<T>(scope: VoiceScope | null, body: () => T): T {
	return scope ? storage.run(scope, body) : body();
}

/**
 * Run `body` as nobody's command. A timer started inside a command keeps that
 * command's scope for as long as it runs, long after the caller has moved on.
 */
export function withoutVoiceScope<T>(body: () => T): T {
	return storage.exit(body);
}

/** The caller's voice channel in this server, if a command is running. */
export function scopedChannel(guildId: string | null | undefined): string | null {
	const scope = storage.getStore();
	return scope && guildId && scope.guildId === guildId ? scope.channelId : null;
}

/** The scope for an interaction's member, if they are in voice. */
export function scopeOf(interaction: {
	guildId: string | null;
	member?: unknown;
}): VoiceScope | null {
	const member = interaction.member as { voice?: { channelId?: string | null } } | null | undefined;
	const channelId = member?.voice?.channelId;
	return interaction.guildId && channelId ? { guildId: interaction.guildId, channelId } : null;
}
