import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { AuthenticatedActor } from "./contracts.js";
import { inspectSettingsForDoctor } from "./doctor.js";
import type { FactoryStore } from "./store.js";

const LOCK_FILE = ".eregion-coordinator.lock";

type LockRecord = {
	version: 1;
	token: string;
	pid: number;
	startedAt: number;
	installationPath: string;
};

export interface ServiceStatus {
	ownership: {
		state: "owned" | "unowned" | "blocked";
		startedAt?: number;
	};
	health: "healthy" | "stopped" | "blocked";
	lastRestartAt?: number;
	maintenance: {
		mode: "normal" | "draining" | "frozen";
		operationId?: string;
		blockers: string[];
	};
	activeRevision?: number;
	stagedRevision?: number;
}

export interface CoordinatorWriterLock {
	readonly startedAt: number;
	release(): void;
}

function lockPath(stateDir: string) {
	return join(resolve(stateDir), LOCK_FILE);
}

function readLock(stateDir: string): LockRecord | undefined {
	try {
		const value = JSON.parse(
			readFileSync(lockPath(stateDir), "utf8"),
		) as LockRecord;
		return value.version === 1 &&
			typeof value.token === "string" &&
			typeof value.pid === "number" &&
			typeof value.startedAt === "number" &&
			typeof value.installationPath === "string"
			? value
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Holds the one writable coordinator lease for this state root. A malformed or
 * stale-looking lease is deliberately never stolen: recovery must first prove
 * the previous process is gone, rather than turning uncertainty into two
 * writers. The OS-owner may remove a verified stale lease during recovery.
 */
export function acquireCoordinatorWriterLock(options: {
	stateDir: string;
	installationPath: string;
	now?: () => number;
}): CoordinatorWriterLock {
	const stateDir = resolve(options.stateDir);
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	const path = lockPath(stateDir);
	const record: LockRecord = {
		version: 1,
		token: randomUUID(),
		pid: process.pid,
		startedAt: (options.now ?? Date.now)(),
		installationPath: resolve(options.installationPath),
	};
	let fd: number;
	try {
		fd = openSync(
			path,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o600,
		);
	} catch (error) {
		throw new Error(
			"Factory coordinator writer is already owned or its prior exit is unverified",
			{ cause: error },
		);
	}
	try {
		writeSync(fd, JSON.stringify(record));
	} catch (error) {
		closeSync(fd);
		try {
			unlinkSync(path);
		} catch {
			// The initial error is the useful one; never unlink another owner's file.
		}
		throw error;
	}
	let released = false;
	return {
		startedAt: record.startedAt,
		release() {
			if (released) return;
			released = true;
			closeSync(fd);
			try {
				if (readLock(stateDir)?.token === record.token) unlinkSync(path);
			} catch {
				// A replacement lease is never removed by an old coordinator.
			}
		},
	};
}

/** Opens no database and therefore cannot create sidecars or run migrations. */
export function readServiceStatus(options: {
	stateDir: string;
	legacy?: Record<string, unknown>;
}): ServiceStatus {
	const lock = readLock(options.stateDir);
	const status: ServiceStatus = {
		ownership: lock
			? { state: "owned", startedAt: lock.startedAt }
			: { state: "unowned" },
		health: lock ? "healthy" : "stopped",
		lastRestartAt: lock?.startedAt,
		maintenance: { mode: "normal", blockers: [] },
	};
	if (!options.legacy) return status;
	const settings = inspectSettingsForDoctor(
		options.stateDir,
		options.legacy,
	).report;
	if (settings.status === "unavailable") {
		status.health = lock ? "blocked" : "stopped";
		status.maintenance.blockers.push(
			settings.reason ?? "Settings are unavailable",
		);
		return status;
	}
	status.activeRevision = settings.activeRevision;
	status.stagedRevision = settings.serviceChange?.stagedRevision;
	if (settings.maintenance) status.maintenance = settings.maintenance;
	return status;
}

/**
 * Validates the already-private Phase 03 service manifest before Task 2
 * performs the freeze-and-switch operation. This path accepts no unit name,
 * command line, or other host argument.
 */
export function requestServiceSettings(options: {
	store: FactoryStore;
	actor: AuthenticatedActor;
	expectedRevision: number;
	preflight: () => { ok: boolean; message: string };
}): string {
	if (options.actor.role !== "operator")
		throw new Error(
			"Only the authenticated operator may request service settings",
		);
	const manifest = options.store.settingsManifest();
	const change = manifest?.serviceChange;
	if (!manifest || !change)
		throw new Error("No staged service settings request");
	if (manifest.activeRevision !== options.expectedRevision)
		throw new Error("Stale service settings request");
	const staged = options.store.settingsRevision(change.stagedRevision);
	if (
		change.expectedActiveRevision !== manifest.activeRevision ||
		!staged?.config ||
		staged.result.status !== "staged" ||
		staged.result.operationId !== change.operationId
	)
		throw new Error("Invalid service settings manifest");
	const result = options.preflight();
	if (!result.ok || !result.message.trim() || result.message.length > 1024)
		throw new Error(
			"Service settings preflight failed; active settings are unchanged",
		);
	return change.operationId;
}
