import { execFileSync, spawn } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, InputEvent } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import registerAutoCompact from "../../extensions/eregion/auto-compact/index.js";

export type Scenario =
	| "success"
	| "cancel-handoff"
	| "cancel-summary"
	| "failed-summary"
	| "queued-input"
	| "queued-handoff"
	| "mixed-input"
	| "native-overlap"
	| "final-answer"
	| "below-threshold";

type Entry = {
	id?: string;
	type: string;
	customType?: string;
	message?: {
		role: string;
		toolCallId?: string;
		content?: string | { type: string; text?: string }[];
	};
};

export interface ScenarioResult {
	trace: string[];
	completedToolIds: string[];
	customMessages: string[];
	providerRequests: string[];
	deliveredInputs: string[];
	continuationContext: string;
	savedEntries: Entry[];
}

function readLines<T>(file: string): T[] {
	return existsSync(file)
		? readFileSync(file, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as T)
		: [];
}

// The stock CLI loads this factory using its normal extension loader. New 1.10
// lifecycle fields aren't in the repository's older peer declarations.
export default function probe(pi: ExtensionAPI): void {
	const scenario = process.env.EREGION_COMPACT_CASE;
	const production = process.env.EREGION_COMPACT_PRODUCTION === "1";
	if (production) {
		registerAutoCompact(pi);
		const events = pi as unknown as {
			on(event: "session_compact_failed", handler: () => void): void;
		};
		events.on("session_compact_failed", () => mark("compaction-failed"));
	}
	const traceFile = process.env.EREGION_COMPACT_TRACE;
	const sessionFile = process.env.EREGION_COMPACT_SESSION;
	if (!traceFile || !sessionFile || !process.env.EREGION_COMPACT_PROVIDER)
		throw new Error("isolated fixture environment required");
	const mark = (event: string) =>
		appendFileSync(traceFile, `${JSON.stringify(event)}\n`);
	let candidate = false;
	let requested = false;
	let compacting = false;
	let summarizing = false;
	const buffered: InputEvent[] = [];
	let sawEscape = false;
	let newInput = false;
	let settles = 0;
	let draining = false;

	function sendNextBufferedInput(): void {
		if (sawEscape) {
			draining = false;
			return;
		}
		const input = buffered.shift();
		if (!input) {
			draining = false;
			mark("buffered-input-drained");
			return;
		}
		// Keep accepting native queue input into the same FIFO until the
		// submitted head has settled. sendUserMessage is fire-and-forget.
		draining = true;
		pi.sendUserMessage(
			[{ type: "text", text: input.text }, ...(input.images ?? [])],
			{ deliverAs: "followUp" },
		);
	}
	pi.registerProvider("fixture-local", {
		baseUrl: process.env.EREGION_COMPACT_PROVIDER,
		apiKey: "fixture-only",
		api:
			process.env.EREGION_COMPACT_TRANSPORT === "openai-responses"
				? "openai-responses"
				: "openai-completions",
		models: [
			{
				id: "compact-probe",
				name: "Compaction probe",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 2048,
			},
		],
	});
	pi.registerTool({
		name: "fixture_probe",
		label: "Fixture probe",
		description: "Return a deterministic result",
		parameters: Type.Object({}),
		async execute(toolCallId) {
			mark(`tool-executed:${toolCallId}`);
			return {
				content: [{ type: "text", text: `retained-${toolCallId}` }],
				details: {},
			};
		},
	});
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.onTerminalInput((data) => {
			if (data === "\x1b" && requested) {
				sawEscape = true;
				mark(summarizing ? "summary-escape" : "handoff-escape");
			}
			if (summarizing && data === "\r") mark("summary-enter");
			return undefined;
		});
		mark(`ready:${(ctx as typeof ctx & { mode?: string }).mode}`);
	});
	pi.on("input", (event) => {
		if (event.source === "extension") return;
		if (production) {
			newInput = true;
			return;
		}
		candidate = false;
		if (compacting || draining) {
			newInput = true;
			mark("new-input");
			if (draining || !summarizing || buffered.length > 0) {
				buffered.push(event);
				mark("handoff-input-buffered");
				return { action: "handled" };
			}
		}
	});
	(
		pi as unknown as { on(name: "agent_settled", handler: () => void): void }
	).on("agent_settled", () => {
		settles++;
		mark(
			settles === 1
				? "seed-settled"
				: settles === 2
					? "original-settled"
					: "next-settled",
		);
		if (draining) sendNextBufferedInput();
	});
	pi.on("session_before_compact", (event) => {
		candidate = false;
		summarizing = true;
		mark(
			`compaction-reason:${(event as typeof event & { reason?: string }).reason}`,
		);
		mark("summary-started");
	});
	pi.on("session_compact", () => {
		if (
			!readLines<Entry>(sessionFile).some(
				(entry) => entry.type === "compaction",
			)
		)
			throw new Error("missing persisted compaction");
		mark("compaction-committed");
	});
	pi.on("turn_end", (event, ctx) => {
		if (production) return;
		candidate = false;
		if (!event.toolResults.length || requested) return;
		const { outcome, toolResultEntryIds } = event as typeof event & {
			outcome?: string;
			toolResultEntryIds?: string[];
		};
		const persisted = readLines<Entry>(sessionFile);
		if (
			outcome !== "completed" ||
			toolResultEntryIds?.length !== 2 ||
			!toolResultEntryIds.every((id) =>
				persisted.some(
					(entry) => entry.id === id && entry.message?.role === "toolResult",
				),
			)
		) {
			mark(
				`boundary-not-persisted:${outcome}:${JSON.stringify(toolResultEntryIds)}`,
			);
			return;
		}
		mark("tools-persisted");
		if (
			ctx.hasPendingMessages() ||
			(ctx.getContextUsage()?.tokens ?? 0) <= 60_000
		)
			return;
		candidate = true;
	});
	pi.on("turn_start", async (_event, ctx) => {
		if (production) {
			if (!ctx.signal?.aborted || requested) return;
			requested = true;
			newInput = false;
			mark("compact-requested");
			if (
				scenario === "queued-handoff" ||
				scenario === "mixed-input" ||
				scenario === "cancel-handoff"
			) {
				for (
					let attempt = 0;
					!sawEscape && !newInput && attempt < 80;
					attempt++
				)
					await delay(10);
			}
			return;
		}
		if (!candidate || ctx.hasPendingMessages()) return;
		candidate = false;
		requested = true;
		compacting = true;
		mark("compact-requested");
		ctx.compact({
			onComplete() {
				compacting = false;
				if (
					buffered.length > 0 &&
					!sawEscape &&
					ctx.isIdle() &&
					!ctx.hasPendingMessages()
				) {
					sendNextBufferedInput();
				}
				if (
					!sawEscape &&
					!newInput &&
					ctx.isIdle() &&
					!ctx.hasPendingMessages()
				) {
					mark("resume-sent");
					pi.sendMessage(
						{
							customType: "eregion-auto-compact-resume",
							content: "fixture continue",
							display: true,
						},
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}
				mark("callback-completed");
			},
			onError(error) {
				compacting = false;
				mark("compaction-failed");
				mark(`compaction-error:${error.message}`);
			},
		});
		// Widen only the handoff case to deterministically place physical Escape
		// after the request but before the original boundary handler can return.
		if (
			scenario === "cancel-handoff" ||
			scenario === "queued-handoff" ||
			scenario === "mixed-input"
		) {
			for (let attempt = 0; !sawEscape && !newInput && attempt < 80; attempt++)
				await delay(10);
		}
	});
}

