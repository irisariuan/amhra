import { isDeepStrictEqual } from "node:util";

/**
 * How a save from the dashboard's administration page changes setting.json.
 *
 * A key missing from setting.json means "use the default", which the
 * dashboard shows differently from a value someone chose, even one equal to
 * the default. So a save has to be able to take a key out again, which a
 * plain merge cannot: `$unset` names the keys to remove.
 */
export interface SettingPatchRules {
	/** Keys the API writes: the ones GlobalSettingSchema describes */
	writable: ReadonlySet<string>;
	/** Credentials, which the dashboard can neither read nor change */
	privateKeys: ReadonlySet<string>;
	/** Keys setting.json cannot do without, so cannot be removed */
	required: ReadonlySet<string>;
}

/** Reads `$unset` from a request body; null when it is not a list of keys. */
export function unsetKeysFrom(body: unknown): string[] | null {
	if (typeof body !== "object" || body === null) return [];
	const unset = (body as Record<string, unknown>).$unset;
	if (unset === undefined) return [];
	if (!Array.isArray(unset) || !unset.every((key) => typeof key === "string")) {
		return null;
	}
	return unset;
}

/**
 * The next setting.json: `current` with the writable, public keys of `patch`
 * put in and the keys in `unset` taken out. Returns an error naming a key
 * that may not be removed rather than quietly keeping it. Keys the API does
 * not describe are left as they are, so legacy values survive an edit.
 *
 * An emptied text is a setting taken out: nothing means anything else by it.
 */
export function applySettingPatch(
	current: Record<string, unknown>,
	patch: Record<string, unknown>,
	unset: readonly string[],
	rules: SettingPatchRules,
): { next: Record<string, unknown> } | { error: string } {
	for (const key of unset) {
		if (!rules.writable.has(key) || rules.privateKeys.has(key)) {
			return { error: `${key} is not a setting the dashboard can change` };
		}
		if (rules.required.has(key)) return { error: `${key} is required` };
		if (key in patch) return { error: `${key} is both set and unset` };
	}
	const next: Record<string, unknown> = { ...current };
	for (const [key, value] of Object.entries(patch)) {
		if (!rules.writable.has(key) || rules.privateKeys.has(key)) continue;
		if (value === "" && rules.required.has(key)) return { error: `${key} is required` };
		if (value === "") delete next[key];
		else next[key] = value;
	}
	for (const key of unset) delete next[key];
	return { next };
}

/** The settings a save changed, by name: values stay out of the log. */
export function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
	return [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((key) => !isDeepStrictEqual(before[key], after[key]))
		.sort();
}
