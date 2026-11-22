import type { DrainStatus } from "./maintenance.js";
import {
	digestPattern,
	type ReleaseSelection,
	type UpdateCheckpoint,
	type UpdateJournal,
	type UpdateJournalEntry,
	type UpdateReceipt,
} from "./update-journal.js";

/** Host primitives live in the separately installed supervisor, never in a release package. */
export interface UpdateHost {
	selection(): Promise<ReleaseSelection>;
	quickFixEligible?(
		candidateId: string,
		policyRevision: number,
	): Promise<boolean>;
	/** Rechecks one-use authority, exact package, installed base and any live delegated policy. */
	validate(receipt: UpdateReceipt): Promise<boolean>;
	requestDrain(operation: string): Promise<DrainStatus>;
	freeze(operation: string): Promise<DrainStatus>;
	stopWriter(operation: string): Promise<void>;
	capture(
		selection: ReleaseSelection,
		operation: string,
	): Promise<UpdateCheckpoint>;
	/** Receives a copy of the checkpoint; migrations cannot touch the recovery copy. */
	stage(
		receipt: UpdateReceipt,
		checkpoint: UpdateCheckpoint,
		signal: AbortSignal,
	): Promise<ReleaseSelection>;
	/** Run with a separate sandbox identity, no credentials, mounts of owner material or egress. */
	probation(
		selection: ReleaseSelection,
		operation: string,
		signal: AbortSignal,
	): Promise<{
		manifest: ReleaseSelection["manifest"];
		schema: number;
		integrity: boolean;
		workDigest: string;
		recoveryPaths: boolean;
		fenced: boolean;
	}>;
	/** Must prove exit even if probation failed before returning a receipt. */
	stopProbation(operation: string): Promise<void>;
	/** Compare-and-swap a single owner-controlled pointer for release/source/config/state. */
	select(expected: ReleaseSelection, next: ReleaseSelection): Promise<void>;
	/** Start the exact selected release if needed and resume only the owning fence (idempotent). */
	resume(selection: ReleaseSelection, operation: string): Promise<void>;
}
const equal = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

export class UpdateAuthorizationRejected extends Error {
	constructor() {
		super("Stale or invalid install authority");
	}
}

