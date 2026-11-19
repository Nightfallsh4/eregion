import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentResult, ProgressEvent } from "./types.js";
import type { ResolvedRoleExecution, AgentSessionRecord } from "./execution.js";
import type { ClaudePhaseLifecycle } from "./claude-phase-lifecycle.js";
import {
	encodeClaudeControlError,
	encodeClaudeControlResponse,
	encodeClaudeUserPrompt,
	parseClaudeControlRequest,
	parseClaudeStreamEvent,
	phaseHandoffJsonSchema,
	progressFromClaudeEvent,
	redactClaudeValue,
	type ClaudeControlRequest,
	type ClaudePermissionResponse,
} from "./claude-protocol.js";
import {
	applyGuardrailChoice,
	classifyGuardrailRequest,
	renderGuardrailPrompt,
	type GuardrailRequest,
	type GuardrailTool,
} from "../global/guardrail-policy.js";
import {
	GUARDRAIL_CHOICES,
	selectGuardrailPermission,
	type GuardrailChoice,
} from "../global/guardrails-relay.js";
import {
	herdrPaneInterrupt,
	herdrPaneRun,
	herdrTabCreate,
	herdrTabRename,
	herdrAgentGet,
	herdrAgentPromptWait,
	herdrClaudeStart,
	herdrAgentInterrupt,
} from "./herdr.js";
import {
	createClaudeInteractivePhaseArtifacts,
	readClaudeInteractiveHandoff,
} from "./claude-interactive.js";
import { startGuardrailRelay } from "../global/guardrails-relay.js";
import { renderProfilePrompt } from "../agent-profiles/storage.js";

type ClaudeContentPart = {
	type?: string;
	id?: string;
	name?: string;
	tool_use_id?: string;
	text?: string;
};

function asClaudeContentPart(value: unknown): ClaudeContentPart | undefined {
	return typeof value === "object" && value !== null
		? (value as ClaudeContentPart)
		: undefined;
}

const TIMEOUT_MS = 30 * 60_000;

export function createClaudeProfilePrompt(options: {
	cwd: string;
	agentPath: string;
	role: string;
	directory: string;
}): { path: string; cleanup: () => void } {
	const directory = fs.mkdtempSync(
		path.join(options.directory, ".agent-profile-"),
	);
	try {
		const file = path.join(directory, path.basename(options.agentPath));
		fs.writeFileSync(
			file,
			`${fs.readFileSync(options.agentPath, "utf8")}\n\n${renderProfilePrompt(options.cwd, options.role)}`,
			{ mode: 0o600 },
		);
		return {
			path: file,
			cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
		};
	} catch (error) {
		fs.rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}

export type ClaudePermissionContext = Parameters<
	typeof selectGuardrailPermission
>[0];

export interface ClaudeSubagentOptions {
	cwd: string;
	agentPath: string;
	task: string;
	signal: AbortSignal;
	agentName: string;
	phase: string;
	activityLogPath: string;
	execution: ResolvedRoleExecution;
	/** Parent Pi UI used to answer Claude permission requests; without it every request is denied. */
	permissionContext?: ClaudePermissionContext;
	permissionWorkflow?: string;
	role?: string;
	onProgress?: (event: ProgressEvent) => void;
	onOutput?: (output: string) => void;
	onSession?: (session: AgentSessionRecord) => void;
	/** Durable lifecycle used to enforce exactly-once Claude prompt submission. */
	claudeLifecycle?: ClaudePhaseLifecycle;
	/** Optional Herdr display target. It is a read-only journal mirror, never Claude's control terminal. */
	tui?: {
		runId: string;
		agentKey: string;
		tabLabel: string;
		workflowPrefix?: string;
	};
}

const CLAUDE_TOOLS: Record<string, { tool: GuardrailTool; keys: string[] }> = {
	Read: { tool: "read", keys: ["file_path", "path"] },
	NotebookRead: { tool: "read", keys: ["notebook_path", "file_path"] },
	Write: { tool: "write", keys: ["file_path", "path"] },
	Edit: { tool: "edit", keys: ["file_path", "path"] },
	MultiEdit: { tool: "edit", keys: ["file_path", "path"] },
	NotebookEdit: { tool: "edit", keys: ["notebook_path", "file_path"] },
	LS: { tool: "ls", keys: ["path"] },
	Grep: { tool: "grep", keys: ["path"] },
	Glob: { tool: "find", keys: ["path"] },
	Bash: { tool: "bash", keys: ["command"] },
};

const CONTROL_CHARACTER_PATTERN = "[\\u0000-\\u001f\\u007f]+";
const CONTROL_CHARACTERS = new RegExp(CONTROL_CHARACTER_PATTERN, "g");

function sanitizeText(value: string, max = 500): string {
	const clean = value.replace(CONTROL_CHARACTERS, " ");
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

async function waitForAbortableDelay(
	delayMs: number,
	signal: AbortSignal,
): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(done, delayMs);
		function done(): void {
			signal.removeEventListener("abort", aborted);
			resolve();
		}
		function aborted(): void {
			clearTimeout(timer);
			signal.removeEventListener("abort", aborted);
			reject(
				signal.reason instanceof Error
					? signal.reason
					: new Error("Claude startup aborted"),
			);
		}
		if (signal.aborted) aborted();
		else signal.addEventListener("abort", aborted, { once: true });
	});
}

