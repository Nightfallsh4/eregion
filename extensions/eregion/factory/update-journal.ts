import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type {
	AuthenticatedActor,
	ReleaseManifest,
	UpdateInstallIntent,
} from "./contracts.js";
import { readBoundedJson } from "./files.js";
import {
	acquireUpdateOperationLock,
	writePrivateControl,
} from "./service-control.js";
import { assertPrivate } from "./store.js";

export const updateId = /^[a-zA-Z0-9_-]{1,128}$/;
export const digestPattern = /^[a-f0-9]{64}$/;
export type UpdateDisposition =
	| "queued"
	| "draining"
	| "switching"
	| "checking"
	| "installed"
	| "deferred"
	| "rolled-back"
	| "blocked";
export interface ReleaseSelection {
	manifest: ReleaseManifest;
	stateId: string;
	configId: string;
}
export interface UpdateCheckpoint {
	location: string;
	digest: string;
	/** Digest over preserved task, job, pending decision and occurrence identities. */
	workDigest: string;
}
export interface UpdateReceipt {
	intent: UpdateInstallIntent;
	previous: ReleaseSelection;
	candidate: ReleaseManifest;
	evidence: {
		taskId: string;
		projectId: string;
		title: string;
		packetId: string;
		approver: AuthenticatedActor;
		proposalId?: string;
	};
}
export interface UpdateJournalEntry extends UpdateReceipt {
	operationId: string;
	step: number;
	status: UpdateDisposition;
	at: number;
	checkpoint?: UpdateCheckpoint;
	selection?: ReleaseSelection;
	blocker?: string;
	resumed?: boolean;
	/** Unambiguous pre-switch block; reopen this operation's fence on the previous release. */
	resumePrevious?: boolean;
}
const transitions: Record<UpdateDisposition, UpdateDisposition[]> = {
	queued: ["draining", "blocked"],
	draining: ["switching", "deferred", "blocked"],
	switching: ["switching", "checking", "rolled-back", "blocked"],
	checking: ["checking", "installed", "rolled-back", "blocked"],
	installed: ["installed"],
	deferred: ["draining", "deferred", "blocked"],
	"rolled-back": ["rolled-back"],
	blocked: ["blocked"],
};

/** The trusted updater owns this directory. Neither the coordinator nor probation mounts it writable. */
export class UpdateJournal {
	constructor(
		readonly root: string,
		untrustedUid?: number,
	) {
		assertPrivate(root, "directory");
		if (untrustedUid !== undefined) {
			// A coordinator that can rename an ancestor can replace an owner-only directory.
			if (untrustedUid <= 0 || untrustedUid === process.getuid?.())
				throw new Error(
					"Updater requires a separate unprivileged coordinator identity",
				);
			for (let path = root; ; path = join(path, "..")) {
				const stat = lstatSync(path);
				if (
					!stat.isDirectory() ||
					stat.uid === untrustedUid ||
					stat.mode & 0o022
				)
					throw new Error("Updater journal ancestry is not owner-protected");
				if (path === "/") break;
			}
		}
	}
	lock(): () => void {
		return acquireUpdateOperationLock(this.root);
	}
	private path(id: string): string {
		if (!updateId.test(id))
			throw new Error("Invalid update operation identity");
		return join(this.root, `${id}.json`);
	}
	read(id: string): UpdateJournalEntry | undefined {
		const path = this.path(id);
		try {
			assertPrivate(path, "file");
			const record = readBoundedJson(path, 64 * 1024) as UpdateJournalEntry;
			if (
				record?.operationId !== id ||
				record.intent?.intentId !== id ||
				!Number.isSafeInteger(record.step) ||
				record.step < 1 ||
				!Object.hasOwn(transitions, record.status)
			)
				throw new Error("Invalid durable update journal record");
			return record;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
	}
	list(): UpdateJournalEntry[] {
		return readdirSync(this.root)
			.filter((file) => file.endsWith(".json"))
			.map((file) => this.read(file.slice(0, -5)))
			.filter((row): row is UpdateJournalEntry => Boolean(row))
			.sort(
				(a, b) =>
					a.intent.createdAt - b.intent.createdAt ||
					a.operationId.localeCompare(b.operationId),
			);
	}
	withdraw(id: string, at: number): boolean {
		const row = this.read(id);
		if (
			row &&
			row.status !== "queued" &&
			!(row.status === "deferred" && row.resumed)
		)
			return false;
		writePrivateControl(`${this.path(id)}.withdrawn`, { at }, true);
		if (row)
			this.advance(row, "blocked", at, {
				blocker: "Operator withdrew approval before switching",
				resumed: true,
			});
		return true;
	}
	isWithdrawn(id: string): boolean {
		return existsSync(`${this.path(id)}.withdrawn`);
	}
	queue(receipt: UpdateReceipt, at: number): UpdateJournalEntry {
		const { intent, previous, candidate } = receipt;
		if (this.isWithdrawn(intent.intentId))
			throw new Error("Operator withdrew install authority");
		const prior = this.read(intent.intentId);
		if (prior) {
			if (JSON.stringify(prior.intent) !== JSON.stringify(intent))
				throw new Error("Conflicting update receipt");
			return prior;
		}
		if (
			this.list().some(
				(row) =>
					(!row.resumed || row.status === "deferred") &&
					row.intent.targetInstallationId === intent.targetInstallationId,
			)
		)
			throw new Error("Another update transaction owns this installation");
		if (
			intent.status !== "queued" ||
			previous.manifest.releaseId !== intent.baseReleaseId ||
			candidate.baseReleaseId !== intent.baseReleaseId ||
			candidate.coordinatorPackageDigest !== intent.artifactDigest
		)
			throw new Error("Update approval does not bind this release and package");
		const row: UpdateJournalEntry = {
			...receipt,
			operationId: intent.intentId,
			status: "queued",
			step: 1,
			at,
		};
		writePrivateControl(this.path(row.operationId), row, true);
		return row;
	}
	advance(
		row: UpdateJournalEntry,
		status: UpdateDisposition,
		at: number,
		patch: Pick<
			UpdateJournalEntry,
			"selection" | "checkpoint" | "blocker" | "resumed" | "resumePrevious"
		> = {},
	): UpdateJournalEntry {
		const current = this.read(row.operationId);
		if (
			current?.step !== row.step ||
			!transitions[current.status].includes(status)
		)
			throw new Error("Stale or invalid update journal transition");
		const next = { ...current, ...patch, status, at, step: current.step + 1 };
		writePrivateControl(this.path(row.operationId), next, true);
		return next;
	}
}