export class FactoryUpdater {
	constructor(
		private readonly journal: UpdateJournal,
		private readonly host: UpdateHost,
		private readonly options: {
			drainMs?: number;
			probationMs?: number;
			pollMs?: number;
			now?: () => number;
		} = {},
	) {}
	async accept(receipt: UpdateReceipt): Promise<string> {
		const unlock = this.journal.lock();
		try {
			const existing = this.journal.read(receipt.intent.intentId);
			if (
				!existing &&
				(!equal(await this.host.selection(), receipt.previous) ||
					!(await this.host.validate(receipt)))
			)
				throw new UpdateAuthorizationRejected();
			return this.journal.queue(receipt, this.now()).operationId;
		} finally {
			unlock();
		}
	}
	withdraw(operation: string): boolean {
		const unlock = this.journal.lock();
		try {
			return this.journal.withdraw(operation, this.now());
		} finally {
			unlock();
		}
	}
	private now() {
		return (this.options.now ?? Date.now)();
	}
	async tick(operation: string): Promise<UpdateJournalEntry> {
		const unlock = this.journal.lock();
		try {
			let row = this.journal.read(operation);
			if (!row) throw new Error("Unknown update operation");
			const write = (
				status: UpdateJournalEntry["status"],
				patch?: Parameters<UpdateJournal["advance"]>[3],
			) => {
				if (!row) throw new Error("Missing update operation");
				row = this.journal.advance(row, status, this.now(), patch);
				return row;
			};
			const finish = async (selection: ReleaseSelection) => {
				await this.host.resume(selection, operation);
				return write(row!.status, { resumed: true });
			};
			const rollback = async () => {
				if (!row) throw new Error("Missing update operation");
				const { previous, selection } = row;
				await this.host.stopProbation(operation);
				const current = await this.host.selection();
				if (!equal(current, previous)) {
					if (!selection || !equal(current, selection))
						return write("blocked", {
							blocker: "Ambiguous release selection; recover offline",
							resumed: false,
						});
					await this.host.select(selection, previous);
				}
				write("rolled-back", {
					blocker:
						"Candidate checks did not commit; restored known-good release",
				});
				return finish(previous);
			};
			if (
				row.status === "installed" ||
				row.status === "rolled-back" ||
				row.status === "blocked"
			) {
				if (row.resumed || (row.status === "blocked" && !row.resumePrevious))
					return row;
				const selected =
					row.status === "installed" ? row.selection : row.previous;
				if (!selected || !equal(await this.host.selection(), selected))
					throw new Error(
						"Committed release selection changed; recover offline",
					);
				return finish(selected);
			}
			if (row.status === "checking" || row.status === "switching")
				return rollback();
			if (this.journal.isWithdrawn(operation))
				return write("blocked", {
					blocker: "Operator withdrew approval before switching",
					resumed: true,
				});
			if (row.status === "deferred" && !row.resumed)
				return finish(row.previous);
			const { previous, candidate } = row;
			if (!equal(await this.host.selection(), previous))
				return write("blocked", {
					blocker: "Expected installed release has changed",
					resumed: row.status !== "draining",
				});
			if (row.status !== "draining") {
				if (!(await this.host.validate(row)))
					return write("blocked", {
						blocker: "Install authority or exact package is no longer current",
						resumed: true,
					});
				write("draining", { resumed: false, blocker: undefined });
			}
			let fence = await this.host.requestDrain(operation);
			const deadline = row!.at + (this.options.drainMs ?? 30_000);
			while (this.now() < deadline) {
				fence = await this.host.freeze(operation);
				if (
					fence.operationId === operation &&
					fence.mode === "frozen" &&
					!fence.blockers.length
				)
					break;
				await Bun.sleep(this.options.pollMs ?? 100);
			}
			if (
				fence.operationId !== operation ||
				fence.mode !== "frozen" ||
				fence.blockers.length
			) {
				write("deferred", {
					blocker:
						fence.blockers.join(", ").slice(0, 1024) || "Drain timed out",
				});
				return finish(previous);
			}
			if (!(await this.host.validate(row!))) {
				write("blocked", {
					blocker: "Install authority or exact package changed during drain",
					resumePrevious: true,
				});
				return finish(previous);
			}
			write("switching");
			try {
				await this.host.stopWriter(operation);
				const checkpoint = await this.host.capture(previous, operation);
				if (
					!digestPattern.test(checkpoint.digest) ||
					!digestPattern.test(checkpoint.workDigest) ||
					!checkpoint.location
				)
					throw new Error("Missing verified recovery checkpoint");
				write("switching", { checkpoint });
				const signal = AbortSignal.timeout(this.options.probationMs ?? 30_000);
				const staged = await this.host.stage(row!, checkpoint, signal);
				if (
					!equal(staged.manifest, candidate) ||
					staged.stateId === previous.stateId
				)
					throw new Error(
						"Candidate must use the exact approved build and a separate state copy",
					);
				write("checking", { selection: staged });
				const health = await this.host.probation(staged, operation, signal);
				signal.throwIfAborted();
				if (
					!health.fenced ||
					!health.integrity ||
					!health.recoveryPaths ||
					health.workDigest !== checkpoint.workDigest ||
					!equal(health.manifest, candidate) ||
					!Number.isSafeInteger(health.schema) ||
					health.schema < candidate.schema.minimum ||
					health.schema > candidate.schema.maximum
				)
					throw new Error(
						"Probation did not prove release, recovery or state compatibility",
					);
				await this.host.stopProbation(operation);
				await this.host.select(previous, staged);
				write("installed");
			} catch (error) {
				// A write can fail after rename; never roll back a committed release.
				if (this.journal.read(operation)?.status === "installed") throw error;
				return rollback();
			}
			return finish(row!.selection!);
		} finally {
			unlock();
		}
	}
}