/** A newly created Herdr tab may expose its pane before Fish has reached an interactive prompt. */
async function startClaudeWhenShellIsReady(options: {
	name: string;
	paneId: string;
	claudeArgs: string[];
	signal: AbortSignal;
	onRetry?: (attempt: number) => void;
}): Promise<void> {
	const maxAttempts = 7;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		if (options.signal.aborted)
			throw options.signal.reason instanceof Error
				? options.signal.reason
				: new Error("Claude startup aborted");
		try {
			await herdrClaudeStart(options);
			return;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (
				!/not an available shell|available shell/i.test(message) ||
				attempt === maxAttempts
			)
				throw error;
			options.onRetry?.(attempt);
			await waitForAbortableDelay(
				Math.min(250 * 2 ** (attempt - 1), 2_000),
				options.signal,
			);
		}
	}
}

/** Herdr's event wait can miss an idle transition between a trust choice and subscription. Poll the live state instead. */
async function waitForClaudeIdleAfterTrust(
	name: string,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (signal.aborted)
			throw signal.reason instanceof Error
				? signal.reason
				: new Error("Claude trust recovery aborted");
		const agent = await herdrAgentGet(name);
		if (agent?.agent_status === "idle" || agent?.agent_status === "done")
			return;
		await waitForAbortableDelay(250, signal);
	}
	throw new Error(
		"Interactive Claude did not become idle after workspace trust approval",
	);
}

function describeClaudeInput(input: Record<string, unknown>): string {
	return sanitizeText(JSON.stringify(redactClaudeValue(input)) ?? "");
}

/** Build the shared-policy request for a Claude permission frame. Always yields a request so the parent is always asked. */
function claudeGuardrailRequest(
	control: ClaudeControlRequest,
	input: Record<string, unknown>,
	cwd: string,
): GuardrailRequest {
	const mapping = CLAUDE_TOOLS[control.toolName];
	let classified: GuardrailRequest | null = null;
	if (mapping) {
		const raw = mapping.keys
			.map((key) => input[key])
			.find((value) => typeof value === "string") as string | undefined;
		classified = classifyGuardrailRequest(
			mapping.tool === "bash"
				? { tool: mapping.tool, command: raw }
				: { tool: mapping.tool, path: raw },
			cwd,
		);
	}
	const target = mapping
		? (mapping.keys
				.map((key) => input[key])
				.find((value) => typeof value === "string") as string | undefined)
		: undefined;
	const context = [
		`Claude tool:   ${sanitizeText(control.toolName, 100)}`,
		target
			? `${mapping?.tool === "bash" ? "Command" : "Path"}:       ${sanitizeText(target)}`
			: `Input:         ${describeClaudeInput(input)}`,
	];
	return classified
		? { ...classified, context }
		: {
				operation: `Claude ${sanitizeText(control.toolName, 100)} request`,
				check: null,
				context,
			};
}

export function claudeBinary(): string {
	return process.env.CLAUDE_CODE_BIN?.trim() || "claude";
}

export function buildClaudeSubagentArgs(options: {
	agentPath: string;
	taskSchema: Record<string, unknown>;
	sessionId: string;
	resume?: boolean;
	claude: NonNullable<ResolvedRoleExecution["claude"]>;
}): string[] {
	const args = [
		"--print",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--verbose",
		"--permission-prompts",
		"host",
		"--json-schema",
		JSON.stringify(options.taskSchema),
		"--append-system-prompt-file",
		options.agentPath,
	];
	if (options.resume) args.push("--resume", options.sessionId);
	else args.push("--session-id", options.sessionId);
	if (options.claude.model) args.push("--model", options.claude.model);
	if (options.claude.effort) args.push("--effort", options.claude.effort);
	args.push("--permission-mode", options.claude.permissionMode);
	return args;
}

export function probeClaudeCli(binary = claudeBinary()): string {
	const probe = spawnSync(binary, ["--version"], {
		encoding: "utf8",
		shell: false,
		timeout: 10_000,
	});
	if (probe.error || probe.status !== 0 || !probe.stdout.trim())
		throw new Error(
			`Claude Code is unavailable: ${probe.error?.message || probe.stderr || "claude --version failed"}`,
		);
	return probe.stdout.trim();
}

