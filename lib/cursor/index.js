/**
 * dsh-cursor-subscription — use a Cursor subscription inside DeepSeek Harness.
 *
 * Host side: PKCE browser login against Cursor's OAuth endpoints, token
 * refresh, an `LlmAdapter` that speaks the Cursor Agent protocol
 * (`agent.v1.AgentService/Run` over HTTP/2 with Connect framing), model
 * discovery via `GetUsableModels`, and a loopback RPC channel for the web
 * client.
 *
 * The Cursor Agent protocol is reverse-engineered and undocumented; wire
 * details are kept in the `proto.js` companion module and the message
 * builders/parsers below. Field numbers were verified against the live API
 * and the vendored `agent.v1` protobuf schemas published by community
 * projects (see README).
 */
import z from "@deepseek-ai/schemastery";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { ToolCallId, LlmAdapter, LlmError, isAgentLoopRequest, markAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import http2 from "node:http2";
import http from "node:http";
import https from "node:https";
import { spawn } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { encodeValue, decodeValue, Reader, Writer } from "./proto.js";
import { ALLOWED_CURSOR_MODEL_IDS, FALLBACK_CURSOR_MODELS, buildCursorFamilyCatalog, legacyCursorFamilyCatalog, cursorModelForEffort } from "./models.js";
import { SessionStore } from "./session-store.js";

/**
 * Read this package's own version from the manifest beside `lib/`.
 * @returns the manifest version, or undefined when it cannot be read.
 */
function readVersion() {
	try {
		// This file lives at lib/cursor/index.js; the manifest is two levels up.
		return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
	} catch {
		/* An unreadable manifest leaves the version unknown instead of failing the plugin. */
		return undefined;
	}
}
/** Build version the settings panel prints; undefined when the manifest is unreadable. */
export const VERSION = readVersion();

//#region native fetch
/**
 * DSH web replaces the ambient `fetch` with an MCP `createFetchWithInit`
 * wrapper whose `baseFetch` is undefined in the host process, so any consumer
 * of the global `fetch` throws `baseFetch is not a function`. Cursor usage /
 * refresh / model discovery go through HTTP, so this module uses Node's own
 * `http`/`https` to talk to the upstream directly instead of trusting the
 * host-injected `fetch`. It exposes the small Fetch subset these callers use.
 */
export async function nativeFetch(url, init = {}) {
	const target = new URL(url);
	const client = target.protocol === "https:" ? https : http;
	const method = (init.method ?? "GET").toUpperCase();
	const body = init.body === undefined ? undefined : isBytes(init.body) ? Buffer.from(init.body) : String(init.body);

	const request = (u, redirect) =>
		new Promise((resolve, reject) => {
			const req = client.request(
				u,
				{
					method,
					headers: sanitizeHeaders(init.headers),
					signal: init.signal,
				},
				(res) => {
					const chunks = [];
					res.on("data", (chunk) => chunks.push(chunk));
					res.on("end", () => {
						const data = Buffer.concat(chunks);
						const status = res.statusCode ?? 0;
						if ((redirect === "error" || redirect === "manual") && status >= 300 && status < 400) {
							reject(new Error(`HTTP ${status} from ${u.origin}${u.pathname}`));
							return;
						}
						const location = res.headers.location;
						if ((redirect ?? "follow") === "follow" && location && status >= 300 && status < 400) {
							const next = new URL(location, u);
							resolve({ redirect: next });
							return;
						}
						resolve({
							response: makeResponse(status, res, data),
						});
					});
				},
			);
			req.on("error", reject);
			if (body !== undefined) req.write(body);
			req.end();
		});

	let u = target;
	for (let hops = 0; ; hops++) {
		const result = await request(u, init.redirect);
		if (result.redirect !== undefined) {
			if (hops >= 6) throw new Error(`too many redirects from ${target.href}`);
			u = result.redirect;
			continue;
		}
		return result.response;
	}
}

function isBytes(value) {
	return value instanceof Uint8Array || (typeof value !== "string" && ArrayBuffer.isView(value));
}

function sanitizeHeaders(headers) {
	if (headers === undefined) return undefined;
	const out = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value === undefined) continue;
		out[key] = value;
	}
	return out;
}

function makeResponse(status, res, data) {
	const text = async () => data.toString("utf8");
	return {
		ok: status >= 200 && status < 300,
		status,
		statusText: res.statusMessage ?? "",
		headers: {
			get: (name) => res.headers[String(name).toLowerCase()] ?? null,
		},
		text: async () => text(),
		json: async () => JSON.parse(await text()),
		arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
	};
}
//#endregion

//#region constants
export const name = "cursor-subscription";
export const inject = ["llm", "credentials", "connection"];

export const PROVIDER = "cursor-subscription";
export const CREDENTIAL_REF = credentialRef("CURSOR_SUBSCRIPTION_OAUTH");
export const CHANNEL = "/cursor-subscription";
/** Connection registry options: accept the account channel from loopback Hosts only. */
const LOOPBACK_RPC = Object.freeze({ authority: "loopback" });

export const CURSOR_BASE_URL = "https://api2.cursor.sh";
export const CURSOR_LOGIN_URL = "https://cursor.com/loginDeepControl";
export const CURSOR_AUTH_ORIGIN = "https://cursor.com";
export const CURSOR_POLL_PATH = "/auth/poll";
export const CURSOR_REFRESH_PATH = "/auth/exchange_user_api_key";
export const CURSOR_RUN_PATH = "/agent.v1.AgentService/Run";
export const CURSOR_MODELS_PATH = "/agent.v1.AgentService/GetUsableModels";

/** Cursor dashboard usage endpoints (authenticated with the session cookie). */
export const USAGE_API_ORIGIN = "https://cursor.com";
export const USAGE_URL = `${USAGE_API_ORIGIN}/api/usage`;
export const USAGE_SUMMARY_URL = `${USAGE_API_ORIGIN}/api/usage-summary`;
export const USAGE_TEAMS_URL = `${USAGE_API_ORIGIN}/api/dashboard/teams`;
export const USAGE_AGGREGATED_URL = `${USAGE_API_ORIGIN}/api/dashboard/get-aggregated-usage-events`;
/**
 * Cursor Dashboard Connect JSON endpoints. Unlike the browser session
 * endpoints above, these accept the OAuth access token directly and are served
 * by Cursor's API edge rather than the Vercel bot challenge protecting cursor.com.
 */
export const USAGE_CURRENT_PERIOD_URL = `${CURSOR_BASE_URL}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`;
export const USAGE_PLAN_INFO_URL = `${CURSOR_BASE_URL}/aiserver.v1.DashboardService/GetPlanInfo`;
export const USAGE_EVENTS_URL = `${CURSOR_BASE_URL}/aiserver.v1.DashboardService/GetAggregatedUsageEvents`;
export const USAGE_LEGACY_URL = `${CURSOR_BASE_URL}/auth/usage`;
export const USAGE_TTL_MS = 60 * 1000;
/** Cap the per-model spend list returned to the settings panel. */
export const MAX_USAGE_MODELS = 20;

/** Client version reported to the Agent service; bump when Cursor requires it. */
export const CURSOR_CLIENT_VERSION = "cli-2026.02.13-41ac335";
/** Keep-alive heartbeats while an agent run is streaming. */
export const HEARTBEAT_INTERVAL_MS = 5000;
/** How long an agent run may stay completely silent before we abort. */
export const STREAM_IDLE_TIMEOUT_MS = 120 * 1000;
/** How long a run may keep sending heartbeats without any real content. */
export const STREAM_PROGRESS_TIMEOUT_MS = 60 * 1000;
/**
 * Progress timeout for a step that offered tools and already showed answer
 * text. The model can spend close to a minute generating tool arguments while
 * the server sends only heartbeats; it must not be mistaken for a final answer.
 */
export const STREAM_TOOL_PROGRESS_TIMEOUT_MS = 90 * 1000;
/** Retain checkpoints/live tool bridges for inactive DSH sessions. */
export const SESSION_STATE_TTL_MS = 30 * 60 * 1000;
/** Stop one Cursor Run before an unconstrained agent can loop forever. */
export const MAX_TOOL_ROUNDS = 200;
/**
 * How long a tool-call step keeps reading after `mcpArgs` for the frames that
 * close the burst (sibling calls, blob writes, checkpoint). Sibling calls of
 * one burst arrive within ~100 ms of each other.
 */
export const TOOL_CALL_SETTLE_MS = 500;
/** Extra attempts for transient transport failures before any response header arrives. */
export const DEFAULT_CONNECT_RETRY_COUNT = 2;
/** Upper bound of one connect backoff step; jitter and doubling never exceed it. */
export const MAX_CONNECT_RETRY_BACKOFF_MS = 10_000;
/** Extra attempts for HTTP status codes outside the transport path; disabled by default. */
export const DEFAULT_RETRY_COUNT = 0;
export const DEFAULT_RETRY_INTERVAL_MS = 1000;
export const DEFAULT_RETRY_HTTP_STATUS_CODES = Object.freeze([408, 425, 429, 500, 502, 503, 504]);
/**
 * Rebuild the Cursor conversation from the DSH history on every step instead of
 * resuming the conversation Cursor keeps server-side.
 *
 * A plugin whose transport re-sends its own message history — as the standard
 * function-calling ones do — hands the model the same explicit history at every
 * step. Delegating that history to Cursor's server instead is what a Cursor turn
 * was observed to re-derive from: the step re-stated its goal, re-read its goal
 * and rewrote its plan while its tool calls kept succeeding. Off by default: a
 * rebuild re-sends the whole transcript each step, and Cursor has no
 * provider-side compaction to bound it.
 */
export const DEFAULT_REPLAY_HISTORY_EACH_STEP = false;
/**
 * Disable the Cursor built-in tool kinds whose RequestContext off switches were
 * verified safe in a live run. Set to false to send the previous request bytes.
 */
export const DEFAULT_DISABLE_BUILTIN_TOOLS = true;
/**
 * RequestContext fields set to 0 when disableBuiltinTools is on.
 * The six candidate flags in cursor-agent 2026.12.14-b001b4d were probed live:
 * 17 web_search_enabled hid WebSearch; 24 web_fetch_enabled hid WebFetch.
 * 32 supports_mcp_auth, 35 read_lints_enabled, 50 search_conversations_enabled
 * and 51 send_message_enabled were accepted but produced no observable tool
 * change (their tools were already absent without flags), so they stay out of
 * the default subset until there is evidence they take effect.
 */
export const DISABLED_BUILTIN_TOOL_FIELDS = Object.freeze([17, 24]);
/**
 * Auto's model id. Cursor's `GetUsableModels` reports the Auto entry as id
 * `default` (display name `Auto`); that entry bills to the included Auto pool
 * instead of to a named model's API pool.
 */
export const AUTO_MODEL_ID = "default";
/**
 * Composer Fast's model id. Selectable only while the named/API pool still
 * has headroom; once that pool is restricted the catalog keeps Auto alone.
 */
export const COMPOSER_FAST_MODEL_ID = "composer-2.5-fast";
/**
 * Named-model (API) pool percentage at which only Auto remains available.
 *
 * Past this mark: the catalog exposes solely `default` (Auto); a Cursor
 * subscription session still pointing at a named id is resolved onto Auto
 * (this adapter only serves that provider). The last few percent are left
 * unused on purpose so a turn does not start on a named model and die mid-run
 * when usage tips over.
 */
export const AUTO_SWITCH_PERCENT = 95;
/**
 * Settings namespace. DSH derives a plugin's settings section from its own
 * profile entry, so this has to keep matching the entry id in
 * `cordis.patch.yml`: it is the namespace `describe` and `update` are keyed by.
 */
export const SETTINGS_NAMESPACE = "cursor-suite";
/** Default directory of the durable session store; null or "" disables persistence. */
export const DEFAULT_SESSION_STORE_DIR = join(homedir(), ".dsh", "cursor-sessions");
/** Durable session checkpoint lifetime on disk (7 days). */
export const DEFAULT_SESSION_DISK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Total budget of sessions plus blobs on disk (512 MiB). */
export const DEFAULT_SESSION_STORE_MAX_BYTES = 512 * 1024 * 1024;
/** Silence after visible answer text for a tool-free request, with nothing pending, before the tail is settled. */
export const DEFAULT_STREAM_TAIL_SETTLE_MS = 15 * 1000;
/**
 * Editable runtime settings. Every field is `.volatile()`: the Loader parses a
 * volatile field into a live reference that is updated in place when the
 * settings page saves, which is what carries a saved value into a Cursor run
 * that is already in flight. On DSH 0.1.7 a Config without a volatile field
 * produces no settings section at all, so none of these may lose the marker.
 */
export const Config = z.object({
	maxToolRounds: z.number().step(1).min(1).max(1000).default(MAX_TOOL_ROUNDS).volatile(),
	connectRetryCount: z.number().step(1).min(0).max(10).default(DEFAULT_CONNECT_RETRY_COUNT).volatile(),
	retryCount: z.number().step(1).min(0).max(10).default(DEFAULT_RETRY_COUNT).volatile(),
	retryIntervalMs: z.number().step(1).min(0).max(300_000).default(DEFAULT_RETRY_INTERVAL_MS).volatile(),
	retryHttpStatusCodes: z.array(z.number().step(1).min(400).max(599)).default([...DEFAULT_RETRY_HTTP_STATUS_CODES]).volatile(),
	replayHistoryEachStep: z.boolean().default(DEFAULT_REPLAY_HISTORY_EACH_STEP).volatile(),
	disableBuiltinTools: z.boolean().default(DEFAULT_DISABLE_BUILTIN_TOOLS).volatile(),
	visibleModels: z.array(z.string()).default([...ALLOWED_CURSOR_MODEL_IDS]).volatile(),
	sessionStoreDir: z.union([z.string(), z.const(null)]).default(DEFAULT_SESSION_STORE_DIR).volatile(),
	sessionDiskTtlMs: z.number().step(1).min(0).default(DEFAULT_SESSION_DISK_TTL_MS).volatile(),
	sessionStoreMaxBytes: z.number().step(1).min(0).default(DEFAULT_SESSION_STORE_MAX_BYTES).volatile(),
	streamTailSettleMs: z.number().step(1).min(0).max(600_000).default(DEFAULT_STREAM_TAIL_SETTLE_MS).volatile(),
});
/** Refresh the access token this early before its JWT expiry. */
export const REFRESH_AHEAD_MS = 5 * 60 * 1000;
/** Default access-token lifetime when the JWT has no usable exp claim. */
export const DEFAULT_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** Static fallback window before a model reports its own (f5.f2). */
export const DEFAULT_CONTEXT_WINDOW = 270000;
/** Hard ceiling for every observed window: GPT Astra bills double above 270k. */
export const MAX_CONTEXT_WINDOW = 270000;
export const DEFAULT_MAX_TOKENS = 64000;

/**
 * Read one Config field. DSH 0.1.7 delivers a `.volatile()` field to the plugin
 * as a reference whose `get()` returns the value the settings page last saved —
 * the Loader keeps that one object and writes into it, so reading it per call
 * is what makes a saved edit visible. Tests and the frozen fallback pass
 * ordinary values, so both shapes are accepted here.
 * @param value Config field as delivered by the Loader, or a plain value.
 * @returns The current plain value.
 */
function readConfigField(value) {
	return typeof value?.get === "function" ? value.get() : value;
}

/**
 * Normalize the durable-session directory setting. `undefined` selects the
 * default directory; `null` or an empty string disables disk persistence.
 * @param value Config field as delivered by the Loader, or a plain value.
 * @returns {string | undefined} Absolute directory, or undefined when disabled.
 */
function normalizeSessionStoreDir(value) {
	if (value === undefined) return DEFAULT_SESSION_STORE_DIR;
	if (value === null) return undefined;
	if (typeof value !== "string") throw new Error("cursor-subscription: sessionStoreDir must be a string path or null");
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	if (trimmed.includes("\0")) throw new Error("cursor-subscription: sessionStoreDir must not contain NUL");
	return trimmed;
}

export function resolveCursorSettings(input = {}) {
	const maxToolRounds = readConfigField(input.maxToolRounds) ?? MAX_TOOL_ROUNDS;
	const connectRetryCount = readConfigField(input.connectRetryCount) ?? DEFAULT_CONNECT_RETRY_COUNT;
	const retryCount = readConfigField(input.retryCount) ?? DEFAULT_RETRY_COUNT;
	const retryIntervalMs = readConfigField(input.retryIntervalMs) ?? DEFAULT_RETRY_INTERVAL_MS;
	const retryHttpStatusCodes = readConfigField(input.retryHttpStatusCodes) ?? DEFAULT_RETRY_HTTP_STATUS_CODES;
	const replayHistoryEachStep = readConfigField(input.replayHistoryEachStep) ?? DEFAULT_REPLAY_HISTORY_EACH_STEP;
	const disableBuiltinTools = readConfigField(input.disableBuiltinTools) ?? DEFAULT_DISABLE_BUILTIN_TOOLS;
	const requestedVisibleModels = readConfigField(input.visibleModels);
	const visibleModels = requestedVisibleModels === undefined ? ALLOWED_CURSOR_MODEL_IDS : requestedVisibleModels;
	if (!Number.isSafeInteger(maxToolRounds) || maxToolRounds < 1 || maxToolRounds > 1000) {
		throw new Error("cursor-subscription: maxToolRounds must be an integer between 1 and 1000");
	}
	if (!Number.isSafeInteger(connectRetryCount) || connectRetryCount < 0 || connectRetryCount > 10) {
		throw new Error("cursor-subscription: connectRetryCount must be an integer between 0 and 10");
	}
	if (!Number.isSafeInteger(retryCount) || retryCount < 0 || retryCount > 10) {
		throw new Error("cursor-subscription: retryCount must be an integer between 0 and 10");
	}
	if (!Number.isSafeInteger(retryIntervalMs) || retryIntervalMs < 0 || retryIntervalMs > 300_000) {
		throw new Error("cursor-subscription: retryIntervalMs must be an integer between 0 and 300000");
	}
	if (!Array.isArray(retryHttpStatusCodes)
		|| retryHttpStatusCodes.some((status) => !Number.isSafeInteger(status) || status < 400 || status > 599)) {
		throw new Error("cursor-subscription: retryHttpStatusCodes must contain only HTTP status integers from 400 to 599");
	}
	if (new Set(retryHttpStatusCodes).size !== retryHttpStatusCodes.length) {
		throw new Error("cursor-subscription: retryHttpStatusCodes must not contain duplicates");
	}
	if (typeof replayHistoryEachStep !== "boolean") {
		throw new Error("cursor-subscription: replayHistoryEachStep must be a boolean");
	}
	if (typeof disableBuiltinTools !== "boolean") {
		throw new Error("cursor-subscription: disableBuiltinTools must be a boolean");
	}
	if (!Array.isArray(visibleModels) || visibleModels.length === 0
		|| visibleModels.some((id) => typeof id !== "string" || id.length === 0)
		|| new Set(visibleModels).size !== visibleModels.length) {
		throw new Error("cursor-subscription: visibleModels must be a non-empty list of unique model ids");
	}
	const sessionStoreDir = normalizeSessionStoreDir(readConfigField(input.sessionStoreDir));
	const sessionDiskTtlMs = readConfigField(input.sessionDiskTtlMs) ?? DEFAULT_SESSION_DISK_TTL_MS;
	if (!Number.isSafeInteger(sessionDiskTtlMs) || sessionDiskTtlMs < 0) {
		throw new Error("cursor-subscription: sessionDiskTtlMs must be a non-negative safe integer");
	}
	const sessionStoreMaxBytes = readConfigField(input.sessionStoreMaxBytes) ?? DEFAULT_SESSION_STORE_MAX_BYTES;
	if (!Number.isSafeInteger(sessionStoreMaxBytes) || sessionStoreMaxBytes < 0) {
		throw new Error("cursor-subscription: sessionStoreMaxBytes must be a non-negative safe integer");
	}
	const streamTailSettleMs = readConfigField(input.streamTailSettleMs) ?? DEFAULT_STREAM_TAIL_SETTLE_MS;
	if (!Number.isSafeInteger(streamTailSettleMs) || streamTailSettleMs < 0 || streamTailSettleMs > 600_000) {
		throw new Error("cursor-subscription: streamTailSettleMs must be an integer between 0 and 600000");
	}
	return Object.freeze({
		maxToolRounds,
		connectRetryCount,
		retryCount,
		retryIntervalMs,
		retryHttpStatusCodes: Object.freeze([...retryHttpStatusCodes]),
		replayHistoryEachStep,
		disableBuiltinTools,
		visibleModels: Object.freeze([...visibleModels]),
		...sessionStoreDir === undefined ? {} : { sessionStoreDir },
		sessionDiskTtlMs,
		sessionStoreMaxBytes,
		streamTailSettleMs,
	});
}

export function shouldRetryHttpStatus(status, retriesUsed, settings) {
	return retriesUsed < settings.retryCount && settings.retryHttpStatusCodes.includes(status);
}

export function isSuccessfulAgentResponse(status, contentType) {
	return status === 200 && /^application\/connect\+proto(?:\s*;|\s*$)/i.test(contentType ?? "");
}

function abortableDelay(ms, signal) {
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Cursor retry aborted"));
	if (ms === 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(done, ms);
		timer.unref?.();
		function done() {
			signal.removeEventListener("abort", aborted);
			resolve();
		}
		function aborted() {
			clearTimeout(timer);
			signal.removeEventListener("abort", aborted);
			reject(signal.reason ?? new Error("Cursor retry aborted"));
		}
		signal.addEventListener("abort", aborted, { once: true });
	});
}
//#endregion

//#region fallback models (used when GetUsableModels is unreachable)
const FALLBACK_MODELS = FALLBACK_CURSOR_MODELS;
//#endregion

//#region model ordering
/**
 * Cursor's `GetUsableModels` answers in its own order (newest family first),
 * and that order moves between releases, so the picker would reshuffle on its
 * own. Sort by display name instead, with the id as a tiebreak.
 *
 * The collation is pinned to `"en"` so one build lists the same order on every
 * host locale, and `numeric` so families keep their natural sequence
 * (`GPT-5` before `GPT-10`, `Composer 2` after `Composer 1.5`).
 */
const MODEL_NAME_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Order model entries by name then id, without mutating the input. */
export function sortModelsByName(models) {
	return [...models].sort((a, b) => {
		const byName = MODEL_NAME_COLLATOR.compare(a?.name ?? "", b?.name ?? "");
		if (byName !== 0) return byName;
		return MODEL_NAME_COLLATOR.compare(a?.id ?? "", b?.id ?? "");
	});
}
//#endregion

//#region credential store
const clone = (value) => (value === undefined ? undefined : structuredClone(value));

function assertOAuthCredential(value) {
	if (value === undefined) return undefined;
	if (
		value === null ||
		typeof value !== "object" ||
		value.type !== "oauth" ||
		typeof value.access !== "string" ||
		value.access.length === 0 ||
		typeof value.refresh !== "string" ||
		value.refresh.length === 0 ||
		typeof value.expires !== "number" ||
		!Number.isFinite(value.expires)
	) {
		throw new Error("Cursor credential store received a malformed OAuth credential");
	}
	return clone(value);
}

function parseOAuthCredential(raw) {
	try {
		return assertOAuthCredential(JSON.parse(raw));
	} catch (error) {
		if (error?.message === "Cursor credential store received a malformed OAuth credential") throw error;
		throw new Error("Cursor credential store contains malformed OAuth JSON", { cause: error });
	}
}

/**
 * Adapt DSH's managed string credential service to Cursor's typed OAuth
 * credential. Write operations are serialized so an older refresh response
 * cannot overwrite a newer rotated token.
 */
export class CursorCredentialStore {
	#chain = Promise.resolve();

	constructor(credentials, ref) {
		if (credentials === undefined || credentials === null) {
			throw new Error("Cursor OAuth requires the DSH credentials service");
		}
		this.credentials = credentials;
		this.ref = ref;
	}

	#enqueue(operation) {
		const current = this.#chain.catch(() => undefined).then(operation);
		const tail = current.catch(() => undefined);
		this.#chain = tail;
		return current;
	}

	async read() {
		const hit = await this.credentials.resolve(this.ref);
		if (hit?.value === undefined || hit.value === "") return undefined;
		return parseOAuthCredential(hit.value);
	}

	async write(credential) {
		const validated = assertOAuthCredential(credential);
		if (validated === undefined) throw new Error("Cursor credential store cannot write an empty credential");
		await this.credentials.set(this.ref, JSON.stringify(validated));
		return clone(validated);
	}

	modify(update) {
		return this.#enqueue(async () => {
			const current = await this.read();
			const next = await update(clone(current));
			if (next === undefined) return current;
			return this.write(next);
		});
	}

	async clear() {
		await this.#enqueue(async () => {
			await this.credentials.unset(this.ref);
		});
	}
}
//#endregion

//#region token helpers
/**
 * Extract a JWT expiry (ms epoch) with a safety margin.
 * Falls back to a default lifetime when the token cannot be parsed.
 */
