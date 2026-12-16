/** Adapter integration tests. Set DSH_TEST_RUNTIME to an installed DSH package directory if peers are not local. */
import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
if (process.env.DSH_TEST_RUNTIME) {
	const parentURL = pathToFileURL(resolve(process.env.DSH_TEST_RUNTIME, "package.json")).href;
	registerHooks({ resolve(specifier, context, next) {
		try { return next(specifier, context); } catch (error) {
			if (error.code !== "ERR_MODULE_NOT_FOUND" || !specifier.startsWith("@deepseek-ai/")) throw error;
			return next(specifier, { ...context, parentURL });
		}
	} });
}
const { CursorAdapter, PROVIDER } = await import("./index.js");
const { ALLOWED_CURSOR_MODEL_IDS, FALLBACK_CURSOR_MODELS, buildCursorFamilyCatalog, cursorModelForEffort, parseCursorVariant } = await import("./models.js");
const { Reader, Writer } = await import("./proto.js");

// Exact supported variants observed in Cursor discovery, including Fast separation.
const DISPLAY_BASE_NAMES = Object.freeze({
	"grok-4.7": "Grok 4.7",
	"gemini-4-neon": "Gemini 4 Neon",
	"gpt-6.2-sol": "GPT-6.2 Sol",
	"gemini-4-carbon": "Gemini 4 Carbon",
	"gemini-4-hydrogen": "Gemini 4 Hydrogen",
	"gemini-4-argon": "Gemini 4 Argon",
	"gpt-6.3-astra": "GPT-6.3 Astra",
	"gpt-6.1-terra": "GPT-6.1 Terra",
	"claude-opus-5": "Claude Opus 5 1M",
	"claude-sonnet": "Claude Sonnet",
	"composer-2.5": "Composer 2.5",
});
const EFFORT_WORDS = Object.freeze({ none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max" });
const BASE_IDS = [
	...["low", "medium", "high", "xhigh"].map((e) => `grok-4.7-${e}-fast`),
	...["low", "medium", "high", "xhigh"].map((e) => `gemini-4-neon-${e}`),
	...["low", "medium", "high", "xhigh", "max"].map((e) => `gpt-6.2-sol-${e}`),
	...["low", "medium", "high"].map((e) => `gemini-4-carbon-${e}`),
	...["low", "medium", "high", "xhigh"].map((e) => `gemini-4-hydrogen-${e}`),
	...["low", "medium", "high"].map((e) => `gemini-4-argon-${e}`),
	...["low", "medium", "high", "xhigh", "max"].map((e) => `gpt-6.3-astra-${e}`),
	...["low", "medium", "high", "xhigh", "max"].map((e) => `gpt-6.3-astra-${e}-fast`),
	...["none", "low", "medium", "high", "xhigh", "max"].map((e) => `gpt-6.1-terra-${e}`),
	...["low", "medium", "high", "xhigh", "max"].map((e) => `claude-opus-5-${e}`),
];
const LIVE_IDS = [
	...BASE_IDS,
	"default", "grok-4.7-max", "claude-opus-5-high-fast", "claude-sonnet", "composer-2.5",
	"claude-opus-5-thinking-high", "claude-opus-5-thinking-medium", "claude-opus-5-thinking-low", "claude-opus-5-thinking-max",
];
function displayNameFor(id) {
	if (id === "default") return "Auto";
	const parsed = parseCursorVariant(id);
	const baseName = parsed === undefined ? undefined : DISPLAY_BASE_NAMES[parsed.base];
	if (baseName === undefined) throw new Error(`missing fixture display name for ${id}`);
	return baseName
		+ (parsed.thinking ? " Thinking" : "")
		+ (parsed.effort === undefined ? "" : ` ${EFFORT_WORDS[parsed.effort]}`)
		+ (parsed.fast ? " Fast" : "");
}
const DISPLAY_NAMES = Object.fromEntries(LIVE_IDS.map((id) => [id, displayNameFor(id)]));
const LIVE = LIVE_IDS.map((id) => ({ id, name: DISPLAY_NAMES[id] }));
const DEFAULT_SELECTION = [...ALLOWED_CURSOR_MODEL_IDS];
const messages = [{ role: "user", content: [{ type: "text", text: "test" }] }];
const assistantReply = { role: "assistant", content: [{ type: "text", text: "Calling the read tool." }] };
const checkpoint = new Writer().bytes(1, Uint8Array.of(42)).finish();
const frame = (payload) => ({ flags: 0, payload });
const ended = () => frame(new Writer().message(1, new Writer().message(14, new Uint8Array()).finish()).finish());
const saved = () => frame(new Writer().message(3, checkpoint).finish());
function toolFrame({ id = 1, execId = "exec-1", callId = "call-1", name = "read" } = {}) {
	const args = new Writer().string(1, name).string(3, callId).finish();
	return frame(new Writer().message(2, new Writer().varint(1, id).string(15, execId).message(11, args).finish()).finish());
}
function interactionQueryFrame(id, variant) {
	const query = new Writer().varint(1, id).message(variant, new Uint8Array()).finish();
	return frame(new Writer().message(7, query).finish());
}
function textDeltaFrame(text) {
	const update = new Writer().message(1, new Writer().string(1, text).finish()).finish();
	return frame(new Writer().message(1, update).finish());
}
function toolCallUpdateFrame(kind, callId = "call-1", mcp = true) {
	const toolCall = mcp ? new Writer().message(15, new Uint8Array()).finish() : new Uint8Array();
	const update = new Writer().string(1, callId).message(2, toolCall).finish();
	return frame(new Writer().message(1, new Writer().message(kind === "started" ? 2 : 3, update).finish()).finish());
}
function toolCallStartedFrame(callId = "call-1", mcp = true) {
	return toolCallUpdateFrame("started", callId, mcp);
}
function toolCallCompletedFrame(callId = "call-1", mcp = true) {
	return toolCallUpdateFrame("completed", callId, mcp);
}
function wireFields(bytes) {
	const reader = new Reader(bytes);
	const fields = [];
	while (!reader.done) {
		const tag = reader.tag();
		if (tag.wireType === 0) fields.push({ ...tag, value: reader.varint() });
		else if (tag.wireType === 2) fields.push({ ...tag, payload: Uint8Array.from(reader.bytes()) });
		else {
			reader.skip(tag.wireType);
			fields.push({ ...tag });
		}
	}
	return fields;
}
function decodeRejectionReply(bytes, variant) {
	const envelope = wireFields(bytes);
	assert.equal(envelope.length, 1, "AgentClientMessage carries one interaction_response");
	assert.equal(envelope[0].field, 6);
	assert.equal(envelope[0].wireType, 2);
	assert.equal(bytes[0], 0x32, "AgentClientMessage field 6 tag");
	const response = wireFields(envelope[0].payload);
	const idField = response.find((field) => field.field === 1 && field.wireType === 0);
	assert.ok(idField, "InteractionResponse id");
	const resultFields = response.filter((field) => !(field.field === 1 && field.wireType === 0));
	assert.equal(resultFields.length, 1, "InteractionResponse carries one result");
	const result = resultFields[0];
	const parseRejected = (payload) => {
		const fields = wireFields(payload);
		assert.equal(fields.length, 1);
		assert.equal(fields[0].field, 1);
		assert.equal(fields[0].wireType, 2);
		return new TextDecoder().decode(fields[0].payload);
	};
	const parsed = { id: idField.value, variant };
	assert.equal(result.field, variant);
	assert.equal(result.wireType, 2);
	const inner = wireFields(result.payload);
	assert.equal(inner.length, 1);
	assert.equal(inner[0].wireType, 2);
	if (variant === 3) {
		assert.equal(inner[0].field, 1, "AskQuestionInteractionResponse.result");
		const ask = wireFields(inner[0].payload);
		assert.equal(ask.length, 1);
		assert.equal(ask[0].field, 3, "AskQuestionResult.rejected");
		parsed.rejected = { reason: parseRejected(ask[0].payload) };
	} else if (variant === 7) {
		assert.equal(inner[0].field, 1, "CreatePlanRequestResponse.result");
		const plan = wireFields(inner[0].payload);
		assert.equal(plan.length, 1);
		assert.equal(plan[0].field, 2, "CreatePlanResult.error");
		const error = wireFields(plan[0].payload);
		assert.equal(error.length, 1);
		assert.equal(error[0].field, 1);
		assert.equal(error[0].wireType, 2);
		parsed.rejected = { reason: new TextDecoder().decode(error[0].payload) };
	} else if (variant === 8) {
		assert.equal(inner[0].field, 1, "SetupVmEnvironmentResult.success");
		assert.equal(inner[0].payload.length, 0);
	} else if (variant === 10) {
		assert.equal(inner[0].field, 3, "PrManagementResult.rejected");
		parsed.rejected = { reason: parseRejected(inner[0].payload) };
	} else if (variant === 13) {
		assert.equal(inner[0].field, 2, "ReplaceEnvResult.failure");
		const failure = wireFields(inner[0].payload);
		assert.equal(failure.length, 1);
		assert.equal(failure[0].field, 1);
		assert.equal(failure[0].wireType, 2);
		parsed.rejected = { reason: new TextDecoder().decode(failure[0].payload) };
	} else {
		assert.equal(inner[0].field, 2, "RequestResponse.rejected");
		parsed.rejected = { reason: parseRejected(inner[0].payload) };
	}
	return parsed;
}
function decodeToolResultWrite(bytes) {
	const envelope = wireFields(bytes);
	assert.equal(envelope.length, 1, "AgentClientMessage carries one exec_client_message");
	assert.equal(envelope[0].field, 2);
	const message = wireFields(envelope[0].payload);
	const id = message.find((entry) => entry.field === 1 && entry.wireType === 0)?.value;
	const execEntry = message.find((entry) => entry.field === 15 && entry.wireType === 2);
	const resultEntry = message.find((entry) => entry.field === 11 && entry.wireType === 2);
	assert.ok(id !== undefined && execEntry !== undefined && resultEntry !== undefined, "continuation carries id, exec_id and mcp_result");
	const execId = new TextDecoder().decode(execEntry.payload);
	const result = wireFields(resultEntry.payload);
	const success = result.find((entry) => entry.field === 1 && entry.wireType === 2);
	if (success === undefined) return { id, execId, isError: true, text: undefined };
	const fields = wireFields(success.payload);
	const item = wireFields(fields.find((entry) => entry.field === 1).payload);
	const textContent = wireFields(item.find((entry) => entry.field === 1).payload);
	const text = new TextDecoder().decode(textContent.find((entry) => entry.field === 1).payload);
	const errorField = fields.find((entry) => entry.field === 2);
	return { id, execId, isError: errorField !== undefined && errorField.value !== 0, text };
}
function fakeRun(initial) {
	return {
		queue: [...initial], writes: [], closed: false, closeCount: 0, finished: false, aborted: false, abortError: undefined, responseContentType: "application/connect+proto",
		async start() {}, async waitForResponse() { return 200; }, startHeartbeat() {},
		writeMessage(bytes) { this.writes.push(bytes); return true; },
		close() { this.closed = true; this.closeCount++; },
		abort(error) { this.aborted = true; this.abortError = error; this.closed = true; this.finished = true; },
		get frames() { return { next: async () => this.queue.shift(), pause() {}, resume() {} }; },
	};
}
function stallingRun(initial, options = {}) {
	const waiters = [];
	let paused = false;
	const run = {
		queue: [...initial], writes: [], closed: false, closeCount: 0, finished: false,
		aborted: false, abortError: undefined, pauseCalls: 0, rejectInteractionWrites: options.rejectInteractionWrites === true,
		responseContentType: "application/connect+proto",
		acceptInteractionWrite: options.acceptInteractionWrite,
		async start() {}, async waitForResponse() { return 200; }, startHeartbeat() {},
		writeMessage(bytes) {
			this.writes.push(bytes);
			if (bytes[0] === 0x32 && typeof this.acceptInteractionWrite === "function") {
				return this.acceptInteractionWrite(bytes, this.writes.length - 1);
			}
			return !(this.rejectInteractionWrites && bytes[0] === 0x32);
		},
		close() { this.closed = true; this.closeCount++; },
		abort(error) {
			this.aborted = true;
			this.abortError = error;
			this.closed = true;
			this.finished = true;
			for (const waiter of waiters.splice(0)) waiter.reject(error);
		},
		frames: {
			async next() {
				if (run.queue.length > 0) return run.queue.shift();
				if (run.aborted) throw run.abortError;
				if (paused) return undefined;
				return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
			},
			pause() {
				paused = true;
				run.pauseCalls += 1;
				for (const waiter of waiters.splice(0)) waiter.resolve(undefined);
			},
			resume() { paused = false; },
		},
	};
	return run;
}
function field(bytes, wanted) {
	const reader = new Reader(bytes);
	while (!reader.done) { const tag = reader.tag(); if (tag.field === wanted && tag.wireType === 2) return reader.bytes(); reader.skip(tag.wireType); }
	return undefined;
}
function sentModel(run) { return new TextDecoder().decode(field(field(field(run.writes[0], 1), 3), 1)); }
function sentState(run) { return field(field(run.writes[0], 1), 1); }
async function collect(iterable) { const chunks = []; for await (const c of iterable) chunks.push(c); return chunks; }
function fixture(options = {}, batches = []) {
	const runs = [];
	const adapter = new CursorAdapter({ auth: { accessToken: async () => "fixture-token" }, fetchModels: async () => LIVE,
		createAgentRun: () => { const run = fakeRun(batches.shift() ?? [textDeltaFrame("done"), ended()]); runs.push(run); return run; }, sessionStoreDir: null, ...options });
	return { adapter, runs };
}
function catalogOf(rows = LIVE) { return buildCursorFamilyCatalog(rows); }
function controlsOf(id, rows = LIVE) {
	const family = catalogOf(rows).find((entry) => entry.id === id);
	if (family === undefined) throw new Error(`no family ${id}`);
	return { name: family.name, reasoning: family.reasoning };
}

test("catalog and RPC retain eight family entries with defaults and model-specific efforts", async () => {
	const { adapter } = fixture();
	const catalog = await adapter.listModels(PROVIDER);
	assert.equal(catalog.length, 8);
	assert.equal((await adapter.listModelsForRpc()).length, 8);
	for (const row of catalog) {
		const info = await adapter.resolveModel(PROVIDER, row.id);
		assert.deepEqual(info.reasoning, row.reasoning);
		assert.equal(cursorModelForEffort(row.id, info.reasoning.defaultEffort, info.reasoning), row.id);
		assert.doesNotMatch(row.name, /High|Medium|Max/);
	}
	assert.equal(catalog.find((m) => m.id === "grok-4.7-high-fast").name, "Grok 4.7 Fast");
	assert.deepEqual(catalog.find((m) => m.id === "gemini-4-carbon-high").reasoning.efforts.map((e) => e.id), ["low", "medium", "high"]);
});

test("each declared effort and omitted default reaches the exact wire model", async () => {
	for (const model of FALLBACK_CURSOR_MODELS) {
		const controls = controlsOf(model.id);
		for (const effort of [undefined, ...controls.reasoning.efforts.map((e) => e.id)]) {
			const { adapter, runs } = fixture();
			const chunks = await collect(adapter.stream({ provider: PROVIDER, model: model.id, reasoningEffort: effort, messages }));
			assert.equal(chunks.at(-1).reason.kind, "stop");
			assert.equal(sentModel(runs[0]), cursorModelForEffort(model.id, effort, controls.reasoning));
			assert.equal(runs[0].closed, true);
		}
	}
});

test("live discovery filters nonexistent efforts and never crosses Fast variants", async () => {
	const { adapter } = fixture({ fetchModels: async () => [{ id: "grok-4.7-high-fast" }, { id: "grok-4.7-low" }] });
	const info = await adapter.resolveModel(PROVIDER, "grok-4.7-high-fast");
	assert.deepEqual(info.reasoning.efforts.map((e) => e.id), ["high"]);
	const chunks = await collect(adapter.stream({ provider: PROVIDER, model: info.id, reasoningEffort: "low", messages }));
	assert.equal(chunks.at(-1).reason.failure.code, "UNSUPPORTED_REASONING_EFFORT");
});

test("invalid efforts fail before starting Cursor and legacy IDs without effort still work", async () => {
	for (const model of ["gemini-4-carbon-high", "legacy-model"]) {
		const { adapter, runs } = fixture();
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model, reasoningEffort: "max", messages }));
		assert.equal(chunks.at(-1).reason.failure.code, "UNSUPPORTED_REASONING_EFFORT");
		assert.equal(runs.length, 0);
	}
	const { adapter, runs } = fixture();
	await collect(adapter.stream({ provider: PROVIDER, model: "legacy-model", messages }));
	assert.equal(sentModel(runs[0]), "legacy-model");
});

