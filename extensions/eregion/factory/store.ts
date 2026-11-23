import { Database, constants as sqlite } from "bun:sqlite";
import { piBlockers, type PiBlocker } from "./pi-broker-protocol.js";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RUNS_DIR } from "../one-for-all/constants.js";
import { isFirstMate, quickFixPolicyAt } from "./quick-fix-policy.js";
import {
	type AuthenticatedActor,
	type Canary,
	type CanaryResult,
	FACTORY_PLANNER_GUIDANCE,
	type LocalResourceState,
	type LocalCanaryPreparation,
	type LocalResourceEnrollment,
	type DraftPr,
	type Decision,
	type DecisionInput,
	type DecisionRequest,
	type DecisionResolution,
	type DecisionScope,
	type FactoryEvent,
	type FactoryJob,
	type HostedPhaseIdentity,
	type HostedPhaseLease,
	type IntakeOutcome,
	type JobLease,
	type Liveness,
	type ManagerRole,
	type ManagerEscalation,
	type OperatorQuestion,
	type ProcessIdentity,
	type RepoPlan,
	type RecipeBinding,
	type RepoRunKey,
	type SourceStatus,
	type ParentTask,
	type ReviewPacket,
	type Task,
	type TaskState,
	type VerificationEvidence,
	type UpdateCandidate,
	type UpdateInstallIntent,
	type WorkerActivity,
	type WorkerOutcome,
	type WorktreeLease,
	sameScope,
	validAnswers,
	validQuestions,
} from "./contracts.js";

import {
	isCommitSha,
	type ReleaseRun,
	sameCandidate,
	sameCandidateSet,
} from "./forge.js";

import {
	checkSourceBudget,
	type SourceDiscard,
	sourceReasons,
	SOURCE_RATE_WINDOW_MS,
	SOURCE_RECEIPT_RETENTION_MS,
} from "./source-budget.js";
import {
	designDigest,
	sameDesign,
	validDesignScope,
	MAX_DESIGN_BYTES,
} from "./design.js";
import { isDesignWorkflow, isReviewWorkflow } from "./workflow-policy.js";
import { REVIEW_BUNDLE } from "./reviewer-candidate.js";

import { conversationMigration, ConversationStore } from "./conversations.js";

import type { ProvisionRequest } from "./provisioning.js";
import type { PreviewRecord } from "./preview-broker.js";

import type {
	SettingsManifest,
	StoredSettingsRevision,
} from "./settings-service.js";

import type { Schedule, OccurrenceResult } from "./schedules.js";

export const FACTORY_SCHEMA = 27;
const hostedPhaseMigration = `
 CREATE TABLE hosted_phases (id TEXT PRIMARY KEY, job TEXT NOT NULL, attempt INTEGER NOT NULL, phase TEXT NOT NULL, role TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(job,attempt,phase));
 CREATE UNIQUE INDEX hosted_phase_active_role ON hosted_phases(job,role) WHERE state != 'finished';
`;
const scheduleMigration = `
 CREATE TABLE schedules (id TEXT PRIMARY KEY, body TEXT NOT NULL);
 CREATE TABLE schedule_occurrences (schedule TEXT NOT NULL, minute TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(schedule,minute));
`;
const updateBuildMigration = `
 CREATE TABLE update_candidates (id TEXT PRIMARY KEY, installation TEXT NOT NULL, packet TEXT NOT NULL, body TEXT NOT NULL);
 CREATE INDEX update_candidates_by_installation ON update_candidates(installation);
`;
const updateApprovalMigration = `
 CREATE TABLE update_install_intents (id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, candidate TEXT NOT NULL UNIQUE, installation TEXT NOT NULL, body TEXT NOT NULL);
 CREATE INDEX update_intents_by_installation ON update_install_intents(installation);
`;
const updateFallbackMigration = `
 DROP INDEX update_intents_by_installation;
 ALTER TABLE update_install_intents RENAME TO update_install_intents_previous;
 CREATE TABLE update_install_intents (id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, candidate TEXT NOT NULL, installation TEXT NOT NULL, body TEXT NOT NULL);
 INSERT INTO update_install_intents SELECT * FROM update_install_intents_previous;
 DROP TABLE update_install_intents_previous;
 CREATE INDEX update_intents_by_installation ON update_install_intents(installation);
 CREATE INDEX update_intents_by_candidate ON update_install_intents(candidate);
`;
const delegationMigration = `
 CREATE TABLE factory_commands (actor TEXT NOT NULL, nonce TEXT NOT NULL, fingerprint TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(actor,nonce));
`;
const maintenanceMigration = `
 CREATE TABLE maintenance_control (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
`;
const agentMigration = `
 CREATE TABLE agent_revisions (kind TEXT NOT NULL, identity TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,identity,revision));
 CREATE TABLE agent_turn_profiles (turn TEXT PRIMARY KEY, body TEXT NOT NULL);
`;
const settingsMigration = `
 CREATE TABLE settings_control_manifest (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
 CREATE TABLE settings_revisions (revision INTEGER PRIMARY KEY, body TEXT NOT NULL);
 CREATE UNIQUE INDEX settings_by_submission ON settings_revisions(json_extract(body,'$.actorId'), json_extract(body,'$.submissionId'));
 CREATE TABLE settings_secrets (reference TEXT PRIMARY KEY, value TEXT NOT NULL);
`;
const projectPreviewMigration = `
 CREATE TABLE project_provisions (id TEXT PRIMARY KEY, thread TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
 CREATE TABLE previews (id TEXT PRIMARY KEY, packet TEXT NOT NULL, binding TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
 CREATE INDEX previews_by_packet ON previews(packet);
 CREATE TABLE preview_bundles (id TEXT PRIMARY KEY, data BLOB NOT NULL);
`;
const enrollmentMigration = `
 CREATE TABLE project_enrollment_revisions (revision INTEGER PRIMARY KEY, state TEXT NOT NULL, body TEXT NOT NULL, blocker TEXT);
 CREATE TABLE project_runtime_generation (id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, revision INTEGER);
`;
const activityMigration = `
 ALTER TABLE chat_messages ADD COLUMN packet TEXT;
 CREATE TABLE worker_activity_cursor (job TEXT NOT NULL, attempt INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(job,attempt));
 CREATE TABLE worker_activity (cursor INTEGER PRIMARY KEY, job TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL);
 CREATE INDEX worker_activity_by_job ON worker_activity(job,kind);
 CREATE INDEX events_task_cursor ON events(json_extract(scope,'$.projectId'),json_extract(scope,'$.taskId'),cursor);
`;
type WorkerActivityCursor = {
	identity: string;
	offset: number;
	digest: string;
	sequence: number;
	sealed: boolean;
};
const resourceMigration = `
 CREATE TABLE local_resources (project TEXT NOT NULL, resource TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project, resource));
 CREATE TABLE resource_decisions (request TEXT PRIMARY KEY, dedupe TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
 CREATE TABLE resource_samples (canary TEXT NOT NULL, job TEXT NOT NULL, duration INTEGER NOT NULL, PRIMARY KEY(canary,job));
 CREATE TABLE improvement_review (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT, next INTEGER NOT NULL, last INTEGER, status TEXT NOT NULL);
`;
type ResourceDecision = {
	expected: LocalResourceState;
	preparation?: LocalCanaryPreparation;
};

export function comparableResourceCohort(
	job: FactoryJob,
	task: Task | undefined,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				job.key.projectId,
				job.key.repoId,
				job.configFingerprint,
				job.options?.workflow ?? "pbt-interactive",
				job.options?.qualityProfile,
				job.options?.model,
				task?.source.kind ?? "legacy",
			]),
		)
		.digest("hex");
}
function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted.length
		? (sorted[Math.floor((sorted.length - 1) / 2)] +
				sorted[Math.floor(sorted.length / 2)]) /
				2
		: 0;
}
const localVerificationMigration = `
 CREATE TABLE local_verifications (id TEXT PRIMARY KEY, task TEXT NOT NULL, revisions TEXT NOT NULL, recipe TEXT NOT NULL, status TEXT NOT NULL, UNIQUE(task,revisions,recipe));
 CREATE TABLE local_review_requests (packet TEXT PRIMARY KEY, request TEXT NOT NULL);
`;

export function candidateSetDigest(
	candidates: ReviewPacket["candidateSet"],
): string {
	return createHash("sha256")
		.update(
			JSON.stringify(
				[...candidates]
					.sort((a, b) => a.repoId.localeCompare(b.repoId))
					.map(({ repoId, headSha, baseSha }) => [repoId, headSha, baseSha]),
			),
		)
		.digest("hex");
}
const browserMigration = `CREATE TABLE browser_submissions (actor TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, task TEXT NOT NULL, PRIMARY KEY(actor, id));`;
const managementMigration = `
 CREATE TABLE management_turns (id TEXT PRIMARY KEY, token TEXT NOT NULL, deadline INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, body TEXT);
 CREATE TABLE manager_questions (actor TEXT NOT NULL, submission TEXT NOT NULL, request TEXT NOT NULL, PRIMARY KEY(actor, submission));
`;

type ReconcilePolicy = {
	routeClarification?: boolean;
	retryCeiling?: number;
	hostedBlocker?: PiBlocker;
};
const migration = `
 CREATE TABLE jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, body TEXT NOT NULL);
 CREATE UNIQUE INDEX one_running_job ON jobs(state) WHERE state = 'running';
 CREATE TABLE decisions (id TEXT PRIMARY KEY, job TEXT, checkpoint TEXT, body TEXT NOT NULL, UNIQUE(job, checkpoint));
 CREATE TABLE events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER NOT NULL, scope TEXT NOT NULL, type TEXT NOT NULL, summary TEXT NOT NULL);
`;

const retentionMigration = `
 CREATE TABLE artifacts (id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, root TEXT NOT NULL, path TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(job,root,path));
 CREATE TABLE artifact_totals (job TEXT PRIMARY KEY, removed INTEGER NOT NULL, bytes INTEGER NOT NULL);
`;

const taskMigration = `
 CREATE TABLE tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, source_kind TEXT NOT NULL, source_external TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(project, source_kind, source_external));
 CREATE INDEX tasks_by_state ON tasks(state, project);
`;

const portfolioMigration = `
 DROP INDEX one_running_job;
 CREATE INDEX jobs_by_state ON jobs(state);
 CREATE TABLE task_jobs (task TEXT PRIMARY KEY, job TEXT UNIQUE NOT NULL);
`;

const multiRepoMigration = `
 CREATE TABLE task_jobs_v5 (task TEXT NOT NULL, job TEXT UNIQUE NOT NULL, PRIMARY KEY(task, job));
 INSERT INTO task_jobs_v5(task,job) SELECT task,job FROM task_jobs;
 DROP TABLE task_jobs;
 ALTER TABLE task_jobs_v5 RENAME TO task_jobs;
 CREATE INDEX task_jobs_by_task ON task_jobs(task);
`;

const reviewMigration = `
 CREATE TABLE verification (task TEXT PRIMARY KEY, body TEXT NOT NULL);
 CREATE TABLE review_packets (id TEXT PRIMARY KEY, task TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(task, version));
`;

const releaseMigration = `
 ALTER TABLE verification ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
 ALTER TABLE review_packets ADD COLUMN verification_revision INTEGER NOT NULL DEFAULT 1;
 CREATE TABLE stale_review_packets (id TEXT PRIMARY KEY);
 CREATE TABLE draft_publications (key TEXT PRIMARY KEY, packet TEXT NOT NULL, body TEXT);
 CREATE TABLE release_runs (request TEXT PRIMARY KEY, task TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL);
 CREATE INDEX release_runs_by_task ON release_runs(task);
 CREATE TABLE release_effects (key TEXT PRIMARY KEY, request TEXT NOT NULL);
`;

const sourceMigration = `
 CREATE TABLE source_receipts (source TEXT NOT NULL, delivery TEXT NOT NULL, task TEXT NOT NULL, received INTEGER NOT NULL, PRIMARY KEY(source,delivery));
 CREATE INDEX source_receipts_by_time ON source_receipts(received);
 CREATE INDEX source_receipts_by_rate ON source_receipts(source,received);
 CREATE INDEX tasks_by_project_source ON tasks(project,source_kind,state);
 CREATE TABLE source_stats (source TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0, ignored INTEGER NOT NULL DEFAULT 0, discardedPaused INTEGER NOT NULL DEFAULT 0, rateLimited INTEGER NOT NULL DEFAULT 0, backlogFull INTEGER NOT NULL DEFAULT 0, archivedReceipts INTEGER NOT NULL DEFAULT 0, lastReason TEXT);
 CREATE TABLE project_admissions (project TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
`;

// These records deliberately contain only classified, coordinator-derived
// outcome metadata. Raw worker artifacts remain in the separately retained
// artifact store and are never joined into an improvement review.
const improvementMigration = `
 CREATE TABLE outcome_summaries (id TEXT PRIMARY KEY, job TEXT UNIQUE NOT NULL, project TEXT NOT NULL, terminal INTEGER NOT NULL, body TEXT NOT NULL);
 CREATE INDEX outcome_summaries_by_window ON outcome_summaries(project,terminal);
 CREATE TABLE improvement_proposals (id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
`;

const canaryMigration = `
 CREATE TABLE canaries (id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, project TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL);
 CREATE INDEX canaries_by_project_state ON canaries(project,state);
`;

export interface TaskJobSpec {
	repoId: string;
	options: NonNullable<FactoryJob["options"]>;
	configFingerprint: string;
}

function matchesEnrollment(
	job: FactoryJob,
	task: Task,
	spec: TaskJobSpec,
): boolean {
	return (
		job.key.projectId === task.projectId &&
		job.key.taskId === task.id &&
		job.key.repoId === spec.repoId &&
		(job.options?.workflow ?? "pbt-interactive") ===
			(spec.options.workflow ?? "pbt-interactive") &&
		job.configFingerprint === spec.configFingerprint
	);
}

export const JOB_ARTIFACTS = [
	"invocation.json",
	"result.json",
	"result.tmp",
	"worker.log",
	"live-activity.jsonl",
	REVIEW_BUNDLE,
] as const;
export const ENGINE_ARTIFACTS = [
	"state.json",
	"state.tmp",
	"activity.jsonl",
	"planner.jsonl",
	"build.jsonl",
	"test.jsonl",
	"get-docs.jsonl",
	"design-state.json",
	"design.jsonl",
	"review.jsonl",
] as const;
export type ArtifactHold = "pin" | "recovery" | "decision-evidence";
export type ArtifactLocator =
	| {
			kind: "job";
			attempt: number;
			relativePath: (typeof JOB_ARTIFACTS)[number];
	  }
	| { kind: "engine"; relativePath: (typeof ENGINE_ARTIFACTS)[number] }
	| { kind: "design"; relativePath: "index.html" }
	| {
			kind: "integration";
			relativePath: "integration.log";
			verificationId: string;
	  };
export interface ArtifactObservation {
	bytes: number;
	inode: string;
	device: string;
}
export type FactoryArtifact = ArtifactLocator &
	ArtifactObservation & {
		id: number;
		key: RepoRunKey;
		root: string;
		terminalAt: number;
		holds: ArtifactHold[];
	};

/** A compact, redacted record produced atomically when a job becomes terminal. */
export interface StoredOutcome {
	summaryId: string;
	jobId: string;
	projectId: string;
	taskId: string;
	workflow: string;
	revision: string;
	workloadClass: string;
	visibilityScope: { kind: "project"; projectId: string };
	attemptCount: number;
	durations: { totalMs: number; averageMs: number; p95Ms: number };
	gateOutcomes: { passed: number; failed: number };
	escalations: number;
	failureReasons: Record<string, number>;
	terminalAt: number;
	resourceDigest?: string;
	resourceCohort?: string;
}

/** Persisted proposal data is opaque to the store but must have a stable finding fingerprint. */
export interface StoredImprovementProposal {
	subject?: { kind: "self-fix"; category: "display-copy" };
	proposalId: string;
	fingerprint: string;
	version: number;
	projectId: string;
	targetResource: string;
	observedPattern: string;
	predictedBenefit: string;
	risk: string;
	measure: string;
	rollbackStrategy: string;
	baseline: {
		cohort: string;
		count: number;
		conclusion: "observed" | "inconclusive";
	};
	supportingSummaryIds: string[];
	createdAt: number;
}

function eligibleJob(
	job: FactoryJob | undefined,
): job is FactoryJob & { terminalAt: number } {
	return Boolean(
		job?.closed &&
			job.terminalAt !== undefined &&
			["completed", "failed", "cancelled"].includes(job.state),
	);
}

type Body = { body: string };
function decode<T>(row: Body | null): T | undefined {
	return row ? JSON.parse(row.body) : undefined;
}

export function assertPrivate(path: string, kind: "file" | "directory"): void {
	const info = lstatSync(path);
	if (
		(kind === "file"
			? !info.isFile() || info.nlink !== 1
			: !info.isDirectory()) ||
		info.uid !== process.getuid?.() ||
		(info.mode & 0o077) !== 0 ||
		realpathSync(path) !== path
	) {
		throw new Error(`Factory requires a private, owner-only ${kind}`);
	}
}

export class FactoryStore {
	readonly conversations: ConversationStore;
	private constructor(
		readonly stateDir: string,
		private readonly db: Database,
	) {
		this.conversations = new ConversationStore(db, this);
	}

	static open(stateDir: string): FactoryStore {
		const dir = resolve(stateDir);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		assertPrivate(dir, "directory");
		const file = join(dir, "factory.sqlite");
		for (const path of [
			file,
			`${file}-wal`,
			`${file}-shm`,
			`${file}-journal`,
		]) {
			try {
				assertPrivate(path, "file");
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			}
		}
		// SQLite includes WAL/shared-memory files in the same private directory.
		const previous = process.umask(0o077);
		let db: Database;
		try {
			db = new Database(file, { strict: true, create: true });
		} finally {
			process.umask(previous);
		}
		try {
			db.exec("PRAGMA busy_timeout=5000");
			const version = db
				.query<{ user_version: number }, []>("PRAGMA user_version")
				.get()?.user_version;
			if (version === undefined || version > FACTORY_SCHEMA)
				throw new Error("Unsupported factory schema");
			db.exec("PRAGMA journal_mode=WAL");
			db.exec("PRAGMA synchronous=FULL");
			db.transaction(() => {
				const schema = db
					.query<{ user_version: number }, []>("PRAGMA user_version")
					.get();
				if (!schema) throw new Error("Could not read factory schema");
				const { user_version } = schema;
				if (user_version > FACTORY_SCHEMA)
					throw new Error("Unsupported factory schema");
				if (user_version === 0) db.exec(`${migration} PRAGMA user_version=1;`);
				if (user_version < 2)
					db.exec(`${retentionMigration} PRAGMA user_version=2;`);
				if (user_version < 3)
					db.exec(`${taskMigration} PRAGMA user_version=3;`);
				if (user_version < 4)
					db.exec(`${portfolioMigration} PRAGMA user_version=4;`);
				if (user_version < 5)
					db.exec(`${multiRepoMigration} PRAGMA user_version=5;`);
				if (user_version < 6)
					db.exec(`${reviewMigration} PRAGMA user_version=6;`);
				if (user_version < 7)
					db.exec(`${releaseMigration} PRAGMA user_version=7;`);
				if (user_version < 8)
					db.exec(`${sourceMigration} PRAGMA user_version=8;`);
				if (user_version < 9)
					db.exec(`${improvementMigration} PRAGMA user_version=9;`);
				if (user_version < 10)
					db.exec(`${canaryMigration} PRAGMA user_version=10;`);
				if (user_version < 11)
					db.exec(`${managementMigration} PRAGMA user_version=11;`);
				if (user_version < 12)
					db.exec(`${browserMigration} PRAGMA user_version=12;`);
				if (user_version < 13)
					db.exec(`${localVerificationMigration} PRAGMA user_version=13;`);
				if (user_version < 14)
					db.exec(`${resourceMigration} PRAGMA user_version=14;`);
				if (user_version < 15)
					db.exec(`${conversationMigration} PRAGMA user_version=15;`);
				if (user_version < 16)
					db.exec(`${activityMigration} PRAGMA user_version=16;`);
				if (user_version < 17)
					db.exec(`${enrollmentMigration} PRAGMA user_version=17;`);
				if (user_version < 18)
					db.exec(`${projectPreviewMigration} PRAGMA user_version=18;`);
				if (user_version < 19)
					db.exec(`${settingsMigration} PRAGMA user_version=19;`);
				if (user_version < 20)
					db.exec(`${agentMigration} PRAGMA user_version=20;`);
				if (user_version < 21)
					db.exec(`${delegationMigration} PRAGMA user_version=21;`);
				if (user_version < 22)
					db.exec(`${maintenanceMigration} PRAGMA user_version=22;`);
				if (user_version < 23)
					db.exec(`${scheduleMigration} PRAGMA user_version=23;`);
				if (user_version < 24)
					db.exec(`${updateBuildMigration} PRAGMA user_version=24;`);
				if (user_version < 25)
					db.exec(`${updateApprovalMigration} PRAGMA user_version=25;`);
				if (user_version < 26)
					db.exec(`${updateFallbackMigration} PRAGMA user_version=26;`);
				if (user_version < 27)
					db.exec(`${hostedPhaseMigration} PRAGMA user_version=27;`);
			}).immediate();
			return new FactoryStore(dir, db);
		} catch (error) {
			db.close();
			throw error;
		}
	}