export function getTokenExpiry(token, now = Date.now) {
	try {
		const parts = token.split(".");
		if (parts.length !== 3 || !parts[1]) return now() + DEFAULT_TOKEN_LIFETIME_MS;
		const decoded = JSON.parse(
			Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
		);
		if (decoded && typeof decoded === "object" && typeof decoded.exp === "number") {
			return decoded.exp * 1000;
		}
	} catch {}
	return now() + DEFAULT_TOKEN_LIFETIME_MS;
}

/**
 * Decode the `sub` claim of an access token and strip the identity-provider
 * prefix (e.g. `github|user_...` → `user_...`), which is what the dashboard
 * session cookie and the `/api/usage?user=` parameter expect.
 */
export function getTokenSub(token) {
	try {
		const parts = token.split(".");
		if (parts.length !== 3 || !parts[1]) return undefined;
		const decoded = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		if (typeof decoded?.sub !== "string" || decoded.sub.length === 0) return undefined;
		return decoded.sub.includes("|") ? decoded.sub.split("|").pop() : decoded.sub;
	} catch {
		return undefined;
	}
}
//#endregion

//#region pkce
async function generatePkce() {
	const verifierBytes = new Uint8Array(96);
	globalThis.crypto.getRandomValues(verifierBytes);
	const verifier = Buffer.from(verifierBytes).toString("base64url");
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const challenge = Buffer.from(digest).toString("base64url");
	return { verifier, challenge };
}

/** Build the browser login URL for the PKCE flow. */
export function buildLoginUrl({ challenge, uuid }) {
	const params = new URLSearchParams({ challenge, uuid, mode: "login", redirectTarget: "cli" });
	return `${CURSOR_LOGIN_URL}?${params.toString()}`;
}
//#endregion

//#region external url
/** Validate the only external origin this plugin may launch. */
export function assertCursorAuthUrl(value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Cursor auth URL is invalid");
	}
	if (url.protocol !== "https:") throw new Error("Cursor auth URL must use HTTPS");
	if (url.origin !== CURSOR_AUTH_ORIGIN || url.username !== "" || url.password !== "") {
		throw new Error("Cursor auth URL must use the cursor.com origin");
	}
	return url.href;
}

/** Return a shell-free native opener command for the current desktop. */
export function commandForCursorAuthUrl(value, platform = process.platform) {
	const url = assertCursorAuthUrl(value);
	if (platform === "win32") return { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url], shell: false };
	if (platform === "darwin") return { file: "open", args: [url], shell: false };
	if (platform === "linux") return { file: "xdg-open", args: [url], shell: false };
	throw new Error(`Cursor auth URL opener is unsupported on ${platform}`);
}

export function openCursorAuthUrl(value, options = {}) {
	const command = commandForCursorAuthUrl(value, options.platform);
	const spawnProcess = options.spawn ?? spawn;
	return new Promise((resolve, reject) => {
		const child = spawnProcess(command.file, command.args, {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			shell: command.shell,
		});
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}
//#endregion

//#region auth service
/**
 * Owns the Cursor OAuth lifecycle: PKCE login polling, refresh, and status.
 * Tokens live in the DSH credential store; the browser client only ever sees
 * `{ authenticated, provider, type, expiresAt }`.
 */
export class CursorAuthService {
	constructor(store, options = {}) {
		this.store = store;
		this.fetch = options.fetch ?? nativeFetch;
		this.now = options.now ?? Date.now;
		this.logger = options.logger;
	}

	#log(level, message, ...args) {
		try {
			this.logger?.[level]?.(`cursor-subscription: ${message}`, ...args);
		} catch {}
	}

	async status({ signal } = {}) {
		signal?.throwIfAborted();
		const current = await this.store.read();
		if (current === undefined) return { authenticated: false, provider: PROVIDER };
		return {
			authenticated: true,
			provider: PROVIDER,
			type: "oauth",
			expiresAt: current.expires,
		};
	}

	/**
	 * Resolve a usable access token, refreshing first when the stored token is
	 * missing, expired, or about to expire.
	 * @returns {Promise<string>} the bearer token.
	 */
	async accessToken({ signal } = {}) {
		const credential = await this.credential({ signal });
		return credential.access;
	}

	/**
	 * Resolve the stored credential, refreshing first when its token is
	 * missing, expired, or about to expire.
	 * @returns {Promise<{access: string, refresh: string, expires: number}>}
	 */
	async credential({ signal } = {}) {
		signal?.throwIfAborted();
		const current = await this.store.read();
		if (current === undefined) {
			throw new LlmError("Cursor subscription is not signed in", "MISSING_CREDENTIAL");
		}
		if (current.expires - this.now() > REFRESH_AHEAD_MS) return current;
		const refreshed = await this.refresh(current, { signal });
		return refreshed;
	}

	async refresh(current, { signal } = {}) {
		const response = await this.fetch(`${CURSOR_BASE_URL}${CURSOR_REFRESH_PATH}`, {
			method: "POST",
			redirect: "error",
			headers: {
				authorization: `Bearer ${current.refresh}`,
				"content-type": "application/json",
				accept: "application/json",
				"user-agent": "dsh-cursor-subscription/0.1.0",
			},
			body: "{}",
			signal,
		});
		if (!response.ok) {
			this.#log("warn", "token refresh failed (HTTP %s)", response.status);
			if (response.status === 401 || response.status === 403) {
				throw new LlmError("Cursor sign-in needs to be renewed", "INVALID_CREDENTIAL");
			}
			throw new LlmError(`Cursor token refresh failed (HTTP ${response.status})`, "AUTH_FAILED");
		}
		let data;
		try {
			data = await response.json();
		} catch (error) {
			throw new LlmError("Cursor returned an unreadable token response", "AUTH_FAILED", { cause: error });
		}
		if (typeof data?.accessToken !== "string" || data.accessToken.length === 0) {
			throw new LlmError("Cursor sign-in needs to be renewed", "INVALID_CREDENTIAL");
		}
		const next = {
			type: "oauth",
			access: data.accessToken,
			refresh: typeof data.refreshToken === "string" && data.refreshToken.length > 0 ? data.refreshToken : current.refresh,
			expires: getTokenExpiry(data.accessToken, this.now),
		};
		const stored = await this.store.modify((latest) => {
			// Only rotate when the stored credential is still the one we refreshed.
			if (latest === undefined || latest.refresh !== current.refresh) return latest;
			return next;
		});
		return stored ?? next;
	}

	/** Start a login and resolve once the browser flow completes. */
	async login({ interaction, signal }) {
		signal?.throwIfAborted();
		const { verifier, challenge } = await generatePkce();
		const uuid = randomUUID();
		const loginUrl = buildLoginUrl({ challenge, uuid });

		interaction.notify?.({
			type: "auth_url",
			url: assertCursorAuthUrl(loginUrl),
			instructions: "在浏览器中登录 Cursor 并授权后，此页面会自动完成登录。",
		});
		interaction.prompt?.({ type: "text", message: "等待浏览器登录完成…" }).catch(() => {});
		interaction.signal?.throwIfAborted();

		let delay = 1000;
		for (let attempt = 0; attempt < 150; attempt++) {
			await sleep(delay);
			signal?.throwIfAborted();
			interaction.signal?.throwIfAborted();
			let response;
			try {
				response = await this.fetch(`${CURSOR_BASE_URL}${CURSOR_POLL_PATH}?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`, {
					redirect: "error",
					headers: { accept: "application/json", "user-agent": "dsh-cursor-subscription/0.1.0" },
					signal,
				});
			} catch (error) {
				this.#log("warn", "login poll request failed on attempt %d: %s", attempt, error?.cause?.code ?? error?.message);
				throw new LlmError("Cursor login poll request failed", "AUTH_FAILED", { cause: error });
			}
			if (response.status === 404) {
				delay = Math.min(delay * 1.2, 10000);
				continue;
			}
			if (!response.ok) {
				this.#log("warn", "login poll returned HTTP %s on attempt %d", response.status, attempt);
				throw new LlmError(`Cursor login poll failed (HTTP ${response.status})`, "AUTH_FAILED");
			}
			const text = await Promise.resolve(response.text()).catch(() => "");
			this.#log("info", "login poll succeeded after %d attempts", attempt);
			let data;
			try {
				data = JSON.parse(text);
			} catch (error) {
				this.#log("warn", "login poll returned unreadable JSON: %s", text.slice(0, 200));
				throw new LlmError("Cursor login returned an unreadable response", "AUTH_FAILED", { cause: error });
			}
			if (typeof data?.accessToken !== "string" || data.accessToken.length === 0) {
				this.#log("warn", "login poll response had no accessToken");
				throw new LlmError("Cursor login returned no access token", "AUTH_FAILED");
			}
			const credential = {
				type: "oauth",
				access: data.accessToken,
				refresh: typeof data.refreshToken === "string" && data.refreshToken.length > 0 ? data.refreshToken : "",
				expires: getTokenExpiry(data.accessToken, this.now),
			};
			try {
				await this.store.modify(() => credential);
			} catch (error) {
				this.#log("error", "failed to store Cursor credential: %s", error?.message);
				throw new LlmError("Cursor login could not store the credential", "AUTH_FAILED", { cause: error });
			}
			return;
		}
		this.#log("warn", "login timed out after 150 poll attempts");
		throw new LlmError("Cursor login timed out", "AUTH_FAILED");
	}

	async logout({ signal } = {}) {
		signal?.throwIfAborted();
		await this.store.clear();
		return this.status({ signal });
	}
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
//#endregion

//#region login coordinator
const TERMINAL_PHASES = new Set(["authenticated", "failed", "cancelled"]);
const publicClone = (value) => structuredClone(value);
const asObject = (value) => (value !== null && typeof value === "object" ? value : {});
const ok = (value) => ({ ok: true, value });
const badRequest = (message) => ({ ok: false, error: { code: "bad-request", message, details: { issues: [] } } });

const deferred = () => {
	let resolve;
	let reject;
	return {
		promise: new Promise((onResolve, onReject) => {
			resolve = onResolve;
			reject = onReject;
		}),
		resolve,
		reject,
	};
};

/** Own one host-side login without exposing tokens to the browser client. */
export class CursorLoginCoordinator {
	#sessions = new Map();
	#activeId;

	constructor(auth, options = {}) {
		this.auth = auth;
		this.createId = options.createId ?? (() => randomUUID());
		this.logger = options.logger;
	}

	#log(level, message, ...args) {
		try {
			this.logger?.[level]?.(`cursor-subscription: ${message}`, ...args);
		} catch {}
	}

	async accountStatus(options) {
		return publicClone(await this.auth.status(options));
	}

	async start() {
		const active = this.#activeId === undefined ? undefined : this.#sessions.get(this.#activeId);
		if (active !== undefined && !TERMINAL_PHASES.has(active.view.phase)) {
			throw new Error("a Cursor login is already active");
		}
		if (active !== undefined) this.#sessions.delete(active.view.id);
		const id = this.createId();
		const ready = deferred();
		const controller = new AbortController();
		const session = {
			controller,
			ready,
			view: { id, provider: PROVIDER, method: "browser", phase: "starting", authenticated: false },
		};
		this.#sessions.set(id, session);
		this.#activeId = id;
		const publishReady = () => ready.resolve(this.read(id));
		const interaction = {
			signal: controller.signal,
			prompt: async (prompt) => {
				controller.signal.throwIfAborted();
				const answer = deferred();
				session.prompt = answer;
				session.view = { ...session.view, phase: "waiting_input", prompt: publicPrompt(prompt) };
				const abortPrompt = () => answer.reject(controller.signal.reason ?? new Error("login cancelled"));
				controller.signal.addEventListener("abort", abortPrompt, { once: true });
				prompt.signal?.addEventListener("abort", abortPrompt, { once: true });
				publishReady();
				try {
					return await answer.promise;
				} finally {
					controller.signal.removeEventListener("abort", abortPrompt);
					prompt.signal?.removeEventListener("abort", abortPrompt);
					if (session.prompt === answer) session.prompt = undefined;
				}
			},
			notify: (event) => {
				if (controller.signal.aborted) return;
				if (event.type === "auth_url") {
					session.view = {
						...session.view,
						phase: "waiting_browser",
						authUrl: assertCursorAuthUrl(event.url),
						...typeof event.instructions === "string" ? { instructions: event.instructions } : {},
					};
				} else {
					session.view = { ...session.view, message: String(event.message ?? "") };
				}
				publishReady();
			},
		};
		session.run = Promise.resolve()
			.then(() => this.auth.login({ interaction, signal: controller.signal }))
			.then(async () => {
				if (controller.signal.aborted) return;
				const status = await this.auth.status();
				session.view = {
					id,
					provider: PROVIDER,
					method: "browser",
					phase: "authenticated",
					authenticated: status.authenticated === true,
					...typeof status.expiresAt === "number" ? { expiresAt: status.expiresAt } : {},
				};
			})
			.catch((error) => {
				if (controller.signal.aborted) {
					session.view = { id, provider: PROVIDER, method: "browser", phase: "cancelled", authenticated: false };
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				this.#log("warn", "login failed: %s", message);
				session.view = {
					id,
					provider: PROVIDER,
					method: "browser",
					phase: "failed",
					authenticated: false,
					error: "Cursor login failed",
					...(message ? { detail: message.slice(0, 500) } : {}),
				};
				session.hostError = error;
			})
			.finally(publishReady);
		return ready.promise;
	}

	read(id) {
		const session = this.#sessions.get(id);
		if (session === undefined) throw new Error("unknown Cursor login");
		return publicClone(session.view);
	}

	async cancel(id) {
		const session = this.#sessions.get(id);
		if (session === undefined) throw new Error("unknown Cursor login");
		if (!TERMINAL_PHASES.has(session.view.phase)) {
			session.view = { id, provider: PROVIDER, method: "browser", phase: "cancelled", authenticated: false };
			session.controller.abort(new Error("Cursor login cancelled"));
		}
		await Promise.resolve(session.run).catch(() => undefined);
		return this.read(id);
	}

	async logout(options) {
		if (this.#activeId !== undefined) {
			const active = this.#sessions.get(this.#activeId);
			if (active !== undefined && !TERMINAL_PHASES.has(active.view.phase)) await this.cancel(active.view.id);
		}
		await this.auth.logout(options);
		return this.accountStatus(options);
	}
}

const publicPrompt = (prompt) => ({
	type: prompt.type,
	message: String(prompt.message ?? ""),
	...typeof prompt.placeholder === "string" ? { placeholder: prompt.placeholder } : {},
});

/** Map the loopback-only DSH Connection channel onto the coordinator. */
export function createCursorRpcHandler(coordinator, options = {}) {
	const openExternal = options.openExternal;
	const usageReader = options.usageReader;
	const modelsProvider = options.modelsProvider;
	const settingsController = options.settings;
	const version = options.version ?? VERSION;
	const publicError = (code, message) => ({ ok: false, error: { code, message, details: { issues: [] } } });
	return async (endpoint, payload, signal) => {
		try {
			signal.throwIfAborted();
			const input = asObject(payload);
			// The panel labels itself with the build that is actually serving it, so the
			// version never has to be duplicated into the browser bundle.
			if (endpoint === "version") return ok({ version });
			if (endpoint === "settings") return ok(settingsController.read());
			if (endpoint === "settings/update") {
				if (!Number.isSafeInteger(input.revision) || input.revision < 0) throw new Error("invalid Cursor settings revision");
				const patch = {};
				for (const key of ["maxToolRounds", "connectRetryCount", "retryCount", "retryIntervalMs", "retryHttpStatusCodes", "replayHistoryEachStep", "disableBuiltinTools", "visibleModels", "sessionStoreDir", "sessionDiskTtlMs", "sessionStoreMaxBytes", "streamTailSettleMs"]) {
					if (Object.hasOwn(input, key)) patch[key] = input[key];
				}
				return ok(await settingsController.update(patch, input.revision));
			}
			if (endpoint === "status") return ok(await coordinator.accountStatus({ signal }));
			if (endpoint === "usage") {
				try {
					return ok(await usageReader.read({ force: input.force === true, signal }));
				} catch (error) {
					const known = new Set(["Cursor subscription is not signed in", "Cursor sign-in needs to be renewed"]);
					if (error instanceof Error && known.has(error.message)) return publicError("internal", error.message);
					const raw = error instanceof Error ? error.message : "";
					const http = raw.match(/^HTTP (\d{3})\b/);
					const message = http ? `Could not read Cursor usage (HTTP ${http[1]})` : `Could not read Cursor usage: ${raw}`;
					return publicError("internal", message);
				}
			}
			if (endpoint === "models") {
				try {
					const models = await modelsProvider.listModelsForRpc({ force: input.force === true, signal });
					let catalog;
					let selected;
					if (typeof modelsProvider.listModelCatalogForRpc === "function") {
						const view = await modelsProvider.listModelCatalogForRpc({ force: input.force === true, signal });
						catalog = view.catalog;
						selected = view.selected;
					}
					let revision;
					try { revision = settingsController?.read?.().revision; } catch { /* older hosts have no revision */ }
					return ok({
						models,
						...catalog === undefined ? {} : { catalog, selected },
						...typeof revision === "number" ? { revision } : {},
						fetchedAt: Date.now(),
					});
				} catch (error) {
					return publicError("internal", error instanceof Error ? error.message : "Could not list Cursor models");
				}
			}
			if (endpoint === "login/start") {
				const started = await coordinator.start();
				if (input.openExternal !== true) return ok(started);
				const url = started.authUrl;
				if (typeof url !== "string" || openExternal === undefined) return ok({ ...started, externalOpened: false });
				try {
					await openExternal(url);
					return ok({ ...started, externalOpened: true });
				} catch {
					return ok({ ...started, externalOpened: false });
				}
			}
			if (endpoint === "login/status") return ok(coordinator.read(input.id));
			if (endpoint === "login/cancel") return ok(await coordinator.cancel(input.id));
			if (endpoint === "logout") {
				const result = await coordinator.logout({ signal });
				usageReader?.clear();
				return ok(result);
			}
			return badRequest(`unknown Cursor auth endpoint: ${endpoint}`);
		} catch (error) {
			if (signal.aborted) throw error;
			const conflict = error instanceof Error && (error.code === "SETTINGS_CONFLICT" || /revision|conflict/i.test(error.message));
			const message = error instanceof Error && (conflict || /^(unknown|unsupported|a Cursor|Cursor login|Cursor auth URL)/.test(error.message))
				? error.message
				: "Cursor request failed";
			return badRequest(message);
		}
	};
}
//#endregion

//#region protobuf message builders (agent.v1 subset)
const textEncoder = new TextEncoder();

function bytesOf(value) {
	return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function encodeUserMessage({ text, messageId }) {
	const writer = new Writer();
	if (typeof text === "string" && text.length > 0) writer.string(1, text); // text
	if (typeof messageId === "string" && messageId.length > 0) writer.string(2, messageId); // message_id
	return writer.finish();
}

function encodeAssistantMessage(text) {
	return new Writer().string(1, text).finish(); // text
}

/** ConversationStep { assistant_message = 1 } */
function encodeAssistantStep(text) {
	const inner = encodeAssistantMessage(text);
	return new Writer().message(1, inner).finish();
}

/** AgentConversationTurnStructure { user_message = 1, steps = 2 } */
function encodeAgentTurn(userBytes, stepBytes) {
	const writer = new Writer();
	if (userBytes.length > 0) writer.bytes(1, userBytes);
	for (const step of stepBytes) writer.bytes(2, step);
	return writer.finish();
}

/** ConversationTurnStructure { agent_conversation_turn = 1 } */
function encodeTurnStructure(turnBytes) {
	return new Writer().message(1, turnBytes).finish();
}

/** ModelDetails { model_id = 1, display_model_id = 3, display_name = 4 } */
function encodeModelDetails(modelId) {
	const writer = new Writer();
	writer.string(1, modelId);
	writer.string(3, modelId);
	writer.string(4, modelId);
	return writer.finish();
}

/**
 * ConversationHistoryImageContent { data = 1, mime_type = 2 }
 * wrapped as ConversationHistoryMessage.user.content[].image
 */
function encodeConversationHistoryImage({ data, mimeType }) {
	const image = new Writer().string(1, data);
	if (mimeType) image.string(2, mimeType);
	const content = new Writer().message(2, image.finish()).finish(); // UserContent.image
	const user = new Writer().message(1, content).finish(); // UserMessage.content
	return new Writer().message(1, user).finish(); // HistoryMessage.user
}

/** ConversationHistory { messages = 1 } with one history message per image. */
function encodeConversationHistory(images) {
	const writer = new Writer();
	for (const image of images) writer.message(1, encodeConversationHistoryImage(image));
	return writer.finish();
}

/** ConversationAction { user_message_action = 1 } → UserMessageAction { user_message = 1, conversation_history = 7 } */
function encodeUserMessageAction(userBytes, images = []) {
	const inner = new Writer().message(1, userBytes); // UserMessageAction.user_message
	if (images.length > 0) inner.message(7, encodeConversationHistory(images));
	return new Writer().message(1, inner.finish()).finish(); // ConversationAction
}

/** ConversationStateStructure — the durable conversation payload. */
function encodeConversationState({ rootPromptBlobIds, turns }) {
	const writer = new Writer();
	for (const id of rootPromptBlobIds) writer.bytes(1, id); // root_prompt_messages_json
	for (const turn of turns) writer.bytes(8, turn); // turns
	return writer.finish();
}

/** AgentRunRequest { conversation_state=1, action=2, model_details=3, conversation_id=5 } */
function encodeRunRequest({ conversationState, action, modelDetails, conversationId }) {
	const writer = new Writer();
	writer.message(1, conversationState);
	writer.message(2, action);
	writer.message(3, modelDetails);
	if (conversationId) writer.string(5, conversationId);
	return writer.finish();
}

/** AgentClientMessage { run_request = 1 } */
function encodeRunMessage(runRequestBytes) {
	return new Writer().message(1, runRequestBytes).finish();
}

/** AgentClientMessage { client_heartbeat = 7 } */
function encodeHeartbeat() {
	return new Writer().message(7, new Uint8Array(0)).finish();
}

/** KvClientMessage { id=1, get_blob_result=2 { blob_data=1 } } */
export function encodeGetBlobResult(id, blobData) {
	const inner = blobData === undefined ? new Uint8Array(0) : blobData;
	const result = new Writer().bytes(1, inner).finish(); // GetBlobResult
	const writer = new Writer();
	writer.varint(1, id);
	writer.message(2, result);
	return writer.finish();
}

/** AgentClientMessage { kv_client_message = 3 } */
export function encodeKvClientMessage(kvBytes) {
	return new Writer().message(3, kvBytes).finish();
}

/** KvClientMessage { id=1, set_blob_result=3 } — acknowledge a server blob write. */
export function encodeSetBlobResult(id) {
	const writer = new Writer();
	writer.varint(1, id);
	writer.message(3, new Uint8Array(0)); // set_blob_result (empty success)
	return writer.finish();
}

/** McpResult.success with one text content item. */
export function encodeMcpResult({ content, isError = false }) {
	return encodeMcpResultSuccess(String(content ?? ""), isError);
}

/** ExecClientMessage { id=1, exec_id=15, message=... } */
export function encodeExecClientMessage(id, execId, messageField, messageBytes) {
	const writer = new Writer();
	writer.varint(1, id);
	if (typeof execId === "string" && execId.length > 0) writer.string(15, execId);
	if (messageBytes !== undefined) writer.message(messageField, messageBytes);
	return writer.finish();
}

/** AgentClientMessage { exec_client_message = 2 } */
export function encodeExecClientMessageEnvelope(execBytes) {
	return new Writer().message(2, execBytes).finish();
}

/**
 * RequestContext fields disabled by disableBuiltinTools describe tools that
 * Cursor itself supplies. The live verification record lives in
 * docs/plans/2026-12-15-cursor-four-reforms-plan.md; false sends no flags.
 */
/** RequestContextResult { success=1 { request_context=1 } } with tools. */
export function encodeRequestContextResult(tools, disableBuiltinTools = DEFAULT_DISABLE_BUILTIN_TOOLS) {
	const context = new Writer();
	for (const tool of tools) context.message(7, tool); // RequestContext.tools
	if (disableBuiltinTools) {
		for (const field of DISABLED_BUILTIN_TOOL_FIELDS) context.varint(field, 0);
	}
	const success = new Writer().message(1, context.finish()).finish(); // RequestContextSuccess
	return new Writer().message(1, success).finish(); // RequestContextResult
}

/** McpToolDefinition { name=1, description=2, input_schema=3, provider_identifier=4, tool_name=5 } */
export function encodeMcpToolDefinition({ name, description, inputSchema, providerIdentifier, toolName }) {
	const writer = new Writer();
	writer.string(1, name);
	writer.string(2, description ?? "");
	writer.bytes(3, bytesOf(inputSchema));
	writer.string(4, providerIdentifier ?? "dsh-cursor-subscription");
	writer.string(5, toolName ?? name);
	return writer.finish();
}

/** McpTextContent { text = 1 } */
function encodeMcpTextContent(text) {
	return new Writer().string(1, text).finish();
}

/** McpToolResultContentItem { text = 1 } */
function encodeMcpToolResultContentItem(text) {
	return new Writer().message(1, encodeMcpTextContent(text)).finish();
}

/** McpSuccess { content=1, is_error=2 } */
function encodeMcpSuccess(text, isError) {
	const writer = new Writer();
	writer.message(1, encodeMcpToolResultContentItem(text));
	writer.varint(2, isError ? 1 : 0);
	return writer.finish();
}

/** McpResult { success=1 | error=2 } */
function encodeMcpResultSuccess(text, isError) {
	return new Writer().message(1, encodeMcpSuccess(text, isError)).finish();
}

function encodeMcpError(error) {
	return new Writer().message(2, new Writer().string(1, error).finish()).finish();
}

/** ReadResult { rejected=3 { path=1, reason=2 } } */
function encodeReadRejected(path, reason) {
	const rejected = new Writer().string(1, path ?? "").string(2, reason).finish();
	return new Writer().message(3, rejected).finish();
}

/** LsResult { rejected=3 { path=1, reason=2 } } */
function encodeLsRejected(path, reason) {
	const rejected = new Writer().string(1, path ?? "").string(2, reason).finish();
	return new Writer().message(3, rejected).finish();
}

/** GrepResult { error=2 { error=1 } } */
function encodeGrepError(error) {
	return new Writer().message(2, new Writer().string(1, error).finish()).finish();
}

/** WriteResult { rejected = 6 } (oneof: success=1, permission_denied=3, no_space=4, error=5, rejected=6) */
function encodeWriteRejected(path, reason) {
	const rejected = new Writer().string(1, path ?? "").string(2, reason).finish();
	return new Writer().message(6, rejected).finish();
}

/** DeleteResult { rejected = 6 } (oneof: success=1, file_not_found=2, not_file=3, permission_denied=4, file_busy=5, rejected=6) */
function encodeDeleteRejected(path, reason) {
	const rejected = new Writer().string(1, path ?? "").string(2, reason).finish();
	return new Writer().message(6, rejected).finish();
}

/** ShellRejected { command=1, working_directory=2, reason=3, is_readonly=4 } */
function encodeShellRejected(command, workingDirectory, reason) {
	const writer = new Writer();
	writer.string(1, command ?? "");
	writer.string(2, workingDirectory ?? "");
	writer.string(3, reason);
	writer.varint(4, 0);
	return writer.finish();
}

/** ShellResult { rejected = 4 } (oneof: success=1, failure=2, timeout=3, rejected=4) */
function encodeShellRejectedResult(command, workingDirectory, reason) {
	return new Writer().message(4, encodeShellRejected(command, workingDirectory, reason)).finish();
}

/**
 * ShellStream { rejected = 5 } — the reply type for `shellStreamArgs` execs
 * (streaming shell), carried by ExecClientMessage.shell_stream (field 14).
 */
function encodeShellStreamRejected(command, workingDirectory, reason) {
	return new Writer().message(5, encodeShellRejected(command, workingDirectory, reason)).finish();
}

/** BackgroundShellSpawnResult { rejected = 3 } (oneof: success=1, error=2, rejected=3, permission_denied=4) */
function encodeBackgroundShellRejectedResult(command, workingDirectory, reason) {
	return new Writer().message(3, encodeShellRejected(command, workingDirectory, reason)).finish();
}

/** FetchResult { error=2 { url=1, error=2 } } */
function encodeFetchError(url, error) {
	const inner = new Writer().string(1, url ?? "").string(2, error).finish();
	return new Writer().message(2, inner).finish();
}

/** WriteShellStdinResult { error=2 { error=1 } } */
function encodeWriteShellStdinError(error) {
	return new Writer().message(2, new Writer().string(1, error).finish()).finish();
}

/** DiagnosticsResult { success = 1 } — empty success keeps the exec well-formed. */
function encodeDiagnosticsResult() {
	return new Writer().message(1, new Uint8Array(0)).finish();
}

/**
 * McpStateExecResult { success=1 { servers=1* } | error=2 { error=1 } | rejected=3 { reason=1 } }
 *
 * Field 36 (`mcp_state_exec_args`) asks the client to refresh the MCP servers it
 * publishes. This adapter republishes DSH tools through `request_context`, so
 * the truthful answer is an empty success (zero servers) — not a rejection.
 * Returning `rejected` taught models that "MCP is broken" and they often ended
 * the step after a burst of mcpState probes instead of calling `pwsh`/`grep`.
 * An `McpError` on this field is also the wrong message type.
 */
function encodeMcpStateSuccess() {
	return new Writer().message(1, new Uint8Array(0)).finish();
}

/** Fixed reason for declining Cursor's built-in interaction tools. */
export const INTERACTION_REJECTION_REASON = "Built-in Cursor tool is unavailable here. Use the MCP tools provided by the client (for example web_fetch or web_search) instead.";

/** Oneof field labels of InteractionQuery, used only by the reader-visible progress line. */
const INTERACTION_VARIANT_LABELS = {
	2: "web search",
	3: "ask question",
	4: "switch mode",
	7: "create plan",
	8: "setup VM environment",
	9: "web fetch",
	10: "pull request management",
	11: "MCP auth",
	12: "generate image",
	13: "replace environment",
	14: "connect source control",
};

/** Rejected { reason=1 } */
const rejected = (reason) => new Writer().string(1, reason).finish();

/** AgentClientMessage { interaction_response=6 } */
export function encodeInteractionResponseEnvelope(bytes) {
	return new Writer().message(6, bytes).finish();
}

/**
 * Build one InteractionResponse for a Cursor interaction_query.
 * Unknown variants return undefined so the caller aborts instead of waiting.
 * @param {number} id InteractionQuery id to echo.
 * @param {number} variant Oneof field number from the query.
 * @param {string} [reason] Fixed rejection reason.
 * @returns {Uint8Array | undefined} Framed AgentClientMessage bytes.
 */
export function encodeInteractionRejection(id, variant, reason = INTERACTION_REJECTION_REASON) {
	const response = new Writer();
	response.varint(1, id);
	// InteractionResponse numbers each result variant with the same field number as the
	// query variant it answers, wrapping that variant's own response message (for example
	// WebFetchRequestResponse { rejected(2) { reason(1) } }). Dropping the inner wrapper
	// puts the rejection reason on field 1 (which is `approved` on *RequestResponse) and
	// makes Cursor cancel the run ("KV stream closed").
	let payload;
	switch (variant) {
		case 2:
		case 4:
		case 9:
		case 11:
		case 12:
		case 14:
			// *RequestResponse { rejected=2 { reason=1 } }
			payload = new Writer().message(2, rejected(reason)).finish();
			break;
		case 3: {
			// AskQuestionInteractionResponse { result=1 { rejected=3 { reason=1 } } }
			const askResult = new Writer().message(3, rejected(reason)).finish();
			payload = new Writer().message(1, askResult).finish();
			break;
		}
		case 7: {
			// CreatePlanRequestResponse { result=1 { error=2 { error=1 } } }
			const error = new Writer().string(1, reason).finish();
			const planResult = new Writer().message(2, error).finish();
			payload = new Writer().message(1, planResult).finish();
			break;
		}
		case 8:
			// SetupVmEnvironmentResult { success=1 {} }
			payload = new Writer().message(1, new Uint8Array(0)).finish();
			break;
		case 10:
			// PrManagementResult { rejected=3 { reason=1 } }
			payload = new Writer().message(3, rejected(reason)).finish();
			break;
		case 13: {
			// ReplaceEnvResult { failure=2 { error_message=1 } }
			const failure = new Writer().string(1, reason).finish();
			payload = new Writer().message(2, failure).finish();
			break;
		}
		default:
			return undefined;
	}
	response.message(variant, payload);
	return encodeInteractionResponseEnvelope(response.finish());
}

//#endregion

//#region protobuf message parsers (agent.v1 subset)
const decoder = new TextDecoder();

function readTag(reader) {
	if (reader.done) return undefined;
	const { field, wireType } = reader.tag();
	return { field, wireType };
}

/** AgentServerMessage { interaction_update=1, exec_server_message=2, kv_server_message=4, interaction_query=7, ... } */
export function decodeAgentServerMessage(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType !== 2) {
			reader.skip(wireType);
			continue;
		}
		const payload = reader.bytes();
		if (field === 1) return { case: "interactionUpdate", value: decodeInteractionUpdate(payload) };
		if (field === 2) return { case: "execServerMessage", value: decodeExecServerMessage(payload) };
		if (field === 3) return { case: "conversationCheckpointUpdate", value: payload };
		if (field === 4) return { case: "kvServerMessage", value: decodeKvServerMessage(payload) };
		if (field === 7) return { case: "interactionQuery", value: decodeInteractionQuery(payload) };
		// 5 = exec_server_control
	}
	return { case: "unknown", value: undefined };
}

/**
 * InteractionQuery { id=1, oneof query { web_search_request=2, ..., connect_scm=14 } }
 * @param {Uint8Array} bytes InteractionQuery message bytes.
 * @returns {{ id: number, variant: number | undefined }} Query id and the first length-delimited variant field.
 */
export function decodeInteractionQuery(bytes) {
	const reader = new Reader(bytes);
	let id = 0;
	let variant;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 0) {
			id = reader.varint();
		} else if (wireType === 2) {
			reader.bytes();
			if (variant === undefined && field !== 1) variant = field;
		} else {
			reader.skip(wireType);
		}
	}
	return { id, variant };
}

