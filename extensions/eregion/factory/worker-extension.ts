import { lstatSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	classifyGuardrailRequest,
	type GuardrailTool,
} from "../global/guardrail-policy.js";
import type { WorkerInvocation } from "./contracts.js";
import { readBoundedJson, record } from "./files.js";
import { runRepoJob } from "./worker.js";

const tools = new Set(["read", "write", "edit", "grep", "find", "ls", "bash"]);

export default function factoryWorker(pi: ExtensionAPI): void {
	if (process.argv[2] === "--factory-phase") {
		pi.on("tool_call", (event, ctx) => {
			if (!tools.has(event.toolName))
				return { block: true, reason: "Tool unavailable in factory mode" };
			const input = event.input as Record<string, unknown>;
			const path = input.path ?? input.directory;
			try {
				if (typeof path === "string") {
					let candidate = resolve(ctx.cwd, path);
					if (candidate !== ctx.cwd && !candidate.startsWith(`${ctx.cwd}/`))
						throw new Error("Path escapes workspace");
					while (candidate !== ctx.cwd) {
						try {
							if (lstatSync(candidate).isSymbolicLink())
								throw new Error("Symlink requires permission");
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "ENOENT")
								throw error;
						}
						candidate = dirname(candidate);
					}
				}
				const decision = classifyGuardrailRequest(
					{
						tool: event.toolName as GuardrailTool,
						path: typeof path === "string" ? path : undefined,
						command:
							typeof input.command === "string" ? input.command : undefined,
					},
					ctx.cwd,
					false,
				);
				if (!decision) return;
			} catch {
				/* A failed permission check is not permission. */
			}
			return {
				block: true,
				reason:
					"Tool requires an unmodelled permission; factory does not grant it",
			};
		});
		return;
	}
	pi.on("session_start", async (_event, ctx) => {
		const envelope = record(
			readBoundedJson("/factory-job/invocation.json", 2 * 1024 * 1024),
		);
		const input = record(envelope.invocation) as unknown as WorkerInvocation;
		const version = Number(envelope.version);
		const outcome = await runRepoJob(input, { pi, ctx, version });
		const temporary = "/factory-job/result.tmp";
		writeFileSync(
			temporary,
			JSON.stringify({ key: input.key, runId: input.runId, version, outcome }),
			{ flag: "wx", mode: 0o600, flush: true },
		);
		renameSync(temporary, "/factory-job/result.json");
	});
}
