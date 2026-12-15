/**
 * Curated Cursor model catalog for dsh-cursor-suite.
 *
 * Cursor's GetUsableModels endpoint returns hundreds of named reasoning-effort
 * variants, which makes the DSH model picker unusable. Only the ids below are
 * exposed to DSH; routing for an already-selected model is untouched.
 */

/** Cursor model ids exposed in the DSH model picker and Cursor settings panel. */
export const ALLOWED_CURSOR_MODEL_IDS = Object.freeze([
	"grok-4.7-high-fast",
	"gemini-4-neon-high",
	"gpt-6.2-sol-high",
	"gemini-4-carbon-high",
	"gemini-4-hydrogen-high",
	"gemini-4-argon-medium",
	"gpt-6.3-astra-high",
	"gpt-6.1-terra-max",
]);

/**
 * Offline catalog used when GetUsableModels is unreachable or returns none of
 * the curated ids. Mirrors the live entries' display names.
 */
export const FALLBACK_CURSOR_MODELS = Object.freeze([
	Object.freeze({ id: "grok-4.7-high-fast", name: "Grok 4.7 High Fast", contextWindow: 200000 }),
	Object.freeze({ id: "gemini-4-neon-high", name: "Gemini 4 Neon High", contextWindow: 200000 }),
	Object.freeze({ id: "gpt-6.2-sol-high", name: "GPT-6.2 Sol High", contextWindow: 200000 }),
	Object.freeze({ id: "gemini-4-carbon-high", name: "Gemini 4 Carbon High", contextWindow: 200000 }),
	Object.freeze({ id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen High", contextWindow: 200000 }),
	Object.freeze({ id: "gemini-4-argon-medium", name: "Gemini 4 Argon Medium", contextWindow: 200000 }),
	Object.freeze({ id: "gpt-6.3-astra-high", name: "GPT-6.3 Astra High", contextWindow: 200000 }),
	Object.freeze({ id: "gpt-6.1-terra-max", name: "GPT-6.1 Terra Max", contextWindow: 200000 }),
]);

/**
 * Keep only allowlisted model entries, preserving their order.
 * @param {readonly { id?: unknown }[] | undefined} models Discovered or fallback entries.
 * @param {Iterable<string> | undefined} allowed Ids to keep; the curated list when omitted.
 * @returns {object[]} Entries whose id is in the allowlist.
 */
export function filterAllowedCursorModels(models, allowed) {
	const allowedIds = allowed instanceof Set ? allowed : new Set(allowed ?? ALLOWED_CURSOR_MODEL_IDS);
	return (models ?? []).filter((model) => typeof model?.id === "string" && allowedIds.has(model.id));
}