/** Field numbers inside one protobuf message; used to describe frames we do not decode. */
function messageFields(bytes) {
	const reader = new Reader(bytes);
	const fields = [];
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		fields.push(field);
		reader.skip(wireType);
	}
	return fields.join(",");
}

/** Field numbers of a nested message (`wanted` inside `bytes`). */
function nestedMessageFields(bytes, wanted) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType !== 2) {
			reader.skip(wireType);
			continue;
		}
		const payload = reader.bytes();
		if (field === wanted) return messageFields(payload);
	}
	return "";
}

/**
 * One-line description of a server frame for the stall trace. Undecoded
 * frames report their protobuf field numbers so a server message the adapter
 * ignores is still visible when a run goes silent.
 */
export function describeServerFrame(frame) {
	if ((frame.flags & CONNECT_END_STREAM_FLAG) !== 0) {
		return `endstream(${Buffer.from(frame.payload).toString("utf8").replace(/\s+/g, " ").slice(0, 60)})`;
	}
	try {
		const message = decodeAgentServerMessage(frame.payload);
		if (message.case === "interactionUpdate") {
			const update = message.value;
			if (update.type === "textDelta") return `text(${update.text.length})`;
			if (update.type === "thinkingDelta") return `thinking(${update.text.length})`;
			if (update.type === "tokenDelta") return `tokens(${update.tokens})`;
			if (update.type === "partialToolCall") return "partialToolCall";
			if (update.type === "unknown") {
				// Unknown interaction variants keep their field number and wire facts in
				// the trace instead of a bare `unknown`, so a silent run stays diagnosable.
				const field = update.field ?? nestedMessageFields(frame.payload, 1);
				if (field === 17) {
					// Field 17 is observed as a scalar-only update (state flag, byte count).
					const scalars = [];
					if (update.f1 !== undefined) scalars.push(`f1=${update.f1}`);
					if (update.f2 !== undefined) scalars.push(`f2=${update.f2}`);
					if (scalars.length > 0) return `interaction#17(${scalars.join(",")})`;
				}
				return update.rawLength === undefined ? `interaction#${field}` : `interaction#${field}(len=${update.rawLength})`;
			}
			return update.type;
		}
		if (message.case === "interactionQuery") {
			return `interactionQuery#${message.value.variant}(id=${message.value.id})`;
		}
		if (message.case === "conversationCheckpointUpdate") return `checkpoint(${message.value.length}B)`;
		if (message.case === "kvServerMessage") return `kv:${message.value.case}`;
		if (message.case === "execServerMessage") {
			const exec = message.value;
			return exec.case === "unknown"
				? `exec:unknown#${exec.field ?? "?"}[${(exec.seen ?? []).join(",")}]`
				: `exec:${exec.case}`;
		}
		return `message#${messageFields(frame.payload)}`;
	} catch (error) {
		return `undecodable(${(error instanceof Error ? error.message : String(error)).slice(0, 40)})`;
	}
}

/**
 * Prompt tokens Cursor reports for the conversation it is holding.
 *
 * `ConversationStateStructure.token_details.used_tokens` rides in every
 * `conversation_checkpoint_update`, so the run that resumes that checkpoint can
 * report the real prompt size. Without it the adapter reported a placeholder
 * zero, and the context gauge showed nothing however large the model's
 * conversation had grown.
 *
 * @param checkpoint Raw checkpoint bytes from the last update, if any.
 * @returns Used tokens, or undefined when the field is absent or unreadable.
 */
export function decodeCheckpointUsedTokens(checkpoint) {
	return decodeCheckpointTokenUsage(checkpoint)?.usedTokens;
}

/**
 * Prompt token usage Cursor reports in `ConversationStateStructure.token_details`
 * (checkpoint field 5): `f1` is the used prompt size and `f2` is the server-side
 * window limit for the model of that checkpoint.
 *
 * @param {Uint8Array | undefined} checkpoint Raw checkpoint bytes.
 * @returns {{ usedTokens?: number, contextWindow?: number }} Present, valid
 * positive integers only; each field is omitted when absent or not a positive
 * safe integer. An unreadable checkpoint yields an empty object.
 */
export function decodeCheckpointTokenUsage(checkpoint) {
	const usage = {};
	if (checkpoint === undefined) return usage;
	try {
		const reader = new Reader(checkpoint);
		scanCheckpoint: while (!reader.done) {
			const { field, wireType } = reader.tag();
			if (field === 5 && wireType === 2) {
				const details = new Reader(reader.bytes());
				while (!details.done) {
					const tag = details.tag();
					if ((tag.field === 1 || tag.field === 2) && tag.wireType === 0) {
						const value = details.varint();
						if (Number.isSafeInteger(value) && value > 0) {
							if (tag.field === 1 && usage.usedTokens === undefined) usage.usedTokens = value;
							if (tag.field === 2 && usage.contextWindow === undefined) usage.contextWindow = value;
						}
					} else {
						details.skip(tag.wireType);
					}
					if (usage.usedTokens !== undefined && usage.contextWindow !== undefined) break scanCheckpoint;
				}
				break scanCheckpoint;
			}
			reader.skip(wireType);
		}
	} catch {
		// A checkpoint this build cannot parse still resumes the conversation;
		// the usage figure stays unknown rather than failing the step.
	}
	return usage;
}

/** InteractionUpdate { text_delta=1, thinking_delta=4, token_delta=8, turn_ended=14, ... } */
/** Scalar fields safe to surface from an unknown interaction variant. */
const UNKNOWN_UPDATE_SCALAR_KEYS = Object.freeze({ 1: "f1", 2: "f2", 3: "f3" });

/**
 * Collect a bounded, text-free wire summary of one unknown InteractionUpdate
 * variant: varint scalars `f1`/`f2`/`f3` and the payload byte length. Other
 * wire types only advance the reader; strings and nested messages are never
 * surfaced.
 */
function summarizeUnknownInteractionUpdate(payload) {
	const summary = { rawLength: payload.length };
	try {
		const reader = new Reader(payload);
		while (!reader.done) {
			const { field, wireType } = reader.tag();
			if (wireType === 0) {
				const value = reader.varint();
				const key = UNKNOWN_UPDATE_SCALAR_KEYS[field] ?? (field <= 8 ? `f${field}` : undefined);
				if (key !== undefined && summary[key] === undefined) summary[key] = value;
				continue;
			}
			if (wireType === 2) {
				const nested = reader.bytes();
				if (Object.hasOwn(UNKNOWN_UPDATE_SCALAR_KEYS, field) && summary[UNKNOWN_UPDATE_SCALAR_KEYS[field]] === undefined) {
					summary[UNKNOWN_UPDATE_SCALAR_KEYS[field]] = nested.length;
				}
				continue;
			}
			reader.skip(wireType);
			break;
		}
	} catch {
		/* A malformed unknown variant still reports its field and raw length. */
	}
	return summary;
}

/** InteractionUpdate { text_delta=1, thinking_delta=4, token_delta=8, turn_ended=14, ... } */
export function decodeInteractionUpdate(bytes) {
	const reader = new Reader(bytes);
	let unknownField;
	let unknownPayload;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType !== 2) {
			if (unknownField === undefined) unknownField = field;
			reader.skip(wireType);
			continue;
		}
		const payload = reader.bytes();
		if (field === 1) return { type: "textDelta", text: decodeTextDelta(payload) }; // TextDeltaUpdate.text=1
		if (field === 4) return { type: "thinkingDelta", text: decodeTextDelta(payload) }; // ThinkingDeltaUpdate.text=1
		if (field === 5) return { type: "thinkingCompleted", durationMs: decodeThinkingDuration(payload) }; // ThinkingCompletedUpdate.thinking_duration_ms=1
		if (field === 8) return { type: "tokenDelta", tokens: decodeTokenDelta(payload) }; // TokenDeltaUpdate.tokens=1
		if (field === 14) return { type: "turnEnded" };
		if (field === 2) return { type: "toolCallStarted", ...decodeToolCallProgress(payload) };
		if (field === 3) return { type: "toolCallCompleted", ...decodeToolCallProgress(payload) };
		if (field === 7) return { type: "partialToolCall", ...decodePartialToolCall(payload) };
		if (field === 15) return { type: "toolCallDelta" };
		if (field === 13) return { type: "heartbeat" };
		// Observed server-only variants: 17 carries scalar fields (for example a
		// state flag and a byte count); 27 carries an opaque payload. Both stay
		// observational and are never answered or counted as content progress.
		if (field === 17 || field === 27) return { type: "unknown", field, ...summarizeUnknownInteractionUpdate(payload) };
		// others (summary*, step_*, user_message_appended, shell_output_delta) kept as a bounded summary
		if (unknownField === undefined) {
			unknownField = field;
			unknownPayload = payload;
		}
	}
	if (unknownField !== undefined) {
		return { type: "unknown", field: unknownField, ...(unknownPayload === undefined ? { rawLength: bytes.length } : summarizeUnknownInteractionUpdate(unknownPayload)) };
	}
	return { type: "unknown" };
}

/**
 * ToolCallStartedUpdate / ToolCallCompletedUpdate: call_id=1, tool_call=2.
 * ToolCall's oneof marks an MCP call at field 15 (mcp_tool_call); native tools
 * use the other fields and must not enter MCP bookkeeping.
 */
function decodeToolCallProgress(bytes) {
	const reader = new Reader(bytes);
	let callId = "";
	let isMcp = false;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) callId = reader.string();
		else if (field === 2 && wireType === 2) isMcp = toolCallIsMcp(reader.bytes());
		else reader.skip(wireType);
	}
	return { callId, isMcp };
}

function toolCallIsMcp(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 15 && wireType === 2) return true;
		reader.skip(wireType);
	}
	return false;
}

function decodeThinkingDuration(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 0) return reader.varint();
		reader.skip(wireType);
	}
	return 0;
}

function decodeTextDelta(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) return reader.string();
		reader.skip(wireType);
	}
	return "";
}

function decodeTokenDelta(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 0) return reader.varint();
		reader.skip(wireType);
	}
	return 0;
}

/** PartialToolCallUpdate { call_id=1, args_text_delta=3 } */
function decodePartialToolCall(bytes) {
	const reader = new Reader(bytes);
	let callId = "";
	let argsTextDelta = "";
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) callId = reader.string();
		else if (field === 3 && wireType === 2) argsTextDelta = reader.string();
		else reader.skip(wireType);
	}
	return { callId, argsTextDelta };
}

/** KvServerMessage { id=1, get_blob_args=2 { blob_id=1 } | set_blob_args=3 { blob_id=1, blob_data=2 } } */
export function decodeKvServerMessage(bytes) {
	const reader = new Reader(bytes);
	let id = 0;
	let blobId;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 0) id = reader.varint();
		else if (field === 2 && wireType === 2) blobId = decodeBlobId(reader.bytes());
		else if (field === 3 && wireType === 2) {
			return { id, case: "setBlobArgs", ...decodeSetBlobArgs(reader.bytes()) };
		} else reader.skip(wireType);
	}
	return blobId === undefined ? { id, case: "unknown" } : { id, case: "getBlobArgs", blobId };
}

/** SetBlobArgs { blob_id=1, blob_data=2 } */
function decodeSetBlobArgs(bytes) {
	const reader = new Reader(bytes);
	let blobId;
	let blobData;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) blobId = reader.bytes();
		else if (field === 2 && wireType === 2) blobData = reader.bytes();
		else reader.skip(wireType);
	}
	return { blobId, blobData };
}

function decodeBlobId(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) return reader.bytes();
		reader.skip(wireType);
	}
	return undefined;
}

/**
 * Field number of `ExecServerMessage.span_context`. It is a plain (non-oneof)
 * field, so a message carrying only ids, a span context, and an exec variant
 * this build does not know must not mistake it for the exec itself.
 */
const EXEC_SPAN_CONTEXT_FIELD = 19;

/**
 * Exec variants `agent.v1.ExecServerMessage` declares but this build does not
 * act on, read off the proto embedded in the Cursor 3.29 client
 * (`resources/app/extensions/cursor-agent-exec/dist/main.js`). They stay on the
 * generic rejection path; the table only lets a log line or a progress note
 * name a variant instead of printing a bare field number.
 *
 * `ExecClientMessage` numbers its results to match, with one exception:
 * `mini_swe_agent_bash_args` is field 52 on the server and its result is field
 * 55 on the client, so rejectionFor() remaps that pair.
 */
const UNHANDLED_EXEC_VARIANTS = new Map([
	[27, "executeHookArgs"],
	[28, "subagentArgs"],
	[29, "redactedReadArgs"],
	[30, "forceBackgroundShellArgs"],
	[31, "forceBackgroundSubagentArgs"],
	[37, "subagentAwaitArgs"],
	[38, "smartModeClassifierArgs"],
	[40, "canvasDiagnosticsArgs"],
	[41, "shellAllowlistPrecheckArgs"],
	[42, "mcpAllowlistPrecheckArgs"],
	[43, "webFetchAllowlistPrecheckArgs"],
	[44, "gitDiffRequest"],
	[52, "miniSweAgentBashArgs"],
	[53, "conversationSearchArgs"],
	[54, "agentStoreConflictArgs"],
]);

/**
 * Server field number -> client field number for the rejection reply. Only the
 * variants whose result field differs from the exec field need an entry.
 */
const EXEC_RESULT_FIELD_OVERRIDES = new Map([[52, 55]]);

/** ExecServerMessage { id=1, exec_id=15, request_context_args=10, mcp_args=11, ... } */
export function decodeExecServerMessage(bytes) {
	const reader = new Reader(bytes);
	let id = 0;
	let execId = "";
	// Kept for the trace and for rejectionFor(): a server exec this build does
	// not decode must still be answered, so its field number has to survive.
	// `seen` lists every top-level field of the message, because an unknown
	// exec can also carry non-oneof fields (ids, span context, tracing).
	let unknownField;
	const seen = [];
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		seen.push(field);
		if (field === 1 && wireType === 0) {
			id = reader.varint();
		} else if (field === 15 && wireType === 2) {
			execId = reader.string();
		} else if (wireType === 2) {
			const payload = reader.bytes();
			if (field === 10) return { id, execId, case: "requestContextArgs" };
			if (field === 11) return { id, execId, case: "mcpArgs", args: decodeMcpArgs(payload) };
			if (field === 2) return { id, execId, case: "shellArgs", path: decodeSinglePathArg(payload) };
			if (field === 3) return { id, execId, case: "writeArgs", path: decodeSinglePathArg(payload) };
			if (field === 4) return { id, execId, case: "deleteArgs", path: decodeSinglePathArg(payload) };
			if (field === 5) return { id, execId, case: "grepArgs" };
			if (field === 7) return { id, execId, case: "readArgs", path: decodeReadArgsPath(payload) };
			if (field === 8) return { id, execId, case: "lsArgs", path: decodeSinglePathArg(payload) };
			if (field === 9) return { id, execId, case: "diagnosticsArgs" };
			if (field === 14) return { id, execId, case: "shellStreamArgs", path: decodeSinglePathArg(payload) };
			if (field === 16) return { id, execId, case: "backgroundShellSpawnArgs" };
			if (field === 17) return { id, execId, case: "listMcpResourcesExecArgs" };
			if (field === 18) return { id, execId, case: "readMcpResourceExecArgs" };
			if (field === 20) return { id, execId, case: "fetchArgs", url: decodeFetchUrl(payload) };
			if (field === 21) return { id, execId, case: "recordScreenArgs" };
			if (field === 22) return { id, execId, case: "computerUseArgs" };
			if (field === 23) return { id, execId, case: "writeShellStdinArgs" };
			// `mcp_state_exec_args` (36): Cursor asks the client for the state of
			// the MCP servers it exposes. Decoded only so the reply can be a real
			// `McpStateExecResult` instead of a mismatched `McpError`.
			if (field === 36) return { id, execId, case: "mcpStateExecArgs" };
			if (field !== EXEC_SPAN_CONTEXT_FIELD && unknownField === undefined) unknownField = field;
		} else {
			reader.skip(wireType);
		}
	}
	return { id, execId, case: "unknown", field: unknownField, seen };
}

function decodeSinglePathArg(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) return reader.string();
		reader.skip(wireType);
	}
	return "";
}

function decodeReadArgsPath(bytes) {
	return decodeSinglePathArg(bytes);
}

