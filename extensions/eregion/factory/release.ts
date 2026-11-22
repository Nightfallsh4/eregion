import { createHash } from "node:crypto";
import type {
	DecisionRequest,
	DraftPr,
	PacketId,
	ReleaseAction,
	RequestId,
	ReviewPacket,
	Task,
} from "./contracts.js";
import {
	type AppliedReleaseAction,
	type DraftOperation,
	type Forge,
	type ForgeInspection,
	type ForgeOperation,
	type ForgeResult,
	type ForgeTarget,
	isCommitSha,
	type ReleaseOutcome,
	type ReleaseRun,
	sameCandidate,
} from "./forge.js";
import { coordinatorIdentity, processLiveness } from "./sandbox.js";
import type { FactoryStore } from "./store.js";

const hash = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
const refName = /^[a-zA-Z0-9_-][a-zA-Z0-9_./-]{0,199}$/;
const safeRef = (ref: string) =>
	refName.test(ref) &&
	!ref.includes("..") &&
	ref
		.split("/")
		.every(
			(part) =>
				part &&
				!part.startsWith(".") &&
				!part.endsWith(".") &&
				!part.endsWith(".lock"),
		);
const name = /^[a-zA-Z0-9_.-]{1,100}$/;

type ReleaseDecision = Extract<DecisionRequest, { kind: "release" }>;

function effectKey(operation: ForgeOperation): string {
	const { action, target } = operation;
	return hash([
		target.owner.toLowerCase(),
		target.repository.toLowerCase(),
		action.operation,
		action.target,
		action.candidate.headSha,
		action.candidate.baseSha,
	]);
}

function verifiedResult(
	operation: ForgeOperation,
	result: ForgeResult,
): AppliedReleaseAction | null {
	if (result.status !== "applied") return null;
	if (operation.action.operation === "merge") {
		if (
			!isCommitSha(result.mergedSha) ||
			result.mergedSha === operation.candidate.baseSha ||
			!operation.expectedTree ||
			result.treeSha !== operation.expectedTree
		)
			return null;
		return { action: operation.action, mergedSha: result.mergedSha };
	}
	if (
		!isCommitSha(operation.mergedSha) ||
		result.deployedSha !== operation.mergedSha ||
		result.environment !== operation.action.target
	)
		return null;
	return { action: operation.action, deployedSha: result.deployedSha };
}

function publicOutcome(run: ReleaseRun): ReleaseOutcome {
	const { requestId, status, applied, reason, uncertainOrder } = run;
	return { requestId, status, applied, reason, uncertainOrder };
}

export interface ReleaseServiceOptions {
	store: FactoryStore;
	forge: Forge;
	operatorId: string;
	targets: ForgeTarget[];
	now?: () => number;
	approvalMs?: number;
}

export class ReleaseService {
	private readonly targets = new Map<string, ForgeTarget>();
	private readonly now: () => number;
	private readonly approvalMs: number;

