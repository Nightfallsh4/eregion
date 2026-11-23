import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Decision,
	type EnrolledRepo,
	type LocalResourceEnrollment,
	FACTORY_PLANNER_GUIDANCE,
	type Task,
	type FactoryJob,
	type DecisionScope,
	type RepoRunKey,
	sameScope,
	type WorkerInvocation,
	type WorkerOutcome,
	validQuestions,
} from "./contracts.js";
import { readBoundedBytes, readBoundedJson, record } from "./files.js";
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
	ProjectEnrollmentService,
	type EnrollmentRecord,
} from "./project-enrollment.js";
import { ProjectProvisioningService } from "./provisioning.js";
import {
	STATIC_WEB_CHECK,
	STATIC_WEB_RECIPE,
	WEB_REPO,
	staticWebVerification,
} from "./project-recipes.js";
import {
	PREVIEW_CAPACITY,
	PREVIEW_IDLE_MS,
	PreviewBroker,
} from "./preview-broker.js";
import {
	parsePreviewCapacity,
	parsePreviewIdle,
	parseRetention,
} from "./settings-registry.js";
import { FactorySettingsService } from "./settings-service.js";
import {
	acquireCoordinatorWriterLock,
	type CoordinatorWriterLock,
	readServiceStatus,
	requestServiceSettings,
	WriterBusyError,
} from "./service-control.js";
import { FactoryMaintenance, MutationWithheldError } from "./maintenance.js";
import { sendLocalCommand, startLocalControl } from "./local-control.js";
import { ScheduleService } from "./schedules.js";
import {
	activateStateRoot,
	prepareStateRelocation,
	selectedStateRoot,
} from "./state-relocation.js";
import { startPreviewServer } from "./dashboard-previews.js";
import { RuntimeProjectRegistry } from "./runtime-registry.js";
import {
	parseProjectRegistry,
	type ProjectRegistry,
	recipeBinding,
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
import { createManagementRuntime } from "./management-runtime.js";
import { ingestWorkerActivity } from "./worker-activity.js";
import { createRepoPlanService } from "./repo-plan.js";
import {
	createChatCommands,
	createCommandDispatcher,
	dispatchOperatorOperation,
} from "./commands.js";
import { createLocalReviewService } from "./local-review.js";
import {
	confirmedIntegrationExit,
	createIntegrationRunner,
} from "./integration-runner.js";
import {
	factoryDoctor,
	factoryImagePresent,
	factoryImageHostedProtocol,
	factoryImageProfileProtocol,
	inspectSettingsForDoctor,
} from "./doctor.js";
import { FactoryAgentCatalog } from "./agent-catalog.js";
import {
	prepareHostedWorkerController,
	type HostedWorkerController,
} from "./hosted-worker-coordinator.js";
import type { PiBrokerClient } from "./pi-broker-transport.js";
import {
	createResourceOverlays,
	readOverlayContent,
} from "./resource-overlays.js";
import {
	createFactoryModelProvider,
	createPiManagementProvider,
	managementCapability as resolveManagementCapability,
	parseManagementConfig,
	type ManagementCapability,
	type ManagementConfig,
} from "./model-provider.js";
import { connectPiBroker } from "./pi-broker-transport.js";
import { piId } from "./pi-broker-validation.js";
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
	requestImprovement,
	type ImprovementServiceOptions,
} from "./improvement.js";
import {
	parsePinnedQuality,
	readWorkerCheckpoint,
	workerCheckpointDigest,
} from "./worker.js";
import {
	FIRST_MATE,
	SELF_FIX_RESOURCE,
	parseQuickFixPolicy,
	quickFixPolicyAt,
} from "./quick-fix-policy.js";
import {
	gitEnvironment,
	safeComponent,
	safeMountPath,
	WorktreeProvisioner,
} from "./worktrees.js";

export interface FactoryConfig {
	retention?: ReturnType<typeof parseRetention>;
	firstMateProjects?: readonly string[];
	stateDir: string;
	operatorId: string;
	repo?: EnrolledRepo;
	/** If configured, overrides the legacy single enrollment. */
	repos?: EnrolledRepo[];
	sandbox?: LinuxSandboxProfile;
	piBroker?: { socketPath: string; installationId: string };
	model?: string;
	projectRegistry?: ProjectRegistry;
	dashboard?: { secret: string; port: number };
	localProjects?: {
		managedRoot?: string;
		previewPort: number;
		previewProjects: readonly string[];
		previewCapacity?: number;
		previewIdleMs?: number;
	};
	ingress?: { sources: SourceRegistry; port: number };
	release?: { targets: ForgeTarget[]; credentialsFile: string };
	/** Owner-enrolled loopback transport for coordinator management turns. */
	management?: ManagementConfig;
	/** The visible management mode for this coordinator composition. */
	managementCapability?: ManagementCapability;
	/** Operator-owned allow-list; the improvement agent cannot alter it. */
	improvement?: {
		allowedResources: ReadonlyMap<string, readonly string[]>;
		localResources?: LocalResourceEnrollment[];
	};
}
export function configuredRepos(config: FactoryConfig): EnrolledRepo[] {
	return config.repos ?? (config.repo ? [config.repo] : []);
}
function requireFactoryRepo(config: FactoryConfig): EnrolledRepo {
	if (!config.repo) throw new Error("No repository is enrolled");
	return config.repo;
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
	const repos = configuredRepos(config);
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
	return parseFactoryConfig(privateJson(path), path);
}
function configStateDir(input: Record<string, unknown>): string {
	return safeMountPath(
		text(
			input.stateDir ?? join(homedir(), ".local/state/eregion-factory"),
			"state directory",
			4096,
		),
	);
}
export function parseFactoryConfig(
	input: Record<string, unknown>,
	path: string,
): FactoryConfig {
	const sandbox =
		input.sandbox === undefined ? undefined : record(input.sandbox);
	const projectRegistry =
		input.projects === undefined && input.intent === undefined
			? undefined
			: parseProjectRegistry(input);
	let repos: EnrolledRepo[] | undefined;
	if (input.repos !== undefined) {
		if (
			input.repo !== undefined ||
			!projectRegistry ||
			!Array.isArray(input.repos) ||
			(!input.repos.length && projectRegistry.projects.size > 0) ||
			input.repos.length > 100
		)
			throw new Error(
				"Portfolio repos require a project registry and replace the single repo setting",
			);
		repos = input.repos.map(enrollment);
	}
	const management =
		input.management === undefined
			? undefined
			: parseManagementConfig(input.management);
	let piBroker: FactoryConfig["piBroker"];
	if (input.piBroker !== undefined) {
		const { socketPath, installationId, ...extra } = record(input.piBroker);
		if (
			management ||
			!piId(installationId) ||
			typeof socketPath !== "string" ||
			Buffer.byteLength(socketPath) > 100 ||
			Object.keys(extra).length
		)
			throw new Error(
				"Invalid Pi broker enrollment; choose one management transport",
			);
		piBroker = { installationId, socketPath: safeMountPath(socketPath) };
	}
	const managed = Boolean(management || piBroker);
	if (managed && !projectRegistry)
		throw new Error("Management requires a project registry");
	const config: FactoryConfig = {
		stateDir: configStateDir(input),
		retention:
			input.retention === undefined
				? undefined
				: parseRetention(input.retention),
		operatorId: component(input.operatorId),
		repo: repos === undefined ? enrollment(input.repo) : repos[0],
		repos,
		sandbox: sandbox
			? {
					runner: safeMountPath(text(sandbox.runner, "runner path", 4096)),
					image: text(sandbox.image, "image ID", 71),
				}
			: undefined,
		piBroker,
		model:
			input.model === undefined
				? undefined
				: text(input.model, "pinned provider/model", 512),
		projectRegistry,
		management,
		managementCapability: piBroker
			? "model-backed"
			: resolveManagementCapability(management, Boolean(projectRegistry)),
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
		(!config.sandbox && (config.repo || input.localProjects !== undefined)) ||
		(config.sandbox && !/^sha256:[a-f0-9]{64}$/.test(config.sandbox.image)) ||
		(config.model && !/^[a-zA-Z0-9_.-]+\/[^\s]+$/.test(config.model))
	)
		throw new Error("Invalid Worktrunk or sandbox policy");
	const enrolled = configuredRepos(config);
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
	for (const charter of projectRegistry?.projects.values() ?? []) {
		if (
			charter.integrationRecipes?.some((recipe) =>
				recipe.repoIds.some(
					(id) => !identities.has(JSON.stringify([charter.id, id])),
				),
			)
		)
			throw new Error(
				"Integration recipe repository is not enrolled for execution",
			);
		if (charter.integrationRecipes?.length && !managed)
			throw new Error("Integration recipes require enrolled management");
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
	const brokerSocketPath = piBroker?.socketPath;
	if (
		brokerSocketPath &&
		dirs.some(
			(root) =>
				brokerSocketPath === root || brokerSocketPath.startsWith(`${root}/`),
		)
	)
		throw new Error(
			"Pi administrative socket must be outside state and worker roots",
		);
	for (const repo of enrolled) {
		assertPrivate(repo.clonePath, "directory");
		assertPrivate(repo.workspaceRoot, "directory");
	}
	if (
		(config.dashboard || input.ingress !== undefined) &&
		dirs.some(
			(root) => resolve(path) === root || resolve(path).startsWith(`${root}/`),
		)
	)
		throw new Error(
			"Config with operator or source secrets must be outside worker and state roots",
		);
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
	if (input.delegation !== undefined) {
		const { firstMateProjects, quickFix } = record(input.delegation);
		if (firstMateProjects !== undefined) {
			if (
				!managed ||
				!Array.isArray(firstMateProjects) ||
				firstMateProjects.length > 100 ||
				new Set(firstMateProjects).size !== firstMateProjects.length ||
				firstMateProjects.some(
					(id) => typeof id !== "string" || !projectRegistry?.project(id),
				)
			)
				throw new Error("Invalid First Mate project delegation");
			config.firstMateProjects = firstMateProjects;
		}
		const quickFixPolicy = parseQuickFixPolicy(quickFix);
		if (
			quickFixPolicy.enabled &&
			(!managed || !projectRegistry?.project(quickFixPolicy.projectId))
		)
			throw new Error("Quick-fix delegation requires a managed project");
	}
	if (input.localProjects !== undefined) {
		const settings = record(input.localProjects);
		const previewPort = settings.previewPort ?? 4321;
		const list = settings.previewProjects ?? [];
		if (
			!config.dashboard ||
			!managed ||
			!projectRegistry ||
			typeof previewPort !== "number" ||
			!Number.isSafeInteger(previewPort) ||
			previewPort < 0 ||
			previewPort > 65535 ||
			(previewPort !== 0 &&
				[config.dashboard.port, config.ingress?.port].includes(previewPort)) ||
			!Array.isArray(list) ||
			list.length > 100 ||
			list.some((id) => typeof id !== "string" || !projectRegistry.project(id))
		)
			throw new Error(
				"Local projects require chartered chat, a distinct preview port and enrolled preview projects",
			);
		let managedRoot: string | undefined;
		if (settings.managedRoot !== undefined) {
			managedRoot = safeMountPath(
				text(settings.managedRoot, "managed root", 4096),
			);
			assertPrivate(managedRoot, "directory");
			const root = managedRoot;
			if (
				root === "/" ||
				dirs.some(
					(dir) =>
						dir === root ||
						dir.startsWith(`${root}/`) ||
						root.startsWith(`${dir}/`),
				) ||
				resolve(path).startsWith(`${root}/`) ||
				piBroker?.socketPath.startsWith(`${root}/`)
			)
				throw new Error(
					"Managed root must be separate from configuration, state and existing workers",
				);
		}
		config.localProjects = {
			managedRoot,
			previewPort,
			previewProjects: list,
			previewCapacity: parsePreviewCapacity(
				settings.previewCapacity ?? PREVIEW_CAPACITY,
			),
			previewIdleMs: parsePreviewIdle(
				settings.previewIdleMs ?? PREVIEW_IDLE_MS,
			),
		};
	}
	if (input.release !== undefined) {
		config.release = releaseEnrollment(input.release, config);
		const root = config.localProjects?.managedRoot;
		if (root && config.release.credentialsFile.startsWith(`${root}/`))
			throw new Error("Release credentials must be outside the managed root");
	}
	if (input.improvement !== undefined) {
		if (!piBroker && !config.management?.models.improvement)
			throw new Error(
				"Improvement configuration requires an enrolled improvement model",
			);
		config.improvement = improvementEnrollment(input.improvement, config);
	}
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
	const input = record(value);
	const resources = record(input.resources);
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
					!/^(?:prompts|workflows)\/[a-zA-Z0-9_./-]{1,240}$/.test(resource) ||
					resource
						.split("/")
						.some((part) => !part || part === "." || part === ".."),
			)
		)
			throw new Error("Invalid improvement resource allow-list");
		allowedResources.set(projectId, [...new Set(value)]);
	}
	if (!allowedResources.size)
		throw new Error("Improvement review needs an allow-list");
	const localResources = input.localResources ?? [];
	if (!Array.isArray(localResources) || localResources.length > 20)
		throw new Error("Invalid local planner resource enrollment");
	const targets = new Set<string>();
	const enrolledRepos = configuredRepos(config);
	const enrollments = localResources.map(
		(value: unknown): LocalResourceEnrollment => {
			const entry = record(value);
			const ownerProjectId = component(entry.ownerProjectId);
			const targetProjectId = component(entry.targetProjectId);
			const resourceId = entry.resourceId;
			const minimumSample = entry.minimumSample;
			const target = config.projectRegistry?.project(targetProjectId);
			if (
				resourceId !== FACTORY_PLANNER_GUIDANCE ||
				!allowedResources.get(ownerProjectId)?.includes(resourceId) ||
				enrolledRepos.filter((repo) => repo.projectId === ownerProjectId)
					.length !== 1 ||
				!enrolledRepos.some((repo) => repo.projectId === targetProjectId) ||
				!target?.workflows.some((workflow) =>
					["pbt", "pbt-simple", "pbt-interactive"].includes(workflow),
				) ||
				targets.has(targetProjectId) ||
				typeof minimumSample !== "number" ||
				!Number.isSafeInteger(minimumSample) ||
				minimumSample < 10 ||
				minimumSample > 10_000
			)
				throw new Error(
					"Local resources require supported planner guidance, an enrolled owner repo, a unique PBT project and at least ten samples",
				);
			targets.add(targetProjectId);
			return { ownerProjectId, targetProjectId, resourceId, minimumSample };
		},
	);
	return { allowedResources, localResources: enrollments };
}

