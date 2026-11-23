import { execFileSync } from "node:child_process";
import { lstatSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	classifyGuardrailRequest,
	type GuardrailTool,
} from "../global/guardrail-policy.js";
import { isReviewerCommitCommand } from "../global/plan-only.js";
import type { WorkerInvocation } from "./contracts.js";
import { readBoundedJson, record } from "./files.js";
import { runRepoJob, workerCheckpointDigest } from "./worker.js";

const tools = new Set(["read", "write", "edit", "grep", "find", "ls", "bash"]);

export default function factoryWorker(pi: ExtensionAPI): void {
	if (
		process.argv[2] === "--factory-phase" ||
		process.argv[2] === "--factory-image-phase" ||
		process.argv[2] === "--factory-hosted-phase"
	) {
		const allow: unknown = JSON.parse(
			process.env.EREGION_FACTORY_PHASE_TOOLS ?? "[]",
		);
		const enrolled = new Set(
			Array.isArray(allow) ? allow.filter((tool) => tools.has(tool)) : [],
		);
		pi.on("tool_call", (event, ctx) => {
			if (!enrolled.has(event.toolName))
				return { block: true, reason: "Tool unavailable in factory mode" };
			const input = event.input as Record<string, unknown>;
			const path = input.path ?? input.directory;
			try {
				const docsDirectory = process.env.EREGION_FACTORY_DOCS_DIRECTORY;
				const docsWrite =
					docsDirectory &&
					(event.toolName === "write" || event.toolName === "edit");
				// Keep Get-Docs paths canonical before Pi's own tool path expansion.
				if (
					(docsDirectory && event.toolName === "bash") ||
					(docsWrite &&
						(typeof path !== "string" ||
							!path
								.split("/")
								.every(
									(part) =>
										/^[a-zA-Z0-9_. -]+$/.test(part) &&
										part !== "." &&
										part !== "..",
								) ||
							!resolve(ctx.cwd, path).startsWith(`${docsDirectory}/`)))
				)
					throw new Error(
						"Get-Docs may write only relative paths in its assigned library directory",
					);
				const designPath = process.env.EREGION_FACTORY_DESIGN_PATH;
				const designWrite =
					designPath &&
					(event.toolName === "write" || event.toolName === "edit");
				if (
					(designPath && event.toolName === "bash") ||
					(designWrite &&
						(typeof path !== "string" ||
							(path !== designPath && `${ctx.cwd}/${path}` !== designPath)))
				)
					throw new Error("Designer may write only the isolated preview");
				const branch = process.env.EREGION_FACTORY_REVIEW_BRANCH;
				if (branch && (event.toolName === "write" || event.toolName === "edit"))
					throw new Error("Read-only Reviewer");
				if (
					branch &&
					event.toolName === "bash" &&
					typeof input.command === "string"
				) {
					const command = input.command.trim();
					if (
						isReviewerCommitCommand(
							command,
							process.env.EREGION_REVIEWER_COMMIT_EXCEPTION === "1",
						)
					) {
						const parts =
							/^git add -- ((?:[a-zA-Z0-9_.@/+~-]+ )*[a-zA-Z0-9_.@/+~-]+) && git commit -m (['"])[a-zA-Z0-9 .:_/-]{1,180}\2$/.exec(
								command,
							);
						const names = parts?.[1].split(" ");
						if (
							!names?.every(
								(name) =>
									!name.startsWith("/") &&
									!name.startsWith("-") &&
									name
										.split("/")
										.every(
											(part) =>
												part &&
												part !== "." &&
												part !== ".." &&
												part.toLowerCase() !== ".git" &&
												part !== "acache",
										),
							) ||
							!/^factory\/[a-zA-Z0-9_-]+$/.test(branch) ||
							!process.env.GIT_DIR?.startsWith("/factory-job/") ||
							process.env.GIT_WORK_TREE !== ctx.cwd ||
							execFileSync("git", ["symbolic-ref", "HEAD"], {
								cwd: ctx.cwd,
								encoding: "utf8",
								timeout: 3000,
							}).trim() !== `refs/heads/${branch}` ||
							execFileSync("git", ["rev-parse", "HEAD"], {
								cwd: ctx.cwd,
								encoding: "utf8",
								timeout: 3000,
							}).trim() !== process.env.EREGION_FACTORY_REVIEW_BASE
						)
							throw new Error("Invalid scoped reviewer commit");
						return;
					}
					const quality: unknown = JSON.parse(
						process.env.EREGION_FACTORY_REVIEW_QUALITY ?? "[]",
					);
					if (
						(Array.isArray(quality) &&
							quality.some(
								(value) =>
									typeof value === "string" && value.trim() === command,
							)) ||
						/^git (?:diff(?: --(?:check|stat|cached))?|status(?: --short)?|rev-parse HEAD|log(?: -[1-9])?)$/.test(
							command,
						)
					)
						return;
					throw new Error("Unsupported Reviewer shell command");
				}
				if (typeof path === "string") {
					const target = resolve(ctx.cwd, path);
					if (target !== ctx.cwd && !target.startsWith(`${ctx.cwd}/`))
						throw new Error("Path escapes workspace");
					for (
						let candidate = target;
						candidate !== ctx.cwd;
						candidate = dirname(candidate)
					) {
						try {
							const stat = lstatSync(candidate);
							if (
								stat.isSymbolicLink() ||
								((docsWrite || designWrite) &&
									candidate === target &&
									(!stat.isFile() || stat.nlink !== 1))
							)
								throw new Error("Unsafe file for this tool");
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "ENOENT")
								throw error;
						}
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
		const outcome = await runRepoJob(input, {
			pi,
			ctx,
			version,
			attemptDir: "/factory-job",
			launcherSocket:
				typeof envelope.launcherSocket === "string"
					? envelope.launcherSocket
					: undefined,
		});
		const temporary = "/factory-job/result.tmp";
		const checkpointDigest =
			envelope.launcherSocket && outcome.status === "paused"
				? workerCheckpointDigest(input, outcome)
				: undefined;
		writeFileSync(
			temporary,
			JSON.stringify({
				key: input.key,
				runId: input.runId,
				version,
				outcome,
				checkpointDigest,
			}),
			{ flag: "wx", mode: 0o600, flush: true },
		);
		renameSync(temporary, "/factory-job/result.json");
	});
}
