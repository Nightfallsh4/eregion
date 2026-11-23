import {
	DISPLAY_COPY_PATH,
	isFirstMate,
	quickFixPolicyAt,
} from "./quick-fix-policy.js";
import type { AuthenticatedActor, Task, TaskBrief } from "./contracts.js";
import type { FactoryAgentCatalog, ProfileEdit } from "./agent-catalog.js";
import {
	agentCapabilities,
	assertOperator,
	bindPermission,
	mayRequestGrant,
	mayRevokeGrant,
} from "./delegation.js";
import type {
	FactorySettingsService,
	SettingsChange,
	SettingsProposal,
} from "./settings-service.js";
import { chatDigest } from "./conversations.js";
import type { ProjectRegistry } from "./projects.js";
import { STATIC_WEB_RECIPE } from "./project-recipes.js";
import type {
	ProjectProvisioningService,
	RequestProject,
} from "./provisioning.js";
import type { RepoPlanService } from "./repo-plan.js";
import type { FactoryStore } from "./store.js";
import type { TaskService } from "./tasks.js";

export interface StartChatTask {
	threadId: string;
	briefVersion: number;
	submissionId: string;
}

export interface StartSelfUpdate extends StartChatTask {
	targetInstallationId: string;
}

export function createChatCommands(options: {
	store: FactoryStore;
	registry: ProjectRegistry;
	operatorId: string;
	tasks: TaskService;
	repoPlans: RepoPlanService;
	provisioning?: ProjectProvisioningService;
	updateInstallation?: (
		id: string,
	) => import("./update-build.js").TrustedInstallation | undefined;
	updateInstallationIds?: string[];
	now?: () => number;
}) {
	const {
		store,
		registry,
		operatorId,
		tasks,
		repoPlans,
		now = Date.now,
	} = options;
	return {
		projectRecipes: options.provisioning ? [STATIC_WEB_RECIPE] : [],
		updateInstallationIds: options.updateInstallationIds ?? [],
		requestProject(actor: AuthenticatedActor, input: RequestProject) {
			if (!options.provisioning)
				throw new Error("Managed project provisioning is not enrolled");
			return options.provisioning.requestProject(actor, input);
		},
		startTask(actor: AuthenticatedActor, input: StartChatTask): Task {
			if (actor.role !== "operator" || actor.id !== operatorId)
				throw new Error("Operator authentication required");
			if (!Number.isSafeInteger(input.briefVersion) || input.briefVersion <= 0)
				throw new Error("Invalid brief version");
			const { threadId, briefVersion, submissionId } = input;
			const chat = store.conversations;
			const result = chat.idempotent<{ task: Task } | { blocked: string }>(
				actor,
				submissionId,
				["start", threadId, briefVersion],
				() => {
					const brief = chat.startBrief(actor, threadId, briefVersion);
					const block = (reason: string) => {
						chat.recordStartBlock(brief.threadId, reason, now());
						return { blocked: reason };
					};
					const charter = registry.project(brief.projectId);
					if (
						!charter?.actions.includes("create-branch") ||
						brief.repoIds.some(
							(repoId) => !registry.allowsRepo(brief.projectId, repoId),
						)
					)
						return block(
							"Start blocked: the brief is outside the current project charter",
						);
					if (!brief.repoIds.length)
						return block(
							"Start blocked: select the exact repository or repositories in a new brief before starting",
						);
					const recipes = (charter.integrationRecipes ?? []).filter(
						(r) =>
							r.repoIds.length === brief.repoIds.length &&
							r.repoIds.every((repoId) => brief.repoIds.includes(repoId)),
					);
					if (recipes.length !== 1)
						return block(
							"Start blocked: enroll exactly one trusted verification recipe for the selected repositories, then save a new brief version",
						);
					const [recipe] = recipes;
					const task = tasks.submitChatTask(
						brief,
						`chat:${chatDigest([actor.id, threadId, briefVersion])}`,
					);
					const parent = repoPlans.attachChatBrief(task, brief, recipe.id);
					chat.linkTask(threadId, briefVersion, parent.id, now());
					return { task: parent };
				},
			);
			if ("blocked" in result) throw new Error(result.blocked);
			return result.task;
		},
		sponsorSelfFix(
			actor: AuthenticatedActor,
			input: {
				proposalId: string;
				proposalVersion: number;
				submissionId: string;
			},
		): Task {
			if (
				!isFirstMate(actor) ||
				!/^[a-zA-Z0-9_-]{1,128}$/.test(input.submissionId)
			)
				throw new Error("First Mate sponsorship is required");
			return store.settingsTransaction(() => {
				const proposal = store.getImprovementProposal(input.proposalId);
				if (
					proposal?.subject?.kind !== "self-fix" ||
					proposal.version !== input.proposalVersion
				)
					throw new Error("A current self-fix proposal is required");
				const previous = store
					.tasks()
					.find((task) => task.selfUpdate?.proposalId === proposal.proposalId);
				if (previous) return previous;
				const { revision, policy } = quickFixPolicyAt(store);
				if (
					!revision ||
					!policy.enabled ||
					proposal.projectId !== policy.projectId
				)
					throw new Error(
						"An explicit operator start is required for this proposal",
					);
				const enrollment = options.updateInstallation?.(policy.installationId);
				if (!enrollment || enrollment.projectId !== proposal.projectId)
					throw new Error("Self-fix installation is not enrolled");
				const used = store
					.tasks()
					.filter(
						(task) => task.selfUpdate?.sponsorship?.policyRevision === revision,
					);
				if (
					used.some(
						(task) =>
							task.selfUpdate?.sponsorship?.submissionId === input.submissionId,
					) ||
					used.length >= policy.maxStarts
				)
					throw new Error(
						"First Mate self-fix start budget exhausted or replayed",
					);
				const charter = registry.project(proposal.projectId);
				const recipes = charter?.integrationRecipes?.filter(
					(recipe) =>
						recipe.repoIds.length === 1 &&
						recipe.repoIds[0] === enrollment.repoId,
				);
				if (
					!charter?.actions.includes("create-branch") ||
					recipes?.length !== 1
				)
					throw new Error(
						"Self-fix needs one owner-approved verification recipe",
					);
				const brief: TaskBrief = {
					threadId: proposal.proposalId,
					version: proposal.version,
					projectId: proposal.projectId,
					repoIds: [enrollment.repoId],
					title: "Self-fix: dashboard display copy",
					request: `Improve visible plain-text labels in ${DISPLAY_COPY_PATH}. Observed issue: ${proposal.observedPattern}`,
					acceptanceCriteria: [
						"Preserve the existing JSON keys and use plain text only",
						"The enrolled verification recipe passes",
					],
				};
				const task = tasks.submitChatTask(
					brief,
					`self-fix:${proposal.proposalId}`,
					{
						targetInstallationId: enrollment.installationId,
						threadId: brief.threadId,
						briefVersion: brief.version,
						baseReleaseId: enrollment.activeRelease.releaseId,
						baseSourceCommit: enrollment.activeRelease.localSourceCommit,
						proposalId: proposal.proposalId,
						sponsorship: {
							policyRevision: revision,
							submissionId: input.submissionId,
						},
					},
				);
				const planned = repoPlans.attachChatBrief(task, brief, recipes[0].id);
				store.recordCommandEvent(
					now(),
					proposal.projectId,
					"update.self-fix.sponsor",
					"applied",
				);
				return planned;
			});
		},
		startSelfUpdate(actor: AuthenticatedActor, input: StartSelfUpdate): Task {
			if (actor.role !== "operator" || actor.id !== operatorId)
				throw new Error("Operator authentication required");
			if (
				!Number.isSafeInteger(input.briefVersion) ||
				input.briefVersion <= 0 ||
				typeof input.targetInstallationId !== "string" ||
				!/^[a-zA-Z0-9_-]{1,100}$/.test(input.targetInstallationId)
			)
				throw new Error("Invalid self-update request");
			const { threadId, briefVersion, targetInstallationId, submissionId } =
				input;
			const chat = store.conversations;
			const result = chat.idempotent<{ task: Task } | { blocked: string }>(
				actor,
				submissionId,
				["self-update", threadId, briefVersion, targetInstallationId],
				() => {
					const brief = chat.startBrief(actor, threadId, briefVersion);
					const block = (reason: string) => {
						chat.recordStartBlock(brief.threadId, reason, now());
						return { blocked: reason };
					};
					const charter = registry.project(brief.projectId);
					const enrollment = options.updateInstallation?.(targetInstallationId);
					if (
						!enrollment ||
						enrollment.projectId !== brief.projectId ||
						enrollment.repoId !== brief.repoIds[0] ||
						!charter?.actions.includes("create-branch") ||
						brief.repoIds.length !== 1 ||
						brief.repoIds.some(
							(repoId) => !registry.allowsRepo(brief.projectId, repoId),
						)
					)
						return block(
							"Self-update blocked: select one enrolled Eregion repository in a current brief",
						);
					const recipes = (charter.integrationRecipes ?? []).filter(
						(recipe) =>
							recipe.repoIds.length === 1 &&
							recipe.repoIds[0] === brief.repoIds[0],
					);
					if (recipes.length !== 1)
						return block(
							"Self-update blocked: enroll exactly one trusted Eregion verification recipe before starting",
						);
					const task = tasks.submitChatTask(
						brief,
						`self-update:${chatDigest([
							actor.id,
							threadId,
							briefVersion,
							targetInstallationId,
						])}`,
						{
							targetInstallationId,
							threadId,
							briefVersion,
							baseReleaseId: enrollment.activeRelease.releaseId,
							baseSourceCommit: enrollment.activeRelease.localSourceCommit,
						},
					);
					const parent = repoPlans.attachChatBrief(task, brief, recipes[0].id);
					chat.linkTask(threadId, briefVersion, parent.id, now());
					return { task: parent };
				},
			);
			if ("blocked" in result) throw new Error(result.blocked);
			return result.task;
		},
	};
}
export type ChatCommands = ReturnType<typeof createChatCommands>;