function decodeFetchUrl(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) return reader.string();
		reader.skip(wireType);
	}
	return "";
}

/** McpArgs { name=1, args=2 (map<string,bytes>), tool_call_id=3, provider_identifier=4, tool_name=5 } */
export function decodeMcpArgs(bytes) {
	const reader = new Reader(bytes);
	let name = "";
	let toolCallId = "";
	let providerIdentifier = "";
	let toolName = "";
	const args = {};
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) name = reader.string();
		else if (field === 2 && wireType === 2) {
			const entry = new Reader(reader.bytes());
			let key = "";
			let value;
			while (!entry.done) {
				const tag = entry.tag();
				if (tag.field === 1 && tag.wireType === 2) key = entry.string();
				else if (tag.field === 2 && tag.wireType === 2) value = entry.bytes();
				else entry.skip(tag.wireType);
			}
			if (key) args[key] = value;
		} else if (field === 3 && wireType === 2) toolCallId = reader.string();
		else if (field === 4 && wireType === 2) providerIdentifier = reader.string();
		else if (field === 5 && wireType === 2) toolName = reader.string();
		else reader.skip(wireType);
	}
	return { name, toolCallId, providerIdentifier, toolName, args };
}

/** GetUsableModelsResponse { models = 1: repeated ModelDetails } */
export function decodeUsableModels(bytes) {
	const reader = new Reader(bytes);
	const models = [];
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) {
			const model = decodeModelDetails(reader.bytes());
			if (model?.id) models.push(model);
		} else {
			reader.skip(wireType);
		}
	}
	return models;
}

/** ModelDetails { model_id=1, display_model_id=3, display_name=4, display_name_short=5, aliases=6 } */
function decodeModelDetails(bytes) {
	const reader = new Reader(bytes);
	const model = { id: "", name: "" };
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType === 2) {
			if (field === 1) model.id = reader.string();
			else if (field === 3) model.displayModelId = reader.string();
			else if (field === 4) model.name = reader.string();
			else if (field === 5) model.displayNameShort = reader.string();
			else if (field === 6) reader.bytes(); // aliases
			else reader.bytes();
		} else {
			reader.skip(wireType);
		}
	}
	return model;
}
//#endregion

//#region Connect framing
/** Connect frame: [1-byte flags][4-byte big-endian length][payload]. */
export function frameEncode(payload, flags = 0) {
	const out = new Uint8Array(5 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint8(0, flags);
	view.setUint32(1, payload.length, false);
	out.set(payload, 5);
	return out;
}

export const CONNECT_END_STREAM_FLAG = 0b00000010;
export const CONNECT_COMPRESSED_FLAG = 0b00000001;

/** Upper bound for a decompressed Connect frame; guards against zip bombs. */
export const MAX_CONNECT_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * Incremental Connect frame parser fed by response chunks.
 * Yields { flags, payload } objects. Frames flagged compressed (bit 0) are
 * gzip-decompressed here so consumers only ever see plain payloads.
 */
export class ConnectFrameReader {
	constructor() {
		this.buffer = new Uint8Array(0);
		this.frames = [];
		this.waiters = [];
		this.ended = false;
		this.paused = false;
		this.error = undefined;
	}

	push(chunk) {
		const combined = new Uint8Array(this.buffer.length + chunk.length);
		combined.set(this.buffer);
		combined.set(chunk, this.buffer.length);
		this.buffer = combined;
		while (this.buffer.length >= 5) {
			const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, 5);
			const flags = view.getUint8(0);
			const length = view.getUint32(1, false);
			if (this.buffer.length < 5 + length) break;
			const payload = this.buffer.slice(5, 5 + length);
			this.buffer = this.buffer.slice(5 + length);
			let data = payload;
			if ((flags & CONNECT_COMPRESSED_FLAG) !== 0) {
				try {
					data = gunzipSync(Buffer.from(payload), { maxOutputLength: MAX_CONNECT_FRAME_BYTES });
				} catch (error) {
					this.fail(new Error("Cursor sent an unreadable compressed frame", { cause: error }));
					return;
				}
			}
			this.#enqueue({ flags: flags & ~CONNECT_COMPRESSED_FLAG, payload: data });
		}
	}

	#enqueue(frame) {
		if (this.waiters.length > 0) {
			const waiter = this.waiters.shift();
			waiter.resolve(frame);
			return;
		}
		this.frames.push(frame);
	}

	finish() {
		this.ended = true;
		for (const waiter of this.waiters.splice(0)) waiter.resolve(undefined);
	}

	/**
	 * Stop blocking for new frames without ending the stream: buffered frames
	 * are still returned, and `resume()` restores normal waiting. A Cursor run
	 * stays alive across DSH steps, so a reader that is paused to end one step
	 * must accept frames again when the next step continues the same run.
	 */
	pause() {
		this.paused = true;
		for (const waiter of this.waiters.splice(0)) waiter.resolve(undefined);
	}

	resume() {
		this.paused = false;
	}

	fail(error) {
		this.error = error;
		this.ended = true;
		for (const waiter of this.waiters.splice(0)) waiter.reject(error);
	}

	async next() {
		if (this.frames.length > 0) return this.frames.shift();
		if (this.paused) return undefined;
		if (this.ended) {
			if (this.error !== undefined) throw this.error;
			return undefined;
		}
		return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
	}
}
//#endregion

//#region agent transport
const AGENT_HEADERS = {
	"content-type": "application/connect+proto",
	"connect-protocol-version": "1",
	"connect-accept-encoding": "gzip",
	te: "trailers",
	"x-ghost-mode": "true",
	"x-cursor-client-version": CURSOR_CLIENT_VERSION,
	"x-cursor-client-type": "cli",
};

/**
 * One bidirectional agent run over HTTP/2. Writes Connect-framed
 * `AgentClientMessage`s and surfaces `AgentServerMessage`s through the frame
 * reader. Heartbeats keep the run alive.
 */
export class AgentRun {	constructor(accessToken, options = {}) {
		this.accessToken = accessToken;
		this.baseUrl = options.baseUrl ?? CURSOR_BASE_URL;
		this.session = undefined;
		this.frames = new ConnectFrameReader();
		this.responseStatus = undefined;
		this.responseContentType = undefined;
		this.trailers = {};
		this.finished = false;
		this.lastWriteError = undefined;
	}

	async start() {
		const url = new URL(CURSOR_RUN_PATH, this.baseUrl);
		const headers = {
			":method": "POST",
			":path": url.pathname,
			authorization: `Bearer ${this.accessToken}`,
			...AGENT_HEADERS,
		};
		this.responsePromise = new Promise((resolve, reject) => {
			this.resolveResponse = resolve;
			this.rejectResponse = reject;
		});
		// The original promise remains rejectable for waitForResponse(); this
		// observer only prevents a close-before-wait race from becoming unhandled.
		void this.responsePromise.catch(() => {});
		this.session = http2.connect(this.baseUrl);
		this.stream = this.session.request(headers);
		// NOTE: never call stream.setEncoding() here — Node's setEncoding(null)
		// still decodes binary frames as UTF-8, corrupting any non-UTF-8 byte
		// (e.g. blob ids) into U+FFFD replacement characters.
		this.stream.on("response", (headers) => {
			this.responseStatus = Number(headers[":status"]);
			this.responseContentType = typeof headers["content-type"] === "string" ? headers["content-type"] : undefined;
			this.#resolveResponse(this.responseStatus);
		});
		this.stream.on("data", (chunk) => this.frames.push(Buffer.from(chunk)));
		this.stream.on("trailers", (trailers) => {
			this.trailers = trailers;
		});
		this.stream.on("end", () => this.frames.finish());
		this.stream.on("close", () => {
			if (this.responseStatus === undefined) this.#rejectResponse(new Error("Cursor HTTP stream closed before response"));
		});
		this.stream.on("error", (error) => {
			this.#rejectResponse(error);
			this.frames.fail(error);
		});
		this.session.on("error", (error) => {
			this.#rejectResponse(error);
			this.frames.fail(error);
		});
	}

	#resolveResponse(status) {
		const resolve = this.resolveResponse;
		this.resolveResponse = undefined;
		this.rejectResponse = undefined;
		resolve?.(status);
	}

	#rejectResponse(error) {
		const reject = this.rejectResponse;
		this.resolveResponse = undefined;
		this.rejectResponse = undefined;
		reject?.(error);
	}

	waitForResponse(timeoutMs) {
		if (this.responsePromise === undefined) throw new Error("Cursor AgentRun has not started");
		if (timeoutMs === undefined) return this.responsePromise;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Cursor HTTP response timeout")), timeoutMs);
			timer.unref?.();
			this.responsePromise.then(resolve, reject).finally(() => clearTimeout(timer));
		});
	}

	write(payload) {
		if (this.finished || this.stream === undefined || this.stream.destroyed) return false;
		try {
			this.stream.write(Buffer.from(payload));
			this.lastWriteError = undefined;
			return true;
		} catch (error) {
			// Keep the transport code for callers that may retry a pre-response write.
			this.lastWriteError = error;
			return false;
		}
	}

	writeMessage(bytes) {
		return this.write(frameEncode(bytes));
	}

	startHeartbeat() {
		this.heartbeat = setInterval(() => {
			this.writeMessage(encodeHeartbeat());
		}, HEARTBEAT_INTERVAL_MS);
		this.heartbeat.unref?.();
	}

	/** Fail the run with a terminal error and tear down the connection. */
	abort(error) {
		if (this.finished) return;
		this.#rejectResponse(error);
		this.frames.fail(error);
		this.close();
	}

	close() {
		if (this.finished) return;
		this.#rejectResponse(new Error("Cursor AgentRun closed before response"));
		this.finished = true;
		if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
		if (!this.frames.ended) this.frames.finish();
		try {
			this.stream?.close();
		} catch {}
		// Force-destroy the session so no socket keeps the process alive after a
		// completed run; the agent response is fully consumed by then.
		try {
			this.session.destroy();
		} catch {}
	}
}
//#endregion

//#region conversation building
function sha256(bytes) {
	return createHash("sha256").update(bytes).digest();
}

function collectImageAttachments(options) {
	const refs = new Map();
	const visit = (blocks) => {
		for (const block of blocks ?? []) {
			if (block?.type === "image" && block.attachment !== undefined) refs.set(block.attachment.attachmentId, block.attachment);
			else if (block?.type === "tool-result") visit(block.content);
		}
	};
	// DSH 0.3 carries tool output as first-class role "tool" messages; older
	// histories nested tool-result blocks inside user messages. Visit both.
	for (const message of options.messages ?? []) {
		if (message?.role === "user" || message?.role === "tool") visit(message.content);
	}
	return [...refs.values()];
}

export async function prepareCursorImages(options, attachments) {
	const refs = collectImageAttachments(options);
	if (refs.length === 0) return [];
	if (attachments === undefined) throw new LlmError("Cursor image input requires the durable attachment service", "UNSUPPORTED_CONTENT");
	const stored = await Promise.all(refs.map((ref) => attachments.readImage(ref, options.signal)));
	return stored.map(({ ref, data }) => ({ data: Buffer.from(data).toString("base64"), mimeType: ref.mediaType }));
}

function flattenBlocks(content) {
	let text = "";
	for (const block of content ?? []) {
		if (block.type === "text") text += block.text;
		else if (block.type === "tool-result") {
			const callId = block.toolCallId ? ` for ${block.toolCallId}` : "";
			text += `\n[TOOL RESULT${callId}]\n${flattenBlocks(block.content)}`;
		}
	}
	return text;
}

/** Render one first-class tool-role message using the legacy result marker. */
function flattenToolMessage(message) {
	const callId = message?.toolCallId ?? message?.source?.callId;
	const suffix = callId ? ` for ${callId}` : "";
	return `\n[TOOL RESULT${suffix}]\n${flattenBlocks(message?.content)}`;
}

function renderAssistant(content) {
	let text = "";
	for (const block of content ?? []) {
		if (block.type === "text") text += block.text;
		else if (block.type === "tool-call") {
			text += `\n<tool_call id="${block.id}" name="${block.name}">${block.arguments}</tool_call>`;
		} else if (block.type === "reasoning") {
			text += `\n<thinking>${block.text}</thinking>`;
		}
	}
	return text.trim();
}

function sanitizeReplayedAssistantText(text) {
	let omitted = false;
	const sanitized = String(text ?? "").replace(/<tool_call\b[\s\S]*?<\/tool_call>/gi, () => {
		omitted = true;
		return "";
	}).replace(/<\/?invoke>|<\|eos\|>/gi, "").trim();
	if (!omitted) return sanitized;
	return `${sanitized}${sanitized ? "\n" : ""}[Previous textual tool-call markup omitted from replay.]`;
}

/**
 * How much of a replayed tool request to keep. Enough for the arguments that are
 * state — a plan (`todo_write`) is its list, and a repeated `grep` is avoided
 * only if the model can see what it already asked for — while a `write` of a
 * whole file stays bounded.
 */
const REPLAYED_CALL_CHARS = 600;

/** Replay assistant history without teaching models to imitate XML tool tags. */
function renderColdStartAssistant(content) {
	const parts = [];
	for (const block of content ?? []) {
		if (block.type === "text") {
			const text = sanitizeReplayedAssistantText(block.text);
			if (text) parts.push(text);
		} else if (block.type === "tool-call") {
			// The request's arguments are part of the history, not decoration: a
			// replay that keeps only the tool name leaves the model unable to
			// recall the plan it wrote or the search it already ran, and it
			// re-derives both — reworded, which is what plan churn looks like.
			const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? "");
			const shown = args.length > REPLAYED_CALL_CHARS ? `${args.slice(0, REPLAYED_CALL_CHARS)}…` : args;
			parts.push(`[Previous tool request: ${block.name}${shown.length > 0 ? ` ${shown}` : ""}]`);
		}
	}
	return parts.join("\n").trim();
}

function actionBoundary(messages) {
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].role === "assistant") return index + 1;
	}
	return 0;
}

/** Combine the current DSH turn's adjacent user/context messages into one action. */
function currentActionText(options) {
	const messages = options.messages ?? [];
	const boundary = actionBoundary(messages);
	const parts = [];
	for (let index = boundary; index < messages.length; index++) {
		const message = messages[index];
		if (message.role !== "user") continue;
		const text = flattenBlocks(message.content).trim();
		if (text.length > 0) parts.push(text);
	}
	if (parts.length > 0) return parts.join("\n\n");
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].role !== "user") continue;
		const text = flattenBlocks(messages[index].content).trim();
		if (text.length > 0) return text;
	}
	return "";
}

/**
 * Markers this harness leaves in a result when the sandbox refused the work.
 *
 * They call for different answers, and telling them apart matters: the
 * `SetNamedSecurityInfoW` failure is the ACL grant the confinement itself needs
 * and cannot get, so *no* narrower mode can start and only a mode without that
 * grant can run the call. `[sandbox: ... denied under <mode> mode]` is a
 * refusal from a sandbox that did start, where one step wider may well suffice.
 * Naming the narrowest mode first for the ACL failure is what turned a single
 * refusal into a retry loop: the model asked for `workspace-write` — the mode it
 * was already in — and failed the same way 101 times in one session.
 */
const SANDBOX_ACL_FAILURE = /SetNamedSecurityInfoW failed/i;
const SANDBOX_POLICY_DENIAL = /\[sandbox:[^\]]*denied/i;
/**
 * DSH's escalation rule, restated where the refusal lands.
 *
 * Every provider gets this rule — retry the denied call once with
 * `sandbox_permissions` and a justification, which raises an approval prompt —
 * but only the `pwsh` description spells it out, and the refusal result carries
 * nothing at all. A model that does not recall the rule from a tool description
 * reads the refusal as "this tool does not work here" and stops using it, which
 * is how a Cursor turn ends up saying local tools are unavailable instead of
 * asking the user for permission.
 */
const SANDBOX_ACL_HINT =
	"\n\n[cursor] The DSH sandbox cannot start in this workspace — its own ACL grant fails "
	+ "(`SetNamedSecurityInfoW`) — so no narrower mode can succeed. Retry this exact call once with "
	+ "sandbox_permissions=\"danger-full-access\" and a one-sentence justification; DSH then asks the user to "
	+ "approve it. Do not retry it in a narrower mode, and if the retry is refused, stop and report the refusal "
	+ "instead of trying again.";
const SANDBOX_POLICY_HINT =
	"\n\n[cursor] The DSH sandbox refused this call, and that is recoverable: retry this exact call once with "
	+ "sandbox_permissions set to the narrowest wider mode that suffices (workspace-write, or danger-full-access "
	+ "when that is not enough) plus a one-sentence justification. DSH then asks the user to approve it. If the "
	+ "retry is refused as well, stop and report it instead of trying another mode.";

/** Whether one result is the harness refusing, rather than the tool failing. */
function isSandboxRefusal(content) {
	return SANDBOX_ACL_FAILURE.test(content) || SANDBOX_POLICY_DENIAL.test(content);
}

/**
 * Result text as the model should read it: a sandbox refusal gains the rule that
 * turns it back into a request the user can approve.
 * @param content Result text on its way to the model.
 * @returns The text, with the escalation rule a refusal calls for appended.
 */
function withSandboxHint(content) {
	if (content.includes("sandbox_permissions")) return content;
	if (SANDBOX_ACL_FAILURE.test(content)) return `${content}${SANDBOX_ACL_HINT}`;
	if (SANDBOX_POLICY_DENIAL.test(content)) return `${content}${SANDBOX_POLICY_HINT}`;
	return content;
}

/**
 * Cursor MCP `tool_call_id` sometimes arrives as two ids joined by a newline
 * (`call-…\nfc_…`). That string is fine while the Cursor bridge is live, but
 * Anthropic-compatible providers (DeepSeek included) split it into two
 * `tool_use` ids and then reject the history for missing `tool_result`s — which
 * is exactly what breaks a session after switching away from Cursor mid-chat.
 * Collapse every whitespace run so one physical call stays one id everywhere.
 * @param id Raw tool-call id from Cursor or from DSH history.
 * @returns A single-line id, or the original value when it needs no change.
 */
export function normalizeToolCallId(id) {
	if (typeof id !== "string" || id.length === 0) return id;
	return /\s/.test(id) ? id.replace(/\s+/g, "_") : id;
}

/** True when any tool-call / tool-result id in the history still carries whitespace. */
export function messagesHaveDirtyToolCallIds(messages) {
	for (const message of messages ?? []) {
		if (typeof message?.toolCallId === "string" && /\s/.test(message.toolCallId)) return true;
		if (typeof message?.source?.callId === "string" && /\s/.test(message.source.callId)) return true;
		for (const block of message?.content ?? []) {
			if (block?.type === "tool-call" && typeof block.id === "string" && /\s/.test(block.id)) return true;
			if (block?.type === "tool-result" && typeof block.toolCallId === "string" && /\s/.test(block.toolCallId)) return true;
		}
	}
	return false;
}

/**
 * Rewrite every tool-call / tool-result id in one request's messages so a later
 * Anthropic-compatible provider sees matching pairs. Call and result share the
 * same normalizer, so pairing is preserved.
 * @param messages DSH message history.
 * @returns The same array when nothing needed cleaning, otherwise a shallow copy.
 */
export function sanitizeToolCallIdsInMessages(messages) {
	if (!Array.isArray(messages) || !messagesHaveDirtyToolCallIds(messages)) return messages;
	return messages.map((message) => {
		let changed = false;
		let source = message.source;
		if (source && typeof source.callId === "string" && /\s/.test(source.callId)) {
			source = { ...source, callId: normalizeToolCallId(source.callId) };
			changed = true;
		}
		let toolCallId = message.toolCallId;
		if (typeof toolCallId === "string" && /\s/.test(toolCallId)) {
			toolCallId = normalizeToolCallId(toolCallId);
			changed = true;
		}
		let content = message.content;
		if (Array.isArray(content)) {
			const next = content.map((block) => {
				if (block?.type === "tool-call" && typeof block.id === "string" && /\s/.test(block.id)) {
					changed = true;
					return { ...block, id: normalizeToolCallId(block.id) };
				}
				if (block?.type === "tool-result" && typeof block.toolCallId === "string" && /\s/.test(block.toolCallId)) {
					changed = true;
					return { ...block, toolCallId: normalizeToolCallId(block.toolCallId) };
				}
				return block;
			});
			if (changed) content = next;
		}
		if (!changed) return message;
		return {
			...message,
			...(source !== message.source ? { source } : {}),
			...(toolCallId !== message.toolCallId ? { toolCallId } : {}),
			...(content !== message.content ? { content } : {}),
		};
	});
}

/** Stamped on a request whose tool-call ids were already cleaned, so the hook cannot loop. */
const TOOL_IDS_SANITIZED = Symbol.for("dsh-cursor-subscription.tool-ids-sanitized");
const sanitizedRequests = new WeakSet();

/**
 * Clean dual Cursor tool-call ids out of every provider's request history.
 *
 * Emitting a sanitized id from the Cursor adapter covers new calls; this hook
 * covers history that was written before the fix, so switching the same session
 * onto DeepSeek (or any Anthropic-shaped route) does not revive the orphaned
 * `tool_use` rejection.
 * @param ctx Host plugin context with `llm` and `on`.
 */
export function installToolCallIdSanitizer(ctx) {
	ctx.on("llm/stream", (options, next) => {
		if (options?.[TOOL_IDS_SANITIZED] === true || sanitizedRequests.has(options)) return next();
		const messages = sanitizeToolCallIdsInMessages(options?.messages);
		if (messages === options?.messages) return next();
		const llm = ctx.get("llm");
		if (llm === undefined) return next();
		ctx.logger?.info?.(
			"cursor-subscription: normalized whitespace in tool-call ids before dispatching to "
			+ `${options?.provider ?? "(unknown)"}/${options?.model ?? "(unknown)"}`,
		);
		const rebuilt = { ...options, messages, [TOOL_IDS_SANITIZED]: true };
		sanitizedRequests.add(rebuilt);
		return (async function* sanitizedRequest() {
			yield* llm.stream(isAgentLoopRequest(options) ? markAgentLoopRequest(rebuilt) : rebuilt);
		})();
	});
}

/**
 * Extract only the current DSH turn's tool-result blocks for resuming a live
 * Cursor exec bridge. The turn starts after the last assistant message.
 */
function collectToolResults(options, boundary = actionBoundary(options.messages ?? [])) {
	const results = [];
	const record = (toolCallId, rawContent, isError) => {
		const content = rawContent.trim();
		const sandboxDenied = isSandboxRefusal(content);
		results.push({
			toolCallId: normalizeToolCallId(toolCallId ?? undefined),
			content: withSandboxHint(content),
			isError: isError === true,
			sandboxDenied,
		});
	};
	const messages = options.messages ?? [];
	for (let index = boundary; index < messages.length; index++) {
		const message = messages[index];
		// DSH 0.3 sends each result as its own role "tool" message. Older
		// histories nested a tool-result block inside a user message.
		if (message?.role === "tool") {
			record(message.toolCallId ?? message.source?.callId, flattenBlocks(message.content), message.isError === true);
			continue;
		}
		for (const block of message.content ?? []) {
			if (block.type !== "tool-result") continue;
			record(block.toolCallId ?? message.source?.callId, flattenBlocks(block.content), block.isError === true);
		}
	}
	return results;
}

const COMPLETE_SYSTEM_REMINDER = /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/gi;

/**
 * True when the user sent a real instruction after the last assistant message.
 * User-role tool results and complete DSH system-reminder blocks do not count.
 */
function hasUserInterruptionAfterBoundary(options) {
	const messages = options.messages ?? [];
	const boundary = actionBoundary(messages);
	for (let index = boundary; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role !== "user") continue;
		if (typeof message.content === "string") {
			if (message.content.replace(COMPLETE_SYSTEM_REMINDER, "").trim().length > 0) return true;
			continue;
		}
		for (const block of message.content ?? []) {
			if (block?.type === "tool-result") continue;
			if (block?.type === "text" && typeof block.text === "string") {
				if (block.text.replace(COMPLETE_SYSTEM_REMINDER, "").trim().length > 0) return true;
				continue;
			}
			return true;
		}
	}
	return false;
}

/**
 * The compaction DSH applied to the history carried by one request, if any.
 *
 * DSH frees context by replacing a span of the conversation with a summary and
 * marking that message `source.kind = "compact-checkpoint"` with the id of the
 * compaction. The adapter compares that id with the one its persisted Cursor
 * conversation was built from: equal means the checkpoint still describes the
 * history DSH is sending, a new id means DSH has rewritten it.
 *
 * @param options The DSH request whose message history is being sent.
 * @returns The newest compaction id in the history, or undefined when it has none.
 */
function compactionIdOf(options) {
	let id;
	for (const message of options.messages ?? []) {
		if (message.source?.kind !== "compact-checkpoint") continue;
		id = message.source.compactionId ?? "compact-checkpoint";
	}
	return id;
}

