/**
 * Durable on-disk store for Cursor conversation checkpoints and their blobs.
 *
 * Layout under `<dir>`:
 *   sessions/<sha256(sessionKey)>.json  metadata v1 for one DSH session
 *   blobs/<blobIdHex>                  raw blob payloads, content-addressed by id
 *
 * Metadata and blobs are written through a sibling temp file and renamed into
 * place. Every read validates the version, checkpoint encoding, TTL and blob
 * readability; any fault degrades to `undefined` (cold start) and removes the
 * damaged metadata file without throwing. Saving also runs TTL expiry, a LRU
 * budget eviction and orphan blob cleanup.
 *
 * @module dsh-cursor-subscription/session-store
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, readdir, stat, unlink, writeFile, access } from "node:fs/promises";
import { join } from "node:path";

/** Version written into session metadata JSON. */
export const SESSION_STORE_VERSION = 1;
/** Default time-to-live of one persisted session. */
export const DEFAULT_STORE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Default total size budget of sessions plus blobs. */
export const DEFAULT_STORE_MAX_BYTES = 512 * 1024 * 1024;
/** Age after which an abandoned `.tmp.` file is considered stale. */
export const TMP_STALE_MS = 10 * 60 * 1000;
const BLOB_ID_PATTERN = /^(?:[0-9a-f]{2}){1,256}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function sha256Hex(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Absolute metadata path for one session key under `dir`. */
export function sessionMetadataPath(dir, sessionKey) {
	return join(dir, "sessions", `${sha256Hex(String(sessionKey))}.json`);
}

/** Absolute blob path for one lowercase hex blob id under `dir`. */
export function blobPath(dir, blobId) {
	return join(dir, "blobs", blobId);
}

function isValidBlobId(id) {
	return typeof id === "string" && BLOB_ID_PATTERN.test(id);
}

function isCheckpointBytes(value) {
	return value instanceof Uint8Array && value.length > 0;
}

function decodeCheckpointBase64(value) {
	if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) return undefined;
	const bytes = Buffer.from(value, "base64");
	if (bytes.length === 0 || bytes.toString("base64") !== value) return undefined;
	return new Uint8Array(bytes);
}

/** Best-effort unlink that never surfaces an error to the caller. */
async function unlinkQuietly(path) {
	try {
		await unlink(path);
		return true;
	} catch {
		/* Cleanup is best effort: the target may already be gone or locked. */
		return false;
	}
}

async function fileExists(path) {
	try {
		await access(path);
		return true;
	} catch (error) {
		if (error?.code === "ENOENT") return false;
		throw error;
	}
}

/**
 * Write `data` to `target` through a unique sibling temp file and rename.
 * The temp file is removed on failure. With `ignoreExisting`, an existing
 * destination (for example a blob another writer stored first) counts as success.
 */