function emptyResult(): AgentResult {
	return {
		exitCode: 1,
		output: "",
		stderr: "",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			turns: 0,
		},
	};
}

function visibleClaudeMirrorCommand(
	journalPath: string,
	sessionId: string,
): string[] {
	const header = [
		"printf '\\033[1;36mEregion Claude Code session mirror\\033[0m\\n'",
		`printf 'Session: %s\\n' ${JSON.stringify(sessionId)}`,
		"printf 'Pi owns permissions, input, timeout, and cancellation. This pane is live output only.\\n\\n'",
		`exec tail -n +1 -f -- ${JSON.stringify(journalPath)}`,
	].join("; ");
	return ["sh", "-lc", header];
}

async function startVisibleClaudeMirror(
	options: ClaudeSubagentOptions,
	journalPath: string,
	sessionId: string,
	emit: (event: Omit<ProgressEvent, "timestamp" | "agent" | "phase">) => void,
): Promise<Pick<AgentSessionRecord, "herdrTabId" | "herdrPaneId">> {
	if (!options.tui) return {};
	const suffix = options.tui.runId.split("-").at(-1) || options.tui.runId;
	const label = `${options.tui.tabLabel} ${suffix}`;
	const existing = options.execution.session;
	const command = visibleClaudeMirrorCommand(journalPath, sessionId);
	try {
		if (existing?.herdrTabId && existing.herdrPaneId) {
			await herdrPaneInterrupt(existing.herdrPaneId);
			await herdrPaneRun({
				paneId: existing.herdrPaneId,
				command,
				signal: options.signal,
			});
			await herdrTabRename(existing.herdrTabId, `⟳ ${label}`);
			emit({
				kind: "started",
				message: `reusing Herdr Claude session tab ${existing.herdrTabId}`,
			});
			return {
				herdrTabId: existing.herdrTabId,
				herdrPaneId: existing.herdrPaneId,
			};
		}
		const tab = await herdrTabCreate({
			cwd: options.cwd,
			label,
			signal: options.signal,
		});
		await herdrPaneRun({ paneId: tab.paneId, command, signal: options.signal });
		await herdrTabRename(tab.tabId, `⟳ ${label}`);
		emit({
			kind: "started",
			message: `opened Herdr Claude session tab ${tab.tabId}`,
		});
		return { herdrTabId: tab.tabId, herdrPaneId: tab.paneId };
	} catch (error) {
		emit({
			kind: "stderr",
			message: `Could not open visible Herdr Claude terminal: ${error instanceof Error ? error.message : String(error)}. Claude continues under Pi control.`,
		});
		return {};
	}
}