function decodeXmlText(value) {
	return String(value ?? "")
		.replace(/&quot;/gi, '"')
		.replace(/&apos;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&");
}

function parseTagAttributes(source) {
	const attributes = {};
	const pattern = /([A-Za-z_][\w-]*)\s*=\s*"([\s\S]*?)"/g;
	for (let match; (match = pattern.exec(source)) !== null;) attributes[match[1]] = decodeXmlText(match[2]);
	return attributes;
}

function resolveTextTool(candidate, tools) {
	const available = tools ?? [];
	const normalized = String(candidate ?? "").toLowerCase();
	let tool = available.find((entry) => {
		const name = String(entry.name).toLowerCase();
		return normalized === name || normalized.endsWith(`_${name}`);
	});
	if (tool !== undefined) return tool;
	const aliases = {
		shell: ["pwsh", "bash"],
		read: ["read"],
		glob: ["glob"],
		grep: ["grep"],
		write: ["write"],
		edit: ["edit"],
	};
	for (const name of aliases[normalized] ?? []) {
		tool = available.find((entry) => String(entry.name).toLowerCase() === name);
		if (tool !== undefined) return tool;
	}
	return undefined;
}

/**
 * DSH's `pwsh` / `bash` require a non-empty `description`. Cursor models
 * (especially after the suite's Composer Fast downgrade) often omit it and the
 * call dies as `INVALID_ARGS` before any command runs. Prefer a short clip of
 * the command so the audit trail stays useful; fall back to a generic label.
 * @param args Tool arguments after alias remapping.
 * @returns A non-empty description string.
 */
function defaultShellDescription(args) {
	const command = typeof args.command === "string" ? args.command.trim() : "";
	if (command.length === 0) return "run shell command";
	const oneLine = command.replace(/\s+/g, " ");
	return oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine;
}

function normalizeTextToolArguments(tool, raw) {
	const args = { ...raw };
	if (tool.name === "read" && args.file_path === undefined && args.path !== undefined) {
		args.file_path = args.path;
		delete args.path;
	}
	if (tool.name === "glob") {
		if (args.pattern === undefined && args.glob_pattern !== undefined) args.pattern = args.glob_pattern;
		if (args.path === undefined && args.target_directory !== undefined) args.path = args.target_directory;
		delete args.glob_pattern;
		delete args.target_directory;
	}
	if ((tool.name === "pwsh" || tool.name === "bash") && (typeof args.description !== "string" || args.description.trim() === "")) {
		args.description = defaultShellDescription(args);
	}
	for (const [key, value] of Object.entries(args)) {
		const type = tool.parameters?.properties?.[key]?.type;
		if ((type === "number" || type === "integer") && typeof value === "string" && value.trim() !== "") {
			const number = Number(value);
			if (Number.isFinite(number)) args[key] = number;
		} else if (type === "boolean" && typeof value === "string") {
			if (value.toLowerCase() === "true") args[key] = true;
			else if (value.toLowerCase() === "false") args[key] = false;
		} else if ((type === "object" || type === "array") && typeof value === "string") {
			try { args[key] = JSON.parse(value); } catch {}
		}
	}
	return args;
}

/**
 * Recover Cursor models that print tool-call XML as text instead of emitting
 * an execServerMessage.mcpArgs frame. This is a fallback for contaminated or
 * compacted conversations; protocol-native MCP calls remain the primary path.
 */
export function parseTextToolCalls(text, tools) {
	const calls = [];
	const pattern = /<tool_call\b([^>]*)>([\s\S]*?)<\/tool_call>/gi;
	for (let match; (match = pattern.exec(String(text ?? ""))) !== null;) {
		const attributes = parseTagAttributes(match[1]);
		const tool = resolveTextTool(attributes.name ?? attributes.id, tools);
		if (tool === undefined) continue;
		const rawArgs = {};
		const parameterPattern = /<parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/parameter>/gi;
		for (let parameter; (parameter = parameterPattern.exec(match[2])) !== null;) {
			rawArgs[parameter[1]] = decodeXmlText(parameter[2].trim());
		}
		for (const [key, value] of Object.entries(attributes)) {
			if (key !== "id" && key !== "name") rawArgs[key] = value;
		}
		if (Object.keys(rawArgs).length === 0) {
			const body = decodeXmlText(match[2]).trim();
			if (body.startsWith("{")) {
				try { Object.assign(rawArgs, JSON.parse(body)); } catch {}
			}
		}
		calls.push({
			id: `text-tool-${crypto.randomUUID()}`,
			name: tool.name,
			arguments: JSON.stringify(normalizeTextToolArguments(tool, rawArgs)),
		});
	}
	return calls;
}

function coldStartLabel(message) {
	if (message.role === "assistant") return "ASSISTANT";
	if (message.role === "tool") return "TOOL RESULT";
	if ((message.content ?? []).some((block) => block.type === "tool-result")) return "TOOL RESULT";
	if (message.source?.kind === "plugin") return "RUNTIME CONTEXT";
	return "USER";
}

/**
 * Collect the system instructions DSH sent with a request: `options.system`
 * followed by every `role: "system"` message, joined by newlines and trimmed.
 * This is the single extraction shared by the cold-start prefix, its change
 * hash and the initial conversation state.
 * @param options DSH GenerateOptions-like request.
 * @returns {string} Trimmed system text, empty when the request has none.
 */
export function extractSystemText(options) {
	const parts = [typeof options?.system === "string" ? options.system : ""];
	for (const message of options?.messages ?? []) {
		if (message?.role === "system") parts.push(flattenBlocks(message.content));
	}
	return parts.filter((part) => part.length > 0).join("\n").trim();
}

/**
 * Fingerprint of the system instructions used to detect a changed prompt for
 * one session; empty instructions hash to the empty string so sessions created
 * without a system prompt keep their cached conversation.
 * @param {string} systemText Trimmed text from {@link extractSystemText}.
 * @returns {string} Hex SHA-256, or "" when there are no instructions.
 */
export function systemHashOf(systemText) {
	return systemText.length > 0 ? createHash("sha256").update(systemText, "utf8").digest("hex") : "";
}

/**
 * Build the cold-start action: optional `<dsh_system_instructions>` block first,
 * then the rehydrated DSH transcript. Current Cursor servers drop client root
 * prompt blobs, so the system instructions travel as a fixed prefix of the
 * first user action. Hot turns with a checkpoint never call this.
 * @param options DSH request.
 * @returns {string} Action text sent with a cold-start run.
 */
export function coldStartActionText(options) {
	const systemText = extractSystemText(options);
	const entries = [];
	for (const message of options.messages ?? []) {
		if (message.role === "system") continue;
		const rendered = message.role === "assistant"
			? renderColdStartAssistant(message.content)
			: message.role === "tool" ? flattenToolMessage(message) : flattenBlocks(message.content);
		const text = withSandboxHint(rendered.trim());
		if (text.length === 0) continue;
		entries.push({ label: coldStartLabel(message), text });
	}
	let body;
	if (entries.length === 0) body = "";
	else if (entries.length === 1 && entries[0].label === "USER") body = entries[0].text;
	else {
		body = [
			"Continue the DSH conversation below. Treat entries according to their labels. Respond to the final USER request; RUNTIME CONTEXT and TOOL RESULT entries provide context only.",
			...entries.map((entry) => `[${entry.label}]\n${entry.text}`),
		].join("\n\n");
	}
	if (systemText.length === 0) return body;
	const block = `<dsh_system_instructions>\n${systemText}\n</dsh_system_instructions>`;
	return body.length > 0 ? `${block}\n\n${body}` : block;
}

/**
 * Build a fresh state with root prompt blobs only. Current Cursor servers reject
 * hand-encoded field-8 turns, so cold starts carry textual history in the action.
 */
export function buildInitialConversationState(options) {
	const systemText = extractSystemText(options);
	const blobStore = new Map();
	const rootPromptBlobIds = [];
	if (systemText.length > 0) {
		const payload = textEncoder.encode(JSON.stringify({ role: "system", content: systemText }));
		const id = sha256(payload);
		blobStore.set(Buffer.from(id).toString("hex"), payload);
		rootPromptBlobIds.push(id);
	}
	return {
		conversationState: encodeConversationState({ rootPromptBlobIds, turns: [], systemText }),
		blobStore,
		systemText,
	};
}

/**
 * Fold DSH history into Cursor's turn-based conversation state.
 *
 * The last user message becomes the new `ConversationAction`; everything
 * before it is the durable turn history. Tool results are rendered as user
 * messages so a follow-up run after DSH executes a tool carries the result
 * back to the model. The system prompt travels as a blob referenced by
 * `rootPromptMessagesJson`; the server fetches it through the KV handshake.
 */
export function buildConversationState(options) {
	const systemParts = [options.system ?? ""];
	const turns = [];
	let currentUser = null;
	let currentSteps = [];

	const flushTurn = () => {
		if (currentUser !== null) {
			const userBytes = encodeUserMessage({ text: currentUser, messageId: randomUUID() });
			const turnBytes = encodeAgentTurn(userBytes, currentSteps);
			turns.push(encodeTurnStructure(turnBytes));
		}
		currentUser = null;
		currentSteps = [];
	};

	for (const message of options.messages ?? []) {
		if (message.role === "system") {
			systemParts.push(flattenBlocks(message.content));
			continue;
		}
		if (message.role === "user") {
			flushTurn();
			currentUser = flattenBlocks(message.content);
			continue;
		}
		if (message.role === "tool") {
			flushTurn();
			currentUser = flattenToolMessage(message);
			continue;
		}
		if (message.role === "assistant") {
			const text = renderAssistant(message.content);
			if (currentUser === null) currentUser = ""; // assistant-first history: implicit turn
			if (text.length > 0) currentSteps.push(encodeAssistantStep(text));
		}
	}

	// The final pending user message is the action, not part of history.
	let actionText = "";
	if (currentUser !== null) {
		actionText = currentUser;
	}
	currentUser = null;
	currentSteps = [];

	const systemText = systemParts.filter((part) => part.length > 0).join("\n").trim();
	const blobStore = new Map();
	const rootPromptBlobIds = [];
	if (systemText.length > 0) {
		const payload = textEncoder.encode(JSON.stringify({ role: "system", content: systemText }));
		const id = sha256(payload);
		blobStore.set(Buffer.from(id).toString("hex"), payload);
		rootPromptBlobIds.push(id);
	}

	const conversationState = encodeConversationState({ rootPromptBlobIds, turns, systemText });
	const userBytes = encodeUserMessage({ text: actionText, messageId: randomUUID() });
	const action = encodeUserMessageAction(userBytes);
	return { conversationState, action, blobStore, systemText };
}

/**
 * Build the full `AgentClientMessage` payload for one run.
 *
 * When a persisted checkpoint for this conversation exists (captured from a
 * previous run's `conversation_checkpoint_update`), it becomes the
 * conversation state and its referenced blobs are served from the persisted
 * blob store. Otherwise the state is built from the DSH message history.
 */
export function buildRunPayload(options, modelId, persisted, images = []) {
	let conversationState;
	let blobStore;
	let actionText;
	let conversationId;
	if (persisted?.checkpoint !== undefined) {
		// The checkpoint already encodes prior turns. DSH may append both the
		// human request and a runtime-context user message, so combine the whole
		// trailing user group rather than selecting only the final message.
		conversationState = persisted.checkpoint;
		blobStore = persisted.blobs ?? new Map();
		actionText = currentActionText(options);
		// A hot turn keeps the session's conversation id so the server routes it
		// to the same cached conversation replica.
		if (typeof persisted.conversationId === "string" && persisted.conversationId.length > 0) {
			conversationId = persisted.conversationId;
		}
	} else {
		// On first use or after a DSH restart there is no server checkpoint. Never
		// hand-encode field-8 turns: current Cursor servers treat them as blob ids.
		const built = buildInitialConversationState(options);
		conversationState = built.conversationState;
		blobStore = built.blobStore;
		actionText = coldStartActionText(options);
	}
	if (conversationId === undefined) {
		// New sessions, rebuilt conversations and stateless calls get a fresh id;
		// a session-bound state remembers it for its later hot turns.
		conversationId = randomUUID();
		if (persisted !== null && typeof persisted === "object") persisted.conversationId = conversationId;
	}
	// Keep the per-action message id random: it is not part of the conversation identity.
	const userBytes = encodeUserMessage({ text: actionText, messageId: randomUUID() });
	const action = encodeUserMessageAction(userBytes, images);
	const modelDetails = encodeModelDetails(modelId);
	const runRequest = encodeRunRequest({
		conversationState,
		action,
		modelDetails,
		conversationId,
	});
	return { payload: encodeRunMessage(runRequest), blobStore, conversationId };
}

//#endregion

//#region models discovery
/**
 * Fetch usable models from Cursor's unary `GetUsableModels` endpoint.
 * The request body is the raw (unframed) empty protobuf message.
 */
export async function fetchUsableModels(accessToken, options = {}) {
	const fetchImpl = options.fetch ?? nativeFetch;
	const response = await fetchImpl(`${CURSOR_BASE_URL}${CURSOR_MODELS_PATH}`, {
		method: "POST",
		redirect: "error",
		headers: {
			"content-type": "application/proto",
			authorization: `Bearer ${accessToken}`,
			"x-ghost-mode": "true",
			"x-cursor-client-version": CURSOR_CLIENT_VERSION,
			"x-cursor-client-type": "cli",
			"user-agent": "dsh-cursor-subscription/0.1.0",
		},
		body: new Uint8Array(0),
		signal: options.signal,
	});
	if (!response.ok) throw new Error(`Cursor model discovery failed (HTTP ${response.status})`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.length === 0) throw new Error("Cursor model discovery returned an empty response");
	// The body may be raw protobuf or Connect-framed; try both.
	const models = decodeUsableModels(bytes);
	if (models.length > 0) return models;
	const frameReader = new ConnectFrameReader();
	frameReader.push(bytes);
	frameReader.finish();
	const framed = [];
	for (;;) {
		const frame = await frameReader.next();
		if (frame === undefined) break;
		if ((frame.flags & CONNECT_END_STREAM_FLAG) !== 0) break;
		framed.push(...decodeUsableModels(frame.payload));
	}
	return framed;
}
//#endregion

//#region usage
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Extract the legacy request bucket from the `/api/usage` model map. Cursor's
 * dashboard hardcodes the `"gpt-4"` entry for the legacy quota; when absent we
 * fall back to the quota-bearing bucket with the largest limit.
 */
export function parseLegacyBucket(json) {
	if (!record(json)) return undefined;
	const gpt4 = json["gpt-4"];
	if (record(gpt4) && typeof gpt4.numRequests === "number") {
		return { numRequests: gpt4.numRequests, maxRequestUsage: gpt4.maxRequestUsage };
	}
	let best;
	let bestLimit = 0;
	for (const value of Object.values(json)) {
		if (record(value) && typeof value.numRequests === "number") {
			const limit = typeof value.maxRequestUsage === "number" ? value.maxRequestUsage : 0;
			if (limit > bestLimit) {
				bestLimit = limit;
				best = { numRequests: value.numRequests, maxRequestUsage: value.maxRequestUsage };
			}
		}
	}
	return best;
}

/** Cursor converts included on-plan spend (cents) to requests at ~4 cents each. */
export function getRequestCountFromSpendCents(cents) {
	return typeof cents === "number" && cents > 0 ? Math.ceil(cents / 4) : 0;
}

/**
 * Compute included-request usage the way Cursor's dashboard does:
 * `used = team ? ceil(spendCents/4) : legacy.numRequests`,
 * `limit = team ? 500 * requestQuotaPerSeat : legacy.maxRequestUsage`.
 */
export function computeIncludedRequests({ legacy, isTeam, planUsedCents, requestQuotaPerSeat }) {
	const usedFromSpend =
		typeof planUsedCents === "number" && planUsedCents > 0 ? getRequestCountFromSpendCents(planUsedCents) : undefined;
	const used = isTeam ? usedFromSpend ?? legacy?.numRequests : legacy?.numRequests;
	const limit = isTeam && typeof requestQuotaPerSeat === "number" ? 500 * requestQuotaPerSeat : legacy?.maxRequestUsage;
	if (typeof used !== "number" || typeof limit !== "number" || limit <= 0) return undefined;
	return {
		used,
		limit,
		remaining: Math.max(0, limit - used),
		pct: Math.round((used / limit) * 1000) / 10,
	};
}

function centsToDollars(cents) {
	return typeof cents === "number" && Number.isFinite(cents) ? Math.round((cents / 100) * 100) / 100 : undefined;
}

function asFiniteNumber(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		if (Number.isFinite(n)) return n;
	}
	return undefined;
}

function firstFinite(...values) {
	for (const value of values) {
		const n = asFiniteNumber(value);
		if (n !== undefined) return n;
	}
	return undefined;
}

function percentFromUsageMessage(message) {
	if (typeof message !== "string") return undefined;
	const match = message.match(/(\d+(?:\.\d+)?)\s*%/);
	return match ? asFiniteNumber(match[1]) : undefined;
}

/** Project `/api/usage-summary` into browser-safe usage facts. */
export function parseUsageSummary(json) {
	if (!record(json)) return {};
	const out = {};
	if (typeof json.membershipType === "string") out.membershipType = json.membershipType;
	if (typeof json.isUnlimited === "boolean") out.isUnlimited = json.isUnlimited;
	if (typeof json.billingCycleStart === "string") out.billingCycleStart = json.billingCycleStart;
	if (typeof json.billingCycleEnd === "string") out.billingCycleEnd = json.billingCycleEnd;
	if (json.limitType === "team") out.isTeam = true;
	const individualPlan = record(json.individualUsage?.plan) ? json.individualUsage.plan : undefined;
	const teamPlan = record(json.teamUsage?.plan) ? json.teamUsage.plan : undefined;
	if (individualPlan !== undefined || teamPlan !== undefined) {
		const used = firstFinite(individualPlan?.used, teamPlan?.used);
		const limit = firstFinite(individualPlan?.limit, teamPlan?.limit);
		const totalPercentUsed = firstFinite(individualPlan?.totalPercentUsed, teamPlan?.totalPercentUsed);
		const autoPercentUsed = firstFinite(individualPlan?.autoPercentUsed, teamPlan?.autoPercentUsed);
		let apiPercentUsed = firstFinite(individualPlan?.apiPercentUsed, teamPlan?.apiPercentUsed);
		if (apiPercentUsed === undefined) {
			apiPercentUsed = percentFromUsageMessage(json.namedModelSelectedDisplayMessage);
		}
		if (used !== undefined) out.planUsedCents = used;
		if (limit !== undefined) out.planLimitCents = limit;
		if (totalPercentUsed !== undefined) out.totalPercentUsed = totalPercentUsed;
		if (autoPercentUsed !== undefined) out.autoPercentUsed = autoPercentUsed;
		if (apiPercentUsed !== undefined) out.apiPercentUsed = apiPercentUsed;
	}
	const onDemand = json.individualUsage?.onDemand;
	if (record(onDemand)) {
		const usedDollars = centsToDollars(onDemand.used);
		const limitDollars = centsToDollars(onDemand.limit);
		const remainingDollars = centsToDollars(onDemand.remaining);
		if (usedDollars !== undefined || limitDollars !== undefined) {
			out.individualOnDemand = {
				...usedDollars === undefined ? {} : { usedDollars },
				...limitDollars === undefined ? {} : { limitDollars },
				...remainingDollars === undefined ? {} : { remainingDollars },
			};
		}
	}
	const teamOnDemand = json.teamUsage?.onDemand;
	if (record(teamOnDemand)) {
		const usedDollars = centsToDollars(teamOnDemand.used);
		const limitDollars = centsToDollars(teamOnDemand.limit);
		const remainingDollars = centsToDollars(teamOnDemand.remaining);
		if (usedDollars !== undefined || limitDollars !== undefined) {
			out.teamOnDemand = {
				...usedDollars === undefined ? {} : { usedDollars },
				...limitDollars === undefined ? {} : { limitDollars },
				...remainingDollars === undefined ? {} : { remainingDollars },
			};
		}
	}
	return out;
}

/** Normalize a DashboardService timestamp (unix ms string or date string) for the browser projection. */
function normalizeUsageTimestamp(value) {
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	const numeric = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : NaN;
	const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(trimmed);
	return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** Project GetPlanInfo's plan name into the existing membership field. */
export function parseUsagePlanInfo(json) {
	if (!record(json) || !record(json.planInfo)) return {};
	const name = typeof json.planInfo.planName === "string" ? json.planInfo.planName.trim() : "";
	return name.length > 0 ? { membershipType: name } : {};
}

function onDemandProjection(used, limit, remaining) {
	const usedCents = asFiniteNumber(used);
	const limitCents = asFiniteNumber(limit);
	let remainingCents = asFiniteNumber(remaining);
	if (remainingCents === undefined && limitCents !== undefined && usedCents !== undefined) {
		remainingCents = Math.max(0, limitCents - usedCents);
	}
	let usedResolved = usedCents;
	if (usedResolved === undefined && limitCents !== undefined && remainingCents !== undefined) {
		usedResolved = Math.max(0, limitCents - remainingCents);
	}
	const out = {};
	if (usedResolved !== undefined) out.usedDollars = centsToDollars(usedResolved);
	if (limitCents !== undefined) out.limitDollars = centsToDollars(limitCents);
	if (remainingCents !== undefined) out.remainingDollars = centsToDollars(remainingCents);
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Project `/aiserver.v1.DashboardService/GetCurrentPeriodUsage` into the
 * browser-safe summary fields. Dashboard percentages stay authoritative; plan
 * spend is only used for the legacy included-requests estimate.
 */
export function parseCurrentPeriodUsage(json) {
	const out = {};
	if (!record(json)) return out;
	const start = normalizeUsageTimestamp(json.billingCycleStart);
	const end = normalizeUsageTimestamp(json.billingCycleEnd);
	if (start !== undefined) out.billingCycleStart = start;
	if (end !== undefined) out.billingCycleEnd = end;
	const planUsage = record(json.planUsage) ? json.planUsage : undefined;
	if (planUsage !== undefined) {
		for (const key of ["totalPercentUsed", "autoPercentUsed", "apiPercentUsed"]) {
			const value = asFiniteNumber(planUsage[key]);
			if (value !== undefined) out[key] = value;
		}
		const used = firstFinite(planUsage.includedSpend, planUsage.totalSpend);
		const limit = asFiniteNumber(planUsage.limit);
		if (used !== undefined) out.planUsedCents = used;
		if (limit !== undefined) out.planLimitCents = limit;
	}
	const spend = record(json.spendLimitUsage) ? json.spendLimitUsage : undefined;
	if (spend !== undefined) {
		const isTeam = spend.limitType === "team";
		if (isTeam) out.isTeam = true;
		const totalSpend = asFiniteNumber(spend.totalSpend);
		if (isTeam) {
			const pooled = onDemandProjection(
				firstFinite(spend.pooledUsed, totalSpend),
				spend.pooledLimit,
				spend.pooledRemaining,
			);
			if (pooled !== undefined) out.teamOnDemand = pooled;
		}
		const individualLimit = asFiniteNumber(spend.individualLimit);
		const individualRemaining = asFiniteNumber(spend.individualRemaining);
		let individualUsed = asFiniteNumber(spend.individualUsed);
		if (individualUsed === undefined && !isTeam) individualUsed = totalSpend;
		if (individualUsed === undefined && individualLimit !== undefined && individualRemaining !== undefined) {
			individualUsed = Math.max(0, individualLimit - individualRemaining);
		}
		const individual = onDemandProjection(individualUsed, individualLimit, individualRemaining);
		if (individual !== undefined) out.individualOnDemand = individual;
	}
	return out;
}

/**
 * Classify one aggregation row into the included-usage pool whose percentage
 * it draws on. Cursor's own usage table splits rows with the same `tier`
 * field: tier 2 is the Cursor Models (Auto + Composer) pool, and every other
 * row — named models, plus `default` rows at tier 1 that the dashboard labels
 * "auto (overflow)" — is billed to the Other Models (API) pool.
 */
export function usageModelPool(entry) {
	const intent = typeof entry?.modelIntent === "string" ? entry.modelIntent.trim() : "";
	const tier = asFiniteNumber(entry?.tier);
	if (tier === 2) return "auto";
	if (tier === undefined && intent === "default") return "auto";
	return "api";
}

/** Token counts one aggregation row reports; a row with none stays unknown. */
function aggregationTokens(entry) {
	let total;
	for (const field of ["inputTokens", "outputTokens", "cacheWriteTokens", "cacheReadTokens"]) {
		const value = asFiniteNumber(entry?.[field]);
		if (value === undefined) continue;
		total = (total ?? 0) + value;
	}
	return total;
}

/**
 * Read the aggregation rows into the pool subtotals both projections need.
 * Rows are classified exactly like the dashboard's usage table, and a
 * `default` row at tier 1 is Auto usage that spilled out of the Cursor Models
 * pool and is billed to Other Models.
 */
function collectModelUsage(json) {
	const rows = [];
	const poolCents = { auto: 0, api: 0 };
	const poolTokens = { auto: 0, api: 0 };
	if (!record(json) || !Array.isArray(json.aggregations)) return { rows, poolCents, poolTokens };
	for (const entry of json.aggregations) {
		if (!record(entry) || typeof entry.modelIntent !== "string") continue;
		const id = entry.modelIntent.trim();
		if (!id) continue;
		const cents = asFiniteNumber(entry.totalCents);
		if (cents === undefined || cents <= 0) continue;
		const pool = usageModelPool(entry);
		const tokens = aggregationTokens(entry);
		rows.push({
			id,
			cents,
			pool,
			overflow: id === "default" && pool === "api" && asFiniteNumber(entry.tier) === 1,
			...tokens === undefined ? {} : { tokens },
		});
		poolCents[pool] += cents;
		poolTokens[pool] += tokens ?? 0;
	}
	rows.sort((a, b) => b.cents - a.cents);
	return { rows, poolCents, poolTokens };
}

/**
 * Project one aggregation payload into the per-model rows plus the pool
 * token totals.
 *
 * `pct` is what Cursor's own usage table prints for a model row: the model's
 * share of its pool's spend times that pool's reported percentage, so one
 * Other Models model reads the same percentage as the pool row above it. A
 * model whose pool percentage was not reported carries no `pct` at all.
 */
function projectModelUsage(json, options = {}) {
	const limit = options.limit ?? MAX_USAGE_MODELS;
	const { rows, poolCents, poolTokens } = collectModelUsage(json);
	const poolPercent = {
		auto: asFiniteNumber(options.autoPercentUsed),
		api: asFiniteNumber(options.apiPercentUsed),
	};
	const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), rows.length) : rows.length;
	const models = [];
	for (let index = 0; index < cap; index++) {
		const row = rows[index];
		const model = {
			id: row.id,
			pool: row.pool,
			spentDollars: Math.round((row.cents / 100) * 100) / 100,
		};
		if (row.tokens !== undefined) model.tokens = row.tokens;
		if (row.overflow === true) model.overflow = true;
		const percent = poolPercent[row.pool];
		if (percent !== undefined && poolCents[row.pool] > 0) {
			model.pct = Math.round((row.cents / poolCents[row.pool]) * percent * 10) / 10;
		}
		models.push(model);
	}
	return { models, pools: { auto: { tokens: poolTokens.auto }, api: { tokens: poolTokens.api } } };
}

