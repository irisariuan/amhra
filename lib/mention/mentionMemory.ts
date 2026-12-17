import { readSetting } from "../setting";
import { REMEMBER_FOR_MS, VoiceMemory } from "../voice/voiceMemory";

/**
 * Members' recent typed requests to the bot, by guild, channel and member, so
 * "a bit louder" follows "set the volume to 40" when typed too. Kept only for
 * those whose "follow-ups" privacy choice (`voiceMemory`) is on, in memory,
 * for a minute. Apart from mentionCommands.ts so lib/privacy.ts can clear it
 * without importing the whole mention handler.
 */
export const mentionMemory = new VoiceMemory(() => readSetting().VOICE_MEMORY_MS ?? REMEMBER_FOR_MS);

/** Forget what they typed lately, in every guild and channel. */
export function forgetMentionMemory(userId: string) {
	mentionMemory.forgetWhere((key) => key.endsWith(`:${userId}`));
}