async function runInteractiveClaudeSubagent(
	options: ClaudeSubagentOptions,
): Promise<AgentResult> {
	const result = emptyResult();
	if (!options.tui || !options.permissionContext?.hasUI) {
		result.errorMessage =
			"Visible interactive Claude requires the parent Pi permission UI";
		return result;
	}
	const prepared = options.claudeLifecycle?.prepare({
		role: options.agentName as AgentSessionRecord["role"],
		phase: options.phase,
		task: options.task,
		mode: "interactive-herdr",
	});
	const bindHandoffLifecycle = (phaseTurnId: string) => {
		result.claudePhaseTurnId = phaseTurnId;
		result.onHandoffValidated = () => {
			if (
				options.claudeLifecycle?.get(phaseTurnId)?.state === "handoff-written"
			) {
				options.claudeLifecycle?.transition(phaseTurnId, "handoff-validated");
				options.claudeLifecycle?.transition(phaseTurnId, "completed");
			}
		};
		result.onHandoffFailed = (reason) => {
			const turn = options.claudeLifecycle?.get(phaseTurnId);
			if (turn && !["completed", "failed", "stopped"].includes(turn.state))
				options.claudeLifecycle?.transition(phaseTurnId, "failed", { reason });
		};
	};
	if (prepared?.action === "recover") {
		bindHandoffLifecycle(prepared.turn.phaseTurnId);
		const handoffPath = prepared.turn.handoffPath;
		const handoffNonce = prepared.turn.handoffNonce;
		try {
			if (!handoffPath || !handoffNonce)
				throw new Error(
					"Recovered interactive Claude turn lacks handoff metadata",
				);
			result.output = readClaudeInteractiveHandoff(handoffPath, handoffNonce);
			options.claudeLifecycle?.transition(
				prepared.turn.phaseTurnId,
				"handoff-written",
			);
			result.exitCode = 0;
			return result;
		} catch {
			const agent = prepared.turn.herdrAgentName
				? await herdrAgentGet(prepared.turn.herdrAgentName)
				: undefined;
			if (!agent) {
				options.claudeLifecycle?.transition(
					prepared.turn.phaseTurnId,
					"stopped",
					{
						reason:
							"Submitted interactive Claude phase has no live Herdr agent or nonce-bound handoff; prompt was not replayed",
					},
				);
				result.errorMessage =
					"Submitted interactive Claude phase cannot be recovered; prompt was not replayed";
				return result;
			}
			if (agent.agent_status === "blocked") {
				options.claudeLifecycle?.transition(
					prepared.turn.phaseTurnId,
					"waiting-for-workspace-trust",
				);
				const herdrAgentName = prepared.turn.herdrAgentName;
				if (!herdrAgentName)
					throw new Error(
						"Recovered interactive Claude turn lacks its Herdr agent",
					);
				await waitForClaudeIdleAfterTrust(
					herdrAgentName,
					TIMEOUT_MS,
					options.signal,
				);
			}
			options.claudeLifecycle?.transition(prepared.turn.phaseTurnId, "working");
			await new Promise((resolve) => setTimeout(resolve, 750));
			try {
				if (!handoffPath || !handoffNonce)
					throw new Error(
						"Recovered interactive Claude turn lacks handoff metadata",
					);
				result.output = readClaudeInteractiveHandoff(handoffPath, handoffNonce);
				options.claudeLifecycle?.transition(
					prepared.turn.phaseTurnId,
					"handoff-written",
				);
				result.exitCode = 0;
				return result;
			} catch (error) {
				options.claudeLifecycle?.transition(
					prepared.turn.phaseTurnId,
					"stopped",
					{ reason: error instanceof Error ? error.message : String(error) },
				);
				result.errorMessage =
					"Submitted interactive Claude phase did not produce a recoverable handoff; prompt was not replayed";
				return result;
			}
		}
	}
	const phaseTurnId = prepared?.turn.phaseTurnId;
	if (phaseTurnId) bindHandoffLifecycle(phaseTurnId);
	const cliVersion = probeClaudeCli();
	const sessionId = options.execution.session?.sessionId || randomUUID();
	const suffix = options.tui.runId.split("-").at(-1) || options.tui.runId;
	const agentName =
		options.execution.session?.herdrAgentName ||
		`${options.tui.workflowPrefix || "pbt"}-${options.tui.agentKey}-${suffix}`;
	const label = `${options.tui.tabLabel} ${suffix}`;
	const runDirectory = path.dirname(options.activityLogPath);
	const emit = (event: Omit<ProgressEvent, "timestamp" | "agent" | "phase">) =>
		options.onProgress?.({
			timestamp: Date.now(),
			agent: options.agentName,
			phase: options.phase,
			...event,
		});
	const relay = await startGuardrailRelay({
		ctx: options.permissionContext,
		label: `${options.permissionWorkflow || "PBT"} · ${options.agentName} · ${options.phase}`,
		signal: options.signal,
	});
	const artifacts = createClaudeInteractivePhaseArtifacts({
		runDirectory,
		sessionId,
		endpoint: relay.endpoint,
		cwd: options.cwd,
		workflow: options.permissionWorkflow || "PBT",
		role: options.role || options.agentName,
		phase: options.phase,
	});
	let tabId = options.execution.session?.herdrTabId;
	let paneId = options.execution.session?.herdrPaneId;
	if (phaseTurnId)
		options.claudeLifecycle?.attachSession(phaseTurnId, {
			sessionId,
			herdrAgentName: agentName,
			handoffPath: artifacts.handoffPath,
			handoffNonce: artifacts.nonce,
		});
	const checkpoint = (status: AgentSessionRecord["status"]) => {
		const record = {
			provider: "claude" as const,
			role: options.agentName as AgentSessionRecord["role"],
			sessionId,
			lastPhase: options.phase,
			status,
			cliVersion,
			herdrAgentName: agentName,
			herdrTabId: tabId,
			herdrPaneId: paneId,
			updatedAt: Date.now(),
		};
		options.onSession?.(record);
		if (phaseTurnId)
			options.claudeLifecycle?.attachSession(phaseTurnId, record);
	};
	let profilePrompt: ReturnType<typeof createClaudeProfilePrompt> | undefined;
	try {
		profilePrompt = createClaudeProfilePrompt({
			cwd: options.cwd,
			agentPath: options.agentPath,
			role: options.role || options.agentName,
			directory: runDirectory,
		});
		const args = [
			"--append-system-prompt-file",
			profilePrompt.path,
			"--settings",
			artifacts.settingsPath,
			"--permission-mode",
			options.execution.claude?.permissionMode || "manual",
			...(options.execution.session?.sessionId
				? ["--resume", sessionId]
				: ["--session-id", sessionId]),
			...(options.execution.claude?.model
				? ["--model", options.execution.claude.model]
				: []),
			...(options.execution.claude?.effort
				? ["--effort", options.execution.claude.effort]
				: []),
		];
		const existing = await herdrAgentGet(agentName);
		if (existing?.pane_id) {
			tabId = existing.tab_id;
			paneId = existing.pane_id;
		} else {
			// Terminal coordinates are ephemeral: the user may close a Herdr tab between workflow turns.
			// Keep the Claude session ID, but never send a resumed agent to a stale pane ID.
			tabId = undefined;
			paneId = undefined;
		}
		if (!paneId) {
			const tab = await herdrTabCreate({
				cwd: options.cwd,
				label,
				signal: options.signal,
			});
			tabId = tab.tabId;
			paneId = tab.paneId;
		}
		if (!existing?.pane_id)
			await startClaudeWhenShellIsReady({
				name: agentName,
				paneId,
				claudeArgs: args,
				signal: options.signal,
				onRetry: (attempt) =>
					emit({
						kind: "started",
						message: `waiting for Herdr shell readiness before starting Claude (retry ${attempt}/7)`,
					}),
			});
		if (phaseTurnId)
			options.claudeLifecycle?.transition(phaseTurnId, "Claude-started");
		checkpoint("running");
		if (!tabId) throw new Error("Interactive Claude requires a Herdr tab");
		await herdrTabRename(tabId, `⟳ ${label}`);
		const task = `${options.task}\n\nWhen work is complete, atomically write exactly {"nonce":${JSON.stringify(artifacts.nonce)},"handoff":<your phase handoff JSON>} to ${artifacts.handoffPath}. Do not merely print the handoff.`;
		if (phaseTurnId)
			options.claudeLifecycle?.transition(
				phaseTurnId,
				"phase-prompt-submitted",
			);
		const settled = await herdrAgentPromptWait({
			name: agentName,
			task,
			timeoutMs: TIMEOUT_MS,
			signal: options.signal,
		});
		if (settled.agent_status === "blocked") {
			if (phaseTurnId)
				options.claudeLifecycle?.transition(
					phaseTurnId,
					"waiting-for-workspace-trust",
				);
			emit({
				kind: "started",
				message:
					"Claude is waiting for workspace trust in its Herdr terminal. Approve it there once; the submitted phase will continue automatically.",
			});
			await waitForClaudeIdleAfterTrust(agentName, TIMEOUT_MS, options.signal);
		}
		if (phaseTurnId)
			options.claudeLifecycle?.transition(phaseTurnId, "working");
		await new Promise((resolve) => setTimeout(resolve, 750));
		result.output = readClaudeInteractiveHandoff(
			artifacts.handoffPath,
			artifacts.nonce,
		);
		if (phaseTurnId)
			options.claudeLifecycle?.transition(phaseTurnId, "handoff-written");
		result.exitCode = 0;
		checkpoint("completed");
		await herdrTabRename(tabId, `✓ ${label}`);
		emit({
			kind: "completed",
			message: `interactive Claude settled in Herdr tab ${tabId}`,
		});
	} catch (error) {
		result.errorMessage =
			error instanceof Error ? error.message : String(error);
		result.exitCode = 1;
		const turn = phaseTurnId
			? options.claudeLifecycle?.get(phaseTurnId)
			: undefined;
		if (
			phaseTurnId &&
			turn &&
			!["completed", "failed", "stopped"].includes(turn.state)
		)
			options.claudeLifecycle?.transition(
				phaseTurnId,
				options.signal.aborted ? "stopped" : "failed",
				{ reason: result.errorMessage },
			);
		checkpoint(options.signal.aborted ? "aborted" : "failed");
		if (agentName) await herdrAgentInterrupt(agentName);
		if (tabId) await herdrTabRename(tabId, `✗ ${label}`);
		emit({ kind: "failed", message: result.errorMessage });
	} finally {
		profilePrompt?.cleanup();
		relay.close();
		artifacts.cleanup();
	}
	return result;
}

