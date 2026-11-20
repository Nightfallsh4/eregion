import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Decision,
	type EnrolledRepo,
	type FactoryJob,
	type DecisionScope,
	type RepoRunKey,
	sameScope,
	type WorkerInvocation,
	type WorkerOutcome,
	validQuestions,
} from "./contracts.js";
import { readBoundedJson, record } from "./files.js";
import {
	DEFAULT_RETENTION,
	indexJobArtifacts,
	sweepRetention,
} from "./retention.js";
import {
	BoundaryRejectedError,
	coordinatorIdentity,
	type LinuxSandboxProfile,
	processLiveness,
	WorkerSandbox,
} from "./sandbox.js";
import { assertPrivate, FactoryStore } from "./store.js";
import {
	loadProjectRegistry,
	type ProjectRegistry,
	SourceRegistry,
} from "./projects.js";
import { createTaskService, sourceRoutingDigest } from "./tasks.js";
import { startIngress } from "./ingress.js";
import {
	defaultTriage,
	isDesignWorkflow,
	isFactoryWorkflow,
	isReviewWorkflow,
	selectFactoryWorkflow,
} from "./workflow-policy.js";
import { ManagerService } from "./managers.js";
import { isCommitSha } from "./forge.js";
import { REVIEW_BUNDLE } from "./reviewer-candidate.js";
import { startDashboard } from "./http.js";
import { createFactoryDashboard } from "./dashboard.js";
import { resolveOperatorDecision } from "./decision-service.js";
import { createScheduler } from "./scheduler.js";
import type { ForgeTarget } from "./forge.js";
import { GitHubForge, type GitHubTokens } from "./github.js";
import { ReleaseService } from "./release.js";
import {
	createImprovementService,
	DEFAULT_IMPROVEMENT_REVIEW_INTERVAL_MS,
	type ImprovementServiceOptions,
} from "./improvement.js";
import { parsePinnedQuality, readWorkerCheckpoint } from "./worker.js";
import {
	safeComponent,
	safeMountPath,
	WorktreeProvisioner,
} from "./worktrees.js";

export interface FactoryConfig {
	stateDir: string;
	operatorId: string;
	repo: EnrolledRepo;
	/** If configured, overrides the legacy single enrollment. */
	repos?: EnrolledRepo[];
	sandbox: LinuxSandboxProfile;
	model?: string;
	projectRegistry?: ProjectRegistry;
	dashboard?: { secret: string; port: number };
	ingress?: { sources: SourceRegistry; port: number };
	release?: { targets: ForgeTarget[]; credentialsFile: string };
	/** Operator-owned allow-list; the improvement agent cannot alter it. */
	improvement?: { allowedResources: ReadonlyMap<string, readonly string[]> };
}
function text(value: unknown, label: string, max: number): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > max ||
		value.includes("\0")
	)
		throw new Error(`Invalid ${label}`);
	return value;
}
function component(value: unknown): string {
	if (typeof value !== "string" || !safeComponent(value))
		throw new Error("Invalid factory identifier");
	return value;
}
function privateJson(path: string): Record<string, unknown> {
	const absolute = resolve(path);
	assertPrivate(absolute, "file");
	return record(readBoundedJson(absolute, 512 * 1024));
}
function enrollment(value: unknown): EnrolledRepo {
	const repo = record(value);
	if (repo.worktrunkPolicy !== "hooks-disabled")
		throw new Error("Invalid Worktrunk policy");
	return {
		projectId: component(repo.projectId),
		repoId: component(repo.repoId),
		clonePath: safeMountPath(text(repo.clonePath, "clone path", 4096)),
		workspaceRoot: safeMountPath(
			text(repo.workspaceRoot, "workspace root", 4096),
		),
		baseRef: text(repo.baseRef, "base ref", 1024),
		qualityProfile: parsePinnedQuality(repo.qualityProfile),
		worktrunkPolicy: "hooks-disabled",
	};
}

