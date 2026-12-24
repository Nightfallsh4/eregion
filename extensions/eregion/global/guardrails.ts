/**
 * Guardrails Extension
 *
 * Protects against two categories of access:
 *
 * 1) **Outside working directory** — When pi tries to read, write, edit, list,
 *    grep, or otherwise access files/directories outside the working directory,
 *    the user is asked for permission.
 * 2) **Sensitive files** — When pi tries to read, write, or edit sensitive files
 *    (e.g., .env, .env.*, SSH keys, credentials) even inside the working
 *    directory, the user is asked for permission.
 *
 * Exception: **pi's own install directory** (the @earendil-works/pi-coding-agent
 * package root — docs, examples, source) is always accessible without prompts,
 * including writes, edits, and output redirection.
 *
 * Exception: **always-safe paths** — /dev/null (exact), everything under /tmp
 * (prefix), and pi's install directory never prompt. Caveat: because /tmp is
 * world-writable and any local process can plant a file there, *executing* a
 * file from /tmp (via an interpreter like bash/python/node, or directly) still
 * requires permission.
 *
 * For each interception the user can:
 *   - Allow this once
 *   - Allow and don't ask again this session (remembers the path until restart)
 *   - Allow and add the path to the project or global whitelist
 *   - Reject (blocks just this operation)
 *   - Reject and stop execution (blocks and gracefully shuts down pi)
 *
 * If the user hasn't responded within 10 seconds, a desktop notification
 * fires as a reminder. Session permissions reset on restart; whitelists persist.
 */

import {
	type ExtensionAPI,
	type ExtensionContext,
	isBashToolResult,
	isToolCallEventType,
} from "@mariozechner/pi-coding-agent";
import { resolve } from "node:path";
import {
	readGuardrailRelay,
	requestGuardrailPermission,
	selectGuardrailPermission,
} from "./guardrails-relay.js";
import {
	addWhitelistedPath,
	applyGuardrailChoice,
	classifyGuardrailRequest,
	grantCreatedWorktrunkPath,
	grantPlainWorktrunkCreate,
	snapshotPlainWorktrunkCreate,
	renderGuardrailPrompt,
	type GuardrailRequest,
	type GuardrailTool,
} from "./guardrail-policy.js";

export default function (pi: ExtensionAPI) {
	const pending = new Map<
		string,
		{
			command: string;
			cwd: string;
			snapshot: NonNullable<ReturnType<typeof snapshotPlainWorktrunkCreate>>;
		}
	>();
	pi.registerCommand("guardrails-allow", {
		description:
			"Add a path to the project or global guardrails whitelist: /guardrails-allow project|global <path>",
		handler: async (args, ctx) => {
			const match = args.trim().match(/^(project|global)\s+(.+)$/s);
			if (!match || !match[2].trim()) {
				ctx.ui.notify(
					"Usage: /guardrails-allow project|global <path>",
					"warning",
				);
				return;
			}
			try {
				addWhitelistedPath(
					match[1] as "project" | "global",
					match[2].trim(),
					ctx.cwd,
				);
				ctx.ui.notify(
					`Added ${resolve(ctx.cwd, match[2].trim())} to the ${match[1]} guardrails whitelist.`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(
					`Could not update guardrails whitelist: ${String(error)}`,
					"error",
				);
			}
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		for (const tool of ["read", "write", "edit"] as const) {
			if (isToolCallEventType(tool, event))
				return guard(ctx, tool, {
					path:
						typeof event.input.path === "string" ? event.input.path : undefined,
				});
		}
		for (const tool of ["ls", "grep", "find"] as const) {
			if (isToolCallEventType(tool, event)) {
				const params = event.input as Record<string, unknown>;
				const path =
					tool === "ls"
						? (params.path ?? params.pattern ?? params.directory)
						: tool === "grep"
							? (params.path ?? params.pattern)
							: (params.path ?? params.directory);
				return guard(ctx, tool, {
					path: typeof path === "string" ? path : undefined,
				});
			}
		}
		if (isToolCallEventType("bash", event)) {
			const command =
				typeof event.input.command === "string"
					? event.input.command
					: undefined;
			const blocked = await guard(ctx, "bash", { command });
			if (!blocked && command) {
				const snapshot = snapshotPlainWorktrunkCreate(command, ctx.cwd);
				if (snapshot)
					pending.set(event.toolCallId, { command, cwd: ctx.cwd, snapshot });
			}
			return blocked;
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (!isBashToolResult(event)) return undefined;
		const entry = pending.get(event.toolCallId);
		pending.delete(event.toolCallId);
		if (event.isError) return undefined;
		const output = event.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		const command = event.input.command;
		if (typeof command !== "string") return undefined;
		const granted =
			(entry && entry.command === command && entry.cwd === ctx.cwd
				? grantPlainWorktrunkCreate(entry.snapshot, ctx.cwd)
				: undefined) ?? grantCreatedWorktrunkPath(command, output, ctx.cwd);
		if (granted && ctx.hasUI)
			ctx.ui.notify(
				`Guardrails granted project access to new worktree: ${granted}`,
				"info",
			);
		return undefined;
	});
}

async function guard(
	ctx: ExtensionContext,
	tool: GuardrailTool,
	input: { path?: string; command?: string },
): Promise<{ block: true; reason: string } | undefined> {
	const request = classifyGuardrailRequest({ tool, ...input }, ctx.cwd);
	return request ? promptUser(ctx, request) : undefined;
}

// ─────────────────────────────────────────────────────
// User prompt (workflow children relay this selector to their parent)
// ─────────────────────────────────────────────────────

function requireGuardrailCheck(
	request: GuardrailRequest,
): asserts request is GuardrailRequest & {
	check: Exclude<GuardrailRequest["check"], null>;
} {
	if (!request.check)
		throw new Error("Guardrail permission request requires an access check");
}

async function promptUser(
	ctx: ExtensionContext,
	request: GuardrailRequest,
): Promise<{ block: true; reason: string } | undefined> {
	requireGuardrailCheck(request);
	const check = request.check;
	const operationDescription = request.operation;
	const reasonLabel =
		check.reasonType === "outside"
			? "outside working directory"
			: check.reasonType === "tmp-exec"
				? "executing a file from world-writable /tmp"
				: `sensitive: ${check.description.replace(/^sensitive file: /, "")}`;
	const promptText = renderGuardrailPrompt(request, ctx.cwd);

	let choice: string | undefined;
	try {
		const relay = readGuardrailRelay(ctx.sessionManager?.getSessionFile?.());
		if (relay) {
			// Route before checking hasUI: JSON-mode children have no local UI.
			choice = await requestGuardrailPermission(relay, promptText, ctx.signal);
		} else if (ctx.hasUI) {
			choice = await selectGuardrailPermission(ctx, promptText);
		} else {
			return {
				block: true,
				reason: `Guardrails: ${operationDescription} blocked — ${reasonLabel} (non-interactive mode)`,
			};
		}
	} catch {
		return {
			block: true,
			reason:
				"Guardrails: parent permission prompt unavailable; operation blocked.",
		};
	}

	const decision = applyGuardrailChoice(choice, request, ctx.cwd);
	if (decision.allow) return undefined;
	if (decision.error) {
		ctx.ui.notify(
			`Could not update guardrails whitelist: ${decision.error}`,
			"error",
		);
		return {
			block: true,
			reason: "Guardrails: whitelist update failed; operation blocked.",
		};
	}
	if (decision.stop) ctx.abort();
	return {
		block: true,
		reason: `Guardrails: ${operationDescription} blocked — ${reasonLabel}${decision.reason ? ` (${decision.reason})` : ""}.`,
	};
}