test("offline fallback exposes family controls with the same original defaults", async () => {
	const { adapter } = fixture({ fetchModels: async () => { throw new Error("offline"); } });
	for (const row of await adapter.listModels(PROVIDER)) {
		assert.ok(row.reasoning.efforts.some((e) => e.id === row.reasoning.defaultEffort));
		assert.equal(cursorModelForEffort(row.id, row.reasoning.defaultEffort, row.reasoning), row.id);
	}
});

test("prepared calls retain accepted efforts across catalog refresh", async () => {
	let discovered = LIVE;
	const { adapter, runs } = fixture({ fetchModels: async () => discovered });
	const prepared = await adapter.prepareCall(PROVIDER, "gpt-6.3-astra-high");
	discovered = [{ id: "gpt-6.3-astra-high" }];
	await adapter.listModelsForRpc({ force: true });
	await collect(prepared.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", reasoningEffort: "max", messages }));
	assert.equal(sentModel(runs[0]), "gpt-6.3-astra-max");
});

for (const nextEffort of ["high", "low"]) {
	test(`pending tools ${nextEffort === "high" ? "resume for the same effort" : "rebuild for a changed effort"}`, async () => {
		const { adapter, runs } = fixture({}, [[toolFrame(), saved()], [textDeltaFrame("done"), ended()]]);
		const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", reasoningEffort: "high", sessionId: "session-1", messages, tools: [{ name: "read", parameters: {} }] };
		const first = await collect(adapter.stream(options));
		assert.equal(first.at(-1).reason.kind, "tool-calls");
		assert.equal(runs[0].closed, false);
		runs[0].queue.push(textDeltaFrame("done"), ended());
		const reply = { role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "result" }] };
		const second = await collect(adapter.stream({ ...options, reasoningEffort: nextEffort, messages: [...messages, assistantReply, reply] }));
		assert.equal(second.at(-1).reason.kind, "stop");
		assert.equal(runs[0].closed, true);
		assert.equal(runs.length, nextEffort === "high" ? 1 : 2);
		assert.equal(runs[0].closeCount, 1);
		if (nextEffort === "low") { assert.equal(sentModel(runs[1]), "gpt-6.3-astra-low"); assert.notDeepEqual(sentState(runs[1]), checkpoint); }
	});
}