function releaseEnrollment(
	value: unknown,
	config: FactoryConfig,
): NonNullable<FactoryConfig["release"]> {
	const input = record(value);
	const credentialsFile = safeMountPath(
		text(input.credentialsFile, "release credentials path", 4096),
	);
	const repos = config.repos ?? [config.repo];
	const workerRoots = [
		config.stateDir,
		...repos.flatMap(({ clonePath, workspaceRoot }) => [
			clonePath,
			workspaceRoot,
		]),
	];
	if (
		!config.projectRegistry ||
		!config.dashboard ||
		workerRoots.some(
			(root) =>
				credentialsFile === root || credentialsFile.startsWith(`${root}/`),
		) ||
		!Array.isArray(input.targets) ||
		input.targets.length < 1 ||
		input.targets.length > 100
	)
		throw new Error(
			"Release requires an owner charter, dashboard and credentials outside worker roots",
		);
	assertPrivate(credentialsFile, "file");
	const targets = input.targets.map((value: unknown): ForgeTarget => {
		const target = record(value);
		const projectId = component(target.projectId);
		const repoId = component(target.repoId);
		const repo = repos.find(
			(repo) => repo.projectId === projectId && repo.repoId === repoId,
		);
		const charter = config.projectRegistry?.project(projectId);
		const deployments = target.deployments ?? [];
		const { publishDrafts = false, merge = false } = target;
		if (
			!repo ||
			!charter?.repos.some(({ id }) => id === repoId) ||
			typeof publishDrafts !== "boolean" ||
			typeof merge !== "boolean" ||
			!Array.isArray(deployments) ||
			deployments.length > 20 ||
			(publishDrafts && !charter.actions.includes("publish-draft")) ||
			(merge && !charter.actions.includes("merge")) ||
			(deployments.length && !charter.actions.includes("deploy"))
		)
			throw new Error(
				"Release target exceeds its project charter or worker enrollment",
			);
		return {
			projectId,
			repoId,
			owner: text(target.owner, "GitHub owner", 100),
			repository: text(target.repository, "GitHub repository", 100),
			baseRef: text(target.baseRef, "release base ref", 256),
			publishDrafts,
			merge,
			deployments: deployments.map((item: unknown) => {
				const entry = record(item);
				return {
					environment: text(entry.environment, "deployment environment", 100),
					workflow: text(entry.workflow, "deployment workflow", 100),
					ref: text(entry.ref, "deployment workflow branch", 200),
					workflowRefSha: text(
						entry.workflowRefSha,
						"deployment workflow SHA",
						64,
					),
				};
			}),
		};
	});
	return { targets, credentialsFile };
}

