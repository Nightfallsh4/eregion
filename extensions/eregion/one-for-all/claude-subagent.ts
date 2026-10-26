import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentResult, ProgressEvent } from "./types.js";
import type { ResolvedRoleExecution, AgentSessionRecord } from "./execution.js";
import { encodeClaudeUserPrompt, parseClaudeStreamEvent, phaseHandoffJsonSchema, progressFromClaudeEvent, redactClaudeValue } from "./claude-protocol.js";

const TIMEOUT_MS = 30 * 60_000;

export interface ClaudeSubagentOptions {
	cwd: string;
	agentPath: string;
	task: string;
	signal: AbortSignal;
	agentName: string;
	phase: string;
	activityLogPath: string;
	execution: ResolvedRoleExecution;
	onProgress?: (event: ProgressEvent) => void;
	onOutput?: (output: string) => void;
	onSession?: (session: AgentSessionRecord) => void;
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
	const args = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompts", "host", "--json-schema", JSON.stringify(options.taskSchema), "--append-system-prompt-file", options.agentPath];
	if (options.resume) args.push("--resume", options.sessionId);
	else args.push("--session-id", options.sessionId);
	if (options.claude.model) args.push("--model", options.claude.model);
	if (options.claude.effort) args.push("--effort", options.claude.effort);
	args.push("--permission-mode", options.claude.permissionMode);
	return args;
}

export function probeClaudeCli(binary = claudeBinary()): string {
	const probe = spawnSync(binary, ["--version"], { encoding: "utf8", shell: false, timeout: 10_000 });
	if (probe.error || probe.status !== 0 || !probe.stdout.trim()) throw new Error(`Claude Code is unavailable: ${probe.error?.message || probe.stderr || "claude --version failed"}`);
	return probe.stdout.trim();
}

function emptyResult(): AgentResult {
	return { exitCode: 1, output: "", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } };
}

export async function runClaudeSubagent(options: ClaudeSubagentOptions): Promise<AgentResult> {
	if (options.execution.executor !== "claude" || !options.execution.claude) throw new Error("Claude subagent requires resolved Claude execution options");
	const cliVersion = probeClaudeCli();
	const sessionId = options.execution.session?.sessionId || randomUUID();
	const emit = (event: Omit<ProgressEvent, "timestamp" | "agent" | "phase">) => options.onProgress?.({ timestamp: Date.now(), agent: options.agentName, phase: options.phase, ...event });
	const journalPath = path.join(path.dirname(options.activityLogPath), `claude-${options.agentName}.events.jsonl`);
	fs.mkdirSync(path.dirname(journalPath), { recursive: true });
	const updateSession = (status: AgentSessionRecord["status"]) => options.onSession?.({ provider: "claude", role: options.agentName as AgentSessionRecord["role"], sessionId, lastPhase: options.phase, status, cliVersion, updatedAt: Date.now() });
	updateSession("running");
	const result = emptyResult();
	const args = buildClaudeSubagentArgs({ agentPath: options.agentPath, taskSchema: phaseHandoffJsonSchema(), sessionId, resume: Boolean(options.execution.session?.sessionId), claude: options.execution.claude });
	await new Promise<void>((resolve) => {
		const child = spawn(claudeBinary(), args, { cwd: options.cwd, shell: false, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let finished = false;
		let timedOut = false;
		const stop = () => {
			child.kill("SIGTERM");
			setTimeout(() => { if (!finished) child.kill("SIGKILL"); }, 5_000).unref();
		};
		const timer = setTimeout(() => { timedOut = true; stop(); }, TIMEOUT_MS);
		const abort = () => stop();
		if (options.signal.aborted) abort(); else options.signal.addEventListener("abort", abort, { once: true });
		const toolNames = new Map<string, string>();
		const processLine = (line: string) => {
			if (!line.trim()) return;
			const event = parseClaudeStreamEvent(line);
			fs.appendFileSync(journalPath, `${JSON.stringify(redactClaudeValue(event || { type: "unparsed", line }))}\n`);
			if (!event) { emit({ kind: "stderr", message: line.slice(0, 4_000) }); return; }
			if (event.type === "assistant") {
				for (const part of event.message?.content || []) {
					if ((part as any)?.type === "tool_use" && typeof (part as any).id === "string" && typeof (part as any).name === "string") toolNames.set((part as any).id, (part as any).name);
				}
			}
			const finishedToolId = event.type === "user" ? (event.message?.content || []).find((part: any) => part?.type === "tool_result") as any : undefined;
			for (const progress of progressFromClaudeEvent(event, options.agentName, options.phase)) emit(progress.kind === "tool-end" && finishedToolId?.tool_use_id ? { ...progress, toolName: toolNames.get(finishedToolId.tool_use_id) } : progress);
			if (event.type === "assistant") {
				const text = event.message?.content?.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n");
				if (text) options.onOutput?.(text);
			}
			if (event.type === "result") {
				if (event.structured_output !== undefined) result.output = JSON.stringify(event.structured_output);
				else if (typeof event.result === "string") result.output = event.result;
				if (event.is_error) result.errorMessage = event.result || "Claude Code returned an error";
			}
		};
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
			const lines = stdout.split("\n");
			stdout = lines.pop() || "";
			for (const line of lines) processLine(line);
		});
		child.stderr.on("data", (chunk: Buffer) => { result.stderr += chunk.toString(); emit({ kind: "stderr", message: chunk.toString().slice(0, 4_000) }); });
		child.on("error", (error) => { result.errorMessage = error.message; });
		child.on("close", (code) => {
			if (stdout.trim()) processLine(stdout);
			finished = true;
			clearTimeout(timer);
			options.signal.removeEventListener("abort", abort);
			result.exitCode = code ?? 1;
			if (timedOut) result.errorMessage = `Claude Code exceeded the ${TIMEOUT_MS / 60_000}-minute timeout`;
			if (options.signal.aborted) result.errorMessage = "Claude Code subagent was aborted";
			updateSession(result.exitCode === 0 && !result.errorMessage ? "completed" : options.signal.aborted ? "aborted" : "failed");
			resolve();
		});
		child.stdin.end(encodeClaudeUserPrompt(options.task));
	});
	if (result.exitCode === 0 && !result.output) {
		result.exitCode = 1;
		result.errorMessage = "Claude Code did not return structured output";
	}
	return result;
}