test("completed checkpoints are not reused after effort changes", async () => {
	const { adapter, runs } = fixture({}, [[saved(), ended()], [textDeltaFrame("done"), ended()]]);
	const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", sessionId: "session-2", messages };
	await collect(adapter.stream(options));
	await collect(adapter.stream({ ...options, reasoningEffort: "low" }));
	assert.equal(sentModel(runs[1]), "gpt-6.3-astra-low");
	assert.notDeepEqual(sentState(runs[1]), checkpoint);
});

test("quota fallback preserves exact metadata identity and dispatches Auto", async () => {
	const { adapter, runs } = fixture({ usageReader: { read: async () => ({ plan: { apiPercentUsed: 99 } }) } });
	const info = await adapter.resolveModel(PROVIDER, "gpt-6.3-astra-high");
	assert.equal(info.id, "gpt-6.3-astra-high");
	assert.equal(info.reasoning.defaultEffort, "high");
	await collect(adapter.stream({ provider: PROVIDER, model: info.id, reasoningEffort: "low", messages }));
	assert.equal(sentModel(runs[0]), "default");
});


test("changing the model closes the old tool bridge without sending it a result", async () => {
	const { adapter, runs } = fixture({}, [[toolFrame(), saved()], [textDeltaFrame("done"), ended()]]);
	const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", sessionId: "model-change", messages, tools: [{ name: "read", parameters: {} }] };
	await collect(adapter.stream(options));
	const writes = runs[0].writes.length;
	await collect(adapter.stream({ ...options, model: "grok-4.7-high-fast", reasoningEffort: "low", messages: [...messages, { role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "done" }] }] }));
	assert.equal(runs.length, 2);
	assert.equal(runs[0].closeCount, 1);
	assert.equal(runs[0].writes.length, writes);
	assert.equal(sentModel(runs[1]), "grok-4.7-low-fast");
});