/**
 * Project `/api/dashboard/get-aggregated-usage-events` into a browser-safe
 * per-model list. Cursor's named/API models (Claude, Grok, GPT, …) live here;
 * `/api/usage` only exposes the legacy `gpt-4` quota bucket.
 */
export function parseModelAggregations(json, options = {}) {
	return projectModelUsage(json, options).models;
}

/** The full projection the settings panel's included-usage table renders. */
export function parseModelUsage(json, options = {}) {
	return projectModelUsage(json, options);
}

/**
 * Pool facts for the panel's included-usage table: Cursor's reported pool
 * percentage, plus the pool's token total when the aggregated read succeeded.
 * A pool with neither is left out, so the panel never prints an empty row.
 */
export function usagePools(parsed, modelUsage) {
	const pools = {};
	for (const [pool, percent] of [["auto", parsed?.autoPercentUsed], ["api", parsed?.apiPercentUsed]]) {
		const facts = {};
		const pct = asFiniteNumber(percent);
		if (pct !== undefined) facts.pct = pct;
		if (modelUsage !== undefined) facts.tokens = modelUsage.pools[pool].tokens;
		if (Object.keys(facts).length > 0) pools[pool] = facts;
	}
	return pools;
}

/** Pull `requestQuotaPerSeat` for the active team from `/api/dashboard/teams`. */
export function parseRequestQuotaPerSeat(json, teamId) {
	if (!record(json) || !Array.isArray(json.teams)) return undefined;
	const match = (teamId ? json.teams.find((t) => String(t?.id) === String(teamId)) : undefined) ?? json.teams[0];
	const quota = match?.requestQuotaPerSeat ?? match?.request_quota_per_seat;
	return typeof quota === "number" && Number.isFinite(quota) ? quota : undefined;
}

function usageDaysLeft(billingCycleEnd, now) {
	const end = new Date(billingCycleEnd).getTime();
	if (!Number.isFinite(end)) return undefined;
	return Math.max(0, Math.ceil((end - now) / (24 * 60 * 60 * 1000)));
}

function usageResponseHeader(headers, name) {
	if (headers === undefined || headers === null) return undefined;
	if (typeof headers.get === "function") return headers.get(name) ?? headers.get(name.toLowerCase()) ?? undefined;
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) return value;
	}
	return undefined;
}

/**
 * Distinguish a Vercel bot challenge from an ordinary HTTP authentication or
 * quota failure. The browser dashboard's cookies are rejected with this
 * challenge; CursorUsageReader uses the Bearer token API above instead.
 */
export function isUsageChallengeResponse(status, headers, body) {
	if (status !== 403) return false;
	const vc = String(usageResponseHeader(headers, "vc") ?? "").toLowerCase();
	const mitigated = String(usageResponseHeader(headers, "x-vercel-mitigated") ?? "").toLowerCase();
	if (vc.includes("challenge") || mitigated.includes("challenge")) return true;
	try {
		const parsed = JSON.parse(body);
		const code = parsed?.error?.code ?? parsed?.code;
		if (typeof code === "string" && code.toLowerCase() === "challenge") return true;
	} catch {
		// A non-JSON challenge page is matched by its marker text below.
	}
	return typeof body === "string" && /requires a challenge to be completed/i.test(body);
}

/**
 * Read usage from Cursor's DashboardService with the OAuth Bearer token. The
 * browser receives only the parsed projection; the token is a request-local
 * host value. Successful reads are cached for a short TTL.
 */
export class CursorUsageReader {
	constructor(auth, options = {}) {
		this.auth = auth;
		this.fetch = options.fetch ?? nativeFetch;
		this.now = options.now ?? Date.now;
		this.ttlMs = options.ttlMs ?? USAGE_TTL_MS;
		this.logger = options.logger;
		this.#cache = { at: 0, value: undefined };
	}

	#cache;