export function loadFactoryConfig(path: string): FactoryConfig {
	const input = privateJson(path);
	const sandbox = record(input.sandbox);
	const projectRegistry =
		input.projects === undefined && input.intent === undefined
			? undefined
			: loadProjectRegistry(path);
	let repos: EnrolledRepo[] | undefined;
	if (input.repos !== undefined) {
		if (
			input.repo !== undefined ||
			!projectRegistry ||
			!Array.isArray(input.repos) ||
			!input.repos.length ||
			input.repos.length > 100
		)
			throw new Error(
				"Portfolio repos require a project registry and replace the single repo setting",
			);
		repos = input.repos.map(enrollment);
	}
	const config: FactoryConfig = {
		stateDir: safeMountPath(
			text(
				input.stateDir ?? join(homedir(), ".local/state/eregion-factory"),
				"state directory",
				4096,
			),
		),
		operatorId: component(input.operatorId),
		repo: repos?.[0] ?? enrollment(input.repo),
		repos,
		sandbox: {
			runner: safeMountPath(text(sandbox.runner, "runner path", 4096)),
			image: text(sandbox.image, "image ID", 71),
		},
		model:
			input.model === undefined
				? undefined
				: text(input.model, "pinned provider/model", 512),
		projectRegistry,
		dashboard:
			input.dashboard === undefined
				? undefined
				: (() => {
						const dashboard = record(input.dashboard);
						const port = dashboard.port === undefined ? 4318 : dashboard.port;
						if (
							typeof port !== "number" ||
							!Number.isSafeInteger(port) ||
							port < 0 ||
							port > 65535
						)
							throw new Error("Invalid dashboard port");
						return {
							secret: text(dashboard.secret, "dashboard secret", 1024),
							port,
						};
					})(),
	};
	if (
		!/^sha256:[a-f0-9]{64}$/.test(config.sandbox.image) ||
		(config.model && !/^[a-zA-Z0-9_.-]+\/[^\s]+$/.test(config.model))
	)
		throw new Error("Invalid Worktrunk or sandbox policy");
	const enrolled = config.repos ?? [config.repo];
	const identities = new Set<string>();
	for (const repo of enrolled) {
		const key = JSON.stringify([repo.projectId, repo.repoId]);
		const charter = projectRegistry?.project(repo.projectId);
		if (
			identities.has(key) ||
			(projectRegistry && !charter?.repos.some(({ id }) => id === repo.repoId))
		)
			throw new Error(
				"Duplicate worker enrollment or repository outside its project charter",
			);
		identities.add(key);
	}
	const dirs = [
		config.stateDir,
		...enrolled.flatMap(({ clonePath, workspaceRoot }) => [
			clonePath,
			workspaceRoot,
		]),
	];
	if (
		dirs.some((dir, i) =>
			dirs.some(
				(other, j) => i !== j && (dir === other || dir.startsWith(`${other}/`)),
			),
		)
	)
		throw new Error("Factory state, clone and workspaces must be separate");
	for (const repo of enrolled) {
		assertPrivate(repo.clonePath, "directory");
		assertPrivate(repo.workspaceRoot, "directory");
	}
	if (input.ingress !== undefined) {
		const { sources: entries, port = 4319 } = record(input.ingress);
		if (
			!projectRegistry ||
			typeof port !== "number" ||
			!Number.isSafeInteger(port) ||
			port < 0 ||
			port > 65535 ||
			(port !== 0 && port === config.dashboard?.port)
		)
			throw new Error(
				"Ingress requires a charter and a separate loopback port",
			);
		if (
			dirs.some(
				(root) =>
					resolve(path) === root || resolve(path).startsWith(`${root}/`),
			)
		)
			throw new Error("Ingress config must be outside worker and state roots");
		const sources = new SourceRegistry(projectRegistry, entries);
		if (
			sources
				.bindings()
				.some(
					({ projectId, repoId }) =>
						!identities.has(JSON.stringify([projectId, repoId])),
				)
		)
			throw new Error("Intake source repository is not enrolled for execution");
		config.ingress = { sources, port };
	}
	if (input.release !== undefined)
		config.release = releaseEnrollment(input.release, config);
	if (input.improvement !== undefined)
		config.improvement = improvementEnrollment(input.improvement, config);
	return config;
}

function improvementEnrollment(
	value: unknown,
	config: FactoryConfig,
): NonNullable<FactoryConfig["improvement"]> {
	if (!config.projectRegistry || !config.dashboard)
		throw new Error(
			"Improvement review requires a charter and authenticated dashboard",
		);
	const resources = record(record(value).resources);
	const allowedResources = new Map<string, readonly string[]>();
	for (const [projectId, value] of Object.entries(resources)) {
		if (
			!config.projectRegistry.project(projectId) ||
			!Array.isArray(value) ||
			value.length < 1 ||
			value.length > 100 ||
			value.some(
				(resource) =>
					typeof resource !== "string" ||
					!/^(?:prompts|workflows)\/[a-zA-Z0-9_./-]{1,240}$/.test(resource),
			)
		)
			throw new Error("Invalid improvement resource allow-list");
		allowedResources.set(projectId, [...new Set(value)]);
	}
	if (!allowedResources.size)
		throw new Error("Improvement review needs an allow-list");
	return { allowedResources };
}

function allowsScope(config: FactoryConfig, scope: DecisionScope): boolean {
	if (!scope.repoId && config.projectRegistry)
		return Boolean(config.projectRegistry.project(scope.projectId));
	return (config.repos ?? [config.repo]).some(
		(repo) =>
			repo.projectId === scope.projectId &&
			(!scope.repoId || repo.repoId === scope.repoId),
	);
}

