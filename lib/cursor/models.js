/**
 * Cursor model families, lookup helpers and the built-in default selection.
 *
 * Cursor's GetUsableModels returns effort variants (e.g. `gpt-6.3-astra-low`)
 * as separate models. DSH shows one family entry and exposes the efforts through
 * its native reasoning menu; a family's canonical DSH id is the wire id of its
 * default effort. Variant names are derived from that catalog and are not a
 * second, independent listing.
 */

const EFFORT_NAMES = Object.freeze({
	none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max",
});
const EFFORT_ORDER = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const DEFAULT_EFFORT_PREFERENCE = Object.freeze(["high", "medium", "max", "xhigh", "low", "none", "minimal"]);

// Sessions created before the separate effort picker keep these eight ids.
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

/** Default selected DSH model ids: the original eight families. */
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
 * Split one Cursor catalog id into its family base and rendering flags.
 * @param {string} id Cursor model id.
 * @returns {{ base: string, effort?: string, thinking: boolean, fast: boolean } | undefined}
 */
export function parseCursorVariant(id) {
	if (typeof id !== "string" || id.length === 0 || id === "default") return undefined;
	const tokens = id.split("-");
	let fast = false;
	let thinking = false;
	let effort;
	if (tokens.at(-1) === "fast") { fast = true; tokens.pop(); }
	if (tokens.at(-1) === "thinking") { thinking = true; tokens.pop(); }
	if (tokens.at(-1) === "high" && tokens.at(-2) === "extra") {
		effort = "xhigh"; tokens.pop(); tokens.pop();
	} else if (EFFORT_ORDER.includes(tokens.at(-1))) {
		effort = tokens.pop();
	}
	if (!thinking && tokens.at(-1) === "thinking") { thinking = true; tokens.pop(); }
	const base = tokens.join("-");
	if (base.length === 0) return undefined;
	return { base, ...(effort === undefined ? {} : { effort }), thinking, fast };
}

