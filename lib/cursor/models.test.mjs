/**
 * Curated Cursor model catalog coverage.
 * Run: node --test lib/cursor/models.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	ALLOWED_CURSOR_MODEL_IDS, FALLBACK_CURSOR_MODELS, filterAllowedCursorModels,
	buildCursorFamilyCatalog, legacyCursorFamilyCatalog, cursorModelControls, cursorModelForEffort, parseCursorVariant,
} from "./models.js";

const EXPECTED = [
	"grok-4.7-high-fast", "gemini-4-neon-high", "gpt-6.2-sol-high", "gemini-4-carbon-high",
	"gemini-4-hydrogen-high", "gemini-4-argon-medium", "gpt-6.3-astra-high", "gpt-6.1-terra-max",
];

test("default allowlist keeps the original eight Cursor models", () => {
	assert.deepEqual([...ALLOWED_CURSOR_MODEL_IDS], EXPECTED);
	assert.equal(new Set(ALLOWED_CURSOR_MODEL_IDS).size, EXPECTED.length);
	assert.deepEqual(FALLBACK_CURSOR_MODELS.map((model) => model.id), EXPECTED);
});

test("filterAllowedCursorModels keeps only allowlisted ids and preserves discovery order", () => {
	const discovered = [
		{ id: "gpt-6.2-sol-high", name: "GPT-6.2 Sol High" },
		{ id: "grok-4.7-high-fast", name: "Grok 4.7 High Fast\u200b\u200b" },
		{ id: "gpt-6.2-sol-high-fast", name: "GPT-6.2 Sol High Fast" },
		{ id: "default", name: "Auto" },
		{ id: "gpt-6.3-astra-xhigh", name: "GPT-6.3 Astra Extra High" },
		{ id: "gpt-6.1-terra-max", name: "GPT-6.1 Terra Max" },
	];
	assert.deepEqual(filterAllowedCursorModels(discovered).map((model) => model.id), ["gpt-6.2-sol-high", "grok-4.7-high-fast", "gpt-6.1-terra-max"]);
});

test("filterAllowedCursorModels tolerates malformed catalog rows and explicit subsets", () => {
	assert.deepEqual(filterAllowedCursorModels([]), []);
	assert.deepEqual(filterAllowedCursorModels(undefined), []);
	assert.deepEqual(filterAllowedCursorModels([null, {}, { id: 42 }, { id: "" }]), []);
	const entries = [{ id: "a" }, { id: "b" }, { id: "c" }];
	assert.deepEqual(filterAllowedCursorModels(entries, ["c", "a"]).map((m) => m.id), ["a", "c"]);
});

test("parseCursorVariant separates effort, fast, thinking and legacy extra-high spellings", () => {
	assert.deepEqual(parseCursorVariant("gpt-6.3-astra-xhigh-fast"), { base: "gpt-6.3-astra", effort: "xhigh", thinking: false, fast: true });
	assert.deepEqual(parseCursorVariant("claude-opus-5-thinking-high-fast"), { base: "claude-opus-5", effort: "high", thinking: true, fast: true });
	assert.deepEqual(parseCursorVariant("gpt-5.5-extra-high"), { base: "gpt-5.5", effort: "xhigh", thinking: false, fast: false });
	assert.deepEqual(parseCursorVariant("claude-opus-5-thinking-high"), { base: "claude-opus-5", effort: "high", thinking: true, fast: false });
	assert.deepEqual(parseCursorVariant("claude-opus-5-thinking"), { base: "claude-opus-5", thinking: true, fast: false });
	assert.deepEqual(parseCursorVariant("composer-2.5"), { base: "composer-2.5", thinking: false, fast: false });
	assert.equal(parseCursorVariant("default"), undefined);
	assert.equal(parseCursorVariant(""), undefined);
	assert.equal(parseCursorVariant(undefined), undefined);
	assert.equal(parseCursorVariant(null), undefined);
	assert.equal(parseCursorVariant(42), undefined);
});

test("buildCursorFamilyCatalog groups effort variants, keeps exact wire ids, and marks newest generation per line", () => {
	const raw = [
		{ id: "gpt-6.2-sol-low", name: "GPT-6.2 Sol Low" },
		{ id: "gpt-6.2-sol-medium", name: "GPT-6.2 Sol Medium" },
		{ id: "gpt-6.2-sol-high", name: "GPT-6.2 Sol High" },
		{ id: "gpt-6.2-sol-xhigh", name: "GPT-6.2 Sol Extra High" },
		{ id: "gpt-6.2-sol-max", name: "GPT-6.2 Sol Max" },
		{ id: "gpt-6.3-astra-low", name: "GPT-6.3 Astra Low" },
		{ id: "gpt-6.3-astra-medium", name: "GPT-6.3 Astra Medium" },
		{ id: "gpt-6.3-astra-high", name: "GPT-6.3 Astra High" },
		{ id: "gpt-6.3-astra-xhigh", name: "GPT-6.3 Astra Extra High" },
		{ id: "gpt-6.3-astra-max", name: "GPT-6.3 Astra Max" },
		{ id: "gpt-6.3-astra-high-fast", name: "GPT-6.3 Astra High Fast" },
		{ id: "gpt-6.3-astra-xhigh-fast", name: "GPT-6.3 Astra Extra High Fast" },
		{ id: "gemini-4-neon-low", name: "Gemini 4 Neon Low" },
		{ id: "gemini-4-neon-high", name: "Gemini 4 Neon High" },
		{ id: "grok-4.7-low-fast", name: "Grok 4.7 Low Fast" },
		{ id: "grok-4.7-high-fast", name: "Grok 4.7 High Fast" },
		{ id: "claude-opus-5-thinking-low", name: "Claude Opus 5 1M Thinking Low" },
		{ id: "claude-opus-5-thinking-high", name: "Claude Opus 5 1M Thinking High" },
		{ id: "composer-2.5", name: "Composer 2.5" },
		{ id: "default", name: "Auto" },
	];
	const catalog = buildCursorFamilyCatalog(raw);
	const byId = new Map(catalog.map((m) => [m.id, m]));
	assert.equal(catalog.length, 7);
	assert.equal(byId.get("gpt-6.3-astra-high").name, "GPT-6.3 Astra");
	assert.equal(byId.get("gpt-6.3-astra-high-fast").name, "GPT-6.3 Astra Fast");
	assert.equal(byId.get("gpt-6.3-astra-high").newest, true);
	assert.equal(byId.get("gpt-6.2-sol-high").newest, true);
	assert.deepEqual(byId.get("gpt-6.3-astra-high").reasoning.efforts.map((e) => e.id), ["low", "medium", "high", "xhigh", "max"]);
	assert.equal(cursorModelForEffort("gpt-6.3-astra-high", "xhigh", byId.get("gpt-6.3-astra-high").reasoning), "gpt-6.3-astra-xhigh");
	assert.equal(cursorModelForEffort("gpt-6.3-astra-high", "high", byId.get("gpt-6.3-astra-high").reasoning), "gpt-6.3-astra-high");
	assert.equal(byId.get("gpt-6.3-astra-high-fast").reasoning.variants.xhigh, "gpt-6.3-astra-xhigh-fast");
	assert.equal(cursorModelForEffort("grok-4.7-high-fast", "low", byId.get("grok-4.7-high-fast").reasoning), "grok-4.7-low-fast");
	assert.equal(byId.get("claude-opus-5-thinking-high").name, "Claude Opus 5 1M Thinking");
	assert.equal(byId.get("claude-opus-5-thinking-high").newest, true);
	assert.equal(byId.get("composer-2.5").newest, true);
	assert.equal(byId.get("composer-2.5").reasoning, undefined);
	assert.throws(() => cursorModelForEffort("gemini-4-neon-high", "max", byId.get("gemini-4-neon-high").reasoning), RangeError);
});

test("catalog drops Auto and duplicate rows and presents efforts in fixed strength order", () => {
	const catalog = buildCursorFamilyCatalog([
		{ id: "default", name: "Auto" },
		{ id: "gpt-6.3-astra-max", name: "GPT-6.3 Astra Max" },
		{ id: "gpt-6.3-astra-low", name: "GPT-6.3 Astra Low" },
		{ id: "gpt-6.3-astra-xhigh", name: "GPT-6.3 Astra Extra High" },
		{ id: "gpt-6.3-astra-high", name: "GPT-6.3 Astra High" },
		{ id: "gpt-6.3-astra-medium", name: "GPT-6.3 Astra Medium" },
		{ id: "gpt-6.3-astra-high", name: "GPT-6.3 Astra High (duplicate row)" },
	]);
	assert.equal(catalog.length, 1);
	const [family] = catalog;
	assert.equal(family.id, "gpt-6.3-astra-high");
	assert.equal(family.name, "GPT-6.3 Astra");
	assert.deepEqual(family.reasoning.efforts.map((effort) => effort.id), ["low", "medium", "high", "xhigh", "max"]);
	for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
		assert.equal(cursorModelForEffort(family.id, effort, family.reasoning), `gpt-6.3-astra-${effort}`);
	}
});

test("legacy eight ids remain canonical and default efforts unchanged", () => {
	const catalog = legacyCursorFamilyCatalog();
	const byId = new Map(catalog.map((m) => [m.id, m]));
	assert.deepEqual([...byId.keys()], EXPECTED);
	assert.equal(byId.get("gemini-4-argon-medium").reasoning.defaultEffort, "medium");
	assert.equal(byId.get("gpt-6.1-terra-max").reasoning.defaultEffort, "max");
	assert.equal(byId.get("gpt-6.3-astra-high").reasoning.defaultEffort, "high");
	assert.equal(cursorModelForEffort("gemini-4-argon-medium", "high", byId.get("gemini-4-argon-medium").reasoning), "gemini-4-argon-high");
	assert.equal(cursorModelForEffort("gpt-6.1-terra-max", "max", byId.get("gpt-6.1-terra-max").reasoning), "gpt-6.1-terra-max");
});

test("family display names fall back to readable titles when Cursor omits the name", () => {
	const catalog = buildCursorFamilyCatalog([
		{ id: "grok-4.7-high-fast" },
		{ id: "gpt-6.3-astra-xhigh-fast" },
	]);
	const byId = new Map(catalog.map((model) => [model.id, model]));
	assert.equal(byId.get("grok-4.7-high-fast").name, "Grok 4.7 Fast");
	assert.equal(byId.get("gpt-6.3-astra-xhigh-fast").name, "GPT-6.3 Astra Fast");
});

test("cursorModelControls keeps legacy metadata and supports discovered displays", () => {
	const legacy = cursorModelControls("gpt-6.3-astra-high");
	assert.equal(legacy.name, "GPT-6.3 Astra");
	assert.equal(legacy.reasoning.defaultEffort, "high");
	const discovered = cursorModelControls("grok-4.7-high-fast", [{ id: "grok-4.7-high-fast", name: "Grok 4.7 High Fast" }]);
	assert.equal(discovered.name, "Grok 4.7 Fast");
	assert.deepEqual(discovered.reasoning.efforts.map((e) => e.id), ["high"]);
	assert.equal(cursorModelControls("unknown"), undefined);
});
