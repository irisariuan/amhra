import { Language } from "./interaction";
import { languageText } from "./language";

export const misc = {
	errorMessageObj(language: Language) {
		return {
			content: languageText("error", language),
			ephemeral: true,
		};
	},
	/**
	 * A random token of n letters and digits, for session and visitor logins.
	 * Uses the system's secure random source: Math.random is predictable, so
	 * tokens made with it could be guessed. Bytes of 248 and above are thrown
	 * away so that every letter is equally likely (248 = 4 x 62).
	 */
	generateToken(n: number) {
		const chars =
			"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
		const limit = 256 - (256 % chars.length);
		let token = "";
		while (token.length < n) {
			for (const byte of crypto.getRandomValues(new Uint8Array(n))) {
				if (byte < limit) token += chars[byte % chars.length];
				if (token.length === n) break;
			}
		}
		return token;
	},
	removeBearer(input: string) {
		if (input.startsWith("Bearer ")) {
			return input.slice(7);
		}
		return input;
	},
};