/** Remove the effort words Cursor appends to display names. */
function stripEffortWords(value) {
	let text = String(value ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
	let tail = "";
	const parenthetical = text.match(/^(.*?)(\s*\([^()]*\))\s*$/);
	if (parenthetical !== null) {
		text = parenthetical[1].trim();
		tail = parenthetical[2];
	}
	for (;;) {
		const next = text.replace(/\s+(?:(?:No\s+)?Thinking|Extra[ -]?High|High|Medium|Low|Max|None|Minimal|Fast)$/i, "").trim();
		if (next === text) break;
		text = next;
	}
	return (text + tail).trim();
}

function displayNameFromId(id) {
	const tokens = id.split("-");
	const words = tokens.map((token) => {
		if (/^\d+(?:\.\d+)*$/.test(token)) return token;
		if (token === "gpt") return "GPT";
		return token.charAt(0).toUpperCase() + token.slice(1);
	});
	return words[0] === "GPT" && /^\d/.test(words[1] ?? "") ? `GPT-${words[1]} ${words.slice(2).join(" ")}`.trim() : words.join(" ");
}

/** Human-facing family name derived from one of its variants' display names. */
function familyDisplayName(group, wireName) {
	const cleaned = stripEffortWords(wireName);
	let base = cleaned.length > 0 ? cleaned : group.base;
	if (base === base.toLowerCase() && base.includes("-") && !/\s/.test(base)) {
		base = displayNameFromId(group.base);
	}
	const suffix = (group.thinking && !/thinking/i.test(base) ? " Thinking" : "")
		+ (group.fast && !/fast/i.test(base) ? " Fast" : "");
	return (base + suffix).trim();
}

function legacyFamilyFor(group) {
	return FAMILIES.find((family) => family.prefix === group.base
		&& (family.suffix === "-fast") === group.fast && !group.thinking);
}

function legacyReasoning(family, availableEfforts) {
	const efforts = family.efforts.filter((effort) => availableEfforts === undefined || availableEfforts.has(effort));
	if (!efforts.includes(family.defaultEffort)) return undefined;
	const variants = Object.fromEntries(efforts.map((effort) => [effort, `${family.prefix}-${effort}${family.suffix}`]));
	return {
		efforts: efforts.map((id) => ({ id, name: EFFORT_NAMES[id] })),
		defaultEffort: family.defaultEffort,
		variants,
	};
}

function compareVersion(left, right) {
	const length = Math.max(left.length, right.length);
	for (let index = 0; index < length; index++) {
		const delta = (left[index] ?? 0) - (right[index] ?? 0);
		if (delta !== 0) return delta;
	}
	return 0;
}

/** Offline catalog from the curated definitions, retaining every defined effort. */
export function legacyCursorFamilyCatalog() {
	return FAMILIES.map((family) => ({
		id: family.id, name: family.name, newest: true,
		reasoning: legacyReasoning(family),
	}));
}

/**
 * Build the full selectable family catalog from a Cursor discovery response.
 * @param {readonly { id: string, name?: string, displayNameShort?: string }[] | undefined} models
 * @returns {object[]} families with canonical id, display name, `newest` and reasoning metadata.
 */
export function buildCursorFamilyCatalog(models) {
	const groups = new Map();
	for (const model of models ?? []) {
		if (model === null || typeof model !== "object" || typeof model.id !== "string" || model.id === "default") continue;
		const parsed = parseCursorVariant(model.id);
		if (parsed === undefined) continue;
		const key = parsed.base + (parsed.thinking ? "|thinking" : "") + (parsed.fast ? "|fast" : "");
		let group = groups.get(key);
		if (group === undefined) {
			group = { base: parsed.base, thinking: parsed.thinking, fast: parsed.fast, variants: [] };
			groups.set(key, group);
		}
		group.variants.push({
			id: model.id,
			...(parsed.effort === undefined ? {} : { effort: parsed.effort }),
			name: String(model.displayNameShort || model.name || model.id),
		});
	}

	const catalog = [];
	const entries = [];
	for (const group of groups.values()) {
		const legacy = legacyFamilyFor(group);
		const effortsByEffort = new Map();
		for (const variant of group.variants) {
			if (variant.effort !== undefined && EFFORT_ORDER.includes(variant.effort) && !effortsByEffort.has(variant.effort)) {
				effortsByEffort.set(variant.effort, variant);
			}
		}
		if (legacy !== undefined) {
			const reasoning = legacyReasoning(legacy, new Set(effortsByEffort.keys()));
			if (reasoning === undefined) continue;
			const representative = effortsByEffort.get(reasoning.defaultEffort) ?? group.variants[0];
			const family = { id: legacy.id, name: familyDisplayName(group, representative.name), newest: false, reasoning };
			catalog.push(family);
			entries.push({ family, group });
			continue;
		}
		if (effortsByEffort.size === 0) {
			const only = group.variants[0];
			if (only !== undefined) {
				const family = { id: only.id, name: familyDisplayName(group, only.name), newest: false };
				catalog.push(family);
				entries.push({ family, group });
			}
			continue;
		}
		const efforts = EFFORT_ORDER.filter((effort) => effortsByEffort.has(effort));
		const defaultEffort = DEFAULT_EFFORT_PREFERENCE.find((effort) => efforts.includes(effort)) ?? efforts[0];
		const representative = effortsByEffort.get(defaultEffort);
		const variants = Object.fromEntries(efforts.map((effort) => [effort, effortsByEffort.get(effort).id]));
		const family = {
			id: variants[defaultEffort],
			name: familyDisplayName(group, representative.name),
			newest: false,
			reasoning: {
				efforts: efforts.map((id) => ({ id, name: EFFORT_NAMES[id] })),
				defaultEffort,
				variants,
			},
		};
		catalog.push(family);
		entries.push({ family, group });
	}

	// "Newest" means the highest major.minor generation within its model line
	// (for example GPT-6.3 Astra vs GPT-6.2 Astra). Older generations fold away.
	const lines = new Map();
	for (const group of groups.values()) {
		const tokens = group.base.replace(/^cursor-/, "").split("-");
		const lineTokens = [];
		const numberTokens = [];
		for (const token of tokens) {
			const normalized = token.replace(/^(\d+)p(\d+)$/, "$1.$2");
			if (/^\d+(?:\.\d+)*$/.test(normalized)) numberTokens.push(normalized);
			else lineTokens.push(token);
		}
		const line = lineTokens.join("-")
			+ (group.thinking ? "|thinking" : "")
			+ (group.fast ? "|fast" : "");
		// Compare every numeric generation segment (4.7 > 4.6, 6.3 > 6.2.1).
		const version = numberTokens.flatMap((token) => token.split(".").map(Number));
		group.version = version;
		group.line = line;
		if (!lines.has(line) || compareVersion(version, lines.get(line)) > 0) lines.set(line, version);
	}
	for (const { family, group } of entries) {
		family.newest = compareVersion(group.version ?? [], lines.get(group.line) ?? []) === 0;
	}
	return catalog;
}

/**
 * Retained for callers that only have catalog data available (legacy test and
 * compatibility call): resolve a model id's display name and reasoning metadata.
 */
export function cursorModelControls(model, discovered) {
	if (discovered === undefined) {
		const family = FAMILIES.find((entry) => entry.id === model);
		if (family === undefined) return undefined;
		const reasoning = legacyReasoning(family);
		return { name: family.name, reasoning };
	}
	const family = buildCursorFamilyCatalog(discovered).find((entry) => entry.id === model);
	if (family === undefined) return undefined;
	return { name: family.name, ...(family.reasoning === undefined ? {} : { reasoning: family.reasoning }) };
}

/**
 * Resolve an effort to the exact Cursor wire model id.
 * @param {string} model Canonical DSH model id.
 * @param {string | undefined} effort Selected effort.
 * @param {object | undefined} reasoning Reasoning metadata bound to the model.
 * @returns {string} Cursor model id.
 * @throws {RangeError} When the effort is unknown for the model.
 */
export function cursorModelForEffort(model, effort, reasoning) {
	if (effort === undefined) return model;
	if (reasoning?.variants !== undefined) {
		if (reasoning.efforts?.some((entry) => entry.id === effort) && typeof reasoning.variants[effort] === "string") {
			return reasoning.variants[effort];
		}
		throw new RangeError(`Cursor model "${model}" does not support reasoning effort "${effort}"`);
	}
	const family = FAMILIES.find((entry) => entry.id === model);
	if (family === undefined || !family.efforts.includes(effort) || !reasoning?.efforts?.some((entry) => entry.id === effort)) {
		throw new RangeError(`Cursor model "${model}" does not support reasoning effort "${effort}"`);
	}
	return `${family.prefix}-${effort}${family.suffix}`;
}