export async function runClaudeSubagent(
	options: ClaudeSubagentOptions,
): Promise<AgentResult> {
	if (options.execution.executor !== "claude" || !options.execution.claude)
		throw new Error(
			"Claude subagent requires resolved Claude execution options",
		);
	if (options.tui) return runInteractiveClaudeSubagent(options);
	const prepared = options.claudeLifecycle?.prepare({
		role: options.agentName as AgentSessionRecord["role"],
		phase: options.phase,
		task: options.task,
		mode: "host-streamed",
	});
	if (prepared?.action === "recover") {
		options.claudeLifecycle?.transition(prepared.turn.phaseTurnId, "stopped", {
			reason:
				"Submitted host-streamed phase cannot be recovered after its parent process ended; prompt was not replayed",
		});
		const stopped = emptyResult();
		stopped.claudePhaseTurnId = prepared.turn.phaseTurnId;
		stopped.errorMessage =
			"Claude phase was already submitted and cannot be recovered; prompt was not replayed";
		stopped.stopReason = "stopped";
		return stopped;
	}
	const phaseTurnId = prepared?.turn.phaseTurnId;
	const cliVersion = probeClaudeCli();
	const sessionId = options.execution.session?.sessionId || randomUUID();
	const emit = (event: Omit<ProgressEvent, "timestamp" | "agent" | "phase">) =>
		options.onProgress?.({
			timestamp: Date.now(),
			agent: options.agentName,
			phase: options.phase,
			...event,
		});
	const journalPath = path.join(
		path.dirname(options.activityLogPath),
		`claude-${options.agentName}.events.jsonl`,
	);
	fs.mkdirSync(path.dirname(journalPath), { recursive: true });
	// Create the file before the mirror starts: `tail` must not race the first Claude event.
	fs.closeSync(fs.openSync(journalPath, "a"));
	let visibleTerminal: Pick<AgentSessionRecord, "herdrTabId" | "herdrPaneId"> =
		{};
	const result = emptyResult();
	result.claudePhaseTurnId = phaseTurnId;
	const transitionTerminal = (state: "failed" | "stopped", reason: string) => {
		const turn = phaseTurnId
			? options.claudeLifecycle?.get(phaseTurnId)
			: undefined;
		if (
			phaseTurnId &&
			turn &&
			!["completed", "failed", "stopped"].includes(turn.state)
		)
			options.claudeLifecycle?.transition(phaseTurnId, state, { reason });
	};
	const updateSession = (status: AgentSessionRecord["status"]) => {
		const record = {
			provider: "claude" as const,
			role: options.agentName as AgentSessionRecord["role"],
			sessionId,
			lastPhase: options.phase,
			status,
			cliVersion,
			...visibleTerminal,
			updatedAt: Date.now(),
		};
		options.onSession?.(record);
		if (phaseTurnId)
			options.claudeLifecycle?.attachSession(phaseTurnId, record);
	};
	if (phaseTurnId) {
		options.claudeLifecycle?.attachSession(phaseTurnId, { sessionId });
		options.claudeLifecycle?.transition(phaseTurnId, "Claude-started");
	}
	visibleTerminal = await startVisibleClaudeMirror(
		options,
		journalPath,
		sessionId,
		emit,
	);
	updateSession("running");
	result.onHandoffValidated = () => {
		const turn = phaseTurnId
			? options.claudeLifecycle?.get(phaseTurnId)
			: undefined;
		if (phaseTurnId && turn?.state === "handoff-written") {
			options.claudeLifecycle?.transition(phaseTurnId, "handoff-validated");
			options.claudeLifecycle?.transition(phaseTurnId, "completed");
		}
	};
	result.onHandoffFailed = (reason) => transitionTerminal("failed", reason);
	const profilePrompt = createClaudeProfilePrompt({
		cwd: options.cwd,
		agentPath: options.agentPath,
		role: options.role || options.agentName,
		directory: path.dirname(journalPath),
	});
	const args = buildClaudeSubagentArgs({
		agentPath: profilePrompt.path,
		taskSchema: phaseHandoffJsonSchema(),
		sessionId,
		resume: Boolean(options.execution.session?.sessionId),
		claude: options.execution.claude,
	});
	await new Promise<void>((resolve) => {
		const child = spawn(claudeBinary(), args, {
			cwd: options.cwd,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
		child.once("close", () => profilePrompt.cleanup());
		let stdout = "";
		let finished = false;
		let timedOut = false;
		const pendingTools = new Map<string, string>();
		let denyPending: (message: string) => void = () => {};
		const stop = () => {
			denyPending("phase is stopping");
			child.kill("SIGTERM");
			setTimeout(() => {
				if (!finished) child.kill("SIGKILL");
			}, 5_000).unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, TIMEOUT_MS);
		const abort = () => stop();
		if (options.signal.aborted) abort();
		else options.signal.addEventListener("abort", abort, { once: true });
		const toolNames = new Map<string, string>();
		const pending = new Set<string>();
		let permissionFailure: string | undefined;
		const writeFrame = (frame: string) => {
			if (child.stdin.writable && !child.stdin.destroyed)
				child.stdin.write(frame);
		};
		const journal = (record: Record<string, unknown>) =>
			fs.appendFileSync(journalPath, `${JSON.stringify(record)}\n`);
		/** Answer a pending request exactly once; frames for unknown/answered IDs are never written. */
		const answer = (
			requestId: string,
			frame: string,
			decision: string,
			toolName: string,
		) => {
			if (!pending.delete(requestId)) return;
			writeFrame(frame);
			journal({
				type: "permission-decision",
				request_id: requestId,
				tool_name: toolName,
				decision,
			});
		};
		const deny = (requestId: string, toolName: string, message: string) =>
			answer(
				requestId,
				encodeClaudeControlResponse(requestId, {
					behavior: "deny",
					message: `Denied by Pi guardrails: ${message}`,
				} satisfies ClaudePermissionResponse),
				"deny",
				toolName,
			);
		const failPermission = (message: string) => {
			permissionFailure ||= message;
			stop();
		};
		denyPending = (message) => {
			for (const id of [...pending])
				deny(id, pendingTools.get(id) || "", message);
		};
		const handleControl = async (control: ClaudeControlRequest) => {
			if (
				phaseTurnId &&
				options.claudeLifecycle?.get(phaseTurnId)?.state === "working"
			)
				options.claudeLifecycle?.transition(
					phaseTurnId,
					"waiting-for-permission",
				);
			if (pending.has(control.requestId)) {
				failPermission(
					`Claude permission request ${control.requestId} was duplicated`,
				);
				return;
			}
			pending.add(control.requestId);
			pendingTools.set(control.requestId, control.toolName);
			journal({
				type: "permission-request",
				request_id: control.requestId,
				tool_name: control.toolName,
			});
			if (control.subtype !== "can_use_tool") {
				answer(
					control.requestId,
					encodeClaudeControlError(
						control.requestId,
						`Unsupported control request: ${sanitizeText(control.subtype, 100)}`,
					),
					"error",
					control.toolName,
				);
				failPermission(
					`Unsupported Claude control request '${sanitizeText(control.subtype, 100)}'; phase failed`,
				);
				return;
			}
			const input = control.input;
			if (
				!control.toolName ||
				!input ||
				typeof input !== "object" ||
				Array.isArray(input)
			) {
				deny(control.requestId, control.toolName, "invalid permission request");
				failPermission(
					"Invalid Claude permission request payload; phase failed",
				);
				return;
			}
			const ctx = options.permissionContext;
			if (!ctx?.hasUI) {
				deny(
					control.requestId,
					control.toolName,
					"no parent permission prompt is available",
				);
				failPermission(
					"No parent permission UI is available to answer a Claude permission request",
				);
				return;
			}
			const request = claudeGuardrailRequest(
				control,
				input as Record<string, unknown>,
				options.cwd,
			);
			// The Reviewer finalization command is intentionally the one visible commit approval.
			const needsExplicitReviewCommitApproval =
				options.phase.startsWith("review-finalize") &&
				control.toolName === "Bash";
			if (
				!needsExplicitReviewCommitApproval &&
				CLAUDE_TOOLS[control.toolName] &&
				(!request.check || request.check.reasonType === "sensitive")
			) {
				answer(
					control.requestId,
					encodeClaudeControlResponse(control.requestId, {
						behavior: "allow",
						updatedInput: input as Record<string, unknown>,
					}),
					"allow",
					control.toolName,
				);
				return;
			}
			const title = `${options.permissionWorkflow || "Workflow"}\n${options.role || options.agentName} · ${options.phase}\nClaude permission\n\n${renderGuardrailPrompt(request, options.cwd)}`;
			emit({
				kind: "tool-start",
				toolName: control.toolName,
				message: `Permission requested: ${control.toolName}`,
			});
			let choice: GuardrailChoice | undefined;
			try {
				choice = await selectGuardrailPermission(
					ctx,
					title,
					options.signal,
					GUARDRAIL_CHOICES,
				);
			} catch {
				choice = undefined;
			}
			if (!pending.has(control.requestId)) return;
			const decision =
				choice && GUARDRAIL_CHOICES.includes(choice)
					? applyGuardrailChoice(choice, request, options.cwd)
					: undefined;
			if (decision?.allow) {
				answer(
					control.requestId,
					encodeClaudeControlResponse(control.requestId, {
						behavior: "allow",
						updatedInput: input as Record<string, unknown>,
					}),
					"allow",
					control.toolName,
				);
			} else if (decision) {
				deny(
					control.requestId,
					control.toolName,
					decision.reason || "rejected",
				);
				if (decision.stop)
					failPermission("Phase stopped by user (Reject and stop execution)");
			} else {
				deny(
					control.requestId,
					control.toolName,
					"permission prompt was cancelled or unanswered",
				);
				failPermission(
					"Claude permission request was not answered; denied and phase failed",
				);
			}
		};
		const processLine = (line: string) => {
			if (!line.trim()) return;
			const event = parseClaudeStreamEvent(line);
			if (event?.type === "control_request") {
				// Never journal the raw payload: it can contain commands or file contents.
				const control = parseClaudeControlRequest(event);
				if (control) void handleControl(control);
				else
					failPermission(
						"Claude sent a control request without a correlatable request ID",
					);
				return;
			}
			if (
				event?.type === "control_response" ||
				event?.type === "control_cancel_request"
			)
				return;
			fs.appendFileSync(
				journalPath,
				`${JSON.stringify(redactClaudeValue(event || { type: "unparsed", line }))}\n`,
			);
			if (!event) {
				emit({ kind: "stderr", message: line.slice(0, 4_000) });
				return;
			}
			if (event.type === "assistant") {
				for (const rawPart of event.message?.content || []) {
					const part = asClaudeContentPart(rawPart);
					if (
						part?.type === "tool_use" &&
						typeof part.id === "string" &&
						typeof part.name === "string"
					)
						toolNames.set(part.id, part.name);
				}
			}
			const finishedTool =
				event.type === "user"
					? (event.message?.content || [])
							.map(asClaudeContentPart)
							.find((part) => part?.type === "tool_result")
					: undefined;
			for (const progress of progressFromClaudeEvent(
				event,
				options.agentName,
				options.phase,
			))
				emit(
					progress.kind === "tool-end" && finishedTool?.tool_use_id
						? {
								...progress,
								toolName: toolNames.get(finishedTool.tool_use_id),
							}
						: progress,
				);
			if (event.type === "assistant") {
				const text = event.message?.content
					?.map((rawPart) => {
						const part = asClaudeContentPart(rawPart);
						return part?.type === "text" && typeof part.text === "string"
							? part.text
							: undefined;
					})
					.filter((part): part is string => typeof part === "string")
					.join("\n");
				if (text) options.onOutput?.(text);
			}
			if (event.type === "result") {
				if (event.structured_output !== undefined)
					result.output = JSON.stringify(event.structured_output);
				else if (typeof event.result === "string") result.output = event.result;
				if (event.is_error)
					result.errorMessage = event.result || "Claude Code returned an error";
				else if (phaseTurnId) {
					const turn = options.claudeLifecycle?.get(phaseTurnId);
					if (
						turn &&
						!["handoff-written", "handoff-validated", "completed"].includes(
							turn.state,
						)
					)
						options.claudeLifecycle?.transition(phaseTurnId, "handoff-written");
				}
				child.stdin.end();
			}
		};
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
			const lines = stdout.split("\n");
			stdout = lines.pop() || "";
			for (const line of lines) processLine(line);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			const message = sanitizeText(chunk.toString(), 4_000);
			result.stderr += chunk.toString();
			// The visible terminal tails this redacted journal, so Claude CLI diagnostics
			// remain observable even when they are emitted on stderr rather than stream-json.
			journal({ type: "stderr", message });
			emit({ kind: "stderr", message });
		});
		child.on("error", (error) => {
			result.errorMessage = error.message;
		});
		child.stdin.on("error", () => {});
		child.on("close", (code) => {
			if (stdout.trim()) processLine(stdout);
			finished = true;
			clearTimeout(timer);
			options.signal.removeEventListener("abort", abort);
			result.exitCode = code ?? 1;
			if (permissionFailure) {
				result.exitCode = 1;
				result.errorMessage = permissionFailure;
			}
			if (timedOut)
				result.errorMessage = `Claude Code exceeded the ${TIMEOUT_MS / 60_000}-minute timeout`;
			if (options.signal.aborted)
				result.errorMessage = "Claude Code subagent was aborted";
			updateSession(
				result.exitCode === 0 && !result.errorMessage
					? "completed"
					: options.signal.aborted
						? "aborted"
						: "failed",
			);
			resolve();
		});
		// Keep stdin open so control responses can be written; it is closed when the result arrives.
		if (phaseTurnId) {
			options.claudeLifecycle?.transition(
				phaseTurnId,
				"phase-prompt-submitted",
			);
			options.claudeLifecycle?.transition(phaseTurnId, "working");
		}
		child.stdin.write(encodeClaudeUserPrompt(options.task));
	});
	if (result.exitCode === 0 && !result.output) {
		result.exitCode = 1;
		result.errorMessage = "Claude Code did not return structured output";
	}
	if (result.errorMessage || result.exitCode !== 0)
		transitionTerminal(
			options.signal.aborted ? "stopped" : "failed",
			result.errorMessage || `Claude Code exited with ${result.exitCode}`,
		);
	return result;
}