	static readOnly(stateDir: string): FactoryStore | undefined {
		const dir = resolve(stateDir),
			path = join(dir, "factory.sqlite");
		const exists = (file: string, kind: "file" | "directory") => {
			try {
				assertPrivate(file, kind);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
				throw error;
			}
		};
		if (!exists(dir, "directory") || !exists(path, "file")) return;
		const wal = exists(`${path}-wal`, "file"),
			shm = exists(`${path}-shm`, "file");
		if (wal && !shm && lstatSync(`${path}-wal`).size > 32)
			throw new Error(
				"Outstanding SQLite WAL cannot be inspected without an existing private shared-memory file",
			);
		const db =
			wal && shm
				? new Database(path, { readonly: true, strict: true })
				: new Database(
						`${pathToFileURL(path).href}?immutable=1`,
						sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI,
					);
		const store = new FactoryStore(dir, db);
		try {
			if (store.schemaVersion() > FACTORY_SCHEMA)
				throw new Error("Unsupported factory schema");
			return store;
		} catch (error) {
			store.close();
			throw error;
		}
	}
	hasStateBoundArtifacts(): boolean {
		return (
			this.db
				.query<{ id: number }, [string, string, string]>(
					"SELECT id FROM artifacts WHERE root=? OR substr(root,1,length(?)+1)=? LIMIT 1",
				)
				.get(this.stateDir, this.stateDir, `${this.stateDir}/`) !== null
		);
	}
	backupTo(file: string): void {
		const previous = process.umask(0o077);
		try {
			this.db.run("VACUUM INTO ?", [file]);
		} finally {
			process.umask(previous);
		}
	}
	verifyIntegrity(): void {
		const result = this.db
			.query<{ quick_check: string }, []>("PRAGMA quick_check")
			.all();
		if (result.length !== 1 || result[0].quick_check !== "ok")
			throw new Error("Relocated state failed integrity verification");
	}
	schemaVersion(): number {
		return (
			this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()
				?.user_version ?? 0
		);
	}
	close(): void {
		this.db.close();
	}

	recordCommandEvent(
		now: number,
		projectId: string,
		action: string,
		status: string,
	): void {
		this.event(
			now,
			{ projectId, taskId: "" },
			"agent.command",
			`${action}: ${status}`,
		);
	}
	savedCommand<T>(
		actor: string,
		nonce: string,
	): { fingerprint: string; result: T } | undefined {
		const row = this.db
			.query<{ fingerprint: string; body: string }, [string, string]>(
				"SELECT fingerprint,body FROM factory_commands WHERE actor=? AND nonce=?",
			)
			.get(actor, nonce);
		return row
			? { fingerprint: row.fingerprint, result: JSON.parse(row.body) }
			: undefined;
	}
	saveCommand(
		actor: string,
		nonce: string,
		fingerprint: string,
		result: unknown,
	): void {
		this.db.run("INSERT INTO factory_commands VALUES (?,?,?,?)", [
			actor,
			nonce,
			fingerprint,
			JSON.stringify(result),
		]);
	}
	agentRevision<T>(
		kind: "profile" | "policy",
		identity: string,
		revision?: number,
	): { revision: number; body: T } | undefined {
		const row =
			revision === undefined
				? this.db
						.query<{ revision: number; body: string }, [string, string]>(
							"SELECT revision,body FROM agent_revisions WHERE kind=? AND identity=? ORDER BY revision DESC LIMIT 1",
						)
						.get(kind, identity)
				: this.db
						.query<
							{ revision: number; body: string },
							[string, string, number]
						>(
							"SELECT revision,body FROM agent_revisions WHERE kind=? AND identity=? AND revision=?",
						)
						.get(kind, identity, revision);
		return row
			? { revision: row.revision, body: JSON.parse(row.body) }
			: undefined;
	}
	saveAgentRevision(
		kind: "profile" | "policy",
		identity: string,
		revision: number,
		body: unknown,
	): void {
		this.db.run("INSERT INTO agent_revisions VALUES (?,?,?,?)", [
			kind,
			identity,
			revision,
			JSON.stringify(body),
		]);
	}
	pinAgentTurn(
		turn: string,
		profile: import("./agent-catalog.js").PinnedAgentProfile,
	): void {
		this.db.run("INSERT OR IGNORE INTO agent_turn_profiles VALUES (?,?)", [
			turn,
			JSON.stringify(profile),
		]);
	}
	agentTurnProfile(
		turn: string,
	): import("./agent-catalog.js").PinnedAgentProfile | undefined {
		return decode(
			this.db
				.query<Body, [string]>(
					"SELECT body FROM agent_turn_profiles WHERE turn=?",
				)
				.get(turn),
		);
	}
	hostedPhase(id: string): HostedPhaseLease | undefined {
		return decode(
			this.db
				.query<Body, [string]>("SELECT body FROM hosted_phases WHERE id=?")
				.get(id),
		);
	}
	reserveHostedPhase(
		input: HostedPhaseIdentity,
		options?: { requireNew?: boolean; isolatedImagePhase?: boolean },
	): HostedPhaseLease {
		return this.db
			.transaction(() => {
				const job = this.getJob(input.key);
				const validId = (value: unknown) =>
					typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
				const positive = (value: unknown) =>
					typeof value === "number" && Number.isSafeInteger(value) && value > 0;
				if (
					!job ||
					job.state !== "running" ||
					job.runId !== input.runId ||
					job.version !== input.attempt ||
					!sameScope(job.key, input.key) ||
					Object.keys(input.key).some(
						(key) => !["projectId", "taskId", "repoId", "jobId"].includes(key),
					) ||
					!validId(input.runId) ||
					!validId(input.phaseId) ||
					![
						"builder",
						"planner-simple",
						"planner-interactive",
						"tester",
						"reviewer",
						"designer",
						"get-docs",
						"quality",
					].includes(input.role) ||
					![input.attempt, input.profileRevision, input.policyRevision].every(
						positive,
					) ||
					Object.keys(input).some(
						(key) =>
							![
								"key",
								"runId",
								"attempt",
								"phaseId",
								"role",
								"profileRevision",
								"budgetRevision",
								"policyRevision",
							].includes(key),
					)
				)
					throw new Error("Invalid hosted phase identity");
				const profiles = job.options?.agentProfiles?.profiles;
				const hosted = Object.values(profiles ?? {}).filter(
					(profile) => profile.hosted,
				);
				const profile =
					input.role === "quality"
						? (hosted.find((profile) => profile.agentId === "builder") ??
							hosted[0])
						: profiles?.[input.role];
				if (
					!profile ||
					!hosted.length ||
					(!profile.hosted && !options?.isolatedImagePhase) ||
					(input.role !== "quality" && profile.agentId !== input.role) ||
					profile.revision !== input.profileRevision ||
					profile.policyVersion !== input.policyRevision ||
					(profile.hosted?.budgetRevision ?? 0) !== input.budgetRevision
				)
					throw new Error("Hosted phase does not match the pinned profile");
				const prior = decode<HostedPhaseLease>(
					this.db
						.query<Body, [string, number, string]>(
							"SELECT body FROM hosted_phases WHERE job=? AND attempt=? AND phase=?",
						)
						.get(input.key.jobId, input.attempt, input.phaseId),
				);
				if (prior) {
					if (options?.requireNew)
						throw new Error("Hosted phase was already reserved");
					const {
						id: _id,
						state: _state,
						process: _process,
						containerId: _container,
						...identity
					} = prior;
					if (JSON.stringify(identity) !== JSON.stringify(input))
						throw new Error("Hosted phase identity mismatch");
					return prior;
				}
				const active = this.db
					.query<{ id: string }, [string, string]>(
						"SELECT id FROM hosted_phases WHERE job=? AND role=? AND state != 'finished'",
					)
					.get(input.key.jobId, input.role);
				if (active) throw new Error("Hosted phase role is fenced");
				const lease: HostedPhaseLease = {
					...input,
					id: randomUUID(),
					state: "reserved",
				};
				this.db.run("INSERT INTO hosted_phases VALUES (?,?,?,?,?,?,?)", [
					lease.id,
					input.key.jobId,
					input.attempt,
					input.phaseId,
					input.role,
					lease.state,
					JSON.stringify(lease),
				]);
				this.event(
					Date.now(),
					input.key,
					"hosted-phase.reserved",
					"Hosted phase reserved",
				);
				return lease;
			})
			.immediate();
	}
	hostedPhases(jobId: string): HostedPhaseLease[] {
		return this.db
			.query<Body, [string]>(
				"SELECT body FROM hosted_phases WHERE job=? ORDER BY rowid",
			)
			.all(jobId)
			.map(({ body }) => JSON.parse(body) as HostedPhaseLease);
	}
	unsettledHostedPhases(jobId: string): HostedPhaseLease[] {
		return this.db
			.query<Body, [string]>(
				"SELECT body FROM hosted_phases WHERE job=? AND state != 'finished'",
			)
			.all(jobId)
			.map(({ body }) => JSON.parse(body) as HostedPhaseLease);
	}
	/** Pin the inspected container before Podman is told to start it. */
	bindHostedPhaseContainer(id: string, containerId: string): void {
		this.db
			.transaction(() => {
				const lease = this.hostedPhase(id);
				const job = lease && this.getJob(lease.key);
				if (
					!lease ||
					lease.state !== "reserved" ||
					lease.containerId ||
					!/^[a-f0-9]{64}$/.test(containerId) ||
					!job ||
					job.state !== "running" ||
					job.version !== lease.attempt ||
					job.cancelRequested
				)
					throw new Error("Hosted phase launch authority changed before start");
				this.db.run("UPDATE hosted_phases SET body=? WHERE id=?", [
					JSON.stringify({ ...lease, containerId }),
					id,
				]);
			})
			.immediate();
	}
	startHostedPhase(
		id: string,
		process?: ProcessIdentity,
		containerId?: string,
	): HostedPhaseLease {
		return this.db
			.transaction(() => {
				const lease = this.hostedPhase(id);
				if (
					!lease ||
					lease.state !== "reserved" ||
					(containerId !== undefined && !/^[a-f0-9]{64}$/.test(containerId)) ||
					(lease.containerId !== undefined &&
						containerId !== lease.containerId) ||
					(process !== undefined &&
						(!Number.isSafeInteger(process.pid) ||
							process.pid < 1 ||
							!/^[a-zA-Z0-9_-]{1,128}$/.test(process.bootId) ||
							!/^\d{1,32}$/.test(process.startTime) ||
							Object.keys(process).some(
								(key) => !["pid", "bootId", "startTime"].includes(key),
							)))
				)
					throw new Error("Invalid hosted phase start");
				const next: HostedPhaseLease = {
					...lease,
					state: "running",
					...(containerId ? { containerId } : {}),
					...(process
						? {
								process: {
									pid: process.pid,
									bootId: process.bootId,
									startTime: process.startTime,
								},
							}
						: {}),
				};
				this.db.run("UPDATE hosted_phases SET state=?,body=? WHERE id=?", [
					next.state,
					JSON.stringify(next),
					id,
				]);
				this.event(
					Date.now(),
					lease.key,
					"hosted-phase.started",
					"Hosted phase started",
				);
				return next;
			})
			.immediate();
	}
	fenceHostedPhase(id: string): HostedPhaseLease {
		return this.db
			.transaction(() => {
				const lease = this.hostedPhase(id);
				if (!lease || lease.state === "finished")
					throw new Error("Cannot fence hosted phase");
				if (lease.state === "fenced") return lease;
				const next: HostedPhaseLease = { ...lease, state: "fenced" };
				this.db.run("UPDATE hosted_phases SET state=?,body=? WHERE id=?", [
					next.state,
					JSON.stringify(next),
					id,
				]);
				this.event(
					Date.now(),
					lease.key,
					"hosted-phase.fenced",
					"Hosted phase fenced",
				);
				return next;
			})
			.immediate();
	}
	finishHostedPhase(id: string, verifiedExit: boolean): HostedPhaseLease {
		return this.db
			.transaction(() => {
				const lease = this.hostedPhase(id);
				if (!lease || verifiedExit !== true)
					throw new Error("Hosted phase exit is not verified");
				if (lease.state === "finished") return lease;
				if (lease.state !== "running" && lease.state !== "fenced")
					throw new Error("Hosted phase has not started");
				const next: HostedPhaseLease = { ...lease, state: "finished" };
				this.db.run("UPDATE hosted_phases SET state=?,body=? WHERE id=?", [
					next.state,
					JSON.stringify(next),
					id,
				]);
				this.event(
					Date.now(),
					lease.key,
					"hosted-phase.finished",
					"Hosted phase exit verified",
				);
				return next;
			})
			.immediate();
	}
	settingsTransaction<T>(operation: () => T): T {
		return this.db.transaction(operation).immediate();
	}
	settingsManifest(): SettingsManifest | undefined {
		return decode(
			this.db
				.query<Body, []>(
					"SELECT body FROM settings_control_manifest WHERE id=1",
				)
				.get(),
		);
	}
	saveSettingsManifest(manifest: SettingsManifest): void {
		this.db.run(
			"INSERT INTO settings_control_manifest VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
			[JSON.stringify(manifest)],
		);
	}
	settingsRevision(revision: number): StoredSettingsRevision | undefined {
		return decode(
			this.db
				.query<Body, [number]>(
					"SELECT body FROM settings_revisions WHERE revision=?",
				)
				.get(revision),
		);
	}
	settingsSubmission(
		actorId: string,
		submissionId: string,
	): StoredSettingsRevision | undefined {
		return decode(
			this.db
				.query<Body, [string, string]>(
					"SELECT body FROM settings_revisions WHERE json_extract(body,'$.actorId')=? AND json_extract(body,'$.submissionId')=?",
				)
				.get(actorId, submissionId),
		);
	}
	settingsHistory(): StoredSettingsRevision[] {
		return this.db
			.query<Body, []>(
				"SELECT body FROM settings_revisions ORDER BY revision DESC LIMIT 50",
			)
			.all()
			.map(({ body }) => JSON.parse(body));
	}
	saveSettingsRevision(revision: StoredSettingsRevision): void {
		this.db.run("INSERT INTO settings_revisions VALUES (?,?)", [
			revision.revision,
			JSON.stringify(revision),
		]);
	}
	saveSettingsSecret(reference: string, value: string): void {
		this.db.run("INSERT INTO settings_secrets VALUES (?,?)", [
			reference,
			value,
		]);
	}
	settingsSecret(reference: string): string | undefined {
		return this.db
			.query<{ value: string }, [string]>(
				"SELECT value FROM settings_secrets WHERE reference=?",
			)
			.get(reference)?.value;
	}
	schedules(): Schedule[] {
		return this.db
			.query<Body, []>("SELECT body FROM schedules ORDER BY rowid")
			.all()
			.map(({ body }) => JSON.parse(body));
	}
	schedule(id: string): Schedule | undefined {
		return decode(
			this.db
				.query<Body, [string]>("SELECT body FROM schedules WHERE id=?")
				.get(id),
		);
	}
	saveSchedule(row: Schedule): void {
		this.db.run(
			"INSERT INTO schedules VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
			[row.scheduleId, JSON.stringify(row)],
		);
	}
	recordOccurrence(row: OccurrenceResult): void {
		this.db.run("INSERT INTO schedule_occurrences VALUES (?,?,?)", [
			row.scheduleId,
			row.scheduledAtUtc,
			JSON.stringify(row),
		]);
	}
	maintenanceBlockers(): string[] {
		const ids = (sql: string, prefix: string) =>
			this.db
				.query<{ id: string }, []>(sql)
				.all()
				.map(({ id }) => `${prefix}:${id}`);
		return [
			...ids("SELECT id FROM jobs WHERE state='running'", "worker"),
			...(this.schemaVersion() >= 27
				? ids(
						"SELECT id FROM hosted_phases WHERE state != 'finished'",
						"hosted-phase",
					)
				: []),
			...ids(
				"SELECT id FROM local_verifications WHERE status IN ('running','fenced')",
				"verification",
			),
			...ids(
				"SELECT request AS id FROM release_runs WHERE json_extract(body,'$.status')='running' OR (json_extract(body,'$.intent') IS NOT NULL AND json_extract(body,'$.status')='partial')",
				"release",
			),
			...ids(
				"SELECT DISTINCT packet AS id FROM draft_publications WHERE body IS NULL",
				"draft",
			),
		];
	}
	maintenanceState<T>(): T | undefined {
		return decode(
			this.db
				.query<Body, []>("SELECT body FROM maintenance_control WHERE id=1")
				.get(),
		);
	}
	saveMaintenanceState(state: unknown): void {
		this.db.run(
			"INSERT INTO maintenance_control VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
			[JSON.stringify(state)],
		);
	}

	provisions(): ProvisionRequest[] {
		return this.db
			.query<Body, []>("SELECT body FROM project_provisions ORDER BY rowid")
			.all()
			.map(({ body }) => JSON.parse(body));
	}
	provisionForThread(thread: string): ProvisionRequest | undefined {
		return decode(
			this.db
				.query<Body, [string]>(
					"SELECT body FROM project_provisions WHERE thread=?",
				)
				.get(thread),
		);
	}
	saveProvision(row: ProvisionRequest): void {
		this.db
			.transaction(() => {
				const before = this.provisionForThread(row.threadId);
				this.db.run(
					"INSERT INTO project_provisions VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
					[row.requestId, row.threadId, JSON.stringify(row)],
				);
				if (before?.phase !== row.phase)
					this.event(
						Date.now(),
						{ projectId: "", taskId: "" },
						"provision.changed",
						"Managed project provisioning advanced",
					);
			})
			.immediate();
	}
	previews(packetId?: string): PreviewRecord[] {
		const rows =
			packetId === undefined
				? this.db
						.query<Body, []>("SELECT body FROM previews ORDER BY rowid")
						.all()
				: this.db
						.query<Body, [string]>(
							"SELECT body FROM previews WHERE packet=? ORDER BY rowid",
						)
						.all(packetId);
		return rows.map(({ body }) => JSON.parse(body));
	}
	getPreview(id: string): PreviewRecord | undefined {
		return decode(
			this.db
				.query<Body, [string]>("SELECT body FROM previews WHERE id=?")
				.get(id),
		);
	}
	savePreview(row: PreviewRecord): void {
		this.db
			.transaction(() => {
				const before = this.getPreview(row.previewId);
				this.db.run(
					"INSERT INTO previews VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
					[
						row.previewId,
						row.packetId,
						JSON.stringify([row.packetId, row.packetDigest, row.recipeDigest]),
						JSON.stringify(row),
					],
				);
				if (before?.state !== row.state || before.expiresAt !== row.expiresAt) {
					const packet = this.getReviewPacket(row.packetId),
						task = packet && this.getTask(packet.taskId);
					if (task)
						this.event(
							Date.now(),
							{ projectId: task.projectId, taskId: task.id },
							"preview.changed",
							"Local preview state changed",
						);
				}
			})
			.immediate();
	}

