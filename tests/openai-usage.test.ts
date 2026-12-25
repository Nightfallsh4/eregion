import assert from "node:assert/strict";
import { test } from "node:test";

const {
	default: openAIUsageExtension,
	formatOpenAIUsage,
	parseOpenAIUsage,
} = await import("../extensions/eregion/global/openai-usage.ts");

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function usageResponse() {
	return {
		rate_limit: {
			primary_window: {
				used_percent: 42,
				reset_at: (NOW + (2 * 60 + 23) * 60_000) / 1_000,
			},
			secondary_window: {
				used_percent: 16,
				reset_at: (NOW + (5 * 24 * 60 + 3 * 60) * 60_000) / 1_000,
			},
		},
	};
}

test("parses ChatGPT's rolling windows and formats remaining capacity", () => {
	const usage = parseOpenAIUsage(usageResponse());
	assert.deepEqual(usage, {
		fiveHour: { remainingPercent: 58, resetAt: NOW + 143 * 60_000 },
		weekly: { remainingPercent: 84, resetAt: NOW + 7_380 * 60_000 },
	});
	assert.ok(usage);
	assert.equal(
		formatOpenAIUsage(usage, NOW),
		"5h: 58%, 2H 23M till reset · Weekly: 84%, 5D 3H till reset",
	);
});