const verifiedVersion = "1.10.0";

export function findVerifiedPi(agentDir: string): string {
	// `bun run` prepends dependency bins, which can shadow the verified host.
	const configured = process.env.EREGION_LIFECYCLE_PI;
	const candidates = configured
		? [resolve(configured)]
		: new Set(
				(process.env.PATH ?? "")
					.split(delimiter)
					.filter(Boolean)
					.map((dir) => resolve(dir, "pi")),
			);
	const found: string[] = [];
	for (const binary of candidates) {
		if (!existsSync(binary)) continue;
		try {
			const version = execFileSync(
				binary,
				["--version", "--offline", "--no-extensions", "--agent-dir", agentDir],
				{
					cwd: agentDir,
					encoding: "utf8",
					env: { PATH: process.env.PATH, HOME: agentDir },
					stdio: ["ignore", "pipe", "pipe"],
					timeout: 3000,
				},
			).trim();
			if (version === verifiedVersion) return binary;
			found.push(`${binary}: ${version}`);
		} catch {
			found.push(`${binary}: not runnable`);
		}
	}
	throw new Error(
		`Lifecycle gate requires stock Pi ${verifiedVersion} via EREGION_LIFECYCLE_PI or PATH; found ${found.join(", ") || "no Pi executables"}`,
	);
}