	#log(level, message, ...args) {
		try {
			this.logger?.[level]?.(`cursor-subscription: ${message}`, ...args);
		} catch {}
	}

	async #request(url, accessToken, options = {}) {
		const response = await this.fetch(url, {
			method: options.method ?? "POST",
			redirect: "error",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${accessToken}`,
				"connect-protocol-version": "1",
				...(options.body === undefined ? {} : { "content-type": "application/json" }),
				"user-agent": `dsh-cursor-subscription/${VERSION ?? "0.7.0"}`,
			},
			...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
			signal: options.signal,
		});
		if (!response.ok) {
			let body = "";
			try {
				body = await response.text();
			} catch {
				// Keep the status when an upstream failure has no readable body.
			}
			if (isUsageChallengeResponse(response.status, response.headers, body)) {
				const error = new Error(`Cursor usage is blocked by a Vercel challenge (HTTP ${response.status})`);
				error.code = "CURSOR_USAGE_CHALLENGE";
				throw error;
			}
			throw new Error(`HTTP ${response.status} from ${url}`);
		}
		const text = await response.text();
		try {
			return JSON.parse(text);
		} catch (error) {
			throw new Error(`unreadable JSON from ${url}`, { cause: error });
		}
	}

	async #tryRequest(url, accessToken, options = {}) {
		try {
			return { ok: true, value: await this.#request(url, accessToken, options) };
		} catch (error) {
			this.#log("warn", "usage request failed: %s", error instanceof Error ? error.message : error);
			return { ok: false, error };
		}
	}

	#mergeSignals(signal, timeoutMs) {
		const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortSignal.timeout === "function"
			? AbortSignal.timeout(timeoutMs)
			: undefined;
		if (signal === undefined) return timeout;
		if (timeout === undefined) return signal;
		return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : signal;
	}

	async read({ force = false, signal } = {}) {
		const now = this.now();
		if (!force && this.#cache.value !== undefined && now - this.#cache.at < this.ttlMs) {
			return structuredClone(this.#cache.value);
		}
		const credential = await this.auth.credential({ signal });
		const accessToken = credential?.access;
		if (typeof accessToken !== "string" || accessToken.length === 0) {
			throw new Error("Cursor session token is missing");
		}

		const [periodResult, planResult, eventsResult, legacyResult] = await Promise.all([
			this.#tryRequest(USAGE_CURRENT_PERIOD_URL, accessToken, { method: "POST", body: {}, signal }),
			this.#tryRequest(USAGE_PLAN_INFO_URL, accessToken, { method: "POST", body: {}, signal }),
			this.#tryRequest(USAGE_EVENTS_URL, accessToken, { method: "POST", body: {}, signal: this.#mergeSignals(signal, 8_000) }),
			this.#tryRequest(USAGE_LEGACY_URL, accessToken, { method: "GET", signal }),
		]);
		if (!periodResult.ok && !legacyResult.ok) {
			const failed = periodResult.error ?? legacyResult.error;
			throw failed instanceof Error ? failed : new Error("Could not read Cursor usage");
		}

		const parsed = periodResult.ok ? parseCurrentPeriodUsage(periodResult.value) : {};
		const planInfo = planResult.ok ? parseUsagePlanInfo(planResult.value) : {};
		const legacy = legacyResult.ok ? parseLegacyBucket(legacyResult.value) : undefined;
		const modelUsage = eventsResult.ok ? parseModelUsage(eventsResult.value, {
			autoPercentUsed: parsed.autoPercentUsed,
			apiPercentUsed: parsed.apiPercentUsed,
		}) : undefined;
		const includedRequests =
			computeIncludedRequests({ legacy, isTeam: parsed.isTeam === true, planUsedCents: parsed.planUsedCents })
			?? (legacy !== undefined ? computeIncludedRequests({ legacy, isTeam: false }) : undefined);
		const hasPlan =
			parsed.totalPercentUsed !== undefined || parsed.autoPercentUsed !== undefined || parsed.apiPercentUsed !== undefined;

		const value = {
			fetchedAt: now,
			membershipType: planInfo.membershipType,
			isUnlimited: parsed.isUnlimited,
			isTeam: parsed.isTeam,
			billingCycle: parsed.billingCycleEnd === undefined ? undefined : {
				start: parsed.billingCycleStart,
				end: parsed.billingCycleEnd,
				daysLeft: usageDaysLeft(parsed.billingCycleEnd, now),
			},
			plan: hasPlan ? {
				...parsed.totalPercentUsed === undefined ? {} : { totalPercentUsed: parsed.totalPercentUsed },
				...parsed.autoPercentUsed === undefined ? {} : { autoPercentUsed: parsed.autoPercentUsed },
				...parsed.apiPercentUsed === undefined ? {} : { apiPercentUsed: parsed.apiPercentUsed },
			} : undefined,
			includedRequests,
			individualOnDemand: parsed.individualOnDemand,
			teamOnDemand: parsed.teamOnDemand,
			pools: usagePools(parsed, modelUsage),
			models: modelUsage?.models ?? [],
		};
		this.#cache = { at: now, value };
		this.#log("info", "usage read: %s", JSON.stringify({ membershipType: value.membershipType, includedRequests: value.includedRequests, models: value.models.length, apiPercentUsed: value.plan?.apiPercentUsed }));
		return structuredClone(value);
	}


	clear() {
		this.#cache = { at: 0, value: undefined };
	}
}
//#endregion

//#region adapter
/** Same wording as upstream dsh-cursor-subscription. */
export const TOOL_REJECT_REASON =
	"Tool not available in this environment. Use the MCP tools provided instead.";

/** Block indices are fixed per type so the assembler keeps blocks distinct. */
const TEXT_BLOCK_INDEX = 0;
const REASONING_BLOCK_INDEX = 1;
const TOOL_BLOCK_INDEX = 2;
/**
 * Progress notes ride their own reasoning block, so the model's own thinking
 * stays exactly what the model produced. Reasoning is the only channel an
 * adapter has for showing work that is not answer text, and a Cursor step
 * otherwise reduces to one sentence plus a tool card: the protocol round trips
 * that cost the turn most of its wall clock — a declined native tool call, a
 * tool-schema fetch — are invisible, and a turn of them reads as the same
 * request being submitted again and again.
 *
 * Keep this well above `TOOL_BLOCK_INDEX + N` so a parallel MCP burst cannot
 * reuse the progress index (second tool used to land on 3).
 */
export const PROGRESS_BLOCK_INDEX = 1000;

/**
 * One reader-visible progress line.
 * @param text What just happened, in one clause.
 * @returns A reasoning delta the conversation view renders as process.
 */
function cursorProgress(text) {
	return { type: "reasoning-delta", index: PROGRESS_BLOCK_INDEX, text: `[cursor] ${text}\n` };
}

/**
 * Build the three DSH stream chunks for one completed tool call.
 *
 * Cursor can still emit `textDelta` / `thinkingDelta` after the first
 * `mcpArgs` of a parallel burst. DSH's BlockAssembler records blocks in
 * first-appearance order, so yielding these chunks the moment `mcpArgs`
 * arrives freezes that tool *before* the later text — history that
 * Anthropic-shaped routes (DeepSeek account included) reject on replay.
 * Hold the chunks for the burst and flush them after thinking/text instead.
 * @param blockIndex Distinct assembler index for this call.
 * @param id Normalized tool-call id.
 * @param name Resolved DSH tool name.
 * @param argumentsJson JSON argument string.
 * @returns {[object, object, object]} block-start, tool-call-delta, block-end.
 */
export function buildToolCallChunks(blockIndex, id, name, argumentsJson) {
	const toolId = ToolCallId(id);
	return [
		{ type: "block-start", index: blockIndex, blockType: "tool-call" },
		{
			type: "tool-call-delta",
			index: blockIndex,
			id: toolId,
			name,
			argumentsDelta: argumentsJson,
		},
		{
			type: "block-end",
			index: blockIndex,
			block: { type: "tool-call", id: toolId, name, arguments: argumentsJson },
		},
	];
}

/** Reader-facing name of one decoded exec. */
function nativeToolName(exec) {
	if (exec.case === "unknown") {
		const known = UNHANDLED_EXEC_VARIANTS.get(exec.field);
		return known ? `${known} (field ${exec.field})` : `tool (field ${exec.field ?? "?"})`;
	}
	return exec.case.replace(/ExecArgs$|Args$/, "");
}

/**
 * DSH `LlmAdapter` for the Cursor subscription. Normal turns use Cursor
 * checkpoints; MCP tool calls keep their HTTP/2 Run alive across DSH steps so
 * the following tool-result can resume the exact pending exec with mcpResult.
 */
export class CursorAdapter extends LlmAdapter {
	constructor(options) {
		super();
		this.auth = options.auth;
		this.fetchModels = options.fetchModels ?? fetchUsableModels;
		this.fallbackModels = options.fallbackModels ?? FALLBACK_MODELS;
		// Curated picker visibility: only these Cursor model ids are advertised.
		// See ./models.js to change the list.
		this.allowedModelIds = new Set(options.allowedModelIds ?? ALLOWED_CURSOR_MODEL_IDS);
		this.idleTimeoutMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
		this.progressTimeoutMs = options.progressTimeoutMs ?? STREAM_PROGRESS_TIMEOUT_MS;
		this.toolProgressTimeoutMs = options.toolProgressTimeoutMs ?? STREAM_TOOL_PROGRESS_TIMEOUT_MS;
		this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? 15000;
		this.modelsCacheTtlMs = options.modelsCacheTtlMs ?? 5 * 60 * 1000;
		this.sessionStateTtlMs = options.sessionStateTtlMs ?? SESSION_STATE_TTL_MS;
		const fallbackSettings = resolveCursorSettings({
			maxToolRounds: options.maxToolRounds,
			connectRetryCount: options.connectRetryCount,
			retryCount: options.retryCount,
			retryIntervalMs: options.retryIntervalMs,
			retryHttpStatusCodes: options.retryHttpStatusCodes,
			...options.sessionStoreDir === undefined ? {} : { sessionStoreDir: options.sessionStoreDir },
			...options.sessionDiskTtlMs === undefined ? {} : { sessionDiskTtlMs: options.sessionDiskTtlMs },
			...options.sessionStoreMaxBytes === undefined ? {} : { sessionStoreMaxBytes: options.sessionStoreMaxBytes },
			...options.streamTailSettleMs === undefined ? {} : { streamTailSettleMs: options.streamTailSettleMs },
		});
		this.settings = options.settings ?? (() => fallbackSettings);
		this.createAgentRun = options.createAgentRun ?? ((access) => new AgentRun(access));
		this.resolveAttachments = options.resolveAttachments;
		this.sleep = options.sleep ?? abortableDelay;
		this.random = typeof options.random === "function" ? options.random : Math.random;
		this.now = options.now ?? Date.now;
		this.logger = options.logger;
		this.hangTracePath = options.hangTracePath ?? join(homedir(), ".dsh", "cursor-hang-trace.log");
		this.toolCallSettleMs = options.toolCallSettleMs ?? TOOL_CALL_SETTLE_MS;
		this.usageReader = options.usageReader;
		this.sessionStore = options.sessionStore ?? new SessionStore({ now: () => this.now() });
		this.sessionStoreDirOverride = Object.hasOwn(options, "sessionStoreDir") ? options.sessionStoreDir : undefined;
		this.#modelsCache = { at: 0, catalog: undefined };
	}

	#modelsCache;
	/** Effective context window observed from checkpoint f5.f2, per requested model id. */
	#contextWindows = new Map();
	/** In-flight session store readbacks keyed by session id, so concurrent steps share one load. */
	#loadingSessions = new Map();
	/** Persisted conversation checkpoints + referenced blobs per DSH session id. */
	#sessions = new Map();

/**
	 * Record the server-reported window for a model (checkpoint f5.f2), capped at
	 * MAX_CONTEXT_WINDOW. Non-positive or non-integer reports are ignored.
	 */
	#observeContextWindow(modelId, reported) {
		if (typeof modelId !== "string" || modelId.length === 0) return;
		if (typeof reported !== "number" || !Number.isSafeInteger(reported) || reported <= 0) return;
		// GPT Astra charges double past 270k, so the server figure is only ever a ceiling.
		this.#contextWindows.set(modelId, Math.min(reported, MAX_CONTEXT_WINDOW));
	}

	/** Effective settings for one request, normalized even when tests inject partial settings. */
	#requestSettings() {
		return resolveCursorSettings(this.settings());
	}

	/**
	 * Resolve the durable-session directory for the current request settings.
	 * `options.sessionStoreDir` (string or null) overrides configuration for tests.
	 */
	#sessionStoreDir(requestSettings) {
		if (this.sessionStoreDirOverride === undefined) return requestSettings.sessionStoreDir;
		return normalizeSessionStoreDir(readConfigField(this.sessionStoreDirOverride));
	}

	/** Exponential connect backoff with ±25% jitter, capped at MAX_CONNECT_RETRY_BACKOFF_MS. */
	#connectBackoffMs(baseMs, attempt) {
		const base = Math.max(0, Number.isFinite(baseMs) ? baseMs : 0);
		if (base === 0) return 0;
		const jitter = 0.75 + 0.5 * Math.min(1, Math.max(0, this.random()));
		return Math.min(MAX_CONNECT_RETRY_BACKOFF_MS, Math.max(0, Math.round(base * 2 ** attempt * jitter)));
	}

	/** Release one failed pre-response run before a retry: listener, stream, bridge. */
	async #cleanupFailedConnect(run, upstream, abortRun) {
		upstream.removeEventListener("abort", abortRun);
		try {
			run.close();
		} catch {
			/* The failed run may already be torn down; nothing else to release. */
		}
	}

	/** Load one persisted session into memory, or undefined when disabled/invalid. */
	async #loadPersistedSession(sessionKey, requestSettings) {
		const dir = this.#sessionStoreDir(requestSettings);
		if (dir === undefined) return undefined;
		const pending = this.#loadingSessions.get(sessionKey);
		if (pending !== undefined) return pending;
		const load = (async () => {
			try {
				const entry = await this.sessionStore.load({ dir, sessionKey, ttlMs: requestSettings.sessionDiskTtlMs });
				if (entry === undefined) return undefined;
				const state = {
					checkpoint: entry.checkpoint,
					blobs: entry.blobs,
					conversationId: entry.conversationId,
					systemHash: entry.systemHash,
					compactionId: entry.compactionId,
					lastAccessMs: entry.lastAccessMs,
				};
				this.#sessions.set(sessionKey, state);
				return state;
			} catch (error) {
				this.logger?.warn?.("cursor-subscription: could not read the persisted session; starting cold: %s", error instanceof Error ? error.message : String(error));
				return undefined;
			} finally {
				this.#loadingSessions.delete(sessionKey);
			}
		})();
		this.#loadingSessions.set(sessionKey, load);
		return load;
	}

	/** Persist one session state; I/O failures are logged and never fail the finished step. */
	async #savePersistedSession(sessionKey, state, requestSettings) {
		const dir = this.#sessionStoreDir(requestSettings);
		if (dir === undefined) return;
		try {
			await this.sessionStore.save({
				dir,
				sessionKey,
				ttlMs: requestSettings.sessionDiskTtlMs,
				maxBytes: requestSettings.sessionStoreMaxBytes,
				state,
			});
		} catch (error) {
			this.logger?.warn?.("cursor-subscription: could not persist the session checkpoint: %s", error instanceof Error ? error.message : String(error));
		}
	}

/** Drop any persisted session for a key that no longer has reusable state, then collect its orphaned blobs. */
	async #deletePersistedSession(sessionKey, requestSettings) {
		const dir = this.#sessionStoreDir(requestSettings);
		if (dir === undefined) return;
		try {
			await this.sessionStore.delete({ dir, sessionKey });
			await this.sessionStore.gc({ dir, ttlMs: requestSettings.sessionDiskTtlMs, maxBytes: requestSettings.sessionStoreMaxBytes });
		} catch (error) {
			this.logger?.warn?.("cursor-subscription: could not remove the persisted session: %s", error instanceof Error ? error.message : String(error));
		}
	}
	#evictStaleSessions() {
		const now = this.now();
		for (const [key, state] of this.#sessions) {
			if (now - (state.lastAccessMs ?? now) <= this.sessionStateTtlMs) continue;
			state.bridge?.run.close();
			this.#sessions.delete(key);
		}
	}

	async #loadCatalog(force = false) {
		const now = this.now();
		if (!force && this.#modelsCache.catalog !== undefined && now - this.#modelsCache.at < this.modelsCacheTtlMs) {
			return this.#modelsCache.catalog;
		}
		let catalog;
		try {
			const access = await this.auth.accessToken();
			const models = await this.fetchModels(access);
			catalog = Array.isArray(models) && models.length > 0 ? buildCursorFamilyCatalog(models) : legacyCursorFamilyCatalog();
		} catch {
			catalog = legacyCursorFamilyCatalog();
		}
		this.#modelsCache = { at: now, catalog };
		return catalog;
	}

	#visibleModelIds() {
		const configured = this.settings()?.visibleModels;
		const ids = Array.isArray(configured) && configured.length > 0 ? configured : [...this.allowedModelIds];
		return new Set(ids);
	}

	async #discoverModels(force = false) {
		const catalog = await this.#loadCatalog(force);
		const visible = this.#visibleModelIds();
		let selected = catalog.filter((family) => visible.has(family.id));
		if (selected.length === 0) {
			// Empty or entirely stale selections must still leave a usable picker:
			// restore every allowlisted default family, even if discovery omitted it.
			const defaults = new Map(legacyCursorFamilyCatalog().map((family) => [family.id, family]));
			for (const family of catalog) {
				if (this.allowedModelIds.has(family.id)) defaults.set(family.id, family);
			}
			selected = [...this.allowedModelIds].map((id) => defaults.get(id)).filter((family) => family !== undefined);
		}
		// Sorted here so the picker and the settings list agree, and so a change
		// in Cursor's response order cannot reshuffle either surface.
		return sortModelsByName(selected.map((family) => ({
			id: family.id,
			name: family.name || family.id,
			inputModalities: ["text", "image"],
			...family.reasoning === undefined ? {} : { reasoning: family.reasoning },
		})));
	}

	providerInfo(provider) {
		return { id: provider, name: "Cursor subscription" };
	}

	/**
	 * Named/API pool usage percent, or undefined when usage cannot be read.
	 * @param signal Aborts the usage probe with the caller.
	 */
	async #namedApiPoolPercent(signal) {
		if (this.usageReader === undefined) return undefined;
		try {
			const usage = await this.usageReader.read({ signal });
			const percent = usage?.plan?.apiPercentUsed;
			return typeof percent === "number" && Number.isFinite(percent) ? percent : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Whether the picker may only offer Auto because the named pool is nearly spent.
	 * @param signal Aborts the usage probe with the caller.
	 */
	async #namedModelsRestricted(signal) {
		const percent = await this.#namedApiPoolPercent(signal);
		return percent !== undefined && percent >= AUTO_SWITCH_PERCENT;
	}

	/**
	 * Drop named models from a catalog when the API pool is restricted.
	 * @param models Full discovered list.
	 * @param signal Aborts the usage probe with the caller.
	 */
	async #filterModelsByQuota(models, signal) {
		if (!(await this.#namedModelsRestricted(signal))) return models;
		// Curated catalogs own what the picker offers. When Auto itself is not
		// allowlisted, keep the curated list instead of reintroducing Auto;
		// #pickModel still routes a named selection onto Auto near the limit.
		if (!this.#visibleModelIds().has(AUTO_MODEL_ID)) return models;
		const auto = models.filter((model) => model.id === AUTO_MODEL_ID);
		if (auto.length > 0) {
			this.logger?.info?.(`cursor-subscription: named-model pool ≥ ${AUTO_SWITCH_PERCENT}%; catalog limited to Auto`);
			return auto;
		}
		// Discovery sometimes omits the Auto row; still advertise it so the picker is not empty.
		return [{
			id: AUTO_MODEL_ID,
			name: "Auto",
			inputModalities: ["text", "image"],
		}];
	}

	/**
	 * Model id to run. When the named pool is restricted, a Cursor named-model
	 * selection is replaced with Auto (this adapter is only registered for the
	 * Cursor subscription provider, so non-Cursor routes never reach here).
	 * @param model Configured model id for this request.
	 * @param signal Aborts the usage probe with the run.
	 */
	async #pickModel(model, signal) {
		const configured = typeof model === "string" && model.length > 0 ? model : AUTO_MODEL_ID;
		if (configured === AUTO_MODEL_ID) return { model: configured, switched: false };
		const percent = await this.#namedApiPoolPercent(signal);
		if (percent === undefined || percent < AUTO_SWITCH_PERCENT) {
			return { model: configured, switched: false };
		}
		this.logger?.info?.(
			`cursor-subscription: named-model pool at ${percent.toFixed(1)}%; replacing session model ${configured} with Auto`,
		);
		return { model: AUTO_MODEL_ID, switched: true };
	}

	async listModels(provider, _signal) {
		const models = await this.#filterModelsByQuota(await this.#discoverModels(), _signal);
		return models.map((model) => ({ provider, ...model }));
	}

	/** RPC-facing model listing; `force` bypasses the discovery cache. */
	async listModelsForRpc({ force = false, signal } = {}) {
		const models = await this.#filterModelsByQuota(await this.#discoverModels(force), signal);
		if (signal?.aborted) throw new LlmError("Cursor model listing aborted", "ABORTED");
		return models;
	}

	/** RPC-facing picker metadata: full family catalog and the current selection. */
	async listModelCatalogForRpc({ force = false, signal } = {}) {
		const catalog = await this.#loadCatalog(force);
		if (signal?.aborted) throw new LlmError("Cursor model listing aborted", "ABORTED");
		const visible = this.#visibleModelIds();
		return {
			catalog: catalog.map((family) => ({
				id: family.id,
				name: family.name,
				newest: family.newest === true,
				efforts: family.reasoning?.efforts ?? [],
				...(family.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: family.reasoning.defaultEffort }),
			})),
			selected: [...visible].filter((id) => catalog.some((family) => family.id === id)),
		};
	}

	async resolveModel(provider, model, signal) {
		// Quota fallback belongs to dispatch; catalog metadata describes the selected family.
		const id = model;
		let name = id;
		let reasoning;
		try {
			const models = await this.#loadCatalog();
			const found = models.find((entry) => entry.id === id);
			reasoning = found?.reasoning;
			if (found !== undefined) name = found.name;
			else if (id === AUTO_MODEL_ID) name = "Auto";
		} catch {
			if (id === AUTO_MODEL_ID) name = "Auto";
		}
		return {
			provider,
			id,
			name,
			...reasoning === undefined ? {} : { reasoning },
			inputModalities: ["text", "image"],
			context: { contextWindow: this.#contextWindows.get(id) ?? DEFAULT_CONTEXT_WINDOW },
			defaultMaxTokens: DEFAULT_MAX_TOKENS,
		};
	}

	/** Bind the catalog metadata used for validation to the eventual wire request. */
	async prepareCall(provider, model, signal) {
		const info = await this.resolveModel(provider, model, signal);
		return { model: info, stream: (options) => this.#stream(options, info) };
	}

	async *stream(options) {
		const info = await this.resolveModel(options.provider, options.model, options.signal);
		yield* this.#stream(options, info);
	}

	async *#stream(options, modelInfo) {
		const consumer = new AbortController();
		const upstream = options.signal === undefined ? consumer.signal : AbortSignal.any([options.signal, consumer.signal]);
		let run;
		let abortRun;
		let bridgeStored = false;
		let sawReasoningOutput = false;
		const progressChunk = (text) => {
			sawReasoningOutput = true;
			return cursorProgress(text);
		};
		// Persisted conversation state per session: the server's checkpoint,
		// referenced blobs, fixed conversationId, system hash, and (while an MCP
		// tool runs) the live HTTP/2 bridge. Memory is checked first; a miss reads
		// the durable store so a restarted process can resume the same conversation.
		const auxiliaryRequest = options.purpose !== undefined;
		// Auxiliary calls (for example timeline-report) can reuse the conversation's
		// sessionId, but they are one-shot requests. Never let them read, mutate or
		// close the main conversation's live bridge or durable checkpoint.
		const sessionKey = auxiliaryRequest || options.sessionId === undefined ? undefined : String(options.sessionId);
		this.#evictStaleSessions();
		const requestSettings = this.#requestSettings();
		let prior = sessionKey === undefined ? undefined : this.#sessions.get(sessionKey);
		if (sessionKey !== undefined && prior === undefined) {
			prior = await this.#loadPersistedSession(sessionKey, requestSettings);
		}
		const systemText = extractSystemText(options);
		const systemHash = systemHashOf(systemText);
		const persisted = {
			checkpoint: prior?.checkpoint === undefined ? undefined : Uint8Array.from(prior.checkpoint),
			blobs: new Map(prior?.blobs ?? []),
			conversationId: prior?.conversationId,
			systemHash: prior?.systemHash ?? "",
			compactionId: prior?.compactionId,
		};
		// DSH condenses the history mid-session. A Cursor conversation checkpoint
		// captured before that condensing still carries the pre-compaction
		// transcript, so reusing it hands the model exactly the context DSH just
		// freed: the turn then runs on a stale, oversized conversation and
		// re-plans the same work step after step. Drop the checkpoint and its
		// blobs once per new compaction, and never resume a live bridge across
		// one, so the next run is rebuilt from what DSH kept.
		const compactionId = compactionIdOf(options);
		const compacted = compactionId !== undefined && compactionId !== prior?.compactionId;
		if (compacted) {
			persisted.checkpoint = undefined;
			persisted.blobs.clear();
			persisted.conversationId = undefined;
		}
		// The opt-in rebuild: drop the server-side conversation as well, so the run
		// below is assembled from the DSH history alone.
		const replayHistoryEachStep = requestSettings.replayHistoryEachStep === true;
		if (replayHistoryEachStep) {
			persisted.checkpoint = undefined;
			persisted.blobs.clear();
			persisted.conversationId = undefined;
		}
		// A changed system prompt invalidates every Cursor-side cache derived from
		// the old instructions: close any live bridge, drop checkpoint/blobs and
		// rotate the conversation id. A legacy entry without systemHash counts as
		// "", so only a non-empty or explicitly changed prompt rebuilds it.
		const priorSystemHash = prior?.systemHash ?? "";
		const systemChanged = prior?.checkpoint !== undefined && priorSystemHash !== systemHash;
		persisted.systemHash = systemHash;
		if (systemChanged) {
			prior?.bridge?.run?.close();
			if (prior !== undefined) prior.bridge = undefined;
			persisted.checkpoint = undefined;
			persisted.blobs.clear();
			persisted.conversationId = undefined;
			if (sessionKey !== undefined) this.#sessions.delete(sessionKey);
		}
		persisted.compactionId = compactionId ?? prior?.compactionId;
		if (sessionKey !== undefined && (compacted || systemChanged || replayHistoryEachStep)) {
			// The old disk entry describes a state this step deliberately discarded.
			await this.#deletePersistedSession(sessionKey, requestSettings);
		}
		try {
			if (options.stop !== undefined) throw new LlmError("cursor-subscription does not support GenerateOptions.stop", "UNSUPPORTED_OPTION");
			let requestedModel;
			try {
				requestedModel = cursorModelForEffort(options.model, options.reasoningEffort, modelInfo.reasoning);
			} catch (error) {
				throw new LlmError(error.message, "UNSUPPORTED_REASONING_EFFORT");
			}
			const picked = await this.#pickModel(requestedModel, upstream);
			// A state restored from disk has no known previous route yet, so the
			// first turn after restart keeps its checkpoint; memory entries always
			// carry the route recorded by the previous turn.
			const routeChanged = prior !== undefined && prior.requestedModel !== undefined
				&& (prior.requestedModel !== requestedModel || prior.activeModel !== picked.model);
			if (routeChanged) {
				prior.bridge?.run.close();
				persisted.checkpoint = undefined;
				persisted.blobs.clear();
				persisted.conversationId = undefined;
				if (sessionKey !== undefined) {
					this.#sessions.delete(sessionKey);
					await this.#deletePersistedSession(sessionKey, requestSettings);
				}
			}
			persisted.requestedModel = requestedModel;
			persisted.activeModel = picked.model;
			const mcpTools = (options.tools ?? []).map((tool) =>
				encodeMcpToolDefinition({
					name: tool.name,
					description: tool.description,
					inputSchema: encodeValue(tool.parameters ?? {}),
				}),
			);
			const toolResults = collectToolResults(options);
			const liveBridge = routeChanged ? undefined : prior?.bridge;
			const toolResultsById = new Map();
			const duplicatedToolResultIds = new Set();
			for (const result of toolResults) {
				const id = result.toolCallId;
				if (typeof id !== "string" || id.length === 0) continue;
				if (toolResultsById.has(id)) duplicatedToolResultIds.add(id);
				else toolResultsById.set(id, result);
			}
			let resumeBlocker;
			if (liveBridge !== undefined) {
				const pendingIds = Array.isArray(liveBridge.pendingExecs) ? liveBridge.pendingExecs.map((pending) => normalizeToolCallId(pending.toolCallId)) : [];
				const missingIds = pendingIds.filter((id) => !toolResultsById.has(id));
				const ambiguousIds = [...new Set(pendingIds.filter((id) => duplicatedToolResultIds.has(id)))];
				if (replayHistoryEachStep) resumeBlocker = "replayHistoryEachStep is enabled";
				else if (compacted) resumeBlocker = "DSH compacted the conversation";
				else if (liveBridge.run.finished || liveBridge.run.stream?.destroyed) resumeBlocker = "the live Cursor run is closed";
				else if (pendingIds.length === 0) resumeBlocker = "the live Cursor run has no pending tool results";
				else if (missingIds.length > 0) resumeBlocker = `missing current-turn tool results for ${missingIds.join(", ")}`;
				else if (ambiguousIds.length > 0) resumeBlocker = `duplicate current-turn tool results for ${ambiguousIds.join(", ")}`;
				else if (hasUserInterruptionAfterBoundary(options)) resumeBlocker = "a new user message interrupted the tool round";
			} else if (routeChanged && prior?.bridge !== undefined) {
				resumeBlocker = "the model route changed";
			}
			const canResume = liveBridge !== undefined && resumeBlocker === undefined;
			if (canResume) {
				// Claim the bridge before the next yield/await. Leaving it visible in
				// #sessions lets a concurrent request treat this live Run as reusable
				// and close it out from under the current step.
				prior.bridge = undefined;
				run = liveBridge.run;
			}
			if (resumeBlocker !== undefined) {
				this.logger?.warn?.("cursor-subscription: rebuilding the Cursor run instead of resuming the live bridge: %s", resumeBlocker);
			}
			let toolRoundCount = canResume ? (liveBridge.toolRoundCount ?? 0) : 0;
			let blobStore;
			let access;
			let images = [];
			const activeModel = picked.model;
			if (picked.switched) yield progressChunk("named-model pool is nearly spent; session model replaced with Auto");
			if (canResume) {
				this.logger?.info?.("cursor-subscription: resumed the live Cursor bridge for %d tool result(s)", liveBridge.pendingExecs.length);
				// A previous step paused this reader to stop waiting for frames it
				// no longer needed; continue the same Run and read again.
				run.frames?.resume?.();
				blobStore = persisted.blobs;
				abortRun = () => run.abort(new Error("Cursor request aborted by caller"));
				upstream.addEventListener("abort", abortRun, { once: true });
				if (upstream.aborted) abortRun();
				for (const pending of liveBridge.pendingExecs) {
					const result = toolResultsById.get(normalizeToolCallId(pending.toolCallId));
					if (result === undefined) {
						throw new Error(`Cursor tool continuation is missing the current-turn result for ${pending.toolCallId}`);
					}
					if (result.sandboxDenied === true) {
						yield progressChunk("the sandbox refused a tool call; told the model how to ask for approval");
					}
					const payload = encodeMcpResult(result);
					if (!run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(pending.id, pending.execId, 11, payload)))) {
						throw new Error("Cursor tool continuation bridge closed before accepting the result");
					}
				}
			} else {
				if (liveBridge !== undefined) {
					liveBridge.run.close();
					// A checkpoint paused on an MCP call cannot safely accept a normal
					// user action. Fall back to textual cold-start reconstruction.
					persisted.checkpoint = undefined;
					persisted.blobs.clear();
					persisted.conversationId = undefined;
					if (sessionKey !== undefined) {
						this.#sessions.delete(sessionKey);
						await this.#deletePersistedSession(sessionKey, requestSettings);
					}
				}
				access = await this.auth.accessToken({ signal: upstream });
				images = await prepareCursorImages(options, this.resolveAttachments?.());
				const built = buildRunPayload(options, activeModel, persisted, images);
				blobStore = built.blobStore;
				let retriesUsed = 0;
				let connectRetriesUsed = 0;
				const maxConnectRetries = Math.max(requestSettings.connectRetryCount, requestSettings.retryCount);
				for (;;) {
					run = this.createAgentRun(access);
					abortRun = () => run.abort(new Error("Cursor request aborted by caller"));
					upstream.addEventListener("abort", abortRun, { once: true });
					let status;
					// Only the pre-response phase is retryable here: a new run is created,
					// started, written the same built request and awaited for its headers.
					try {
						await run.start();
						if (upstream.aborted) abortRun();
						if (!run.writeMessage(built.payload)) {
							throw run.lastWriteError ?? new Error("Cursor agent bridge closed before accepting the request");
						}
						status = await run.waitForResponse(this.idleTimeoutMs);
					} catch (error) {
						if (upstream.aborted) throw error;
						if (run.responseStatus !== undefined || !isRetryableConnectError(error) || connectRetriesUsed >= maxConnectRetries) throw error;
						await this.#cleanupFailedConnect(run, upstream, abortRun);
						run = undefined;
						abortRun = undefined;
						const delayMs = this.#connectBackoffMs(requestSettings.retryIntervalMs, connectRetriesUsed);
						connectRetriesUsed += 1;
						this.logger?.warn?.("cursor-subscription: transport connect attempt failed (%s); retry %d/%d in %dms", describeConnectError(error), connectRetriesUsed, maxConnectRetries, delayMs);
						await this.sleep(delayMs, upstream);
						continue;
					}
					if (isSuccessfulAgentResponse(status, run.responseContentType)) {
						run.startHeartbeat();
						break;
					}
					upstream.removeEventListener("abort", abortRun);
					abortRun = undefined;
					run.close();
					if (status === 200) {
						throw new LlmError(
							`Cursor agent returned an unexpected content type: ${run.responseContentType ?? "missing"}`,
							"CURSOR_PROTOCOL",
						);
					}
					if (!shouldRetryHttpStatus(status, retriesUsed, requestSettings)) {
						const message = `Cursor agent returned HTTP ${status}`;
						throw new LlmError(message, classifyCursorError(message));
					}
					retriesUsed++;
					await this.sleep(requestSettings.retryIntervalMs, upstream);
				}
			}

			const started = this.now();
			let lastActivity = started;
			let lastProgress = started;
			let emittedToolCall = false;
			let toolCallBuffer = undefined;
			let textOutput = "";
			let outputTokens = 0;
			let streamClosed = false;
			let terminalErrorEmitted = false;
			let toolCallPending = false;
			const pendingInteractions = new Map();
			const pendingMcpCalls = new Set();
			let anonymousPendingMcpCalls = 0;
			let toolRoundCounted = false;
			let unknownExecWarned = false;
			const pendingExecs = [];
			/** @type {object[]} Tool-call chunks held until the burst closes. */
			const heldToolCallChunks = [];
			let toolCallSettle;
			/**
			 * Stop blocking for more frames without ending the reader, so the same
			 * Run can be continued by the next DSH step.
			 */
			const stopReading = () => {
				if (typeof run.frames?.pause === "function") run.frames.pause();
				else if (typeof run.frames?.finish === "function") run.frames.finish();
			};
			/**
			 * Cap how long the loop waits for the frame that closes a tool-call
			 * burst. Cursor usually follows mcpArgs with blob writes and a
			 * checkpoint, but it may instead send the checkpoint *before* the burst
			 * and then nothing at all; waiting for a second checkpoint in that case
			 * hung the step until the progress watchdog aborted it.
			 */
			const armToolCallSettle = () => {
				toolCallSettle ??= setTimeout(stopReading, this.toolCallSettleMs);
				toolCallSettle.unref?.();
			};
			// Compact trace of the frames this run received, kept for the stall
			// report so a silent server can be diagnosed from the log alone.
			const frameTrace = [];
			const traceFrame = (label) => {
				const last = frameTrace.at(-1);
				if (label === "heartbeat" && last?.label === "heartbeat") {
					last.count++;
					last.at = this.now();
					return;
				}
				frameTrace.push({ label, at: this.now(), count: 1 });
				if (frameTrace.length > 120) frameTrace.shift();
			};
			const stallReport = (message) => {
				const lines = [
					`=== ${new Date().toISOString()} ${message} ===`,
					`session=${sessionKey ?? "-"} model=${options.model ?? "-"} textChars=${textOutput.length}`
						+ ` toolCallPending=${toolCallPending} toolRounds=${toolRoundCount}`
						+ ` checkpoint=${persisted.checkpoint?.length ?? 0}B blobs=${blobStore?.size ?? 0}`,
					`lastFrame=${Math.round((this.now() - lastActivity) / 1000)}s ago`
						+ ` lastContent=${Math.round((this.now() - lastProgress) / 1000)}s ago`,
					...frameTrace.map((entry) => `  ${new Date(entry.at).toISOString()} ${entry.label}${entry.count > 1 ? ` x${entry.count}` : ""}`),
					"",
				];
				try {
					appendFileSync(this.hangTracePath, lines.join("\n"));
				} catch {}
				this.logger?.warn?.(`cursor-subscription: ${message}; trace in ${this.hangTracePath}`);
			};
			const handleStall = (message) => {
				stallReport(message);
				if (pendingInteractions.size > 0) {
					const pending = [...pendingInteractions].map(([id, variant]) => `#${id} (variant ${variant})`).join(", ");
					const phrase = pendingInteractions.size === 1
						? `Cursor interaction_query ${pending} was not answered`
						: `Cursor interaction_query ${pending} were not answered`;
					run.abort(new Error(`${message}: ${phrase}`));
					return;
				}
				if (pendingMcpCalls.size > 0 || anonymousPendingMcpCalls > 0) {
					const ids = pendingMcpCalls.size > 0 ? ` (${[...pendingMcpCalls].join(", ")})` : "";
					run.abort(new Error(`${message}: Cursor started an MCP tool call but never sent mcpArgs${ids}`));
					return;
				}
				// Same as upstream dsh-cursor-subscription: pause only when a pending
				// tool call was already delivered, or when the request offered no
				// tools and its answer text can therefore be safely treated as final.
				// A tool-enabled request with only progress text may still be about to
				// call a tool; abort retryably instead of silently completing it.
				const canPauseOnText = textOutput.length > 0 && mcpTools.length === 0;
				if ((toolCallPending || canPauseOnText) && typeof run.frames?.pause === "function") {
					stopReading();
					return;
				}
				run.abort(new Error(message));
			};
			/**
			 * Hang #3 convergence for tool-free requests: once answer text is visible
			 * and nothing is pending, silence long enough to rule out a normal trailing
			 * frame settles the step as a normal stop. A request that offered tools
			 * never takes this path; its progress timeout aborts retryably instead.
			 */
			const tryTailSettle = (now) => {
				if (this.idleCheckIntervalMs <= 0) return false;
				// A model that was given tools can emit progress text and then spend
				// tens of seconds producing a large tool-call argument before the next
				// non-heartbeat frame. Silence is not evidence of a final answer here.
				if (mcpTools.length > 0) return false;
				if (textOutput.length === 0) return false;
				if (toolCallPending || pendingInteractions.size > 0) return false;
				if (pendingMcpCalls.size > 0 || anonymousPendingMcpCalls > 0) return false;
				if (now - lastProgress < requestSettings.streamTailSettleMs) return false;
				stallReport(`tail-settle: answer text silent for ${requestSettings.streamTailSettleMs}ms with nothing pending`);
				traceFrame("tail-settle");
				stopReading();
				return true;
			};
			const idleCheck = setInterval(() => {
				const now = this.now();
				// ADR-0003 order: unanswered interactions, then pending MCP calls, then
				// the existing answer/tool pause rule. Tail-settle only applies when
				// every one of those checks found nothing pending.
				const unanswered = pendingInteractions.size > 0;
				const awaitingMcp = pendingMcpCalls.size > 0 || anonymousPendingMcpCalls > 0;
				const toolsAwaitingCall = mcpTools.length > 0 && textOutput.length > 0 && !toolCallPending
					&& !unanswered && !awaitingMcp;
				const progressTimeoutMs = toolsAwaitingCall
					? Math.max(this.progressTimeoutMs, this.toolProgressTimeoutMs)
					: this.progressTimeoutMs;
				if (now - lastActivity > this.idleTimeoutMs) {
					handleStall("Cursor stream idle timeout");
				} else if (now - lastProgress > progressTimeoutMs) {
					handleStall(`Cursor stream progress timeout: no content for ${progressTimeoutMs}ms`);
				} else if (!unanswered && !awaitingMcp) {
					tryTailSettle(now);
				}
			}, this.idleCheckIntervalMs);
			idleCheck.unref?.();

			try {
				for (;;) {
					const frame = await run.frames.next();
					if (frame === undefined) break;
					lastActivity = this.now();
					traceFrame(describeServerFrame(frame));
					if ((frame.flags & CONNECT_END_STREAM_FLAG) !== 0) {
						const end = parseEndStream(frame.payload);
						if (end !== undefined) {
							terminalErrorEmitted = true;
							yield {
								type: "finish",
								reason: {
									kind: "error",
									failure: {
										message: end.message,
										code: classifyCursorError(`${end.code} ${end.debugCode ?? ""} ${end.message}`),
									},
								},
							};
							streamClosed = true;
							break;
						}
						break;
					}
					const message = decodeAgentServerMessage(frame.payload);
					// Heartbeats keep the connection alive but are not content
					// progress; a server that only pings us (e.g. after an empty
					// partialToolCall placeholder) must still hit the stall timeout
					// instead of leaving the UI spinning forever.
					// Heartbeats and unresolved interaction variants are not content
					// progress; counting them would keep a stalled run alive forever.
					if (!(message.case === "interactionUpdate" && (message.value?.type === "heartbeat" || message.value?.type === "unknown"))) {
						lastProgress = this.now();
					}
					if (message.case === "conversationCheckpointUpdate") {
						// Reader.bytes() returns a view into the frame buffer; copy it before
						// retaining it for a later request. Same as upstream: only break on
						// tool-call checkpoints; answer steps wait for turnEnded.
						persisted.checkpoint = Uint8Array.from(message.value);
						// f5.f2 reports the server's window for this conversation's model;
						// remember it, capped at MAX_CONTEXT_WINDOW, so resolveModel can
						// advertise the effective limit before the next request.
						const usage = decodeCheckpointTokenUsage(persisted.checkpoint);
						if (usage.contextWindow !== undefined) {
							const observedModel = typeof options.model === "string" && options.model.length > 0 ? options.model : (modelInfo?.id ?? activeModel);
							this.#observeContextWindow(observedModel, usage.contextWindow);
							this.#observeContextWindow(activeModel, usage.contextWindow);
							if (typeof requestedModel === "string") this.#observeContextWindow(requestedModel, usage.contextWindow);
						}
						if (toolCallPending) {
							// A checkpoint after mcpArgs closes the tool-call step. Keep the
							// same Run alive; the next DSH step resumes it with McpResult
							// field 11. Cursor does not always send this checkpoint after
							// the burst — the traced hangs have it *before* mcpArgs — so the
							// wait for it is capped by the settle timer armed below.
							streamClosed = true;
							break;
						}
					} else if (message.case === "interactionUpdate") {
						const update = message.value;
						if (update.type === "textDelta") {
							if (update.text.length > 0) {
								textOutput += update.text;
								yield { type: "text-delta", index: TEXT_BLOCK_INDEX, text: update.text };
							}
						} else if (update.type === "thinkingDelta") {
							if (update.text.length > 0) {
								sawReasoningOutput = true;
								yield { type: "reasoning-delta", index: REASONING_BLOCK_INDEX, text: update.text };
							}
						} else if (update.type === "thinkingCompleted") {
							if (update.durationMs > 0) {
								yield progressChunk(`thinking finished after ${(update.durationMs / 1000).toFixed(1)}s`);
							}
						} else if (update.type === "tokenDelta") {
							// Each frame carries the tokens that delta produced, not a
							// running total, so the step's output count is their sum;
							// keeping the last frame reported "1 token" for a paragraph.
							if (Number.isFinite(update.tokens) && update.tokens > 0) outputTokens += update.tokens;
						} else if (update.type === "partialToolCall") {
							// Buffer only. Emitting incomplete tool-call chunks here created
							// nameless DSH tool blocks that competed with real mcpArgs frames.
							if (toolCallBuffer === undefined || toolCallBuffer.id !== update.callId) {
								toolCallBuffer = { id: update.callId, name: "", arguments: "" };
							}
							if (update.argsTextDelta.length > 0) {
								toolCallBuffer.arguments += update.argsTextDelta;
							}
						} else if (update.type === "toolCallStarted") {
							emittedToolCall = true;
							if (update.isMcp === true) {
								const id = normalizeToolCallId(update.callId);
								if (typeof id === "string" && id.length > 0) pendingMcpCalls.add(id);
								else anonymousPendingMcpCalls += 1;
							}
						} else if (update.type === "toolCallCompleted") {
							emittedToolCall = true;
							const id = normalizeToolCallId(update.callId);
							if (typeof id === "string" && id.length > 0) pendingMcpCalls.delete(id);
							else if (anonymousPendingMcpCalls > 0) anonymousPendingMcpCalls -= 1;
						} else if (update.type === "toolCallDelta") {
							emittedToolCall = true;
						} else if (update.type === "turnEnded") {
							// Cursor ends every assistant turn with this update, but it does
							// not reliably close the HTTP/2 stream afterwards: the server can
							// keep the run alive with heartbeats only. Ignoring the update
							// therefore left a finished answer waiting until the progress
							// watchdog aborted the run, and the resulting retryable TIMEOUT
							// made DSH discard the answer the user had already read and
							// re-run the whole step. The trailing conversation checkpoint
							// always arrives before turnEnded, so stopping here keeps
							// everything a later run needs. A pending MCP tool call still
							// waits for its checkpoint so the live bridge stays resumable.
							if (!toolCallPending) break;
						}
					} else if (message.case === "interactionQuery") {
						const query = message.value;
						const response = encodeInteractionRejection(query.id, query.variant);
						if (response === undefined) {
							const error = new Error(`Cursor requested an unsupported interaction_query variant ${query.variant}`);
							this.logger?.warn?.(
								"cursor-subscription: Cursor requested an unsupported interaction_query variant %s; aborting the run",
								query.variant,
							);
							run.abort(error);
							throw error;
						}
						pendingInteractions.set(query.id, query.variant);
						const written = run.writeMessage(response);
						if (written) pendingInteractions.delete(query.id);
						else this.logger?.warn?.("cursor-subscription: could not send interaction_response#%s; run remains pending", query.variant);
						traceFrame(`interactionResponse#${query.variant}`);
						if (written) {
							const label = INTERACTION_VARIANT_LABELS[query.variant] ?? `variant ${query.variant}`;
							yield progressChunk(query.variant === 8
								? `answered Cursor's built-in ${label} request without running it; use the DSH tools instead`
								: `declined Cursor's built-in ${label} request; use the DSH tools instead`);
						}
					} else if (message.case === "kvServerMessage") {
						const kv = message.value;
						if (kv.case === "getBlobArgs") {
							const key = Buffer.from(kv.blobId).toString("hex");
							const blob = blobStore.get(key);
							run.writeMessage(encodeKvClientMessage(encodeGetBlobResult(kv.id, blob)));
						} else if (kv.case === "setBlobArgs") {
							if (kv.blobId !== undefined && kv.blobData !== undefined) {
								const key = Buffer.from(kv.blobId).toString("hex");
								// Reader.bytes() returns views; retain independent copies for both
								// this run's GET handshake and the next run's checkpoint.
								const data = Uint8Array.from(kv.blobData);
								blobStore.set(key, data);
								persisted.blobs.set(key, data);
							}
							// Acknowledge server blob writes; without the reply the
							// run can stall waiting for the handshake to finish.
							run.writeMessage(encodeKvClientMessage(encodeSetBlobResult(kv.id)));
						}
					} else if (message.case === "execServerMessage") {
						const exec = message.value;
						if (exec.case === "requestContextArgs") {
							run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(exec.id, exec.execId, 10, encodeRequestContextResult(mcpTools, requestSettings.disableBuiltinTools))));
							yield progressChunk(`loaded the DSH tool schemas (${mcpTools.length} tools)`);
						} else if (exec.case === "mcpArgs") {
							if (!toolRoundCounted) {
								toolRoundCount++;
								toolRoundCounted = true;
							}
							if (toolRoundCount > requestSettings.maxToolRounds) {
								throw new LlmError(
									`Cursor tool-call safety limit reached after ${requestSettings.maxToolRounds} rounds. The run was stopped to prevent an infinite loop; send a new message to continue if needed.`,
									"TOOL_LIMIT",
								);
							}
							// decodeExecServerMessage nests the parsed McpArgs under
							// `exec.args`: { name, toolCallId, providerIdentifier, toolName, args }.
							const mcp = exec.args ?? {};
							if (pendingMcpCalls.size > 0 || anonymousPendingMcpCalls > 0) {
								let matched = false;
								for (const candidate of new Set([mcp.toolCallId, normalizeToolCallId(mcp.toolCallId), exec.execId])) {
									if (typeof candidate === "string" && candidate.length > 0 && pendingMcpCalls.delete(normalizeToolCallId(candidate))) matched = true;
								}
								if (!matched && anonymousPendingMcpCalls > 0) anonymousPendingMcpCalls -= 1;
							}
							const args = {};
							for (const [key, value] of Object.entries(mcp.args ?? {})) {
								try {
									args[key] = decodeValue(value);
								} catch {
									args[key] = null;
								}
							}
							const candidateName = mcp.toolName || mcp.name;
							const tool = resolveTextTool(candidateName, options.tools ?? []);
							if (tool === undefined) {
								// Cursor occasionally emits empty/placeholder MCP execs around
								// real calls. Reject them immediately so they never become
								// pending bridge entries that later poison the resume path with
								// "Tool result not provided".
								run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(
									exec.id,
									exec.execId,
									11,
									encodeMcpError(`Unknown or unsupported MCP tool: ${candidateName || "(empty)"}`),
								)));
								continue;
							}
							emittedToolCall = true;
							// Cursor may join call-… and fc_… with a newline; keep one DSH id.
							const id = normalizeToolCallId(mcp.toolCallId || exec.execId || crypto.randomUUID());
							const name = tool.name;
							const normalizedArgs = normalizeTextToolArguments(tool, args);
							const argumentsJson = JSON.stringify(normalizedArgs);
							// Parallel MCP calls must use distinct DSH block indexes. Reusing
							// TOOL_BLOCK_INDEX causes the agent loop to keep only one call while
							// pendingExecs still waits for every sibling.
							//
							// Do not yield the tool blocks yet: Cursor often continues the same
							// burst with thinking/text after the first mcpArgs. Emitting here
							// would lock first-appearance order as tool → text → tool, which
							// DeepSeek/Anthropic reject on replay. Hold chunks; flush after the
							// frame loop so thinking/text/progress land first.
							const blockIndex = TOOL_BLOCK_INDEX + pendingExecs.length;
							heldToolCallChunks.push(...buildToolCallChunks(blockIndex, id, name, argumentsJson));
							pendingExecs.push({ id: exec.id, execId: exec.execId, toolCallId: id });
							toolCallPending = true;
							yield progressChunk(`calling the DSH tool ${name}`);
							// Do not close the Run. Cursor usually sends blob writes + a
							// checkpoint right after mcpArgs, which this loop still wants to
							// capture for the persisted session, but the ordering is not
							// guaranteed: traced hangs end with `checkpoint | mcpArgs` and no
							// further frame, which left the step waiting until the progress
							// watchdog aborted it and DSH re-ran the whole step instead of
							// running the tool. Cap the wait; sibling calls of one burst
							// arrive within ~100 ms of each other.
							streamClosed = true;
							armToolCallSettle();
						} else {
							const reply = rejectionFor(exec);
							if (reply !== undefined) {
								if (exec.case === "unknown" && !unknownExecWarned) {
									unknownExecWarned = true;
									this.logger?.warn?.(
										`cursor-subscription: Cursor requested an exec this build does not know (field ${exec.field}); rejected it so the run can continue with MCP tools`,
									);
								}
								run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(exec.id, exec.execId, reply.field, reply.payload)));
								// mcpState is answered as empty success — skip "declined" progress.
								if (reply.silent !== true) {
									yield progressChunk(`native ${nativeToolName(exec)} call declined; using the DSH tools instead`);
								}
							} else if (exec.case === "unknown") {
								this.logger?.warn?.("cursor-subscription: Cursor requested an exec with no addressable field; the run may stall");
							}
						}
					}
				}
			} finally {
				clearInterval(idleCheck);
				clearTimeout(toolCallSettle);
			}

			// Flush held MCP tool blocks after any interleaved thinking/text from
			// the same burst, so the persisted assistant step ends with tool-call*.
			if (!terminalErrorEmitted && heldToolCallChunks.length > 0) {
				for (const chunk of heldToolCallChunks) yield chunk;
			}

			if (!terminalErrorEmitted && !toolCallPending) {
				const textToolCalls = parseTextToolCalls(textOutput, options.tools ?? []);
				for (let index = 0; index < textToolCalls.length; index++) {
					const call = textToolCalls[index];
					const blockIndex = TOOL_BLOCK_INDEX + index;
					for (const chunk of buildToolCallChunks(blockIndex, call.id, call.name, call.arguments)) {
						yield chunk;
					}
				}
				if (textToolCalls.length > 0) {
					emittedToolCall = true;
					streamClosed = true;
				}
			}

			const liveToolBridge = toolCallPending && pendingExecs.length > 0 && !run.finished;
			if (sessionKey !== undefined && (persisted.checkpoint !== undefined || liveToolBridge)) {
				persisted.lastAccessMs = this.now();
				if (liveToolBridge) {
					persisted.bridge = { run, pendingExecs, toolRoundCount };
					bridgeStored = true;
				}
				// Refresh insertion order for simple LRU-style eviction. A checkpoint
				// may reference every retained blob, so prune whole sessions rather than
				// individual blobs. Close an evicted live bridge to avoid socket leaks.
				this.#sessions.delete(sessionKey);
				this.#sessions.set(sessionKey, persisted);
				while (this.#sessions.size > 100) {
					const oldest = this.#sessions.keys().next().value;
					if (oldest === undefined) break;
					this.#sessions.get(oldest)?.bridge?.run.close();
					this.#sessions.delete(oldest);
				}
				// A replayed conversation is rebuilt from DSH history every step, so its
				// checkpoint must not become a hot disk state for the next request.
				if (persisted.checkpoint !== undefined && !replayHistoryEachStep) {
					await this.#savePersistedSession(sessionKey, persisted, requestSettings);
				}
			}

			if (!terminalErrorEmitted) {
				yield {
					type: "usage",
					usage: {
						// Cursor reports the conversation's prompt size in the
						// checkpoint it last sent; zero only while none has arrived.
						inputTokens: decodeCheckpointUsedTokens(persisted.checkpoint) ?? 0,
						outputTokens,
					},
				};
				if (streamClosed && emittedToolCall) {
					yield { type: "finish", reason: { kind: "tool-calls" } };
				} else if (run.trailers && Number(run.trailers["grpc-status"]) > 0) {
					const message = run.trailers["grpc-message"] ?? "Cursor agent run failed";
					yield { type: "finish", reason: { kind: "error", failure: { message, code: classifyCursorError(message) } } };
				} else if (textOutput.length === 0 && !sawReasoningOutput && !emittedToolCall) {
					// An empty stop is a degenerate completion. Treating it as a normal
					// answer silently ends the turn after a concurrent close ended this
					// step's frame stream; EMPTY_RESPONSE is retryable by DSH.
					yield {
						type: "finish",
						reason: {
							kind: "error",
							failure: {
								message: "Cursor returned an empty response with no text, reasoning, or tool call",
								code: "EMPTY_RESPONSE",
							},
						},
					};
				} else {
					yield { type: "finish", reason: { kind: "stop" } };
				}
			}
		} catch (error) {
			if (upstream.aborted) {
				yield {
					type: "finish",
					reason: { kind: "aborted", failure: { message: "Cursor request aborted by caller", code: "ABORTED" } },
				};
			} else if (error instanceof LlmError) {
				yield { type: "finish", reason: { kind: "error", failure: { message: error.message, code: error.code } } };
			} else {
				const message = error instanceof Error ? error.message : String(error);
				const code = typeof error?.code === "string" && error.code.length > 0 ? error.code : undefined;
				const classified = classifyCursorError(code === undefined || message.includes(code) ? message : `${code} ${message}`);
				yield { type: "finish", reason: { kind: "error", failure: { message, code: classified } } };
			}
		} finally {
			if (abortRun !== undefined) upstream.removeEventListener("abort", abortRun);
			consumer.abort("cursor stream consumer stopped");
			if (!bridgeStored) run?.close();
		}
	}
}

