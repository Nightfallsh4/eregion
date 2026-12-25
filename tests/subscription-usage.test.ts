import { expect, test } from "bun:test";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import {
	readClaudeUsage,
	formatSubscriptionRows,
	parseClaudeUsage,
	parseClaudeResponseWindows,
	formatClaudeResponseUsage,
	relevantWindows,
} from "../extensions/eregion/global/subscription-usage.js";

const now = Date.parse("2026-12-25T17:00:00Z");
const body = {
	five_hour: { utilization: 50, resets_at: "2026-12-25T18:00:00Z" },
	seven_day: { utilization: 15, resets_at: "2026-12-26T17:00:00Z" },
	seven_day_sonnet: { utilization: 100, resets_at: "2026-12-26T17:00:00Z" },
	seven_day_opus: null,
	extra_usage: { is_enabled: false },
};

test("Claude shared and model-scoped windows are reported in a second ordered row", () => {
	const usage = parseClaudeUsage(body);
	expect(usage?.map((window) => [window.id, window.remainingPercent])).toEqual([
		["five_hour", 50],
		["seven_day", 85],
		["seven_day_sonnet", 0],
	]);
	const [openai, claude] = formatSubscriptionRows(
		"OpenAI limits: unavailable",
		{ state: "available", windows: usage ?? [], observedAt: now },
		now,
	);
	expect(openai).toBe("OpenAI limits: unavailable");
	expect(claude).toContain("Claude: 5h: 50%, 1H 0M");
	expect(claude).toContain("Weekly (Sonnet): 0%");
	expect(
		formatSubscriptionRows(
			openai,
			{ state: "available", windows: usage ?? [], observedAt: now },
			now + 180_000,
		)[1],
	).toContain("unavailable");
	expect(
		parseClaudeUsage({ extra_usage: { is_enabled: true } }),
	).toBeUndefined();
	expect(
		parseClaudeUsage({
			five_hour: null,
			seven_day: { utilization: 0, resets_at: null },
		}),
	).toEqual([
		{ id: "seven_day", label: "Weekly", remainingPercent: 100, resetAt: 0 },
	]);
});

test("Claude response headers report only valid windows and never imply a reset refreshed usage", () => {
	const headers = {
		"anthropic-ratelimit-unified-5h-utilization": "0.0",
		"anthropic-ratelimit-unified-5h-reset": "1798188600",
		"anthropic-ratelimit-unified-7d-utilization": "0.07",
		"anthropic-ratelimit-unified-7d-reset": "1798311600",
	};
	const windows = parseClaudeResponseWindows(headers);
	expect(windows).toEqual([
		{
			id: "five_hour",
			label: "5h",
			remainingPercent: 100,
			resetAt: 1798188600000,
		},
		{
			id: "seven_day",
			label: "Weekly",
			remainingPercent: 93,
			resetAt: 1798311600000,
		},
	]);
	expect(formatClaudeResponseUsage(windows, 1798188600000)).toContain(
		"5h: 100%, reset time passed",
	);
	expect(
		parseClaudeResponseWindows({
			...headers,
			"anthropic-ratelimit-unified-5h-utilization": "7",
			"anthropic-ratelimit-unified-7d-reset": "invalid",
		}),
	).toEqual([]);
});

function registry(
	oauth: boolean,
	token = "sk-ant-oat01-fixture",
): ExtensionContext["modelRegistry"] {
	return {
		getAll: () => [{ provider: "anthropic", id: "claude-sonnet" }],
		isUsingOAuth: () => oauth,
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: token }),
	} as unknown as ExtensionContext["modelRegistry"];
}

test("an Anthropic HTTP failure reports its status without exposing the response body", async () => {
	const usage = await readClaudeUsage(
		registry(true),
		async () => new Response("private-response-body", { status: 429 }),
	);
	const [, claude] = formatSubscriptionRows(
		"OpenAI limits: unavailable",
		usage,
	);
	expect(usage.state).toBe("unknown");
	expect(claude).toContain("Claude usage refresh rate-limited (HTTP 429");
	expect(claude).not.toContain("private-response-body");
});

test("Claude holds a shared cooldown and shows last-known windows without allowing recovery", async () => {
	let clock = now;
	let requests = 0;
	const auth = registry(true);
	const request = async () => {
		requests++;
		return requests === 2
			? new Response(null, { status: 429, headers: { "retry-after": "90" } })
			: Response.json(body);
	};
	const refresh = () => readClaudeUsage(auth, request, undefined, () => clock);
	await Promise.all([refresh(), refresh()]);
	expect(requests).toBe(1);
	const limited = await refresh();
	clock += 89_000;
	expect(await refresh()).toEqual(limited);
	expect(requests).toBe(2);
	expect(
		formatSubscriptionRows("OpenAI limits: unavailable", limited, clock)[1],
	).toContain("stale: 5h: 50%");
	expect(relevantWindows(limited, "claude-sonnet", clock)).toEqual([]);
	clock += 1000;
	expect((await refresh()).state).toBe("available");
	expect(requests).toBe(3);
});

test("Claude backs off after consecutive 429 responses with no Retry-After", async () => {
	let clock = now;
	let requests = 0;
	const auth = registry(true);
	const refresh = () =>
		readClaudeUsage(
			auth,
			async () => {
				requests++;
				return new Response(null, { status: 429 });
			},
			undefined,
			() => clock,
		);
	await refresh();
	clock += 60_000;
	await refresh();
	clock += 119_000;
	await refresh();
	expect(requests).toBe(2);
	clock += 1000;
	await refresh();
	expect(requests).toBe(3);
});

test("only effective Claude subscription auth can reach the quota feed", async () => {
	let requests = 0;
	const fakeFetch = async (url: string, init?: RequestInit) => {
		requests++;
		expect(url).toBe("https://api.anthropic.com/api/oauth/usage");
		expect(new Headers(init?.headers).get("authorization")).toBe(
			"Bearer sk-ant-oat01-fixture",
		);
		return Response.json(body);
	};
	expect((await readClaudeUsage(registry(false), fakeFetch)).state).toBe(
		"logged-out",
	);
	expect(
		(await readClaudeUsage(registry(true, "sk-ant-api03-fixture"), fakeFetch))
			.state,
	).toBe("logged-out");
	expect(requests).toBe(0);
	expect((await readClaudeUsage(registry(true), fakeFetch)).state).toBe(
		"available",
	);
	expect(requests).toBe(1);
});