test("startup refreshes OpenAI and Claude usage only updates from a Claude response", async (t) => {
	type Callback = (...args: unknown[]) => unknown;
	const handlers = new Map<string, Callback>();
	const commands = new Map<string, Callback>();
	const frames: string[][] = [];
	const requests: string[] = [];
	const originalFetch = globalThis.fetch;
	const reset = new Date(Date.now() + 60_000).toISOString();
	globalThis.fetch = (async (input: string | Request) => {
		requests.push(
			new URL(input instanceof Request ? input.url : input).hostname,
		);
		if (input instanceof Request)
			return new Response(null, {
				headers: {
					"anthropic-ratelimit-unified-5h-utilization": "0.10",
					"anthropic-ratelimit-unified-5h-reset": String(
						Math.ceil(Date.parse(reset) / 1000),
					),
				},
			});
		return Response.json(usageResponse());
	}) as typeof fetch;
	t.after(() => {
		globalThis.fetch = originalFetch;
		handlers.get("session_shutdown")?.();
	});
	openAIUsageExtension({
		on: (name: string, handler: Callback) => handlers.set(name, handler),
		registerCommand: (name: string, command: { handler: Callback }) =>
			commands.set(name, command.handler),
	} as never);
	const ctx = {
		hasUI: true,
		modelRegistry: {
			getAll: () => [{ provider: "openai-codex" }, { provider: "anthropic" }],
			isUsingOAuth: () => true,
			getApiKeyAndHeaders: async ({ provider }: { provider: string }) => ({
				ok: true,
				apiKey:
					provider === "anthropic" ? "sk-ant-oat-fixture" : "codex-fixture",
			}),
			getApiKeyForProvider: async () => "codex-fixture",
		},
		model: { provider: "anthropic" },
		ui: { setWidget: (_id: string, rows: string[]) => frames.push(rows) },
	};
	handlers.get("model_select")?.({ model: { provider: "anthropic" } }, ctx);
	handlers.get("session_start")?.({ reason: "startup" }, ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.match(frames.at(-1)?.[0] ?? "", /^OpenAI: 5h: 58%/);
	assert.match(frames.at(-1)?.[1] ?? "", /waiting for a Claude response/i);
	assert.match(frames[0]?.[0] ?? "", /checking/i);
	assert.deepEqual(requests, ["chatgpt.com"]);
	const event = {
		status: 200,
		headers: {
			"anthropic-ratelimit-unified-5h-utilization": "0.25",
			"anthropic-ratelimit-unified-5h-reset": String(
				Math.ceil(Date.parse(reset) / 1000),
			),
		},
	};
	const onResponse = handlers.get("after_provider_response");
	assert.ok(onResponse);
	await onResponse(event, { ...ctx, model: { provider: "openai-codex" } });
	assert.match(frames.at(-1)?.[1] ?? "", /waiting for a Claude response/i);
	await onResponse(event, ctx);
	assert.match(frames.at(-1)?.[1] ?? "", /^Claude \(last response\): 5h: 75%/);
	requests.length = 0;
	assert.equal(commands.has("openai-usage"), false);
	const update = commands.get("update-usage");
	assert.ok(update);
	await update("", ctx);
	assert.deepEqual(requests, ["chatgpt.com"]);
	assert.match(frames.at(-1)?.[1] ?? "", /^Claude \(last response\): 5h: 75%/);
	requests.length = 0;
	await update("claude", ctx);
	assert.deepEqual(requests, [], "probe cannot send without confirmation");
	const pingCtx = {
		...ctx,
		isIdle: () => true,
		modelRegistry: {
			...ctx.modelRegistry,
			getAll: () => [
				{
					provider: "anthropic",
					id: "claude-haiku-4-5",
					api: "anthropic-messages",
					baseUrl: "https://api.anthropic.com",
				},
			],
			streamSimple: (
				model: { id: string },
				context: { messages: { content: string }[] },
				options: { apiKey: string; maxRetries: number; fetch: typeof fetch },
			) => {
				assert.equal(model.id, "claude-haiku-4-5");
				assert.deepEqual(
					context.messages.map(({ content }) => content),
					["ping"],
				);
				assert.equal(options.maxRetries, 0);
				return {
					result: async () => {
						const request = () =>
							options.fetch("https://api.anthropic.com/v1/messages?beta=true", {
								method: "POST",
								headers: { authorization: `Bearer ${options.apiKey}` },
							});
						await request();
						await assert.rejects(request());
					},
				};
			},
		},
		ui: { ...ctx.ui, confirm: async () => false, notify: () => undefined },
	};
	await update("claude", pingCtx);
	assert.deepEqual(requests, []);
	await update("claude", {
		...pingCtx,
		ui: { ...pingCtx.ui, confirm: async () => true },
	});
	assert.deepEqual(requests, ["api.anthropic.com"]);
	assert.match(frames.at(-1)?.[1] ?? "", /^Claude \(last response\): 5h: 90%/);
});

test("rejects incomplete or malformed usage responses", () => {
	assert.equal(parseOpenAIUsage({}), undefined);
	assert.equal(
		parseOpenAIUsage({
			rate_limit: { primary_window: { used_percent: 10, reset_at: 1 } },
		}),
		undefined,
	);
});

test("waits for an exhausted five-hour window before resuming the session", async (t) => {
	type Callback = (...args: unknown[]) => unknown;
	const handlers = new Map<string, Callback>();
	const statuses: string[] = [];
	const messages: unknown[] = [];
	const pi = {
		on(name: string, handler: Callback) {
			handlers.set(name, handler);
		},
		registerCommand() {},
		sendMessage(message: unknown, options: unknown) {
			messages.push({ message, options });
		},
	};
	const originalFetch = globalThis.fetch;
	const resetAt = Date.now() + 100;
	let usageFetches = 0;
	globalThis.fetch = (async () => {
		usageFetches++;
		const usedPercent = usageFetches <= 2 ? 100 : 40;
		return new Response(
			JSON.stringify({
				rate_limit: {
					primary_window: {
						used_percent: usedPercent,
						reset_at: resetAt / 1_000,
					},
					secondary_window: {
						used_percent: 0,
						reset_at: (resetAt + 60_000) / 1_000,
					},
				},
			}),
			{ status: 200 },
		);
	}) as unknown as typeof fetch;
	t.after(() => {
		globalThis.fetch = originalFetch;
	});
	openAIUsageExtension(pi as never);
	const ctx = {
		hasUI: true,
		model: { provider: "openai-codex" },
		modelRegistry: { getApiKeyForProvider: async () => "token" },
		ui: { setStatus: (_key: string, value: string) => statuses.push(value) },
	};
	handlers.get("session_start")?.({}, ctx);
	await handlers.get("after_provider_response")?.(
		{ status: 429, headers: {} },
		ctx,
	);
	assert.match(statuses.at(-1) ?? "", /quota reached/i);
	assert.equal(messages.length, 0);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(messages.length, 1);
	assert.deepEqual(messages[0], {
		message: {
			customType: "openai-quota-resume",
			content:
				"The OpenAI subscription quota has reset. Resume the interrupted task from the conversation above; do not restart or repeat completed work.",
			display: true,
		},
		options: { triggerTurn: true, deliverAs: "followUp" },
	});
	handlers.get("session_shutdown")?.({}, ctx);
});

test("recovers the recorded OpenAI subscription sharing error even without an HTTP 429", async (t) => {
	type Callback = (...args: unknown[]) => unknown;
	const handlers = new Map<string, Callback>();
	const statuses: string[] = [];
	const messages: unknown[] = [];
	const pi = {
		on(name: string, handler: Callback) {
			handlers.set(name, handler);
		},
		registerCommand() {},
		sendMessage(message: unknown) {
			messages.push(message);
		},
	};
	const originalFetch = globalThis.fetch;
	const resetAt = Date.now() + 100;
	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify({
				rate_limit: {
					primary_window: { used_percent: 10, reset_at: resetAt / 1000 },
					secondary_window: {
						used_percent: 20,
						reset_at: (resetAt + 100000) / 1000,
					},
				},
			}),
		)) as unknown as typeof fetch;
	t.after(() => {
		handlers.get("session_shutdown")?.({}, ctx);
		globalThis.fetch = originalFetch;
	});
	openAIUsageExtension(pi as never);
	const ctx = {
		hasUI: false,
		model: { provider: "openai" },
		modelRegistry: { getApiKeyForProvider: async () => "token" },
		ui: { setStatus: (_key: string, value: string) => statuses.push(value) },
	};
	handlers.get("session_start")?.({}, ctx);
	await handlers.get("agent_end")?.(
		{
			messages: [
				{
					role: "assistant",
					provider: "openai",
					stopReason: "error",
					errorMessage:
						"The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.",
				},
			],
		},
		ctx,
	);
	assert.match(statuses.at(-1) ?? "", /quota reached/i);
	assert.equal(messages.length, 0);
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(messages.length, 1);
});