function fingerprint(config: FactoryConfig): string {
	// Quality and model are stored directly on the job; changes to isolation or
	// enrollment cannot silently move an existing job into another context.
	const {
		projectId,
		repoId,
		clonePath,
		workspaceRoot,
		baseRef,
		worktrunkPolicy,
	} = config.repo;
	return createHash("sha256")
		.update(
			JSON.stringify([
				config.operatorId,
				projectId,
				repoId,
				clonePath,
				workspaceRoot,
				baseRef,
				worktrunkPolicy,
				config.sandbox.runner,
				config.sandbox.image,
			]),
		)
		.digest("hex");
}
function invocationFor(
	job: FactoryJob | undefined,
): WorkerInvocation | undefined {
	return job?.workspace && job.options
		? {
				key: job.key,
				runId: job.runId,
				workspace: job.workspace,
				options: job.options,
				response: job.response,
				priorResponses: job.response
					? job.answerHistory?.slice(0, -1)
					: job.answerHistory,
				designResponse: job.designResponse,
			}
		: undefined;
}
function recoverOutcome(
	input: WorkerInvocation,
	version: number,
	exitCode: number | undefined,
	attempt: string,
): WorkerOutcome | null {
	const checkpoint = readWorkerCheckpoint(input, version);
	if (checkpoint) return checkpoint;
	if (exitCode !== 0) return null;
	try {
		const result = record(
			readBoundedJson(join(attempt, "result.json"), 512 * 1024),
		);
		if (
			result.version !== version ||
			result.runId !== input.runId ||
			!sameScope(result.key as RepoRunKey, input.key)
		)
			return null;
		const outcome = record(result.outcome);
		if (outcome.status === "completed") {
			const review =
				input.options.workflow && isReviewWorkflow(input.options.workflow);
			if (review)
				return isCommitSha(outcome.reviewCommitSha)
					? { status: "completed", reviewCommitSha: outcome.reviewCommitSha }
					: null;
			return { status: "completed" };
		}
		return outcome.status === "failed" || outcome.status === "cancelled"
			? { status: outcome.status }
			: null;
	} catch {
		return null;
	}
}

type Provisioner = Pick<WorktreeProvisioner, "resolveBase" | "ensureWorktree"> &
	Partial<Pick<WorktreeProvisioner, "acceptReviewerCandidate">>;
type Sandbox = Pick<
	WorkerSandbox,
	"identity" | "verify" | "launch" | "liveness" | "exitCode" | "cancel"
>;
interface CoordinatorOptions {
	ownerLiveness?: typeof processLiveness;
	readOutcome?: typeof recoverOutcome;
	now?: () => number;
	capacity?: number;
}

interface FactoryRuntimeOptions {
	signal?: AbortSignal;
	worktrees?: Provisioner & Pick<WorktreeProvisioner, "validate">;
	createSandbox?: (repo: EnrolledRepo, store: FactoryStore) => Sandbox;
	/** Injected coordinator integration; its context is redacted by ImprovementService. */
	improvementProvider?: ImprovementServiceOptions["provider"];
}

export class FactoryCoordinator {
	private readonly owner = coordinatorIdentity();
	private readonly launched = new Set<string>();
	private ticking = false;
	constructor(
		private readonly store: FactoryStore,
		private readonly config: FactoryConfig,
		private readonly worktrees: Provisioner = new WorktreeProvisioner(),
		private readonly sandbox: Sandbox = new WorkerSandbox(
			config.sandbox,
			config.repo,
			store.stateDir,
		),
		private readonly options: CoordinatorOptions = {},
	) {}