export type OperatorOperation =
	| "chat.topics"
	| "chat.messages"
	| "chat.briefs"
	| "chat.new-project-brief"
	| "chat.start"
	| "chat.self-update"
	| "chat.create-project"
	| "task.submit"
	| "task.cancel"
	| "decision.request"
	| "decision.resolve"
	| "preview.open"
	| "preview.stop"
	| "source.pause"
	| "release.draft"
	| "release.request"
	| "release.apply";
/** Preserve existing operation-specific consent and version checks behind the operator command gate. */
export function dispatchOperatorOperation<T>(
	actor: AuthenticatedActor,
	operatorId: string,
	_operation: OperatorOperation,
	execute: () => T,
): T {
	assertOperator(actor, operatorId);
	return execute();
}

export interface PermissionCommand {
	action: "permission.request" | "permission.revoke";
	scope: string;
	agentId: string;
	tool: string;
	expectedRevision: number;
	expectedPolicyVersion: number;
	nonce: string;
}
type ScheduleService = import("./schedules.js").ScheduleService;
export type ScheduleCommand =
	| ({ action: "schedule.save" } & import("./schedules.js").ScheduleProposal)
	| {
			action: "schedule.pause";
			scheduleId: string;
			expectedVersion: number;
			paused: boolean;
	  }
	| { action: "schedule.archive"; scheduleId: string; expectedVersion: number };

