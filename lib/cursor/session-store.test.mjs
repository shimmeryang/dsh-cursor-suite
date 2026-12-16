/**
 * Unit tests for lib/cursor/session-store.js: round-trip, cross-instance
 * recovery, blob deduplication, atomic writes, corrupt/missing-blob degradation,
 * TTL expiry, LRU budget eviction and orphan blob GC.
 * Run: node --test lib/cursor/session-store.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, SESSION_STORE_VERSION, sessionMetadataPath, blobPath } from "./session-store.js";

const checkpoint = Uint8Array.from(Buffer.from("checkpoint-payload-v1"));
const blobA = Uint8Array.from(Buffer.from("blob-a-content"));
const blobB = Uint8Array.from(Buffer.from("blob-b-content-longer"));
const dirOf = (prefix) => mkdtempSync(join(tmpdir(), prefix));
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true });
const listDir = (dir) => { try { return readdirSync(dir); } catch { return []; } };

test("save and load round-trip checkpoint, blobs, conversation identity, hash and compaction id", async () => {
	const dir = dirOf("dsh-cursor-store-rt-");
	try {
		let now = 1_700_000_000_000;
		const store = new SessionStore({ now: () => now });
		const state = { checkpoint, blobs: new Map([["0102", blobA], ["a0b1", blobB]]), conversationId: "conv-1", systemHash: "hash-1", compactionId: "compact-1" };
		await store.save({ dir, sessionKey: "session-1", state });
		const restored = await store.load({ dir, sessionKey: "session-1", ttlMs: 1000 });
		assert.ok(restored);
		assert.deepEqual(Array.from(restored.checkpoint), Array.from(checkpoint));
		assert.equal(restored.conversationId, "conv-1");
		assert.equal(restored.systemHash, "hash-1");
		assert.equal(restored.compactionId, "compact-1");
		assert.equal(restored.lastAccessMs, now);
		assert.deepEqual([...restored.blobs.keys()].sort(), ["0102", "a0b1"]);
		assert.deepEqual(Array.from(restored.blobs.get("0102")), Array.from(blobA));
		assert.deepEqual(Array.from(restored.blobs.get("a0b1")), Array.from(blobB));

		// Metadata layout: hashed session key file, JSON version 1, base64 checkpoint.
		const files = listDir(join(dir, "sessions"));
		assert.equal(files.length, 1);
		assert.match(files[0], /^[0-9a-f]{64}\.json$/);
		const metadata = JSON.parse(readFileSync(sessionMetadataPath(dir, "session-1"), "utf8"));
		assert.equal(metadata.version, 1);
		assert.equal(metadata.sessionKey, "session-1");
		assert.equal(metadata.checkpoint, Buffer.from(checkpoint).toString("base64"));
		assert.deepEqual(metadata.blobIds, ["0102", "a0b1"]);
		assert.notEqual(sessionMetadataPath(dir, "session-1"), sessionMetadataPath(dir, "session-2"));
		assert.deepEqual(listDir(join(dir, "blobs")).sort(), ["0102", "a0b1"]);
		assert.deepEqual(Array.from(readFileSync(blobPath(dir, "a0b1"))), Array.from(blobB));
	} finally { cleanup(dir); }
});

test("a second store instance recovers the persisted session and keeps the same conversationId", async () => {
	const dir = dirOf("dsh-cursor-store-restart-");
	try {
		const first = new SessionStore({ now: () => 5000 });
		await first.save({ dir, sessionKey: "restart-key", state: { checkpoint, blobs: new Map([["cc", blobA]]), conversationId: "conv-restart", systemHash: "", compactionId: undefined } });
		const second = new SessionStore({ now: () => 6000 });
		const restored = await second.load({ dir, sessionKey: "restart-key", ttlMs: 10_000 });
		assert.equal(restored?.conversationId, "conv-restart");
		assert.equal(restored?.systemHash, "");
		assert.equal(restored?.compactionId, undefined);
		assert.deepEqual(Array.from(restored.checkpoint), Array.from(checkpoint));
		assert.deepEqual(Array.from(restored.blobs.get("cc")), Array.from(blobA));
		assert.equal(await second.load({ dir, sessionKey: "other-key", ttlMs: 10_000 }), undefined);
	} finally { cleanup(dir); }
});

test("blobs are content-addressed and deduplicated within one save and across sessions", async () => {
	const dir = dirOf("dsh-cursor-store-dedupe-");
	try {
		const store = new SessionStore({ now: () => 7000 });
		await store.save({ dir, sessionKey: "s1", state: { checkpoint, blobs: new Map([["aa", blobA], ["bb", blobB]]), conversationId: "c1", systemHash: "" } });
		const before = readFileSync(blobPath(dir, "aa"));
		const mtimeBefore = statSync(blobPath(dir, "aa")).mtimeMs;
		// Same blob id and bytes under another session: existing file is skipped, not rewritten.
		await store.save({ dir, sessionKey: "s2", state: { checkpoint: Uint8Array.of(9, 8, 7), blobs: new Map([["aa", blobA], ["cc", blobA]]), conversationId: "c2", systemHash: "" } });
		assert.deepEqual(listDir(join(dir, "blobs")).sort(), ["aa", "bb", "cc"]);
		assert.equal(statSync(blobPath(dir, "aa")).mtimeMs, mtimeBefore, "existing blob file was not rewritten");
		assert.deepEqual([...readFileSync(blobPath(dir, "aa"))], [...before]);
		// cc has identical bytes to aa (content-addressed by the server's id: separate file only when ids differ).
		assert.deepEqual([...readFileSync(blobPath(dir, "cc"))], [...blobA]);
		const fresh = new SessionStore({ now: () => 7000 });
		assert.equal((await fresh.load({ dir, sessionKey: "s1" }))?.blobs.size, 2);
		assert.equal((await fresh.load({ dir, sessionKey: "s2" }))?.blobs.size, 2);
	} finally { cleanup(dir); }
});

test("writes are atomic: rename target, no temp left behind, failed rename cleans temp", async () => {
	const dir = dirOf("dsh-cursor-store-atomic-");
	const targetDir = dirOf("dsh-cursor-store-rename-");
	try {
		const store = new SessionStore({ now: () => 8000 });
		await store.save({ dir, sessionKey: "atomic", state: { checkpoint, blobs: new Map([["dd", blobB]]), conversationId: "ca", systemHash: "" } });
		const leftTemps = [...listDir(join(dir, "sessions")), ...listDir(join(dir, "blobs"))].filter((name) => name.includes(".tmp."));
		assert.deepEqual(leftTemps, []);
		// Updating the same session replaces metadata in place (same hashed path) without temp residue.
		const updatedCheckpoint = Uint8Array.from(Buffer.from("checkpoint-payload-v2"));
		await store.save({ dir, sessionKey: "atomic", state: { checkpoint: updatedCheckpoint, blobs: new Map([["ee", blobB]]), conversationId: "cb", systemHash: "h" } });
		assert.equal(listDir(join(dir, "sessions")).length, 1);
		const restored = await store.load({ dir, sessionKey: "atomic" });
		assert.equal(restored?.conversationId, "cb");
		assert.deepEqual(Array.from(restored.checkpoint), Array.from(updatedCheckpoint));
		assert.deepEqual(listDir(join(dir, "blobs")), ["ee"], "orphan dd was collected after the update");
		// Rename onto a non-empty directory fails; the temp file must be removed and save must reject.
		const sessionsDir = join(targetDir, "sessions");
		const blocker = sessionMetadataPath(targetDir, "blocked");
		mkdirSync(blocker, { recursive: true });
		writeFileSync(join(blocker, "occupant"), "x");
		await assert.rejects(store.save({ dir: targetDir, sessionKey: "blocked", state: { checkpoint, blobs: new Map(), conversationId: "x", systemHash: "" } }));
		assert.deepEqual(listDir(sessionsDir).filter((name) => name.includes(".tmp.")), []);
		assert.equal(existsSync(sessionMetadataPath(dir, "atomic")), true);
	} finally { cleanup(dir); cleanup(targetDir); }
});

test("corrupt JSON, wrong version, bad checkpoint or invalid metadata degrade to undefined and remove the metadata file", async () => {
	const dir = dirOf("dsh-cursor-store-corrupt-");
	try {
		const store = new SessionStore({ now: () => 9000 });
		const key = "corrupt";
		const file = sessionMetadataPath(dir, key);
		mkdirSync(join(dir, "sessions"), { recursive: true });
		writeFileSync(file, "{not json");
		assert.equal(await store.load({ dir, sessionKey: key }), undefined);
		assert.equal(existsSync(file), false);
		const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
		const baseMeta = { version: 1, sessionKey: key, conversationId: "c", systemHash: "", lastAccessMs: 9000, checkpoint: encode(checkpoint), blobIds: [] };
		const badCases = [
			null, [], "text",
			{ ...baseMeta, version: 2 },
			{ ...baseMeta, version: "1" },
			{ ...baseMeta, sessionKey: "someone-else" },
			{ ...baseMeta, checkpoint: "***not-base64***" },
			{ ...baseMeta, checkpoint: "" },
			{ ...baseMeta, blobIds: ["../../escape"] },
			{ ...baseMeta, blobIds: "0102" },
			{ ...baseMeta, conversationId: "" },
			{ ...baseMeta, lastAccessMs: "soon" },
		];
		for (const bad of badCases) {
			writeFileSync(file, JSON.stringify(bad));
			assert.equal(await store.load({ dir, sessionKey: key }), undefined, JSON.stringify(bad));
			assert.equal(existsSync(file), false, "damaged metadata cleaned: " + JSON.stringify(bad));
			writeFileSync(file, JSON.stringify(bad));
			assert.equal(await store.load({ dir, sessionKey: key }), undefined);
		}
		// Empty or binary garbage files do not throw.
		writeFileSync(file, "");
		assert.equal(await store.load({ dir, sessionKey: key }), undefined);
		writeFileSync(file, Buffer.from([0, 1, 2, 255, 254]));
		assert.equal(await store.load({ dir, sessionKey: key }), undefined);
		assert.equal(await store.load({ dir: join(dir, "missing"), sessionKey: key }), undefined);
		assert.equal(await store.load({ dir, sessionKey: "" }), undefined);
	} finally { cleanup(dir); }
});

test("a missing blob degrades the session safely and removes its metadata", async () => {
	const dir = dirOf("dsh-cursor-store-missingblob-");
	try {
		const store = new SessionStore({ now: () => 10_000 });
		await store.save({ dir, sessionKey: "needs-two", state: { checkpoint, blobs: new Map([["11", blobA], ["22", blobB]]), conversationId: "cm", systemHash: "" } });
		rmSync(blobPath(dir, "22"));
		assert.equal(await store.load({ dir, sessionKey: "needs-two", ttlMs: 100_000 }), undefined);
		assert.equal(existsSync(sessionMetadataPath(dir, "needs-two")), false);
	} finally { cleanup(dir); }
});

test("expired sessions are rejected at load and removed by GC, boundary is inclusive", async () => {
	const dir = dirOf("dsh-cursor-store-ttl-");
	try {
		let now = 100_000;
		const store = new SessionStore({ now: () => now });
		await store.save({ dir, sessionKey: "ttl", ttlMs: 1000, maxBytes: 10_000_000, state: { checkpoint, blobs: new Map(), conversationId: "ct", systemHash: "" } });
		now = 101_000;
		assert.ok(await store.load({ dir, sessionKey: "ttl", ttlMs: 1000 }), "age == ttl is still valid");
		now = 101_001;
		assert.equal(await store.load({ dir, sessionKey: "ttl", ttlMs: 1000 }), undefined);
		assert.equal(existsSync(sessionMetadataPath(dir, "ttl")), false);
		// GC removes expired entries without a load.
		now = 200_000;
		await store.save({ dir, sessionKey: "old", ttlMs: 5000, maxBytes: 10_000_000, state: { checkpoint, blobs: new Map([["33", blobA]]), conversationId: "co", systemHash: "" } });
		now = 300_000;
		await new SessionStore({ now: () => now }).gc({ dir, ttlMs: 5000, maxBytes: 10_000_000 });
		assert.equal(existsSync(sessionMetadataPath(dir, "old")), false);
		assert.equal(existsSync(blobPath(dir, "33")), false, "blob of expired session became an orphan and was collected");
	} finally { cleanup(dir); }
});

test("maxBytes evicts least-recently-used sessions until within budget and collects their blobs", async () => {
	const dir = dirOf("dsh-cursor-store-lru-");
	try {
		let now = 1000;
		const store = new SessionStore({ now: () => now });
		const big = new Uint8Array(1024).fill(7);
		for (const [index, key] of ["first", "second", "third"].entries()) {
			await store.save({ dir, sessionKey: key, ttlMs: 10_000_000, maxBytes: 10_000_000, state: { checkpoint, blobs: new Map([[`${index}0`, big]]), conversationId: `c-${key}`, systemHash: "" } });
			now += 100;
		}
		const before = listDir(join(dir, "sessions")).length;
		assert.equal(before, 3);
		assert.deepEqual(listDir(join(dir, "blobs")).sort(), ["00", "10", "20"]);
		// Budget fits roughly two sessions plus metadata; the oldest is evicted.
		const budget = 2500;
		const stats = await store.gc({ dir, ttlMs: 10_000_000, maxBytes: budget });
		assert.equal(stats.removedSessions, 1);
		assert.equal(await store.load({ dir, sessionKey: "first", ttlMs: 10_000_000 }), undefined);
		assert.ok(await store.load({ dir, sessionKey: "second", ttlMs: 10_000_000 }));
		assert.ok(await store.load({ dir, sessionKey: "third", ttlMs: 10_000_000 }));
		assert.equal(existsSync(blobPath(dir, "00")), false, "evicted session's blob removed");
		assert.equal(existsSync(blobPath(dir, "10")), true);
		assert.equal(existsSync(blobPath(dir, "20")), true);
		let total = 0;
		for (const sub of ["sessions", "blobs"]) for (const name of listDir(join(dir, sub))) total += statSync(join(dir, sub, name)).size;
		assert.ok(total <= budget, `total ${total} within budget ${budget}`);
		assert.equal(stats.totalBytes, total);
		// A save itself triggers collection against its maxBytes.
		now += 100;
		await store.save({ dir, sessionKey: "fourth", ttlMs: 10_000_000, maxBytes: budget, state: { checkpoint, blobs: new Map(), conversationId: "c-fourth", systemHash: "" } });
		assert.equal(await store.load({ dir, sessionKey: "second", ttlMs: 10_000_000 }), undefined);
		assert.equal(existsSync(blobPath(dir, "10")), false);
		assert.equal(existsSync(blobPath(dir, "20")), true);
		// A zero budget evicts everything.
		await store.gc({ dir, ttlMs: 10_000_000, maxBytes: 0 });
		assert.equal(listDir(join(dir, "sessions")).length, 0);
		assert.equal(listDir(join(dir, "blobs")).length, 0);
	} finally { cleanup(dir); }
});

test("orphan blobs are removed, shared blobs survive, and recent temp files are skipped", async () => {
	const dir = dirOf("dsh-cursor-store-orphan-");
	try {
		const now = 10_000_000_000;
		const store = new SessionStore({ now: () => now });
		await store.save({ dir, sessionKey: "keep", ttlMs: 1_000_000, maxBytes: 1_000_000, state: { checkpoint, blobs: new Map([["ab", blobA]]), conversationId: "ck", systemHash: "" } });
		await store.save({ dir, sessionKey: "drop", ttlMs: 1_000_000, maxBytes: 1_000_000, state: { checkpoint, blobs: new Map([["ab", blobA], ["cd", blobB]]), conversationId: "cd", systemHash: "" } });
		// Fresh temp files (recent mtime) in blobs and sessions must survive GC.
		const freshTemp = join(dir, "blobs", "ab.tmp.123.abc");
		const sessionsTemp = join(dir, "sessions", "x.json.tmp.123.abc");
		writeFileSync(freshTemp, "inflight");
		writeFileSync(sessionsTemp, "inflight");
		await store.delete({ dir, sessionKey: "drop" });
		const stats = await store.gc({ dir, ttlMs: 1_000_000, maxBytes: 1_000_000 });
		assert.equal(existsSync(blobPath(dir, "ab")), true, "shared blob still referenced by keep");
		assert.equal(existsSync(blobPath(dir, "cd")), false, "orphan removed");
		assert.equal(existsSync(freshTemp), true, "recent temp is skipped");
		assert.equal(existsSync(sessionsTemp), true, "recent temp is skipped");
		assert.ok(stats.removedBlobs >= 1);
		// Stale temp files are cleaned.
		const oldTime = new Date(now - 60 * 60 * 1000);
		utimesSync(freshTemp, oldTime, oldTime);
		utimesSync(sessionsTemp, oldTime, oldTime);
		const second = await store.gc({ dir, ttlMs: 1_000_000, maxBytes: 1_000_000 });
		assert.equal(existsSync(freshTemp), false);
		assert.equal(existsSync(sessionsTemp), false);
		assert.ok(second.removedTemps >= 2);
		// A GC on an empty or missing directory is a no-op.
		assert.deepEqual(await store.gc({ dir: join(dir, "nope"), ttlMs: 1, maxBytes: 1 }), { removedSessions: 0, removedBlobs: 0, removedTemps: 0, totalBytes: 0 });
	} finally { cleanup(dir); }
});

test("save rejects malformed inputs and load never throws on unreadable paths", async () => {
	const dir = dirOf("dsh-cursor-store-invalid-");
	try {
		const store = new SessionStore({ now: () => 100 });
		await assert.rejects(store.save({ dir: "", sessionKey: "k", state: { checkpoint, conversationId: "c" } }));
		await assert.rejects(store.save({ dir, sessionKey: "", state: { checkpoint, conversationId: "c" } }));
		await assert.rejects(store.save({ dir, sessionKey: "k", state: { checkpoint: new Uint8Array(0), conversationId: "c" } }));
		await assert.rejects(store.save({ dir, sessionKey: "k", state: { checkpoint, conversationId: "" } }));
		await assert.rejects(store.save({ dir, sessionKey: "k", state: { checkpoint, conversationId: "c", blobs: new Map([["../bad", blobA]]) } }));
		// Directory used as metadata file: load degrades instead of throwing.
		mkdirSync(sessionMetadataPath(dir, "dir-as-file"), { recursive: true });
		assert.equal(await store.load({ dir, sessionKey: "dir-as-file" }), undefined);
		assert.equal(SESSION_STORE_VERSION, 1);
	} finally { cleanup(dir); }
});