	async tick(): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;
		try {
			await this.advance();
		} finally {
			this.ticking = false;
		}
	}
	private async advance(): Promise<void> {
		const now = (this.options.now ?? Date.now)();
		const configFingerprint = fingerprint(this.config);
		const ownsJob = (job: FactoryJob) =>
			job.configFingerprint === configFingerprint &&
			job.key.projectId === this.config.repo.projectId &&
			job.key.repoId === this.config.repo.repoId;
		const running = this.store.jobs("running").find(ownsJob);
		if (running) {
			const worker = running.workerId;
			const ownerLiveness = (this.options.ownerLiveness ?? processLiveness)(
				running.owner,
			);
			if ((!worker || !this.launched.has(worker)) && ownerLiveness !== "dead")
				return;
			if (!worker) {
				// Provisioning might have crossed an external boundary. Never retry an
				// unconfirmed invocation, including when its CLI child could still live.
				this.store.reconcileJob(
					running.key,
					running.version,
					"dead",
					null,
					now,
					this.config.operatorId,
				);
			} else {
				if (worker !== this.sandbox.identity(running)) return;
				const live = await this.sandbox.liveness(worker);
				if (live === "live" && running.cancelRequested)
					await this.sandbox.cancel(worker);
				if (live !== "dead") return;
				let input = invocationFor(running);
				if (input && !running.cancelRequested) {
					try {
						await this.worktrees.ensureWorktree(
							running.key,
							this.config.repo,
							input.workspace.baseSha,
							input.workspace,
						);
					} catch {
						input = undefined;
					}
				}
				const exit = await this.sandbox.exitCode(worker);
				if (exit === undefined) return;
				const attempt = join(
					this.store.stateDir,
					"jobs",
					running.key.jobId,
					String(running.version),
				);
				let outcome =
					input && !running.cancelRequested
						? (this.options.readOutcome ?? recoverOutcome)(
								input,
								running.version,
								exit,
								attempt,
							)
						: null;
				if (
					outcome?.status === "paused" &&
					((outcome.request.kind === "clarification" &&
						!validQuestions(outcome.request.payload.questions)) ||
						outcome.checkpointId === running.response?.checkpointId)
				)
					outcome = null;
				if (
					outcome?.status === "completed" &&
					running.options?.workflow &&
					isReviewWorkflow(running.options.workflow)
				) {
					try {
						if (
							!input ||
							!outcome.reviewCommitSha ||
							!this.worktrees.acceptReviewerCandidate
						)
							throw new Error("Missing independent candidate verification");
						await this.worktrees.acceptReviewerCandidate(
							running.key,
							this.config.repo,
							input.workspace,
							join(attempt, REVIEW_BUNDLE),
							outcome.reviewCommitSha,
						);
					} catch {
						outcome = { status: "failed" };
					}
				}
				try {
					this.store.reconcileJob(
						running.key,
						running.version,
						"dead",
						outcome,
						now,
						this.config.operatorId,
					);
				} catch (error) {
					if (outcome?.status !== "paused") throw error;
					this.store.reconcileJob(
						running.key,
						running.version,
						"dead",
						null,
						now,
						this.config.operatorId,
					);
				}
				this.launched.delete(worker);
				indexJobArtifacts(
					this.store,
					running.key,
					Boolean(input) && !running.cancelRequested,
				);
			}
		}
		const job = this.store.dispatchableJobs().find(ownsJob);
		if (!job) return;
		try {
			await this.sandbox.verify();
		} catch (error) {
			this.store.blockUnstartedJob(job.key, now);
			throw error;
		}
		const lease = this.store.reserveJob(
			job.key,
			now,
			this.owner,
			this.options.capacity,
		);
		if (!lease) return;
		let worker: string | undefined;
		try {
			const current = this.store.getJob(lease.key);
			if (!current) throw new Error("Reserved job is missing");
			const base =
				current.baseSha ?? (await this.worktrees.resolveBase(this.config.repo));
			this.store.pinBase(lease, base);
			const workspace = await this.worktrees.ensureWorktree(
				lease.key,
				this.config.repo,
				base,
				current.workspace,
			);
			this.store.setWorkspace(lease, workspace);
			const input = invocationFor(this.store.getJob(lease.key));
			if (!input) throw new Error("Job invocation has not been pinned");
			const identity = this.sandbox.identity(lease);
			this.store.setWorker(lease, identity);
			worker = identity;
			this.launched.add(identity);
			const process = await this.sandbox.launch(
				workspace,
				input,
				lease.version,
			);
			if (process.identity !== identity)
				throw new Error("Worker identity mismatch");
		} catch (error) {
			if (!worker || error instanceof BoundaryRejectedError) {
				if (worker) this.launched.delete(worker);
				this.store.reconcileJob(
					lease.key,
					lease.version,
					"dead",
					null,
					now,
					this.config.operatorId,
				);
			}
			// After an attempted `start`, even an error could leave a live worker.
			throw error;
		}
	}
}

