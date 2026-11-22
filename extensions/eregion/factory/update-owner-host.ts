import { Database, constants as sqlite } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	evaluateDisplayCopy,
	isFirstMate,
	parseQuickFixPolicy,
} from "./quick-fix-policy.js";
import type {
	DecisionRequest,
	Task,
	UpdateCandidate,
	UpdateInstallIntent,
} from "./contracts.js";
import { readBoundedBytes, readBoundedJson } from "./files.js";
import type { DrainStatus } from "./maintenance.js";
import { writePrivateControl } from "./service-control.js";
import { FACTORY_SCHEMA, assertPrivate } from "./store.js";
import {
	digestPattern,
	updateId,
	type ReleaseSelection,
	type UpdateCheckpoint,
	type UpdateReceipt,
} from "./update-journal.js";
import {
	inspectUpdatePackage,
	isProtectedUpdatePath,
	MAX_UPDATE_PACKAGE,
	SOURCE_PACKAGING_RECIPE,
	unpackUpdateSource,
} from "./update-package.js";
import type { UpdateProbationRunner } from "./update-probation.js";
import { inspectUpdateState, updateFileDigest } from "./update-recovery.js";
import {
	captureUpdateCheckpoint,
	writeUpdateTrialCopy,
} from "./update-state-copies.js";
import type { UpdateHost } from "./update-switch.js";

/** Process and path mapping is owned by the deployment supervisor, not the coordinator. */
export interface OwnerCoordinatorControl {
	stateDatabase(selection: ReleaseSelection): string;
	command(
		command: "maintenance-drain" | "maintenance-freeze" | "maintenance-resume",
		operation: string,
	): Promise<DrainStatus>;
	/** Stop exactly the selected writer and confirm exit, not merely receipt of a stop signal. */
	stop(selection: ReleaseSelection, operation: string): Promise<void>;
	/** Publish an immutable release and distinct writable state under the coordinator identity, without starting either. */
	stage(input: {
		selection: ReleaseSelection;
		source: string;
		checkpoint: string;
	}): Promise<void>;
	/** Start only the selected release and report its authenticated maintenance status. Idempotent after restart. */
	start(selection: ReleaseSelection): Promise<DrainStatus>;
}

const hash = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");
const validSelection = (s: ReleaseSelection) =>
	updateId.test(s?.manifest?.releaseId) &&
	digestPattern.test(s.manifest.coordinatorPackageDigest) &&
	updateId.test(s.stateId) &&
	updateId.test(s.configId);
const entryPoint = "extensions/eregion/factory/cli.ts";
const probationEntry = "extensions/eregion/factory/update-probe.ts";

/** A separate uid plus protected ancestors prevents replacing the private root itself. */
export function assertOwnerUpdateRoot(root: string, coordinatorUid: number) {
	assertPrivate(root, "directory");
	if (
		realpathSync(root) !== root ||
		!Number.isSafeInteger(coordinatorUid) ||
		coordinatorUid < 1 ||
		coordinatorUid === process.getuid?.()
	)
		throw new Error(
			"Owner-controlled update storage requires a separate unprivileged coordinator identity",
		);
	for (let path = root; ; path = dirname(path)) {
		const stat = lstatSync(path);
		if (
			!stat.isDirectory() ||
			stat.uid === coordinatorUid ||
			(stat.mode & 0o022 && !(stat.uid === 0 && stat.mode & 0o1000))
		)
			throw new Error("Update storage has an unprotected ancestor");
		if (path === "/") return;
	}
}

