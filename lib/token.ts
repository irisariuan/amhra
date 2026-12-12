import { randomInt } from "node:crypto";

const TOKEN_ALPHABET =
	"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/**
 * Makes a random token of `length` letters and digits for sessions and
 * dashboard links.
 *
 * Each character comes from the operating system's secure random source
 * (`crypto.randomInt`), never `Math.random()`. Math.random is a fast,
 * predictable generator: anyone who can see a handful of its outputs — and
 * every Discord user can mint a dashboard link, which carries one — can work
 * out its state and predict the tokens it hands to other people next.
 * `randomInt` also picks each character with equal odds, so a 64-character
 * token carries about 381 bits of randomness and a 48-character one about 285.
 */
export function generateToken(length: number): string {
	if (!Number.isInteger(length) || length < 1) {
		throw new RangeError(`Token length must be a positive integer, got ${length}`);
	}
	let token = "";
	for (let i = 0; i < length; i++) {
		token += TOKEN_ALPHABET[randomInt(TOKEN_ALPHABET.length)];
	}
	return token;
}
