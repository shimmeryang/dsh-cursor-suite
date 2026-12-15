/** Curated model families and their Cursor reasoning variants. */

const EFFORT_NAMES = Object.freeze({ none: "None", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max" });

// IDs stay compatible with sessions created before the separate effort picker.
const FAMILIES = Object.freeze([
	{ id: "grok-4.7-high-fast", name: "Grok 4.7 Fast", prefix: "grok-4.7", suffix: "-fast", defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh"] },
	{ id: "gemini-4-neon-high", name: "Gemini 4 Neon", prefix: "gemini-4-neon", suffix: "", defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh"] },
	{ id: "gpt-6.2-sol-high", name: "GPT-6.2 Sol", prefix: "gpt-6.2-sol", suffix: "", defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max"] },
	{ id: "gemini-4-carbon-high", name: "Gemini 4 Carbon", prefix: "gemini-4-carbon", suffix: "", defaultEffort: "high", efforts: ["low", "medium", "high"] },
	{ id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen", prefix: "gemini-4-hydrogen", suffix: "", defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh"] },
	{ id: "gemini-4-argon-medium", name: "Gemini 4 Argon", prefix: "gemini-4-argon", suffix: "", defaultEffort: "medium", efforts: ["low", "medium", "high"] },
	{ id: "gpt-6.3-astra-high", name: "GPT-6.3 Astra", prefix: "gpt-6.3-astra", suffix: "", defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max"] },
	{ id: "gpt-6.1-terra-max", name: "GPT-6.1 Terra", prefix: "gpt-6.1-terra", suffix: "", defaultEffort: "max", efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
].map((family) => Object.freeze({ ...family, efforts: Object.freeze(family.efforts) })));

/** Stable model IDs exposed in the DSH picker and Cursor settings panel. */
export const ALLOWED_CURSOR_MODEL_IDS = Object.freeze(FAMILIES.map((family) => family.id));

/** Offline entries retain only the original default variant of each family. */
export const FALLBACK_CURSOR_MODELS = Object.freeze(FAMILIES.map((family) => Object.freeze({
	id: family.id, name: family.name, contextWindow: 200000,
})));

/**
 * Keep allowlisted entries in discovery order.
 * @param {readonly { id?: unknown }[] | undefined} models Discovered entries.
 * @param {Iterable<string> | undefined} allowed IDs to keep; curated IDs when omitted.
 * @returns {object[]} Entries whose ID is allowed.
 */
export function filterAllowedCursorModels(models, allowed) {
	const allowedIds = allowed instanceof Set ? allowed : new Set(allowed ?? ALLOWED_CURSOR_MODEL_IDS);
	return (models ?? []).filter((model) => typeof model?.id === "string" && allowedIds.has(model.id));
}

/**
 * Describe native DSH reasoning controls using exact IDs in the live catalog.
 * @param {string} model Model ID retained in DSH sessions.
 * @param {readonly { id: string }[] | undefined} discovered Full live catalog; omitted for offline defaults.
 * @returns {object | undefined} Family display name and supported reasoning metadata.
 */
export function cursorModelControls(model, discovered) {
	const family = FAMILIES.find((entry) => entry.id === model);
	if (family === undefined) return undefined;
	const available = discovered === undefined ? undefined : new Set(discovered.map((entry) => entry.id));
	const efforts = family.efforts.filter((effort) => available === undefined || available.has(`${family.prefix}-${effort}${family.suffix}`));
	if (!efforts.includes(family.defaultEffort)) return undefined;
	return {
		name: family.name,
		reasoning: { efforts: efforts.map((id) => ({ id, name: EFFORT_NAMES[id] })), defaultEffort: family.defaultEffort },
	};
}

/**
 * Resolve one selected effort to the exact Cursor wire model ID.
 * @param {string} model Stable DSH model ID (or an unchanged legacy raw ID).
 * @param {string | undefined} effort Selected effort; omission preserves the original default.
 * @param {object | undefined} reasoning Metadata bound to the current catalog.
 * @returns {string} Cursor model ID, keeping Fast and non-Fast variants separate.
 * @throws {RangeError} When the explicit effort is unsupported for this model.
 */
export function cursorModelForEffort(model, effort, reasoning) {
	if (effort === undefined) return model;
	const family = FAMILIES.find((entry) => entry.id === model);
	if (family === undefined || !family.efforts.includes(effort) || !reasoning?.efforts.some((entry) => entry.id === effort)) {
		throw new RangeError(`Cursor model "${model}" does not support reasoning effort "${effort}"`);
	}
	return `${family.prefix}-${effort}${family.suffix}`;
}