test("shutdown during the quota lookup cannot restart the closed session", async (t) => {
	type Callback = (...args: unknown[]) => unknown;
	const handlers = new Map<string, Callback>();
	const messages: unknown[] = [];
	const pi = {
		on(name: string, handler: Callback) {
			handlers.set(name, handler);
		},
		registerCommand() {},
		sendMessage(message: unknown) {
			messages.push(message);
		},
	};
	const originalFetch = globalThis.fetch;
	let finishFetch: (response: Response) => void = () => {};
	globalThis.fetch = (() =>
		new Promise<Response>((resolve) => {
			finishFetch = resolve;
		})) as unknown as typeof fetch;
	t.after(() => {
		globalThis.fetch = originalFetch;
	});
	openAIUsageExtension(pi as never);
	const ctx = {
		hasUI: false,
		model: { provider: "openai" },
		modelRegistry: { getApiKeyForProvider: async () => "token" },
		ui: { setStatus() {} },
	};
	handlers.get("session_start")?.({}, ctx);
	const pending = handlers.get("agent_end")?.(
		{
			messages: [
				{
					role: "assistant",
					provider: "openai",
					stopReason: "error",
					errorMessage:
						"The ChatGPT user has reached their Subscription Sharing usage limit.",
				},
			],
		},
		ctx,
	);
	await new Promise((resolve) => setTimeout(resolve, 0));
	handlers.get("session_shutdown")?.({}, ctx);
	finishFetch(new Response(JSON.stringify(usageResponse())));
	await pending;
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(messages.length, 0);
});

test("does not schedule quota recovery for another provider or a non-exhausted window", async (t) => {
	type Callback = (...args: unknown[]) => unknown;
	const handlers = new Map<string, Callback>();
	const messages: unknown[] = [];
	const pi = {
		on(name: string, handler: Callback) {
			handlers.set(name, handler);
		},
		registerCommand() {},
		sendMessage(message: unknown) {
			messages.push(message);
		},
	};
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(JSON.stringify(usageResponse()), {
			status: 200,
		})) as unknown as typeof fetch;
	t.after(() => {
		globalThis.fetch = originalFetch;
	});
	openAIUsageExtension(pi as never);
	const ctx = {
		hasUI: true,
		model: { provider: "openrouter" },
		modelRegistry: { getApiKeyForProvider: async () => "token" },
		ui: { setStatus() {} },
	};
	await handlers.get("after_provider_response")?.(
		{ status: 429, headers: {} },
		ctx,
	);
	assert.equal(messages.length, 0);
});

test("refreshes the footer from Pi's OpenAI Codex OAuth credential", async (t) => {
	type Callback = (...args: unknown[]) => unknown;
	const handlers = new Map<string, Callback>();
	const statuses: Array<[string, string]> = [];
	const pi = {
		on(name: string, handler: Callback) {
			handlers.set(name, handler);
		},
		registerCommand(_name: string, _command: { handler: Callback }) {},
	};
	const originalFetch = globalThis.fetch;
	let request: Request | undefined;
	const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		request = new Request(input, init);
		return new Response(JSON.stringify(usageResponse()), { status: 200 });
	};
	globalThis.fetch = mockFetch as typeof fetch;
	t.after(() => {
		globalThis.fetch = originalFetch;
	});

	openAIUsageExtension(pi as never);
	const ctx = {
		hasUI: true,
		mode: "rpc",
		modelRegistry: {
			getApiKeyForProvider: async () =>
				"header.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdF8xMjMifX0.signature",
		},
		ui: {
			setStatus(key: string, value: string) {
				statuses.push([key, value]);
			},
		},
	};

	const sessionStart = handlers.get("session_start");
	assert.ok(sessionStart);
	await sessionStart({}, ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(request?.url, "https://chatgpt.com/backend-api/wham/usage");
	assert.equal(
		request?.headers.get("authorization"),
		"Bearer header.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdF8xMjMifX0.signature",
	);
	assert.equal(request?.headers.get("chatgpt-account-id"), "acct_123");
	assert.equal(statuses.at(-1)?.[0], "openai-usage");
	assert.match(statuses.at(-1)?.[1] || "", /^5h: 58%/);

	const sessionShutdown = handlers.get("session_shutdown");
	assert.ok(sessionShutdown);
	await sessionShutdown({}, ctx);
});
