import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { RUNS_DIR } from "../one-for-all/constants.js";
import {
	type AuthenticatedActor,
	type DecisionInput,
	type DecisionRequest,
	type DecisionResolution,
	type DecisionScope,
	type FactoryEvent,
	type FactoryJob,
	type JobLease,
	type Liveness,
	type ProcessIdentity,
	type RepoRunKey,
	type Task,
	type TaskState,
	type WorkerOutcome,
	type WorktreeLease,
	sameScope,
	validAnswers,
	validQuestions,
} from "./contracts.js";

export const FACTORY_SCHEMA = 4;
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
		job.configFingerprint === spec.configFingerprint
	);
}

export const JOB_ARTIFACTS = [
	"invocation.json",
	"result.json",
	"result.tmp",
	"worker.log",
] as const;
export const ENGINE_ARTIFACTS = [
	"state.json",
	"state.tmp",
	"activity.jsonl",
	"planner.jsonl",
	"build.jsonl",
	"test.jsonl",
	"get-docs.jsonl",
] as const;
export type ArtifactHold = "pin" | "recovery" | "decision-evidence";
export type ArtifactLocator =
	| {
			kind: "job";
			attempt: number;
			relativePath: (typeof JOB_ARTIFACTS)[number];
	  }
	| { kind: "engine"; relativePath: (typeof ENGINE_ARTIFACTS)[number] };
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
	private constructor(
		readonly stateDir: string,
		private readonly db: Database,
	) {}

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
			}).immediate();
			return new FactoryStore(dir, db);
		} catch (error) {
			db.close();
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}
	private event(
		timestamp: number,
		scope: DecisionScope,
		type: string,
		summary: string,
	): void {
		this.db.run(
			"INSERT INTO events(timestamp,scope,type,summary) VALUES (?,?,?,?)",
			[timestamp, JSON.stringify(scope), type, summary],
		);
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
	dispatchableJobs(): FactoryJob[] {
		return this.db
			.query<Body, []>(`SELECT jobs.body FROM jobs
		 LEFT JOIN task_jobs ON task_jobs.job=jobs.id LEFT JOIN tasks ON tasks.id=task_jobs.task
		 WHERE jobs.state='queued' AND (task_jobs.task IS NULL OR tasks.state='running') ORDER BY jobs.rowid`)
			.all()
			.map((row) => JSON.parse(row.body));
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
	/** Recheck admissions that survived shutdown before the worker obtained a lease. */
	revalidateTaskAdmissions(
		prepareJob: (task: Task) => TaskJobSpec | null,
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
					const job: FactoryJob = JSON.parse(row.job);
					const spec = prepareJob(task);
					if (spec && matchesEnrollment(job, task, spec)) continue;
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
				if (!task || task.state !== "queued") return null;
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
				if (prepareJob) {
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
							"No current charter and matching PBT worker enrollment; inspect configuration",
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
						this.db.run("INSERT INTO task_jobs VALUES (?,?)", [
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
				this.event(
					now,
					{ projectId: task.projectId, taskId: task.id },
					"task.reserved",
					"Task execution slot reserved",
				);
				return reserved;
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
	reserveJob(
		key: RepoRunKey,
		now: number,
		owner?: ProcessIdentity,
		capacity = 1,
	): JobLease | null {
		return this.db
			.transaction(() => {
				if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 100)
					throw new Error("Invalid worker capacity");
				const running = this.jobs("running");
				if (
					running.length >= capacity ||
					running.some((job) => job.key.projectId === key.projectId)
				)
					return null;
				// An answered job must be readmitted by the project scheduler.
				const parent = this.linkedTask(key);
				if (parent && parent.state !== "running") return null;
				const job = this.getJob(key) ?? {
					key,
					runId: randomUUID(),
					state: "queued",
					version: 0,
				};
				if (job.state !== "queued") return null;
				const lease = { key, runId: job.runId, version: job.version + 1 };
				this.saveJob({
					...job,
					...lease,
					state: "running",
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
	): boolean {
		if (liveness !== "dead") return false;
		return this.db
			.transaction(() => {
				const job = this.getJob(key);
				if (!job || job.state !== "running" || job.version !== version)
					return false;
				if (outcome || job.cancelRequested)
					this.finish(job, outcome ?? { status: "cancelled" }, now, assignee);
				else {
					this.saveJob({ ...job, state: "blocked" });
					this.syncTask(key, "blocked", now);
					this.event(
						now,
						key,
						"job.blocked",
						"Interrupted work needs operator inspection",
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
	): void {
		if (job.cancelRequested) outcome = { status: "cancelled" };
		if (outcome.status === "paused") {
			const request = this.insertDecision(
				{
					...outcome.request,
					checkpointId: outcome.checkpointId,
					scope: job.key,
					requester: { role: "coordinator", id: "factory" },
					assignee,
					reason: "Workflow clarification",
					expiresAt: now + 30 * 86_400_000,
				},
				now,
			);
			if (request.status !== "pending")
				throw new Error("Checkpoint already settled");
			this.saveJob({
				...job,
				state: "waiting",
				requestId: request.requestId,
				response: undefined,
			});
			this.syncTask(job.key, "waiting", now);
			this.event(
				now,
				job.key,
				"job.waiting",
				"Worker paused for clarification",
			);
		} else {
			this.saveJob({
				...job,
				state: outcome.status,
				terminalAt: now,
				closed: true,
				response: undefined,
			});
			this.syncTask(job.key, outcome.status, now);
			this.event(
				now,
				job.key,
				`job.${outcome.status}`,
				"Worker reached a terminal state",
			);
		}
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
			locator.kind === "engine" &&
			ENGINE_ARTIFACTS.includes(locator.relativePath) &&
			job.workspace &&
			job.workspace.path === resolve(job.workspace.path) &&
			job.workspace.branch === `factory/${job.key.jobId}`
		) {
			return join(job.workspace.path, RUNS_DIR, job.runId);
		}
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
	private getArtifact(id: number): FactoryArtifact | undefined {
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
				: input.kind !== "permission" ||
					(input.payload.operation === "dependency-access"
						? !/^[a-z0-9.-]{1,253}$/.test(input.payload.scope.registry)
						: input.payload.operation !== "add_one_retry" ||
							!input.scope.jobId ||
							input.payload.scope.jobId !== input.scope.jobId)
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
	openDecision(input: DecisionInput): DecisionRequest {
		return this.db
			.transaction(() => this.insertDecision(input, Date.now()))
			.immediate();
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
		return this.db
			.transaction(() => {
				const request = this.getDecision(input.requestId);
				if (
					!request ||
					actor.role !== "operator" ||
					actor.id !== request.assignee ||
					!sameScope(input.scope, request.scope) ||
					now >= request.expiresAt
				)
					throw new Error("Decision scope, authority or expiry mismatch");
				const decision = input.decision;
				if (
					request.kind === "clarification"
						? decision?.action !== "answer" ||
							!validAnswers(request.payload.questions, decision.answers)
						: decision?.action !== "approve" && decision?.action !== "deny"
				)
					throw new Error("Invalid decision transition");
				const normalized =
					decision.action === "answer"
						? {
								action: decision.action,
								answers: Object.fromEntries(
									Object.entries(decision.answers).sort(([a], [b]) =>
										a.localeCompare(b),
									),
								),
							}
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
				if (job && request.checkpointId) {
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
}