export type AgentCommand =
	| PermissionCommand
	| (ProfileEdit & { action: "profile.change"; nonce: string });
export type CommandResult =
	| {
			status: "applied";
			revision?: number;
			policyVersion?: number;
			settings?: SettingsChange;
			schedule?: import("./schedules.js").Schedule;
	  }
	| { status: "blocked"; reason: string; settings?: SettingsChange }
	| { status: "staged"; settings: SettingsChange }
	| { status: "pending"; decisionId: string }
	| {
			status: "fencing";
			policyVersion?: number;
			revision?: number;
			jobIds: string[];
	  };
const identifier = /^[a-zA-Z0-9:_-]{1,128}$/;
const obj = (value: unknown): value is Record<string, unknown> =>
	Boolean(value && typeof value === "object" && !Array.isArray(value));
const posVersion = (value: unknown) =>
	Number.isSafeInteger(value) && Number(value) > 0;

export function parseAgentCommand(value: unknown): AgentCommand {
	if (
		!obj(value) ||
		typeof value.agentId !== "string" ||
		!identifier.test(value.agentId) ||
		typeof value.scope !== "string" ||
		!identifier.test(value.scope) ||
		typeof value.nonce !== "string" ||
		!identifier.test(value.nonce) ||
		!posVersion(value.expectedRevision)
	)
		throw new Error("Invalid scoped command envelope");
	const common = ["action", "scope", "agentId", "expectedRevision", "nonce"];
	if (
		value.action === "profile.change" &&
		obj(value.patch) &&
		Object.keys(value).every((key) => [...common, "patch"].includes(key))
	)
		return value as unknown as AgentCommand;
	if (
		(value.action === "permission.request" ||
			value.action === "permission.revoke") &&
		typeof value.tool === "string" &&
		identifier.test(value.tool) &&
		posVersion(value.expectedPolicyVersion) &&
		Object.keys(value).every((key) =>
			[...common, "tool", "expectedPolicyVersion"].includes(key),
		)
	)
		return value as unknown as AgentCommand;
	throw new Error("Unknown action or unexpected command field");
}

