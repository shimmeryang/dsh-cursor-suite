/**
 * Contract tests for P0-1/P0-2/P0-4/P0-5 and P1-1/P1-2 in lib/cursor/index.js.
 * Uses an injected fake AgentRun and isolated temporary directories only.
 * Run: node --test lib/cursor/protocol-contract.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorAdapter, PROVIDER, decodeCheckpointUsedTokens, decodeCheckpointTokenUsage, decodeInteractionUpdate, describeServerFrame, extractSystemText, isRetryableConnectError, classifyCursorError, coldStartActionText, resolveCursorSettings, Config, DEFAULT_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW, DEFAULT_CONNECT_RETRY_COUNT, DEFAULT_RETRY_COUNT, DEFAULT_STREAM_TAIL_SETTLE_MS, STREAM_TOOL_PROGRESS_TIMEOUT_MS } from "./index.js";
import { Reader, Writer } from "./proto.js";
import { SessionStore, sessionMetadataPath, blobPath } from "./session-store.js";

const messages = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
const frame = (payload) => ({ flags: 0, payload });
const ended = () => frame(new Writer().message(1, new Writer().message(14, new Uint8Array()).finish()).finish());
const saved = (bytes = checkpointBytes) => frame(new Writer().message(3, bytes).finish());
const checkpointBytes = new Writer().bytes(1, Uint8Array.of(42)).finish();
const textDeltaFrame = (text) => frame(new Writer().message(1, new Writer().message(1, new Writer().string(1, text).finish()).finish()).finish());
const heartbeatFrame = () => frame(new Writer().message(1, new Writer().message(13, new Uint8Array()).finish()).finish());
const interactionQueryFrame = (id, variant) => frame(new Writer().message(7, new Writer().varint(1, id).message(variant, new Uint8Array()).finish()).finish());
const checkpointWithUsage = (f1, f2) => {
	let details = new Writer();
	if (f1 !== undefined) details = details.varint(1, f1);
	if (f2 !== undefined) details = details.varint(2, f2);
	return new Writer().message(5, details.finish()).finish();
};
function field(bytes, wanted) {
	const reader = new Reader(bytes);
	while (!reader.done) { const tag = reader.tag(); if (tag.field === wanted && tag.wireType === 2) return reader.bytes(); reader.skip(tag.wireType); }
	return undefined;
}
const runRequestOf = (writes) => field(writes[0], 1);
const sentConversationId = (run) => new TextDecoder().decode(field(runRequestOf(run.writes), 5));
const sentState = (run) => field(runRequestOf(run.writes), 1);
const sentActionUserText = (run) => {
	const action = field(runRequestOf(run.writes), 2);
	const userMessageAction = field(action, 1);
	const userMessage = field(userMessageAction, 1);
	return new TextDecoder().decode(field(userMessage, 1));
};

function fakeRun(frames, behavior = {}) {
	const run = {
		queue: [...frames], writes: [], closed: 0, aborted: false, abortError: undefined, finished: false, closeCount: 0,
		responseContentType: behavior.contentType ?? "application/connect+proto", responseStatus: undefined, trailers: {},
		lastWriteError: undefined,
		async start() { if (behavior.startError !== undefined) throw behavior.startError; if (behavior.unresolved) return; },
		async waitForResponse() { if (behavior.responseError !== undefined) throw behavior.responseError; run.responseStatus = behavior.status ?? 200; return behavior.status ?? 200; },
		startHeartbeat() {},
		writeMessage(bytes) { run.writes.push(bytes); if (behavior.writeError !== undefined) { run.lastWriteError = behavior.writeError; return false; } return true; },
		close() { run.closed += 1; run.closeCount += 1; run.finished = true; },
		abort(error) { run.aborted = true; run.abortError = error; run.finished = true; },
	};
	run.writes = [];
	// Preserve methods while allowing writes to stay observable after closed counter increments.
	run.stream = { destroyed: false };
	run.frames = {
		async next() {
			if (run.queue.length > 0) return run.queue.shift();
			if (behavior.waitForever) return new Promise(() => {});
			return undefined;
		},
		pause() {}, resume() {},
	};
	if (behavior.writeReturnsFalseWith) run.writeMessage = (bytes) => { run.writes.push(bytes); run.lastWriteError = behavior.writeReturnsFalseWith; return false; };
	return run;
}

function controlledRun(options = {}) {
	const waiters = [];
	const run = {
		queue: [], writes: [], pauseCalls: 0, closed: 0, aborted: false, abortError: undefined, finished: false, paused: false,
		responseContentType: "application/connect+proto", trailers: {}, rejectInteractionWrites: options.rejectInteractionWrites === true,
		async start() {}, async waitForResponse() { return 200; }, startHeartbeat() {},
		writeMessage(bytes) { this.writes.push(bytes); if (this.rejectInteractionWrites && bytes[0] === 0x32) return false; return true; },
		close() { this.closed += 1; this.finished = true; for (const w of waiters.splice(0)) w.resolve(undefined); },
		abort(error) { this.aborted = true; this.abortError = error; this.finished = true; for (const w of waiters.splice(0)) w.reject(error); },
		enqueue(...frames) { for (const frame of frames) { if (waiters.length > 0) waiters.shift().resolve(frame); else run.queue.push(frame); } },
		frames: {
			async next() {
				if (run.queue.length > 0) return run.queue.shift();
				if (run.aborted) throw run.abortError;
				if (run.paused) return undefined;
				return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
			},
			pause() { run.pauseCalls += 1; run.paused = true; for (const w of waiters.splice(0)) w.resolve(undefined); },
			resume() { run.paused = false; },
		},
	};
	return run;
}
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(options = {}, behaviorList = []) {
	const runs = [];
	const adapter = new CursorAdapter({
		auth: { accessToken: async () => "fixture-token" },
		fetchModels: async () => [],
		sessionStoreDir: null,
		createAgentRun: () => { const behavior = behaviorList.shift() ?? {}; const run = fakeRun(behavior.frames ?? [textDeltaFrame("done"), ended()], behavior); runs.push(run); return run; },
		...options,
	});
	return { adapter, runs, options: { provider: PROVIDER, model: "gemini-4-neon-low", ...options.requestOptions } };
}
async function collect(iterable) { const chunks = []; for await (const chunk of iterable) chunks.push(chunk); return chunks; }
const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

// ---------------------------------------------------------------- configuration
test("P0-5/P1-1/P1-2: new Config fields are volatile with documented defaults", () => {
	const fields = Config.dict ?? Config.meta?.dict ?? undefined;
	for (const name of ["connectRetryCount", "sessionStoreDir", "sessionDiskTtlMs", "sessionStoreMaxBytes", "streamTailSettleMs"]) {
		// Schemastery exposes the object schema through `.dict`; confirm the field exists and carries meta.volatile.
		const schema = Config.dict?.[name];
		assert.ok(schema, `Config declares ${name}`);
		assert.equal(schema.meta?.volatile, true, `${name} keeps .volatile()`);
	}
	const defaults = resolveCursorSettings({});
	assert.equal(defaults.connectRetryCount, 2);
	assert.equal(DEFAULT_CONNECT_RETRY_COUNT, 2);
	assert.equal(defaults.retryCount, DEFAULT_RETRY_COUNT);
	assert.equal(DEFAULT_RETRY_COUNT, 0);
	assert.equal(defaults.sessionDiskTtlMs, 7 * 24 * 60 * 60 * 1000);
	assert.equal(defaults.sessionStoreMaxBytes, 512 * 1024 * 1024);
	assert.equal(defaults.streamTailSettleMs, 15000);
	assert.equal(DEFAULT_STREAM_TAIL_SETTLE_MS, 15000);
	assert.equal(defaults.sessionStoreDir, join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".dsh", "cursor-sessions"));
	assert.equal(defaults.contextWindow, undefined);
	// null/empty/whitespace disable disk persistence.
	assert.equal(resolveCursorSettings({ sessionStoreDir: null }).sessionStoreDir, undefined);
	assert.equal(resolveCursorSettings({ sessionStoreDir: "" }).sessionStoreDir, undefined);
	assert.equal(resolveCursorSettings({ sessionStoreDir: "   " }).sessionStoreDir, undefined);
	assert.equal(resolveCursorSettings({ sessionStoreDir: undefined }).sessionStoreDir, defaults.sessionStoreDir);
	assert.equal(resolveCursorSettings({ sessionStoreDir: " D:/tmp/sessions " }).sessionStoreDir, "D:/tmp/sessions");
	for (const bad of [-1, 1.5, 11, "2", __dirnameLike()]) assert.throws(() => resolveCursorSettings({ connectRetryCount: bad }), /connectRetryCount/);
	for (const bad of [-1, 1.5, "0"]) assert.throws(() => resolveCursorSettings({ sessionDiskTtlMs: bad }), /sessionDiskTtlMs/);
	for (const bad of [-1, 1.5, Infinity]) assert.throws(() => resolveCursorSettings({ sessionStoreMaxBytes: bad }), /sessionStoreMaxBytes/);
	for (const bad of [-1, 1.5, 600001, "15000"]) assert.throws(() => resolveCursorSettings({ streamTailSettleMs: bad }), /streamTailSettleMs/);
	for (const bad of [12, {}, [], true]) assert.throws(() => resolveCursorSettings({ sessionStoreDir: bad }), /sessionStoreDir/);
	assert.equal(resolveCursorSettings({ connectRetryCount: 0 }).connectRetryCount, 0);
	assert.equal(resolveCursorSettings({ connectRetryCount: 10 }).connectRetryCount, 10);
	assert.equal(resolveCursorSettings({ streamTailSettleMs: 0 }).streamTailSettleMs, 0);
});
function __dirnameLike() { return () => 1; }

// ---------------------------------------------------------------- P0-1 conversationId
test("P0-1: a session keeps one conversationId across hot turns, and stateless calls get fresh ids", async () => {
	const { adapter, runs, options } = fixture({}, [
		{ frames: [saved(checkpointBytes), textDeltaFrame("one"), ended()] },
		{ frames: [saved(checkpointBytes), textDeltaFrame("two"), ended()] },
		{ frames: [saved(checkpointBytes), textDeltaFrame("three"), ended()] },
		{ frames: [textDeltaFrame("done"), ended()] }, { frames: [textDeltaFrame("done"), ended()] }, { frames: [textDeltaFrame("done"), ended()] },
	]);
	for (const n of [1, 2, 3]) {
		const chunks = await collect(adapter.stream({ ...options, sessionId: "conv-session", messages: [{ role: "user", content: [{ type: "text", text: n === 1 ? "hello" : `hello ${n}` }] }] }));
		assert.equal(chunks.at(-1).reason.kind, "stop");
		if (n > 1) assert.deepEqual(sentState(runs[n - 1]), checkpointBytes, `turn ${n} reuses the checkpoint as a hot turn`);
	}
	const id = sentConversationId(runs[0]);
	assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.equal(sentConversationId(runs[1]), id);
	assert.equal(sentConversationId(runs[2]), id);
	// Each action keeps its own random messageId (G4N-13 untouched): the two wire requests differ.
	assert.notDeepEqual(runs[0].writes[0], runs[1].writes[0]);
	// Stateless calls each get a fresh id.
	await collect(adapter.stream(options));
	await collect(adapter.stream(options));
	await collect(adapter.stream(options));
	const stateless = [runs[3], runs[4], runs[5]].map(sentConversationId);
	assert.equal(new Set(stateless).size, 3);
	assert.ok(!stateless.includes(id));
	// The same text without a session also gets distinct ids.
	await collect(adapter.stream(options));
	assert.notEqual(sentConversationId(runs[6]), runs[6].writes[0] && runs[5] ? sentConversationId(runs[5]) : id);
});

test("P0-1: compaction, replay and model-route changes rotate the conversationId and discard the checkpoint", async () => {
	const { adapter, runs, options } = fixture({}, [
		{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }, { frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] },
		{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }, { frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] },
		{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }, { frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] },
	]);
	await collect(adapter.stream({ ...options, sessionId: "rotate", messages }));
	const original = sentConversationId(runs[0]);
	const compact = [{ role: "user", content: [{ type: "text", text: "summary" }], source: { kind: "compact-checkpoint", compactionId: "cmp-1" } }];
	await collect(adapter.stream({ ...options, sessionId: "rotate", messages: compact }));
	const afterCompact = sentConversationId(runs[1]);
	assert.notEqual(afterCompact, original);
	assert.notDeepEqual(sentState(runs[1]), checkpointBytes);
	// Same compactionId on the next turn stays hot with the rotated id.
	await collect(adapter.stream({ ...options, sessionId: "rotate", messages: compact }));
	assert.equal(sentConversationId(runs[2]), afterCompact);
	assert.deepEqual(sentState(runs[2]), checkpointBytes);
	// New compactionId rotates again.
	await collect(adapter.stream({ ...options, sessionId: "rotate", messages: [{ ...compact[0], source: { kind: "compact-checkpoint", compactionId: "cmp-2" } }] }));
	const afterSecond = sentConversationId(runs[3]);
	assert.notEqual(afterSecond, afterCompact);
	assert.notEqual(afterSecond, original);
	// replayHistoryEachStep rotates on every step.
	let replay = false;
	const replayFixture = fixture({ settings: () => ({ replayHistoryEachStep: replay }) }, [
		{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }, { frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] },
	]);
	await collect(replayFixture.adapter.stream({ ...replayFixture.options, sessionId: "replay" }));
	const replayFirst = sentConversationId(replayFixture.runs[0]);
	replay = true;
	await collect(replayFixture.adapter.stream({ ...replayFixture.options, sessionId: "replay" }));
	const replaySecond = sentConversationId(replayFixture.runs[1]);
	assert.notEqual(replaySecond, replayFirst);
	assert.notDeepEqual(sentState(replayFixture.runs[1]), checkpointBytes);
	// Model route change rotates.
	await collect(adapter.stream({ ...options, sessionId: "rotate", model: "gpt-6.3-astra-high", messages: compact }));
	const rotatedRoute = sentConversationId(runs[4]);
	assert.notEqual(rotatedRoute, afterSecond);
	assert.notDeepEqual(sentState(runs[4]), checkpointBytes);
});

test("P0-1: buildRunPayload reuses a persisted conversationId only when a checkpoint is present", async () => {
	const { buildRunPayload } = await import("./index.js");
	const persisted = { checkpoint: checkpointBytes, blobs: new Map(), conversationId: "fixed-conv-id" };
	const hot = buildRunPayload({ messages }, "gemini-4-neon-low", persisted);
	assert.equal(hot.conversationId, "fixed-conv-id");
	// Extract conversation_id from the encoded run request.
	const extract = (payload) => {
		const runRequest = field(payload, 1);
		return new TextDecoder().decode(field(runRequest, 5));
	};
	assert.equal(extract(hot.payload), "fixed-conv-id");
	// No checkpoint: fresh id and persisted state updated.
	const cold = { blobs: new Map(), conversationId: "fixed-conv-id" };
	const builtCold = buildRunPayload({ messages }, "gemini-4-neon-low", cold);
	assert.notEqual(builtCold.conversationId, "fixed-conv-id");
	assert.equal(cold.conversationId, builtCold.conversationId);
	assert.equal(extract(builtCold.payload), builtCold.conversationId);
	// Undefined persisted (stateless) still returns a fresh id each call.
	const a = buildRunPayload({ messages }, "m", undefined);
	const b = buildRunPayload({ messages }, "m", undefined);
	assert.notEqual(a.conversationId, b.conversationId);
	// Hot payloads with the same conversationId still differ per action messageId.
	const first = buildRunPayload({ messages }, "m", persisted);
	const second = buildRunPayload({ messages }, "m", persisted);
	assert.notDeepEqual(first.payload, second.payload);
});

// ---------------------------------------------------------------- P0-2 context window
test("P0-2: checkpoint token usage decodes usedTokens f5.f1 and contextWindow f5.f2", () => {
	const cp = checkpointWithUsage(11948, 300000);
	assert.deepEqual(decodeCheckpointTokenUsage(cp), { usedTokens: 11948, contextWindow: 300000 });
	assert.equal(decodeCheckpointUsedTokens(cp), 11948);
	assert.deepEqual(decodeCheckpointTokenUsage(checkpointWithUsage(123, undefined)), { usedTokens: 123 });
	assert.deepEqual(decodeCheckpointTokenUsage(checkpointWithUsage(undefined, 200000)), { contextWindow: 200000 });
	assert.equal(decodeCheckpointUsedTokens(checkpointWithUsage(undefined, 200000)), undefined);
	assert.deepEqual(decodeCheckpointTokenUsage(checkpointWithUsage(0, 0)), {});
	assert.deepEqual(decodeCheckpointTokenUsage(new Uint8Array([0x2a, 0x99, 0x01])), {}, "unreadable checkpoint yields empty usage");
	assert.deepEqual(decodeCheckpointTokenUsage(undefined), {});
	assert.equal(decodeCheckpointUsedTokens(undefined), undefined);
	// f2 before f1 in wire order decodes both.
	const details = new Writer().varint(2, 250000).varint(1, 777).finish();
	assert.deepEqual(decodeCheckpointTokenUsage(new Writer().message(5, details).finish()), { usedTokens: 777, contextWindow: 250000 });
	// Uses varint f2 values beyond 32 bits too (exact BigInt path through varint()).
	assert.equal(decodeCheckpointTokenUsage(checkpointWithUsage(1, 0xFFFFFFFF)).contextWindow, 0xFFFFFFFF);
});

test("P0-2: resolveModel defaults to 270k and caches min(observed f2, 270000) per model", async () => {
	const { adapter, runs, options } = fixture({}, [
		{ frames: [saved(checkpointWithUsage(11948, 300000)), textDeltaFrame("done"), ended()] },
		{ frames: [saved(checkpointWithUsage(500, 200000)), textDeltaFrame("done"), ended()] },
		{ frames: [saved(checkpointWithUsage(500, undefined)), textDeltaFrame("done"), ended()] },
		{ frames: [saved(checkpointWithUsage(500, 0)), textDeltaFrame("done"), ended()] },
		{ frames: [saved(checkpointWithUsage(500, 270000)), textDeltaFrame("done"), ended()] },
	]);
	assert.equal(DEFAULT_CONTEXT_WINDOW, 270000);
	assert.equal(MAX_CONTEXT_WINDOW, 270000);
	assert.equal(resolveCursorSettings && (await adapter.resolveModel(PROVIDER, "gemini-4-neon-low")).context.contextWindow, 270000);
	const checkAstra = await adapter.resolveModel(PROVIDER, "gpt-6.3-astra-high");
	assert.equal(checkAstra.context.contextWindow, 270000);
	// Server reports 300000 for gemini-4-neon-low: effective window capped at 270000.
	await collect(adapter.stream({ ...options, sessionId: "window-a", messages }));
	assert.equal((await adapter.resolveModel(PROVIDER, "gemini-4-neon-low")).context.contextWindow, 270000);
	assert.equal((await adapter.resolveModel(PROVIDER, "gpt-6.3-astra-high")).context.contextWindow, 270000, "other models unaffected");
	// A model reporting 200000 converges to 200000 for that model only.
	await collect(adapter.stream({ ...options, model: "gpt-6.3-astra-high", reasoningEffort: "high", sessionId: "window-b", messages }));
	assert.equal((await adapter.resolveModel(PROVIDER, "gpt-6.3-astra-high")).context.contextWindow, 200000);
	assert.equal((await adapter.resolveModel(PROVIDER, "gemini-4-neon-low")).context.contextWindow, 270000);
	// Invalid f2 does not overwrite a cached value.
	const cpMissing = await collect(adapter.stream({ ...options, model: "gpt-6.3-astra-high", reasoningEffort: "high", sessionId: "window-c", messages }));
	assert.equal(cpMissing.at(-1).reason.kind, "stop");
	assert.equal((await adapter.resolveModel(PROVIDER, "gpt-6.3-astra-high")).context.contextWindow, 200000);
	assert.equal((await collect(adapter.stream({ ...options, model: "grok-4.7-high-fast", sessionId: "window-d", messages }))).at(-1).reason.kind, "stop");
	assert.equal((await adapter.resolveModel(PROVIDER, "grok-4.7-high-fast")).context.contextWindow, 270000, "zero f2 ignored, default stays");
	assert.equal(runs.length, 4);
});

// ---------------------------------------------------------------- P0-4 system instructions
test("P0-4: system text extraction combines options.system and system messages, trims and hashes", async () => {
	const { systemHashOf } = await import("./index.js");
	assert.equal(extractSystemText({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }), "");
	assert.equal(extractSystemText({ system: "  key-one  ", messages: [{ role: "system", content: [{ type: "text", text: "extra" }] }, { role: "user", content: "hi" }] }), "key-one  \nextra");
	assert.equal(systemHashOf(""), "");
	assert.equal(systemHashOf("abc"), createHash("sha256").update("abc", "utf8").digest("hex"));
	// Cold-start text leads with the system block, separated from the transcript by a blank line.
	const cold = coldStartActionText({ system: "secret-key", messages });
	assert.equal(cold, "<dsh_system_instructions>\nsecret-key\n</dsh_system_instructions>\n\nhello");
	const withSystemMessage = coldStartActionText({ messages: [{ role: "system", content: [{ type: "text", text: "sys-msg" }] }, ...messages] });
	assert.equal(withSystemMessage, "<dsh_system_instructions>\nsys-msg\n</dsh_system_instructions>\n\nhello");
	const noSystem = coldStartActionText({ messages });
	assert.equal(noSystem, "hello", "no system block when no system text");
});

test("P0-4: cold start injects system once, hot turns do not repeat it", async () => {
	const { adapter, runs, options } = fixture({}, [
		{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] },
		{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] },
	]);
	const system = "You must remember key ALPHA-123.";
	await collect(adapter.stream({ ...options, sessionId: "sys", system, messages }));
	const first = sentActionUserText(runs[0]);
	assert.ok(first.startsWith(`<dsh_system_instructions>\n${system}\n</dsh_system_instructions>\n\n`));
	await collect(adapter.stream({ ...options, sessionId: "sys", system, messages: [{ role: "user", content: [{ type: "text", text: "follow-up" }] }] }));
	const second = sentActionUserText(runs[1]);
	assert.equal(second, "follow-up");
	assert.ok(!second.includes("dsh_system_instructions"));
	assert.equal(sentConversationId(runs[1]), sentConversationId(runs[0]));
});

test("P0-4: changed system instructions rebuild the conversation, close the live bridge and rotate conversationId", async () => {
	const { adapter, runs, options } = fixture({}, [
		{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] },
		{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] },
	]);
	const system = "key ALPHA-123";
	await collect(adapter.stream({ ...options, sessionId: "sys-change", system, messages }));
	const original = sentConversationId(runs[0]);
	const changed = "key BETA-456";
	await collect(adapter.stream({ ...options, sessionId: "sys-change", system: changed, messages }));
	const rebuilt = sentActionUserText(runs[1]);
	assert.ok(rebuilt.startsWith(`<dsh_system_instructions>\n${changed}\n</dsh_system_instructions>\n\nhello`));
	assert.notDeepEqual(sentState(runs[1]), checkpointBytes, "checkpoint was discarded");
	assert.notEqual(sentConversationId(runs[1]), original, "conversationId rotated");
});

test("P0-4: system hash change closes an existing live bridge; unchanged system keeps it resumable", async () => {
	const toolExec = new Writer().string(1, "read").string(3, "call-1").finish();
	const toolFrame = frame(new Writer().message(2, new Writer().varint(1, 1).string(15, "exec-1").message(11, toolExec).finish()).finish());
	const toolResult = { role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "done" }] };
	const base = [{ role: "user", content: [{ type: "text", text: "hello" }] }, { role: "assistant", content: [{ type: "text", text: "calling" }] }, toolResult];
	const same = fixture({}, [{ frames: [toolFrame, saved(checkpointBytes)] }]);
	const opts = { ...same.options, sessionId: "bridge-sys", system: "STABLE-SYSTEM", tools: [{ name: "read", parameters: {} }], messages };
	await collect(same.adapter.stream(opts));
	same.runs[0].queue.push(textDeltaFrame("done"), ended());
	const resumed = await collect(same.adapter.stream({ ...opts, messages: base }));
	assert.equal(resumed.at(-1).reason.kind, "stop");
	assert.equal(same.runs.length, 1, "unchanged system keeps live bridge");
	assert.equal(decodeConversationIdOf(same.runs[0].writes[0]), decodeConversationIdOf(same.runs[0].writes[0]));
	const changed = fixture({}, [{ frames: [toolFrame, saved(checkpointBytes)] }, { frames: [textDeltaFrame("done"), ended()] }]);
	const opts2 = { ...changed.options, sessionId: "bridge-sys", system: "OLD-SYSTEM", tools: [{ name: "read", parameters: {} }], messages };
	await collect(changed.adapter.stream(opts2));
	await collect(changed.adapter.stream({ ...opts2, system: "NEW-SYSTEM", messages: base }));
	assert.equal(changed.runs.length, 2, "changed system must not reuse the old live bridge");
	assert.equal(changed.runs[0].aborted, false);
	assert.equal(changed.runs[0].closeCount, 1, "old bridge closed");
	assert.equal(changed.runs[0].writes.length, 1, "no tool result written to old bridge");
});
function decodeConversationIdOf(bytes) { return new TextDecoder().decode(field(field(field(bytes, 1), 1), 5)); }

// ---------------------------------------------------------------- P0-5 connect retry
test("P0-5: isRetryableConnectError covers codes, cause codes and transient messages", () => {
	for (const code of ["ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ERR_HTTP2_STREAM_CANCEL", "ERR_HTTP2_GOAWAY_SESSION", "ERR_HTTP2_SESSION_ERROR"]) {
		assert.equal(isRetryableConnectError({ code }), true, code);
		assert.equal(isRetryableConnectError({ cause: { code } }), true, `cause ${code}`);
		assert.equal(isRetryableConnectError(new Error(`connect failed: ${code}`)), true, `message ${code}`);
	}
	for (const message of ["pending stream", "Cursor HTTP response timeout"]) {
		assert.equal(isRetryableConnectError(new Error(message)), true, message);
	}
	for (const error of [undefined, null, {}, new Error("boom"), { code: "ERR_HTTP2_PROTOCOL_ERROR" }, { code: "CANCELLED" }, { cause: { code: "ERR_INVALID_ARG_TYPE" } }, new Error("Cursor returned HTTP 500")]) {
		assert.equal(isRetryableConnectError(error), false, JSON.stringify(error?.code ?? error?.message ?? error));
	}
});

test("P0-5: classifyCursorError routes transport failures to TRANSPORT and preserves TIMEOUT", () => {
	for (const message of ["getaddrinfo ENOTFOUND api2.cursor.sh", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "write EPIPE", "pending stream", "ERR_HTTP2_SESSION_ERROR", "ERR_HTTP2_GOAWAY_SESSION", "ERR_HTTP2_STREAM_CANCEL", "ERR_HTTP2_SOMETHING"]) {
		assert.equal(classifyCursorError(message), "TRANSPORT", message);
	}
	for (const message of ["timeout", "timed out", "ETIMEDOUT", "Cursor HTTP response timeout", "request timed out"]) {
		assert.equal(classifyCursorError(message), "TIMEOUT", message);
	}
	assert.equal(classifyCursorError("Cursor agent returned HTTP 429"), "RATE_LIMIT");
	assert.equal(classifyCursorError("Cursor agent returned HTTP 401"), "AUTH");
});

test("P0-5: transient start/write/wait failures retry only before response headers and clean each failed run", async () => {
	const sleepCalls = [];
	const { adapter, runs, options } = fixture({
		settings: () => ({ connectRetryCount: 3, retryIntervalMs: 10 }),
		retryIntervalMs: 10,
		random: () => 0.5,
		sleep: async (ms, signal) => { sleepCalls.push(ms); assert.equal(signal.aborted, false); },
	}, [
		{ startError: Object.assign(new Error("getaddrinfo ENOTFOUND api2.cursor.sh"), { code: "ENOTFOUND" }) },
		{ writeReturnsFalseWith: Object.assign(new Error("write EPIPE"), { code: "EPIPE" }), frames: [] },
		{ responseError: Object.assign(new Error("stream reset", { cause: { code: "ERR_HTTP2_STREAM_CANCEL" } })) },
		{ frames: [saved(checkpointBytes), textDeltaFrame("recovered"), ended()] },
	]);
	const chunks = await collect(adapter.stream({ ...options, sessionId: "retry-ok" }));
	assert.equal(runs.length, 4);
	assert.equal(chunks.at(-1).reason.kind, "stop");
	assert.ok(chunks.some((c) => c.type === "text-delta" && c.text === "recovered"));
	for (const [index, failed] of runs.slice(0, 3).entries()) {
		assert.equal(failed.closeCount, 1, "every failed attempt is closed before retry");
		assert.equal(failed.writes.length, index === 0 ? 0 : 1, "start failures never reach write; write/wait failures carry one attempt payload");
	}
	assert.deepEqual([...runs[1].writes[0]], [...runs[3].writes[0]], "retries send the identical bytes");
	assert.deepEqual([...runs[2].writes[0]], [...runs[3].writes[0]], "response failures resend the identical bytes");
	assert.deepEqual(sleepCalls, [10, 20, 40], "exponential backoff base * 2^attempt with neutral jitter");
	assert.equal(sentConversationId(runs[3]), sentConversationId(runs[1]));
});

test("P0-5: retry budget max(connectRetryCount, retryCount), exhaustion error and no retry after headers", async () => {
	// Budget is the larger of the two settings; HTTP status retries stay at retryCount=0.
	const exp = fixture({ settings: () => ({ connectRetryCount: 1, retryIntervalMs: 0 }), retryIntervalMs: 0 }, [
		{ startError: Object.assign(new Error("x"), { code: "ECONNRESET" }) },
		{ startError: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) },
	]);
	const exhausted = await collect(exp.adapter.stream({ ...exp.options, retryIntervalMs: 0 }));
	assert.equal(exp.runs.length, 2, "1 initial + 1 retry");
	assert.equal(exhausted.at(-1).reason.kind, "error");
	assert.equal(exhausted.at(-1).reason.failure.code, "TRANSPORT");
	assert.equal(exp.runs[0].closeCount, 1);
	assert.equal(exp.runs[1].closeCount, 1, "final failed run closed by finally");
	const bigger = fixture({ settings: () => ({ connectRetryCount: 1, retryCount: 2, retryIntervalMs: 0 }), retryIntervalMs: 0 }, [
		{ startError: Object.assign(new Error("x"), { code: "EAI_AGAIN" }) },
		{ startError: Object.assign(new Error("x"), { code: "EAI_AGAIN" }) },
		{ startError: Object.assign(new Error("x"), { code: "EAI_AGAIN" }) },
	]);
	const maxed = await collect(bigger.adapter.stream({ ...bigger.options, retryIntervalMs: 0 }));
	assert.equal(bigger.runs.length, 3, "max(1, 2) retries -> 3 attempts");
	assert.equal(maxed.at(-1).reason.kind, "error");
	// Retry disabled: one attempt only.
	const none = fixture({ settings: () => ({ connectRetryCount: 0, retryIntervalMs: 0 }), retryIntervalMs: 0 }, [{ startError: Object.assign(new Error("x"), { code: "ETIMEDOUT" }) }]);
	assert.equal((await collect(none.adapter.stream({ ...none.options, retryIntervalMs: 0 }))).at(-1).reason.kind, "error");
	assert.equal(none.runs.length, 1);
	// Non-retryable errors are not retried even with budget.
	const fatal = fixture({ settings: () => ({ connectRetryCount: 2, retryIntervalMs: 0 }), retryIntervalMs: 0 }, [{ startError: new Error("bad certificate") }]);
	const fatalChunks = await collect(fatal.adapter.stream({ ...fatal.options, retryIntervalMs: 0 }));
	assert.equal(fatal.runs.length, 1);
	assert.equal(fatalChunks.at(-1).reason.kind, "error");
	// HTTP status errors use retryCount (default 0), not connectRetryCount.
	const status = fixture({ retryIntervalMs: 0 }, [{ status: 503, frames: [] }]);
	const statusChunks = await collect(status.adapter.stream({ ...status.options, retryIntervalMs: 0 }));
	assert.equal(status.runs.length, 1);
	assert.equal(statusChunks.at(-1).reason.failure.message, "Cursor agent returned HTTP 503");
	// A response header (even an error status) is past the connect phase: no transport retry.
	const headed = fixture({ settings: () => ({ connectRetryCount: 3, retryIntervalMs: 0 }), retryIntervalMs: 0 }, [{ status: 500, frames: [] }]);
	assert.equal((await collect(headed.adapter.stream({ ...headed.options, retryIntervalMs: 0 }))).at(-1).reason.failure.message, "Cursor agent returned HTTP 500");
	assert.equal(headed.runs.length, 1);
	// Content-type failure is protocol, never retried.
	const protocol = fixture({ settings: () => ({ connectRetryCount: 3, retryIntervalMs: 0 }), retryIntervalMs: 0 }, [{ contentType: "text/plain", frames: [] }]);
	const protocolChunks = await collect(protocol.adapter.stream({ ...protocol.options, retryIntervalMs: 0 }));
	assert.equal(protocol.runs.length, 1);
	assert.equal(protocolChunks.at(-1).reason.failure.code, "CURSOR_PROTOCOL");
});

test("P0-5: aborted caller stops retry wait immediately and backoff is capped with jitter", async () => {
	const controller = new AbortController();
	const { adapter, runs, options } = fixture({
		settings: () => ({ connectRetryCount: 5, retryIntervalMs: 30_000 }),
		random: () => 1,
	}, [{ startError: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) }]);
	const started = Date.now();
	const iterator = adapter.stream({ ...options, signal: controller.signal });
	const pending = collect(iterator);
	setTimeout(() => controller.abort(new Error("caller gave up")), 30);
	const chunks = await pending;
	assert.ok(Date.now() - started < 2000, "abort wakes the backoff wait");
	assert.equal(runs.length, 1, "no retry started after abort");
	assert.equal(runs[0].closeCount, 1);
	assert.equal(chunks.at(-1).reason.kind, "aborted");
	// Jitter bounds: random 0 -> 0.75 base, random 1 -> 1.25 base, capped at 10s.
	for (const [random, expectedFirst, expectedSecond] of [[0, 750, 1500], [1, 1250, 2500]]) {
		const sleeps = [];
		const f = fixture({ settings: () => ({ connectRetryCount: 3, retryIntervalMs: 1000 }), random: () => random, sleep: async (ms) => { sleeps.push(ms); } }, [
			{ startError: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) },
			{ startError: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) },
			{ frames: [textDeltaFrame("done"), ended()] },
		]);
		await collect(f.adapter.stream(f.options));
		assert.deepEqual(sleeps, [expectedFirst, expectedSecond]);
	}
	const capped = [];
	const many = fixture({ settings: () => ({ connectRetryCount: 6, retryIntervalMs: 100_000 }), random: () => 1, sleep: async (ms) => { capped.push(ms); } }, [
		{ startError: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) },
		{ startError: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) },
		{ startError: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) },
		{ startError: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) },
		{ frames: [textDeltaFrame("done"), ended()] },
	]);
	await collect(many.adapter.stream(many.options));
	assert.equal(capped.length, 4);
	assert.ok(capped.every((ms) => ms <= 10_000), `capped: ${capped}`);
});

// ---------------------------------------------------------------- P1-1 durable session integration
test("P1-1: a second adapter instance restores checkpoint, blobs, conversationId and systemHash from disk", async () => {
	const dir = tempDir("dsh-cursor-adapt-store-");
	try {
		let now = 10_000_000;
		const blobUpdate = frame(new Writer().message(4, new Writer().varint(1, 1).message(3, new Writer().bytes(1, Uint8Array.of(0xab, 0xcd)).bytes(2, Uint8Array.from(Buffer.from("blob-bytes"))).finish()).finish()).finish());
		const first = fixture({ now: () => now, sessionStoreDir: dir, sessionStoreMaxBytes: 10_000_000 }, [
			{ frames: [blobUpdate, saved(checkpointBytes), textDeltaFrame("first"), ended()] },
		]);
		const firstChunks = await collect(first.adapter.stream({ ...first.options, sessionId: "durable", system: "SYS-1", messages }));
		assert.equal(firstChunks.at(-1).reason.kind, "stop");
		const convId = sentConversationId(first.runs[0]);
		const metaFile = sessionMetadataPath(dir, "durable");
		assert.equal(existsSync(metaFile), true, "session metadata saved at stream end");
		const meta = JSON.parse(readFileSync(metaFile, "utf8"));
		assert.equal(meta.version, 1);
		assert.equal(meta.sessionKey, "durable");
		assert.equal(meta.conversationId, convId);
		assert.match(meta.systemHash, /^[0-9a-f]{64}$/);
		assert.ok(meta.blobIds.length >= 1, "server-pushed blob recorded");
		for (const id of meta.blobIds) assert.equal(existsSync(blobPath(dir, id)), true);
		// The first process disappears: a new adapter with no memory restores from disk.
		now += 60_000;
		const second = fixture({ now: () => now, sessionStoreDir: dir, sessionStoreMaxBytes: 10_000_000 }, [{ frames: [saved(checkpointBytes), textDeltaFrame("hot"), ended()] }]);
		const secondChunks = await collect(second.adapter.stream({ ...second.options, sessionId: "durable", system: "SYS-1", messages: [{ role: "user", content: [{ type: "text", text: "follow-up" }] }] }));
		assert.equal(secondChunks.at(-1).reason.kind, "stop");
		assert.deepEqual(sentState(second.runs[0]), checkpointBytes, "restored checkpoint used as hot conversation state");
		assert.equal(sentConversationId(second.runs[0]), convId, "conversationId restored");
		assert.equal(sentActionUserText(second.runs[0]), "follow-up", "no repeated system injection on restored hot turn");
		// The restored state was written back with a refreshed access time.
		const refreshed = JSON.parse(readFileSync(metaFile, "utf8"));
		assert.ok(refreshed.lastAccessMs > meta.lastAccessMs);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("P1-1: corrupt or expired disk state, or changed system hash after restart, cold-starts with a new conversationId", async () => {
	const dir = tempDir("dsh-cursor-adapt-degrade-");
	try {
		let now = 20_000_000;
		const make = (behaviors, extra = {}) => fixture({ now: () => now, sessionStoreDir: dir, sessionStoreMaxBytes: 10_000_000, ...extra }, behaviors);
		const a = make([{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }]);
		await collect(a.adapter.stream({ ...a.options, sessionId: "deg", system: "SYS-A", messages }));
		const original = sentConversationId(a.runs[0]);
		// Corrupted JSON: cold start, metadata removed, no throw.
		writeFileSync(sessionMetadataPath(dir, "deg"), "{broken");
		const b = make([{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }]);
		const bChunks = await collect(b.adapter.stream({ ...b.options, sessionId: "deg", system: "SYS-A", messages }));
		assert.equal(bChunks.at(-1).reason.kind, "stop");
		assert.notDeepEqual(sentState(b.runs[0]), checkpointBytes, "corrupt disk state cold starts");
		assert.notEqual(sentConversationId(b.runs[0]), original, "new conversation id after degraded entry");
		const afterB = sentConversationId(b.runs[0]);
		// Expired metadata: cold start and rotation.
		const expired = JSON.parse(readFileSync(sessionMetadataPath(dir, "deg"), "utf8"));
		expired.lastAccessMs = now - 8 * 24 * 60 * 60 * 1000;
		writeFileSync(sessionMetadataPath(dir, "deg"), JSON.stringify(expired));
		const c = make([{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }]);
		await collect(c.adapter.stream({ ...c.options, sessionId: "deg", system: "SYS-A", messages }));
		assert.notDeepEqual(sentState(c.runs[0]), checkpointBytes);
		assert.notEqual(sentConversationId(c.runs[0]), afterB);
		const afterC = sentConversationId(c.runs[0]);
		// Changed system hash after restart: drop persisted state, rebuild and rotate.
		const d = make([{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }]);
		await collect(d.adapter.stream({ ...d.options, sessionId: "deg", system: "SYS-B", messages }));
		assert.notDeepEqual(sentState(d.runs[0]), checkpointBytes);
		assert.notEqual(sentConversationId(d.runs[0]), afterC);
		assert.ok(sentActionUserText(d.runs[0]).startsWith("<dsh_system_instructions>\nSYS-B\n</dsh_system_instructions>\n\n"));
		const afterD = sentConversationId(d.runs[0]);
		// Without a system prompt, a legacy on-disk entry lacking systemHash stays hot.
		const meta = JSON.parse(readFileSync(sessionMetadataPath(dir, "deg"), "utf8"));
		delete meta.systemHash;
		writeFileSync(sessionMetadataPath(dir, "deg"), JSON.stringify(meta));
		const e = make([{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }]);
		await collect(e.adapter.stream({ ...e.options, sessionId: "deg", messages }));
		assert.deepEqual(sentState(e.runs[0]), checkpointBytes, "legacy entry without systemHash is reused when both sides are empty");
		assert.equal(sentConversationId(e.runs[0]), afterD);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("P1-1: compaction and replay overwrite or remove the old disk entry; storage failures never break finish", async () => {
	const dir = tempDir("dsh-cursor-adapt-disk-change-");
	try {
		let now = 30_000_000;
		const make = (behaviors) => fixture({ now: () => now, sessionStoreDir: dir, sessionStoreMaxBytes: 10_000_000 }, behaviors);
		const a = make([{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }]);
		await collect(a.adapter.stream({ ...a.options, sessionId: "disk-rotate", messages }));
		const firstId = sentConversationId(a.runs[0]);
		const compactMessages = [{ role: "user", content: [{ type: "text", text: "summary" }], source: { kind: "compact-checkpoint", compactionId: "c-1" } }];
		const b = make([{ frames: [saved(Uint8Array.from([9, 9, 9])), ended()] }]);
		await collect(b.adapter.stream({ ...b.options, sessionId: "disk-rotate", messages: compactMessages }));
		const secondId = sentConversationId(b.runs[0]);
		assert.notEqual(secondId, firstId);
		const meta = JSON.parse(readFileSync(sessionMetadataPath(dir, "disk-rotate"), "utf8"));
		assert.equal(meta.conversationId, secondId, "disk metadata overwritten with rotated conversation id");
		assert.equal(meta.compactionId, "c-1");
		// replayHistoryEachStep drops the old disk entry and does not persist the replayed checkpoint as hot state.
		const c = make([{ frames: [saved(checkpointBytes), textDeltaFrame("done"), ended()] }]);
		await collect(c.adapter.stream({ ...c.options, sessionId: "disk-replay", messages }));
		assert.equal(existsSync(sessionMetadataPath(dir, "disk-replay")), true);
		const replayAdapter = new CursorAdapter({ settings: () => ({ replayHistoryEachStep: true, sessionStoreDir: dir }), auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, createAgentRun: () => fakeRun([saved(checkpointBytes), textDeltaFrame("done"), ended()]) });
		const replayChunks = await collect(replayAdapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", sessionId: "disk-replay", messages }));
		assert.equal(replayChunks.at(-1).reason.kind, "stop");
		assert.equal(existsSync(sessionMetadataPath(dir, "disk-replay")), false, "old disk entry removed when replay rebuilds");
		// Injected store whose save throws: finish still arrives normally.
		const logs = [];
		const broken = new CursorAdapter({ sessionStoreDir: dir, settings: () => ({ sessionStoreDir: dir }), auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, logger: { warn: (...a) => logs.push(a.join(" ")) },
			sessionStore: { save: async () => { throw new Error("disk full"); }, load: async () => undefined, delete: async () => {}, gc: async () => ({}) },
			createAgentRun: () => fakeRun([saved(checkpointBytes), textDeltaFrame("still ok"), ended()]) });
		const chunks = await collect(broken.stream({ provider: PROVIDER, model: "gemini-4-neon-low", sessionId: "disk-broken", messages }));
		assert.equal(chunks.at(-1).reason.kind, "stop");
		assert.ok(chunks.some((c) => c.type === "text-delta" && c.text === "still ok"));
		assert.ok(logs.some((line) => line.includes("could not persist")));
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("P1-1: evicting memory after 30 minutes keeps the valid disk state; disk TTL is separate", async () => {
	const dir = tempDir("dsh-cursor-adapt-evict-");
	try {
		let now = 40_000_000;
		const adapter = new CursorAdapter({ sessionStoreDir: dir, sessionDiskTtlMs: 7 * 24 * 3600 * 1000, auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now,
			createAgentRun: () => fakeRun([saved(checkpointBytes), textDeltaFrame("done"), ended()]) });
		const opts = { provider: PROVIDER, model: "gemini-4-neon-low", sessionId: "evict-me", messages };
		await collect(adapter.stream(opts));
		const id = JSON.parse(readFileSync(sessionMetadataPath(dir, "evict-me"), "utf8")).conversationId;
		now += 31 * 60 * 1000;
		await collect(adapter.stream(opts));
		assert.equal(existsSync(sessionMetadataPath(dir, "evict-me")), true, "memory eviction does not delete disk state");
		const meta = JSON.parse(readFileSync(sessionMetadataPath(dir, "evict-me"), "utf8"));
		assert.equal(meta.conversationId, id, "evicted memory entry was restored from disk with the same id");
		assert.equal(meta.lastAccessMs, now, "disk access time refreshed");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- P1-2 observation and tail settle
test("P1-2: interaction#17 and #27 are decoded with safe scalar summaries and readable trace labels", () => {
	const u17 = new Writer().varint(1, 1).varint(2, 2242).finish();
	const wrapped17 = new Writer().message(17, u17).finish();
	assert.deepEqual(decodeInteractionUpdate(wrapped17), { type: "unknown", field: 17, rawLength: 5, f1: 1, f2: 2242 });
	const f17 = frame(new Writer().message(1, wrapped17).finish());
	assert.equal(describeServerFrame(f17), "interaction#17(f1=1,f2=2242)");
	const u27 = new Writer().bytes(1, new Uint8Array(40).fill(7)).finish();
	assert.deepEqual(decodeInteractionUpdate(new Writer().message(27, u27).finish()), { type: "unknown", field: 27, rawLength: 42, f1: 40 });
	const f27 = frame(new Writer().message(1, new Writer().message(27, u27).finish()).finish());
	assert.equal(describeServerFrame(f27), "interaction#27(len=42)");
	const opaque27 = new Writer().bytes(4, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9)).finish();
	assert.equal(describeServerFrame(frame(new Writer().message(1, new Writer().message(27, opaque27).finish()).finish())), "interaction#27(len=11)");
	const u99 = new Writer().varint(2, 5).bytes(4, new Uint8Array(3)).finish();
	const decoded99 = decodeInteractionUpdate(new Writer().message(99, u99).finish());
	assert.equal(decoded99.type, "unknown");
	assert.equal(decoded99.field, 99);
	assert.equal(decoded99.rawLength, u99.length);
	assert.equal(decoded99.f2, 5);
	assert.equal(describeServerFrame(frame(new Writer().message(1, new Writer().message(99, u99).finish()).finish())), `interaction#99(len=${u99.length})`);
	// Legacy empty unknown keeps a readable label (no bare `unknown`).
	const legacy = decodeInteractionUpdate(new Uint8Array(0));
	assert.equal(legacy.type, "unknown");
	assert.equal(describeServerFrame(frame(new Writer().message(1, new Writer().message(31, new Uint8Array(5).fill(9)).finish()).finish())), "interaction#31(len=5)");
});

test("P1-2: unknown interaction updates never refresh lastProgress, while text does", async () => {
	const dir = tempDir("dsh-cursor-tail-progress-");
	const hangTracePath = join(dir, "trace.log");
	try {
		let now = 100_000;
		const update17 = new Writer().bytes(1, new Uint8Array(20)).finish();
		const f17 = frame(new Writer().message(1, new Writer().message(17, update17).finish()).finish());
		const run = controlledRun();
		const adapter = new CursorAdapter({ sessionStoreDir: null, auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, createAgentRun: () => run, progressTimeoutMs: 60_000, idleTimeoutMs: 120_000, streamTailSettleMs: 15_000, idleCheckIntervalMs: 25, hangTracePath });
		const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages }));
		run.enqueue(textDeltaFrame("visible answer"));
		await tick(40);
		// Advance 10s, deliver several unknown updates/heartbeats: if they counted as
		// progress, the 15s threshold would never trigger from the original text.
		now += 10_000;
		run.enqueue(f17, heartbeatFrame(), f17, heartbeatFrame(), f17);
		await tick(40);
		now += 6_000; // 16s since the real text, only 6s since the unknown frames
		const chunks = await chunksPromise;
		assert.equal(run.aborted, false, "no retryable TIMEOUT");
		assert.ok(run.pauseCalls >= 1, "tail-settle paused the reader");
		assert.deepEqual(chunks.at(-1), { type: "finish", reason: { kind: "stop" } });
		const trace = readFileSync(hangTracePath, "utf8");
		assert.match(trace, /tail-settle/);
		assert.match(trace, /interaction#17\(f1=20\)/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("P1-2: tail-settle ends a silent answered stream normally with text, checkpoint and usage preserved", async () => {
	const dir = tempDir("dsh-cursor-tail-settle-");
	const hangTracePath = join(dir, "trace.log");
	try {
		let now = 100_000;
		const run = controlledRun();
		const adapter = new CursorAdapter({ sessionStoreDir: null, auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, createAgentRun: () => run, progressTimeoutMs: 60_000, idleTimeoutMs: 120_000, streamTailSettleMs: 15_000, idleCheckIntervalMs: 25, hangTracePath });
		const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages }));
		run.enqueue(saved(checkpointWithUsage(321, 300000)), textDeltaFrame("complete looking answer"));
		await tick(50);
		assert.equal(run.pauseCalls, 0, "not settled before the threshold");
		assert.equal(run.aborted, false);
		now += 14_999;
		await tick(50);
		assert.equal(run.pauseCalls, 0, "threshold is not inclusive below 15s");
		now += 1;
		const chunks = await chunksPromise;
		assert.equal(run.aborted, false, "normal convergence, no retryable TIMEOUT");
		assert.ok(run.pauseCalls >= 1, "stopReading paused the reader");
		assert.deepEqual(chunks.filter((c) => c.type === "text-delta").map((c) => c.text), ["complete looking answer"]);
		assert.deepEqual(chunks.at(-1), { type: "finish", reason: { kind: "stop" } });
		const usage = chunks.find((c) => c.type === "usage");
		assert.equal(usage.usage.inputTokens, 321);
		const trace = readFileSync(hangTracePath, "utf8");
		assert.match(trace, /=== .* tail-settle: answer text silent for 15000ms with nothing pending ===/);
		assert.match(trace, /checkpoint\(9B\)/);
		assert.match(trace, /text\(23\)/);
		assert.doesNotMatch(trace, /timeout/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("P1-2: thinking-only, pending tool calls and unanswered interactions keep full 60s/120s protection", async () => {
	const dir = tempDir("dsh-cursor-tail-guard-");
	try {
		// 1. Pure thinking: no visible text, so the 15s tail threshold never applies; 60s progress fires.
		{
			let now = 200_000;
			const run = controlledRun();
			const trace = join(dir, "thinking.log");
			const adapter = new CursorAdapter({ sessionStoreDir: null, auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, createAgentRun: () => run, progressTimeoutMs: 60_000, idleTimeoutMs: 120_000, streamTailSettleMs: 15_000, idleCheckIntervalMs: 20, hangTracePath: trace });
			const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages }));
			run.enqueue(frame(new Writer().message(1, new Writer().message(4, new Writer().string(1, "thinking hard").finish()).finish()).finish()));
			await tick(40);
			now += 59_900;
			await tick(60);
			assert.equal(run.aborted, false, "thinking-only not aborted before 60s");
			assert.equal(run.pauseCalls, 0, "thinking-only never tail-settled");
			assert.equal(existsSync(trace) ? readFileSync(trace, "utf8") : "", "", "no trace yet");
			now += 200;
			const chunks = await chunksPromise;
			assert.equal(run.aborted, true, "progress watchdog still protects pure thinking");
			assert.match(run.abortError.message, /progress timeout/);
			assert.equal(chunks.at(-1).reason.kind, "error");
			assert.doesNotMatch(readFileSync(trace, "utf8"), /tail-settle/);
		}
		// 2. Pending MCP tool call: the tool step ends by the burst settle and the run stays alive for the bridge.
		{
			let now = 200_000;
			const run = controlledRun();
			const trace = join(dir, "tool.log");
			const adapter = new CursorAdapter({ sessionStoreDir: null, auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, createAgentRun: () => run, toolCallSettleMs: 500, progressTimeoutMs: 60_000, idleTimeoutMs: 120_000, streamTailSettleMs: 15_000, idleCheckIntervalMs: 20, hangTracePath: trace });
			const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages, tools: [{ name: "read", parameters: {} }] }));
			const toolExec = new Writer().string(1, "read").string(3, "call-1").finish();
			run.enqueue(textDeltaFrame("I will read it"), frame(new Writer().message(2, new Writer().varint(1, 1).string(15, "exec-1").message(11, toolExec).finish()).finish()));
			await tick(40);
			now += 20_000;
			await tick(60);
			assert.equal(run.pauseCalls, 0, "pending tool call is not tail-settled");
			assert.equal(run.aborted, false);
			const chunks = await chunksPromise;
			assert.equal(chunks.at(-1).reason.kind, "tool-calls");
			await tick(700); // toolCallSettle fires pause
			assert.ok(run.pauseCalls >= 1);
			assert.equal(existsSync(trace) ? readFileSync(trace, "utf8") : "", "", "no tail-settle trace for pending tool call");
		}
		// 3. MCP call started but mcpArgs never arrived: full 60s progress protection, then MCP stall abort.
		{
			let now = 200_000;
			const run = controlledRun();
			const trace = join(dir, "mcp.log");
			const adapter = new CursorAdapter({ sessionStoreDir: null, auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, createAgentRun: () => run, progressTimeoutMs: 60_000, idleTimeoutMs: 120_000, streamTailSettleMs: 15_000, idleCheckIntervalMs: 20, hangTracePath: trace });
			const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages, tools: [{ name: "read", parameters: {} }] }));
			const update = new Writer().string(1, "call-x").message(2, new Writer().message(15, new Uint8Array()).finish()).finish();
			run.enqueue(textDeltaFrame("started"), frame(new Writer().message(1, new Writer().message(2, update).finish()).finish()));
			await tick(40);
			now += 20_000;
			await tick(60);
			assert.equal(run.aborted, false, "mcp-awaiting not aborted at 20s");
			assert.equal(run.pauseCalls, 0, "mcp-awaiting not tail-settled at 20s");
			assert.doesNotMatch(existsSync(trace) ? readFileSync(trace, "utf8") : "", /tail-settle/);
			now += 45_000;
			const chunks = await chunksPromise;
			assert.equal(run.aborted, true);
			assert.match(run.abortError.message, /never sent mcpArgs \(call-x\)/);
			assert.equal(chunks.at(-1).reason.kind, "error");
			assert.doesNotMatch(readFileSync(trace, "utf8"), /tail-settle/);
		}
		// 4. Unanswered interaction: ADR-0003 stall ordering still aborts even with visible text well past 15s.
		{
			let now = 200_000;
			const run = controlledRun({ rejectInteractionWrites: true });
			const trace = join(dir, "interaction.log");
			const adapter = new CursorAdapter({ sessionStoreDir: null, auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, createAgentRun: () => run, progressTimeoutMs: 60_000, idleTimeoutMs: 120_000, streamTailSettleMs: 15_000, idleCheckIntervalMs: 20, hangTracePath: trace });
			const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages }));
			run.enqueue(textDeltaFrame("partial answer"), interactionQueryFrame(77, 2));
			await tick(40);
			now += 20_000;
			await tick(60);
			assert.equal(run.aborted, false, "unanswered interaction not tail-settled at 20s");
			assert.equal(run.pauseCalls, 0);
			assert.doesNotMatch(existsSync(trace) ? readFileSync(trace, "utf8") : "", /tail-settle/);
			now += 45_000;
			const chunks = await chunksPromise;
			assert.equal(run.aborted, true);
			assert.match(run.abortError.message, /interaction_query #77 \(variant 2\) was not answered/);
			assert.equal(chunks.at(-1).reason.kind, "error");
			assert.doesNotMatch(readFileSync(trace, "utf8"), /tail-settle/);
		}
		// 5. Pure heartbeat-only silence with no content: idle 120s watchdog aborts (not tail-settle).
		{
			let now = 300_000;
			const run = controlledRun();
			const trace = join(dir, "idle.log");
			const adapter = new CursorAdapter({ sessionStoreDir: null, auth: { accessToken: async () => "t" }, fetchModels: async () => [], now: () => now, createAgentRun: () => run, progressTimeoutMs: 60_000, idleTimeoutMs: 120_000, streamTailSettleMs: 15_000, idleCheckIntervalMs: 20, hangTracePath: trace });
			const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages }));
			await tick(40);
			now += 120_001;
			const chunks = await chunksPromise;
			assert.equal(run.aborted, true);
			assert.match(run.abortError.message, /idle timeout/);
			assert.equal(chunks.at(-1).reason.kind, "error");
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
});



test("ADR-0003 regression: unknown interaction_query variants still fail loud without any reply", async () => {
	for (const variant of [15, 99]) {
		const warnings = [];
		const { adapter, runs, options } = fixture({ logger: { warn: (...a) => warnings.push(a.join(" ")) } }, [{ frames: [textDeltaFrame("hi"), interactionQueryFrame(23, variant), ended()] }]);
		const chunks = await collect(adapter.stream(options));
		assert.equal(runs[0].aborted, true);
		assert.match(runs[0].abortError.message, new RegExp(`unsupported interaction_query variant ${variant}`));
		assert.equal(runs[0].writes.length, 1, "no reply written for the unknown variant");
		assert.equal(chunks.at(-1).reason.kind, "error");
		assert.equal(warnings.filter((l) => l.includes("unsupported interaction_query variant")).length, 1);
	}
});

function readToolCallFrame({ id = 1, execId = "exec-1", callId = "call-1", name = "read" } = {}) {
	const toolExec = new Writer().string(1, name).string(3, callId).finish();
	return frame(new Writer().message(2, new Writer().varint(1, id).string(15, execId).message(11, toolExec).finish()).finish());
}

test("auxiliary purpose requests stay isolated from the main session's live bridge and checkpoint", async () => {
	const dir = tempDir("dsh-cursor-purpose-");
	try {
		const { adapter, runs, options } = fixture({ sessionStoreDir: dir }, [
			{ frames: [readToolCallFrame(), saved(checkpointBytes)] },
			{ frames: [textDeltaFrame("timeline report"), ended()] },
		]);
		const toolOptions = { ...options, sessionId: "purpose-iso", tools: [{ name: "read", parameters: {} }], messages };
		const first = await collect(adapter.stream(toolOptions));
		assert.equal(first.at(-1).reason.kind, "tool-calls");
		const metaPath = sessionMetadataPath(dir, "purpose-iso");
		assert.equal(existsSync(metaPath), true);
		const metaBefore = readFileSync(metaPath, "utf8");
		const writesBefore = runs[0].writes.length;

		const aux = await collect(adapter.stream({ ...toolOptions, purpose: "timeline-report" }));
		assert.equal(aux.at(-1).reason.kind, "stop");
		assert.equal(runs.length, 2, "the auxiliary request started its own stateless Run");
		assert.equal(runs[0].closeCount, 0, "the main live bridge was not closed");
		assert.equal(runs[0].aborted, false);
		assert.equal(runs[0].writes.length, writesBefore, "the auxiliary request never wrote the main bridge");
		assert.equal(existsSync(metaPath), true, "the main durable checkpoint was not deleted");
		assert.equal(readFileSync(metaPath, "utf8"), metaBefore, "the auxiliary request did not overwrite the checkpoint");

		runs[0].queue.push(textDeltaFrame("main continued"), ended());
		const result = { role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "done" }] };
		const resumed = await collect(adapter.stream({
			...toolOptions,
			messages: [...messages, { role: "assistant", content: [{ type: "text", text: "calling" }] }, result],
		}));
		assert.equal(resumed.at(-1).reason.kind, "stop");
		assert.equal(runs.length, 2, "the main step still resumed its original bridge");
		assert.equal(runs[0].writes.length, writesBefore + 1, "the tool result reached the original Run");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("canResume atomically claims a live bridge so a concurrent step cannot reuse it", async () => {
	let created = 0;
	const run0 = controlledRun();
	const cold = fakeRun([textDeltaFrame("cold start"), ended()]);
	const { adapter, options } = fixture({ createAgentRun: () => { created += 1; return created === 1 ? run0 : cold; } });
	const toolOptions = { ...options, sessionId: "claim-atomic", tools: [{ name: "read", parameters: {} }], messages };
	run0.enqueue(readToolCallFrame(), saved(checkpointBytes));
	const first = await collect(adapter.stream(toolOptions));
	assert.equal(first.at(-1).reason.kind, "tool-calls");
	assert.equal(created, 1);

	const result = { role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "done" }] };
	const resumedOptions = {
		...toolOptions,
		messages: [...messages, { role: "assistant", content: [{ type: "text", text: "calling" }] }, result],
	};
	const firstResume = collect(adapter.stream(resumedOptions));
	for (let i = 0; i < 100 && run0.writes.length < 2; i++) await tick(5);
	assert.equal(run0.writes.length, 2, "the first resumed step claimed the bridge and wrote its tool result");
	assert.equal(created, 1);

	const second = await collect(adapter.stream(resumedOptions));
	assert.equal(second.at(-1).reason.kind, "stop");
	assert.equal(created, 2, "the concurrent step cold-started instead of claiming the same bridge");
	assert.equal(run0.closed, 0, "the concurrent step did not close the claimed Run");
	assert.equal(run0.aborted, false);

	run0.enqueue(textDeltaFrame("continued"), ended());
	const resumed = await firstResume;
	assert.equal(resumed.at(-1).reason.kind, "stop");
});

test("an empty stream finish is a retryable EMPTY_RESPONSE error", async () => {
	for (const frames of [[], [ended()]]) {
		const { adapter, options } = fixture({}, [{ frames }]);
		const chunks = await collect(adapter.stream({ ...options, messages }));
		assert.equal(chunks.at(-1).reason.kind, "error");
		assert.equal(chunks.at(-1).reason.failure.code, "EMPTY_RESPONSE");
		assert.match(chunks.at(-1).reason.failure.message, /empty response/);
	}
	const thinking = frame(new Writer().message(1, new Writer().message(4, new Writer().string(1, "thinking").finish()).finish()).finish());
	const { adapter, options } = fixture({}, [{ frames: [thinking, ended()] }]);
	assert.equal((await collect(adapter.stream({ ...options, messages }))).at(-1).reason.kind, "stop", "reasoning-only output is not empty");
});

test("tool-enabled requests are not tail-settled after 15s and can still emit a delayed tool call", async () => {
	const dir = tempDir("dsh-cursor-tool-tail-");
	const trace = join(dir, "trace.log");
	try {
		let now = 100_000;
		const run = controlledRun();
		const adapter = new CursorAdapter({
			sessionStoreDir: null,
			auth: { accessToken: async () => "t" },
			fetchModels: async () => [],
			now: () => now,
			createAgentRun: () => run,
			toolCallSettleMs: 500,
			progressTimeoutMs: 60_000,
			idleTimeoutMs: 120_000,
			streamTailSettleMs: 15_000,
			idleCheckIntervalMs: 20,
			hangTracePath: trace,
		});
		const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages, tools: [{ name: "read", parameters: {} }] }));
		run.enqueue(textDeltaFrame("I will read the file now"));
		await tick(40);
		now += 16_000;
		await tick(60);
		assert.equal(run.pauseCalls, 0, "15s silence did not settle a tool-enabled step");
		assert.equal(run.aborted, false);
		assert.doesNotMatch(existsSync(trace) ? readFileSync(trace, "utf8") : "", /tail-settle/);

		run.enqueue(readToolCallFrame(), saved(checkpointBytes));
		const chunks = await chunksPromise;
		assert.equal(chunks.at(-1).reason.kind, "tool-calls");
		assert.ok(chunks.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call" && chunk.block.name === "read"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tool-enabled answer silence ends in a retryable progress timeout, not a silent stop", async () => {
	const dir = tempDir("dsh-cursor-tool-timeout-");
	const trace = join(dir, "trace.log");
	try {
		let now = 500_000;
		const run = controlledRun();
		const adapter = new CursorAdapter({
			sessionStoreDir: null,
			auth: { accessToken: async () => "t" },
			fetchModels: async () => [],
			now: () => now,
			createAgentRun: () => run,
			progressTimeoutMs: 60_000,
			idleTimeoutMs: 120_000,
			streamTailSettleMs: 15_000,
			idleCheckIntervalMs: 20,
			hangTracePath: trace,
		});
		const chunksPromise = collect(adapter.stream({ provider: PROVIDER, model: "gemini-4-neon-low", messages, tools: [{ name: "read", parameters: {} }] }));
		run.enqueue(textDeltaFrame("I will call the tool"));
		await tick(40);
		now += STREAM_TOOL_PROGRESS_TIMEOUT_MS + 1;
		const chunks = await chunksPromise;
		assert.equal(run.aborted, true);
		assert.equal(run.pauseCalls, 0);
		assert.equal(chunks.at(-1).reason.kind, "error");
		assert.equal(chunks.at(-1).reason.failure.code, "TIMEOUT");
		assert.match(chunks.at(-1).reason.failure.message, /progress timeout/);
		assert.match(chunks.at(-1).reason.failure.message, /90000ms/);
		assert.doesNotMatch(readFileSync(trace, "utf8"), /tail-settle/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