	constructor(private readonly options: ReleaseServiceOptions) {
		this.now = options.now ?? Date.now;
		this.approvalMs = options.approvalMs ?? 15 * 60_000;
		if (
			!options.operatorId ||
			!Number.isSafeInteger(this.approvalMs) ||
			this.approvalMs < 1 ||
			this.approvalMs > 86_400_000
		)
			throw new Error("Invalid release operator or expiry policy");
		for (const source of options.targets) {
			const {
				projectId,
				repoId,
				owner,
				repository,
				baseRef,
				publishDrafts,
				merge,
			} = source;
			const key = JSON.stringify([projectId, repoId]);
			const deployments = source.deployments
				.map(({ environment, workflow, ref, workflowRefSha }) => ({
					environment,
					workflow,
					ref,
					workflowRefSha,
				}))
				.sort((a, b) => a.environment.localeCompare(b.environment));
			if (
				!name.test(projectId) ||
				!name.test(repoId) ||
				!name.test(owner) ||
				!name.test(repository) ||
				[owner, repository].some((part) => part === "." || part === "..") ||
				!baseRef.startsWith("refs/heads/") ||
				!safeRef(baseRef.slice(11)) ||
				this.targets.has(key) ||
				typeof publishDrafts !== "boolean" ||
				typeof merge !== "boolean" ||
				deployments.some(
					({ environment, workflow, ref, workflowRefSha }) =>
						!name.test(environment) ||
						!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,90}\.ya?ml$/.test(workflow) ||
						!safeRef(ref) ||
						ref === baseRef.slice(11) ||
						!isCommitSha(workflowRefSha),
				) ||
				new Set(deployments.map(({ environment }) => environment)).size !==
					deployments.length
			)
				throw new Error("Invalid or duplicate owner release enrollment");
			this.targets.set(key, {
				projectId,
				repoId,
				owner,
				repository,
				baseRef,
				publishDrafts,
				merge,
				deployments,
			});
		}
	}

	private context(packetId: PacketId): {
		packet: ReviewPacket;
		task: Task;
		targets: ForgeTarget[];
	} {
		const { store } = this.options;
		const packet = store.getReviewPacket(packetId);
		const task = packet && store.getTask(packet.taskId);
		if (!packet || !task?.repoPlan || !store.isCurrentReviewPacket(packet))
			throw new Error(
				"Unknown or stale review packet; verify the candidate set again",
			);
		const acceptance = task.repoPlan.acceptance;
		if (
			packet.evidence.scenario !== acceptance.scenario ||
			packet.acceptance.scenario !== acceptance.scenario ||
			packet.evidence.provenance.realComponents !== true ||
			!acceptance.repoIds.every((repoId) =>
				packet.candidateSet.some((candidate) => candidate.repoId === repoId),
			) ||
			packet.candidateSet.length !== acceptance.repoIds.length
		)
			throw new Error(
				"Release requires evidence of the agreed acceptance scenario on real components",
			);
		const children = store.jobsForTask(task.id);
		if (
			children.length !== packet.candidateSet.length ||
			new Set(packet.candidateSet.map(({ repoId }) => repoId)).size !==
				children.length ||
			!packet.candidateSet.every(
				(candidate) =>
					isCommitSha(candidate.headSha) &&
					isCommitSha(candidate.baseSha) &&
					children.some(
						(job) =>
							job.key.projectId === task.projectId &&
							job.key.repoId === candidate.repoId &&
							job.state === "completed" &&
							job.closed,
					),
			)
		)
			throw new Error(
				"Release requires all scoped child quality gates to pass",
			);
		const targets = packet.candidateSet.map(({ repoId }) => {
			const target = this.targets.get(JSON.stringify([task.projectId, repoId]));
			if (!target)
				throw new Error(
					"Candidate repository is not owner-enrolled for release",
				);
			return target;
		});
		return { packet, task, targets };
	}

	async publishDrafts(packetId: PacketId): Promise<DraftPr[]> {
		const { store, forge } = this.options;
		const { packet, targets } = this.context(packetId);
		if (targets.some((target) => !target.publishDrafts))
			throw new Error(
				"Draft publication is not owner-authorized for the candidate set",
			);
		const operations = packet.candidateSet.map(
			(candidate, i): DraftOperation => ({
				key: hash([packetId, candidate.repoId, "draft"]),
				packetId,
				candidate,
				target: targets[i],
			}),
		);
		for (const operation of operations) {
			this.context(packetId);
			if (
				store
					.draftsForPacket(packetId)
					.some(({ repoId }) => repoId === operation.candidate.repoId)
			)
				continue;
			const first = store.reserveDraftPublication(operation.key, packetId);
			const draft = first
				? await forge.publishDraft(operation)
				: await forge.reconcileDraft?.(operation);
			if (
				!draft ||
				draft.repoId !== operation.candidate.repoId ||
				!Number.isSafeInteger(draft.number) ||
				draft.number < 1 ||
				draft.url !==
					`https://github.com/${operation.target.owner}/${operation.target.repository}/pull/${draft.number}`
			)
				throw new Error(
					"Draft publication is unconfirmed; reconcile before retrying",
				);
			store.saveDraftPublication(operation.key, packetId, draft);
		}
		return store.draftsForPacket(packetId);
	}

	private earlierMerges(taskId: string): AppliedReleaseAction[] {
		return this.options.store
			.releaseRuns(taskId)
			.flatMap(({ applied }) =>
				applied.filter(({ mergedSha }) => isCommitSha(mergedSha)),
			);
	}

	requestRelease(
		packetId: PacketId,
		actions: ReleaseAction[],
	): DecisionRequest {
		const { packet, task, targets } = this.context(packetId);
		if (
			!Array.isArray(actions) ||
			actions.length < 1 ||
			actions.length > 40 ||
			actions.some((action) => !action || !Number.isSafeInteger(action.order))
		)
			throw new Error("Invalid release actions");
		const sorted = [...actions].sort((a, b) => a.order - b.order);
		const normalized: ReleaseAction[] = [];
		const seen = new Set<string>();
		for (const [index, action] of sorted.entries()) {
			const candidate =
				action.candidate &&
				packet.candidateSet.find((item) =>
					sameCandidate(item, action.candidate),
				);
			const target = targets.find(({ repoId }) => repoId === candidate?.repoId);
			if (!target || !candidate || action.order !== index + 1)
				throw new Error(
					"Release action does not bind an ordered packet candidate",
				);
			if (action.operation === "merge") {
				if (!target.merge || action.target !== target.baseRef)
					throw new Error("Merge target is not owner-authorized");
			} else if (action.operation === "deploy") {
				if (
					!target.deployments.some(
						({ environment }) => environment === action.target,
					)
				)
					throw new Error("Deployment environment is not owner-authorized");
				if (
					!normalized.some(
						(item) =>
							item.operation === "merge" &&
							sameCandidate(item.candidate, candidate),
					) &&
					!this.earlierMerges(task.id).some((item) =>
						sameCandidate(item.action.candidate, candidate),
					)
				)
					throw new Error(
						"Deployment requires a verified merge of this exact candidate",
					);
			} else throw new Error("Unknown release operation");
			const key = JSON.stringify([
				action.operation,
				candidate.repoId,
				action.target,
			]);
			if (seen.has(key)) throw new Error("Duplicate release action");
			seen.add(key);
			normalized.push({
				operation: action.operation,
				target: action.target,
				order: action.order,
				candidate,
			});
		}
		const now = this.now();
		return this.options.store.openDecision(
			{
				kind: "release",
				requester: { id: "release-broker", role: "coordinator" },
				assignee: this.options.operatorId,
				scope: { projectId: task.projectId, taskId: task.id },
				reason: "Approve only these ordered release actions",
				expiresAt: now + this.approvalMs,
				payload: {
					packetId,
					packetVersion: packet.version,
					actions: normalized,
					policyFingerprint: hash([task.charterVersion, targets]),
					previousRun: this.options.store.releasePredecessor(task.id),
				},
			},
			now,
		);
	}

	private approved(requestId: RequestId): ReleaseDecision {
		const request = this.options.store.getDecision(requestId);
		if (
			request?.kind !== "release" ||
			request.status !== "resolved" ||
			request.assignee !== this.options.operatorId ||
			request.resolution?.actor.id !== this.options.operatorId ||
			request.resolution.actor.role !== "operator" ||
			request.resolution.decision.action !== "approve"
		)
			throw new Error("Release requires an authenticated operator grant");
		return request;
	}

	private authorized(request: ReleaseDecision) {
		const context = this.context(request.payload.packetId);
		if (this.now() >= request.expiresAt)
			throw new Error("Release approval expired");
		if (
			request.scope.taskId !== context.task.id ||
			request.scope.projectId !== context.task.projectId ||
			request.payload.packetVersion !== context.packet.version ||
			request.payload.policyFingerprint !==
				hash([context.task.charterVersion, context.targets])
		)
			throw new Error(
				"Release scope or enrolled policy changed; request fresh approval",
			);
		return context;
	}

	private update(
		run: ReleaseRun,
		changes: Partial<ReleaseRun>,
		effect?: { reserve?: string; failed?: string },
	): ReleaseRun | null {
		const next = { ...run, ...changes, revision: run.revision + 1 };
		return this.options.store.updateRelease(run, next, this.now(), effect)
			? next
			: null;
	}

	private stop(
		run: ReleaseRun,
		reason: string,
		uncertain = false,
		failed?: string,
	): ReleaseRun {
		return (
			this.update(
				run,
				{
					status: uncertain || run.applied.length ? "partial" : "stopped",
					reason,
					intent: uncertain ? run.intent : undefined,
					uncertainOrder: uncertain ? run.intent?.action.order : undefined,
				},
				{ failed },
			) ??
			this.options.store.releaseRun(run.requestId) ??
			run
		);
	}

	/** During drain, reconcile effects already reserved; never start a new release or suffix. */
	async reconcileReserved(requestId: string): Promise<void> {
		const run = this.options.store.releaseRun(requestId);
		const request = this.options.store.getDecision(requestId);
		if (
			run &&
			request?.kind === "release" &&
			(run.status === "partial" || processLiveness(run.owner) === "dead")
		)
			await this.recover(run, request);
	}

	private async recover(
		run: ReleaseRun,
		request: ReleaseDecision,
	): Promise<ReleaseOutcome> {
		if (run.status === "running" && processLiveness(run.owner) !== "dead")
			return publicOutcome(run);
		const total = request.payload.actions.length;
		if (!run.intent)
			return publicOutcome(
				run.status !== "running"
					? run
					: run.applied.length === total
						? (this.update(run, { status: "released" }) ??
							this.options.store.releaseRun(run.requestId) ??
							run)
						: this.stop(
								run,
								"Coordinator stopped; obtain a fresh recovery approval",
							),
			);
		// Once interrupted, even a confirmed success does not authorize a suffix.
		const outcome = await this.options.forge
			.reconcile(structuredClone(run.intent))
			.catch((): ForgeResult => ({ status: "unknown" }));
		const applied = verifiedResult(run.intent, outcome);
		if (applied) {
			const complete = run.applied.length + 1 === total;
			return publicOutcome(
				this.update(run, {
					status: complete ? "released" : "partial",
					applied: [...run.applied, applied],
					intent: undefined,
					uncertainOrder: undefined,
					reason: complete
						? "Provider confirmed the final approved action"
						: "Provider confirmed the interrupted action; obtain a fresh recovery approval",
				}) ??
					this.options.store.releaseRun(run.requestId) ??
					run,
			);
		}
		if (outcome.status === "failed")
			return publicOutcome(
				this.stop(
					run,
					"Provider confirmed the interrupted action failed; obtain a fresh recovery approval",
					false,
					effectKey(run.intent),
				),
			);
		return publicOutcome(
			this.stop(
				run,
				"Provider outcome is uncertain; reconcile before requesting recovery",
				true,
			),
		);
	}

	private async preflight(
		request: ReleaseDecision,
		action: ReleaseAction,
	): Promise<{
		operation: ForgeOperation;
		inspection: ForgeInspection;
	} | null> {
		const { packet, targets } = this.authorized(request);
		const { store, forge } = this.options;
		const drafts = store.draftsForPacket(packet.packetId);
		const merges = this.earlierMerges(packet.taskId);
		let selected:
			| { operation: ForgeOperation; inspection: ForgeInspection }
			| undefined;
		for (const [index, candidate] of packet.candidateSet.entries()) {
			const target = targets[index];
			const applies = candidate.repoId === action.candidate.repoId;
			const mergedSha = merges.find((merge) =>
				sameCandidate(merge.action.candidate, candidate),
			)?.mergedSha;
			const operation: ForgeOperation = {
				packetId: packet.packetId,
				candidate,
				target,
				authorizationExpiresAt: request.expiresAt,
				key: hash([request.requestId, action.order, candidate.repoId]),
				draft: drafts.find(({ repoId }) => repoId === candidate.repoId),
				action: applies
					? action
					: {
							candidate,
							operation: "merge",
							target: target.baseRef,
							order: action.order,
						},
				mergedSha,
				deployment:
					applies && action.operation === "deploy"
						? target.deployments.find(
								({ environment }) => environment === action.target,
							)
						: undefined,
			};
			const inspection = await forge.inspect(structuredClone(operation));
			if (
				inspection.repoId !== candidate.repoId ||
				inspection.headSha !== candidate.headSha ||
				inspection.baseSha !== (mergedSha ?? candidate.baseSha) ||
				inspection.targetRef !== target.baseRef
			) {
				store.invalidateReviewPacket(packet, this.now());
				return null;
			}
			if (applies) selected = { operation, inspection };
		}
		return selected ?? null;
	}

	async applyApprovedRelease(requestId: RequestId): Promise<ReleaseOutcome> {
		const request = this.approved(requestId);
		const { store, forge } = this.options;
		const existing = store.releaseRun(requestId);
		if (existing) return this.recover(existing, request);
		const { packet, task } = this.authorized(request);
		let run: ReleaseRun = {
			taskId: task.id,
			packetId: packet.packetId,
			requestId,
			status: "running",
			applied: [],
			owner: coordinatorIdentity(),
			revision: 1,
		};
		if (!store.beginRelease(run, this.now())) {
			const prior = store.releaseRun(requestId);
			if (!prior) throw new Error("Release state changed");
			return this.recover(prior, request);
		}
		for (const action of request.payload.actions) {
			let preflight: Awaited<ReturnType<ReleaseService["preflight"]>>;
			try {
				preflight = await this.preflight(request, action);
				this.authorized(request);
			} catch {
				return publicOutcome(
					this.stop(
						run,
						"Release preflight could not confirm the approved scope and current provider state",
					),
				);
			}
			if (!preflight)
				return publicOutcome(
					this.stop(
						run,
						"Candidate or base changed; fresh verification and approval required",
					),
				);
			const { operation, inspection } = preflight;
			if (
				!inspection.checksPassed ||
				!inspection.strictProtection ||
				!inspection.forcePushesDisabled ||
				!isCommitSha(inspection.treeSha) ||
				(action.operation === "merge"
					? Boolean(operation.mergedSha)
					: !operation.mergedSha ||
						!operation.deployment ||
						inspection.environment !== action.target ||
						!inspection.deploymentReady)
			)
				return publicOutcome(
					this.stop(
						run,
						"Provider checks, branch protection, or deployment target did not match the approval",
					),
				);
			operation.expectedTree = inspection.treeSha;
			const intent = this.update(
				run,
				{ intent: operation },
				{ reserve: effectKey(operation) },
			);
			if (!intent)
				return publicOutcome(
					this.stop(run, "Approval or effect reservation is no longer current"),
				);
			run = intent;
			const result = await (action.operation === "merge"
				? forge.mergeExpectedHead(structuredClone(operation))
				: forge.dispatchDeployment(structuredClone(operation))
			).catch((): ForgeResult => ({ status: "unknown" }));
			if (result.status === "stale") {
				store.invalidateReviewPacket(packet, this.now());
				return publicOutcome(
					this.stop(
						run,
						"Candidate or base changed; fresh verification and approval required",
						false,
						effectKey(operation),
					),
				);
			}
			if (result.status === "failed")
				return publicOutcome(
					this.stop(
						run,
						"Provider refused the operation; obtain a fresh recovery approval",
						false,
						effectKey(operation),
					),
				);
			const applied = verifiedResult(operation, result);
			if (!applied)
				return publicOutcome(
					this.stop(
						run,
						"Provider outcome or resulting tree did not match the approved operation; reconcile before recovery",
						true,
					),
				);
			const advanced = this.update(run, {
				applied: [...run.applied, applied],
				intent: undefined,
			});
			if (!advanced) return publicOutcome(store.releaseRun(requestId) ?? run);
			run = advanced;
		}
		return publicOutcome(
			this.update(run, { status: "released" }) ??
				store.releaseRun(requestId) ??
				run,
		);
	}
}

export const publishDrafts = (
	service: ReleaseService,
	packetId: PacketId,
): Promise<DraftPr[]> => service.publishDrafts(packetId);
export const requestRelease = (
	service: ReleaseService,
	packetId: PacketId,
	actions: ReleaseAction[],
): DecisionRequest => service.requestRelease(packetId, actions);
export const applyApprovedRelease = (
	service: ReleaseService,
	requestId: RequestId,
): Promise<ReleaseOutcome> => service.applyApprovedRelease(requestId);
