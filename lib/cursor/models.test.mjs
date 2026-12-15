/**
 * Curated Cursor model catalog coverage.
 * Run: node --test lib/cursor/models.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ALLOWED_CURSOR_MODEL_IDS, FALLBACK_CURSOR_MODELS, filterAllowedCursorModels } from "./models.js";

const EXPECTED = [
	"grok-4.7-high-fast",
	"gemini-4-neon-high",
	"gpt-6.2-sol-high",
	"gemini-4-carbon-high",
	"gemini-4-hydrogen-high",
	"gemini-4-argon-medium",
	"gpt-6.3-astra-high",
	"gpt-6.1-terra-max",
];

test("allowlist exposes exactly the curated Cursor models", () => {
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
		{ id: "grok-4.7-high-fast", name: "Grok 4.7 High Fast (duplicate row)" },
		{ id: "gpt-6.3-astra-xhigh", name: "GPT-6.3 Astra Extra High" },
		{ id: "gpt-6.1-terra-max", name: "GPT-6.1 Terra Max" },
	];
	assert.deepEqual(
		filterAllowedCursorModels(discovered).map((model) => model.id),
		["gpt-6.2-sol-high", "grok-4.7-high-fast", "grok-4.7-high-fast", "gpt-6.1-terra-max"],
	);
});

test("filterAllowedCursorModels never throws on empty or malformed discovery results", () => {
	assert.deepEqual(filterAllowedCursorModels([]), []);
	assert.deepEqual(filterAllowedCursorModels(undefined), []);
	assert.deepEqual(filterAllowedCursorModels([null, {}, { id: 42 }, { id: "" }]), []);
});

test("filterAllowedCursorModels accepts an explicit subset for offline fallback", () => {
	const entries = [{ id: "a" }, { id: "b" }, { id: "c" }];
	assert.deepEqual(filterAllowedCursorModels(entries, ["c", "a"]).map((m) => m.id), ["a", "c"]);
	assert.deepEqual(filterAllowedCursorModels(entries, new Set(["b"])).map((m) => m.id), ["b"]);
});