test("quota switch closes the old bridge before an interrupted progress yield", async () => {
	let percent = 0;
	const { adapter, runs } = fixture({ usageReader: { read: async () => ({ plan: { apiPercentUsed: percent } }) } }, [[toolFrame(), saved()]]);
	const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", sessionId: "quota-change", messages, tools: [{ name: "read", parameters: {} }] };
	await collect(adapter.stream(options));
	percent = 99;
	const iterator = adapter.stream(options);
	const progress = await iterator.next();
	assert.equal(progress.value.type, "reasoning-delta");
	assert.equal(runs[0].closeCount, 1);
	await iterator.return();
	assert.equal(runs[0].closeCount, 1);
	assert.equal(runs.length, 1);
});

test("DSH runtime accepts defaults and validates explicit effort before dispatch", async () => {
	const { Context } = await import("@deepseek-ai/cordis");
	const { LlmRuntime } = await import("@deepseek-ai/dsh-llm");
	const ctx = new Context();
	try {
		await ctx.plugin(LlmRuntime);
		const { adapter, runs } = fixture();
		ctx.llm.registerAdapter([PROVIDER], adapter);
		const prepared = await ctx.llm.prepareCall({ provider: PROVIDER, model: "gemini-4-argon-medium" });
		assert.equal(prepared.config.reasoningEffort, "medium");
		await collect(prepared.stream({ ...prepared.config, messages }));
		assert.equal(sentModel(runs[0]), "gemini-4-argon-medium");
		await assert.rejects(ctx.llm.prepareCall({ provider: PROVIDER, model: "gemini-4-carbon-high", reasoningEffort: "max" }), { code: "UNSUPPORTED_REASONING_EFFORT" });
	} finally { await ctx.fiber.dispose(); }
});


test("full family catalog is retained while selected visible models determine advertised list", async () => {
	let selected = [...DEFAULT_SELECTION];
	const { adapter } = fixture({ settings: () => ({ visibleModels: selected }) });
	const initial = await adapter.listModels(PROVIDER);
	assert.equal(initial.length, 8);
	const view = await adapter.listModelCatalogForRpc();
	assert.ok(view.catalog.length > 8);
	assert.ok(view.catalog.some((m) => m.id === "claude-opus-5-high" && m.newest === true && m.name === "Claude Opus 5 1M"));
	assert.ok(view.catalog.some((m) => m.id === "claude-opus-5-thinking-high" && m.newest === true));
	assert.ok(view.catalog.some((m) => m.id === "gpt-6.2-sol-high" && m.newest === true));
	assert.ok(view.catalog.some((m) => m.id === "composer-2.5" && m.newest === true && m.efforts.length === 0));
	const chosen = ["claude-opus-5-high-fast", "composer-2.5", "gpt-6.3-astra-high"];
	selected = chosen;
	assert.deepEqual((await adapter.listModels(PROVIDER)).map((m) => m.id).sort(), [...chosen].sort());
	assert.deepEqual((await adapter.listModelCatalogForRpc()).selected.sort(), [...chosen].sort());
});

test("catalog selection omits ids that are no longer present in the catalog", async () => {
	const { adapter } = fixture({
		settings: () => ({ visibleModels: ["composer-2.5", "removed-model", "gpt-6.3-astra-high"] }),
	});
	const view = await adapter.listModelCatalogForRpc();
	assert.deepEqual(view.selected.sort(), ["composer-2.5", "gpt-6.3-astra-high"]);
});