	updateCandidate(id: string): UpdateCandidate | undefined {
		return decode(
			this.db
				.query<Body, [string]>("SELECT body FROM update_candidates WHERE id=?")
				.get(id),
		);
	}
	updateCandidates(installationId?: string): UpdateCandidate[] {
		const rows = installationId
			? this.db
					.query<Body, [string]>(
						"SELECT body FROM update_candidates WHERE installation=? ORDER BY rowid DESC",
					)
					.all(installationId)
			: this.db
					.query<Body, []>(
						"SELECT body FROM update_candidates ORDER BY rowid DESC",
					)
					.all();
		return rows.map(({ body }) => JSON.parse(body) as UpdateCandidate);
	}
	saveUpdateCandidate(candidate: UpdateCandidate): UpdateCandidate {
		return this.db
			.transaction(() => {
				const existing = this.updateCandidate(candidate.candidateId);
				if (existing && JSON.stringify(existing) !== JSON.stringify(candidate))
					throw new Error("Update candidate identity already exists");
				if (!existing)
					this.db.run("INSERT INTO update_candidates VALUES (?,?,?,?)", [
						candidate.candidateId,
						candidate.targetInstallationId,
						candidate.packetId,
						JSON.stringify(candidate),
					]);
				const task = this.getTask(candidate.taskId);
				if (task)
					this.event(
						candidate.verifiedAt,
						{ projectId: task.projectId, taskId: task.id },
						candidate.status === "staged" ? "update.staged" : "update.blocked",
						candidate.status === "staged"
							? "Exact self-update package staged"
							: (candidate.blocker ?? "Self-update packaging blocked"),
					);
				return candidate;
			})
			.immediate();
	}