async function writeAtomic(target, data, ignoreExisting = false) {
	const temp = `${target}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	try {
		await writeFile(temp, data, { flag: "wx" });
		try {
			await rename(temp, target);
		} catch (error) {
			if (!ignoreExisting || !(await fileExists(target))) throw error;
			await unlinkQuietly(temp);
		}
	} catch (error) {
		await unlinkQuietly(temp);
		throw error;
	}
}

function parseMetadata(raw, expectedKey) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	if (parsed.version !== SESSION_STORE_VERSION) return undefined;
	if (typeof parsed.sessionKey !== "string" || parsed.sessionKey.length === 0) return undefined;
	if (expectedKey !== undefined && parsed.sessionKey !== expectedKey) return undefined;
	if (typeof parsed.conversationId !== "string" || parsed.conversationId.length === 0) return undefined;
	// Entries written before systemHash existed carry no hash; treat them as ""
	// so a session without system instructions stays warm.
	const systemHash = parsed.systemHash === undefined || parsed.systemHash === null ? "" : parsed.systemHash;
	if (typeof systemHash !== "string") return undefined;
	if (parsed.compactionId !== undefined && parsed.compactionId !== null && typeof parsed.compactionId !== "string") return undefined;
	if (typeof parsed.lastAccessMs !== "number" || !Number.isFinite(parsed.lastAccessMs) || parsed.lastAccessMs < 0) return undefined;
	if (typeof parsed.checkpoint !== "string" || decodeCheckpointBase64(parsed.checkpoint) === undefined) return undefined;
	if (!Array.isArray(parsed.blobIds) || parsed.blobIds.some((id) => !isValidBlobId(id))) return undefined;
	if (new Set(parsed.blobIds).size !== parsed.blobIds.length) return undefined;
	return {
		version: parsed.version,
		sessionKey: parsed.sessionKey,
		conversationId: parsed.conversationId,
		systemHash,
		compactionId: typeof parsed.compactionId === "string" ? parsed.compactionId : undefined,
		lastAccessMs: parsed.lastAccessMs,
		checkpoint: parsed.checkpoint,
		blobIds: parsed.blobIds,
	};
}

async function totalDirectoryBytes(dirs) {
	let total = 0;
	for (const dir of dirs) {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			if (error?.code === "ENOENT") continue;
			throw error;
		}
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			try {
				total += (await stat(join(dir, entry.name))).size;
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
		}
	}
	return total;
}

/**
 * Persistent checkpoint store. All public operations are serialized per
 * instance so a save's garbage collection cannot race another operation of the
 * same adapter.
 */
export class SessionStore {
	#tail = Promise.resolve();
	#now;

	constructor(options = {}) {
		this.#now = typeof options.now === "function" ? options.now : Date.now;
	}

	#enqueue(operation) {
		const result = this.#tail.then(operation, operation);
		this.#tail = result.then(() => undefined, () => undefined);
		return result;
	}

	/**
	 * Save one session checkpoint, its blobs and run garbage collection.
	 * @param {object} input
	 * @param {string} input.dir Store root directory.
	 * @param {string} input.sessionKey DSH session id.
	 * @param {{ checkpoint: Uint8Array, blobs?: Map<string, Uint8Array>, conversationId: string, systemHash?: string, compactionId?: string }} input.state Session state.
	 * @param {number} [input.ttlMs] Expiry used by collection.
	 * @param {number} [input.maxBytes] Total sessions plus blobs budget.
	 * @returns {Promise<object>} Collection statistics.
	 */
	save(input) {
		return this.#enqueue(() => this.#save(input ?? {}));
	}

	async #save({ dir, sessionKey, state, ttlMs = DEFAULT_STORE_TTL_MS, maxBytes = DEFAULT_STORE_MAX_BYTES }) {
		if (typeof dir !== "string" || dir.length === 0) throw new Error("cursor-session-store: dir must be a non-empty path");
		if (typeof sessionKey !== "string" || sessionKey.length === 0) throw new Error("cursor-session-store: sessionKey must be a non-empty string");
		if (state === null || typeof state !== "object" || !isCheckpointBytes(state.checkpoint)) {
			throw new Error("cursor-session-store: checkpoint must be non-empty bytes");
		}
		if (typeof state.conversationId !== "string" || state.conversationId.length === 0) {
			throw new Error("cursor-session-store: conversationId must be a non-empty string");
		}
		const systemHash = state.systemHash ?? "";
		if (typeof systemHash !== "string") throw new Error("cursor-session-store: systemHash must be a string");
		const compactionId = typeof state.compactionId === "string" ? state.compactionId : null;
		const blobs = state.blobs instanceof Map ? state.blobs : new Map();
		const blobIds = [];
		for (const [id, data] of blobs) {
			if (!isValidBlobId(id)) throw new Error(`cursor-session-store: invalid blob id ${String(id)}`);
			if (!(data instanceof Uint8Array)) throw new Error(`cursor-session-store: blob ${id} must be bytes`);
			blobIds.push(id);
		}
		blobIds.sort();
		const sessionsDir = join(dir, "sessions");
		const blobsDir = join(dir, "blobs");
		await mkdir(sessionsDir, { recursive: true });
		await mkdir(blobsDir, { recursive: true });
		for (const id of blobIds) {
			const target = join(blobsDir, id);
			if (await fileExists(target)) continue;
			await writeAtomic(target, Buffer.from(blobs.get(id)), true);
		}
		const lastAccessMs = this.#now();
		const metadata = JSON.stringify({
			version: SESSION_STORE_VERSION,
			sessionKey,
			conversationId: state.conversationId,
			systemHash,
			compactionId,
			lastAccessMs,
			checkpoint: Buffer.from(state.checkpoint).toString("base64"),
			blobIds,
		});
		const target = sessionMetadataPath(dir, sessionKey);
		await writeAtomic(target, metadata);
		return this.#collect({ dir, ttlMs, maxBytes });
	}

	/**
	 * Read one session back if metadata and every referenced blob are valid.
	 * Invalid, expired or unreadable entries return `undefined` after a
	 * best-effort cleanup of the damaged metadata file.
	 * @param {{ dir: string, sessionKey: string, ttlMs?: number }} input
	 * @returns {Promise<{ checkpoint: Uint8Array, blobs: Map<string, Uint8Array>, conversationId: string, systemHash: string, compactionId: string | undefined, lastAccessMs: number } | undefined>}
	 */
	load(input) {
		return this.#enqueue(() => this.#load(input ?? {}));
	}

	async #load({ dir, sessionKey, ttlMs = DEFAULT_STORE_TTL_MS }) {
		if (typeof dir !== "string" || dir.length === 0 || typeof sessionKey !== "string" || sessionKey.length === 0) return undefined;
		const metadataFile = sessionMetadataPath(dir, sessionKey);
		try {
			let raw;
			try {
				raw = await readFile(metadataFile, "utf8");
			} catch (error) {
				if (error?.code !== "ENOENT") await unlinkQuietly(metadataFile);
				return undefined;
			}
			const metadata = parseMetadata(raw, sessionKey);
			if (metadata === undefined) {
				await unlinkQuietly(metadataFile);
				return undefined;
			}
			if (this.#now() - metadata.lastAccessMs > ttlMs) {
				await unlinkQuietly(metadataFile);
				return undefined;
			}
			const checkpoint = decodeCheckpointBase64(metadata.checkpoint);
			if (checkpoint === undefined) {
				await unlinkQuietly(metadataFile);
				return undefined;
			}
			const blobs = new Map();
			for (const id of metadata.blobIds) {
				let data;
				try {
					data = await readFile(blobPath(dir, id));
				} catch {
					await unlinkQuietly(metadataFile);
					return undefined;
				}
				blobs.set(id, new Uint8Array(data));
			}
			return {
				sessionKey,
				conversationId: metadata.conversationId,
				systemHash: metadata.systemHash,
				compactionId: metadata.compactionId,
				lastAccessMs: metadata.lastAccessMs,
				checkpoint,
				blobs,
			};
		} catch {
			// I/O faults degrade to a cold start; the caller never sees a throw.
			return undefined;
		}
	}

	/**
	 * Delete one session's metadata file. Referenced blobs become garbage and
	 * are removed by the next collection.
	 */
	delete(input) {
		return this.#enqueue(() => this.#delete(input ?? {}));
	}

	async #delete({ dir, sessionKey }) {
		if (typeof dir !== "string" || dir.length === 0 || typeof sessionKey !== "string" || sessionKey.length === 0) return;
		await unlinkQuietly(sessionMetadataPath(dir, sessionKey));
	}

	/**
	 * Run expiry, budget eviction and orphan blob cleanup.
	 * @param {{ dir: string, ttlMs?: number, maxBytes?: number }} input
	 * @returns {Promise<{ removedSessions: number, removedBlobs: number, removedTemps: number, totalBytes: number }>}
	 */
	gc(input) {
		return this.#enqueue(() => this.#collect(input ?? {}));
	}

	async #collect({ dir, ttlMs = DEFAULT_STORE_TTL_MS, maxBytes = DEFAULT_STORE_MAX_BYTES }) {
		const stats = { removedSessions: 0, removedBlobs: 0, removedTemps: 0, totalBytes: 0 };
		if (typeof dir !== "string" || dir.length === 0) return stats;
		const sessionsDir = join(dir, "sessions");
		const blobsDir = join(dir, "blobs");
		const now = this.#now();
		let entries;
		try {
			entries = await readdir(sessionsDir, { withFileTypes: true });
		} catch (error) {
			if (error?.code === "ENOENT") return stats;
			throw error;
		}

		const removeStaleTemp = async (dirPath, name) => {
			if (!name.includes(".tmp.")) return false;
			try {
				const info = await stat(join(dirPath, name));
				if (now - info.mtimeMs <= TMP_STALE_MS) return false;
			} catch {
				return false;
			}
			if (await unlinkQuietly(join(dirPath, name))) stats.removedTemps++;
			return true;
		};

		const live = [];
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			if (!entry.name.endsWith(".json")) {
				await removeStaleTemp(sessionsDir, entry.name);
				continue;
			}
			const file = join(sessionsDir, entry.name);
			let metadata;
			try {
				metadata = parseMetadata(await readFile(file, "utf8"));
			} catch {
				metadata = undefined;
			}
			let valid = metadata !== undefined && !(now - metadata.lastAccessMs > ttlMs);
			if (valid) {
				for (const id of metadata.blobIds) {
					if (!(await fileExists(join(blobsDir, id)))) {
						valid = false;
						break;
					}
				}
			}
			if (!valid) {
				if (await unlinkQuietly(file)) stats.removedSessions++;
				continue;
			}
			live.push({ file, metadata });
		}

		const sweepBlobs = async () => {
			const referenced = new Set();
			for (const item of live) for (const id of item.metadata.blobIds) referenced.add(id);
			let blobEntries;
			try {
				blobEntries = await readdir(blobsDir, { withFileTypes: true });
			} catch (error) {
				if (error?.code === "ENOENT") return;
				throw error;
			}
			for (const entry of blobEntries) {
				if (!entry.isFile()) continue;
				if (await removeStaleTemp(blobsDir, entry.name)) continue;
				if (!referenced.has(entry.name) && !entry.name.includes(".tmp.")) {
					if (await unlinkQuietly(join(blobsDir, entry.name))) stats.removedBlobs++;
				}
			}
		};

		await sweepBlobs();
		let totalBytes = await totalDirectoryBytes([sessionsDir, blobsDir]);
		live.sort((left, right) => left.metadata.lastAccessMs - right.metadata.lastAccessMs || left.file.localeCompare(right.file));
		while (totalBytes > maxBytes && live.length > 0) {
			const victim = live.shift();
			if (await unlinkQuietly(victim.file)) stats.removedSessions++;
			await sweepBlobs();
			totalBytes = await totalDirectoryBytes([sessionsDir, blobsDir]);
		}
		stats.totalBytes = totalBytes;
		return stats;
	}
}

export default SessionStore;
