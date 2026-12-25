import {
	type ExtensionAPI,
	type ExtensionContext,
	type InputEvent,
	VERSION,
} from "@mariozechner/pi-coding-agent";
import { matchesKey } from "@mariozechner/pi-tui";
import {
	type ContinuationLease,
	getContinuationCoordinator,
} from "../global/continuation-coordinator.js";
import { crossedThreshold } from "./policy.js";
import { loadPreferences, resolveAutoCompactAgentDir } from "./settings.js";
import { openSettings } from "./ui.js";

const RESUME =
	"Context compaction completed. Continue the unfinished task from the retained conversation and summary. Do not restart or repeat completed work; inspect current state before retrying any action.";
type ModernContext = ExtensionContext & { mode?: string };
type Boundary = {
	outcome?: string;
	messageEntryId?: string;
	toolResultEntryIds?: string[];
	context?: { pendingMessages?: unknown[] };
};
type Identity = {
	session: string;
	model: string;
	window: number;
	leaf: string;
};
type Attempt = {
	identity: Identity;
	lease: ContinuationLease;
	watchdog?: ReturnType<typeof setTimeout>;
	invalid: boolean;
	summarizing: boolean;
	native: boolean;
	ownedCommit: boolean;
	newInput: boolean;
};

function modelWindow(ctx: ExtensionContext): number | undefined {
	const model = ctx.model as
		| (NonNullable<ExtensionContext["model"]> & { type?: string })
		| undefined;
	if (
		!model ||
		(model.type !== undefined && model.type !== "chat") ||
		!Number.isSafeInteger(model.contextWindow) ||
		model.contextWindow <= 0
	)
		return undefined;
	return model.contextWindow;
}

function capability(ctx: ModernContext): string | undefined {
	if (VERSION !== "1.10.0" || ctx.mode !== "tui" || !ctx.hasUI)
		return "Automatic requests require stock Pi 1.10.0 in the interactive terminal.";
	if (!modelWindow(ctx))
		return "No supported physical model window is available.";
	const api = ctx.model?.api;
	if (api !== "openai-completions" && api !== "openai-responses")
		return `Automatic requests are not supported for ${api ?? "the selected transport"}.`;
	return undefined;
}

function identify(ctx: ExtensionContext): Identity | undefined {
	const window = modelWindow(ctx);
	const leaf = ctx.sessionManager.getLeafId();
	if (!ctx.model || window === undefined || !leaf) return undefined;
	return {
		session: ctx.sessionManager.getSessionId(),
		model: `${ctx.model.provider}/${ctx.model.id}`,
		window,
		leaf,
	};
}

function sameContext(
	expected: Identity,
	ctx: ExtensionContext,
	unchangedLeaf = false,
): boolean {
	const current = identify(ctx);
	if (
		!current ||
		expected.session !== current.session ||
		expected.model !== current.model ||
		expected.window !== current.window
	)
		return false;
	if (unchangedLeaf) return current.leaf === expected.leaf;
	const branch = ctx.sessionManager.getBranch();
	const start = branch.findIndex((entry) => entry.id === expected.leaf);
	return (
		start >= 0 &&
		!branch
			.slice(start + 1)
			.some(
				(entry) =>
					(entry.type as string) === "context_edit" ||
					entry.type === "branch_summary" ||
					(entry.type === "message" && entry.message.role === "user"),
			)
	);
}