function readState<T>(
	database: string,
	use: (db: Database) => T,
): T | undefined {
	const info = lstatSync(database);
	if (!info.isFile() || info.nlink !== 1 || realpathSync(database) !== database)
		return;
	const db = new Database(
		`${pathToFileURL(database).href}?mode=ro`,
		sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI,
	);
	try {
		db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=500");
		return db.transaction(() => use(db))();
	} finally {
		db.close();
	}
}
function readBody<T>(db: Database, sql: string, id: string): T | undefined {
	const body = db.query<{ body: string }, [string]>(sql).get(id)?.body;
	return body && body.length <= 256 * 1024
		? (JSON.parse(body) as T)
		: undefined;
}
function eligibleFromState(
	db: Database,
	candidate: UpdateCandidate,
	revision: number,
	alreadyApproved: boolean,
) {
	const settings = db
		.query<{ revision: number; policy: string | null }, []>(
			`SELECT r.revision,json_extract(r.body,'$.config.delegation.quickFix') policy FROM settings_control_manifest m JOIN settings_revisions r ON r.revision=json_extract(m.body,'$.activeRevision') WHERE m.id=1`,
		)
		.get();
	if (settings?.revision !== revision || !settings.policy) return false;
	const policy = parseQuickFixPolicy(JSON.parse(settings.policy));
	const task = readBody<Task>(
		db,
		"SELECT body FROM tasks WHERE id=?",
		candidate.taskId,
	);
	if (
		!policy.enabled ||
		task?.projectId !== policy.projectId ||
		task.state !== "review-ready" ||
		candidate.targetInstallationId !== policy.installationId ||
		task.selfUpdate?.sponsorship?.policyRevision !== revision ||
		!task.selfUpdate.proposalId ||
		candidate.status !== "staged" ||
		!candidate.provenance?.realComponents ||
		!candidate.verificationRecipeDigest
	)
		return false;
	const used =
		db
			.query<{ count: number }, [string, number]>(
				`SELECT count(*) count FROM update_install_intents WHERE installation=? AND json_extract(body,'$.policyRevision')=?`,
			)
			.get(policy.installationId, revision)?.count ?? 0;
	return alreadyApproved
		? used <= policy.maxInstalls
		: used < policy.maxInstalls;
}
function readApproval(
	database: string,
	receipt: UpdateReceipt,
	operator: string,
	now: number,
) {
	return readState(database, (db) => {
		const read = <T>(sql: string, id: string) => readBody<T>(db, sql, id);
		const { intent, candidate: manifest, evidence } = receipt;
		const exact = read<UpdateInstallIntent>(
			"SELECT body FROM update_install_intents WHERE id=?",
			intent.intentId,
		);
		const request = read<DecisionRequest>(
			"SELECT body FROM decisions WHERE id=?",
			intent.requestId,
		);
		const candidate = read<UpdateCandidate>(
			"SELECT body FROM update_candidates WHERE id=?",
			intent.candidateId,
		);
		if (
			!exact ||
			!["queued", "delivered"].includes(exact.status) ||
			!isDeepStrictEqual(
				{ ...exact, status: "queued", acknowledgedAt: undefined },
				{ ...intent, acknowledgedAt: undefined },
			) ||
			request?.kind !== "update_install" ||
			request.status !== "resolved" ||
			request.expiresAt <= now ||
			request.assignee !== operator ||
			request.resolution?.decision.action !== "approve" ||
			!isDeepStrictEqual(request.resolution.actor, evidence.approver) ||
			!candidate ||
			candidate.status !== "staged" ||
			!isDeepStrictEqual(candidate.manifest, manifest)
		)
			return;
		if (
			request.scope.taskId !== evidence.taskId ||
			request.scope.projectId !== evidence.projectId ||
			candidate.taskId !== evidence.taskId ||
			candidate.packetId !== evidence.packetId ||
			exact.packetId !== evidence.packetId ||
			exact.packetVersion !== candidate.packetVersion ||
			candidate.targetInstallationId !== exact.targetInstallationId ||
			candidate.artifactDigest !== exact.artifactDigest ||
			candidate.baseReleaseId !== exact.baseReleaseId ||
			candidate.buildRecipeDigest !== SOURCE_PACKAGING_RECIPE.digest ||
			exact.buildRecipeDigest !== candidate.buildRecipeDigest ||
			exact.candidateSetDigest !== candidate.candidateSetDigest ||
			!candidate.provenance?.realComponents ||
			!candidate.verificationRecipeDigest
		)
			return;
		const actor = request.resolution.actor;
		if (
			exact.policyRevision === undefined
				? actor.role !== "operator" || actor.id !== operator
				: !isFirstMate(actor) ||
					!eligibleFromState(db, candidate, exact.policyRevision, true)
		)
			return;
		const latest = db
			.query<{ id: string; version: number; verified: number }, [string]>(
				`SELECT p.id,p.version, (p.verification_revision=v.revision AND NOT EXISTS (SELECT 1 FROM stale_review_packets s WHERE s.id=p.id) AND json_extract(v.body,'$.result')='passed') verified FROM review_packets p JOIN verification v ON v.task=p.task WHERE p.task=? ORDER BY p.version DESC LIMIT 1`,
			)
			.get(candidate.taskId);
		const task = db
			.query<{ state: string; target: string }, [string]>(
				"SELECT state,json_extract(body,'$.selfUpdate.targetInstallationId') target FROM tasks WHERE id=?",
			)
			.get(candidate.taskId);
		if (
			latest?.id !== candidate.packetId ||
			latest.version !== candidate.packetVersion ||
			latest.verified !== 1 ||
			task?.state !== "review-ready" ||
			task.target !== exact.targetInstallationId ||
			request.payload.candidateId !== exact.candidateId ||
			request.payload.artifactDigest !== exact.artifactDigest ||
			request.payload.baseReleaseId !== exact.baseReleaseId ||
			request.payload.targetInstallationId !== exact.targetInstallationId
		)
			return;
		return candidate;
	});
}

