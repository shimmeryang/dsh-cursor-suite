/**
 * CursorUsageReader uses Cursor's Bearer-authenticated DashboardService JSON
 * endpoints, not the cursor.com browser-session endpoints that answer with a
 * Vercel bot challenge. These tests inject fetch and never touch the network.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	CursorUsageReader,
	USAGE_CURRENT_PERIOD_URL,
	USAGE_PLAN_INFO_URL,
	USAGE_EVENTS_URL,
	USAGE_LEGACY_URL,
	parseCurrentPeriodUsage,
	parseUsagePlanInfo,
	isUsageChallengeResponse,
} from "./index.js";

function fakeResponse(status, body, extraHeaders = {}) {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const headers = { "content-type": "application/json", ...extraHeaders };
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
		text: async () => text,
	};
}

function routedFetch(routes) {
	const calls = [];
	const fetch = async (url, init = {}) => {
		calls.push({ url, init });
		const route = routes[url];
		if (route === undefined) throw new Error("unexpected URL " + url);
		return typeof route === "function" ? route(url, init) : route;
	};
	return { calls, fetch };
}

const NOW = 1_797_406_241_891;
const START = "1796054795000";
const END = "1798646795000";
const credential = { type: "oauth", access: "test-access-only", refresh: "test-refresh-only", expires: NOW + 3_600_000 };
const auth = { credential: async () => ({ ...credential }) };

test("CursorUsageReader reads DashboardService with Bearer auth and projects usage", async () => {
	const current = {
		billingCycleStart: START,
		billingCycleEnd: END,
		planUsage: {
			totalSpend: 10000,
			includedSpend: 5000,
			limit: 20000,
			autoPercentUsed: 12.5,
			apiPercentUsed: 34.5,
			totalPercentUsed: 23.4,
		},
		spendLimitUsage: {
			totalSpend: 4500,
			pooledLimit: "50000",
			pooledUsed: 4000,
			pooledRemaining: "46000",
			individualLimit: 10000,
			individualRemaining: 9000,
			limitType: "team",
		},
	};
	const planInfo = { planInfo: { planName: "Team", price: "$40/mo" } };
	const events = {
		aggregations: [
			{ modelIntent: "grok-4.7-high", tier: 2, totalCents: 4500, inputTokens: "100", outputTokens: "20" },
			{ modelIntent: "gemini-4-neon-high", tier: 1, totalCents: 3500, inputTokens: "50" },
		],
	};
	const legacy = { "gpt-4": { numRequests: 0, maxRequestUsage: null } };
	const { fetch, calls } = routedFetch({
		[USAGE_CURRENT_PERIOD_URL]: fakeResponse(200, current),
		[USAGE_PLAN_INFO_URL]: fakeResponse(200, planInfo),
		[USAGE_EVENTS_URL]: fakeResponse(200, events),
		[USAGE_LEGACY_URL]: fakeResponse(200, legacy),
	});
	const reader = new CursorUsageReader(auth, { fetch, now: () => NOW });

	const usage = await reader.read({ force: true });
	assert.equal(usage.fetchedAt, NOW);
	assert.equal(usage.membershipType, "Team");
	assert.equal(usage.isTeam, true);
	assert.equal(usage.billingCycle.start, new Date(Number(START)).toISOString());
	assert.equal(usage.billingCycle.end, new Date(Number(END)).toISOString());
	assert.equal(usage.billingCycle.daysLeft, 15);
	assert.deepEqual(usage.plan, { totalPercentUsed: 23.4, autoPercentUsed: 12.5, apiPercentUsed: 34.5 });
	assert.deepEqual(usage.teamOnDemand, { usedDollars: 40, limitDollars: 500, remainingDollars: 460 });
	assert.deepEqual(usage.individualOnDemand, { usedDollars: 10, limitDollars: 100, remainingDollars: 90 });
	assert.deepEqual(usage.pools, {
		auto: { pct: 12.5, tokens: 120 },
		api: { pct: 34.5, tokens: 50 },
	});
	assert.deepEqual(usage.models.map(({ id, pool, spentDollars, tokens, pct }) => ({ id, pool, spentDollars, tokens, pct })), [
		{ id: "grok-4.7-high", pool: "auto", spentDollars: 45, tokens: 120, pct: 12.5 },
		{ id: "gemini-4-neon-high", pool: "api", spentDollars: 35, tokens: 50, pct: 34.5 },
	]);
	assert.equal(usage.includedRequests, undefined, "team plans without a request quota keep the optional row absent");

	assert.equal(calls.length, 4);
	const byUrl = new Map(calls.map(({ url, init }) => [url, init]));
	assert.equal(byUrl.get(USAGE_CURRENT_PERIOD_URL).method, "POST");
	assert.equal(byUrl.get(USAGE_CURRENT_PERIOD_URL).body, "{}");
	assert.equal(byUrl.get(USAGE_PLAN_INFO_URL).method, "POST");
	assert.equal(byUrl.get(USAGE_EVENTS_URL).method, "POST");
	assert.equal(byUrl.get(USAGE_LEGACY_URL).method, "GET");
	assert.equal(byUrl.get(USAGE_LEGACY_URL).body, undefined);
	for (const { url, init } of calls) {
		assert.ok(url.startsWith("https://api2.cursor.sh/"));
		assert.equal(init.headers.authorization, "Bearer test-access-only");
		assert.equal(init.headers["connect-protocol-version"], "1");
		assert.equal(init.headers.cookie, undefined);
		assert.equal(init.headers.origin, undefined);
		assert.equal(init.headers.referer, undefined);
	}
});

test("CursorUsageReader keeps legacy request counts for a user plan", async () => {
	const current = {
		billingCycleStart: START,
		billingCycleEnd: END,
		planUsage: {
			includedSpend: 100,
			limit: 2000,
			totalPercentUsed: 2,
			autoPercentUsed: 1,
			apiPercentUsed: 3,
		},
		spendLimitUsage: {
			totalSpend: 100,
			individualLimit: 1000,
			individualRemaining: 900,
			limitType: "user",
		},
	};
	const { fetch } = routedFetch({
		[USAGE_CURRENT_PERIOD_URL]: fakeResponse(200, current),
		[USAGE_PLAN_INFO_URL]: fakeResponse(200, { planInfo: { planName: "Pro" } }),
		[USAGE_EVENTS_URL]: fakeResponse(200, { aggregations: [] }),
		[USAGE_LEGACY_URL]: fakeResponse(200, { "gpt-4": { numRequests: 120, maxRequestUsage: 500 } }),
	});
	const reader = new CursorUsageReader(auth, { fetch, now: () => NOW });
	const usage = await reader.read({ force: true });
	assert.equal(usage.membershipType, "Pro");
	assert.equal(usage.isTeam, undefined);
	assert.deepEqual(usage.includedRequests, { used: 120, limit: 500, remaining: 380, pct: 24 });
	assert.deepEqual(usage.individualOnDemand, { usedDollars: 1, limitDollars: 10, remainingDollars: 9 });
	assert.deepEqual(usage.models, []);
});

test("DashboardService request failure falls back to the legacy request bucket", async () => {
	const fetch = async (url) => {
		if (url === USAGE_LEGACY_URL) {
			return fakeResponse(200, { "gpt-4": { numRequests: 50, maxRequestUsage: 500 } });
		}
		return fakeResponse(503, { error: "unavailable" });
	};
	const reader = new CursorUsageReader(auth, { fetch, now: () => NOW });
	const usage = await reader.read({ force: true });
	assert.equal(usage.membershipType, undefined);
	assert.equal(usage.plan, undefined);
	assert.deepEqual(usage.includedRequests, { used: 50, limit: 500, remaining: 450, pct: 10 });
	assert.deepEqual(usage.models, []);
});

test("Vercel bot challenges produce a distinct diagnostic error", async () => {
	assert.equal(isUsageChallengeResponse(403, { get: (name) => name === "vc" ? "challenge" : null }, ""), true);
	assert.equal(isUsageChallengeResponse(403, { get: () => null }, JSON.stringify({ error: { code: "challenge" } })), true);
	assert.equal(isUsageChallengeResponse(403, {}, ""), false);
	assert.equal(isUsageChallengeResponse(500, { get: () => "challenge" }, ""), false);

	const challengeBody = { error: { code: "challenge", message: "This request requires a challenge to be completed." } };
	const fetch = async () => fakeResponse(403, challengeBody, { vc: "challenge", server: "Vercel" });
	const reader = new CursorUsageReader(auth, { fetch, now: () => NOW });
	await assert.rejects(reader.read({ force: true }), (error) => {
		assert.match(error.message, /Vercel challenge/);
		assert.match(error.message, /HTTP 403/);
		assert.equal(error.code, "CURSOR_USAGE_CHALLENGE");
		return true;
	});
});

test("DashboardService payload helpers tolerate missing and malformed values", () => {
	assert.deepEqual(parseUsagePlanInfo(undefined), {});
	assert.deepEqual(parseUsagePlanInfo({ planInfo: { planName: " Ultra " } }), { membershipType: "Ultra" });
	assert.deepEqual(parseUsagePlanInfo({ planInfo: { planName: "" } }), {});
	assert.deepEqual(parseCurrentPeriodUsage(undefined), {});
	const parsed = parseCurrentPeriodUsage({
		billingCycleStart: "not-a-date",
		billingCycleEnd: String(Number(END)),
		planUsage: { autoPercentUsed: "12.5", apiPercentUsed: null },
	});
	assert.equal(parsed.billingCycleStart, undefined);
	assert.equal(parsed.billingCycleEnd, new Date(Number(END)).toISOString());
	assert.equal(parsed.autoPercentUsed, 12.5);
	assert.equal(parsed.apiPercentUsed, undefined);
});