export function parseScheduleCommand(value: unknown): ScheduleCommand {
	if (!obj(value)) throw new Error("Invalid schedule command");
	const { action, scheduleId, expectedVersion } = value;
	const common = ["action", "scheduleId", "expectedVersion"];
	const versioned =
		typeof scheduleId === "string" &&
		identifier.test(scheduleId) &&
		posVersion(expectedVersion);
	const keys = Object.keys(value);
	if (
		action === "schedule.save" &&
		(versioned ||
			(scheduleId === undefined && expectedVersion === undefined)) &&
		typeof value.cron === "string" &&
		obj(value.taskTemplate) &&
		typeof value.submissionId === "string" &&
		keys.every((k) =>
			[...common, "cron", "taskTemplate", "submissionId"].includes(k),
		)
	)
		return value as unknown as ScheduleCommand;
	if (
		versioned &&
		((action === "schedule.archive" && keys.every((k) => common.includes(k))) ||
			(action === "schedule.pause" &&
				typeof value.paused === "boolean" &&
				keys.every((k) => [...common, "paused"].includes(k))))
	)
		return value as unknown as ScheduleCommand;
	throw new Error("Invalid schedule command or unexpected field");
}

export function createCommandDispatcher({
	store,
	catalog,
	operatorId,
	settings,
	schedules,
	admit,
	now = Date.now,
}: {
	store: FactoryStore;
	catalog?: FactoryAgentCatalog;
	operatorId: string;
	settings?: FactorySettingsService;
	schedules?: ScheduleService;
	admit?: () => void;
	now?: () => number;
}) {
	function requestPermissionChange(
		actor: AuthenticatedActor,
		command: PermissionCommand,
	) {
		const {
			agentId,
			scope,
			tool,
			nonce,
			expectedRevision,
			expectedPolicyVersion,
		} = command;
		if (
			!catalog ||
			command.action !== "permission.request" ||
			!mayRequestGrant(catalog, actor, agentId, scope, tool)
		)
			throw new Error("Permission request is not delegated in this scope");
		const profile = catalog.resolveAgentProfile({ agentId, scope });
		const before = catalog.permission(agentId, scope);
		if (
			profile.revision !== expectedRevision ||
			before.version !== expectedPolicyVersion
		)
			throw new Error("Stale agent profile or policy revision");
		const after = catalog.permissionTransition(
			agentId,
			scope,
			tool,
			before,
			true,
		);
		const timestamp = now();
		const expiresAt = timestamp + 30 * 60_000;
		const payload = bindPermission(actor, operatorId, nonce, expiresAt, {
			agentId,
			projectId: scope,
			tool,
			profileRevision: profile.revision,
			profileDigest: profile.digest,
			charterVersion: catalog.charterVersion(scope),
			before,
			after,
			beforeTools: catalog.toolsForPolicy(agentId, scope, before),
			afterTools: catalog.toolsForPolicy(agentId, scope, after),
		});
		return store.openAgentPermission(
			{
				kind: "agent_permission",
				payload,
				scope: { projectId: scope, taskId: `agent-profile:${agentId}` },
				requester: actor,
				assignee: operatorId,
				reason: "Confirm exact workflow capability grant",
				expiresAt,
			},
			timestamp,
		);
	}
	function fencing() {
		return store
			.jobs("running")
			.filter(
				(job) =>
					job.cancelRequested &&
					catalog?.isCurrentAuthority(
						job.key.projectId,
						job.options?.agentProfiles,
					) === false,
			)
			.map(({ key, version }) => ({
				jobId: key.jobId,
				projectId: key.projectId,
				version,
			}));
	}
	function applyCommand(
		actor: AuthenticatedActor,
		value: unknown,
	): CommandResult {
		try {
			admit?.();
			if (
				obj(value) &&
				typeof value.action === "string" &&
				value.action.startsWith("schedule.")
			) {
				if (!schedules) throw new Error("Schedules are unavailable");
				const command = parseScheduleCommand(value);
				const schedule =
					command.action === "schedule.save"
						? schedules.saveSchedule(actor, command)
						: command.action === "schedule.pause"
							? schedules.setSchedulePaused(actor, command)
							: schedules.archive(actor, command);
				return { status: "applied", revision: schedule.version, schedule };
			}
			if (obj(value) && value.action === "settings.change") {
				assertOperator(actor, operatorId);
				if (
					!settings ||
					Object.keys(value).some(
						(key) =>
							![
								"action",
								"expectedRevision",
								"expectedStagedRevision",
								"patch",
								"submissionId",
							].includes(key),
					)
				)
					throw new Error("Settings command unavailable");
				const result = settings.proposeSettingsChange(
					actor,
					value as unknown as SettingsProposal,
				);
				return result.status === "applied"
					? { status: "applied", revision: result.revision, settings: result }
					: result.status === "staged"
						? { status: "staged", settings: result }
						: {
								status: "blocked",
								reason: result.message ?? "Settings rejected",
								settings: result,
							};
			}
			if (!catalog) throw new Error("Agent catalogue is unavailable");
			const command = parseAgentCommand(value);
			if (!catalog.canView(actor, command.scope))
				throw new Error("Scope is not delegated");
			return store.settingsTransaction(() => {
				const id = JSON.stringify([actor.role, actor.id]);
				const fingerprint = chatDigest(command);
				const replay = store.savedCommand<CommandResult>(id, command.nonce);
				if (replay) {
					if (replay.fingerprint !== fingerprint)
						return {
							status: "blocked",
							reason: "Command nonce already binds different input",
						};
					if (replay.result.status !== "fencing") return replay.result;
					const pending = fencing().filter(
						(row) =>
							replay.result.status === "fencing" &&
							replay.result.jobIds.includes(row.jobId),
					);
					return pending.length
						? replay.result
						: { status: "applied", policyVersion: replay.result.policyVersion };
				}
				let result: CommandResult;
				if (command.action === "profile.change") {
					const profile = catalog.editProfile(actor, command);
					result = { status: "applied", revision: profile.revision };
				} else if (command.action === "permission.request") {
					result = {
						status: "pending",
						decisionId: requestPermissionChange(actor, command).requestId,
					};
				} else {
					const {
						agentId,
						scope,
						tool,
						expectedRevision,
						expectedPolicyVersion,
					} = command;
					if (
						!mayRevokeGrant(catalog, actor, agentId, scope, tool) ||
						catalog.resolveAgentProfile({ agentId, scope }).revision !==
							expectedRevision
					)
						throw new Error("Revocation is not delegated or profile is stale");
					const policy = catalog.applyPermission(
						agentId,
						scope,
						tool,
						expectedPolicyVersion,
						false,
					);
					for (const job of store
						.jobs()
						.filter(
							(job) =>
								!job.closed &&
								job.key.projectId === scope &&
								!catalog.isCurrentAuthority(scope, job.options?.agentProfiles),
						))
						store.cancelJob(job.key, now());
					const jobs = fencing().filter((job) => job.projectId === scope);
					result = jobs.length
						? {
								status: "fencing",
								policyVersion: policy.version,
								jobIds: jobs.map(({ jobId }) => jobId),
							}
						: { status: "applied", policyVersion: policy.version };
				}
				store.saveCommand(id, command.nonce, fingerprint, result);
				store.recordCommandEvent(
					now(),
					command.scope,
					command.action,
					result.status,
				);
				return result;
			});
		} catch (error) {
			return {
				status: "blocked",
				reason: error instanceof Error ? error.message : "Command was blocked",
			};
		}
	}
	return {
		requestPermissionChange,
		scheduleViews: (actor: AuthenticatedActor) => schedules?.list(actor),
		canSchedule: (actor: AuthenticatedActor, project: string) =>
			schedules?.canSchedule(actor, project) === true,
		capabilities(actor: AuthenticatedActor, scope: string) {
			return catalog ? agentCapabilities(catalog, actor, scope) : [];
		},
		fencing,
		applyCommand,
		async dispatchCommand(
			actor: AuthenticatedActor,
			value: unknown,
		): Promise<CommandResult> {
			if (
				!obj(value) ||
				(value.action !== "model.select" &&
					value.action !== "hosted-worker.select" &&
					value.action !== "hosted-worker.revoke")
			)
				return applyCommand(actor, value);
			try {
				admit?.();
				assertOperator(actor, operatorId);
				if (value.action === "hosted-worker.revoke") {
					const { scope, agentId, expectedRevision, nonce } = value;
					if (
						!catalog ||
						typeof scope !== "string" ||
						typeof agentId !== "string" ||
						typeof expectedRevision !== "number" ||
						!posVersion(expectedRevision) ||
						typeof nonce !== "string" ||
						Object.keys(value).some(
							(key) =>
								![
									"action",
									"scope",
									"agentId",
									"expectedRevision",
									"nonce",
								].includes(key),
						)
					)
						throw new Error("Invalid hosted worker revocation");
					const { revision, jobIds } = catalog.revokeHostedWorkerModel(actor, {
						scope,
						agentId,
						expectedRevision,
						submissionId: nonce,
					});
					return jobIds.length
						? { status: "fencing", revision, jobIds }
						: { status: "applied", revision };
				}
				if (value.action === "hosted-worker.select") {
					const { scope, agentId, expectedRevision, nonce, profile } = value;
					if (
						!catalog ||
						typeof scope !== "string" ||
						typeof agentId !== "string" ||
						typeof expectedRevision !== "number" ||
						!posVersion(expectedRevision) ||
						typeof nonce !== "string" ||
						Object.keys(value).some(
							(key) =>
								![
									"action",
									"scope",
									"agentId",
									"expectedRevision",
									"nonce",
									"profile",
								].includes(key),
						)
					)
						throw new Error("Invalid hosted worker selection");
					const result = await catalog.setHostedWorkerProfile(actor, {
						scope,
						agentId,
						expectedRevision,
						submissionId: nonce,
						profile:
							profile as import("./hosted-worker.js").HostedWorkerProfile,
					});
					return { status: "applied", revision: result.revision };
				}
				const { scope, agentId, expectedRevision, nonce, provider, model } =
					value;
				if (
					!catalog ||
					typeof scope !== "string" ||
					typeof agentId !== "string" ||
					typeof expectedRevision !== "number" ||
					!posVersion(expectedRevision) ||
					typeof nonce !== "string" ||
					typeof provider !== "string" ||
					typeof model !== "string" ||
					Object.keys(value).some(
						(key) =>
							![
								"action",
								"scope",
								"agentId",
								"expectedRevision",
								"nonce",
								"provider",
								"model",
							].includes(key),
					)
				)
					throw new Error("Invalid operator model selection");
				const result = await catalog.setAgentModel(actor, {
					scope,
					agentId,
					expectedRevision,
					submissionId: nonce,
					provider,
					model,
				});
				return { status: "applied", revision: result.revision };
			} catch (error) {
				return {
					status: "blocked",
					reason:
						error instanceof Error
							? error.message
							: "Model selection was blocked",
				};
			}
		},
		confirmPermission(
			actor: AuthenticatedActor,
			input: {
				requestId: string;
				version: number;
				binding: string;
				action: "approve" | "deny";
			},
		) {
			assertOperator(actor, operatorId);
			if (
				!catalog ||
				!posVersion(input.version) ||
				!["approve", "deny"].includes(input.action) ||
				typeof input.binding !== "string"
			)
				throw new Error("Invalid explicit inbox confirmation");
			return store.confirmAgentPermission(input, actor, now(), (request) => {
				const {
					agentId,
					projectId,
					tool,
					profileRevision,
					profileDigest,
					charterVersion,
					before,
					after,
					beforeTools,
					afterTools,
				} = request.payload;
				if (
					!mayRequestGrant(
						catalog,
						request.requester,
						agentId,
						projectId,
						tool,
					) ||
					catalog.charterVersion(projectId) !== charterVersion ||
					fencing().some((job) => job.projectId === projectId)
				)
					return false;
				const profile = catalog.resolveAgentProfile({
					agentId,
					scope: projectId,
				});
				const current = catalog.permission(agentId, projectId);
				if (
					profile.revision !== profileRevision ||
					profile.digest !== profileDigest ||
					JSON.stringify(current) !== JSON.stringify(before)
				)
					return false;
				const next = catalog.permissionTransition(
					agentId,
					projectId,
					tool,
					current,
					true,
				);
				if (
					JSON.stringify(next) !== JSON.stringify(after) ||
					JSON.stringify(
						catalog.toolsForPolicy(agentId, projectId, current),
					) !== JSON.stringify(beforeTools) ||
					JSON.stringify(catalog.toolsForPolicy(agentId, projectId, next)) !==
						JSON.stringify(afterTools)
				)
					return false;
				catalog.applyPermission(agentId, projectId, tool, before.version, true);
				return true;
			});
		},
	};
}
export type CommandDispatcher = ReturnType<typeof createCommandDispatcher>;