function allowsScope(config: FactoryConfig, scope: DecisionScope): boolean {
	if (!scope.repoId && config.projectRegistry)
		return Boolean(config.projectRegistry.project(scope.projectId));
	return configuredRepos(config).some(
		(repo) =>
			repo.projectId === scope.projectId &&
			(!scope.repoId || repo.repoId === scope.repoId),
	);
}

function allowsRepo(
	config: FactoryConfig,
	projectId: string,
	repoId: string,
): boolean {
	return configuredRepos(config).some(
		(repo) => repo.projectId === projectId && repo.repoId === repoId,
	);
}

function prepareProjectEnrollment(
	config: FactoryConfig,
	record: EnrollmentRecord,
): { workerContext: string } {
	const root = config.localProjects?.managedRoot;
	const id = record.workerContext.match(/^managed:([a-f0-9-]{36})$/)?.[1];
	const slug = record.project.id;
	if (!root || !id || !/^[a-z][a-z0-9-]{0,62}$/.test(slug))
		throw new Error("Managed project root or ownership is not enrolled");
	const owned = join(root, slug),
		marker = join(owned, ".provision");
	const { repo, project } = record;
	if (
		repo.clonePath !== join(owned, "repo") ||
		repo.workspaceRoot !== join(owned, "workspaces") ||
		repo.baseRef !== "refs/heads/main" ||
		repo.repoId !== WEB_REPO ||
		repo.worktrunkPolicy !== "hooks-disabled" ||
		record.recipeId !== STATIC_WEB_RECIPE ||
		project.repos.length !== 1 ||
		project.actions.join() !== "create-branch" ||
		project.workflows.join() !== "b" ||
		project.sources?.length ||
		repo.qualityProfile.required.join() !== "verify" ||
		JSON.stringify(repo.qualityProfile.commands) !==
			JSON.stringify({ verify: STATIC_WEB_CHECK }) ||
		repo.qualityProfile.timeoutMs !== 15_000 ||
		JSON.stringify(project.integrationRecipes) !==
			JSON.stringify([staticWebVerification])
	)
		throw new Error("Prepared recipe, paths or worker binding changed");
	try {
		for (const dir of [root, owned, repo.clonePath, repo.workspaceRoot])
			assertPrivate(dir, "directory");
		assertPrivate(marker, "file");
		if (readBoundedBytes(marker, 128).toString() !== id) throw new Error();
		const git = (args: string[]) =>
			execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
				cwd: repo.clonePath,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				env: gitEnvironment(),
				timeout: 3000,
				maxBuffer: 8192,
			}).trim();
		if (
			git(["rev-parse", "--show-toplevel"]) !== repo.clonePath ||
			git(["rev-parse", "--verify", "refs/heads/main^{commit}"]) !==
				record.preparedBase
		)
			throw new Error();
	} catch {
		throw new Error("Prepared clone, owner marker or base cannot be verified");
	}
	return { workerContext: record.workerContext };
}
function projectEnrollment(
	config: FactoryConfig,
	store: FactoryStore,
	readOnly = false,
	strictRecovery = false,
) {
	const ownerRegistry = config.projectRegistry;
	return ownerRegistry
		? new ProjectEnrollmentService({
				store,
				ownerRegistry,
				ownerRepos: configuredRepos(config),
				readOnly,
				strictRecovery,
				prepare: (record) => prepareProjectEnrollment(config, record),
			})
		: undefined;
}

function localReviewService(
	config: FactoryConfig,
	store: FactoryStore,
	worktrees = new WorktreeProvisioner(),
	signal?: AbortSignal,
	registry: ProjectRegistry | undefined = config.projectRegistry,
	repos: Parameters<
		typeof createLocalReviewService
	>[0]["repos"] = configuredRepos(config),
) {
	if (!registry || !config.sandbox) return undefined;
	const run = createIntegrationRunner(config.sandbox, store.stateDir);
	const bounded = createIntegrationRunner(
		config.sandbox,
		store.stateDir,
		undefined,
		true,
	);
	return createLocalReviewService({
		store,
		registry,
		worktrees,
		repos,
		matchesWorker: (repo, binding) =>
			binding === fingerprint({ ...config, repo }),
		run: (recipe, ...args) =>
			(recipe.executable === STATIC_WEB_CHECK ? bounded : run)(recipe, ...args),
		operatorId: config.operatorId,
		capacity: 2,
		signal,
	});
}

function resourceService(
	config: FactoryConfig,
	store: FactoryStore,
	worktrees: WorktreeProvisioner,
	candidates = localReviewService(config, store, worktrees),
) {
	const enrollments = config.improvement?.localResources;
	return enrollments?.length && candidates
		? createResourceOverlays({
				store,
				worktrees,
				candidates,
				enrollments,
				repos: configuredRepos(config),
				operatorId: config.operatorId,
			})
		: undefined;
}

function currentPlan(registry: ProjectRegistry, task: Task): boolean {
	if (!task.recipe) return false;
	const recipe = registry.recipe(task.projectId, task.recipe.id);
	return Boolean(
		recipe &&
			recipeBinding(recipe).digest === task.recipe.digest &&
			registry.project(task.projectId)?.version === task.charterVersion,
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
	} = requireFactoryRepo(config);
	if (!config.sandbox) throw new Error("No sandbox is enrolled");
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
	const hosted = Object.values(
		input.options.agentProfiles?.profiles ?? {},
	).some((profile) => profile.hosted);
	const checkpoint = readWorkerCheckpoint(input, version);
	if (checkpoint && !hosted) return checkpoint;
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
		if (hosted && outcome.status === "paused") {
			return checkpoint?.status === "paused" &&
				JSON.stringify(checkpoint) === JSON.stringify(outcome) &&
				result.checkpointDigest === workerCheckpointDigest(input, checkpoint)
				? checkpoint
				: null;
		}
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

import { coordinatorUpdates } from "./update-bootstrap.js";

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
	canStart?: (job: FactoryJob) => boolean;
	authorised?: (job: FactoryJob) => boolean;
	displaySecrets?: readonly string[];
	hostedBroker?: PiBrokerClient;
}