	updateInstallIntent(id: string): UpdateInstallIntent | undefined {
		return decode(
			this.db
				.query<Body, [string]>(
					"SELECT body FROM update_install_intents WHERE id=?",
				)
				.get(id),
		);
	}
	updateInstallIntentForRequest(
		requestId: string,
	): UpdateInstallIntent | undefined {
		return decode(
			this.db
				.query<Body, [string]>(
					"SELECT body FROM update_install_intents WHERE request=?",
				)
				.get(requestId),
		);
	}
	updateInstallIntents(installationId?: string): UpdateInstallIntent[] {
		const rows = installationId
			? this.db
					.query<Body, [string]>(
						"SELECT body FROM update_install_intents WHERE installation=? ORDER BY rowid DESC",
					)
					.all(installationId)
			: this.db
					.query<Body, []>(
						"SELECT body FROM update_install_intents ORDER BY rowid DESC",
					)
					.all();
		return rows.map(({ body }) => JSON.parse(body) as UpdateInstallIntent);
	}
	transitionUpdateIntent(
		id: string,
		expected: UpdateInstallIntent["status"],
		status: UpdateInstallIntent["status"],
		at: number,
		actor?: AuthenticatedActor,
	): boolean {
		return this.db
			.transaction(() => {
				const row = this.updateInstallIntent(id);
				if (row?.status !== expected) return false;
				const request = this.getDecision(row.requestId);
				if (
					!request ||
					request.kind !== "update_install" ||
					(actor &&
						(actor.role !== "operator" || actor.id !== request.assignee))
				)
					throw new Error("Update intent authority mismatch");
				const next = {
					...row,
					status,
					acknowledgedAt: status === "delivered" ? at : row.acknowledgedAt,
				};
				this.db.run("UPDATE update_install_intents SET body=? WHERE id=?", [
					JSON.stringify(next),
					id,
				]);
				this.event(
					at,
					request.scope,
					`update.${status}`,
					actor
						? `Update intent ${status} by ${actor.id}`
						: `Update intent ${status}`,
				);
				return true;
			})
			.immediate();
	}
	recordUpdateBlocker(taskId: string, blocker: string, at: number): void {
		const task = this.getTask(taskId);
		if (!task?.selfUpdate || task.blocker === blocker) return;
		this.saveTask({ ...task, blocker });
		this.event(
			at,
			{ taskId, projectId: task.projectId },
			"update.blocked",
			blocker,
		);
	}
	openUpdateApproval(
		candidateId: string,
		operatorId: string,
		now: number,
	): DecisionRequest {
		return this.db
			.transaction(() => {
				const candidate = this.updateCandidate(candidateId);
				const packet = candidate && this.getReviewPacket(candidate.packetId);
				const task = packet && this.getTask(packet.taskId);
				if (
					!candidate ||
					candidate.status !== "staged" ||
					!packet ||
					!task?.selfUpdate ||
					!this.isCurrentReviewPacket(packet)
				)
					throw new Error("Current staged update candidate is required");
				const prior = decode<DecisionRequest>(
					this.db
						.query<Body, [string]>(
							`SELECT body FROM decisions WHERE json_extract(body,'$.kind')='update_install' AND json_extract(body,'$.payload.candidateId')=? ORDER BY rowid DESC LIMIT 1`,
						)
						.get(candidateId),
				);
				const earlier =
					prior && this.updateInstallIntentForRequest(prior.requestId);
				if (
					prior &&
					!(earlier?.policyRevision !== undefined && earlier.status === "stale")
				)
					return prior;
				return this.insertDecision(
					{
						kind: "update_install",
						payload: {
							candidateId,
							targetInstallationId: candidate.targetInstallationId,
							artifactDigest: candidate.artifactDigest,
							baseReleaseId: candidate.baseReleaseId,
						},
						requester: { role: "coordinator", id: "factory" },
						assignee: operatorId,
						scope: { projectId: task.projectId, taskId: task.id },
						reason:
							"Approve exact verified self-update package and queue its installation",
						expiresAt: now + 30 * 86_400_000,
					},
					now,
				);
			})
			.immediate();
	}
	approveUpdateInstall(
		requestId: string,
		expectedVersion: number,
		actor: AuthenticatedActor,
		now: number,
	): UpdateInstallIntent {
		return this.#approveExactUpdate(requestId, expectedVersion, actor, now);
	}
	approveQuickFixInstall(
		requestId: string,
		expectedVersion: number,
		actor: AuthenticatedActor,
		policyRevision: number,
		now: number,
	): UpdateInstallIntent {
		if (!isFirstMate(actor) || !Number.isSafeInteger(policyRevision))
			throw new Error("First Mate quick-fix delegation required");
		return this.#approveExactUpdate(
			requestId,
			expectedVersion,
			actor,
			now,
			policyRevision,
		);
	}
	#approveExactUpdate(
		requestId: string,
		expectedVersion: number,
		actor: AuthenticatedActor,
		now: number,
		policyRevision?: number,
	): UpdateInstallIntent {
		return this.db
			.transaction(() => {
				const request = this.getDecision(requestId);
				if (
					!request ||
					request.kind !== "update_install" ||
					request.status !== "pending" ||
					request.version !== expectedVersion ||
					(policyRevision === undefined
						? actor.role !== "operator" || actor.id !== request.assignee
						: !isFirstMate(actor)) ||
					now >= request.expiresAt
				)
					throw new Error("Current exact update approval is required");
				const candidate = this.updateCandidate(request.payload.candidateId);
				const packet = candidate && this.getReviewPacket(candidate.packetId);
				if (
					!candidate ||
					candidate.status !== "staged" ||
					candidate.artifactDigest !== request.payload.artifactDigest ||
					candidate.baseReleaseId !== request.payload.baseReleaseId ||
					!packet ||
					!this.isCurrentReviewPacket(packet)
				)
					throw new Error("Update candidate changed or is stale");
				const all = this.updateInstallIntents(candidate.targetInstallationId);
				if (policyRevision !== undefined) {
					const { revision, policy } = quickFixPolicyAt(this);
					const task = this.getTask(candidate.taskId);
					if (
						revision !== policyRevision ||
						!policy.enabled ||
						task?.projectId !== policy.projectId ||
						task?.selfUpdate?.sponsorship?.policyRevision !== revision ||
						!task.selfUpdate.proposalId ||
						candidate.targetInstallationId !== policy.installationId ||
						all.filter((intent) => intent.policyRevision === revision).length >=
							policy.maxInstalls
					)
						throw new Error(
							"First Mate quick-fix policy or install budget is no longer current",
						);
				}
				const active = all.find((intent) =>
					["queued", "delivered"].includes(intent.status),
				);
				if (active)
					throw new Error(
						"Installation already has an active update transaction",
					);
				const intent: UpdateInstallIntent = {
					intentId: randomUUID(),
					requestId,
					candidateId: candidate.candidateId,
					targetInstallationId: candidate.targetInstallationId,
					artifactDigest: candidate.artifactDigest,
					baseReleaseId: candidate.baseReleaseId,
					packetId: candidate.packetId,
					packetVersion: candidate.packetVersion,
					policyRevision,
					candidateSetDigest: candidate.candidateSetDigest,
					buildRecipeDigest: candidate.buildRecipeDigest,
					status: "queued",
					createdAt: now,
				};
				this.saveDecision({
					...request,
					status: "resolved",
					version: request.version + 1,
					resolution: { actor, decision: { action: "approve" } },
				});
				this.db.run("INSERT INTO update_install_intents VALUES (?,?,?,?,?)", [
					intent.intentId,
					requestId,
					candidate.candidateId,
					candidate.targetInstallationId,
					JSON.stringify(intent),
				]);
				this.event(
					now,
					request.scope,
					"update.queued",
					policyRevision === undefined
						? "Exact approved self-update queued for safe installation"
						: `First Mate approved exact quick fix under policy revision ${policyRevision}`,
				);
				return intent;
			})
			.immediate();
	}

	previewBundle(id: string): Uint8Array | undefined {
		return this.db
			.query<{ data: Uint8Array }, [string]>(
				"SELECT data FROM preview_bundles WHERE id=?",
			)
			.get(id)?.data;
	}
	finishPreview(row: PreviewRecord, data: Uint8Array): void {
		this.db
			.transaction(() => {
				const bytes =
					this.db
						.query<{ bytes: number }, []>(
							"SELECT coalesce(sum(length(data)),0) AS bytes FROM preview_bundles",
						)
						.get()?.bytes ?? 0;
				if (bytes + data.byteLength > 64 * 1024 * 1024)
					throw new Error("Preview artifact quota exceeded");
				this.db.run("INSERT INTO preview_bundles VALUES (?,?)", [
					row.previewId,
					data,
				]);
				this.savePreview(row);
			})
			.immediate();
	}
	expirePreview(row: PreviewRecord): void {
		this.db
			.transaction(() => {
				this.db.run("DELETE FROM preview_bundles WHERE id=?", [row.previewId]);
				this.savePreview(row);
			})
			.immediate();
	}

	stageProjectEnrollment(record: unknown): number {
		return this.db
			.transaction(() => {
				const revision =
					this.db
						.query<{ revision: number }, []>(
							"SELECT coalesce(max(revision),0)+1 AS revision FROM project_enrollment_revisions",
						)
						.get()?.revision ?? 1;
				this.db.run(
					"INSERT INTO project_enrollment_revisions(revision,state,body) VALUES (?, 'staged', ?)",
					[revision, JSON.stringify(record)],
				);
				return revision;
			})
			.immediate();
	}

	projectEnrollmentRevision(revision: number):
		| {
				revision: number;
				state: "staged" | "active" | "blocked";
				record: unknown;
				blocker?: string;
		  }
		| undefined {
		const row = this.db
			.query<
				{
					revision: number;
					state: "staged" | "active" | "blocked";
					body: string;
					blocker: string | null;
				},
				[number]
			>(
				"SELECT revision,state,body,blocker FROM project_enrollment_revisions WHERE revision=?",
			)
			.get(revision);
		return row
			? {
					revision: row.revision,
					state: row.state,
					record: JSON.parse(row.body),
					blocker: row.blocker ?? undefined,
				}
			: undefined;
	}

	activeProjectEnrollments(): { revision: number; record: unknown }[] {
		return this.db
			.query<{ revision: number; body: string }, []>(
				"SELECT revision,body FROM project_enrollment_revisions WHERE state='active' ORDER BY revision",
			)
			.all()
			.map((row) => ({ revision: row.revision, record: JSON.parse(row.body) }));
	}

	activeProjectEnrollment():
		| { generation: number; revision: number; record: unknown }
		| undefined {
		const runtime = this.db
			.query<{ generation: number; revision: number | null }, []>(
				"SELECT generation,revision FROM project_runtime_generation WHERE id=1",
			)
			.get();
		if (!runtime?.revision) return undefined;
		const revision = this.projectEnrollmentRevision(runtime.revision);
		return revision?.state === "active"
			? {
					generation: runtime.generation,
					revision: revision.revision,
					record: revision.record,
				}
			: undefined;
	}

	projectRuntimeGeneration(): number {
		return (
			this.db
				.query<{ generation: number }, []>(
					"SELECT generation FROM project_runtime_generation WHERE id=1",
				)
				.get()?.generation ?? 0
		);
	}

	activateProjectEnrollment(
		expectedGeneration: number,
		revision: number,
		publishSettings?: () => void,
	): number {
		return this.db
			.transaction(() => {
				const current = this.projectRuntimeGeneration();
				if (current !== expectedGeneration)
					throw new Error("Stale runtime generation");
				const candidate = this.projectEnrollmentRevision(revision);
				if (!candidate || candidate.state !== "staged")
					throw new Error("Enrollment revision is not staged");
				this.db.run(
					"UPDATE project_enrollment_revisions SET state='active',blocker=NULL WHERE revision=?",
					[revision],
				);
				const generation = current + 1;
				this.db.run(
					"INSERT INTO project_runtime_generation(id,generation,revision) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,revision=excluded.revision",
					[generation, revision],
				);
				publishSettings?.();
				return generation;
			})
			.immediate();
	}

	projectEnrollmentBlockers(): string[] {
		return this.db
			.query<{ blocker: string }, []>(
				"SELECT blocker FROM project_enrollment_revisions WHERE state='blocked' ORDER BY revision DESC LIMIT 100",
			)
			.all()
			.map((row) => row.blocker);
	}
	blockProjectEnrollment(revision: number, blocker: string): void {
		this.db.run(
			"UPDATE project_enrollment_revisions SET state='blocked',blocker=? WHERE revision=?",
			[blocker.slice(0, 1024), revision],
		);
	}

	managementTurn<T>(
		id: string,
	): { deadline: number; done: boolean; result?: T } | undefined {
		const turn = this.db
			.query<{ deadline: number; done: number; body: string | null }, [string]>(
				"SELECT deadline,done,body FROM management_turns WHERE id=?",
			)
			.get(id);
		return turn
			? {
					deadline: turn.deadline,
					done: Boolean(turn.done),
					result: turn.body === null ? undefined : JSON.parse(turn.body),
				}
			: undefined;
	}

	claimManagementTurn(
		id: string,
		now: number,
		deadline: number,
	): string | undefined {
		return this.db
			.transaction(() => {
				const active =
					this.db
						.query<{ count: number }, [number]>(
							"SELECT count(*) AS count FROM management_turns WHERE done=0 AND deadline>?",
						)
						.get(now)?.count ?? 0;
				if (active >= 4 || this.managementTurn(id)) return undefined;
				const token = randomUUID();
				this.db.run(
					"INSERT INTO management_turns(id,token,deadline) VALUES (?,?,?)",
					[id, token, deadline],
				);
				return token;
			})
			.immediate();
	}

	settleManagementTurn<T>(
		id: string,
		token: string | undefined,
		now: number,
		result: T,
		apply: () => void = () => {},
	): boolean {
		return this.db
			.transaction(() => {
				const update = token
					? this.db.run(
							"UPDATE management_turns SET done=1,body=? WHERE id=? AND token=? AND done=0 AND deadline>?",
							[JSON.stringify(result), id, token, now],
						)
					: this.db.run(
							"UPDATE management_turns SET done=1,body=? WHERE id=? AND done=0 AND deadline<=?",
							[JSON.stringify(result), id, now],
						);
				if (!update.changes) return false;
				apply();
				return true;
			})
			.immediate();
	}
	private event(
		timestamp: number,
		scope: DecisionScope,
		type: string,
		summary: string,
	): number {
		return Number(
			this.db.run(
				"INSERT INTO events(timestamp,scope,type,summary) VALUES (?,?,?,?)",
				[timestamp, JSON.stringify(scope), type, summary],
			).lastInsertRowid,
		);
	}
	eventCursor(): number {
		return (
			this.db
				.query<{ seq: number }, []>(
					"SELECT seq FROM sqlite_sequence WHERE name='events'",
				)
				.get()?.seq ?? 0
		);
	}

	submitBrowserTask(
		actor: string,
		id: string,
		fingerprint: string,
		submit: () => Task,
	): Task {
		return this.db
			.transaction(() => {
				const row = this.db
					.query<{ task: string; fingerprint: string }, [string, string]>(
						"SELECT task,fingerprint FROM browser_submissions WHERE actor=? AND id=?",
					)
					.get(actor, id);
				if (row) {
					const task = this.getTask(row.task);
					if (row.fingerprint !== fingerprint || !task)
						throw new Error("Submission ID already used for another task");
					return task;
				}
				const task = submit();
				this.db.run("INSERT INTO browser_submissions VALUES (?,?,?,?)", [
					actor,
					id,
					fingerprint,
					task.id,
				]);
				return task;
			})
			.immediate();
	}

	eventsAfter(cursor: number, limit: number): FactoryEvent[] {
		if (
			!Number.isSafeInteger(cursor) ||
			cursor < 0 ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 1000
		)
			throw new Error("Invalid event page");
		return this.db
			.query<Omit<FactoryEvent, "scope"> & { scope: string }, [number, number]>(
				"SELECT * FROM events WHERE cursor > ? ORDER BY cursor LIMIT ?",
			)
			.all(cursor, limit)
			.map((row) => ({ ...row, scope: JSON.parse(row.scope) }));
	}
	workerActivityCursor(
		jobId: string,
		attempt: number,
	): WorkerActivityCursor | undefined {
		return decode<WorkerActivityCursor>(
			this.db
				.query<Body, [string, number]>(
					"SELECT body FROM worker_activity_cursor WHERE job=? AND attempt=?",
				)
				.get(jobId, attempt),
		);
	}
	commitWorkerActivity(
		key: RepoRunKey,
		attempt: number,
		prior: WorkerActivityCursor | undefined,
		next: WorkerActivityCursor,
		entries: Omit<WorkerActivity, "attempt">[],
		now: number,
	): boolean {
		return this.db
			.transaction(() => {
				const job = this.getJob(key);
				if (
					job?.state !== "running" ||
					job.version !== attempt ||
					JSON.stringify(prior) !==
						JSON.stringify(this.workerActivityCursor(key.jobId, attempt))
				)
					return false;
				for (const entry of entries) {
					const cursor = this.event(
						now,
						key,
						`workflow.${entry.kind}`,
						entry.kind === "truncated"
							? "Worker activity truncated"
							: "Worker workflow activity",
					);
					this.db.run("INSERT INTO worker_activity VALUES (?,?,?,?)", [
						cursor,
						key.jobId,
						entry.kind,
						JSON.stringify({ ...entry, attempt }),
					]);
				}
				this.db.run(
					"INSERT INTO worker_activity_cursor VALUES (?,?,?) ON CONFLICT(job,attempt) DO UPDATE SET body=excluded.body",
					[key.jobId, attempt, JSON.stringify(next)],
				);
				return true;
			})
			.immediate();
	}
	// Filtering is performed before paging, so unrelated scopes cannot affect replay.
	taskActivity(
		projectId: string,
		taskId: string,
		repoId: string | undefined,
		after: number,
		limit: number,
		recent = false,
		allowedRepos?: readonly string[],
	): (FactoryEvent & { activity?: WorkerActivity })[] {
		return this.db
			.query<
				Omit<FactoryEvent, "scope"> & { scope: string; body: string | null },
				[
					string,
					string,
					number,
					string | null,
					string | null,
					string | null,
					string | null,
					number,
				]
			>(`SELECT e.*, w.body FROM events e LEFT JOIN worker_activity w ON e.cursor=w.cursor
		 WHERE json_extract(scope,'$.projectId')=? AND json_extract(scope,'$.taskId')=? AND e.cursor>?
		 AND (? IS NULL OR json_extract(scope,'$.repoId')=?)
		 AND (? IS NULL OR json_extract(scope,'$.repoId') IS NULL OR json_extract(scope,'$.repoId') IN (SELECT value FROM json_each(?)))
		 ORDER BY e.cursor ${recent ? "DESC" : "ASC"} LIMIT ?`)
			.all(
				projectId,
				taskId,
				after,
				repoId ?? null,
				repoId ?? null,
				allowedRepos ? JSON.stringify(allowedRepos) : null,
				allowedRepos ? JSON.stringify(allowedRepos) : null,
				limit,
			)
			.map(({ scope, body, ...event }) => ({
				...event,
				scope: JSON.parse(scope),
				activity: body ? JSON.parse(body) : undefined,
			}));
	}
	activityCursorScope(cursor: number): DecisionScope | undefined {
		const row = this.db
			.query<{ scope: string }, [number]>(
				"SELECT scope FROM events WHERE cursor=?",
			)
			.get(cursor);
		return row ? (JSON.parse(row.scope) as DecisionScope) : undefined;
	}
	compactWorkerActivity(
		now: number,
		successMs: number,
		failureMs: number,
		maxBytes: number,
	): void {
		this.db
			.transaction(() => {
				const unindexed = this.db
					.query<{ job: string; bytes: number }, []>(
						"SELECT job, sum(length(cast(body as blob))) AS bytes FROM worker_activity WHERE json_type(body,'$.text')='text' GROUP BY job",
					)
					.all();
				let bytes = unindexed.reduce((sum, row) => sum + row.bytes, 0);
				const jobs = this.jobs()
					.filter((job) => job.closed && job.terminalAt !== undefined)
					.sort((a, b) => (a.terminalAt ?? 0) - (b.terminalAt ?? 0));
				for (const job of jobs) {
					const row = unindexed.find(({ job: id }) => id === job.key.jobId);
					if (
						!row ||
						(now - (job.terminalAt ?? now) <
							(job.state === "completed" ? successMs : failureMs) &&
							bytes <= maxBytes)
					)
						continue;
					this.db.run(
						"UPDATE worker_activity SET body=json_set(json_remove(body,'$.text'),'$.expired',json('true')) WHERE job=? AND json_type(body,'$.text')='text'",
						[row.job],
					);
					bytes -= row.bytes;
				}
			})
			.immediate();
	}
	recentEvents(limit: number): FactoryEvent[] {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
			throw new Error("Invalid recent event limit");
		return this.db
			.query<Omit<FactoryEvent, "scope"> & { scope: string }, [number]>(
				"SELECT * FROM events ORDER BY cursor DESC LIMIT ?",
			)
			.all(limit)
			.map((row) => ({ ...row, scope: JSON.parse(row.scope) }));
	}
	getJob(key: RepoRunKey): FactoryJob | undefined {
		const job = decode<FactoryJob>(
			this.db
				.query<Body, [string]>("SELECT body FROM jobs WHERE id = ?")
				.get(key.jobId),
		);
		if (job && !sameScope(job.key, key)) throw new Error("Job scope mismatch");
		return job;
	}
	jobs(state?: FactoryJob["state"]): FactoryJob[] {
		const rows = state
			? this.db
					.query<Body, [string]>(
						"SELECT body FROM jobs WHERE state = ? ORDER BY rowid",
					)
					.all(state)
			: this.db.query<Body, []>("SELECT body FROM jobs ORDER BY rowid").all();
		return rows.map((row) => JSON.parse(row.body));
	}
	outcomes(filter: {
		from: number;
		to: number;
		projectId?: string;
	}): StoredOutcome[] {
		if (
			!Number.isSafeInteger(filter.from) ||
			!Number.isSafeInteger(filter.to) ||
			filter.from > filter.to
		)
			throw new Error("Invalid outcome window");
		const rows = this.db
			.query<Body, []>(
				"SELECT body FROM outcome_summaries ORDER BY terminal,id",
			)
			.all()
			.map((row) => JSON.parse(row.body) as StoredOutcome);
		return rows.filter(
			(outcome) =>
				outcome.terminalAt >= filter.from &&
				outcome.terminalAt <= filter.to &&
				(!filter.projectId || outcome.projectId === filter.projectId),
		);
	}
	/** Compact outcome telemetry independently of raw artifact retention. */
	compactOutcomeSummaries(before: number): number {
		// A fake or newly initialised clock can precede the telemetry horizon;
		// like compactRetention, that simply means no record is old enough.
		if (!Number.isSafeInteger(before))
			throw new Error("Invalid outcome retention cutoff");
		return this.db.run("DELETE FROM outcome_summaries WHERE terminal < ?", [
			before,
		]).changes;
	}
	improvementProposals(): StoredImprovementProposal[] {
		return this.db
			.query<Body, []>("SELECT body FROM improvement_proposals ORDER BY rowid")
			.all()
			.map((row) => JSON.parse(row.body) as StoredImprovementProposal);
	}
	canaries(): Canary[] {
		return this.db
			.query<Body, []>("SELECT body FROM canaries ORDER BY rowid")
			.all()
			.map((row) => JSON.parse(row.body) as Canary);
	}
	getCanary(id: string): Canary | undefined {
		return this.canaries().find((canary) => canary.canaryId === id);
	}
	improvementReviewStatus():
		| { next: number; last: number | null; status: string }
		| undefined {
		return (
			this.db
				.query<{ next: number; last: number | null; status: string }, []>(
					"SELECT next,last,status FROM improvement_review WHERE id=1",
				)
				.get() ?? undefined
		);
	}
	claimImprovementReview(now: number, interval: number): string | undefined {
		const token = randomUUID();
		return this.db.run(
			"INSERT INTO improvement_review(id,token,next,status) VALUES (1,?,?,'running') ON CONFLICT(id) DO UPDATE SET token=excluded.token,next=excluded.next,status='running' WHERE improvement_review.next<=?",
			[token, now + interval, now],
		).changes
			? token
			: undefined;
	}
	finishImprovementReview(
		token: string,
		now: number,
		succeeded: boolean,
	): void {
		this.db
			.transaction(() => {
				const changed = this.db.run(
					"UPDATE improvement_review SET last=?,status=?,token=NULL,next=CASE WHEN ? THEN next ELSE ? END WHERE token=?",
					[
						now,
						succeeded ? "completed" : "failed",
						Number(succeeded),
						now + 3_600_000,
						token,
					],
				);
				if (changed.changes)
					this.event(
						now,
						{ projectId: "", taskId: "" },
						"improvement.reviewed",
						succeeded
							? "Improvement review completed"
							: "Improvement review failed; backing off",
					);
			})
			.immediate();
	}

	localResourceStates(): LocalResourceState[] {
		return this.db
			.query<Body, []>(
				"SELECT body FROM local_resources ORDER BY project,resource",
			)
			.all()
			.map((row) => JSON.parse(row.body));
	}
	localResource(
		projectId: string,
		resourceId: string,
	): LocalResourceState | undefined {
		return decode(
			this.db
				.query<Body, [string, string]>(
					"SELECT body FROM local_resources WHERE project=? AND resource=?",
				)
				.get(projectId, resourceId),
		);
	}
	initialiseLocalResource(state: LocalResourceState): LocalResourceState {
		return this.db
			.transaction(() => {
				const { targetProjectId, resourceId } = state.knownGood;
				const prior = this.localResource(targetProjectId, resourceId);
				if (prior) {
					if (
						prior.ownerProjectId !== state.ownerProjectId ||
						prior.ownerRepoId !== state.ownerRepoId
					)
						throw new Error("Resource enrollment changed owners");
					return prior;
				}
				this.saveResource(state);
				return state;
			})
			.immediate();
	}
	private saveResource(state: LocalResourceState): void {
		this.db.run(
			"INSERT INTO local_resources VALUES (?,?,?) ON CONFLICT(project,resource) DO UPDATE SET body=excluded.body",
			[
				state.active.targetProjectId,
				state.active.resourceId,
				JSON.stringify(state),
			],
		);
	}
	resourceBaseline(
		projectId: string,
		knownGoodDigest: string,
		minimumSample: number,
		now: number,
	):
		| Omit<
				LocalCanaryPreparation,
				"expected" | "candidate" | "job" | "preparedAt"
		  >
		| undefined {
		const groups = new Map<string, StoredOutcome[]>();
		for (const outcome of this.outcomes({
			from: now - 30 * 86_400_000,
			to: now,
			projectId,
		})) {
			if (
				outcome.resourceDigest !== knownGoodDigest ||
				!outcome.resourceCohort ||
				outcome.failureReasons.cancelled
			)
				continue;
			const current = groups.get(outcome.resourceCohort) ?? [];
			current.push(outcome);
			groups.set(outcome.resourceCohort, current);
		}
		const largest = [...groups].sort(
			([a, x], [b, y]) => y.length - x.length || a.localeCompare(b),
		)[0];
		if (!largest || largest[1].length < minimumSample) return;
		const [cohort, rows] = largest;
		return {
			cohort,
			baseline: {
				passed: rows.reduce((sum, row) => sum + row.gateOutcomes.passed, 0),
				failed: rows.reduce((sum, row) => sum + row.gateOutcomes.failed, 0),
				medianDurationMs: median(rows.map((row) => row.durations.totalMs)),
				escalations: rows.reduce((sum, row) => sum + row.escalations, 0),
			},
		};
	}
	resourceDecision(requestId: string): ResourceDecision | undefined {
		return decode(
			this.db
				.query<Body, [string]>(
					"SELECT body FROM resource_decisions WHERE request=?",
				)
				.get(requestId),
		);
	}
	openResourceDecision(
		enrollment: LocalResourceEnrollment,
		expected: LocalResourceState,
		operatorId: string,
		now: number,
		preparation?: LocalCanaryPreparation,
	): DecisionRequest {
		return this.db
			.transaction(() => {
				const {
					targetProjectId: projectId,
					resourceId,
					minimumSample,
				} = enrollment;
				const before = this.localResource(projectId, resourceId);
				if (
					!before ||
					JSON.stringify(before) !== JSON.stringify(expected) ||
					expected.ownerProjectId !== enrollment.ownerProjectId ||
					minimumSample < 10
				)
					throw new Error("Stale resource enrollment or state");
				const canary = expected.canaryId
					? this.getCanary(expected.canaryId)
					: undefined;
				const operation = preparation
					? "activate_factory_resource"
					: canary?.state === "regressed"
						? "restore_factory_resource"
						: "promote_factory_resource";
				if (
					preparation
						? expected.canaryId ||
							preparation.baseline.passed + preparation.baseline.failed <
								minimumSample
						: canary?.state !== "regressed" && canary?.state !== "met"
				)
					throw new Error("Resource does not have eligible canary evidence");
				const selected =
					preparation?.candidate ??
					(operation === "restore_factory_resource"
						? expected.knownGood
						: expected.active);
				if (
					selected.targetProjectId !== projectId ||
					selected.resourceId !== resourceId
				)
					throw new Error("Resource target changed");
				const dedupe = JSON.stringify([
					projectId,
					resourceId,
					operation,
					selected.revision,
					selected.digest,
					expected.canaryId ?? preparation?.job.jobId,
				]);
				const existing = this.db
					.query<{ request: string }, [string]>(
						"SELECT request FROM resource_decisions WHERE dedupe=?",
					)
					.get(dedupe);
				const prior = existing && this.getDecision(existing.request);
				if (prior) return prior;
				const baseline = preparation?.baseline ?? canary?.baseline;
				if (!baseline) throw new Error("Missing canary baseline");
				const request = this.insertDecision(
					{
						kind: "canary",
						scope: {
							projectId,
							taskId: preparation?.job.taskId ?? `canary:${resourceId}`,
						},
						requester: { role: "coordinator", id: "local-canary" },
						assignee: operatorId,
						reason:
							operation === "activate_factory_resource"
								? "Approve this revision for the enrolled local canary"
								: operation === "restore_factory_resource"
									? "Approve restoration of the known-good planner guidance"
									: "Approve promotion of the measured planner guidance",
						expiresAt: now + 7 * 86_400_000,
						payload: {
							operation,
							resourceId,
							revision: selected.revision,
							digest: selected.digest,
							knownGoodRevision: expected.knownGood.revision,
							minimumSample,
							targetMetric: "required-quality pass rate",
							baseline,
							canaryId: expected.canaryId,
						},
					},
					now,
				);
				this.db.run("INSERT INTO resource_decisions VALUES (?,?,?)", [
					request.requestId,
					dedupe,
					JSON.stringify({ expected, preparation }),
				]);
				return request;
			})
			.immediate();
	}
	private useLocalResourceGrant(
		request: Extract<DecisionRequest, { kind: "canary" }>,
		now: number,
	): void {
		const binding = this.resourceDecision(request.requestId);
		const state = this.localResource(
			request.scope.projectId,
			request.payload.resourceId,
		);
		if (
			!binding ||
			!state ||
			JSON.stringify(state) !== JSON.stringify(binding.expected) ||
			request.payload.knownGoodRevision !== state.knownGood.revision
		)
			throw new Error("Stale local resource approval");
		if (request.payload.operation === "activate_factory_resource") {
			const prepared = binding.preparation;
			const job = prepared && this.getJob(prepared.job);
			const task = job && this.getTask(job.key.taskId);
			if (
				!prepared ||
				!job?.closed ||
				job.state !== "completed" ||
				task?.improvement?.targetResource !== request.payload.resourceId ||
				prepared.candidate.digest !== request.payload.digest ||
				prepared.candidate.revision !== request.payload.revision ||
				prepared.candidate.targetProjectId !== request.scope.projectId
			)
				throw new Error("Stale improvement candidate");
			const canaryId = randomUUID();
			this.saveCanary({
				canaryId,
				requestId: request.requestId,
				projectId: request.scope.projectId,
				resourceId: request.payload.resourceId,
				revision: prepared.candidate.revision,
				knownGoodRevision: state.knownGood.revision,
				digest: prepared.candidate.digest,
				cohort: prepared.cohort,
				baseline: {
					passed: prepared.baseline.passed,
					failed: prepared.baseline.failed,
				},
				baselineMedianDurationMs: prepared.baseline.medianDurationMs,
				baselineEscalations: prepared.baseline.escalations,
				targetMetric: request.payload.targetMetric,
				minimumSample: request.payload.minimumSample,
				samples: { passed: 0, failed: 0 },
				state: "sampling",
				startedAt: now,
			});
			this.saveResource({ ...state, active: prepared.candidate, canaryId });
		} else {
			const canary = state.canaryId && this.getCanary(state.canaryId);
			const restore = request.payload.operation === "restore_factory_resource";
			const selected = restore ? state.knownGood : state.active;
			if (
				!canary ||
				canary.canaryId !== request.payload.canaryId ||
				canary.state !== (restore ? "regressed" : "met") ||
				request.payload.revision !== selected.revision ||
				request.payload.digest !== selected.digest
			)
				throw new Error("Stale canary finalisation");
			this.saveResource({
				...state,
				active: selected,
				knownGood: selected,
				canaryId: undefined,
			});
			this.saveCanary({ ...canary, state: "stopped", stoppedAt: now });
		}
		this.event(
			now,
			request.scope,
			"canary.resource_changed",
			"Operator-approved local resource revision recorded",
		);
	}
	recordLocalCanaryOutcome(
		canaryId: string,
		jobId: string,
		passed: boolean,
		durationMs: number,
	): CanaryResult {
		return this.db
			.transaction(() => {
				const canary = this.getCanary(canaryId);
				const job = decode<FactoryJob>(
					this.db
						.query<Body, [string]>("SELECT body FROM jobs WHERE id=?")
						.get(jobId),
				);
				if (
					!canary?.cohort ||
					!job?.closed ||
					!["completed", "failed"].includes(job.state) ||
					job.key.projectId !== canary.projectId ||
					job.options?.resourceCanaryId !== canaryId ||
					job.options.resourceOverlay?.digest !== canary.digest ||
					passed !== (job.state === "completed") ||
					durationMs !==
						Math.max(
							0,
							(job.terminalAt ?? 0) - (job.startedAt ?? job.terminalAt ?? 0),
						)
				)
					throw new Error("Unbound canary outcome");
				let next = canary;
				if (
					(canary.state === "sampling" || canary.state === "inconclusive") &&
					this.db.run("INSERT OR IGNORE INTO resource_samples VALUES (?,?,?)", [
						canaryId,
						jobId,
						durationMs,
					]).changes
				) {
					const durations = this.db
						.query<{ duration: number }, [string]>(
							"SELECT duration FROM resource_samples WHERE canary=?",
						)
						.all(canaryId)
						.map((row) => row.duration);
					const samples = {
						passed: canary.samples.passed + Number(passed),
						failed: canary.samples.failed + Number(!passed),
					};
					const state =
						durations.length < canary.minimumSample
							? "inconclusive"
							: samples.passed *
										(canary.baseline.passed + canary.baseline.failed) <
									canary.baseline.passed * durations.length
								? "regressed"
								: "met";
					next = this.saveCanary({
						...canary,
						samples,
						state,
						medianDurationMs: median(durations),
						escalations:
							(canary.escalations ?? 0) +
							(job.answerHistory?.length ?? (job.requestId ? 1 : 0)),
						stoppedAt: state === "regressed" ? job.terminalAt : undefined,
					});
				}
				return {
					canaryId,
					state: next.state,
					samples: next.samples,
					rollbackRevision:
						next.state === "regressed" ? next.knownGoodRevision : undefined,
				};
			})
			.immediate();
	}
	saveCanary(canary: Canary): Canary {
		this.db.run(
			"INSERT INTO canaries(id,request,project,state,body) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,body=excluded.body",
			[
				canary.canaryId,
				canary.requestId,
				canary.projectId,
				canary.state,
				JSON.stringify(canary),
			],
		);
		return canary;
	}
	getImprovementProposal(id: string): StoredImprovementProposal | undefined {
		return this.improvementProposals().find(
			(proposal) => proposal.proposalId === id,
		);
	}
	saveImprovementProposal(proposal: StoredImprovementProposal): boolean {
		return Boolean(
			this.db.run(
				"INSERT OR IGNORE INTO improvement_proposals(id,fingerprint,body) VALUES (?,?,?)",
				[proposal.proposalId, proposal.fingerprint, JSON.stringify(proposal)],
			).changes,
		);
	}
	dispatchableJobs(): FactoryJob[] {
		return this.db
			.query<Body, []>(`SELECT jobs.body FROM jobs
		 LEFT JOIN task_jobs ON task_jobs.job=jobs.id LEFT JOIN tasks ON tasks.id=task_jobs.task
		 WHERE jobs.state='queued' AND (task_jobs.task IS NULL OR tasks.state='running') ORDER BY jobs.rowid`)
			.all()
			.map((row) => JSON.parse(row.body) as FactoryJob)
			.filter((job) => {
				const task = this.linkedTask(job.key);
				if (!task?.repoPlan) return true;
				const planned = task.repoPlan.jobs.find(
					(entry) => entry.repoId === job.key.repoId,
				);
				if (!planned) return false;
				const children = this.jobsForTask(task.id);
				return planned.dependsOn.every((dependency) =>
					children.some(
						(child) =>
							child.key.repoId === dependency && child.state === "completed",
					),
				);
			});
	}
	getTask(id: string): Task | undefined {
		return decode<Task>(
			this.db
				.query<Body, [string]>("SELECT body FROM tasks WHERE id=?")
				.get(id),
		);
	}
	tasks(state?: TaskState): Task[] {
		const rows = state
			? this.db
					.query<Body, [string]>(
						"SELECT body FROM tasks WHERE state=? ORDER BY rowid",
					)
					.all(state)
			: this.db.query<Body, []>("SELECT body FROM tasks ORDER BY rowid").all();
		return rows.map((row) => JSON.parse(row.body));
	}
	jobsForTask(taskId: string): FactoryJob[] {
		return this.db
			.query<Body, [string]>(
				"SELECT jobs.body FROM task_jobs JOIN jobs ON jobs.id=task_jobs.job WHERE task_jobs.task=? ORDER BY jobs.rowid",
			)
			.all(taskId)
			.map((row) => JSON.parse(row.body));
	}
	readyRepoJobs(taskId: string): FactoryJob[] {
		const task = this.getTask(taskId);
		if (!task?.repoPlan || task.state === "blocked") return [];
		const children = this.jobsForTask(taskId);
		return children.filter((job) => {
			if (job.state !== "queued") return false;
			const planned = task.repoPlan?.jobs.find(
				(entry) => entry.repoId === job.key.repoId,
			);
			return Boolean(
				planned?.dependsOn.every((dependency) =>
					children.some(
						(child) =>
							child.key.repoId === dependency && child.state === "completed",
					),
				),
			);
		});
	}
	private saveTask(task: Task): void {
		this.db.run(
			"INSERT INTO tasks(id,project,source_kind,source_external,state,body) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, body=excluded.body",
			[
				task.id,
				task.projectId,
				task.source.kind,
				task.source.externalId,
				task.state,
				JSON.stringify(task),
			],
		);
	}
	submitTask(task: Task, now: number): Task {
		return this.db
			.transaction(() => {
				const existing = this.db
					.query<Body, [string, string, string]>(
						"SELECT body FROM tasks WHERE project=? AND source_kind=? AND source_external=?",
					)
					.get(task.projectId, task.source.kind, task.source.externalId);
				if (existing) return JSON.parse(existing.body);
				this.saveTask(task);
				this.event(
					now,
					{ projectId: task.projectId, taskId: task.id },
					"task.queued",
					"Task queued",
				);
				return task;
			})
			.immediate();
	}
	sourceStatus(sourceId: string): SourceStatus {
		const stats = this.db
			.query<
				Omit<SourceStatus, "sourceId" | "paused" | "lastReason"> & {
					paused: number;
					lastReason: string | null;
				},
				[string]
			>(
				"SELECT paused, ignored, discardedPaused, rateLimited, backlogFull, archivedReceipts, lastReason FROM source_stats WHERE source=?",
			)
			.get(sourceId);
		return {
			sourceId,
			ignored: 0,
			discardedPaused: 0,
			rateLimited: 0,
			backlogFull: 0,
			archivedReceipts: 0,
			...stats,
			paused: Boolean(stats?.paused),
			lastReason: stats?.lastReason ?? undefined,
		};
	}
	setSourcePaused(sourceId: string, paused: boolean): SourceStatus {
		return this.db
			.transaction(() => {
				this.db.run(
					"INSERT INTO source_stats(source,paused) VALUES (?,?) ON CONFLICT(source) DO UPDATE SET paused=excluded.paused",
					[sourceId, Number(paused)],
				);
				// A paused source must not hold a parent slot if its worker has not yet leased it.
				if (paused) {
					for (const task of this.tasks("running")) {
						if (
							"sourceId" in task.source &&
							task.source.sourceId === sourceId &&
							this.jobsForTask(task.id).every((job) => job.state === "queued")
						)
							this.saveTask({
								...task,
								state: "queued",
								version: task.version + 1,
							});
					}
				}
				return this.sourceStatus(sourceId);
			})
			.immediate();
	}
	recordSourceDiscard(sourceId: string, reason: SourceDiscard): void {
		const column = {
			ignored: "ignored",
			paused: "discardedPaused",
			"rate-limited": "rateLimited",
			"backlog-full": "backlogFull",
		}[reason];
		this.db.run(
			`INSERT INTO source_stats(source,${column},lastReason) VALUES (?,1,?) ON CONFLICT(source) DO UPDATE SET ${column}=${column}+1,lastReason=excluded.lastReason`,
			[sourceId, sourceReasons[reason]],
		);
	}
	projectAdmissions(): Map<string, number> {
		return new Map(
			this.db
				.query<{ project: string; cursor: number }, []>(
					"SELECT project,cursor FROM project_admissions",
				)
				.all()
				.map(({ project, cursor }) => [project, cursor]),
		);
	}
	admitSourceTask(
		task: Task,
		delivery: string,
		now: number,
		rate: number,
		backlog: number,
	): IntakeOutcome {
		const { source } = task;
		if (!("sourceId" in source)) throw new Error("Expected an external task");
		return this.db
			.transaction((): IntakeOutcome => {
				const receipt = this.db
					.query<{ task: string }, [string, string]>(
						"SELECT task FROM source_receipts WHERE source=? AND delivery=?",
					)
					.get(source.sourceId, delivery);
				if (receipt) return { outcome: "duplicate", taskId: receipt.task };
				const existing = this.db
					.query<{ id: string }, [string, string, string]>(
						"SELECT id FROM tasks WHERE project=? AND source_kind=? AND source_external=?",
					)
					.get(task.projectId, source.kind, source.externalId);
				if (existing) return { outcome: "duplicate", taskId: existing.id };
				const recent =
					this.db
						.query<{ count: number }, [string, number]>(
							"SELECT count(*) AS count FROM source_receipts WHERE source=? AND received>?",
						)
						.get(source.sourceId, now - SOURCE_RATE_WINDOW_MS)?.count ?? 0;
				const open =
					this.db
						.query<{ count: number }, [string]>(
							`SELECT count(*) AS count FROM tasks WHERE project=? AND source_kind IN ('github','support','monitoring') AND state NOT IN ('completed','failed','cancelled','released')`,
						)
						.get(task.projectId)?.count ?? 0;
				const limited = checkSourceBudget({
					paused: this.sourceStatus(source.sourceId).paused,
					recent,
					rate,
					open,
					backlog,
				});
				if (limited) {
					this.recordSourceDiscard(source.sourceId, limited.outcome);
					return limited;
				}
				this.submitTask(task, now);
				this.db.run("INSERT INTO source_receipts VALUES (?,?,?,?)", [
					source.sourceId,
					delivery,
					task.id,
					now,
				]);
				return { outcome: "queued", taskId: task.id };
			})
			.immediate();
	}
	/** Recheck admissions that survived shutdown before the worker obtained a lease. */
	revalidateTaskAdmissions(
		prepareJob: (task: Task) => TaskJobSpec | null | undefined,
		now: number,
	): void {
		this.db
			.transaction(() => {
				const rows = this.db
					.query<{ task: string; job: string }, []>(`
			 SELECT tasks.body AS task, jobs.body AS job FROM task_jobs
			 JOIN tasks ON tasks.id=task_jobs.task JOIN jobs ON jobs.id=task_jobs.job
			 WHERE tasks.state='running' AND jobs.state='queued'`)
					.all();
				for (const row of rows) {
					const task: Task = JSON.parse(row.task);
					if (task.repoPlan) continue;
					const job: FactoryJob = JSON.parse(row.job);
					const spec = prepareJob(task);
					if (
						spec === undefined ||
						(spec && matchesEnrollment(job, task, spec))
					)
						continue;
					this.saveJob({ ...job, state: "blocked" });
					this.syncTask(job.key, "blocked", now);
					this.event(
						now,
						job.key,
						"job.blocked",
						"Worker enrollment or charter changed before launch; inspect configuration",
					);
				}
			})
			.immediate();
	}
	/** Reserve a parent and (when configured) create its job in one transaction. */
	reserveTask(
		id: string,
		intentVersion: number,
		now: number,
		capacity: number,
		prepareJob?: (task: Task) => TaskJobSpec | null,
	): Task | null {
		return this.db
			.transaction(() => {
				if (!Number.isSafeInteger(capacity) || capacity < 1)
					throw new Error("Invalid scheduler capacity");
				const task = this.getTask(id);
				if (
					!task ||
					task.state !== "queued" ||
					("sourceId" in task.source &&
						this.sourceStatus(task.source.sourceId).paused)
				)
					return null;
				const running =
					this.db
						.query<{ count: number }, []>(
							"SELECT count(*) AS count FROM tasks WHERE state='running'",
						)
						.get()?.count ?? 0;
				if (running >= capacity) return null;
				const projectRunning =
					this.db
						.query<{ count: number }, [string]>(
							"SELECT count(*) AS count FROM tasks WHERE state='running' AND project=?",
						)
						.get(task.projectId)?.count ?? 0;
				if (projectRunning > 0) return null;
				if (task.repoPlan) {
					if (!this.jobsForTask(task.id).length) {
						this.saveTask({
							...task,
							state: "blocked",
							waitingReason: "blocker",
						});
						this.event(
							now,
							{ projectId: task.projectId, taskId: task.id },
							"task.blocked",
							"Repository plan has no durable child jobs; inspect configuration",
						);
						return null;
					}
				} else if (prepareJob) {
					const spec = prepareJob(task);
					const existing = decode<FactoryJob>(
						this.db
							.query<Body, [string]>(
								"SELECT jobs.body FROM task_jobs JOIN jobs ON jobs.id=task_jobs.job WHERE task_jobs.task=?",
							)
							.get(task.id),
					);
					if (
						!spec ||
						(existing &&
							(existing.state !== "queued" ||
								!matchesEnrollment(existing, task, spec)))
					) {
						this.saveTask({
							...task,
							state: "blocked",
							waitingReason: "blocker",
						});
						this.event(
							now,
							{ projectId: task.projectId, taskId: task.id },
							"task.blocked",
							"Project triage, source routing, or worker enrollment does not permit dispatch",
						);
						return null;
					}
					if (!existing) {
						const key = {
							projectId: task.projectId,
							taskId: task.id,
							repoId: spec.repoId,
							jobId: randomUUID(),
						};
						this.submitJob(
							key,
							task.title,
							spec.options,
							spec.configFingerprint,
							now,
						);
						this.db.run("INSERT INTO task_jobs(task,job) VALUES (?,?)", [
							task.id,
							key.jobId,
						]);
					}
				}
				const reserved: Task = {
					...task,
					state: "running",
					version: task.version + 1,
					intentVersion,
					waitingReason: undefined,
				};
				this.saveTask(reserved);
				const cursor = this.event(
					now,
					{ projectId: task.projectId, taskId: task.id },
					"task.reserved",
					"Task execution slot reserved",
				);
				this.db.run(
					"INSERT INTO project_admissions VALUES (?,?) ON CONFLICT(project) DO UPDATE SET cursor=excluded.cursor",
					[task.projectId, cursor],
				);
				return reserved;
			})
			.immediate();
	}
	blockTaskBeforeAdmission(taskId: string, reason: string, now: number): void {
		this.db
			.transaction(() => {
				const task = this.getTask(taskId);
				if (!task || task.state !== "queued" || task.repoPlan) return;
				this.saveTask({
					...task,
					state: "blocked",
					waitingReason: "blocker",
					blocker: reason,
				});
				this.event(
					now,
					{ projectId: task.projectId, taskId },
					"task.blocked",
					reason,
				);
			})
			.immediate();
	}

	setTaskState(
		id: string,
		state: TaskState,
		now: number,
		waitingReason?: Task["waitingReason"],
	): Task {
		return this.db
			.transaction(() => {
				const task = this.getTask(id);
				if (!task) throw new Error("Unknown task");
				if (state === "waiting" && !waitingReason)
					throw new Error("Waiting task needs a reason");
				const updated: Task = {
					...task,
					state,
					waitingReason: state === "waiting" ? waitingReason : undefined,
				};
				this.saveTask(updated);
				this.event(
					now,
					{ projectId: task.projectId, taskId: task.id },
					`task.${state}`,
					"Task state updated",
				);
				return updated;
			})
			.immediate();
	}
	cancelUnstartedTask(id: string, now: number): boolean {
		return this.db
			.transaction(() => {
				const task = this.getTask(id);
				if (
					!task ||
					!["queued", "blocked", "triage"].includes(task.state) ||
					this.jobsForTask(id).length
				)
					return false;
				this.setTaskState(id, "cancelled", now);
				return true;
			})
			.immediate();
	}
	attachRepoPlan(
		taskId: string,
		plan: RepoPlan,
		specs: TaskJobSpec[],
		now: number,
		recipe?: RecipeBinding,
		charterVersion?: number,
	): ParentTask {
		return this.db
			.transaction(() => {
				const task = this.getTask(taskId);
				if (
					!task ||
					task.repoPlan ||
					task.state !== "queued" ||
					this.jobsForTask(taskId).length ||
					"sourceId" in task.source
				)
					throw new Error("Task cannot accept a repository plan");
				if (specs.length !== plan.jobs.length)
					throw new Error("Repository plan enrollment mismatch");
				for (const [index, job] of plan.jobs.entries()) {
					const spec = specs[index];
					if (!spec || spec.repoId !== job.repoId)
						throw new Error("Repository plan enrollment mismatch");
					const key: RepoRunKey = {
						projectId: task.projectId,
						taskId: task.id,
						repoId: job.repoId,
						jobId: randomUUID(),
					};
					this.saveJob({
						key,
						title: task.title,
						options: spec.options,
						baseSha: task.selfUpdate?.baseSourceCommit,
						configFingerprint: spec.configFingerprint,
						state: "queued",
						runId: randomUUID(),
						version: 0,
					});
					this.db.run("INSERT INTO task_jobs(task,job) VALUES (?,?)", [
						task.id,
						key.jobId,
					]);
					this.event(now, key, "job.queued", "Repository child job queued");
				}
				const parent: ParentTask = {
					...task,
					repoPlan: plan,
					recipe,
					charterVersion: charterVersion ?? task.charterVersion,
				};
				this.saveTask(parent);
				this.event(
					now,
					{ projectId: task.projectId, taskId: task.id },
					"task.repo_plan_attached",
					"Linked repository plan attached",
				);
				return parent;
			})
			.immediate();
	}
	unsettledVerifications(): { id: string; task: string }[] {
		return this.db
			.query<{ id: string; task: string }, []>(
				"SELECT id,task FROM local_verifications WHERE status IN ('running','fenced')",
			)
			.all();
	}
	unsettledReleases(): ReleaseRun[] {
		return this.db
			.query<Body, []>(
				"SELECT body FROM release_runs WHERE json_extract(body,'$.status')='running' OR (json_extract(body,'$.intent') IS NOT NULL AND json_extract(body,'$.status')='partial')",
			)
			.all()
			.map(({ body }) => JSON.parse(body));
	}
	private verificationSlots(): number {
		return (
			this.db
				.query<{ count: number }, []>(
					"SELECT count(*) AS count FROM local_verifications WHERE status IN ('running','fenced')",
				)
				.get()?.count ?? 0
		);
	}
	claimVerification(
		taskId: string,
		candidates: ReviewPacket["candidateSet"],
		recipe: RecipeBinding,
		capacity: number,
		now: number,
	): string | undefined {
		return this.db
			.transaction(() => {
				const task = this.getTask(taskId);
				const jobs = this.jobsForTask(taskId);
				if (
					!task ||
					task.recipe?.digest !== recipe.digest ||
					!task.repoPlan ||
					jobs.length !== candidates.length ||
					jobs.some(
						(job) =>
							!job.closed ||
							job.state !== "completed" ||
							!candidates.some(
								(candidate) =>
									candidate.repoId === job.key.repoId &&
									candidate.baseSha === job.baseSha,
							),
					) ||
					this.jobs("running").length + this.verificationSlots() >= capacity
				)
					return undefined;
				const id = randomUUID();
				if (
					!this.db.run(
						"INSERT OR IGNORE INTO local_verifications VALUES (?,?,?,?,'running')",
						[id, taskId, candidateSetDigest(candidates), recipe.digest],
					).changes
				)
					return undefined;
				this.event(
					now,
					{ projectId: task.projectId, taskId },
					"verification.started",
					"Local verification slot reserved",
				);
				return id;
			})
			.immediate();
	}
	localVerificationState(
		taskId: string,
		candidates: ReviewPacket["candidateSet"],
		recipe: RecipeBinding,
	): string | undefined {
		return this.db
			.query<{ status: string }, [string, string, string]>(
				"SELECT status FROM local_verifications WHERE task=? AND revisions=? AND recipe=?",
			)
			.get(taskId, candidateSetDigest(candidates), recipe.digest)?.status;
	}
	blockVerification(
		taskId: string,
		reason: string,
		now: number,
		attempt?: { id: string; uncertain: boolean },
	): void {
		this.db
			.transaction(() => {
				const task = this.getTask(taskId);
				if (!task?.recipe) return;
				if (
					attempt &&
					!this.db.run(
						"UPDATE local_verifications SET status=? WHERE id=? AND task=? AND status IN ('running','fenced')",
						[attempt.uncertain ? "fenced" : "failed", attempt.id, taskId],
					).changes
				)
					return;
				if (task.blocker === reason && task.state === "blocked") return;
				this.saveTask({
					...task,
					state: "blocked",
					waitingReason: "blocker",
					blocker: reason,
				});
				this.event(
					now,
					{ projectId: task.projectId, taskId },
					"verification.blocked",
					reason,
				);
			})
			.immediate();
	}
	/** Dashboard-only projection for already authorized, current recipe bindings. */
	observeVerification(
		bindings: readonly { taskId: string; recipe: string; revisions?: string }[],
	): Map<string, "claimed" | "fenced" | "unknown"> {
		const result = new Map<string, "claimed" | "fenced" | "unknown">();
		if (!bindings.length) return result;
		const query = this.db.query<
			{ task: string; statuses: string | null },
			[string]
		>(`
			SELECT json_extract(b.value,'$.taskId') AS task, (
				SELECT group_concat(status) FROM (
					SELECT v.status FROM local_verifications AS v
					WHERE v.task = json_extract(b.value,'$.taskId') AND v.recipe = json_extract(b.value,'$.recipe')
					AND (json_extract(b.value,'$.revisions') IS NULL OR v.revisions = json_extract(b.value,'$.revisions'))
					AND v.status IN ('running', 'fenced') LIMIT 2
				)
			) AS statuses FROM json_each(?) AS b
		`);
		for (let i = 0; i < bindings.length; i += 100) {
			for (const { task, statuses } of query.all(
				JSON.stringify(bindings.slice(i, i + 100)),
			))
				result.set(
					task,
					statuses === "running"
						? "claimed"
						: statuses === "fenced"
							? "fenced"
							: "unknown",
				);
		}
		return result;
	}
	verificationPending(taskId: string): boolean {
		return Boolean(
			this.db
				.query(
					"SELECT 1 FROM local_verifications WHERE task=? AND status IN ('running','fenced') LIMIT 1",
				)
				.get(taskId),
		);
	}
	openLocalReview(
		packetId: string,
		operatorId: string,
		now: number,
	): DecisionRequest {
		return this.db
			.transaction(() => {
				const prior = this.db
					.query<{ request: string }, [string]>(
						"SELECT request FROM local_review_requests WHERE packet=?",
					)
					.get(packetId);
				const packet = this.getReviewPacket(packetId);
				const task = packet && this.getTask(packet.taskId);
				if (
					!task ||
					task.selfUpdate ||
					!packet?.recipe ||
					!this.isCurrentReviewPacket(packet)
				)
					throw new Error("Stale or unknown local review packet");
				if (prior) {
					const existing = this.getDecision(prior.request);
					if (!existing) throw new Error("Missing local review request");
					return existing;
				}
				const request = this.insertDecision(
					{
						kind: "local_review",
						payload: {
							packetId,
							packetVersion: packet.version,
							candidateSetDigest: candidateSetDigest(packet.candidateSet),
						},
						requester: { role: "coordinator", id: "factory" },
						assignee: operatorId,
						scope: { taskId: task.id, projectId: task.projectId },
						reason: "Inspect this exact local packet (no Git action)",
						expiresAt: now + 30 * 86_400_000,
					},
					now,
				);
				this.db.run("INSERT INTO local_review_requests VALUES (?,?)", [
					packetId,
					request.requestId,
				]);
				return request;
			})
			.immediate();
	}
	recordVerification(
		taskId: string,
		evidence: VerificationEvidence,
		now: number,
		localAttempt?: string,
	): void {
		this.db
			.transaction(() => {
				const task = this.getTask(taskId);
				if (!task?.repoPlan)
					throw new Error("Verification requires a repository plan");
				if (
					task.recipe &&
					(!localAttempt ||
						!this.db.run(
							"UPDATE local_verifications SET status=? WHERE id=? AND task=? AND revisions=? AND recipe=? AND status='running'",
							[
								evidence.result,
								localAttempt,
								taskId,
								candidateSetDigest(evidence.revisions),
								task.recipe.digest,
							],
						).changes)
				)
					throw new Error("An exact local verification lease is required");
				if (this.releaseRuns(taskId).some(({ status }) => status === "running"))
					throw new Error(
						"Cannot replace verification during an active release",
					);
				this.db.run(
					"INSERT INTO verification(task,body) VALUES (?,?) ON CONFLICT(task) DO UPDATE SET body=excluded.body, revision=verification.revision+1",
					[taskId, JSON.stringify(evidence)],
				);
				if (evidence.result === "failed")
					this.saveTask({
						...task,
						state: "blocked",
						waitingReason: "blocker",
						blocker: task.recipe
							? "Required local integration failed"
							: undefined,
					});
				this.event(
					now,
					{ projectId: task.projectId, taskId },
					`verification.${evidence.result}`,
					"Candidate-set verification recorded",
				);
			})
			.immediate();
	}
	verification(taskId: string): VerificationEvidence | undefined {
		return decode<VerificationEvidence>(
			this.db
				.query<Body, [string]>("SELECT body FROM verification WHERE task=?")
				.get(taskId),
		);
	}
	private verificationRevision(taskId: string): number | undefined {
		return this.db
			.query<{ revision: number }, [string]>(
				"SELECT revision FROM verification WHERE task=?",
			)
			.get(taskId)?.revision;
	}
	private packetVerificationRevision(packetId: string): number | undefined {
		return this.db
			.query<{ verification_revision: number }, [string]>(
				"SELECT verification_revision FROM review_packets WHERE id=?",
			)
			.get(packetId)?.verification_revision;
	}
	hasFreshVerificationForPacket(taskId: string): boolean {
		const revision = this.verificationRevision(taskId);
		const prior = this.latestReviewPacket(taskId);
		return (
			revision !== undefined &&
			(!prior ||
				revision > (this.packetVerificationRevision(prior.packetId) ?? 0))
		);
	}
	private approvedReviewCandidates(packet: ReviewPacket): boolean {
		return this.jobsForTask(packet.taskId).every(
			(job) =>
				!job.options?.workflow ||
				!isReviewWorkflow(job.options.workflow) ||
				(job.state === "completed" &&
					Boolean(job.reviewCommitSha) &&
					packet.candidateSet.some(
						(candidate) =>
							candidate.repoId === job.key.repoId &&
							candidate.headSha === job.reviewCommitSha &&
							candidate.baseSha === job.baseSha,
					)),
		);
	}
	saveReviewPacket(packet: ReviewPacket): ReviewPacket {
		return this.db
			.transaction(() => {
				const task = this.getTask(packet.taskId);
				if (!task) throw new Error("Unknown packet task");
				const current = this.db
					.query<{ version: number }, [string]>(
						"SELECT MAX(version) AS version FROM review_packets WHERE task=?",
					)
					.get(packet.taskId)?.version;
				if (packet.version !== (current ?? 0) + 1)
					throw new Error("Invalid review packet version");
				const evidence = this.verification(packet.taskId);
				const revision = this.verificationRevision(packet.taskId);
				if (
					!revision ||
					evidence?.result !== "passed" ||
					JSON.stringify(evidence) !== JSON.stringify(packet.evidence) ||
					!this.hasFreshVerificationForPacket(packet.taskId) ||
					!this.approvedReviewCandidates(packet) ||
					this.releaseRuns(task.id).some(({ status }) => status === "running")
				)
					throw new Error(
						"Fresh verification evidence is required for a new packet",
					);
				this.db.run(
					"INSERT INTO review_packets(id,task,version,body,verification_revision) VALUES (?,?,?,?,?)",
					[
						packet.packetId,
						packet.taskId,
						packet.version,
						JSON.stringify(packet),
						revision,
					],
				);
				this.saveTask({
					...task,
					state: "review-ready",
					waitingReason: undefined,
					blocker: undefined,
				});
				for (const artifactId of packet.evidence.artifactIds) {
					// Evidence names opaque factory IDs only. An unavailable artifact is
					// represented by its packet provenance; never resolve an agent path.
					if (this.getArtifact(artifactId))
						this.changeArtifactHold(artifactId, "decision-evidence", true);
				}
				this.event(
					packet.createdAt,
					{ projectId: task.projectId, taskId: task.id },
					"review.packet_ready",
					"Review packet recorded",
				);
				this.conversations.recordReview(
					task.id,
					packet.packetId,
					packet.createdAt,
				);
				return packet;
			})
			.immediate();
	}
	latestReviewPacket(taskId: string): ReviewPacket | undefined {
		const packet = decode<ReviewPacket>(
			this.db
				.query<Body, [string]>(
					"SELECT body FROM review_packets WHERE task=? ORDER BY version DESC LIMIT 1",
				)
				.get(taskId),
		);
		return (
			packet && { ...packet, linkedPrs: this.draftsForPacket(packet.packetId) }
		);
	}
	getReviewPacket(packetId: string): ReviewPacket | undefined {
		const packet = decode<ReviewPacket>(
			this.db
				.query<Body, [string]>("SELECT body FROM review_packets WHERE id=?")
				.get(packetId),
		);
		return packet && { ...packet, linkedPrs: this.draftsForPacket(packetId) };
	}
	isCurrentReviewPacket(packet: ReviewPacket): boolean {
		const latest = this.latestReviewPacket(packet.taskId);
		const evidence = this.verification(packet.taskId);
		const task = this.getTask(packet.taskId);
		return (
			task !== undefined &&
			["review-ready", "releasing", "release-partial", "released"].includes(
				task.state,
			) &&
			latest?.packetId === packet.packetId &&
			latest.version === packet.version &&
			this.verificationRevision(packet.taskId) ===
				this.packetVerificationRevision(packet.packetId) &&
			!this.db
				.query("SELECT 1 FROM stale_review_packets WHERE id=?")
				.get(packet.packetId) &&
			evidence?.result === "passed" &&
			JSON.stringify(evidence) === JSON.stringify(packet.evidence) &&
			sameCandidateSet(packet.candidateSet, evidence.revisions) &&
			this.approvedReviewCandidates(packet) &&
			packet.evidence.artifactIds.every((id) => {
				const artifact = this.getArtifact(id);
				return (
					artifact?.key.taskId === packet.taskId &&
					artifact.holds.includes("decision-evidence")
				);
			})
		);
	}
	invalidateReviewPacket(packet: ReviewPacket, now: number): void {
		this.db
			.transaction(() => {
				const task = this.getTask(packet.taskId);
				if (
					!task ||
					!this.db.run(
						"INSERT OR IGNORE INTO stale_review_packets VALUES (?)",
						[packet.packetId],
					).changes
				)
					return;
				if (
					task.state === "review-ready" &&
					this.latestReviewPacket(task.id)?.packetId === packet.packetId
				)
					this.saveTask({
						...task,
						state: "blocked",
						waitingReason: "blocker",
					});
				this.event(
					now,
					{ taskId: task.id, projectId: task.projectId },
					"review.stale",
					"Candidate or base ref moved; fresh verification and approval required",
				);
			})
			.immediate();
	}
	reserveDraftPublication(key: string, packetId: string): boolean {
		const packet = this.getReviewPacket(packetId);
		return this.db
			.transaction(() =>
				Boolean(
					packet &&
						!packet.recipe &&
						this.isCurrentReviewPacket(packet) &&
						this.db.run(
							"INSERT OR IGNORE INTO draft_publications(key,packet) VALUES (?,?)",
							[key, packetId],
						).changes,
				),
			)
			.immediate();
	}
	draftsForPacket(packetId: string): DraftPr[] {
		return this.db
			.query<Body, [string]>(
				"SELECT body FROM draft_publications WHERE packet=? AND body IS NOT NULL ORDER BY rowid",
			)
			.all(packetId)
			.map((row) => JSON.parse(row.body));
	}
	saveDraftPublication(key: string, packetId: string, draft: DraftPr): void {
		this.db.run(
			"UPDATE draft_publications SET body=? WHERE key=? AND packet=? AND body IS NULL",
			[JSON.stringify(draft), key, packetId],
		);
	}
	releaseRun(requestId: string): ReleaseRun | undefined {
		return decode<ReleaseRun>(
			this.db
				.query<Body, [string]>("SELECT body FROM release_runs WHERE request=?")
				.get(requestId),
		);
	}
	releaseRuns(taskId: string): ReleaseRun[] {
		return this.db
			.query<Body, [string]>(
				"SELECT body FROM release_runs WHERE task=? ORDER BY rowid",
			)
			.all(taskId)
			.map((row) => JSON.parse(row.body));
	}
	private latestReleaseRun(taskId: string): ReleaseRun | undefined {
		return decode<ReleaseRun>(
			this.db
				.query<Body, [string]>(
					"SELECT body FROM release_runs WHERE task=? ORDER BY rowid DESC LIMIT 1",
				)
				.get(taskId),
		);
	}
	releasePredecessor(taskId: string): string | null {
		const prior = this.latestReleaseRun(taskId);
		if (prior?.status === "running" || prior?.intent)
			throw new Error(
				"Reconcile the previous release before requesting recovery",
			);
		return prior?.requestId ?? null;
	}
	beginRelease(run: ReleaseRun, now: number): boolean {
		return this.db
			.transaction(() => {
				const packet = this.getReviewPacket(run.packetId);
				const task = this.getTask(run.taskId);
				if (
					!packet ||
					!task ||
					packet.taskId !== task.id ||
					!this.isCurrentReviewPacket(packet)
				)
					throw new Error("Review packet is stale");
				if (this.releaseRun(run.requestId)) return false;
				const request = this.getDecision(run.requestId);
				if (
					!request ||
					request.kind !== "release" ||
					request.payload.packetId !== run.packetId ||
					request.resolution?.decision.action !== "approve" ||
					now >= request.expiresAt
				)
					throw new Error("Current operator approval is required");
				if (request.payload.previousRun !== this.releasePredecessor(run.taskId))
					throw new Error(
						"Release history changed; obtain fresh recovery approval",
					);
				this.db.run("INSERT INTO release_runs VALUES (?,?,?,?)", [
					run.requestId,
					run.taskId,
					run.revision,
					JSON.stringify(run),
				]);
				this.saveTask({
					...task,
					state: "releasing",
					waitingReason: undefined,
				});
				this.event(
					now,
					{ projectId: task.projectId, taskId: task.id },
					"release.started",
					"Approved release started",
				);
				return true;
			})
			.immediate();
	}
	updateRelease(
		previous: ReleaseRun,
		next: ReleaseRun,
		now: number,
		effect?: { reserve?: string; failed?: string },
	): boolean {
		return this.db
			.transaction(() => {
				const current = this.releaseRun(previous.requestId);
				if (current?.revision !== previous.revision) return false;
				const task = this.getTask(previous.taskId);
				if (!task) throw new Error("Unknown release task");
				if (effect?.reserve) {
					const packet = this.getReviewPacket(previous.packetId);
					const request = this.getDecision(previous.requestId);
					if (
						current.status !== "running" ||
						current.intent ||
						!packet ||
						!this.isCurrentReviewPacket(packet) ||
						!request ||
						request.kind !== "release" ||
						request.resolution?.decision.action !== "approve" ||
						now >= request.expiresAt
					)
						return false;
					if (
						!this.db.run("INSERT OR IGNORE INTO release_effects VALUES (?,?)", [
							effect.reserve,
							previous.requestId,
						]).changes
					)
						return false;
				}
				if (effect?.failed)
					this.db.run("DELETE FROM release_effects WHERE key=? AND request=?", [
						effect.failed,
						previous.requestId,
					]);
				this.db.run(
					"UPDATE release_runs SET revision=?,body=? WHERE request=?",
					[next.revision, JSON.stringify(next), next.requestId],
				);
				if (next.status !== "running") {
					const packet = this.getReviewPacket(previous.packetId);
					const earlierPartial = this.releaseRuns(task.id).some(
						(entry) =>
							entry.requestId !== next.requestId &&
							entry.status === "partial" &&
							entry.applied.length,
					);
					const state =
						next.status === "released"
							? "released"
							: next.status === "partial" || earlierPartial
								? "release-partial"
								: packet && this.isCurrentReviewPacket(packet)
									? "review-ready"
									: "blocked";
					if (
						this.latestReleaseRun(task.id)?.requestId === next.requestId &&
						(task.state === "releasing" || task.state === "release-partial")
					)
						this.saveTask({
							...task,
							state,
							waitingReason: state === "blocked" ? "blocker" : undefined,
						});
					this.event(
						now,
						{ projectId: task.projectId, taskId: task.id },
						`release.${next.status}`,
						next.reason ?? "Approved release completed",
					);
				}
				return true;
			})
			.immediate();
	}
	reviewEvidenceHold(packetId: string): boolean {
		const packet = decode<ReviewPacket>(
			this.db
				.query<Body, [string]>("SELECT body FROM review_packets WHERE id=?")
				.get(packetId),
		);
		if (!packet) return false;
		return packet.evidence.artifactIds.every((id) =>
			this.getArtifact(id)?.holds.includes("decision-evidence"),
		);
	}
	private saveJob(job: FactoryJob): void {
		this.db.run(
			"INSERT INTO jobs(id,state,body) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, body=excluded.body",
			[job.key.jobId, job.state, JSON.stringify(job)],
		);
	}
	submitJob(
		key: RepoRunKey,
		title: string,
		options: NonNullable<FactoryJob["options"]>,
		configFingerprint: string,
		now: number,
	): FactoryJob {
		return this.db
			.transaction(() => {
				if (this.getJob(key)) throw new Error("Job already exists");
				const job: FactoryJob = {
					key,
					title,
					options,
					configFingerprint,
					state: "queued",
					runId: randomUUID(),
					version: 0,
				};
				this.saveJob(job);
				this.event(now, key, "job.queued", "Job queued");
				return job;
			})
			.immediate();
	}
	blockUnstartedJob(key: RepoRunKey, now: number): void {
		this.db
			.transaction(() => {
				const job = this.getJob(key);
				if (job?.state !== "queued") return;
				this.saveJob({ ...job, state: "blocked" });
				this.syncTask(key, "blocked", now);
				this.event(
					now,
					key,
					"job.blocked",
					"Worker isolation could not be verified before launch",
				);
			})
			.immediate();
	}
	reserveJob(
		key: RepoRunKey,
		now: number,
		owner?: ProcessIdentity,
		capacity = 1,
		resourceId?: string,
	): JobLease | null {
		return this.db
			.transaction(() => {
				if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 100)
					throw new Error("Invalid worker capacity");
				const running = this.jobs("running");
				if (running.length + this.verificationSlots() >= capacity) return null;
				// An answered job must be readmitted by the project scheduler.
				const parent = this.linkedTask(key);
				if (
					parent &&
					(parent.state !== "running" ||
						("sourceId" in parent.source &&
							this.sourceStatus(parent.source.sourceId).paused))
				)
					return null;
				if (
					parent?.repoPlan &&
					!this.readyRepoJobs(parent.id).some(({ key: ready }) =>
						sameScope(key, ready),
					)
				)
					return null;
				const job = this.getJob(key) ?? {
					key,
					runId: randomUUID(),
					state: "queued",
					version: 0,
				};
				if (job.state !== "queued") return null;
				let options = job.options;
				if (
					job.version === 0 &&
					options &&
					resourceId === FACTORY_PLANNER_GUIDANCE &&
					parent?.source.kind !== "improvement" &&
					["pbt-simple", "pbt-interactive"].includes(
						options.workflow ?? "pbt-interactive",
					)
				) {
					const resource = this.localResource(key.projectId, resourceId);
					if (!resource) return null;
					const canary = resource.canaryId
						? this.getCanary(resource.canaryId)
						: undefined;
					const maySample =
						canary?.cohort === comparableResourceCohort(job, parent);
					if (
						maySample &&
						canary &&
						!["inconclusive", "sampling"].includes(canary.state)
					) {
						if (parent && !parent.blocker) {
							this.saveTask({
								...parent,
								waitingReason: "blocker",
								blocker:
									"Planner canary has stopped; resolve the rollback or promotion decision",
							});
							this.event(
								now,
								key,
								"canary.admission_waiting",
								"Planner canary awaits a separate operator decision",
							);
						}
						return null;
					}
					options = {
						...options,
						resourceOverlay: maySample ? resource.active : resource.knownGood,
						resourceCanaryId: maySample ? canary?.canaryId : undefined,
					};
				}
				if (parent?.blocker?.startsWith("Planner canary has stopped"))
					this.saveTask({
						...parent,
						blocker: undefined,
						waitingReason: undefined,
					});
				const lease = { key, runId: job.runId, version: job.version + 1 };
				this.saveJob({
					...job,
					...lease,
					options,
					state: "running",
					startedAt: now,
					workerStartedAt: undefined,
					owner,
					workerId: undefined,
				});
				this.event(now, key, "job.reserved", "Worker slot reserved");
				return lease;
			})
			.immediate();
	}
	private linkedTask(key: RepoRunKey): Task | undefined {
		const task = decode<Task>(
			this.db
				.query<Body, [string, string, string]>(
					"SELECT tasks.body FROM task_jobs JOIN tasks ON tasks.id=task_jobs.task WHERE task_jobs.job=? AND tasks.id=? AND tasks.project=?",
				)
				.get(key.jobId, key.taskId, key.projectId),
		);
		return task;
	}
	private syncTask(key: RepoRunKey, state: TaskState, now: number): void {
		const task = this.linkedTask(key);
		if (!task) return;
		if (!task.repoPlan) {
			this.saveTask({
				...task,
				state,
				waitingReason:
					state === "waiting"
						? "decision"
						: state === "blocked"
							? "blocker"
							: undefined,
			});
			this.event(
				now,
				{ projectId: key.projectId, taskId: key.taskId },
				`task.${state}`,
				"Task state updated from its job",
			);
			return;
		}
		const children = this.jobsForTask(task.id);
		const next = children.some((child) =>
			["failed", "blocked", "cancelled"].includes(child.state),
		)
			? "blocked"
			: children.length > 0 &&
					children.every((child) => child.state === "completed")
				? task.recipe
					? "blocked"
					: "completed"
				: children.some((child) => child.state === "running")
					? "running"
					: children.some((child) => child.state === "waiting")
						? "waiting"
						: state === "queued"
							? "queued"
							: "running";
		this.saveTask({
			...task,
			state: next,
			blocker:
				task.recipe && children.every((child) => child.state === "completed")
					? "Waiting for exact-candidate integration verification"
					: undefined,
			waitingReason:
				next === "waiting"
					? "decision"
					: next === "blocked"
						? "blocker"
						: undefined,
		});
		this.event(
			now,
			{ projectId: key.projectId, taskId: key.taskId },
			`task.${next}`,
			"Task state updated from its repository children",
		);
	}
	private fenced(key: RepoRunKey, version: number): FactoryJob {
		const job = this.getJob(key);
		if (!job || job.state !== "running" || job.version !== version)
			throw new Error("Stale factory lease");
		return job;
	}
	pinBase(lease: JobLease, baseSha: string): void {
		this.db
			.transaction(() => {
				const job = this.fenced(lease.key, lease.version);
				if (job.baseSha && job.baseSha !== baseSha)
					throw new Error("Pinned base changed");
				this.saveJob({ ...job, baseSha });
			})
			.immediate();
	}
	setWorkspace(lease: JobLease, workspace: WorktreeLease): void {
		this.db
			.transaction(() => {
				const job = this.fenced(lease.key, lease.version);
				if (
					job.baseSha !== workspace.baseSha ||
					(job.workspace &&
						(job.workspace.path !== workspace.path ||
							job.workspace.branch !== workspace.branch))
				)
					throw new Error("Workspace identity changed");
				this.saveJob({ ...job, workspace });
			})
			.immediate();
	}
	setWorker(lease: JobLease, workerId: string): void {
		this.db
			.transaction(() => {
				const job = this.fenced(lease.key, lease.version);
				if (!job.workspace || job.workerId || job.cancelRequested)
					throw new Error("Cannot register worker for this lease");
				this.saveJob({ ...job, workerId });
			})
			.immediate();
	}
	recordWorkerStarted(lease: JobLease, now: number): void {
		this.db
			.transaction(() => {
				const job = this.fenced(lease.key, lease.version);
				if (job.runId !== lease.runId || !job.workerId || !job.workspace)
					throw new Error("Cannot confirm worker start for this lease");
				if (job.workerStartedAt !== undefined || job.cancelRequested) return;
				this.saveJob({ ...job, workerStartedAt: now });
				this.event(now, job.key, "job.started", "Repository worker started");
			})
			.immediate();
	}
	recordJobOutcome(
		key: RepoRunKey,
		leaseVersion: number,
		outcome: WorkerOutcome,
		now = Date.now(),
		assignee = "owner",
	): void {
		this.db
			.transaction(() =>
				this.finish(this.fenced(key, leaseVersion), outcome, now, assignee),
			)
			.immediate();
	}
	reconcileJob(
		key: RepoRunKey,
		version: number,
		liveness: Liveness,
		outcome: WorkerOutcome | null,
		now = Date.now(),
		assignee = "owner",
		policy: ReconcilePolicy = {},
	): boolean {
		if (liveness !== "dead") return false;
		return this.db
			.transaction(() => {
				const job = this.getJob(key);
				if (!job || job.state !== "running" || job.version !== version)
					return false;
				if (job.cancelRequested || (outcome && !policy.hostedBlocker))
					this.finish(
						job,
						outcome ?? { status: "cancelled" },
						now,
						assignee,
						policy,
					);
				else {
					this.saveJob({ ...job, state: "blocked" });
					this.syncTask(key, "blocked", now);
					this.event(
						now,
						key,
						"job.blocked",
						policy.hostedBlocker
							? `${policy.hostedBlocker}: ${piBlockers[policy.hostedBlocker]}`
							: "Interrupted work needs operator inspection",
					);
				}
				return true;
			})
			.immediate();
	}
	private finish(
		job: FactoryJob,
		outcome: WorkerOutcome,
		now: number,
		assignee: string,
		policy: ReconcilePolicy = {},
	): void {
		if (job.cancelRequested) outcome = { status: "cancelled" };
		if (outcome.status === "paused") {
			const preview = "preview" in outcome ? outcome.preview : undefined;
			if (
				outcome.request.kind === "permission" &&
				(!preview ||
					!job.options?.workflow ||
					!isDesignWorkflow(job.options.workflow) ||
					!validDesignScope(preview.scope, job.key) ||
					!sameDesign(preview.scope, outcome.request.payload.scope) ||
					preview.scope.previewRevision !==
						(job.designResponse?.previewRevision ?? 0) + 1 ||
					job.designResponse?.action === "approve" ||
					typeof preview.html !== "string" ||
					!preview.html.trim() ||
					Buffer.byteLength(preview.html) > MAX_DESIGN_BYTES ||
					designDigest(preview.html) !== preview.scope.previewDigest)
			)
				throw new Error("Invalid or stale design checkpoint");
			const routed =
				policy.routeClarification &&
				outcome.request.kind === "clarification" &&
				this.linkedTask(job.key);
			const request = this.insertDecision(
				{
					...outcome.request,
					checkpointId: outcome.checkpointId,
					scope: job.key,
					requester: { role: "coordinator", id: "factory" },
					assignee: routed ? "project-manager" : assignee,
					reason: preview
						? "Approve, revise, or reject the exact design preview"
						: "Workflow clarification",
					expiresAt: now + 30 * 86_400_000,
				},
				now,
			);
			if (request.status !== "pending")
				throw new Error("Checkpoint already settled");
			if (routed && !request.thread)
				this.saveDecision({
					...request,
					thread: {
						origin: {
							kind: "workflow",
							requester: request.requester,
							checkpointId: request.checkpointId,
						},
						stage: "project-manager",
						turns: [],
					},
				});
			this.saveJob({
				...job,
				state: "waiting",
				requestId: request.requestId,
				response: undefined,
				preview,
				checkpointPhase: "phase" in outcome ? outcome.phase : undefined,
			});
			this.syncTask(job.key, "waiting", now);
			this.event(
				now,
				job.key,
				"job.waiting",
				preview
					? "Worker paused for design sign-off"
					: "Worker paused for clarification",
			);
		} else {
			const review =
				job.options?.workflow && isReviewWorkflow(job.options.workflow);
			const reviewCommitSha =
				outcome.status === "completed" && review
					? outcome.reviewCommitSha
					: undefined;
			if (
				outcome.status === "completed" &&
				review &&
				!isCommitSha(reviewCommitSha)
			)
				outcome = { status: "failed" };
			this.saveJob({
				...job,
				state: outcome.status,
				terminalAt: now,
				closed: true,
				retryCeiling:
					outcome.status === "failed" &&
					this.linkedTask(job.key)?.state === "running" &&
					!this.linkedTask(job.key)?.repoPlan
						? policy.retryCeiling
						: undefined,
				response: undefined,
				preview: undefined,
				reviewCommitSha:
					outcome.status === "completed" ? reviewCommitSha : undefined,
			});
			this.recordOutcome(job, outcome.status, now);
			this.syncTask(job.key, outcome.status, now);
			this.event(
				now,
				job.key,
				`job.${outcome.status}`,
				"Worker reached a terminal state",
			);
		}
	}
	/** Store a safe analytical projection in the terminal-state transaction. */
	private recordOutcome(
		job: FactoryJob,
		status: "completed" | "failed" | "cancelled",
		now: number,
	): void {
		const task = this.linkedTask(job.key);
		const duration = Math.max(0, now - (job.startedAt ?? now));
		const outcome: StoredOutcome = {
			summaryId: `outcome-${job.key.jobId}`,
			jobId: job.key.jobId,
			projectId: job.key.projectId,
			taskId: job.key.taskId,
			workflow: job.options?.workflow ?? "pbt-interactive",
			revision: job.configFingerprint ?? "legacy",
			workloadClass: task ? `source:${task.source.kind}` : "source:legacy",
			visibilityScope: { kind: "project", projectId: job.key.projectId },
			attemptCount: job.version,
			durations: { totalMs: duration, averageMs: duration, p95Ms: duration },
			gateOutcomes: {
				passed: status === "completed" ? 1 : 0,
				failed: status === "completed" ? 0 : 1,
			},
			escalations: job.answerHistory?.length ?? (job.requestId ? 1 : 0),
			failureReasons:
				status === "completed"
					? {}
					: { [status === "cancelled" ? "cancelled" : "workflow-failed"]: 1 },
			terminalAt: now,
			resourceDigest: job.options?.resourceOverlay?.digest,
			resourceCohort: job.options?.resourceOverlay
				? comparableResourceCohort(job, task)
				: undefined,
		};
		if (status !== "cancelled" && job.options?.resourceCanaryId)
			this.recordLocalCanaryOutcome(
				job.options.resourceCanaryId,
				job.key.jobId,
				status === "completed",
				duration,
			);
		this.db.run(
			"INSERT OR REPLACE INTO outcome_summaries(id,job,project,terminal,body) VALUES (?,?,?,?,?)",
			[
				outcome.summaryId,
				outcome.jobId,
				outcome.projectId,
				outcome.terminalAt,
				JSON.stringify(outcome),
			],
		);
	}
	cancelJob(key: RepoRunKey, now: number): void {
		this.db
			.transaction(() => {
				const job = this.getJob(key);
				if (!job || job.closed) return;
				if (job.state === "running") {
					if (job.cancelRequested) return;
					this.saveJob({ ...job, cancelRequested: true });
					this.event(
						now,
						key,
						"job.cancel_requested",
						"Cancellation requested; worker slot remains reserved",
					);
				} else {
					const request = job.requestId && this.getDecision(job.requestId);
					if (request && request.status === "pending") {
						this.saveDecision({
							...request,
							status: "cancelled",
							version: request.version + 1,
						});
						this.event(
							now,
							key,
							"decision.cancelled",
							"Outstanding request cancelled",
						);
					}
					this.finish(job, { status: "cancelled" }, now, "");
				}
			})
			.immediate();
	}
	/** Mark a terminal job's recovery files needed, without requeueing the job. */
	setRecoveryHold(key: RepoRunKey, held: boolean): void {
		this.db
			.transaction(() => {
				const job = this.getJob(key);
				if (!job || job.terminalAt === undefined)
					throw new Error("Recovery hold requires a terminal job");
				this.saveJob({ ...job, recoveryHold: held });
			})
			.immediate();
	}
	artifactRoot(job: FactoryJob, locator: ArtifactLocator): string {
		if (
			!/^[a-zA-Z0-9_-]{1,100}$/.test(job.key.jobId) ||
			!/^[a-zA-Z0-9_-]{1,100}$/.test(job.runId)
		)
			throw new Error("Invalid artifact identity");
		if (
			locator.kind === "job" &&
			JOB_ARTIFACTS.includes(locator.relativePath) &&
			Number.isSafeInteger(locator.attempt) &&
			locator.attempt > 0 &&
			locator.attempt <= job.version
		) {
			return join(
				this.stateDir,
				"jobs",
				job.key.jobId,
				String(locator.attempt),
			);
		}
		if (
			((locator.kind === "engine" &&
				ENGINE_ARTIFACTS.includes(locator.relativePath)) ||
				(locator.kind === "design" && locator.relativePath === "index.html")) &&
			job.workspace &&
			job.workspace.path === resolve(job.workspace.path) &&
			job.workspace.branch === `factory/${job.key.jobId}`
		) {
			return join(
				job.workspace.path,
				RUNS_DIR,
				job.runId,
				...(locator.kind === "design" ? ["design-preview"] : []),
			);
		}
		if (
			locator.kind === "integration" &&
			locator.relativePath === "integration.log" &&
			/^[a-zA-Z0-9_-]{1,100}$/.test(locator.verificationId) &&
			this.db
				.query("SELECT 1 FROM local_verifications WHERE id=? AND task=?")
				.get(locator.verificationId, job.key.taskId)
		)
			return join(this.stateDir, "verification", locator.verificationId);
		throw new Error("Not a registered factory artifact location");
	}
	indexArtifact(
		key: RepoRunKey,
		locator: ArtifactLocator,
		observation: ArtifactObservation,
	): FactoryArtifact | undefined {
		return this.db
			.transaction(() => {
				const job = this.getJob(key);
				if (!eligibleJob(job)) return undefined;
				if (
					!Number.isSafeInteger(observation.bytes) ||
					observation.bytes < 0 ||
					!/^\d+$/.test(observation.inode) ||
					!/^\d+$/.test(observation.device)
				)
					throw new Error("Invalid artifact observation");
				const root = this.artifactRoot(job, locator);
				const prior = this.db
					.query<Body & { id: number }, [string, string, string]>(
						"SELECT id,body FROM artifacts WHERE job=? AND root=? AND path=?",
					)
					.get(key.jobId, root, locator.relativePath);
				if (prior) return { ...JSON.parse(prior.body), id: prior.id };
				const body = {
					...locator,
					bytes: observation.bytes,
					inode: observation.inode,
					device: observation.device,
					key,
					root,
					terminalAt: job.terminalAt,
					holds: [],
				};
				const result = this.db.run(
					"INSERT INTO artifacts(job,root,path,body) VALUES (?,?,?,?)",
					[key.jobId, root, locator.relativePath, JSON.stringify(body)],
				);
				return { ...body, id: Number(result.lastInsertRowid) };
			})
			.immediate();
	}
	artifacts(): FactoryArtifact[] {
		return this.db
			.query<Body & { id: number }, []>(
				"SELECT id,body FROM artifacts ORDER BY id",
			)
			.all()
			.map((row) => ({ ...JSON.parse(row.body), id: row.id }));
	}
	getArtifact(id: number): FactoryArtifact | undefined {
		const row = this.db
			.query<Body, [number]>("SELECT body FROM artifacts WHERE id=?")
			.get(id);
		return row ? { ...JSON.parse(row.body), id } : undefined;
	}
	changeArtifactHold(id: number, hold: ArtifactHold, held: boolean): void {
		if (!["pin", "recovery", "decision-evidence"].includes(hold))
			throw new Error("Unknown artifact hold");
		this.db
			.transaction(() => {
				const artifact = this.getArtifact(id);
				if (!artifact) throw new Error("Unknown artifact");
				const holds = new Set(artifact.holds);
				if (held) holds.add(hold);
				else holds.delete(hold);
				this.db.run("UPDATE artifacts SET body=? WHERE id=?", [
					JSON.stringify({ ...artifact, holds: [...holds] }),
					id,
				]);
			})
			.immediate();
	}
	/** Revalidate closure and holds while holding SQLite's write lock through unlink. */
	pruneArtifact(
		id: number,
		now: number,
		successMs: number,
		failureMs: number,
		remove: (artifact: FactoryArtifact) => "removed" | "missing" | "unsafe",
	): "removed" | "missing" | "unsafe" | "kept" {
		return this.db
			.transaction(() => {
				const artifact = this.getArtifact(id);
				if (!artifact || artifact.holds.length) return "kept";
				const job = this.getJob(artifact.key);
				if (
					!eligibleJob(job) ||
					job.recoveryHold ||
					artifact.terminalAt !== job.terminalAt ||
					now - job.terminalAt <
						(job.state === "completed" ? successMs : failureMs)
				)
					return "kept";
				if (
					job.requestId &&
					this.getDecision(job.requestId)?.status === "pending"
				)
					return "kept";
				if (this.artifactRoot(job, artifact) !== artifact.root) return "unsafe";
				const result = remove(artifact);
				if (result === "unsafe") return result;
				this.db.run("DELETE FROM artifacts WHERE id=?", [id]);
				this.db.run(
					"INSERT INTO artifact_totals VALUES (?,1,?) ON CONFLICT(job) DO UPDATE SET removed=removed+1, bytes=bytes+excluded.bytes",
					[artifact.key.jobId, artifact.bytes],
				);
				return result;
			})
			.immediate();
	}
	artifactTotals(jobId: string): { removed: number; bytes: number } {
		return (
			this.db
				.query<{ removed: number; bytes: number }, [string]>(
					"SELECT removed,bytes FROM artifact_totals WHERE job=?",
				)
				.get(jobId) ?? { removed: 0, bytes: 0 }
		);
	}
	compactRetention(
		now: number,
		oldestTelemetry: number,
		maxBytes: number,
	): { bytes: number; pressure: boolean } {
		return this.db
			.transaction(() => {
				this.db.run(
					`DELETE FROM events WHERE timestamp <= ? AND type IN ('job.reserved','retention.pressure')
					 AND NOT EXISTS (SELECT 1 FROM artifacts WHERE artifacts.job = json_extract(events.scope, '$.jobId') AND json_array_length(artifacts.body, '$.holds') > 0)
					 AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.id = json_extract(events.scope, '$.jobId') AND json_extract(jobs.body, '$.recoveryHold') = 1)`,
					[oldestTelemetry],
				);
				const receiptCutoff = now - SOURCE_RECEIPT_RETENTION_MS;
				this.db.run(
					`INSERT INTO source_stats(source,archivedReceipts)
				 SELECT source,count(*) FROM source_receipts WHERE received<=? GROUP BY source
				 ON CONFLICT(source) DO UPDATE SET archivedReceipts=archivedReceipts+excluded.archivedReceipts`,
					[receiptCutoff],
				);
				this.db.run("DELETE FROM source_receipts WHERE received<=?", [
					receiptCutoff,
				]);
				const artifacts = this.artifacts();
				const bytes = artifacts.reduce(
					(total, artifact) => total + artifact.bytes,
					0,
				);
				const pressure = bytes > maxBytes;
				if (
					pressure &&
					!this.db
						.query(
							"SELECT 1 FROM events WHERE type='retention.pressure' AND timestamp>? LIMIT 1",
						)
						.get(now - 86_400_000)
				) {
					this.event(
						now,
						artifacts[0].key,
						"retention.pressure",
						"Indexed raw output remains above the configured quota; protected files were kept",
					);
				}
				return { bytes, pressure };
			})
			.immediate();
	}
	private insertDecision(input: DecisionInput, now: number): DecisionRequest {
		if (
			!input.requester.id ||
			!input.assignee ||
			!Number.isSafeInteger(input.expiresAt)
		)
			throw new Error("Invalid decision authority or expiry");
		if (
			input.kind === "clarification"
				? !validQuestions(input.payload.questions)
				: input.kind === "local_review"
					? !this.validLocalReview(input)
					: input.kind === "release"
						? !this.validReleaseDecision(input)
						: input.kind === "improvement"
							? !this.validImprovementDecision(input)
							: input.kind === "canary"
								? !this.validCanaryDecision(input)
								: input.kind === "update_install"
									? !this.validUpdateDecision(input)
									: input.kind === "agent_permission"
										? input.scope.projectId !== input.payload.projectId ||
											!/^[a-f0-9]{64}$/.test(input.payload.binding) ||
											Boolean(
												input.scope.repoId ||
													input.scope.jobId ||
													input.checkpointId,
											)
										: input.kind !== "permission" ||
											!this.validPermission(input)
		)
			throw new Error("Invalid decision payload");
		if (
			input.checkpointId &&
			(!input.scope.jobId || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.checkpointId))
		)
			throw new Error("Invalid checkpoint scope");
		const prior =
			input.checkpointId &&
			input.scope.jobId &&
			decode<DecisionRequest>(
				this.db
					.query<Body, [string, string]>(
						"SELECT body FROM decisions WHERE job=? AND checkpoint=?",
					)
					.get(input.scope.jobId, input.checkpointId),
			);
		if (prior) {
			if (
				!sameScope(prior.scope, input.scope) ||
				prior.kind !== input.kind ||
				JSON.stringify(prior.payload) !== JSON.stringify(input.payload)
			)
				throw new Error("Conflicting checkpoint request");
			return prior;
		}
		const request: DecisionRequest = {
			...input,
			requestId: randomUUID(),
			version: 1,
			status: "pending",
		};
		this.db.run("INSERT INTO decisions VALUES (?,?,?,?)", [
			request.requestId,
			input.scope.jobId ?? null,
			input.checkpointId ?? null,
			JSON.stringify(request),
		]);
		this.event(now, input.scope, "decision.opened", "Decision requested");
		return request;
	}
	private validUpdateDecision(
		input: Extract<DecisionInput, { kind: "update_install" }>,
	): boolean {
		const { payload } = input;
		const candidate = this.updateCandidate(payload.candidateId);
		const task = candidate && this.getTask(candidate.taskId);
		return Boolean(
			input.requester.role === "coordinator" &&
				!input.checkpointId &&
				!input.scope.jobId &&
				!input.scope.repoId &&
				task?.selfUpdate &&
				input.scope.projectId === task.projectId &&
				input.scope.taskId === task.id &&
				candidate?.status === "staged" &&
				payload.artifactDigest === candidate.artifactDigest &&
				payload.baseReleaseId === candidate.baseReleaseId &&
				payload.targetInstallationId === candidate.targetInstallationId,
		);
	}
	private validPermission(
		input: Extract<DecisionInput, { kind: "permission" }>,
	): boolean {
		const { payload, scope } = input;
		if (payload.operation === "dependency-access")
			return /^[a-z0-9.-]{1,253}$/.test(payload.scope.registry);
		if (payload.operation === "add_one_retry")
			return Boolean(scope.jobId && payload.scope.jobId === scope.jobId);
		return (
			payload.operation === "design_signoff" &&
			input.requester.role === "coordinator" &&
			Boolean(
				input.checkpointId &&
					scope.repoId &&
					scope.jobId &&
					validDesignScope(payload.scope, scope as RepoRunKey),
			)
		);
	}
	private validCanaryDecision(
		input: Extract<DecisionInput, { kind: "canary" }>,
	): boolean {
		const { payload } = input;
		return Boolean(
			input.requester.role === "coordinator" &&
				!input.scope.repoId &&
				!input.scope.jobId &&
				!input.checkpointId &&
				/^(?:prompts|workflows)\/[a-zA-Z0-9_./-]{1,240}$/.test(
					payload.resourceId,
				) &&
				/^[a-zA-Z0-9_.-]{1,128}$/.test(payload.revision) &&
				/^[a-zA-Z0-9_.-]{1,128}$/.test(payload.knownGoodRevision) &&
				(payload.operation === "restore_factory_resource" ||
					payload.revision !== payload.knownGoodRevision) &&
				Number.isSafeInteger(payload.minimumSample) &&
				payload.minimumSample >= 1 &&
				payload.minimumSample <= 10_000 &&
				typeof payload.targetMetric === "string" &&
				payload.targetMetric.length > 0 &&
				payload.targetMetric.length <= 256 &&
				[payload.baseline.passed, payload.baseline.failed].every(
					(value) => Number.isSafeInteger(value) && value >= 0,
				),
		);
	}
	private validImprovementDecision(
		input: Extract<DecisionInput, { kind: "improvement" }>,
	): boolean {
		const proposal = this.getImprovementProposal(input.payload.proposalId);
		return Boolean(
			proposal &&
				!input.scope.repoId &&
				!input.scope.jobId &&
				!input.checkpointId &&
				input.scope.projectId === proposal.projectId &&
				input.scope.taskId === proposal.proposalId &&
				input.payload.proposalVersion === proposal.version &&
				input.payload.targetResource === proposal.targetResource &&
				/^(?:prompts|workflows)\/[a-zA-Z0-9_./-]{1,240}$/.test(
					proposal.targetResource,
				),
		);
	}
	private validLocalReview(
		input: Extract<DecisionInput, { kind: "local_review" }>,
	): boolean {
		const packet = this.getReviewPacket(input.payload.packetId);
		const task = packet && this.getTask(packet.taskId);
		return Boolean(
			input.requester.role === "coordinator" &&
				!input.scope.jobId &&
				!input.scope.repoId &&
				!input.checkpointId &&
				task?.id === input.scope.taskId &&
				task.projectId === input.scope.projectId &&
				packet?.recipe &&
				packet.version === input.payload.packetVersion &&
				candidateSetDigest(packet.candidateSet) ===
					input.payload.candidateSetDigest &&
				this.isCurrentReviewPacket(packet),
		);
	}
	private validReleaseDecision(
		input: Extract<DecisionInput, { kind: "release" }>,
	): boolean {
		const payload = input.payload;
		const task = this.getTask(input.scope.taskId);
		const packet = payload && this.getReviewPacket(payload.packetId);
		return Boolean(
			input.requester.role === "coordinator" &&
				task &&
				packet &&
				!packet.recipe &&
				!input.scope.jobId &&
				!input.scope.repoId &&
				!input.checkpointId &&
				task.projectId === input.scope.projectId &&
				packet.taskId === task.id &&
				packet.version === payload.packetVersion &&
				this.isCurrentReviewPacket(packet) &&
				/^[a-f0-9]{64}$/.test(payload.policyFingerprint) &&
				payload.previousRun ===
					(this.latestReleaseRun(task.id)?.requestId ?? null) &&
				Array.isArray(payload.actions) &&
				payload.actions.length > 0 &&
				payload.actions.length <= 40 &&
				payload.actions.every(
					(action, index) =>
						action &&
						action.order === index + 1 &&
						(action.operation === "merge" || action.operation === "deploy") &&
						typeof action.target === "string" &&
						action.target.length > 0 &&
						action.target.length <= 256 &&
						isCommitSha(action.candidate?.headSha) &&
						isCommitSha(action.candidate?.baseSha) &&
						packet.candidateSet.some((candidate) =>
							sameCandidate(candidate, action.candidate),
						),
				),
		);
	}
	openAgentPermission(
		input: Extract<DecisionInput, { kind: "agent_permission" }>,
		now: number,
	): DecisionRequest {
		return this.db
			.transaction(
				() =>
					this.decisions().find(
						(request) =>
							request.kind === "agent_permission" &&
							request.payload.binding === input.payload.binding,
					) ?? this.insertDecision(input, now),
			)
			.immediate();
	}
	confirmAgentPermission(
		input: {
			requestId: string;
			version: number;
			binding: string;
			action: "approve" | "deny";
		},
		actor: AuthenticatedActor,
		now: number,
		apply: (
			request: Extract<DecisionRequest, { kind: "agent_permission" }>,
		) => boolean,
	): DecisionRequest {
		return this.db
			.transaction(() => {
				const request = this.getDecision(input.requestId);
				if (
					request?.kind !== "agent_permission" ||
					actor.role !== "operator" ||
					actor.id !== request.assignee ||
					request.payload.binding !== input.binding ||
					!["approve", "deny"].includes(input.action)
				)
					throw new Error(
						"Agent permission confirmation binding or authority mismatch",
					);
				if (request.version !== input.version || request.status !== "pending")
					throw new Error("Stale decision version");
				const outcome =
					now >= request.expiresAt
						? "expired"
						: input.action === "deny"
							? "denied"
							: apply(request)
								? "approved"
								: "stale";
				const result: DecisionRequest = {
					...request,
					status: "resolved",
					version: request.version + 1,
					resolution: {
						actor,
						decision: { action: outcome === "approved" ? "approve" : "deny" },
					},
					agentConfirmation: {
						channel: "dashboard",
						binding: request.payload.binding,
						confirmedAt: now,
						outcome,
					},
				};
				this.saveDecision(result);
				this.event(
					now,
					request.scope,
					"agent.permission",
					`Agent permission confirmation: ${outcome}`,
				);
				return result;
			})
			.immediate();
	}
	openDecision(input: DecisionInput, now = Date.now()): DecisionRequest {
		if (input.kind === "agent_permission")
			throw new Error("Use the scoped agent permission workflow");
		return this.db
			.transaction(() => {
				if (input.kind === "improvement") {
					const prior = this.decisions().find(
						(request) =>
							request.kind === "improvement" &&
							request.payload.proposalId === input.payload.proposalId &&
							request.payload.proposalVersion === input.payload.proposalVersion,
					);
					if (prior) return prior;
				}
				return this.insertDecision(input, now);
			})
			.immediate();
	}
	openOperatorQuestion(
		input: OperatorQuestion,
		actor: AuthenticatedActor,
		now: number,
	): DecisionRequest {
		return this.db
			.transaction(() => {
				const task = this.getTask(input.taskId);
				if (!task || actor.role !== "operator")
					throw new Error("Unknown task or actor");
				const prior = this.db
					.query<{ request: string }, [string, string]>(
						"SELECT request FROM manager_questions WHERE actor=? AND submission=?",
					)
					.get(actor.id, input.submissionId);
				if (prior) {
					const request = this.getDecision(prior.request);
					if (
						!request ||
						request.scope.taskId !== input.taskId ||
						request.kind !== "clarification" ||
						request.thread?.origin.kind !== "operator" ||
						request.assignee !== input.target ||
						request.payload.questions[0]?.text !== input.question
					)
						throw new Error("Submission ID was used for another question");
					return request;
				}
				const request = this.insertDecision(
					{
						kind: "clarification",
						payload: { questions: [{ id: "operator", text: input.question }] },
						requester: actor,
						assignee: input.target,
						reason: "Operator question",
						scope: { projectId: task.projectId, taskId: task.id },
						expiresAt: now + 86_400_000,
					},
					now,
				);
				const threaded: DecisionRequest = {
					...request,
					thread: {
						origin: { kind: "operator", requester: actor },
						stage: input.target,
						turns: [],
					},
				};
				this.saveDecision(threaded);
				this.db.run("INSERT INTO manager_questions VALUES (?,?,?)", [
					actor.id,
					input.submissionId,
					request.requestId,
				]);
				return threaded;
			})
			.immediate();
	}

	/** Called inside the winning coordinator turn's transaction. */
	routeManagerDecision(
		requestId: string,
		version: number,
		operatorId: string,
		now: number,
		reply: {
			answers?: Record<string, string>;
			escalation?: ManagerEscalation;
			reason: string;
		},
	): void {
		const request = this.getDecision(requestId);
		if (
			request?.kind !== "clarification" ||
			!request.thread ||
			request.status !== "pending" ||
			request.version !== version ||
			now >= request.expiresAt ||
			request.thread.stage === "operator"
		)
			return;
		const role = request.thread.stage;
		const actor = { role, id: `${role}:${request.scope.projectId}` };
		const thread = {
			...request.thread,
			turns: [...request.thread.turns, { role, reason: reply.reason }],
		};
		if (
			reply.answers &&
			validAnswers(request.payload.questions, reply.answers)
		) {
			this.saveDecision({ ...request, thread });
			this.applyDecision(
				{
					requestId,
					version,
					scope: request.scope,
					decision: { action: "answer", answers: reply.answers },
				},
				actor,
				now,
				true,
			);
			return;
		}
		if (thread.origin.kind === "operator") {
			this.saveDecision({
				...request,
				thread,
				status: "cancelled",
				version: version + 1,
				reason: reply.reason,
			});
			this.event(
				now,
				request.scope,
				"manager.unanswered",
				"Manager could not answer the operator question",
			);
			return;
		}
		const stage =
			role === "project-manager" && reply.escalation
				? "first-mate"
				: "operator";
		this.saveDecision({
			...request,
			reason: reply.reason,
			assignee: stage === "operator" ? operatorId : stage,
			requester: actor,
			version: version + 1,
			thread: {
				...thread,
				stage,
				escalation: reply.escalation ?? thread.escalation,
			},
		});
		this.event(
			now,
			request.scope,
			"decision.routed",
			stage === "operator"
				? "Workflow clarification needs an operator answer"
				: "Clarification routed to First Mate",
		);
	}

	private retryEligible(job: FactoryJob): boolean {
		const task = this.linkedTask(job.key);
		return Boolean(
			job.closed &&
				job.state === "failed" &&
				(job.retryCount ?? 0) < (job.retryCeiling ?? 0) &&
				task?.state === "failed" &&
				!task.repoPlan,
		);
	}

	requestManagedRetry(
		key: RepoRunKey,
		version: number,
		role: ManagerRole,
		operatorId: string,
		reason: string,
		now: number,
	): void {
		const job = this.getJob(key);
		if (
			!job ||
			version !== job.version ||
			!this.retryEligible(job) ||
			this.decisions().some(
				(request) =>
					request.retryVersion === version && sameScope(request.scope, key),
			)
		)
			return;
		const request = this.insertDecision(
			{
				kind: "permission",
				payload: { operation: "add_one_retry", scope: { jobId: key.jobId } },
				requester: { role, id: `${role}:${key.projectId}` },
				assignee: operatorId,
				scope: key,
				reason,
				expiresAt: now + 86_400_000,
			},
			now,
		);
		this.saveDecision({ ...request, retryVersion: version });
	}

	private enqueueManagedRetry(
		request: DecisionRequest,
		job: FactoryJob | undefined,
		now: number,
	): void {
		if (
			!job ||
			job.version !== request.retryVersion ||
			!this.retryEligible(job) ||
			!job.options
		)
			throw new Error("Retry approval is no longer eligible");
		const task = this.linkedTask(job.key);
		if (!task) throw new Error("Retry task is not enrolled");
		const key = { ...job.key, jobId: randomUUID() };
		this.saveJob({
			key,
			options: job.options,
			title: job.title,
			configFingerprint: job.configFingerprint,
			runId: randomUUID(),
			version: 0,
			state: "queued",
			retryOf: job.key.jobId,
			retryCount: (job.retryCount ?? 0) + 1,
		});
		this.db.run("UPDATE task_jobs SET job=? WHERE job=? AND task=?", [
			key.jobId,
			job.key.jobId,
			task.id,
		]);
		this.syncTask(key, "queued", now);
		this.event(
			now,
			key,
			"retry.queued",
			"Operator approval queued one fresh attempt",
		);
	}

	getDecision(id: string): DecisionRequest | undefined {
		return decode(
			this.db
				.query<Body, [string]>("SELECT body FROM decisions WHERE id = ?")
				.get(id),
		);
	}
	decisions(): DecisionRequest[] {
		return this.db
			.query<Body, []>("SELECT body FROM decisions ORDER BY rowid")
			.all()
			.map((row) => JSON.parse(row.body));
	}
	private saveDecision(request: DecisionRequest): void {
		this.db.run("UPDATE decisions SET body=? WHERE id=?", [
			JSON.stringify(request),
			request.requestId,
		]);
	}
	resolveDecision(
		input: DecisionResolution,
		actor: AuthenticatedActor,
		now: number,
	): DecisionRequest {
		return this.applyDecision(input, actor, now, false);
	}
	resolveVerifiedLocalReview(
		input: DecisionResolution,
		actor: AuthenticatedActor,
		now: number,
		packetId: string,
	): DecisionRequest {
		return this.applyDecision(input, actor, now, false, packetId);
	}
	resolveVerifiedResourceDecision(
		input: DecisionResolution,
		actor: AuthenticatedActor,
		now: number,
	): DecisionRequest {
		return this.applyDecision(
			input,
			actor,
			now,
			false,
			undefined,
			input.requestId,
		);
	}
	private applyDecision(
		input: DecisionResolution,
		actor: AuthenticatedActor,
		now: number,
		routed: boolean,
		verifiedPacketId?: string,
		verifiedResourceRequest?: string,
	): DecisionRequest {
		return this.db
			.transaction(() => {
				const request = this.getDecision(input.requestId);
				if (
					!request ||
					(routed
						? request.kind !== "clarification" ||
							request.thread?.stage !== actor.role ||
							request.assignee !== actor.role
						: actor.role !== "operator" ||
							actor.id !== request.assignee ||
							Boolean(request.thread && request.thread.stage !== "operator")) ||
					!sameScope(input.scope, request.scope) ||
					now >= request.expiresAt
				)
					throw new Error("Decision scope, authority or expiry mismatch");
				if (request.kind === "agent_permission")
					throw new Error(
						"Agent permission requires explicit authenticated inbox confirmation",
					);
				const decision = input.decision;
				if (request.kind === "update_install" && decision.action === "approve")
					throw new Error(
						"Update requires an authenticated exact-install approval",
					);
				const designScope =
					request.kind === "permission" &&
					request.payload.operation === "design_signoff"
						? request.payload.scope
						: undefined;
				if (
					request.kind === "clarification"
						? decision?.action !== "answer" ||
							!validAnswers(request.payload.questions, decision.answers)
						: decision?.action === "revise"
							? !designScope ||
								typeof decision.feedback !== "string" ||
								!decision.feedback.trim() ||
								decision.feedback.length > 4096
							: decision?.action !== "approve" && decision?.action !== "deny"
				)
					throw new Error("Invalid decision transition");
				if (
					request.kind === "local_review" &&
					(verifiedPacketId !== request.payload.packetId ||
						!this.validLocalReview(request))
				)
					throw new Error("Stale or unverified local review packet");
				if (
					request.kind === "release" &&
					decision.action === "approve" &&
					!this.validReleaseDecision(request)
				)
					throw new Error("Stale release packet or scope");
				if (
					request.kind === "improvement" &&
					decision.action === "approve" &&
					!this.validImprovementDecision(request)
				)
					throw new Error("Stale improvement proposal or scope");
				const normalized: Decision =
					decision.action === "answer"
						? {
								action: decision.action,
								answers: Object.fromEntries(
									Object.entries(decision.answers).sort(([a], [b]) =>
										a.localeCompare(b),
									),
								),
							}
						: decision.action === "revise"
							? { action: "revise", feedback: decision.feedback.trim() }
							: { action: decision.action };
				if (
					request.status === "resolved" &&
					input.version === request.version - 1 &&
					JSON.stringify(request.resolution?.decision) ===
						JSON.stringify(normalized)
				)
					return request;
				if (request.status !== "pending" || request.version !== input.version)
					throw new Error("Stale decision version");
				const { projectId, taskId, repoId, jobId } = request.scope;
				const job =
					repoId && jobId
						? this.getJob({ projectId, taskId, repoId, jobId })
						: undefined;
				if (designScope) {
					if (
						!job ||
						job.state !== "waiting" ||
						job.requestId !== request.requestId ||
						!job.preview ||
						!sameDesign(designScope, job.preview.scope) ||
						normalized.action === "answer"
					)
						throw new Error(
							"Stale design decision; exact preview is not awaiting review",
						);
					if (normalized.action === "deny")
						this.finish(job, { status: "cancelled" }, now, request.assignee);
					else {
						this.saveJob({
							...job,
							state: "queued",
							preview: undefined,
							designResponse:
								normalized.action === "revise"
									? { ...designScope, ...normalized }
									: { ...designScope, action: "approve" },
						});
						this.syncTask(job.key, "queued", now);
					}
				} else if (job && request.checkpointId) {
					if (
						job.state !== "waiting" ||
						job.requestId !== request.requestId ||
						normalized.action !== "answer" ||
						!("answers" in normalized) ||
						!normalized.answers
					)
						throw new Error("Decision does not match the waiting job");
					const response = {
						key: job.key,
						runId: job.runId,
						checkpointId: request.checkpointId,
						phase: job.checkpointPhase,
						answers: normalized.answers,
					};
					this.saveJob({
						...job,
						state: "queued",
						response,
						answerHistory: [...(job.answerHistory ?? []), response],
					});
					this.syncTask(job.key, "queued", now);
				}
				const result: DecisionRequest = {
					...request,
					status: "resolved",
					version: request.version + 1,
					resolution: { actor, decision: normalized },
				};
				this.saveDecision(result);
				if (request.kind === "improvement" && normalized.action === "approve")
					this.enqueueImprovementTask(result, now);
				if (
					result.kind === "canary" &&
					normalized.action === "approve" &&
					this.resourceDecision(result.requestId)
				) {
					if (verifiedResourceRequest !== result.requestId)
						throw new Error(
							"Resource decision requires local revision verification",
						);
					this.useLocalResourceGrant(result, now);
				}
				if (
					request.kind === "permission" &&
					request.payload.operation === "add_one_retry" &&
					request.retryVersion !== undefined &&
					normalized.action === "approve"
				)
					this.enqueueManagedRetry(request, job, now);
				this.event(
					now,
					request.scope,
					"decision.resolved",
					"Decision recorded",
				);
				return result;
			})
			.immediate();
	}
	/** Atomically materialise an approved proposal as an ordinary factory task. */
	private enqueueImprovementTask(request: DecisionRequest, now: number): Task {
		if (
			request.kind !== "improvement" ||
			request.resolution?.decision.action !== "approve"
		)
			throw new Error("Current improvement approval is required");
		const proposal = this.getImprovementProposal(request.payload.proposalId);
		if (!proposal || !this.validImprovementDecision(request))
			throw new Error("Improvement proposal is stale");
		const source = {
			kind: "improvement" as const,
			externalId: `${proposal.proposalId}@${proposal.version}`,
		};
		const existing = this.db
			.query<Body, [string, string, string]>(
				"SELECT body FROM tasks WHERE project=? AND source_kind=? AND source_external=?",
			)
			.get(proposal.projectId, source.kind, source.externalId);
		if (existing) return JSON.parse(existing.body) as Task;
		const task: Task = {
			id: randomUUID(),
			projectId: proposal.projectId,
			title: `Improvement: ${proposal.targetResource}`,
			request: `Implement approved change to ${proposal.targetResource}. Observation: ${proposal.observedPattern}. Measure: ${proposal.measure}. Risk: ${proposal.risk}. Rollback: ${proposal.rollbackStrategy}.`,
			source,
			state: "queued",
			createdAt: now,
			version: 0,
			charterVersion: 0,
			improvement: {
				proposalId: proposal.proposalId,
				version: proposal.version,
				targetResource: proposal.targetResource,
			},
		};
		this.saveTask(task);
		this.event(
			now,
			{ projectId: task.projectId, taskId: task.id },
			"improvement.enqueued",
			"Approved improvement task queued",
		);
		return task;
	}
	enqueueApprovedImprovement(requestId: string): Task {
		const request = this.getDecision(requestId);
		if (
			!request ||
			request.kind !== "improvement" ||
			request.resolution?.decision.action !== "approve"
		)
			throw new Error("Current improvement approval is required");
		const proposal = this.getImprovementProposal(request.payload.proposalId);
		const task =
			proposal &&
			this.tasks().find(
				(entry) =>
					entry.source.kind === "improvement" &&
					entry.source.externalId ===
						`${proposal.proposalId}@${proposal.version}`,
			);
		if (!task) throw new Error("Approved improvement task is unavailable");
		return task;
	}
}