test("visually hidden or previously uncurated models can be selected and routed with their own variants", async () => {
	const visible = ["claude-opus-5-thinking-high", "claude-opus-5-high", "gpt-6.3-astra-high"];
	const { adapter, runs } = fixture({ settings: () => ({ visibleModels: visible }) });
	const info = await adapter.resolveModel(PROVIDER, "claude-opus-5-thinking-high");
	assert.equal(info.id, "claude-opus-5-thinking-high");
	assert.equal(info.name, "Claude Opus 5 1M Thinking");
	assert.deepEqual(info.reasoning.efforts.map((e) => e.id), ["low", "medium", "high", "max"].map((e) => e).filter((e) => info.reasoning.efforts.some(() => true)));
	await collect(adapter.stream({ provider: PROVIDER, model: info.id, reasoningEffort: "max", messages }));
	assert.equal(sentModel(runs[0]), "claude-opus-5-thinking-max");
	// A hidden legacy default remains a valid session route.
	const legacy = fixture({ settings: () => ({ visibleModels: ["claude-opus-5-high"] }) });
	await collect(legacy.adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", reasoningEffort: "low", messages }));
	assert.equal(sentModel(legacy.runs[0]), "gpt-6.3-astra-low");
});

test("resolveCursorSettings validates visibleModels as unique non-empty ids and defaults to the original eight", async () => {
	const cursor = await import("./index.js");
	assert.deepEqual(cursor.resolveCursorSettings({}).visibleModels, [...DEFAULT_SELECTION]);
	assert.deepEqual(cursor.resolveCursorSettings({ visibleModels: ["default", "grok-4.7-high-fast"] }).visibleModels, ["default", "grok-4.7-high-fast"]);
	for (const bad of [[], ["a", "a"], [1], [""], [null], "default", {}, null]) {
		assert.throws(() => cursor.resolveCursorSettings({ visibleModels: bad }), /visibleModels/);
	}
});

test("disableBuiltinTools defaults on and rejects non-boolean values", async () => {
	const cursor = await import("./index.js");
	assert.equal(cursor.DEFAULT_DISABLE_BUILTIN_TOOLS, true);
	assert.equal(cursor.resolveCursorSettings({}).disableBuiltinTools, true);
	assert.equal(cursor.resolveCursorSettings({ disableBuiltinTools: false }).disableBuiltinTools, false);
	for (const bad of ["yes", "false", 0, 1, {}, []]) {
		assert.throws(() => cursor.resolveCursorSettings({ disableBuiltinTools: bad }), /disableBuiltinTools must be a boolean/);
	}
});

test("empty or entirely unavailable visible selections fall back to the eight default families", async () => {
	const fallbackIds = [...DEFAULT_SELECTION].sort();
	const empty = fixture({ settings: () => ({ visibleModels: [] }) });
	assert.deepEqual((await empty.adapter.listModels(PROVIDER)).map((model) => model.id).sort(), fallbackIds);

	const stale = fixture({ settings: () => ({ visibleModels: ["removed-model"] }) });
	assert.deepEqual((await stale.adapter.listModels(PROVIDER)).map((model) => model.id).sort(), fallbackIds);

	const discoveredOtherOnly = fixture({
		fetchModels: async () => [{ id: "unlisted-new-model", name: "Unlisted New Model" }],
		settings: () => ({ visibleModels: ["removed-model"] }),
	});
	assert.deepEqual((await discoveredOtherOnly.adapter.listModels(PROVIDER)).map((model) => model.id).sort(), fallbackIds);
});

test("settings/update accepts visibleModels and validates them through resolveCursorSettings", async () => {
	const cursor = await import("./index.js");
	const config = { visibleModels: ["gpt-6.3-astra-high"] };
	let revision = 7;
	const updates = [];
	let handler;
	const settings = {
		describe: () => [{ ns: cursor.SETTINGS_NAMESPACE, revision }],
		update: async (ns, patch, expectedRevision) => {
			assert.equal(ns, cursor.SETTINGS_NAMESPACE);
			if (expectedRevision !== revision) {
				throw new Error(`settings namespace "${ns}" changed since it was read (expected revision ${expectedRevision}, now ${revision})`);
			}
			updates.push({ ns, patch, expectedRevision });
			Object.assign(config, patch);
			revision += 1;
		},
	};
	const ctx = {
		credentials: {},
		logger: {},
		fiber: {},
		get(name) { return name === "settings" ? settings : undefined; },
		on() {},
		llm: { registerAdapter() {} },
		inject(deps, callback) {
			if (deps.includes("settings")) callback({ settings, effect: (fn) => fn() });
			else if (deps.includes("connection")) callback({
				connection: { register(_owner, _channel, routeHandler) { handler = routeHandler; return () => {}; } },
				webServer: {},
				effect: (fn) => fn(),
			});
		},
	};
	cursor.apply(ctx, config);
	assert.equal(typeof handler, "function");
	const signal = new AbortController().signal;
	const selection = ["claude-opus-5-high", "composer-2.5"];
	let response = await handler("settings/update", { visibleModels: selection, revision: 7 }, signal);
	assert.equal(response.ok, true);
	assert.deepEqual(response.value.visibleModels, selection);
	assert.equal(response.value.revision, 8);
	assert.deepEqual(updates, [{ ns: cursor.SETTINGS_NAMESPACE, patch: { visibleModels: selection }, expectedRevision: 7 }]);

	for (const bad of [[], ["a", "a"], [1], [""], "default", {}, null]) {
		response = await handler("settings/update", { visibleModels: bad, revision }, signal);
		assert.equal(response.ok, false);
		assert.equal(response.error.code, "bad-request");
	}
	assert.equal(updates.length, 1);
	assert.equal(revision, 8);
	assert.deepEqual(config.visibleModels, selection);

	const stale = await handler("settings/update", { visibleModels: ["gpt-6.3-astra-high"], revision: 7 }, signal);
	assert.equal(stale.ok, false);
	assert.match(stale.error.message, /revision|conflict/i);
	assert.equal(updates.length, 1);

	response = await handler("settings/update", { disableBuiltinTools: false, revision }, signal);
	assert.equal(response.ok, true);
	assert.equal(response.value.disableBuiltinTools, false);
	assert.equal(config.disableBuiltinTools, false);
	assert.deepEqual(updates.at(-1).patch, { disableBuiltinTools: false });
	assert.equal(updates.length, 2);

	const invalidFlag = await handler("settings/update", { disableBuiltinTools: "off", revision }, signal);
	assert.equal(invalidFlag.ok, false);
	assert.equal(updates.length, 2);
});

test("interaction_query frames decode their id and variant and produce a trace label", async () => {
	const cursor = await import("./index.js");
	for (const variant of [2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 14, 99]) {
		const id = 300 + variant;
		const query = new Writer().varint(1, id).message(variant, new Uint8Array()).finish();
		assert.deepEqual(cursor.decodeInteractionQuery(query), { id, variant });
		const payload = new Writer().message(7, query).finish();
		assert.deepEqual(cursor.decodeAgentServerMessage(payload), { case: "interactionQuery", value: { id, variant } });
		assert.equal(cursor.describeServerFrame({ flags: 0, payload }), `interactionQuery#${variant}(id=${id})`);
	}
});

test("interaction_query frames receive immediate variant-specific replies", async () => {
	const reason = "Built-in Cursor tool is unavailable here. Use the MCP tools provided by the client (for example web_fetch or web_search) instead.";
	for (const variant of [2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 14]) {
		const { adapter, runs } = fixture({}, [[interactionQueryFrame(41, variant), ended()]]);
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.equal(runs[0].writes.length, 2, `request plus reply for variant ${variant}`);
		const reply = runs[0].writes[1];
		const parsed = decodeRejectionReply(reply, variant);
		assert.equal(parsed.id, 41);
		assert.equal(parsed.variant, variant);
		if (variant === 8) assert.equal(parsed.rejected, undefined);
		else assert.equal(parsed.rejected.reason, reason);
		assert.equal(chunks.at(-1).reason.kind, "stop");
	}
});

test("interaction_query replies surface a reader-visible progress line", async () => {
	const labels = {
		2: "web search", 3: "ask question", 4: "switch mode", 7: "create plan", 8: "setup VM environment", 9: "web fetch",
		10: "pull request management", 11: "MCP auth", 12: "generate image", 13: "replace environment", 14: "connect source control",
	};
	for (const [variant, label] of Object.entries(labels).map(([key, value]) => [Number(key), value])) {
		const { adapter } = fixture({}, [[interactionQueryFrame(41, variant), ended()]]);
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		const progress = chunks.filter((chunk) => chunk.type === "reasoning-delta").map((chunk) => chunk.text).join("");
		const expected = variant === 8
			? `[cursor] answered Cursor's built-in ${label} request without running it; use the DSH tools instead\n`
			: `[cursor] declined Cursor's built-in ${label} request; use the DSH tools instead\n`;
		assert.ok(progress.includes(expected), `expected progress for variant ${variant}: ${expected}`);
	}
});

test("unknown interaction_query variants are logged and abort the run", async () => {
	for (const variant of [15, 99]) {
		const warnings = [];
		const logger = { warn: (...args) => warnings.push(args.map(String).join(" ")) };
		const { adapter, runs } = fixture({ logger }, [[interactionQueryFrame(23, variant), ended()]]);
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.equal(runs[0].aborted, true);
		assert.ok(runs[0].abortError instanceof Error);
		const expected = "unsupported interaction_query variant " + variant;
		assert.ok(runs[0].abortError.message.includes(expected));
		assert.ok(warnings.some((line) => line.includes("unsupported interaction_query variant") && line.includes(String(variant))));
		assert.equal(runs[0].writes.length, 1, "unknown variants receive no reply");
		assert.equal(chunks.at(-1).reason.kind, "error");
		assert.ok(chunks.at(-1).reason.failure.message.includes(expected));
	}
});

test("stalled run aborts when an interaction_query remains unanswered despite text output", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dsh-cursor-stall-"));
	try {
		const hangTracePath = join(dir, "trace.log");
		const run = stallingRun(
			[textDeltaFrame("partial answer"), interactionQueryFrame(77, 2)],
			{ rejectInteractionWrites: true },
		);
		const { adapter } = fixture({
			createAgentRun: () => run,
			progressTimeoutMs: 15,
			idleTimeoutMs: 200,
			idleCheckIntervalMs: 2,
			hangTracePath,
		});
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.ok(chunks.some((chunk) => chunk.type === "text-delta" && chunk.text === "partial answer"));
		assert.equal(run.aborted, true);
		assert.ok(run.abortError instanceof Error);
		assert.match(run.abortError.message, /interaction_query #77 \(variant 2\) was not answered/);
		assert.equal(run.pauseCalls, 0);
		assert.equal(chunks.at(-1).reason.kind, "error");
		assert.match(chunks.at(-1).reason.failure.message, /was not answered/);
		const trace = readFileSync(hangTracePath, "utf8");
		assert.match(trace, /interactionQuery#2\(id=77\)/);
		assert.match(trace, /interactionResponse#2/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stalled run aborts when toolCallStarted never receives mcpArgs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dsh-cursor-stall-started-"));
	try {
		const run = stallingRun([textDeltaFrame("partial answer"), toolCallStartedFrame()]);
		const { adapter } = fixture({
			createAgentRun: () => run,
			progressTimeoutMs: 15,
			idleTimeoutMs: 200,
			idleCheckIntervalMs: 2,
			hangTracePath: join(dir, "trace.log"),
		});
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.equal(run.aborted, true);
		assert.ok(run.abortError instanceof Error);
		assert.match(run.abortError.message, /never sent mcpArgs/);
		assert.equal(run.pauseCalls, 0);
		assert.equal(chunks.at(-1).reason.kind, "error");
		assert.match(chunks.at(-1).reason.failure.message, /never sent mcpArgs/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stalled run with only text output still pauses for the next DSH step", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dsh-cursor-stall-pause-"));
	try {
		const run = stallingRun([textDeltaFrame("ordinary answer")]);
		const { adapter } = fixture({
			createAgentRun: () => run,
			progressTimeoutMs: 15,
			idleTimeoutMs: 200,
			idleCheckIntervalMs: 2,
			hangTracePath: join(dir, "trace.log"),
		});
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.ok(chunks.some((chunk) => chunk.type === "text-delta" && chunk.text === "ordinary answer"));
		assert.equal(run.pauseCalls, 1);
		assert.equal(run.aborted, false);
		assert.equal(chunks.at(-1).reason.kind, "stop");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("disableBuiltinTools gates the RequestContext off switches by setting and keeps false byte-identical", async () => {
	const cursor = await import("./index.js");
	const tools = [new Writer().string(1, "demo_tool").finish()];
	const baselineContext = new Writer();
	for (const tool of tools) baselineContext.message(7, tool);
	const baseline = new Writer().message(1, new Writer().message(1, baselineContext.finish()).finish()).finish();
	assert.deepEqual(cursor.encodeRequestContextResult(tools, false), baseline);
	assert.equal(cursor.DEFAULT_DISABLE_BUILTIN_TOOLS, true);
	assert.deepEqual(cursor.DISABLED_BUILTIN_TOOL_FIELDS, [17, 24]);

	const enabled = cursor.encodeRequestContextResult(tools, true);
	assert.deepEqual(enabled, cursor.encodeRequestContextResult(tools));
	const context = field(field(enabled, 1), 1);
	const fields = wireFields(context);
	assert.deepEqual(fields.filter((entry) => entry.field === 7).map((entry) => entry.payload), tools);
	assert.deepEqual(
		fields.filter((entry) => entry.wireType === 0).map(({ field: number, wireType, value }) => ({ field: number, wireType, value })),
		cursor.DISABLED_BUILTIN_TOOL_FIELDS.map((field) => ({ field, wireType: 0, value: 0 })),
	);
});

test("the runtime settings UI exposes disableBuiltinTools in every locale", async () => {
	const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
	assert.equal((source.match(/^\s*disableBuiltinTools:\s+"/gm) ?? []).length, 12);
	assert.equal((source.match(/^\s*disableBuiltinToolsHint:/gm) ?? []).length, 12);
	assert.ok(source.includes('field("disableBuiltinTools", "disableBuiltinTools", "disableBuiltinToolsHint", { type: "checkbox", wide: true })'));
	assert.ok(/for \(const key of \[[^\]]*"disableBuiltinTools"[^\]]*\]\)/.test(source));
});

test("complete parallel turn results resume the live bridge and are matched by callId", async () => {
	const { adapter, runs } = fixture({}, [[
		toolFrame({ id: 1, execId: "exec-a", callId: "call-a" }),
		toolFrame({ id: 2, execId: "exec-b", callId: "call-b" }),
		saved(),
		textDeltaFrame("done"),
		ended(),
	]]);
	const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", sessionId: "parallel-resume", messages, tools: [{ name: "read", parameters: {} }] };
	const first = await collect(adapter.stream(options));
	assert.equal(first.at(-1).reason.kind, "tool-calls");
	const before = runs[0].writes.length;
	const resultB = { role: "tool", toolCallId: "call-b", content: [{ type: "text", text: "B result" }] };
	const resultA = { role: "tool", toolCallId: "call-a", content: [{ type: "text", text: "A result" }] };
	const second = await collect(adapter.stream({ ...options, messages: [...messages, assistantReply, resultB, resultA] }));
	assert.equal(second.at(-1).reason.kind, "stop");
	assert.equal(runs.length, 1);
	const continuation = runs[0].writes.slice(before).map(decodeToolResultWrite);
	assert.equal(continuation.length, 2);
	assert.deepEqual(
		continuation.map(({ id, execId, text, isError }) => ({ id, execId, text, isError })).sort((a, b) => a.id - b.id),
		[
			{ id: 1, execId: "exec-a", text: "A result", isError: false },
			{ id: 2, execId: "exec-b", text: "B result", isError: false },
		],
	);
});

test("history tool results before the action boundary never satisfy a missing current-turn result", async () => {
	const warnings = [];
	const logger = { warn: (...args) => warnings.push(args.map(String).join(" ")) };
	const { adapter, runs } = fixture({ logger }, [[toolFrame(), saved()], [textDeltaFrame("done"), ended()]]);
	const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", sessionId: "stale-result", messages, tools: [{ name: "read", parameters: {} }] };
	const first = await collect(adapter.stream(options));
	assert.equal(first.at(-1).reason.kind, "tool-calls");
	const before = runs[0].writes.length;
	const oldResult = { role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "stale result" }] };
	const second = await collect(adapter.stream({ ...options, messages: [...messages, oldResult, assistantReply] }));
	assert.equal(second.at(-1).reason.kind, "stop");
	assert.equal(runs.length, 2, "cold-start rebuild creates a new Cursor Run");
	assert.equal(runs[0].closeCount, 1);
	assert.equal(runs[0].writes.length, before, "no placeholder result is written to the old bridge");
	assert.notDeepEqual(sentState(runs[1]), checkpoint);
	assert.ok(warnings.some((line) => line.includes("missing current-turn tool results for call-1")));
	assert.ok(runs.flatMap((run) => run.writes).every((bytes) => !Buffer.from(bytes).includes("Tool result not provided")));
});

test("duplicate current-turn results for a pending call force a cold-start rebuild", async () => {
	const warnings = [];
	const logger = { warn: (...args) => warnings.push(args.map(String).join(" ")) };
	const { adapter, runs } = fixture({ logger }, [[toolFrame(), saved()], [textDeltaFrame("done"), ended()]]);
	const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", sessionId: "duplicate-result", messages, tools: [{ name: "read", parameters: {} }] };
	await collect(adapter.stream(options));
	const result = { role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "one result" }] };
	const second = await collect(adapter.stream({ ...options, messages: [...messages, assistantReply, result, { ...result, content: [{ type: "text", text: "other result" }] }] }));
	assert.equal(second.at(-1).reason.kind, "stop");
	assert.equal(runs.length, 2);
	assert.ok(warnings.some((line) => line.includes("duplicate current-turn tool results for call-1")));
});

test("pure system reminders keep the bridge resumable while real user text forces a rebuild", async () => {
	const reminder = { role: "user", content: [{ type: "text", text: "<system-reminder>\nTime sampled while preparing this step.\n</system-reminder>" }] };
	const result = { role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "done" }] };
	const plain = fixture({}, [[toolFrame(), saved(), textDeltaFrame("done"), ended()]]);
	const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", sessionId: "reminder-resume", messages, tools: [{ name: "read", parameters: {} }] };
	await collect(plain.adapter.stream(options));
	const resumed = await collect(plain.adapter.stream({ ...options, messages: [...messages, assistantReply, reminder, result] }));
	assert.equal(resumed.at(-1).reason.kind, "stop");
	assert.equal(plain.runs.length, 1, "a reminder does not invalidate the live bridge");

	const warnings = [];
	const logger = { warn: (...args) => warnings.push(args.map(String).join(" ")) };
	const interrupted = fixture({ logger }, [[toolFrame(), saved()], [textDeltaFrame("done"), ended()]]);
	await collect(interrupted.adapter.stream({ ...options, sessionId: "reminder-interrupt" }));
	const reminderWithText = { role: "user", content: [{ type: "text", text: "<system-reminder>\nignored part\n</system-reminder>\nAlso, stop now." }] };
	const rebuilt = await collect(interrupted.adapter.stream({ ...options, sessionId: "reminder-interrupt", messages: [...messages, assistantReply, reminderWithText, result] }));
	assert.equal(rebuilt.at(-1).reason.kind, "stop");
	assert.equal(interrupted.runs.length, 2);
	assert.ok(warnings.some((line) => line.includes("a new user message interrupted the tool round")));
});

test("interaction replies keep id-scoped pending entries when an earlier concurrent write fails", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dsh-cursor-interaction-map-"));
	try {
		let writes = 0;
		const run = stallingRun(
			[textDeltaFrame("partial answer"), interactionQueryFrame(501, 2), interactionQueryFrame(502, 9)],
			{ acceptInteractionWrite: () => (++writes !== 1) },
		);
		const warnings = [];
		const logger = { warn: (...args) => warnings.push(args.map(String).join(" ")) };
		const { adapter } = fixture({
			createAgentRun: () => run,
			logger,
			progressTimeoutMs: 15,
			idleTimeoutMs: 200,
			idleCheckIntervalMs: 2,
			hangTracePath: join(dir, "trace.log"),
		});
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.equal(run.aborted, true);
		assert.ok(run.abortError instanceof Error);
		assert.match(run.abortError.message, /interaction_query #501 \(variant 2\) was not answered/);
		assert.doesNotMatch(run.abortError.message, /#502/);
		assert.ok(warnings.some((line) => line.includes("could not send interaction_response")));
		assert.equal(chunks.at(-1).reason.kind, "error");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a native toolCallStarted never waits for mcpArgs and cannot cause a false MCP stall", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dsh-cursor-native-start-"));
	try {
		const run = stallingRun([textDeltaFrame("partial answer"), toolCallStartedFrame("native-1", false)]);
		const { adapter } = fixture({
			createAgentRun: () => run,
			progressTimeoutMs: 15,
			idleTimeoutMs: 200,
			idleCheckIntervalMs: 2,
			hangTracePath: join(dir, "trace.log"),
		});
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.equal(run.aborted, false);
		assert.equal(run.pauseCalls, 1);
		assert.equal(chunks.at(-1).reason.kind, "stop");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pending MCP calls are removed by callId and only the missing ids are reported", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dsh-cursor-mcp-ids-"));
	try {
		const run = stallingRun([
			textDeltaFrame("partial answer"),
			toolCallStartedFrame("call-a"),
			toolCallStartedFrame("call-b"),
			toolCallCompletedFrame("call-a"),
		]);
		const { adapter } = fixture({
			createAgentRun: () => run,
			progressTimeoutMs: 15,
			idleTimeoutMs: 200,
			idleCheckIntervalMs: 2,
			hangTracePath: join(dir, "trace.log"),
		});
		const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.equal(run.aborted, true);
		assert.ok(run.abortError instanceof Error);
		assert.match(run.abortError.message, /never sent mcpArgs \(call-b\)/);
		assert.doesNotMatch(run.abortError.message, /call-a/);
		assert.equal(chunks.at(-1).reason.kind, "error");

		const done = stallingRun([textDeltaFrame("partial answer"), toolCallStartedFrame("call-a"), toolCallCompletedFrame("call-a")]);
		const fixed = fixture({
			createAgentRun: () => done,
			progressTimeoutMs: 15,
			idleTimeoutMs: 200,
			idleCheckIntervalMs: 2,
			hangTracePath: join(dir, "trace.log"),
		});
		const finished = await collect(fixed.adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages }));
		assert.equal(done.aborted, false);
		assert.equal(done.pauseCalls, 1);
		assert.equal(finished.at(-1).reason.kind, "stop");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("mcpArgs clears the matching pending MCP call before the stall watchdog", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dsh-cursor-mcp-clear-"));
	try {
		for (const startedId of ["call-1", ""]) {
			const run = stallingRun([toolCallStartedFrame(startedId), toolFrame({ callId: "call-1" }), textDeltaFrame("still here")]);
			const { adapter } = fixture({
				createAgentRun: () => run,
				progressTimeoutMs: 15,
				idleTimeoutMs: 200,
				idleCheckIntervalMs: 2,
				hangTracePath: join(dir, "trace.log"),
			});
			const chunks = await collect(adapter.stream({ provider: PROVIDER, model: "gpt-6.3-astra-high", messages, tools: [{ name: "read", parameters: {} }] }));
			assert.equal(run.aborted, false, "mcpArgs consumed the pending MCP call for startedId=" + JSON.stringify(startedId));
			assert.equal(run.pauseCalls, 1);
			assert.equal(chunks.at(-1).reason.kind, "tool-calls");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stream timeout defaults remain idle 120s, progress 60s and tool-call settle 500ms", async () => {
	const cursor = await import("./index.js");
	assert.equal(cursor.STREAM_IDLE_TIMEOUT_MS, 120000);
	assert.equal(cursor.STREAM_PROGRESS_TIMEOUT_MS, 60000);
	assert.equal(cursor.STREAM_TOOL_PROGRESS_TIMEOUT_MS, 90000);
	assert.equal(cursor.TOOL_CALL_SETTLE_MS, 500);
});

test("one missing result among several pending calls also forces a cold-start rebuild", async () => {
	const warnings = [];
	const logger = { warn: (...args) => warnings.push(args.map(String).join(" ")) };
	const { adapter, runs } = fixture({ logger }, [[
		toolFrame({ id: 1, execId: "exec-a", callId: "call-a" }),
		toolFrame({ id: 2, execId: "exec-b", callId: "call-b" }),
		saved(),
	], [textDeltaFrame("done"), ended()]]);
	const options = { provider: PROVIDER, model: "gpt-6.3-astra-high", sessionId: "partial-parallel-result", messages, tools: [{ name: "read", parameters: {} }] };
	const first = await collect(adapter.stream(options));
	assert.equal(first.at(-1).reason.kind, "tool-calls");
	const resultA = { role: "tool", toolCallId: "call-a", content: [{ type: "text", text: "A only" }] };
	const second = await collect(adapter.stream({ ...options, messages: [...messages, assistantReply, resultA] }));
	assert.equal(second.at(-1).reason.kind, "stop");
	assert.equal(runs.length, 2);
	assert.equal(runs[0].closeCount, 1);
	assert.ok(warnings.some((line) => line.includes("missing current-turn tool results for call-b")));
	assert.ok(!warnings.some((line) => line.includes("resumed the live Cursor bridge")));
});