interface FactoryRuntimeOptions {
	signal?: AbortSignal;
	/** In-process startup/heartbeat hooks owned by the service adapter. */
	onReady?: () => void;
	onHealth?: (healthy: boolean) => void;
	serviceStatus?: () => ReturnType<typeof readServiceStatus>;
	applyServiceSettings?: (revision: number, staged: number) => unknown;
	trial?: boolean;
	relocated?: boolean;
	updateEnrollmentPath?: string;
	onTick?: () => void;
	scheduleNow?: () => number;
	worktrees?: Provisioner & Pick<WorktreeProvisioner, "validate">;
	createSandbox?: (repo: EnrolledRepo, store: FactoryStore) => Sandbox;
	/** Injected coordinator integration; its context is redacted by ImprovementService. */
	improvementProvider?: ImprovementServiceOptions["provider"];
}

export class FactoryCoordinator {
	private readonly owner = coordinatorIdentity();
	private readonly launched = new Set<string>();
	private readonly hosted = new Map<string, HostedWorkerController>();
	async stopHosted(): Promise<void> {
		await Promise.all(
			[...this.hosted.entries()].map(async ([identity, controller]) => {
				await controller.stop();
				await this.sandbox.cancel(identity);
			}),
		);
	}
	private ticking = false;
	constructor(
		private readonly store: FactoryStore,
		private readonly config: FactoryConfig,
		private readonly worktrees: Provisioner = new WorktreeProvisioner(),
		private readonly sandbox: Sandbox = new WorkerSandbox(
			config.sandbox,
			requireFactoryRepo(config),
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
		const repo = requireFactoryRepo(this.config);
		const ownsJob = (job: FactoryJob) =>
			job.configFingerprint === configFingerprint &&
			job.key.projectId === repo.projectId &&
			job.key.repoId === repo.repoId;
		for (const row of this.store.jobs().filter(ownsJob))
			if (!row.closed && this.options.authorised?.(row) === false)
				this.store.cancelJob(row.key, now);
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
				const hostedJob = Object.values(
					running.options?.agentProfiles?.profiles ?? {},
				).some((profile) => profile.hosted);
				const controller = this.hosted.get(worker);
				if (
					hostedJob &&
					(running.cancelRequested || !controller || live !== "live")
				) {
					await controller?.stop();
					if (!(this.sandbox instanceof WorkerSandbox)) return;
					let uncertain = false;
					for (const phase of this.store.unsettledHostedPhases(
						running.key.jobId,
					)) {
						this.store.fenceHostedPhase(phase.id);
						if (await this.sandbox.hostedPhaseExit(phase)) {
							this.store.finishHostedPhase(phase.id, true);
							this.sandbox.discardHostedPhasePayloads(phase);
						} else uncertain = true;
					}
					if (live === "live") await this.sandbox.cancel(worker);
					if (uncertain || live !== "dead") return;
				}
				const secrets =
					this.options.displaySecrets ??
					(this.config.dashboard ? [this.config.dashboard.secret] : undefined);
				for (let page = 0; page < (live === "dead" ? 5 : 1); page++) {
					const result = ingestWorkerActivity(
						this.store,
						running.key,
						running.version,
						{ now, secrets, final: live === "dead" },
					);
					if (!result.imported || result.truncated) break;
				}
				if (live === "live" && running.cancelRequested)
					await this.sandbox.cancel(worker);
				if (live !== "dead") return;
				let input = invocationFor(running);
				if (input && !running.cancelRequested) {
					try {
						await this.worktrees.ensureWorktree(
							running.key,
							repo,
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
					hostedJob &&
					outcome?.status === "completed" &&
					!controller?.verified()
				)
					outcome = null;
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
							repo,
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
						{
							hostedBlocker: controller?.blocker(),
							routeClarification: Boolean(
								this.config.management || this.config.piBroker,
							),
							retryCeiling:
								(this.config.management || this.config.piBroker) &&
								this.config.projectRegistry
									?.project(running.key.projectId)
									?.actions.includes("add_one_retry")
									? this.config.projectRegistry.project(running.key.projectId)
											?.retryCeiling
									: undefined,
						},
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
				this.hosted.delete(worker);
				if (
					hostedJob &&
					this.sandbox instanceof WorkerSandbox &&
					this.store.getJob(running.key)?.closed
				)
					this.sandbox.discardHostedSessions(running.key.jobId);
				indexJobArtifacts(
					this.store,
					running.key,
					Boolean(input) && !running.cancelRequested,
				);
			}
		}
		const job = this.store
			.dispatchableJobs()
			.find((job) => ownsJob(job) && this.options.canStart?.(job) !== false);
		if (!job) return;
		try {
			await this.sandbox.verify();
		} catch (error) {
			this.store.blockUnstartedJob(job.key, now);
			throw error;
		}
		if (this.options.canStart?.(job) === false) return;
		const lease = this.store.reserveJob(
			job.key,
			now,
			this.owner,
			this.options.capacity,
			this.config.improvement?.localResources?.find(
				(entry) => entry.targetProjectId === job.key.projectId,
			)?.resourceId,
		);
		if (!lease) return;
		let worker: string | undefined;
		try {
			const current = this.store.getJob(lease.key);
			if (!current) throw new Error("Reserved job is missing");
			const base = current.baseSha ?? (await this.worktrees.resolveBase(repo));
			this.store.pinBase(lease, base);
			const workspace = await this.worktrees.ensureWorktree(
				lease.key,
				repo,
				base,
				current.workspace,
			);
			this.store.setWorkspace(lease, workspace);
			const input = invocationFor(this.store.getJob(lease.key));
			if (
				!input ||
				this.options.authorised?.(current) === false ||
				this.store.getJob(lease.key)?.cancelRequested
			)
				throw new Error("Job invocation is not authorised");
			if (input.options.resourceOverlay)
				input.resourceGuidance = readOverlayContent(
					this.store.stateDir,
					input.options.resourceOverlay,
				);
			const identity = this.sandbox.identity(lease);
			let hosted: HostedWorkerController | undefined;
			if (
				Object.values(input.options.agentProfiles?.profiles ?? {}).some(
					(profile) => profile.hosted,
				)
			) {
				if (
					!this.options.hostedBroker ||
					!this.config.piBroker ||
					!(this.sandbox instanceof WorkerSandbox)
				)
					throw new Error("Hosted worker controller unavailable");
				if (input.response || input.designResponse) {
					const prior = recoverOutcome(
						input,
						lease.version - 1,
						0,
						this.sandbox.attemptDir(lease.key.jobId, lease.version - 1),
					);
					if (
						prior?.status !== "paused" ||
						(input.response
							? prior.request.kind !== "clarification" ||
								prior.checkpointId !== input.response.checkpointId
							: prior.request.kind !== "permission" ||
								prior.request.payload.scope.previewDigest !==
									input.designResponse?.previewDigest ||
								prior.request.payload.scope.previewRevision !==
									input.designResponse.previewRevision)
					)
						throw new Error(
							"Hosted resume does not match a verified controller checkpoint",
						);
				}
				hosted = await prepareHostedWorkerController({
					store: this.store,
					job: lease,
					input,
					sandbox: this.sandbox,
					broker: this.options.hostedBroker,
					installationId: this.config.piBroker.installationId,
					authorised: () =>
						this.options.authorised?.(current) !== false &&
						this.options.canStart?.(current) !== false,
				});
				this.hosted.set(identity, hosted);
			}
			try {
				this.store.setWorker(lease, identity);
			} catch (error) {
				await hosted?.stop();
				this.hosted.delete(identity);
				throw error;
			}
			worker = identity;
			this.launched.add(identity);
			const process = hosted
				? await hosted.start()
				: await this.sandbox.launch(workspace, input, lease.version);
			if (process.identity !== identity)
				throw new Error("Worker identity mismatch");
			this.store.recordWorkerStarted(lease, Date.now());
			if (
				this.options.authorised?.(current) === false ||
				this.store.getJob(lease.key)?.cancelRequested
			)
				await this.sandbox.cancel(identity);
		} catch (error) {
			if (worker)
				await this.hosted
					.get(worker)
					?.stop()
					.catch(() => {});
			if (!worker || error instanceof BoundaryRejectedError) {
				if (worker) {
					this.launched.delete(worker);
					this.hosted.delete(worker);
				}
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
	doctor: [],
	serve: [],
	"serve-supervised": [],
	"service-status": [],
	"service-apply": ["revision", "staged"],
	"maintenance-drain": ["operation"],
	"maintenance-freeze": ["operation"],
	"maintenance-resume": ["operation"],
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
			"Usage: factory <doctor|serve|submit|status|cancel|resolve|service-status|service-apply|maintenance-drain|maintenance-freeze|maintenance-resume> [--config FILE]",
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
				!(route === "submit" && ["source", "workflow", "repos"].includes(name)))
		)
			throw new Error("Invalid factory arguments");
		flags.set(name, args[index + 1]);
	}
	for (const required of routes[route])
		if (!flags.has(required)) throw new Error(`Missing --${required}`);
	const path =
		flags.get("config") ??
		process.env.EREGION_FACTORY_CONFIG ??
		join(homedir(), ".config/eregion-factory/config.json");
	const legacy = privateJson(path);
	const bootstrapRoot = configStateDir(legacy);
	const stateDir = selectedStateRoot(path, bootstrapRoot);
	if (route === "doctor") {
		const snapshot = inspectSettingsForDoctor(stateDir, legacy);
		output(
			JSON.stringify(
				{
					...(await factoryDoctor(
						parseFactoryConfig(snapshot.document ?? legacy, path),
						snapshot.report,
					)),
					service: readServiceStatus({ stateDir, legacy }),
				},
				null,
				2,
			),
		);
		return;
	}
	if (route === "service-status") {
		output(JSON.stringify(readServiceStatus({ stateDir, legacy }), null, 2));
		return;
	}
	if (route === "status") {
		const store = FactoryStore.readOnly(stateDir);
		try {
			const snapshot = inspectSettingsForDoctor(stateDir, legacy);
			if (snapshot.report.status === "unavailable")
				throw new Error(snapshot.report.reason);
			const config = parseFactoryConfig(snapshot.document ?? legacy, path);
			const effective = store ? includeEnrollments(config, store) : config;
			output(
				JSON.stringify(
					store && store.schemaVersion() >= 1
						? statusJobs(store, effective)
						: [],
					null,
					2,
				),
			);
		} finally {
			store?.close();
		}
		return;
	}
	const coordinator = route === "serve" || route === "serve-supervised";
	const fields = Object.fromEntries(flags);
	delete fields.config;
	const decision =
		route === "resolve" ? privateJson(fields.decision) : undefined;
	delete fields.decision;
	const input = { route, fields, decision };
	const forward = async () => {
		for (const line of await sendLocalCommand(path, input)) output(line);
	};
	if (!coordinator && !["submit", "cancel", "resolve"].includes(route))
		return forward();
	let writer: CoordinatorWriterLock;
	try {
		writer = acquireCoordinatorWriterLock({
			stateDir,
			installationPath: dirname(resolve(path)),
			coordinator,
			supervised: route === "serve-supervised",
		});
	} catch (error) {
		if (!coordinator && error instanceof WriterBusyError) return forward();
		throw error;
	}
	let store: FactoryStore | undefined;
	try {
		if (selectedStateRoot(path, bootstrapRoot) !== stateDir)
			throw new Error("State root changed during startup; retry");
		store = FactoryStore.open(stateDir);
		const maintenance = new FactoryMaintenance(store);
		if (!coordinator) maintenance.admit("cli");
		const settingsService = new FactorySettingsService({
			store,
			legacy,
			validate: (raw) => parseFactoryConfig(raw, path),
			bootstrapPath: resolve(path),
		});
		const config = settingsService.effective();
		if (config.stateDir !== stateDir)
			throw new Error(
				"Active settings do not match the bootstrap state directory",
			);
		if (coordinator) {
			if (settingsService.legacyConflict)
				output(
					"Legacy settings differ from the recorded import; using the active settings revision",
				);
			await runService({
				config,
				store,
				output,
				runtime,
				settingsService,
				maintenance,
				writer,
				supervised: route === "serve-supervised",
				legacy,
				bootstrapRoot,
				configPath: path,
			});
		} else {
			await runMutation(
				route,
				flags,
				decision,
				includeEnrollments(config, store),
				store,
				output,
			);
		}
	} finally {
		try {
			store?.close();
		} finally {
			writer.release();
		}
	}
}

function includeEnrollments(
	config: FactoryConfig,
	store: FactoryStore,
): FactoryConfig {
	const active =
		config.localProjects &&
		store.schemaVersion() >= 17 &&
		projectEnrollment(config, store, true)?.currentRuntime();
	return active
		? {
				...config,
				projectRegistry: active.registry,
				repos: active.workers.map(({ repo }) => repo),
			}
		: config;
}
function statusJobs(store: FactoryStore, config: FactoryConfig) {
	const schema = store.schemaVersion();
	return store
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
				retention:
					schema >= 2 ? store.artifactTotals(job.key.jobId) : undefined,
				request: request && {
					requestId: request.requestId,
					kind: request.kind,
					status: request.status,
					version: request.version,
					expiresAt: request.expiresAt,
					payload: request.payload,
				},
			};
		});
}