export async function runAutoCompactScenario(
	scenario: Scenario,
	options: {
		production?: boolean;
		threshold?: number;
		editThreshold?: number;
		transport?: "openai-responses";
	} = {},
): Promise<ScenarioResult> {
	const root = mkdtempSync(join(tmpdir(), "eregion-auto-compact-"));
	let piBinary: string;
	try {
		piBinary = findVerifiedPi(root);
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
	const session = join(root, "session.jsonl");
	const trace = join(root, "trace.jsonl");
	const observed = () => readLines<string>(trace);
	const providerRequests: string[] = [];
	const deliveredInputs = new Set<string>();
	let continuationContext = "";
	let summaryRelease: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		summaryRelease = resolve;
	});
	const server = createServer(async (req, res) => {
		try {
			let body = "";
			for await (const chunk of req) body += String(chunk);
			const summarizing =
				observed().includes("summary-started") &&
				!providerRequests.includes("summary");
			const kind = summarizing
				? "summary"
				: providerRequests.length === 0
					? "seed"
					: providerRequests.length === 1
						? "task"
						: body.includes("fixture queued")
							? "queued"
							: "continue";
			providerRequests.push(kind);
			if (kind === "queued") {
				for (const match of body.matchAll(
					/fixture queued (?:first|second|third|fourth)/g,
				))
					deliveredInputs.add(match[0]);
			}
			if (kind === "continue") {
				continuationContext = body;
				appendFileSync(trace, '"continuation-started"\n');
			}
			if (
				kind === "summary" &&
				(scenario === "cancel-summary" ||
					scenario === "queued-input" ||
					scenario === "mixed-input")
			)
				await gate;
			if (res.destroyed) return;
			if (kind === "summary" && scenario === "failed-summary") {
				res
					.writeHead(400, { "Content-Type": "application/json" })
					.end(
						JSON.stringify({ error: { message: "fixture summary failed" } }),
					);
				return;
			}
			const tools = kind === "task" && scenario !== "final-answer";
			res.setHeader("Content-Type", "text/event-stream");
			const send = (value: unknown) =>
				res.write(`data: ${JSON.stringify(value)}\n\n`);
			const text =
				kind === "seed"
					? "previous conversation detail ".repeat(500)
					: kind === "summary"
						? "fixture summary"
						: "fixture answer";
			const promptTokens =
				kind !== "task"
					? 3000
					: scenario === "native-overlap"
						? 90_000
						: 65_000;
			if (options.transport === "openai-responses") {
				const items = tools
					? ["call_one", "call_two"].map((call_id) => ({
							id: `fc_${call_id}`,
							call_id,
							type: "function_call",
							name: "fixture_probe",
							arguments: "{}",
							status: "completed",
						}))
					: [
							{
								id: "msg_fixture",
								type: "message",
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text, annotations: [] }],
							},
						];
				const response = {
					id: `resp_${providerRequests.length}`,
					model: "compact-probe",
					status: "completed",
					output: items,
					usage: {
						input_tokens: promptTokens,
						input_tokens_details: {
							cached_tokens: kind === "task" ? 60_000 : 0,
						},
						output_tokens: 20,
						total_tokens: promptTokens + 20,
					},
				};
				send({
					type: "response.created",
					response: { ...response, status: "in_progress", output: [] },
				});
				for (const [output_index, item] of items.entries())
					send({ type: "response.output_item.done", output_index, item });
				send({ type: "response.completed", response });
				res.end();
				return;
			}
			const chunk = {
				id: "fixture-chunk",
				object: "chat.completion.chunk",
				created: 1,
				model: "compact-probe",
			};
			const delta = tools
				? {
						tool_calls: ["call_one", "call_two"].map((id, index) => ({
							index,
							id,
							type: "function",
							function: { name: "fixture_probe", arguments: "{}" },
						})),
					}
				: { content: text };
			send({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] });
			send({
				...chunk,
				choices: [
					{ index: 0, delta: {}, finish_reason: tools ? "tool_calls" : "stop" },
				],
				usage: {
					prompt_tokens: promptTokens,
					completion_tokens: 20,
					total_tokens: promptTokens + 20,
				},
			});
			res.end("data: [DONE]\n\n");
		} catch (error) {
			res.destroy(error instanceof Error ? error : undefined);
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("fixture server did not bind");
	const settings = JSON.stringify(
		{
			compaction: { keepRecentTokens: 1000 },
			quietStartup: true,
			lastChangelogVersion: verifiedVersion,
		},
		null,
		2,
	);
	writeFileSync(join(root, "settings.json"), settings);
	if (options.threshold !== undefined)
		writeFileSync(
			join(root, "eregion-auto-compact.json"),
			JSON.stringify({
				version: 1,
				enabled: true,
				thresholdPercent: options.threshold,
			}),
		);
	const quote = (argument: string) => `'${argument.replaceAll("'", "'\\''")}'`;
	const argv = [
		piBinary,
		"--agent-dir",
		root,
		"--session",
		session,
		"--model",
		"fixture-local/compact-probe",
		"--offline",
		"-ne",
		"-ns",
		"-np",
		"-nc",
		"-na",
		"--tui-mode",
		"regular",
		"--tools",
		"fixture_probe",
		"-e",
		fileURLToPath(import.meta.url),
	];
	const child = spawn(
		"script",
		[
			"-qefc",
			`stty cols 120 rows 30; exec ${argv.map(quote).join(" ")}`,
			"/dev/null",
		],
		{
			cwd: root,
			env: {
				PATH: process.env.PATH,
				HOME: root,
				TERM: "xterm-256color",
				EREGION_COMPACT_CASE: scenario,
				EREGION_COMPACT_PRODUCTION: options.production ? "1" : "0",
				EREGION_COMPACT_TRANSPORT: options.transport,
				EREGION_COMPACT_TRACE: trace,
				EREGION_COMPACT_SESSION: session,
				EREGION_COMPACT_PROVIDER: `http://127.0.0.1:${address.port}/v1`,
			},
		},
	);
	let output = "";
	child.stdout.on("data", (data: Buffer) => {
		output = (output + data.toString()).slice(-5000);
	});
	child.stderr.on("data", (data: Buffer) => {
		output = (output + data.toString()).slice(-5000);
	});
	child.stdin.on("error", () => {});
	const exited = new Promise<number | null>((resolve, reject) => {
		child.once("close", resolve);
		child.once("error", reject);
	});
	const until = async (condition: () => boolean, description: string) => {
		const deadline = Date.now() + 3000;
		while (!condition()) {
			if (child.exitCode !== null || Date.now() >= deadline)
				throw new Error(
					`Pi ${verifiedVersion} TUI ${scenario}: waiting for ${description}; trace=${JSON.stringify(observed())}; requests=${JSON.stringify(providerRequests)}\n${output}`,
				);
			await delay(10);
		}
	};
	const event = (name: string) => until(() => observed().includes(name), name);
	const send = async (input: string) => {
		child.stdin.write(input);
		await delay(30);
	};
	try {
		await event("ready:tui");
		if (options.editThreshold !== undefined) {
			await send("/eregion-auto-compact\r");
			await until(
				() => output.includes("Edit threshold"),
				"auto-compact settings panel",
			);
			await send("\r");
			await until(
				() => output.includes("Context threshold (%)"),
				"threshold input",
			);
			await send(`${options.editThreshold}\r`);
			await until(
				() => output.includes(`threshold ${options.editThreshold}%`),
				"updated threshold preview",
			);
			await send("\x1b");
			await delay(150);
		}
		await send("fixture seed\r");
		await event("seed-settled");
		await send("fixture task\r");
		if (
			scenario === "cancel-handoff" ||
			scenario === "queued-handoff" ||
			scenario === "mixed-input"
		) {
			await event("compact-requested");
			await send(
				scenario === "cancel-handoff"
					? "\x1b"
					: scenario === "mixed-input"
						? "fixture queued first\r"
						: "fixture queued\r",
			);
		}
		if (
			scenario === "cancel-summary" ||
			scenario === "queued-input" ||
			scenario === "mixed-input"
		) {
			await until(
				() => providerRequests.includes("summary"),
				"summary transport request",
			);
			await send(
				scenario === "cancel-summary"
					? "\x1b"
					: scenario === "mixed-input"
						? "fixture queued second\r"
						: "fixture queued\r",
			);
			await event(
				scenario === "cancel-summary" ? "summary-escape" : "summary-enter",
			);
			if (scenario === "mixed-input") {
				await send("fixture queued third\r");
				await send("fixture queued fourth\r");
			}
			if (scenario !== "cancel-summary") summaryRelease?.();
		}
		if (scenario === "failed-summary" || scenario === "cancel-summary")
			await event("compaction-failed");
		else if (scenario === "mixed-input") {
			await until(
				() => deliveredInputs.has("fixture queued fourth"),
				"fourth queued input delivered",
			);
			if (options.production)
				await until(
					() =>
						observed().filter((item) => item === "next-settled").length === 4,
					"all four held input runs settled",
				);
			else await event("buffered-input-drained");
		} else if (
			scenario === "success" ||
			scenario === "queued-input" ||
			scenario === "queued-handoff"
		)
			await event("next-settled");
		else if (scenario === "cancel-handoff")
			await until(
				() =>
					observed().some((item) =>
						["callback-completed", "compaction-failed"].includes(item),
					),
				"terminal compaction callback",
			);
		else await event("original-settled");
		await send("/quit\r");
		await until(() => child.exitCode === 0, "clean CLI shutdown");
		const entries = readLines<Entry>(session);
		if (
			options.threshold === undefined &&
			existsSync(join(root, "eregion-auto-compact.json"))
		)
			throw new Error("settings were saved without an explicit request");
		if (readFileSync(join(root, "settings.json"), "utf8") !== settings)
			throw new Error(
				`native settings changed: ${readFileSync(join(root, "settings.json"), "utf8")}`,
			);
		return {
			trace: observed().filter((item) =>
				/^(tools-persisted|compact-requested|original-settled|summary-started|compaction-committed|resume-sent|continuation-started|handoff-escape|summary-escape|compaction-failed|handoff-input-buffered|compaction-reason:threshold)$/.test(
					item,
				),
			),
			completedToolIds: observed()
				.filter((item) => item.startsWith("tool-executed:"))
				.map((item) => item.slice(14)),
			customMessages: entries
				.filter((entry) => entry.type === "custom_message")
				.map((entry) => entry.customType ?? ""),
			providerRequests,
			deliveredInputs: [...deliveredInputs],
			continuationContext,
			savedEntries: entries,
		};
	} finally {
		summaryRelease?.();
		if (child.exitCode === null) child.kill();
		await exited;
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	}
}