/**
 * Parse a Connect end-stream frame into a structured error. Cursor's agent
 * errors carry a `debug` payload with a stable code and human-readable
 * `title`/`detail`; extracting those gives the user the real reason instead of
 * a bare `resource_exhausted`.
 * @returns {undefined | {code: string, debugCode?: string, message: string}}
 */
export function parseEndStream(payload) {
	try {
		const json = JSON.parse(new TextDecoder().decode(payload));
		const error = json?.error;
		if (!error) return undefined;
		const code = typeof error.code === "string" ? error.code : "unknown";
		let debugCode;
		let title;
		let detail;
		if (Array.isArray(error.details)) {
			for (const entry of error.details) {
				if (!record(entry) || !record(entry.debug)) continue;
				if (typeof entry.debug.error === "string") debugCode = entry.debug.error;
				const details = record(entry.debug.details) ? entry.debug.details : undefined;
				if (details !== undefined) {
					if (typeof details.title === "string") title = details.title;
					if (typeof details.detail === "string") detail = details.detail;
				}
			}
		}
		const fallback = typeof error.message === "string" && error.message.length > 0 ? error.message : undefined;
		const message = [title, detail].filter((part) => typeof part === "string" && part.length > 0).join(" ")
			|| (debugCode !== undefined ? `Cursor: ${debugCode}` : undefined)
			|| (fallback !== undefined ? `Cursor agent error ${code}: ${fallback}` : `Cursor agent error ${code}`);
		return { code, debugCode, message };
	} catch {
		return undefined;
	}
}

/** Transport error codes worth retrying before any response header is received. */
const RETRYABLE_CONNECT_CODES = Object.freeze([
	"ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EPIPE",
	"EHOSTUNREACH", "ENETUNREACH", "ERR_HTTP2_STREAM_CANCEL", "ERR_HTTP2_GOAWAY_SESSION", "ERR_HTTP2_SESSION_ERROR",
]);
/** Error messages (Node and AgentRun) that identify a transient pre-response transport failure. */
const RETRYABLE_CONNECT_MESSAGES = Object.freeze(["pending stream", "Cursor HTTP response timeout"]);

/**
 * Whether an error raised while starting a run, writing its request or waiting
 * for response headers is a transient transport failure that may be retried.
 * Inspects `error.code`, `error.cause.code` and `error.message` for the known
 * DNS, connect, reset, HTTP/2 pre-response codes and timeout messages.
 * @param {unknown} error Error thrown by the transport or AgentRun.
 * @returns {boolean} True when another connect attempt may succeed.
 */
export function isRetryableConnectError(error) {
	const candidates = [];
	for (const value of [error?.code, error?.cause?.code, error?.message]) {
		if (typeof value === "string" && value.length > 0) candidates.push(value);
	}
	if (candidates.length === 0) return false;
	for (const candidate of candidates) {
		for (const code of RETRYABLE_CONNECT_CODES) {
			if (candidate === code) return true;
			if (new RegExp(`(?:^|[^A-Z0-9_])${code}(?:$|[^A-Z0-9_])`).test(candidate)) return true;
		}
		for (const needle of RETRYABLE_CONNECT_MESSAGES) {
			if (candidate.includes(needle)) return true;
		}
	}
	return false;
}

/** Short log label of a connect failure: its code when present, else its message. */
function describeConnectError(error) {
	const code = error?.code ?? error?.cause?.code;
	const detail = typeof code === "string" && code.length > 0 ? code : error instanceof Error ? error.message : String(error);
	return detail.slice(0, 120);
}

export function classifyCursorError(message) {
	if (/\b(?:401|403)\b|unauth|invalid.*(?:key|token|credential)/i.test(message)) return "AUTH";
	if (/rate.?limit|\b429\b|quota|resource_exhausted|spend.?limit|usage limit|exceeded/i.test(message)) return "RATE_LIMIT";
	if (/\b400\b|invalid.?request/i.test(message)) return "INVALID_REQUEST";
	if (/\b408\b|timeout|timed out|ETIMEDOUT/i.test(message)) return "TIMEOUT";
	if (/\b5\d\d\b|internal/i.test(message)) return "SERVER";
	if (/\b(?:network|connection|socket|fetch|ECONN|http2|pending stream|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|ERR_HTTP2_)/i.test(message)) return "TRANSPORT";
	return "CURSOR_ERROR";
}

/**
 * Build the exec-client reply for a native Cursor tool we reject.
 *
 * `ExecClientMessage` numbers its result variants exactly like
 * `ExecServerMessage` numbers its exec variants, which is what lets an exec
 * this build cannot name still be answered: reply on the exec's own field.
 * Every unanswered exec leaves the server waiting for its result, and that
 * wait is what the user sees as a turn that ends right after the model says
 * what it is about to do — the progress watchdog aborts the step and only the
 * preamble text survives.
 */
export function rejectionFor(exec) {
	switch (exec.case) {
		case "readArgs":
			return { field: 7, payload: encodeReadRejected(exec.path, TOOL_REJECT_REASON) };
		case "lsArgs":
			return { field: 8, payload: encodeLsRejected(exec.path, TOOL_REJECT_REASON) };
		case "grepArgs":
			return { field: 5, payload: encodeGrepError(TOOL_REJECT_REASON) };
		case "writeArgs":
			return { field: 3, payload: encodeWriteRejected(exec.path, TOOL_REJECT_REASON) };
		case "deleteArgs":
			return { field: 4, payload: encodeDeleteRejected(exec.path, TOOL_REJECT_REASON) };
		case "shellArgs":
			// Non-streaming shell exec replies with ShellResult (field 2).
			return { field: 2, payload: encodeShellRejectedResult(undefined, undefined, TOOL_REJECT_REASON) };
		case "shellStreamArgs":
			// Streaming shell exec replies with ShellStream (field 14); a
			// ShellResult here leaves the server waiting for the stream.
			return { field: 14, payload: encodeShellStreamRejected(undefined, undefined, TOOL_REJECT_REASON) };
		case "backgroundShellSpawnArgs":
			return { field: 16, payload: encodeBackgroundShellRejectedResult(undefined, undefined, TOOL_REJECT_REASON) };
		case "fetchArgs":
			return { field: 20, payload: encodeFetchError(exec.url, TOOL_REJECT_REASON) };
		case "writeShellStdinArgs":
			return { field: 23, payload: encodeWriteShellStdinError(TOOL_REJECT_REASON) };
		case "diagnosticsArgs":
			return { field: 9, payload: encodeDiagnosticsResult(), silent: true };
		case "recordScreenArgs":
			return { field: 21, payload: encodeMcpError("Screen recording is not available") };
		case "computerUseArgs":
			return { field: 22, payload: encodeMcpError("Computer use is not available") };
		case "listMcpResourcesExecArgs":
			return { field: 17, payload: encodeMcpError("MCP resources are not available") };
		case "readMcpResourceExecArgs":
			return { field: 18, payload: encodeMcpError("MCP resources are not available") };
		case "mcpStateExecArgs":
			// Empty success: zero MCP servers, tools already live on request_context.
			return { field: 36, payload: encodeMcpStateSuccess(), silent: true };
		case "unknown": {
			// Cursor adds exec variants without notice. Answer on the exec's own
			// field with the generic error shape, so the model learns the tool is
			// unavailable and falls back to the MCP tools; live probing shows
			// every coherent reply resumes the run while silence stalls it.
			if (typeof exec.field !== "number") return undefined;
			const resultField = EXEC_RESULT_FIELD_OVERRIDES.get(exec.field) ?? exec.field;
			return { field: resultField, payload: encodeMcpError(TOOL_REJECT_REASON) };
		}
		default:
			return undefined;
	}
}
//#endregion

//#region apply
export function apply(ctx, config = {}) {
	// DSH 0.1.7 composes a plugin's settings section from its own Config, so
	// there is no section to register: the entry id is the namespace, the
	// `.volatile()` fields above are the editable surface, and `config` holds
	// live references rather than a snapshot. All that is left to state is the
	// page policy — this plugin ships its own Settings → Cursor panel, so the
	// generated form stays off.
	//
	// `configure` replaced `installSection`, which took a namespace, a schema,
	// and a `setSource` callback to track edits. A DSH build without it (the
	// 0.1.5 stable line) keeps the Cursor provider and loses only the settings
	// page, rather than failing the whole entry at boot the way an unguarded
	// call to a removed method does.
	ctx.inject(["settings"], (settingsCtx) => {
		settingsCtx.effect(() => {
			const settings = settingsCtx.settings;
			if (typeof settings.configure !== "function") return undefined;
			return settings.configure({ auto: false }, ctx.fiber);
		});
	});
	const readSettings = () => resolveCursorSettings(config);
	const readSettingsView = () => {
		const value = readSettings();
		const descriptor = ctx.get("settings")?.describe({ redactSecrets: true })
			.find((entry) => entry.ns === SETTINGS_NAMESPACE);
		return { ...value, revision: descriptor?.revision ?? 0 };
	};
	const settingsController = {
		read: readSettingsView,
		update: async (patch, expectedRevision) => {
			resolveCursorSettings({ ...readSettings(), ...patch });
			const service = ctx.get("settings");
			if (service === undefined) throw new Error("Cursor settings storage is unavailable");
			await service.update(SETTINGS_NAMESPACE, patch, expectedRevision);
			return readSettingsView();
		},
	};
	const store = new CursorCredentialStore(ctx.credentials, CREDENTIAL_REF);
	const auth = new CursorAuthService(store, { logger: ctx.logger });
	// Created before the adapter: the adapter probes usage per step to decide
	// whether the named-model pool still has room, so it needs the reader.
	const usageReader = new CursorUsageReader(auth, { logger: ctx.logger });
	const adapter = new CursorAdapter({
		auth,
		settings: readSettings,
		resolveAttachments: () => ctx.get("attachments"),
		usageReader,
		logger: ctx.logger,
	});
	ctx.llm.registerAdapter([PROVIDER], adapter);
	// Must run for every provider: Cursor writes the dual ids, but DeepSeek (and
	// other Anthropic-shaped routes) are the ones that reject the history later.
	installToolCallIdSanitizer(ctx);

	const coordinator = new CursorLoginCoordinator(auth, { logger: ctx.logger });
	const handler = createCursorRpcHandler(coordinator, {
		openExternal: openCursorAuthUrl,
		usageReader,
		modelsProvider: adapter,
		settings: settingsController,
	});
	// Mount the loopback account channel through Connection. `rpc.handle`
	// registers the channel on the Context that reads the Connection service,
	// but resolves that Context's `webServer` through the providing plugin's own
	// scope, so it only works while the Connection plugin itself declares
	// `webServer`. @deepseek-ai/dsh-client-connection 0.1.5-rc.1 declares
	// `credentials` alone and mounts `/api` from a nested `webServer` Context, so
	// `rpc.handle` fails the entire plugin tree with
	// `cannot get property "webServer" without inject`. Calling the same registry
	// method Connection uses internally with an explicit owner Context that
	// declares `webServer` reuses Connection's envelope, trust fence, and browser
	// authentication, and keeps the route on this plugin's fiber. Fall back to
	// the public `rpc.handle` if that registry method ever disappears.
	//
	// The route-options argument is version-dependent. 0.1.x declared
	// `register(owner, channel, handler, options)` and
	// `handle(channel, handler, options)`, where `{ authority: "loopback" }`
	// pinned the channel to the loopback authority even on a deployment that
	// serves other channels from `trustedHosts`. 0.2.0-rc.2 dropped the
	// parameter: `register(owner, channel, handler)` and
	// `handle(channel, handler)` fence every channel through one service-level
	// check (loopback or a configured trusted authority, then browser
	// authentication), so there is no per-route pin left to state and a fourth
	// argument would be silently ignored. Pass the option only to a build that
	// still declares it, so the older line keeps its narrower fence instead of
	// drifting on an argument nobody reads.
	ctx.inject(["connection", "webServer"], (webCtx) => {
		const connection = webCtx.connection;
		webCtx.effect(() => {
			if (typeof connection.register === "function") {
				const routeOptions = connection.register.length >= 4 ? [LOOPBACK_RPC] : [];
				return connection.register(webCtx, CHANNEL, handler, ...routeOptions);
			}
			const routeOptions = connection.rpc.handle.length >= 3 ? [LOOPBACK_RPC] : [];
			return connection.rpc.handle(CHANNEL, handler, ...routeOptions);
		}, "cursor-subscription: loopback account RPC");
	});
}
//#endregion
