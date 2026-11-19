import { createHash, randomUUID } from "node:crypto";
import type { AgentSessionRecord } from "./execution.js";
import type {
	ClaudeExecutorMode,
	ClaudePhaseTurn,
	ClaudePhaseTurnState,
	WorkflowState,
} from "./types.js";

const TERMINAL_STATES = new Set<ClaudePhaseTurnState>([
	"completed",
	"failed",
	"stopped",
]);
const MAX_REASON_LENGTH = 512;
const _MAX_RETRY_HISTORY = 10;
const CONTROL_CHARACTER_PATTERN = "[\\u0000-\\u001f\\u007f]+";
const CONTROL_CHARACTERS = new RegExp(CONTROL_CHARACTER_PATTERN, "g");

const TRANSITIONS: Readonly<
	Record<ClaudePhaseTurnState, readonly ClaudePhaseTurnState[]>
> = {
	created: ["terminal-ready", "failed", "stopped"],
	"terminal-ready": ["Claude-started", "failed", "stopped"],
	"Claude-started": ["phase-prompt-submitted", "failed", "stopped"],
	"phase-prompt-submitted": [
		"waiting-for-permission",
		"waiting-for-workspace-trust",
		"working",
		"handoff-written",
		"failed",
		"stopped",
	],
	"waiting-for-permission": ["working", "handoff-written", "failed", "stopped"],
	"waiting-for-workspace-trust": [
		"working",
		"handoff-written",
		"failed",
		"stopped",
	],
	working: ["waiting-for-permission", "handoff-written", "failed", "stopped"],
	"handoff-written": ["handoff-validated", "failed", "stopped"],
	"handoff-validated": ["completed", "failed", "stopped"],
	completed: [],
	failed: [],
	stopped: [],
};

export interface ClaudePhaseTurnInput {
	role: AgentSessionRecord["role"];
	phase: string;
	task: string;
	mode: ClaudeExecutorMode;
	retryOf?: string;
	retryReason?: string;
}

export interface ClaudePhaseTurnUpdate {
	reason?: string;
	sessionId?: string;
	herdrAgentName?: string;
	herdrTabId?: string;
	herdrPaneId?: string;
	handoffPath?: string;
	handoffNonce?: string;
}

export interface ClaudePhaseLifecycle {
	prepare(input: ClaudePhaseTurnInput): {
		action: "submit" | "recover";
		turn: ClaudePhaseTurn;
	};
	transition(
		phaseTurnId: string,
		next: ClaudePhaseTurnState,
		update?: ClaudePhaseTurnUpdate,
	): ClaudePhaseTurn;
	attachSession(
		phaseTurnId: string,
		session: ClaudePhaseTurnUpdate,
	): ClaudePhaseTurn;
	get(phaseTurnId: string): ClaudePhaseTurn | undefined;
}

export function taskHash(task: string): string {
	return createHash("sha256").update(task, "utf8").digest("hex");
}

export function isTerminalClaudePhaseTurn(turn: ClaudePhaseTurn): boolean {
	return TERMINAL_STATES.has(turn.state);
}

function boundedReason(reason: string | undefined): string | undefined {
	if (!reason) return undefined;
	return reason.replace(CONTROL_CHARACTERS, " ").slice(0, MAX_REASON_LENGTH);
}

function updateTurn(state: WorkflowState, turn: ClaudePhaseTurn): void {
	state.claudePhaseTurns = {
		...(state.claudePhaseTurns || {}),
		[turn.phaseTurnId]: turn,
	};
}

export function createClaudePhaseLifecycle(
	state: WorkflowState,
	persist: () => void,
	now: () => number = Date.now,
): ClaudePhaseLifecycle {
	const get = (phaseTurnId: string): ClaudePhaseTurn | undefined =>
		state.claudePhaseTurns?.[phaseTurnId];
	const save = (turn: ClaudePhaseTurn): ClaudePhaseTurn => {
		updateTurn(state, turn);
		persist();
		return turn;
	};

	return {
		prepare(input) {
			const hash = taskHash(input.task);
			const matching = Object.values(state.claudePhaseTurns || {}).filter(
				(turn) =>
					turn.role === input.role &&
					turn.phase === input.phase &&
					turn.mode === input.mode &&
					turn.taskHash === hash &&
					turn.submissionCount > 0,
			);
			const existing = matching.find(
				(turn) => !isTerminalClaudePhaseTurn(turn),
			);
			if (existing) return { action: "recover", turn: existing };
			const previous = matching
				.filter(isTerminalClaudePhaseTurn)
				.sort((left, right) => right.updatedAt - left.updatedAt)[0];

			const timestamp = now();
			const retryOf = input.retryOf || previous?.phaseTurnId;
			const retryReason = boundedReason(
				input.retryReason ||
					(previous ? `retry after ${previous.state}` : undefined),
			);
			const turn: ClaudePhaseTurn = {
				phaseTurnId: randomUUID(),
				role: input.role,
				phase: input.phase,
				taskHash: hash,
				mode: input.mode,
				state: "created",
				submissionCount: 0,
				createdAt: timestamp,
				updatedAt: timestamp,
				...(retryOf ? { retryOf } : {}),
				...(retryReason
					? {
							retryHistory: [
								{
									timestamp,
									reason: retryReason,
									...(retryOf ? { previousTurnId: retryOf } : {}),
								},
							],
						}
					: {}),
			};
			save(turn);
			return {
				action: "submit",
				turn: this.transition(turn.phaseTurnId, "terminal-ready"),
			};
		},

		transition(phaseTurnId, next, update = {}) {
			const current = get(phaseTurnId);
			if (!current) throw new Error(`Unknown Claude phase turn ${phaseTurnId}`);
			if (isTerminalClaudePhaseTurn(current))
				throw new Error(
					`Claude phase turn ${phaseTurnId} is terminal (${current.state})`,
				);
			if (next === "phase-prompt-submitted" && current.submissionCount !== 0)
				throw new Error(
					`Claude phase turn ${phaseTurnId} already has a submission`,
				);
			if (!TRANSITIONS[current.state].includes(next))
				throw new Error(
					`Invalid Claude phase transition ${current.state} → ${next}`,
				);

			const timestamp = now();
			const reason = boundedReason(update.reason);
			return save({
				...current,
				...update,
				...(reason ? { terminalReason: reason } : {}),
				state: next,
				updatedAt: timestamp,
				...(next === "phase-prompt-submitted"
					? { submissionCount: 1, submittedAt: timestamp }
					: {}),
				...(TERMINAL_STATES.has(next) ? { terminalAt: timestamp } : {}),
			});
		},

		attachSession(phaseTurnId, session: ClaudePhaseTurnUpdate) {
			const current = get(phaseTurnId);
			if (!current) throw new Error(`Unknown Claude phase turn ${phaseTurnId}`);
			return save({ ...current, ...session, updatedAt: now() });
		},

		get,
	};
}