export default function registerAutoCompact(pi: ExtensionAPI): void {
	const agentDir = resolveAutoCompactAgentDir();
	const coordinator = getContinuationCoordinator(pi);
	let saved = loadPreferences(agentDir);
	let preferences = saved.preferences;
	let edited = false;
	let disposed = false;
	let candidate: Identity | undefined;
	let operation: Attempt | undefined;
	let awaitingRearm = false;
	let suspended = false;
	let status = "Monitoring tool batches";
	let unsubscribeKeys: (() => void) | undefined;
	let observingEscape = false;
	let settingsOpen = false;
	let held: InputEvent[] = [];
	let draining:
		| {
				lease: ContinuationLease;
				message: InputEvent;
				acknowledged: boolean;
				watchdog: ReturnType<typeof setTimeout>;
		  }
		| undefined;
	const seen = new Set<string>();

	function notify(ctx: ExtensionContext, message: string): void {
		status = message;
		if (ctx.hasUI) ctx.ui.notify(`Eregion auto-compact: ${message}`, "warning");
	}

	function invalidate(reason: string): void {
		candidate = undefined;
		if (operation) {
			operation.invalid = true;
			if (operation.watchdog) clearTimeout(operation.watchdog);
			coordinator.release(operation.lease);
			status = reason;
		}
		if (draining) {
			clearTimeout(draining.watchdog);
			if (!draining.acknowledged) held.unshift(draining.message);
			coordinator.release(draining.lease);
			draining = undefined;
			status = reason;
		}
	}

	function advanceHeld(ctx: ExtensionContext, lease: ContinuationLease): void {
		if (!coordinator.isCurrent(lease) || disposed || !preferences.enabled) {
			invalidate(
				"Held messages are not sent automatically. Recover them from the settings panel.",
			);
			return;
		}
		const message = held.shift();
		if (!message) {
			coordinator.release(lease);
			draining = undefined;
			return;
		}
		const watchdog = setTimeout(() => {
			if (draining?.message !== message || draining.acknowledged) return;
			invalidate("Held input was not acknowledged");
			notify(
				ctx,
				"Held input was not acknowledged. Check the transcript before recovering it from settings.",
			);
		}, 120_000);
		watchdog.unref();
		draining = { lease, message, acknowledged: false, watchdog };
		pi.sendUserMessage(
			[{ type: "text", text: message.text }, ...(message.images ?? [])],
			{ deliverAs: "followUp" },
		);
		status = held.length
			? "Delivering held user messages in order"
			: "Delivering held user input";
		if (!ctx.hasUI) invalidate("Interactive delivery unavailable");
	}

	pi.on("session_start", (_event, ctx) => {
		unsubscribeKeys?.();
		disposed = false;
		saved = loadPreferences(agentDir);
		preferences = saved.preferences;
		edited = false;
		if (saved.warning && ctx.hasUI) ctx.ui.notify(saved.warning, "warning");
		if (
			VERSION === "1.10.0" &&
			(ctx as ModernContext).mode === "tui" &&
			ctx.hasUI &&
			typeof ctx.ui.onTerminalInput === "function"
		) {
			unsubscribeKeys = ctx.ui.onTerminalInput((data) => {
				if (!settingsOpen && matchesKey(data, "escape"))
					invalidate("Cancelled; no automatic continuation");
				return undefined;
			});
			observingEscape = typeof unsubscribeKeys === "function";
		}
	});
	pi.on("session_shutdown", () => {
		disposed = true;
		invalidate("Session ended");
		unsubscribeKeys?.();
		observingEscape = false;
		operation = undefined;
		held = [];
		seen.clear();
	});
	pi.on("model_select", () => {
		invalidate("Model changed");
		awaitingRearm = false;
		suspended = false;
	});
	const leaving = () => {
		invalidate("Session or branch changed");
		held = [];
		awaitingRearm = false;
		suspended = false;
		seen.clear();
	};
	pi.on("session_before_switch", leaving);
	pi.on("session_before_fork", leaving);
	pi.on("session_before_tree", leaving);

	pi.on("input", (event) => {
		if (event.source === "extension") return;
		candidate = undefined;
		if (operation) operation.newInput = true;
		if (
			draining ||
			(operation && (!operation.summarizing || held.length > 0))
		) {
			held.push(event);
			return { action: "handled" };
		}
		if (!operation) suspended = false;
	});
	pi.on("message_end", (event) => {
		if (draining && event.message.role === "user") {
			draining.acknowledged = true;
			clearTimeout(draining.watchdog);
		}
	});
	if (VERSION === "1.10.0") {
		const events = pi as unknown as {
			on(
				event: "agent_settled",
				handler: (event: { aborted: boolean }, ctx: ExtensionContext) => void,
			): void;
		};
		events.on("agent_settled", (event, ctx) => {
			candidate = undefined;
			if (!draining) return;
			if (event.aborted || !draining.acknowledged)
				invalidate(
					"Delivery interrupted. Recover held messages from settings.",
				);
			else advanceHeld(ctx, draining.lease);
		});
	}
	pi.on("session_before_compact", (event) => {
		candidate = undefined;
		if (!operation) {
			awaitingRearm = true;
			return;
		}
		const reason = (event as typeof event & { reason?: string }).reason;
		if (reason !== "manual" || operation.summarizing) {
			operation.native = true;
			invalidate("Another compaction took priority");
		} else {
			operation.summarizing = true;
			if (operation.invalid) return { cancel: true };
		}
	});
	pi.on("session_compact", (event) => {
		candidate = undefined;
		if (operation?.summarizing && !operation.native && !event.fromExtension)
			operation.ownedCommit = true;
		else awaitingRearm = true;
	});

	pi.on("turn_end", (event, ctx) => {
		candidate = undefined;
		if (
			disposed ||
			!observingEscape ||
			!preferences.enabled ||
			operation ||
			draining ||
			held.length ||
			capability(ctx)
		)
			return;
		const boundary = event as typeof event & Boundary;
		const identity = identify(ctx);
		const usage = ctx.getContextUsage();
		if (
			boundary.outcome !== "completed" ||
			!identity ||
			!usage ||
			usage.contextWindow !== identity.window ||
			usage.tokens === null ||
			!Number.isFinite(usage.tokens) ||
			usage.tokens < 0
		)
			return;
		const crossed = crossedThreshold(
			usage.tokens,
			identity.window,
			preferences.thresholdPercent,
		);
		if (awaitingRearm) {
			if (!crossed) {
				awaitingRearm = false;
				status = "Monitoring tool batches";
			}
			return;
		}
		if (
			suspended ||
			!crossed ||
			ctx.signal?.aborted ||
			ctx.hasPendingMessages() ||
			boundary.context?.pendingMessages?.length ||
			event.message.role !== "assistant" ||
			event.message.stopReason !== "toolUse" ||
			!event.toolResults.length ||
			boundary.toolResultEntryIds?.length !== event.toolResults.length ||
			!boundary.messageEntryId ||
			seen.has(boundary.messageEntryId)
		)
			return;
		const branchIds = new Set(
			ctx.sessionManager.getBranch().map((entry) => entry.id),
		);
		if (
			!branchIds.has(boundary.messageEntryId) ||
			!boundary.toolResultEntryIds.every((id) => branchIds.has(id))
		)
			return;
		seen.add(boundary.messageEntryId);
		candidate = identity;
	});

	pi.on("turn_start", (_event, ctx) => {
		const identity = candidate;
		candidate = undefined;
		if (
			!identity ||
			disposed ||
			operation ||
			!preferences.enabled ||
			capability(ctx) ||
			ctx.signal?.aborted ||
			ctx.hasPendingMessages() ||
			!sameContext(identity, ctx, true)
		)
			return;
		const usage = ctx.getContextUsage();
		if (
			!usage ||
			usage.contextWindow !== identity.window ||
			!crossedThreshold(
				usage.tokens,
				identity.window,
				preferences.thresholdPercent,
			)
		)
			return;
		const lease = coordinator.claim("auto-compact");
		if (!lease) return;
		const current: Attempt = {
			identity,
			lease,
			invalid: false,
			summarizing: false,
			native: false,
			ownedCommit: false,
			newInput: false,
		};
		operation = current;
		status = "Compacting with Pi";
		current.watchdog = setTimeout(() => {
			if (operation !== current) return;
			invalidate("Automatic continuation timed out");
			suspended = true;
			notify(
				ctx,
				"Automatic continuation timed out. Pi may still be compacting.",
			);
		}, 120_000);
		current.watchdog.unref();
		function done(success: boolean): void {
			if (operation !== current) return;
			clearTimeout(current.watchdog);
			operation = undefined;
			const allowed =
				success &&
				current.ownedCommit &&
				!current.invalid &&
				!disposed &&
				preferences.enabled &&
				!capability(ctx) &&
				sameContext(current.identity, ctx) &&
				coordinator.isCurrent(current.lease) &&
				ctx.isIdle() &&
				!ctx.hasPendingMessages();
			if (!success) {
				suspended = true;
				notify(
					ctx,
					held.length
						? "Compaction did not complete. Recover held input from /eregion-auto-compact."
						: "Compaction did not complete. Continue manually or use /compact.",
				);
			} else {
				awaitingRearm = true;
				status = "Waiting for a successful response below the threshold";
			}
			if (allowed && held.length) {
				advanceHeld(ctx, current.lease);
				return;
			}
			coordinator.release(current.lease);
			if (allowed && !current.newInput)
				pi.sendMessage(
					{
						customType: "eregion-auto-compact-resume",
						content: RESUME,
						display: true,
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				);
		}
		try {
			ctx.compact({ onComplete: () => done(true), onError: () => done(false) });
		} catch {
			done(false);
		}
	});

	pi.registerCommand("eregion-auto-compact", {
		description: "Configure Eregion’s percentage-based context compaction",
		async handler(args, ctx) {
			if (args.trim()) {
				ctx.ui.notify("Usage: /eregion-auto-compact", "warning");
				return;
			}
			settingsOpen = true;
			try {
				await openSettings(ctx, agentDir, {
					current: () => ({
						preferences,
						saved,
						edited,
						status:
							capability(ctx) ??
							(!observingEscape
								? "Cancellation observation unavailable."
								: status),
						window: modelWindow(ctx),
						held: held.length,
					}),
					update(next) {
						if (!next.enabled)
							invalidate("Disabled; no automatic continuation");
						if (next.enabled !== preferences.enabled) {
							awaitingRearm = false;
							suspended = false;
							status = "Monitoring tool batches";
						}
						preferences = next;
						edited = true;
					},
					didSave(value) {
						saved = value;
						edited = false;
					},
					recover() {
						if (
							operation ||
							draining ||
							!held.length ||
							!ctx.isIdle() ||
							ctx.hasPendingMessages()
						)
							return false;
						const message = held.shift();
						if (!message) return false;
						pi.sendUserMessage(
							[{ type: "text", text: message.text }, ...(message.images ?? [])],
							{ deliverAs: "followUp" },
						);
						return true;
					},
				});
			} finally {
				settingsOpen = false;
			}
		},
	});
}