const routes: Record<string, string[]> = {
	serve: [],
	submit: ["project", "title", "request"],
	status: [],
	cancel: ["task"],
	resolve: ["request", "version", "decision"],
};
export async function runFactoryCli(
	argv: string[],
	output: (line: string) => void = console.log,
	runtime: FactoryRuntimeOptions = {},
): Promise<void> {
	const [route, ...args] = argv[0] === "--" ? argv.slice(1) : argv;
	if (!Object.hasOwn(routes, route))
		throw new Error(
			"Usage: factory <serve|submit|status|cancel|resolve> [--config FILE]",
		);
	const flags = new Map<string, string>();
	for (let index = 0; index < args.length; index += 2) {
		const name = args[index].slice(2);
		if (
			!args[index].startsWith("--") ||
			args[index + 1] === undefined ||
			flags.has(name) ||
			(name !== "config" &&
				!routes[route].includes(name) &&
				!(route === "submit" && ["source", "workflow"].includes(name)))
		)
			throw new Error("Invalid factory arguments");
		flags.set(name, args[index + 1]);
	}
	for (const required of routes[route])
		if (!flags.has(required)) throw new Error(`Missing --${required}`);
	const config = loadFactoryConfig(
		flags.get("config") ??
			process.env.EREGION_FACTORY_CONFIG ??
			join(homedir(), ".config/eregion-factory/config.json"),
	);
	const store = FactoryStore.open(config.stateDir);
	try {
		const actor = { id: config.operatorId, role: "operator" } as const;
		const now = Date.now();
		switch (route) {
			case "submit": {
				const project = flags.get("project") ?? "";
				const title = text(flags.get("title"), "title", 256);
				const request = text(flags.get("request"), "request", 24_000);
				const workflow = flags.get("workflow");
				if (
					workflow !== undefined &&
					(!config.projectRegistry || !isFactoryWorkflow(workflow))
				)
					throw new Error("Invalid portfolio workflow");
				if (config.projectRegistry) {
					const task = createTaskService({
						store,
						registry: config.projectRegistry,
					}).submitTask({
						projectId: project,
						title,
						request,
						workflow: isFactoryWorkflow(workflow) ? workflow : undefined,
						source: {
							kind: "cli",
							externalId:
								flags.get("source") ??
								createHash("sha256")
									.update(
										workflow
											? `${project}\0${title}\0${request}\0${workflow}`
											: `${project}\0${title}\0${request}`,
									)
									.digest("hex"),
						},
					});
					output(
						JSON.stringify({ taskId: task.id, projectId: task.projectId }),
					);
					break;
				}
				if (project !== config.repo.projectId)
					throw new Error("Project is not enrolled");
				const key: RepoRunKey = {
					projectId: config.repo.projectId,
					repoId: config.repo.repoId,
					taskId: randomUUID(),
					jobId: randomUUID(),
				};
				store.submitJob(
					key,
					text(flags.get("title"), "title", 256),
					{
						request: text(flags.get("request"), "request", 24_000),
						qualityProfile: config.repo.qualityProfile,
						model: config.model,
					},
					fingerprint(config),
					now,
				);
				output(JSON.stringify(key));
				break;
			}
			case "status":
				output(
					JSON.stringify(
						store
							.jobs()
							.filter((job) => allowsScope(config, job.key))
							.map((job) => {
								const request =
									job.state === "waiting" && job.requestId
										? store.getDecision(job.requestId)
										: undefined;
								return {
									...job.key,
									title: job.title,
									state: job.state,
									cancelRequested: job.cancelRequested,
									workerId: job.state === "running" ? job.workerId : undefined,
									runId: job.runId,
									retention: store.artifactTotals(job.key.jobId),
									...(request
										? {
												request: {
													requestId: request.requestId,
													kind: request.kind,
													status: request.status,
													version: request.version,
													expiresAt: request.expiresAt,
													payload: request.payload,
												},
											}
										: {}),
								};
							}),
						null,
						2,
					),
				);
				break;
			case "cancel": {
				const job = store
					.jobs()
					.find(
						(job) =>
							allowsScope(config, job.key) &&
							job.key.taskId === flags.get("task"),
					);
				if (job) store.cancelJob(job.key, now);
				else {
					const task = store.getTask(flags.get("task") ?? "");
					if (
						!task ||
						!allowsScope(config, {
							projectId: task.projectId,
							taskId: task.id,
						}) ||
						!store.cancelUnstartedTask(task.id, now)
					)
						throw new Error("Unknown or already started task");
				}
				break;
			}
			case "resolve": {
				const version = flags.get("version") ?? "";
				if (!/^[1-9][0-9]*$/.test(version))
					throw new Error("Invalid displayed version");
				const decision = privateJson(flags.get("decision") ?? "") as Decision;
				const resolved = resolveOperatorDecision(
					store,
					flags.get("request") ?? "",
					Number(version),
					decision,
					actor,
					(scope) => allowsScope(config, scope),
					now,
				);
				output(
					JSON.stringify({
						requestId: resolved.requestId,
						status: resolved.status,
						version: resolved.version,
					}),
				);
				break;
			}
			case "serve":
				await serve(config, store, output, runtime);
				break;
		}
	} finally {
		store.close();
	}
}