export interface OwnerUpdateHostOptions {
	root: string;
	coordinatorUid: number;
	operatorId: string;
	installationId: string;
	coordinator: OwnerCoordinatorControl;
	probation: UpdateProbationRunner;
}

/** Owns exact bytes, state copies, and the release pointer; a candidate never supplies host paths. */
export function createOwnerUpdateHost(
	options: OwnerUpdateHostOptions,
): UpdateHost {
	const { root, coordinator, probation, operatorId, installationId } = options;
	assertOwnerUpdateRoot(root, options.coordinatorUid);
	const pointer = join(root, "selected.json");
	const transactions = join(root, "transactions");
	const packages = join(root, "packages");
	for (const path of [transactions, packages]) {
		mkdirSync(path, { recursive: true, mode: 0o700 });
		assertPrivate(path, "directory");
	}
	let verifiedBaseline: string | undefined;
	const selection = async () => {
		assertPrivate(pointer, "file");
		const current = readBoundedJson(pointer, 16 * 1024) as ReleaseSelection;
		if (!validSelection(current))
			throw new Error("Invalid owner-controlled release selection");
		const digest = current.manifest.coordinatorPackageDigest;
		const baseline = packagePath(digest);
		assertPrivate(baseline, "file");
		if (verifiedBaseline !== digest) {
			const entries = inspectUpdatePackage(exactBytes(baseline, digest));
			if (!entries.has(entryPoint) || !entries.has(probationEntry))
				throw new Error("Recoverable coordinator baseline is missing");
			verifiedBaseline = digest;
		}
		return current;
	};
	const txn = (operation: string) => {
		if (!updateId.test(operation))
			throw new Error("Invalid update operation identity");
		return join(transactions, operation);
	};
	const packagePath = (digest: string) => {
		if (!digestPattern.test(digest)) throw new Error("Invalid package digest");
		return join(packages, `${digest}.source`);
	};
	function exactBytes(path: string, digest: string) {
		const bytes = readBoundedBytes(path, MAX_UPDATE_PACKAGE);
		if (hash(bytes) !== digest)
			throw new Error("Exact update package bytes changed");
		return bytes;
	}
	const archiveFor = (database: string, candidateId: string) =>
		join(dirname(database), "update-quarantine", candidateId, "package.tar");
	return {
		selection,
		async quickFixEligible(candidateId, policyRevision) {
			if (!updateId.test(candidateId)) return false;
			try {
				const { manifest, ...ids } = await selection();
				const database = coordinator.stateDatabase({ manifest, ...ids });
				const candidate = readState(database, (db) => {
					const row = readBody<UpdateCandidate>(
						db,
						"SELECT body FROM update_candidates WHERE id=?",
						candidateId,
					);
					const pending = db
						.query(
							`SELECT 1 FROM update_install_intents WHERE candidate=? AND json_extract(body,'$.policyRevision')=? AND json_extract(body,'$.status')='queued'`,
						)
						.get(candidateId, policyRevision);
					return row &&
						eligibleFromState(db, row, policyRevision, Boolean(pending))
						? row
						: undefined;
				});
				if (
					!candidate ||
					candidate.baseReleaseId !== manifest.releaseId ||
					candidate.targetInstallationId !== installationId ||
					candidate.artifactPath !== archiveFor(database, candidateId)
				)
					return false;
				const base = inspectUpdatePackage(
					exactBytes(
						packagePath(manifest.coordinatorPackageDigest),
						manifest.coordinatorPackageDigest,
					),
				);
				const next = inspectUpdatePackage(
					exactBytes(candidate.artifactPath, candidate.artifactDigest),
				);
				return evaluateDisplayCopy(base, next).eligible;
			} catch {
				return false;
			}
		},
		async validate(receipt) {
			const { intent, candidate: next, previous } = receipt;
			if (
				intent.targetInstallationId !== installationId ||
				!updateId.test(intent.candidateId) ||
				intent.baseReleaseId !== previous.manifest.releaseId ||
				!validSelection({ ...previous, manifest: next }) ||
				next.releaseId === previous.manifest.releaseId ||
				!isDeepStrictEqual(await selection(), previous) ||
				next.coordinatorPackageDigest !== intent.artifactDigest
			)
				return false;
			// V1 keeps worker protocols, installed images and schema constant. Schema bumps and
			// trust-root changes need a separately reviewed owner upgrade.
			const base = previous.manifest;
			if (
				next.schema.minimum !== FACTORY_SCHEMA ||
				next.schema.maximum !== FACTORY_SCHEMA ||
				next.checkpointCompatibility !== base.checkpointCompatibility ||
				next.invocationCompatibility !== base.invocationCompatibility ||
				!isDeepStrictEqual(next.workerImageIds, base.workerImageIds)
			)
				return false;
			try {
				const database = coordinator.stateDatabase(previous);
				const candidate = readApproval(
					database,
					receipt,
					operatorId,
					Date.now(),
				);
				const path = archiveFor(database, intent.candidateId);
				if (!candidate || candidate.artifactPath !== path) return false;
				const bytes = exactBytes(path, intent.artifactDigest);
				const changed = inspectUpdatePackage(bytes);
				if (!changed.has(entryPoint) || !changed.has(probationEntry))
					return false;
				const baseline = inspectUpdatePackage(
					exactBytes(
						packagePath(base.coordinatorPackageDigest),
						base.coordinatorPackageDigest,
					),
				);
				if (
					intent.policyRevision !== undefined &&
					!evaluateDisplayCopy(baseline, changed).eligible
				)
					return false;
				for (const key of new Set([...baseline.keys(), ...changed.keys()]))
					if (
						isProtectedUpdatePath(key) &&
						!isDeepStrictEqual(baseline.get(key), changed.get(key))
					)
						return false;
				const pinned = packagePath(intent.artifactDigest);
				try {
					writeFileSync(pinned, bytes, {
						flag: "wx",
						mode: 0o600,
						flush: true,
					});
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
				exactBytes(pinned, intent.artifactDigest);
				return true;
			} catch {
				return false;
			}
		},
		requestDrain: (operation) =>
			coordinator.command("maintenance-drain", operation),
		freeze: (operation) => coordinator.command("maintenance-freeze", operation),
		async stopWriter(operation) {
			await coordinator.stop(await selection(), operation);
		},
		async capture(previous, operation) {
			const dir = txn(operation);
			mkdirSync(dir, { mode: 0o700 });
			const location = join(dir, "checkpoint.sqlite");
			const proof = captureUpdateCheckpoint(
				coordinator.stateDatabase(previous),
				location,
				operation,
			);
			writePrivateControl(join(dir, "previous.json"), previous, true);
			return {
				location,
				digest: await updateFileDigest(location),
				workDigest: proof.workDigest,
			};
		},
		async stage(receipt, checkpoint, signal) {
			signal.throwIfAborted();
			const id = receipt.intent.intentId,
				dir = txn(id),
				release = join(dir, "release"),
				trial = join(dir, "trial");
			if (
				checkpoint.location !== join(dir, "checkpoint.sqlite") ||
				(await updateFileDigest(checkpoint.location)) !== checkpoint.digest
			)
				throw new Error("Independent checkpoint changed");
			unpackUpdateSource(
				exactBytes(
					packagePath(receipt.intent.artifactDigest),
					receipt.intent.artifactDigest,
				),
				release,
			);
			mkdirSync(trial, { mode: 0o700 });
			writeUpdateTrialCopy(checkpoint.location, join(trial, "factory.sqlite"));
			const next = {
				...receipt.previous,
				manifest: receipt.candidate,
				stateId: id,
			};
			// Save proof independently before the candidate runs. The host never promotes the
			// scrubbed trial DB or any candidate-written copy into running service state.
			writePrivateControl(join(dir, "stage.json"), { next, checkpoint }, true);
			return next;
		},
		async probation(next, operation, signal) {
			const dir = txn(operation),
				release = join(dir, "release"),
				trial = join(dir, "trial");
			const stage = readBoundedJson(join(dir, "stage.json"), 16 * 1024) as {
				next: ReleaseSelection;
				checkpoint: UpdateCheckpoint;
			};
			if (
				!isDeepStrictEqual(stage.next, next) ||
				(await updateFileDigest(stage.checkpoint.location)) !==
					stage.checkpoint.digest
			)
				throw new Error("Prepared release or recovery checkpoint changed");
			await probation.check({
				operation,
				release,
				trial,
				selection: next,
				signal,
			});
			signal.throwIfAborted();
			const proof = inspectUpdateState(
				join(trial, "factory.sqlite"),
				operation,
			);
			if (
				!proof.integrity ||
				!proof.fenced ||
				proof.workDigest !== stage.checkpoint.workDigest ||
				proof.schema !== FACTORY_SCHEMA
			)
				throw new Error(
					"Probation could not read the exact frozen state schema",
				);
			await coordinator.stage({
				selection: next,
				source: release,
				checkpoint: stage.checkpoint.location,
			});
			const staged = inspectUpdateState(
				coordinator.stateDatabase(next),
				operation,
			);
			if (!isDeepStrictEqual(staged, proof))
				throw new Error(
					"Staged writer state does not preserve the checked work",
				);
			return { ...proof, manifest: next.manifest, recoveryPaths: true };
		},
		stopProbation: (operation) => probation.stop(operation),
		async select(expected, next) {
			if (
				!validSelection(next) ||
				!isDeepStrictEqual(await selection(), expected)
			)
				throw new Error("Release selection changed outside its operation");
			writePrivateControl(pointer, next, true);
		},
		async resume(next, operation) {
			if (!isDeepStrictEqual(await selection(), next))
				throw new Error("Cannot resume an unselected writer");
			const status = await coordinator.start(next);
			if (status.mode === "normal") return;
			if (status.operationId !== operation)
				throw new Error("Cannot resume another maintenance operation");
			const resumed = await coordinator.command(
				"maintenance-resume",
				operation,
			);
			if (resumed.mode !== "normal")
				throw new Error("Update admission is still fenced");
		},
	};
}
