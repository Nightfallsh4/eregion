import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fsyncSync,
	mkdirSync,
	openSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AuthenticatedActor, ProcessIdentity } from "./contracts.js";
import { inspectSettingsForDoctor } from "./doctor.js";
import { readBoundedJson } from "./files.js";
import type { DrainStatus } from "./maintenance.js";
import { coordinatorIdentity, processLiveness } from "./sandbox.js";
import { assertPrivate, type FactoryStore } from "./store.js";

const LOCK_FILE = ".eregion-coordinator.lock";
const STATUS_FILE = ".eregion-coordinator-status.json";
type Owner = {
	identity: ProcessIdentity;
	startedAt: number;
	phase: "starting" | "healthy" | "blocked" | "stopped";
	heartbeat: number;
	supervised: boolean;
};

export interface ServiceStatus {
	ownership: {
		state: "owned" | "unowned" | "blocked";
		startedAt?: number;
		supervised?: boolean;
	};
	health: "starting" | "healthy" | "stopped" | "blocked";
	lastRestartAt?: number;
	maintenance: DrainStatus;
	activeRevision?: number;
	stagedRevision?: number;
}
export interface CoordinatorWriterLock {
	publish(phase: Owner["phase"]): void;
	release(): void;
}
export class WriterBusyError extends Error {}

/** Stable inodes, never unlink a lock. Linux drops the kernel lock on exit or reboot. */
function lock(path: string) {
	const fd = openSync(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_NOFOLLOW |
			constants.O_NONBLOCK,
		0o600,
	);
	try {
		assertPrivate(path, "file");
		// flock operates on the inherited open file description, also held by Bun.
		execFileSync(
			"/usr/bin/flock",
			["--nonblock", "--conflict-exit-code", "75", "3"],
			{ stdio: ["ignore", "ignore", "ignore", fd], timeout: 3000 },
		);
		return fd;
	} catch (error) {
		closeSync(fd);
		if ((error as { status?: number }).status === 75)
			throw new WriterBusyError("Factory coordinator writer is already owned");
		throw new Error("Cannot establish the Linux factory writer lock", {
			cause: error,
		});
	}
}

/** Stable per-installation lock shared by independent updater invocations. */
export function acquireUpdateOperationLock(root: string): () => void {
	assertPrivate(root, "directory");
	const fd = lock(join(root, ".update-operation.lock"));
	return () => closeSync(fd);
}

export function writePrivateControl(
	path: string,
	value: unknown,
	durable = false,
) {
	const pending = `${path}.${randomUUID()}.tmp`;
	writeFileSync(pending, JSON.stringify(value), {
		flag: "wx",
		mode: 0o600,
		flush: durable,
	});
	renameSync(pending, path);
	if (durable) {
		const dir = openSync(
			dirname(path),
			constants.O_RDONLY | constants.O_DIRECTORY,
		);
		try {
			fsyncSync(dir);
		} finally {
			closeSync(dir);
		}
	}
}
export function readPrivateControl<T>(path: string): T | undefined {
	try {
		assertPrivate(path, "file");
		return readBoundedJson(path, 4096) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function acquireCoordinatorWriterLock(options: {
	stateDir: string;
	installationPath: string;
	now?: () => number;
	coordinator?: boolean;
	supervised?: boolean;
}): CoordinatorWriterLock {
	const stateDir = resolve(options.stateDir),
		installation = resolve(options.installationPath);
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	assertPrivate(installation, "directory");
	assertPrivate(stateDir, "directory");
	const paths = [
		...new Set([join(installation, LOCK_FILE), join(stateDir, LOCK_FILE)]),
	];
	const held: number[] = [];
	const clock = options.now ?? Date.now;
	let released = false;
	let owner: Owner | undefined;
	const file = join(stateDir, STATUS_FILE);
	const publish = (phase: Owner["phase"]) => {
		if (!released && owner)
			writePrivateControl(file, { ...owner, phase, heartbeat: clock() });
	};
	try {
		for (const path of paths) held.push(lock(path));
		if (options.coordinator !== false) {
			owner = {
				identity: coordinatorIdentity(),
				startedAt: clock(),
				heartbeat: clock(),
				phase: "starting",
				supervised: Boolean(options.supervised),
			};
			publish("starting");
		}
	} catch (error) {
		for (const fd of held.reverse()) closeSync(fd);
		throw error;
	}
	return {
		publish,
		release() {
			if (released) return;
			try {
				publish("stopped");
			} finally {
				released = true;
				for (const fd of held.reverse()) closeSync(fd);
			}
		},
	};
}

export function readServiceStatus(options: {
	stateDir: string;
	legacy?: Record<string, unknown>;
}): ServiceStatus {
	let owner: Owner | undefined;
	let health: ServiceStatus["health"] = "stopped";
	let ownership: ServiceStatus["ownership"] = { state: "unowned" };
	try {
		owner = readPrivateControl<Owner>(join(options.stateDir, STATUS_FILE));
		if (owner && owner.phase !== "stopped") {
			const live = processLiveness(owner.identity);
			if (live === "live") {
				ownership = {
					state: "owned",
					startedAt: owner.startedAt,
					supervised: owner.supervised,
				};
				health =
					Math.abs(Date.now() - owner.heartbeat) > 60_000
						? "blocked"
						: owner.phase;
			} else if (live === "unknown") {
				ownership = { state: "blocked" };
				health = "blocked";
			}
		}
	} catch {
		ownership = { state: "blocked" };
		health = "blocked";
	}
	const settings =
		options.legacy &&
		inspectSettingsForDoctor(options.stateDir, options.legacy).report;
	return {
		ownership,
		health,
		lastRestartAt: owner?.startedAt,
		maintenance: settings?.maintenance ?? {
			mode: "normal",
			blockers: settings?.reason ? [settings.reason] : [],
		},
		activeRevision: settings?.activeRevision,
		stagedRevision: settings?.serviceChange?.stagedRevision,
	};
}

/** Verify the staged revision and the current operator before handing it to maintenance. */
export function requestServiceSettings(options: {
	store: FactoryStore;
	actor: AuthenticatedActor;
	operatorId: string;
	expectedRevision: number;
	preflight: () => { ok: boolean };
}): string {
	if (
		options.actor.role !== "operator" ||
		options.actor.id !== options.operatorId
	)
		throw new Error(
			"Only the authenticated operator may request service settings",
		);
	const manifest = options.store.settingsManifest(),
		change = manifest?.serviceChange;
	if (manifest?.version !== 1 || !change)
		throw new Error("No valid staged service settings manifest");
	if (
		manifest.activeRevision !== options.expectedRevision ||
		change.expectedActiveRevision !== manifest.activeRevision
	)
		throw new Error("Stale service settings request");
	const staged = options.store.settingsRevision(change.stagedRevision);
	if (
		!staged?.config ||
		staged.result.status !== "staged" ||
		staged.result.operationId !== change.operationId ||
		staged.result.applyMode !== change.applyMode
	)
		throw new Error("Invalid service settings manifest");
	const ok = options.preflight().ok;
	change.preflight = ok
		? {
				result: "ready",
				message: "Candidate validated; waiting for safe supervised restart.",
			}
		: {
				result: "failed",
				message:
					"Service preflight rejected the candidate; active settings are unchanged.",
			};
	options.store.saveSettingsManifest(manifest);
	if (!ok)
		throw new Error(
			"Service settings preflight failed; active settings are unchanged",
		);
	return change.operationId;
}