async function runMutation(
	route: string,
	flags: ReadonlyMap<string, string>,
	decisionInput: Record<string, unknown> | undefined,
	config: FactoryConfig,
	store: FactoryStore,
	output: (line: string) => void,
) {
	const actor = { id: config.operatorId, role: "operator" } as const;
	const now = Date.now();
	switch (route) {
		case "submit": {
			dispatchOperatorOperation(actor, config.operatorId, "task.submit", () => {
				const project = flags.get("project") ?? "";
				const title = text(flags.get("title"), "title", 256);
				const request = text(flags.get("request"), "request", 24_000);
				const workflow = flags.get("workflow");
				const repoIds = flags.get("repos")?.split(",");
				if (repoIds && !config.projectRegistry)
					throw new Error(
						"Repository hints require an enrolled project registry",
					);
				if (
					workflow !== undefined &&
					(!config.projectRegistry || !isFactoryWorkflow(workflow))
				)
					throw new Error("Invalid portfolio workflow");
				if (config.projectRegistry) {
					const task = createTaskService({
						store,
						registry: config.projectRegistry,
						allowsRepo: (projectId, repoId) =>
							allowsRepo(config, projectId, repoId),
					}).submitTask({
						projectId: project,
						title,
						request,
						repoIds,
						workflow: isFactoryWorkflow(workflow) ? workflow : undefined,
						source: {
							kind: "cli",
							externalId:
								flags.get("source") ??
								createHash("sha256")
									.update(
										[
											project,
											title,
											request,
											...(repoIds
												? [workflow ?? "", ...[...repoIds].sort()]
												: workflow
													? [workflow]
													: []),
										].join("\0"),
									)
									.digest("hex"),
						},
					});
					output(
						JSON.stringify({ taskId: task.id, projectId: task.projectId }),
					);
					return;
				}
				const repo = requireFactoryRepo(config);
				if (project !== repo.projectId)
					throw new Error("Project is not enrolled");
				const key: RepoRunKey = {
					projectId: repo.projectId,
					repoId: repo.repoId,
					taskId: randomUUID(),
					jobId: randomUUID(),
				};
				store.submitJob(
					key,
					text(flags.get("title"), "title", 256),
					{
						request: text(flags.get("request"), "request", 24_000),
						qualityProfile: repo.qualityProfile,
						model: config.model,
					},
					fingerprint(config),
					now,
				);
				output(JSON.stringify(key));
			});
			break;
		}
		case "cancel": {
			dispatchOperatorOperation(actor, config.operatorId, "task.cancel", () => {
				const jobs = store
					.jobs()
					.filter(
						(job) =>
							allowsScope(config, job.key) &&
							job.key.taskId === flags.get("task") &&
							!job.closed,
					);
				if (jobs.length) for (const job of jobs) store.cancelJob(job.key, now);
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
			});
			break;
		}
		case "resolve": {
			const version = flags.get("version") ?? "";
			if (!/^[1-9][0-9]*$/.test(version))
				throw new Error("Invalid displayed version");
			const decision = record(decisionInput) as Decision;
			const request = store.getDecision(flags.get("request") ?? "");
			let verifiedPacketId: string | undefined;
			if (
				request?.kind === "local_review" &&
				allowsScope(config, request.scope) &&
				request.assignee === actor.id
			) {
				const local = localReviewService(config, store);
				if (!local) throw new Error("Local review is disabled");
				await local.validateApproval(request);
				verifiedPacketId = request.payload.packetId;
			}
			let verifiedResource = false;
			if (
				request?.kind === "canary" &&
				decision.action === "approve" &&
				store.resourceDecision(request.requestId) &&
				request.assignee === actor.id &&
				allowsScope(config, request.scope)
			) {
				const resources = resourceService(
					config,
					store,
					new WorktreeProvisioner(),
				);
				if (!resources)
					throw new Error("Local resource activation is disabled");
				await resources.validateApproval(request);
				verifiedResource = true;
			}
			const resolved = dispatchOperatorOperation(
				actor,
				config.operatorId,
				"decision.resolve",
				() =>
					resolveOperatorDecision(
						store,
						flags.get("request") ?? "",
						Number(version),
						decision,
						actor,
						(scope) => allowsScope(config, scope),
						Date.now(),
						"cli",
						verifiedPacketId,
						verifiedResource,
					),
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
		default:
			throw new Error("Unknown local mutation");
	}
}

function validateCandidateBindings(
	config: FactoryConfig,
	store: FactoryStore,
	enrollment: ProjectEnrollmentService | undefined,
) {
	const active = enrollment?.currentRuntime();
	const repos = active?.workers.map((w) => w.repo) ?? configuredRepos(config);
	const registry = active?.registry;
	const scoped = { ...config, repos, projectRegistry: registry };
	for (const row of store.jobs()) {
		if (row.closed) continue;
		const repo = repos.find(
			(r) => r.projectId === row.key.projectId && r.repoId === row.key.repoId,
		);
		if (!repo || fingerprint({ ...config, repo }) !== row.configFingerprint)
			throw new Error("Candidate would remap an open job or checkpoint");
	}
	for (const request of store.decisions()) {
		if (
			request.status === "pending" &&
			(!allowsScope(scoped, request.scope) ||
				(request.assignee !== config.operatorId &&
					request.assignee !== "first-mate" &&
					request.assignee !== "project-manager"))
		)
			throw new Error("Candidate would orphan a pending decision");
	}
	for (const task of store.tasks()) {
		if (["completed", "cancelled", "failed", "released"].includes(task.state))
			continue;
		if (
			!allowsScope(scoped, { projectId: task.projectId, taskId: task.id }) ||
			task.repoIds?.some(
				(repoId) => !allowsRepo(scoped, task.projectId, repoId),
			)
		)
			throw new Error("Candidate would orphan a nonterminal task");
	}
}

async function runService(options: {
	config: FactoryConfig;
	store: FactoryStore;
	output: (line: string) => void;
	runtime: FactoryRuntimeOptions;
	settingsService: FactorySettingsService;
	maintenance: FactoryMaintenance;
	writer: CoordinatorWriterLock;
	supervised: boolean;
	legacy: Record<string, unknown>;
	bootstrapRoot: string;
	configPath: string;
}) {
	const { output, runtime } = options;
	let { store, settingsService, maintenance, writer } = options;
	const disposeExtra = (target: FactoryStore, lock: CoordinatorWriterLock) => {
		// The original writer also owns the installation lock until the process stops.
		if (target === options.store) {
			lock.publish("stopped");
			return;
		}
		try {
			target.close();
		} finally {
			lock.release();
		}
	};
	const shutdown = new AbortController();
	const stop = () => shutdown.abort();
	const abort = runtime.signal
		? AbortSignal.any([runtime.signal, shutdown.signal])
		: shutdown.signal;
	let config = options.config;
	let generation = new AbortController();
	let ready = false;
	let queued: { operationId: string; config: FactoryConfig } | undefined;
	let switching = false;
	let lastHealth = -Infinity;
	const serviceStatus = () => {
		const status = readServiceStatus({ stateDir: store.stateDir });
		const head = store.settingsManifest();
		return {
			...status,
			maintenance: maintenance.status(),
			activeRevision: head?.activeRevision,
			stagedRevision: head?.serviceChange?.stagedRevision,
		};
	};
	const queueServiceChange = (revision: number, stagedRevision: number) => {
		if (!ready || switching || abort.aborted)
			throw new Error("Coordinator is starting or switching; retry shortly");
		if (!options.supervised)
			throw new Error("Service settings require supervised serve");
		maintenance.admit("service settings");
		const staged = store.settingsManifest()?.serviceChange;
		if (
			!Number.isSafeInteger(revision) ||
			!staged ||
			staged.stagedRevision !== stagedRevision
		)
			throw new Error("Review the current staged revision before applying");
		let candidate: FactoryConfig | undefined;
		const operationId = requestServiceSettings({
			store,
			actor: { id: config.operatorId, role: "operator" },
			operatorId: config.operatorId,
			expectedRevision: revision,
			preflight: () => {
				try {
					candidate = settingsService.serviceCandidate(staged.operationId);
					return {
						ok: Boolean(!config.dashboard || candidate.dashboard),
					};
				} catch {
					return { ok: false };
				}
			},
		});
		if (!candidate) throw new Error("Staged configuration unavailable");
		maintenance.requestDrain(operationId);
		queued = { operationId, config: candidate };
		return maintenance.status();
	};
	const control = startLocalControl(options.configPath, async (input) => {
		if (!ready || abort.aborted || switching)
			throw new Error("Coordinator is starting or switching; retry shortly");
		const command = record(input);
		const { route, decision } = command;
		if (
			typeof route !== "string" ||
			!Object.hasOwn(routes, route) ||
			Object.keys(command).some(
				(key) => !["route", "fields", "decision"].includes(key),
			)
		)
			throw new Error("Invalid local operation");
		const payload = record(command.fields);
		const permitted = [
			...routes[route].filter((k) => k !== "decision"),
			...(route === "submit" ? ["source", "repos", "workflow"] : []),
		];
		if (
			Object.entries(payload).some(
				([key, val]) => !permitted.includes(key) || typeof val !== "string",
			) ||
			routes[route].some(
				(key) => key !== "decision" && !Object.hasOwn(payload, key),
			)
		)
			throw new Error("Invalid local operation fields");
		const fields = new Map(Object.entries(payload) as [string, string][]);
		const operation = fields.get("operation") ?? "";
		if (
			route === "maintenance-drain" ||
			route === "maintenance-freeze" ||
			route === "maintenance-resume"
		) {
			if (queued && operation !== queued.operationId)
				throw new Error(
					"A service settings operation owns the maintenance fence",
				);
			if (route === "maintenance-resume") {
				maintenance.resume(operation);
				queued = undefined;
			} else if (route === "maintenance-drain")
				maintenance.requestDrain(operation);
			else maintenance.freeze(operation);
			return [JSON.stringify(maintenance.status())];
		}
		if (route === "service-apply")
			return [
				JSON.stringify(
					queueServiceChange(
						Number(fields.get("revision")),
						Number(fields.get("staged")),
					),
				),
			];
		if (
			!["submit", "cancel", "resolve"].includes(route) ||
			(decision !== undefined) !== (route === "resolve")
		)
			throw new Error("Unknown local operation");
		return maintenance.mutate("cli", async () => {
			const result: string[] = [];
			await runMutation(
				route,
				fields,
				decision === undefined ? undefined : record(decision),
				includeEnrollments(config, store),
				store,
				(line) => result.push(line),
			);
			return result;
		});
	});
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	try {
		let trial: typeof queued;
		let failed: string | undefined;
		while (!abort.aborted) {
			ready = false;
			generation = new AbortController();
			const current = trial;
			let previous:
				| {
						store: FactoryStore;
						maintenance: FactoryMaintenance;
						settingsService: FactorySettingsService;
						writer: CoordinatorWriterLock;
				  }
				| undefined;
			let relocationPublished = false;
			try {
				if (current && current.config.stateDir !== store.stateDir) {
					if (
						maintenance.mode !== "frozen" ||
						maintenance.status().blockers.length
					)
						throw new Error("State relocation requires a settled freeze");
					const target = prepareStateRelocation(
						store,
						current.config.stateDir,
						options.supervised,
					);
					previous = { store, maintenance, settingsService, writer };
					({ store, writer } = target);
					maintenance = new FactoryMaintenance(store);
					settingsService = new FactorySettingsService({
						store,
						legacy: options.legacy,
						bootstrapPath: resolve(options.configPath),
						validate: (raw) => parseFactoryConfig(raw, options.configPath),
					});
				}
				writer.publish("starting");
				await serve(
					current?.config ?? config,
					store,
					output,
					{
						...runtime,
						trial: Boolean(current),
						relocated: Boolean(previous),
						signal: AbortSignal.any([abort, generation.signal]),
						serviceStatus,
						applyServiceSettings: options.supervised
							? queueServiceChange
							: undefined,
						onReady() {
							if (abort.aborted) throw new Error("Coordinator stopping");
							if (current || failed) {
								const operation = current?.operationId ?? failed;
								if (
									!operation ||
									maintenance.mode !== "frozen" ||
									maintenance.status().operationId !== operation
								)
									throw new Error(
										"Settings restart lost its maintenance fence",
									);
								if (previous) {
									store.settingsTransaction(() =>
										settingsService.finishServiceChange(operation, true),
									);
									try {
										activateStateRoot(
											options.configPath,
											options.bootstrapRoot,
											store.stateDir,
										);
									} catch (error) {
										relocationPublished =
											selectedStateRoot(
												options.configPath,
												options.bootstrapRoot,
											) === store.stateDir;
										throw error;
									}
									relocationPublished = true;
									disposeExtra(previous.store, previous.writer);
									previous = undefined;
									maintenance.resume(operation);
								} else
									store.settingsTransaction(() => {
										settingsService.finishServiceChange(
											operation,
											Boolean(current),
										);
										maintenance.resume(operation);
									});
								if (current) config = current.config;
								trial = undefined;
								failed = undefined;
								switching = false;
							}
							ready = true;
							writer.publish("healthy");
							runtime.onReady?.();
						},
						onHealth(healthy) {
							const now = performance.now();
							if (now - lastHealth >= 1000) {
								writer.publish(healthy ? "healthy" : "blocked");
								lastHealth = now;
							}
						},
						onTick() {
							if (
								queued &&
								maintenance.freeze(queued.operationId).mode === "frozen"
							) {
								trial = queued;
								queued = undefined;
								switching = true;
								generation.abort();
							}
						},
					},
					settingsService,
					maintenance,
				);
			} catch (error) {
				if (relocationPublished) {
					if (previous) disposeExtra(previous.store, previous.writer);
					throw error;
				}
				if (previous) {
					disposeExtra(store, writer);
					({ store, settingsService, maintenance, writer } = previous);
				}
				if (!current || !trial || abort.aborted) throw error;
				failed = current.operationId;
				trial = undefined;
				output(
					"Candidate service configuration failed startup; restarting the known-good revision",
				);
				continue;
			}
			if (!trial) break;
		}
	} finally {
		ready = false;
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		try {
			await control();
		} finally {
			if (store !== options.store) disposeExtra(store, writer);
		}
	}
}

async function serve(
	config: FactoryConfig,
	store: FactoryStore,
	output: (line: string) => void,
	runtime: FactoryRuntimeOptions,
	settingsService: FactorySettingsService,
	maintenance: FactoryMaintenance,
): Promise<void> {
	if (
		config.sandbox &&
		!runtime.createSandbox &&
		!(await factoryImagePresent(config)) &&
		(configuredRepos(config).length || config.localProjects)
	)
		throw new Error(
			"Pinned local worker image was not found; run factory doctor (images are never pulled)",
		);
	const broker = new WorktreeProvisioner();
	const worktrees = runtime.worktrees ?? broker;
	const ownerRegistry = config.projectRegistry;
	const enrollment = projectEnrollment(
		config,
		store,
		maintenance.mode !== "normal",
		runtime.trial,
	);
	if (runtime.trial) validateCandidateBindings(config, store, enrollment);
	if (runtime.relocated) {
		const repos =
			enrollment?.currentRuntime().workers.map((w) => w.repo) ??
			configuredRepos(config);
		for (const job of store.jobs()) {
			if (!job.workspace) continue;
			const repo = repos.find(
				(r) => r.projectId === job.key.projectId && r.repoId === job.key.repoId,
			);
			if (!repo)
				throw new Error("Relocation cannot revalidate a recorded worktree");
			await worktrees.validate(job.key, repo, job.workspace);
			if (job.state === "waiting") {
				const input = invocationFor(job);
				const request = job.requestId && store.getDecision(job.requestId);
				const checkpoint = input && readWorkerCheckpoint(input, job.version);
				if (
					!request ||
					checkpoint?.status !== "paused" ||
					request.checkpointId !== checkpoint.checkpointId
				)
					throw new Error("Relocation cannot revalidate a parked checkpoint");
			}
		}
	}
	const registry: ProjectRegistry | undefined = enrollment
		? new RuntimeProjectRegistry(enrollment)
		: ownerRegistry;
	const runtimeRepos = () =>
		enrollment
			? enrollment.currentRuntime().workers.map(({ repo }) => repo)
			: configuredRepos(config);
	const piEnrollment = runtime.trial ? undefined : config.piBroker;
	const piBroker =
		piEnrollment &&
		connectPiBroker(piEnrollment.socketPath, piEnrollment.installationId);
	const capacity = registry ? 2 : 1;
	const hostedExecution = Boolean(
		registry &&
			piBroker &&
			!runtime.createSandbox &&
			(await factoryImageHostedProtocol(config)),
	);
	const controller = new AbortController();
	const catalog = registry
		? new FactoryAgentCatalog({
				store,
				registry,
				operatorId: config.operatorId,
				profileProtocol: runtime.createSandbox
					? 0
					: await factoryImageProfileProtocol(config),
				workerModel: () => settingsService.effective().model,
				managementModels: config.management?.models,
				piInventory: piBroker?.inventory,
				hostedExecution,
				firstMateProjects: config.firstMateProjects,
				redact: () => settingsService.secretsForRedaction(runtime.trial),
			})
		: undefined;
	const scheduleTasks =
		registry &&
		createTaskService({
			store,
			registry,
			allowsRepo: (project, repoId) =>
				workers().some(
					({ repo }) => repo.projectId === project && repo.repoId === repoId,
				),
		});
	const schedules =
		scheduleTasks &&
		new ScheduleService({
			store,
			tasks: scheduleTasks,
			maintenance,
			now: runtime.scheduleNow,
			allowed: (actor, project) =>
				(actor.role === "operator" && actor.id === config.operatorId) ||
				(actor.role === "first-mate" &&
					actor.id === "first-mate" &&
					Boolean(config.management || piBroker) &&
					config.firstMateProjects?.includes(project) === true &&
					Boolean(registry?.project(project))),
		});
	const dispatcher = createCommandDispatcher({
		store,
		catalog,
		settings: settingsService,
		schedules,
		operatorId: config.operatorId,
	});
	const modelProvider =
		piBroker && piEnrollment
			? createPiManagementProvider(piBroker, {
					installationId: piEnrollment.installationId,
				})
			: config.management
				? createFactoryModelProvider(config.management)
				: undefined;
	const localReview = localReviewService(
		config,
		store,
		broker,
		controller.signal,
		registry,
		runtimeRepos,
	);
	let updateServices:
		| Awaited<ReturnType<typeof coordinatorUpdates>>
		| undefined;
	const enrollmentPath =
		runtime.updateEnrollmentPath ??
		process.env.EREGION_FACTORY_UPDATE_ENROLLMENT;
	if (enrollmentPath && localReview && !runtime.trial) {
		try {
			updateServices = await coordinatorUpdates({
				modulePath: enrollmentPath,
				store,
				operatorId: config.operatorId,
				withSnapshot: (packet, use) =>
					localReview.withUpdateCandidate(packet, use),
			});
		} catch {
			output(
				"Self-update installation disabled: trusted updater or enrollment is unavailable",
			);
		}
	}
	const resources = resourceService(config, store, broker, localReview);
	let resourcesInitialised = false;
	if (maintenance.mode === "normal") {
		await resources?.initialise();
		resourcesInitialised = true;
	}
	const displaySecrets = settingsService.secretsForRedaction(runtime.trial);
	const management =
		registry &&
		modelProvider &&
		createManagementRuntime({
			store,
			registry,
			provider: modelProvider,
			operatorId: config.operatorId,
			displaySecrets,
			catalog,
			commands: dispatcher,
			managedProjects: Boolean(config.localProjects?.managedRoot),
			signal: controller.signal,
		});
	const createWorker = (repo: EnrolledRepo) => {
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
				hostedBroker: piBroker,
				authorised: (job) =>
					catalog?.isCurrentAuthority(
						job.key.projectId,
						job.options?.agentProfiles,
						{ ignoreHostedAvailability: true },
					) !== false,
				displaySecrets,
				canStart: (job) => {
					if (maintenance.status().mode !== "normal") return false;
					if (
						!hostedExecution &&
						Object.values(job.options?.agentProfiles?.profiles ?? {}).some(
							(profile) => profile.hosted,
						)
					)
						return false;
					if (!management) return true;
					const task = store.getTask(job.key.taskId);
					return (
						!task ||
						(task.repoPlan && registry
							? currentPlan(registry, task)
							: management.ready(task))
					);
				},
			}),
		};
	};
	const workerCache = new Map<string, ReturnType<typeof createWorker>>();
	const workers = () =>
		runtimeRepos().flatMap((repo) => {
			const worker = workerCache.get(fingerprint({ ...config, repo }));
			return worker ? [worker] : [];
		});
	async function prepareWorker(repo: EnrolledRepo) {
		const key = fingerprint({ ...config, repo });
		if (workerCache.has(key)) return;
		const worker = createWorker(repo);
		await worker.sandbox.verify();
		workerCache.set(key, worker);
	}
	const ownerIds = new Set(
		configuredRepos(config).map((repo) => repo.projectId),
	);
	await Promise.all(
		runtimeRepos().map(async (repo) => {
			try {
				await prepareWorker(repo);
			} catch (error) {
				if (runtime.trial || ownerIds.has(repo.projectId)) throw error;
				output(
					`Managed project ${repo.projectId} blocked: worker preflight failed`,
				);
			}
		}),
	);
	for (const blocker of enrollment?.blockers() ?? [])
		output(`Managed enrollment blocked: ${blocker}`);
	const tasks =
		registry &&
		createTaskService({
			store,
			registry,
			allowsRepo: (projectId, repoId) =>
				workers().some(
					({ repo }) => repo.projectId === projectId && repo.repoId === repoId,
				),
		});
	const repoPlans =
		registry &&
		createRepoPlanService({
			store,
			registry,
			prepareJob: (projectId, repoId, request, hint) => {
				const charter = registry.project(projectId);
				const worker = workers().find(
					({ repo }) => repo.projectId === projectId && repo.repoId === repoId,
				);
				if (!worker || !charter?.actions.includes("create-branch")) return null;
				const target = {
					projectId,
					charterVersion: charter.version,
					workflow: hint,
				} as Task;
				const workflow = selectFactoryWorkflow(
					target,
					charter,
					defaultTriage(target, charter),
				);
				if (
					typeof workflow !== "string" ||
					(isDesignWorkflow(workflow) && !config.dashboard)
				)
					return null;
				return {
					repoId,
					configFingerprint: worker.fingerprint,
					options: {
						request,
						workflow,
						qualityProfile: worker.repo.qualityProfile,
						model: settingsService.effective().model,
						agentProfiles: catalog?.pinWorkflow(projectId, workflow),
					},
				};
			},
		});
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
			triage: management?.triage ?? ((task) => managers.triageTask(task.id)),
			triageReady: management?.ready,
			recommendedProject: () => management?.recommendation()?.projectId,
			attachPlan: (task, proposal) => {
				if (!repoPlans || !management)
					throw new Error("Local repository planning is disabled");
				repoPlans.attachRepoPlan(
					task.id,
					proposal.plan,
					{ role: "project-manager", id: `project-manager:${task.projectId}` },
					proposal.recipeId,
				);
			},
			prepareJob: (task, proposal) => {
				const charter = registry.project(task.projectId);
				const enrolled = workers().filter(
					({ repo }) =>
						repo.projectId === task.projectId &&
						charter?.repos.some(({ id }) => id === repo.repoId) &&
						(!task.repoIds || task.repoIds.includes(repo.repoId)),
				);
				if (!charter?.actions.includes("create-branch") || !proposal)
					return null;
				const workflow = selectFactoryWorkflow(
					task.charterVersion === 0 && task.source.kind === "improvement"
						? { ...task, charterVersion: charter.version }
						: task,
					charter,
					proposal,
				);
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
						model: settingsService.effective().model,
						agentProfiles: catalog?.pinWorkflow(task.projectId, workflow),
					},
				};
			},
		});
	const settings = config.localProjects;
	const managedRoot = settings?.managedRoot;
	const publications: (() => void)[] = [];
	const staticLease = "static-recipe:";
	const staticAttempts = () =>
		maintenance
			.recordedParticipants()
			.filter((id) => id.startsWith(staticLease));
	const runStatic = createIntegrationRunner(
		config.sandbox,
		store.stateDir,
		undefined,
		true,
		{
			starting(id) {
				if (staticAttempts().length)
					throw new Error("Static recipe exit is unconfirmed");
				maintenance.track(`${staticLease}${id}`);
			},
			exited: (id) => maintenance.settle(`${staticLease}${id}`),
		},
	);
	const provisioning =
		managedRoot && enrollment && tasks && repoPlans
			? new ProjectProvisioningService({
					store,
					managedRoot,
					operatorId: config.operatorId,
					signal: controller.signal,
					enrollment,
					prepareWorker: ({ repo }) => prepareWorker(repo),
					publish: (activate) =>
						new Promise<void>((resolve, reject) => {
							if (controller.signal.aborted)
								return reject(new Error("Coordinator stopping"));
							publications.push(() => {
								try {
									if (controller.signal.aborted)
										throw new Error("Coordinator stopping");
									activate();
									resolve();
								} catch (error) {
									reject(error);
								}
							});
						}),
					async scaffold() {
						const result = await runStatic(
							{ ...staticWebVerification, repoIds: [], args: ["--scaffold"] },
							[],
							randomUUID(),
							controller.signal,
						);
						if (result.exitCode !== 0) throw new Error("Scaffold unavailable");
						return record(JSON.parse(result.logs));
					},
					async verify({ repo, preparedBase }) {
						try {
							const result = await runStatic(
								staticWebVerification,
								[
									{
										revision: {
											repoId: repo.repoId,
											headSha: preparedBase,
											baseSha: preparedBase,
										},
										checkout: repo.clonePath,
										changedPaths: [],
									},
								],
								randomUUID(),
								controller.signal,
							);
							if (result.exitCode !== 0)
								return "Scaffold verification failed in the pinned toolchain";
						} catch {
							if (!controller.signal.aborted)
								return "Scaffold verification runner is unavailable; no host fallback";
							throw new Error("Coordinator stopping");
						}
					},
					enqueue(row, draft) {
						const brief = {
							threadId: draft.threadId,
							version: draft.version,
							projectId: row.slug,
							repoIds: [WEB_REPO],
							title: draft.title,
							request: draft.request,
							acceptanceCriteria: draft.acceptanceCriteria,
							workflow: "b" as const,
						};
						const task = tasks.submitChatTask(
							brief,
							`provision:${row.requestId}`,
						);
						return repoPlans.attachChatBrief(task, brief, STATIC_WEB_RECIPE).id;
					},
				})
			: undefined;
	let previewServer: ReturnType<typeof startPreviewServer> | undefined;
	const previewOrigin = (id: string) =>
		`http://p-${id}.localhost:${previewServer?.port ?? settings?.previewPort}`;
	const previewEnabled = (projectId: string) =>
		Boolean(
			settings?.previewProjects.includes(projectId) ||
				enrollment
					?.currentRuntime()
					.workers.some(
						(w) =>
							w.repo.projectId === projectId &&
							w.workerContext.startsWith("managed:"),
					),
		);
	const previews =
		settings && localReview && registry && config.sandbox
			? new PreviewBroker({
					store,
					operatorId: config.operatorId,
					readOnly: () => maintenance.mode !== "normal",
					origin: previewOrigin,
					currentPacket(id) {
						const packet = store.getReviewPacket(id);
						const task = packet && store.getTask(packet.taskId);
						return packet &&
							task &&
							previewEnabled(task.projectId) &&
							currentPlan(registry, task) &&
							store.isCurrentReviewPacket(packet)
							? packet
							: undefined;
					},
					withSnapshot: localReview.withPreviewCandidate,
					toolchainDigest: config.sandbox.image,
					limits: () => {
						const policy = settingsService.effective().localProjects;
						return {
							capacity: policy?.previewCapacity ?? PREVIEW_CAPACITY,
							idleMs: policy?.previewIdleMs ?? PREVIEW_IDLE_MS,
						};
					},
					signal: controller.signal,
					async build(checkout, packet) {
						try {
							const recipe = {
								...staticWebVerification,
								repoIds: packet.candidateSet.map((r) => r.repoId),
								args: ["--preview-bundle"],
							};
							const result = await runStatic(
								recipe,
								[
									{
										revision: packet.candidateSet[0],
										checkout,
										changedPaths: [],
									},
								],
								randomUUID(),
								controller.signal,
							);
							if (result.exitCode !== 0) throw new Error();
							return Buffer.from(result.logs.trimEnd());
						} catch {
							throw new Error(
								"Pinned preview toolchain failed; check the offline recipe image",
							);
						}
					},
				})
			: undefined;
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
	const improvementProvider =
		runtime.improvementProvider ??
		(modelProvider
			? async (
					context: Parameters<ImprovementServiceOptions["provider"]>[0],
				) => {
					const profile = catalog?.resolveAgentProfile({
						agentId: "improvement",
						scope: "portfolio",
					});
					const turnId = randomUUID();
					if (profile) store.pinAgentTurn(turnId, profile);
					return modelProvider.complete(
						"improvement",
						{
							...context,
							replyFormat:
								"Return [] or an array containing one object with targetResource, observedPattern, supportingSummaryIds (use summaryId), predictedBenefit, risk, measure, and rollbackStrategy.",
						},
						(input) => {
							if (!Array.isArray(input) || input.length > 20)
								throw new Error("Invalid improvement model reply");
							return input.map((candidate) => {
								const value = record(candidate);
								if (
									!Array.isArray(value.supportingSummaryIds) ||
									value.supportingSummaryIds.length > 20
								)
									throw new Error("Invalid improvement model reply");
								return {
									targetResource: text(
										value.targetResource,
										"improvement target resource",
										1_024,
									),
									observedPattern: text(
										value.observedPattern,
										"improvement observation",
										1_024,
									),
									supportingSummaryIds: value.supportingSummaryIds.map((id) =>
										text(id, "improvement summary ID", 256),
									),
									predictedBenefit: text(
										value.predictedBenefit,
										"improvement predicted benefit",
										1_024,
									),
									risk: text(value.risk, "improvement risk", 1_024),
									measure: text(value.measure, "improvement measure", 1_024),
									rollbackStrategy: text(
										value.rollbackStrategy,
										"improvement rollback strategy",
										1_024,
									),
								};
							});
						},
						controller.signal,
						profile,
						{
							taskId: turnId,
							jobId: turnId,
							attempt: 1,
							phaseId: "improvement",
						},
					);
				}
			: undefined);
	const chatCommands =
		management && localReview && registry && tasks && repoPlans
			? createChatCommands({
					store,
					registry,
					operatorId: config.operatorId,
					tasks,
					repoPlans,
					provisioning,
					updateInstallation: (id) => updateServices?.build.installationFor(id),
					updateInstallationIds: updateServices?.build.installationIds(),
				})
			: undefined;
	const resourcesForImprovement = new Map(config.improvement?.allowedResources);
	for (const id of updateServices?.build.installationIds() ?? []) {
		const target = updateServices!.build.installationFor(id)!;
		resourcesForImprovement.set(target.projectId, [
			...(resourcesForImprovement.get(target.projectId) ?? []),
			SELF_FIX_RESOURCE,
		]);
	}
	const improvement =
		resourcesForImprovement.size && improvementProvider
			? createImprovementService({
					store,
					provider: improvementProvider,
					allowedResources: resourcesForImprovement,
				})
			: undefined;
	const stop = () => controller.abort();
	if (runtime.signal?.aborted) stop();
	runtime.signal?.addEventListener("abort", stop, { once: true });
	let dashboard: ReturnType<typeof startDashboard> | undefined;
	let ingress: ReturnType<typeof startIngress> | undefined;
	const managementTurns = new Set<Promise<void>>();
	const verifications = new Map<string, Promise<void>>();
	const lastVerificationCheck = new Map<string, number>();
	let nextVerification = 0;
	let improvementTurn: Promise<unknown> | undefined;
	let resourceTurn: Promise<void> | undefined;
	let nextResourceCheck = 0;
	let nextImprovementInbox = 0;
	let provisionTurn: Promise<unknown> | undefined;
	let previewTurn: Promise<unknown> | undefined;
	let updateTurn: Promise<unknown> | undefined;
	let nextUpdateCheck = 0;
	let nextProvision = 0;
	let nextRecovery = 0;
	let normalTick = false;
	maintenance.participants = () => [
		...(normalTick ? ["timer:coordinator"] : []),
		...(provisionTurn ? ["broker:provision"] : []),
		...(previewTurn ? ["broker:preview"] : []),
		...(updateTurn ? ["broker:update"] : []),
		...(improvementTurn ? ["broker:improvement"] : []),
		...(resourceTurn ? ["broker:resources"] : []),
		...(managementTurns.size ? ["broker:management"] : []),
		...[...verifications.keys()].map((id) => `verify:${id}`),
	];
	try {
		if (previews && settings) {
			previewServer = startPreviewServer(
				previews,
				settings.previewPort,
				previewOrigin,
				() => maintenance.mode === "normal",
			);
			output(`Factory private previews use *.localhost:${previewServer.port}`);
		}
		if (config.ingress && tasks) {
			ingress = startIngress(
				config.ingress.sources,
				tasks,
				config.ingress.port,
				() => maintenance.admit("ingress"),
			);
			output(`Factory webhook receiver at http://127.0.0.1:${ingress.port}`);
		}
		dashboard = config.dashboard
			? startDashboard(
					createFactoryDashboard({
						secret: config.dashboard.secret,
						maintenance,
						serviceStatus: runtime.serviceStatus,
						applyServiceSettings: runtime.applyServiceSettings,
						settings: settingsService,
						agentCatalog: catalog,
						dispatcher,
						store,
						tasks,
						registry,
						management,
						previews,
						previewEnabled,
						chatCommands,
						localReview,
						updates: updateServices?.approvals,
						updateHistory:
							updateServices && (() => updateServices!.receiver.history()),
						resources,
						resourceEnrollments: config.improvement?.localResources,
						capabilities: {
							management: config.managementCapability ?? "disabled",
							improvement: improvement ? "model-backed" : "disabled",
							ingress: config.ingress ? "enabled" : "disabled",
							release: release ? "enabled" : "disabled",
						},
						sources: config.ingress?.sources,
						release,
						actor: { id: config.operatorId, role: "operator" },
						allowsScope: (scope) =>
							!scope.repoId && registry
								? Boolean(registry.project(scope.projectId))
								: workers().some(
										({ repo }) =>
											repo.projectId === scope.projectId &&
											(!scope.repoId || repo.repoId === scope.repoId),
									),
					}),
					config.dashboard.port,
				)
			: undefined;
		runtime.onReady?.();
		output(
			dashboard
				? `Factory coordinator started; dashboard at http://127.0.0.1:${dashboard.port}`
				: "Factory coordinator started",
		);
		output(
			`Factory management: ${config.managementCapability ?? "disabled"}; improvement: ${improvement ? "model-backed" : "disabled"}`,
		);
		let nextSweep = 0;
		while (!controller.signal.aborted) {
			try {
				const now = Date.now();
				if (maintenance.mode !== "frozen") {
					for (const publish of publications.splice(0)) publish();
					if (now >= nextRecovery) {
						nextRecovery = now + 5000;
						await reconcileParticipants();
					}
				}
				if (maintenance.mode === "normal") {
					normalTick = true;
					try {
						if (!resourcesInitialised) {
							await resources?.initialise();
							resourcesInitialised = true;
						}
						if (maintenance.mode === "normal") await tickNormal(now);
					} finally {
						normalTick = false;
					}
				}
				if (maintenance.mode !== "normal")
					await Promise.allSettled(
						workers().map(({ service }) => service.stopHosted()),
					);
				if (maintenance.mode !== "frozen") {
					const results = await Promise.allSettled(
						workers().map(({ service }) => service.tick()),
					);
					if (results.some(({ status }) => status === "rejected"))
						throw new Error("A worker tick failed");
				}
				runtime.onHealth?.(true);
			} catch {
				runtime.onHealth?.(false);
				output("Factory tick failed; inspect status and the configured runner");
			}
			runtime.onTick?.();
			await delay(500, undefined, { signal: controller.signal }).catch(
				() => {},
			);
		}

		async function reconcileParticipants() {
			if (!previewTurn && !provisionTurn) {
				for (const lease of staticAttempts().slice(0, 1)) {
					if (
						await confirmedIntegrationExit(
							config.sandbox,
							store.stateDir,
							lease.slice(staticLease.length),
						)
					)
						maintenance.settle(lease);
				}
			}
			if (maintenance.mode !== "draining") return;
			for (const attempt of store
				.unsettledVerifications()
				.filter(({ task }) => !verifications.has(task))
				.slice(0, 8)) {
				if (
					await confirmedIntegrationExit(
						config.sandbox,
						store.stateDir,
						attempt.id,
					)
				)
					store.blockVerification(
						attempt.task,
						"Interrupted verification exited without trusted evidence; no automatic replay",
						Date.now(),
						{ id: attempt.id, uncertain: false },
					);
			}
			if (release && !maintenance.hasActiveMutations)
				for (const { requestId } of store.unsettledReleases().slice(0, 8))
					await release.reconcileReserved(requestId);
		}

		async function tickNormal(now: number) {
			if (updateServices && !updateTurn && now >= nextUpdateCheck) {
				nextUpdateCheck = now + 5000;
				updateTurn = (async () => {
					await updateServices!.approvals.deliver();
					const { policy, revision } = quickFixPolicyAt(store);
					if (
						management &&
						chatCommands &&
						revision &&
						policy.enabled &&
						maintenance.mode === "normal"
					) {
						const sponsored = new Set(
							store.tasks().map((task) => task.selfUpdate?.proposalId),
						);
						const proposal = store
							.improvementProposals()
							.find(
								(proposal) =>
									proposal.subject?.kind === "self-fix" &&
									proposal.projectId === policy.projectId &&
									!sponsored.has(proposal.proposalId),
							);
						if (
							proposal &&
							(await management.considerSelfFix({
								projectId: proposal.projectId,
								subjectId: proposal.proposalId,
								policyRevision: revision,
								stage: "sponsor",
								summary: proposal.observedPattern,
							})) &&
							maintenance.mode === "normal"
						) {
							try {
								chatCommands.sponsorSelfFix(FIRST_MATE, {
									proposalId: proposal.proposalId,
									proposalVersion: proposal.version,
									submissionId: proposal.proposalId,
								});
							} catch {
								/* Show an operator-start-required proposal in Updates. */
							}
						}
						const pending = store
							.decisions()
							.find(
								(decision) =>
									decision.status === "pending" &&
									decision.kind === "update_install" &&
									decision.scope.projectId === policy.projectId,
							);
						if (pending?.kind === "update_install") {
							const { candidateId, artifactDigest } = pending.payload;
							if (
								(
									await updateServices!.approvals.evaluateQuickFix(
										candidateId,
										revision,
									)
								).eligible &&
								(await management.considerSelfFix({
									projectId: pending.scope.projectId,
									subjectId: candidateId,
									policyRevision: revision,
									stage: "install",
									summary: `Trusted checks and exact display-copy classification passed. Approved artifact would be ${artifactDigest}.`,
								})) &&
								maintenance.mode === "normal"
							) {
								try {
									await updateServices!.approvals.approveQuickFixInstall(
										FIRST_MATE,
										{
											candidateId,
											policyRevision: revision,
											submissionId: candidateId,
										},
									);
								} catch {
									/* Leave the versioned decision in the operator inbox. */
								}
							}
						}
					}
					if (maintenance.mode !== "normal") return;
					const requested = new Set(
						store
							.decisions()
							.flatMap((decision) =>
								decision.kind === "update_install"
									? [decision.payload.candidateId]
									: [],
							),
					);
					for (const task of store.tasks("review-ready")) {
						const target = task.selfUpdate?.targetInstallationId;
						const packet = target && store.latestReviewPacket(task.id);
						if (
							!packet ||
							!target ||
							store
								.updateCandidates(target)
								.some(
									(candidate) =>
										candidate.packetId === packet.packetId &&
										requested.has(candidate.candidateId),
								)
						)
							continue;
						try {
							const candidate = await updateServices!.build.stageUpdate({
								packetId: packet.packetId,
								packetVersion: packet.version,
								targetInstallationId: target,
							});
							updateServices!.approvals.requestUpdateApproval(
								candidate.candidateId,
							);
							break;
						} catch (error) {
							store.recordUpdateBlocker(
								task.id,
								error instanceof Error
									? `Self-update packaging blocked: ${error.message}`.slice(
											0,
											1024,
										)
									: "Self-update packaging blocked",
								Date.now(),
							);
						}
					}
				})()
					.catch(() =>
						output(
							"Update handoff unavailable; will retry without replaying installation",
						),
					)
					.finally(() => {
						updateTurn = undefined;
					});
			} else if (!updateServices) {
				for (const task of store
					.tasks("review-ready")
					.filter((entry) => entry.selfUpdate))
					store.recordUpdateBlocker(
						task.id,
						"Self-update installation disabled: no trusted updater and recoverable baseline are enrolled",
						now,
					);
			}
			if (
				provisioning &&
				!provisionTurn &&
				!previewTurn &&
				!staticAttempts().length &&
				now >= nextProvision
			) {
				const pending = store
					.provisions()
					.find(
						(row) => !["implementation-queued", "blocked"].includes(row.phase),
					);
				if (pending)
					provisionTurn = provisioning
						.reconcileProvision(pending.requestId)
						.catch(() => {
							nextProvision = Date.now() + 5000;
							if (!controller.signal.aborted)
								output("Managed project reconciliation will retry");
						})
						.finally(() => {
							provisionTurn = undefined;
						});
			}
			if (previews) {
				previews.sweep();
				if (!previewTurn && !provisionTurn && !staticAttempts().length) {
					const packet = store
						.tasks("review-ready")
						.filter((t) => previewEnabled(t.projectId))
						.map((t) => store.latestReviewPacket(t.id))
						.find(
							(p) =>
								p &&
								store.isCurrentReviewPacket(p) &&
								(!previews.view(p.packetId) ||
									previews.view(p.packetId)?.state === "preparing"),
						);
					if (packet)
						previewTurn = previews
							.preparePreview(packet.packetId, STATIC_WEB_RECIPE)
							.catch(() => output("Preview preparation failed"))
							.finally(() => {
								previewTurn = undefined;
							});
				}
			}
			if (now >= nextSweep) {
				nextSweep = now + 86_400_000;
				for (const job of store.jobs()) {
					const worker = workers().find(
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
				const report = await sweepRetention(
					store,
					now,
					settingsService.effective().retention ?? DEFAULT_RETENTION,
				);
				if (report.pressure)
					output("Factory retention quota exceeded; protected files kept");
			}
			if (maintenance.mode !== "normal") return;
			if (improvement && !improvementTurn) {
				const claim = store.claimImprovementReview(
					now,
					DEFAULT_IMPROVEMENT_REVIEW_INTERVAL_MS,
				);
				if (claim)
					improvementTurn = improvement
						.runImprovementReview(now)
						.then((proposals) => {
							store.finishImprovementReview(claim, Date.now(), true);
							if (proposals.length)
								output(
									`Factory improvement review recorded ${proposals.length} proposal(s)`,
								);
						})
						.catch(() => {
							store.finishImprovementReview(claim, Date.now(), false);
							if (!controller.signal.aborted)
								output("Factory improvement review failed; backing off");
						})
						.finally(() => {
							improvementTurn = undefined;
						});
			}
			if (improvement && now >= nextImprovementInbox) {
				nextImprovementInbox = now + 1_000;
				for (const proposal of store.improvementProposals()) {
					if (
						config.improvement?.allowedResources
							.get(proposal.projectId)
							?.includes(proposal.targetResource)
					)
						requestImprovement(
							store,
							proposal.proposalId,
							{ role: "operator", id: config.operatorId },
							now,
						);
				}
			}
			if (resources && !resourceTurn && now >= nextResourceCheck) {
				nextResourceCheck = now + 2_000;
				resourceTurn = resources
					.tick(now)
					.catch(() => output("Factory local resource review failed"))
					.finally(() => {
						resourceTurn = undefined;
					});
			}
			// Admissions use only settled model turns; worker polling never waits for the model.
			if (management) {
				const pending = management
					.tick(now)
					.catch(() => {
						if (!controller.signal.aborted)
							output("Factory management tick failed");
					})
					.finally(() => managementTurns.delete(pending));
				managementTurns.add(pending);
			}
			if (localReview && registry && now >= nextVerification) {
				nextVerification = now + 2_000;
				// Auditing settled packets must not starve newly completed candidates.
				const candidates = store
					.tasks()
					.filter(({ recipe }) => recipe)
					.sort(
						(a, b) =>
							(lastVerificationCheck.get(a.id) ?? 0) -
							(lastVerificationCheck.get(b.id) ?? 0),
					);
				for (const task of candidates) {
					if (verifications.has(task.id)) continue;
					if (
						!currentPlan(registry, task) &&
						(task.state === "queued" || task.state === "running")
					) {
						store.blockVerification(
							task.id,
							"Enrolled integration recipe or project charter changed",
							now,
						);
						continue;
					}
					if (
						verifications.size >= 2 ||
						!["blocked", "review-ready"].includes(task.state) ||
						!store
							.jobsForTask(task.id)
							.every(({ state, closed }) => state === "completed" && closed)
					)
						continue;
					lastVerificationCheck.set(task.id, now);
					verifications.set(
						task.id,
						localReview
							.verifyLocalTask(task.id)
							.then((packet) => {
								if (packet && !task.selfUpdate)
									localReview.requestLocalReview(packet.packetId);
							})
							.catch(() => {
								if (!controller.signal.aborted)
									output("Factory local review validation failed");
							})
							.finally(() => verifications.delete(task.id)),
					);
				}
			}
			if (maintenance.status().mode === "normal") {
				await schedules?.tickSchedules(runtime.scheduleNow?.() ?? Date.now());
				await scheduler?.tickScheduler(now);
			}
		}
	} finally {
		stop();
		const listeners = [
			ingress?.stop(false),
			dashboard?.stop(false),
			previewServer?.stop(false),
		];
		previews?.close();
		await Promise.allSettled(
			workers().map(({ service }) => service.stopHosted()),
		);
		for (const publish of publications.splice(0)) publish();
		await Promise.allSettled([
			provisionTurn,
			previewTurn,
			...managementTurns,
			...verifications.values(),
			improvementTurn,
			resourceTurn,
			updateTurn,
			...listeners,
		]);
		maintenance.participants = undefined;
		runtime.signal?.removeEventListener("abort", stop);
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