async function serve(
	config: FactoryConfig,
	store: FactoryStore,
	output: (line: string) => void,
	runtime: FactoryRuntimeOptions,
): Promise<void> {
	const worktrees = runtime.worktrees ?? new WorktreeProvisioner();
	const capacity = config.projectRegistry ? 2 : 1;
	const workers = (config.repos ?? [config.repo]).map((repo) => {
		const workerConfig = { ...config, repo };
		const sandbox =
			runtime.createSandbox?.(repo, store) ??
			new WorkerSandbox(config.sandbox, repo, store.stateDir);
		return {
			repo,
			fingerprint: fingerprint(workerConfig),
			sandbox,
			service: new FactoryCoordinator(store, workerConfig, worktrees, sandbox, {
				capacity,
			}),
		};
	});
	await Promise.all(workers.map(({ sandbox }) => sandbox.verify()));
	const registry = config.projectRegistry;
	const tasks = registry && createTaskService({ store, registry });
	const managers =
		registry &&
		new ManagerService({
			store,
			registry,
			provider: async (context) =>
				context.project
					? defaultTriage(context.task, context.project)
					: { kind: "block", reason: "No project triage context" },
		});
	const scheduler =
		registry &&
		managers &&
		createScheduler({
			store,
			registry,
			capacity,
			triage: (task) => managers.triageTask(task.id),
			prepareJob: (task, proposal) => {
				const charter = registry.project(task.projectId);
				const enrolled = workers.filter(
					({ repo }) =>
						repo.projectId === task.projectId &&
						charter?.repos.some(({ id }) => id === repo.repoId),
				);
				if (!charter?.actions.includes("create-branch") || !proposal)
					return null;
				const workflow = selectFactoryWorkflow(task, charter, proposal);
				if (
					typeof workflow !== "string" ||
					(isDesignWorkflow(workflow) && !config.dashboard)
				)
					return null;
				let worker = enrolled.length === 1 ? enrolled[0] : undefined;
				if ("sourceId" in task.source) {
					const source = config.ingress?.sources.enrollment(
						task.source.sourceId,
					)?.binding;
					if (
						!source ||
						!registry.allowsSource(source) ||
						source.projectId !== task.projectId ||
						source.repoId !== task.source.repoId ||
						sourceRoutingDigest(source) !== task.source.routingDigest
					)
						return null;
					worker = enrolled.find(({ repo }) => repo.repoId === source.repoId);
				}
				if (!worker) return null;
				const { repo, fingerprint } = worker;
				return {
					repoId: repo.repoId,
					configFingerprint: fingerprint,
					options: {
						request: task.request,
						workflow,
						qualityProfile: repo.qualityProfile,
						model: config.model,
					},
				};
			},
		});
	const release =
		config.release &&
		(() => {
			const { credentialsFile, targets } = config.release;
			const projects = record(privateJson(credentialsFile).projects);
			const credentials = new Map<string, GitHubTokens>();
			for (const target of targets) {
				const raw = record(projects[target.projectId]);
				const token = (kind: string) =>
					raw[kind] === undefined
						? undefined
						: text(raw[kind], `GitHub ${kind} credential`, 4096);
				const tokens = {
					read: text(raw.read, "GitHub read credential", 4096),
					draft: token("draft"),
					merge: token("merge"),
					deploy: token("deploy"),
				};
				if (
					(target.publishDrafts && !tokens.draft) ||
					(target.merge && !tokens.merge) ||
					(target.deployments.length && !tokens.deploy)
				)
					throw new Error(
						"Missing scoped GitHub credential for an enrolled operation",
					);
				credentials.set(target.projectId, tokens);
			}
			const forge = new GitHubForge({
				tokens: (target) => credentials.get(target.projectId),
			});
			return new ReleaseService({
				store,
				forge,
				targets,
				operatorId: config.operatorId,
			});
		})();
	const improvement =
		config.improvement && runtime.improvementProvider
			? createImprovementService({
					store,
					provider: runtime.improvementProvider,
					allowedResources: config.improvement.allowedResources,
				})
			: undefined;
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	if (runtime.signal?.aborted) stop();
	runtime.signal?.addEventListener("abort", stop, { once: true });
	let dashboard: ReturnType<typeof startDashboard> | undefined;
	let ingress: ReturnType<typeof startIngress> | undefined;
	try {
		if (config.ingress && tasks) {
			ingress = startIngress(
				config.ingress.sources,
				tasks,
				config.ingress.port,
			);
			output(`Factory webhook receiver at http://127.0.0.1:${ingress.port}`);
		}
		dashboard = config.dashboard
			? startDashboard(
					createFactoryDashboard({
						secret: config.dashboard.secret,
						store,
						tasks,
						sources: config.ingress?.sources,
						release,
						actor: { id: config.operatorId, role: "operator" },
						allowsScope: (scope) => allowsScope(config, scope),
					}),
					config.dashboard.port,
				)
			: undefined;
		output(
			dashboard
				? `Factory coordinator started; dashboard at http://127.0.0.1:${dashboard.port}`
				: "Factory coordinator started",
		);
		let nextSweep = 0;
		let nextImprovementReview = 0;
		while (!controller.signal.aborted) {
			try {
				const now = Date.now();
				if (now >= nextSweep) {
					nextSweep = now + 86_400_000;
					for (const job of store.jobs()) {
						const worker = workers.find(
							({ fingerprint }) => fingerprint === job.configFingerprint,
						);
						if (!job.closed || !worker) continue;
						let includeEngine = false;
						if (job.workspace) {
							try {
								await worktrees.validate(job.key, worker.repo, job.workspace);
								includeEngine = true;
							} catch {
								/* Do not index engine paths from an unverified workspace. */
							}
						}
						indexJobArtifacts(store, job.key, includeEngine);
					}
					const report = await sweepRetention(store, now, DEFAULT_RETENTION);
					if (report.pressure)
						output("Factory retention quota exceeded; protected files kept");
				}
				if (improvement && now >= nextImprovementReview) {
					nextImprovementReview = now + DEFAULT_IMPROVEMENT_REVIEW_INTERVAL_MS;
					const proposals = await improvement.runImprovementReview(now);
					if (proposals.length)
						output(
							`Factory improvement review recorded ${proposals.length} proposal(s)`,
						);
				}
				await scheduler?.tickScheduler(now);
				// Wait for every tick, even if one worker reports an error.
				const results = await Promise.allSettled(
					workers.map(({ service }) => service.tick()),
				);
				if (results.some(({ status }) => status === "rejected"))
					throw new Error("A worker tick failed");
			} catch {
				output("Factory tick failed; inspect status and the configured runner");
			}
			await delay(500, undefined, { signal: controller.signal }).catch(
				() => {},
			);
		}
	} finally {
		ingress?.stop(true);
		dashboard?.stop(true);
		runtime.signal?.removeEventListener("abort", stop);
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

if (import.meta.main) {
	try {
		await runFactoryCli(process.argv.slice(2));
	} catch (error) {
		console.error(
			error instanceof Error ? error.message : "Factory command failed",
		);
		process.exitCode = 1;
	}
}
