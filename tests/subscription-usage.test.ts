import { expect, test } from "bun:test";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import {
	readClaudeUsage,
	formatSubscriptionRows,
	parseClaudeUsage,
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
