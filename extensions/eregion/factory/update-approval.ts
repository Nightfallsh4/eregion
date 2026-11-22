import type {
	AuthenticatedActor,
	DecisionRequest,
	UpdateCandidate,
	UpdateInstallIntent,
} from "./contracts.js";
import type { FactoryStore } from "./store.js";
import { UpdateAuthorizationRejected } from "./update-switch.js";
import {
	isFirstMate,
	quickFixPolicyAt,
	type QuickFixEligibility,
} from "./quick-fix-policy.js";
import type {
	ReleaseSelection,
	UpdateJournalEntry,
	UpdateReceipt,
} from "./update-journal.js";

export interface UpdateReceiver {
	selection(installationId: string): Promise<ReleaseSelection>;
	accept(receipt: UpdateReceipt): Promise<string>;
	history(): Promise<UpdateJournalEntry[]>;
	withdraw?(id: string): Promise<boolean>;
	quickFixEligible?(
		candidateId: string,
		policyRevision: number,
	): Promise<boolean>;
}

/** Binds the one human inbox decision to one exact staged candidate. */
export class UpdateApprovalService {
	constructor(
		private readonly options: {
			store: FactoryStore;
			operatorId: string;
			validateCandidate(candidate: UpdateCandidate): void;
			receiver?: UpdateReceiver;
			now?: () => number;
		},
	) {}
	private now() {
		return (this.options.now ?? Date.now)();
	}
	private operator(actor: AuthenticatedActor) {
		if (actor.role !== "operator" || actor.id !== this.options.operatorId)
			throw new Error("Operator authentication required");
	}
	requestUpdateApproval(candidateId: string): DecisionRequest {
		return this.options.store.openUpdateApproval(
			candidateId,
			this.options.operatorId,
			this.now(),
		);
	}
	approveInstall(
		actor: AuthenticatedActor,
		input: { requestId: string; expectedVersion: number },
	): UpdateInstallIntent {
		this.operator(actor);
		if (!this.options.receiver)
			throw new Error("Owner-controlled updater is not available");
		const request = this.options.store.getDecision(input.requestId);
		const candidate =
			request?.kind === "update_install" &&
			this.options.store.updateCandidate(request.payload.candidateId);
		if (!candidate) throw new Error("Unknown update installation decision");
		this.options.validateCandidate(candidate);
		return this.options.store.approveUpdateInstall(
			input.requestId,
			input.expectedVersion,
			actor,
			this.now(),
		);
	}
	private liveDelegation(candidate: UpdateCandidate, policyRevision: number) {
		const { store } = this.options;
		const { policy, revision } = quickFixPolicyAt(store);
		const task = store.getTask(candidate.taskId);
		return (
			policy.enabled &&
			revision === policyRevision &&
			task?.projectId === policy.projectId &&
			candidate.targetInstallationId === policy.installationId &&
			task.selfUpdate?.sponsorship?.policyRevision === revision &&
			Boolean(task.selfUpdate.proposalId)
		);
	}
	async evaluateQuickFix(
		candidateId: string,
		policyRevision: number,
	): Promise<QuickFixEligibility> {
		const candidate = this.options.store.updateCandidate(candidateId);
		try {
			if (candidate && this.liveDelegation(candidate, policyRevision)) {
				this.options.validateCandidate(candidate);
				if (
					await this.options.receiver?.quickFixEligible?.(
						candidateId,
						policyRevision,
					)
				)
					return { eligible: true, category: "display-copy" };
			}
		} catch {
			/* Uncertain evidence routes to operator review. */
		}
		return {
			eligible: false,
			reason:
				"Exact display-only evidence or live delegated authority could not be established",
		};
	}
	async approveQuickFixInstall(
		actor: AuthenticatedActor,
		input: {
			candidateId: string;
			policyRevision: number;
			submissionId: string;
		},
	): Promise<UpdateInstallIntent> {
		if (
			!isFirstMate(actor) ||
			!/^[a-zA-Z0-9_-]{1,128}$/.test(input.submissionId)
		)
			throw new Error("First Mate quick-fix authority required");
		const decision = this.requestUpdateApproval(input.candidateId);
		if (decision.resolution?.actor.id === actor.id) {
			const prior = this.options.store.updateInstallIntentForRequest(
				decision.requestId,
			);
			if (prior?.policyRevision === input.policyRevision) return prior;
		}
		if (
			!(await this.evaluateQuickFix(input.candidateId, input.policyRevision))
				.eligible
		)
			throw new Error("Quick fix requires operator review");
		return this.options.store.approveQuickFixInstall(
			decision.requestId,
			decision.version,
			actor,
			input.policyRevision,
			this.now(),
		);
	}
	async withdraw(actor: AuthenticatedActor, id: string): Promise<void> {
		this.operator(actor);
		const row = this.options.store.updateInstallIntent(id);
		if (
			!row ||
			!["queued", "delivered"].includes(row.status) ||
			!(await this.options.receiver?.withdraw?.(id))
		)
			throw new Error("The updater cannot confirm withdrawal before switching");
		if (
			!this.options.store.transitionUpdateIntent(
				id,
				row.status,
				"withdrawn",
				this.now(),
				actor,
			)
		)
			throw new Error("Update intent changed; refresh its history");
	}
	private stale(row: UpdateInstallIntent) {
		if (
			this.options.store.transitionUpdateIntent(
				row.intentId,
				row.status,
				"stale",
				this.now(),
			) &&
			row.policyRevision !== undefined
		) {
			try {
				this.requestUpdateApproval(row.candidateId);
			} catch {
				/* Current evidence is required. */
			}
		}
	}
	async deliver(): Promise<void> {
		const { store, receiver } = this.options;
		if (!receiver) return;
		const history = await receiver.history();
		for (const row of store.updateInstallIntents()) {
			if (!["queued", "delivered"].includes(row.status)) continue;
			const outcome = history.find(
				({ operationId }) => operationId === row.intentId,
			);
			if (
				outcome?.resumed &&
				["installed", "rolled-back", "blocked"].includes(outcome.status)
			) {
				const fallback =
					outcome.status === "blocked" &&
					row.policyRevision !== undefined &&
					!outcome.blocker?.includes("withdrew");
				if (fallback) this.stale(row);
				else
					store.transitionUpdateIntent(
						row.intentId,
						row.status,
						"settled",
						this.now(),
					);
				continue;
			}
			if (outcome && row.status === "queued") {
				store.transitionUpdateIntent(
					row.intentId,
					"queued",
					"delivered",
					this.now(),
				);
				continue;
			}
			if (row.status !== "queued") continue;
			const request = store.getDecision(row.requestId);
			const candidate = store.updateCandidate(row.candidateId);
			const task = candidate && store.getTask(candidate.taskId);
			const previous = await receiver.selection(row.targetInstallationId);
			try {
				if (
					!candidate ||
					!task ||
					request?.kind !== "update_install" ||
					request.resolution?.decision.action !== "approve" ||
					row.artifactDigest !== candidate.artifactDigest ||
					row.baseReleaseId !== previous.manifest.releaseId ||
					row.candidateSetDigest !== candidate.candidateSetDigest ||
					row.buildRecipeDigest !== candidate.buildRecipeDigest ||
					(row.policyRevision !== undefined &&
						(!this.liveDelegation(candidate, row.policyRevision) ||
							!(await receiver.quickFixEligible?.(
								candidate.candidateId,
								row.policyRevision,
							))))
				)
					throw new Error("Update authority changed");
				this.options.validateCandidate(candidate);
			} catch {
				this.stale(row);
				continue;
			}
			let id: string;
			try {
				id = await receiver.accept({
					intent: row,
					previous,
					candidate: candidate.manifest,
					evidence: {
						taskId: task.id,
						projectId: task.projectId,
						title: task.title,
						packetId: candidate.packetId,
						approver: request.resolution.actor,
						proposalId: task.selfUpdate?.proposalId,
					},
				});
			} catch (error) {
				if (!(error instanceof UpdateAuthorizationRejected)) throw error;
				this.stale(row);
				continue;
			}
			if (id !== row.intentId)
				throw new Error("Updater returned a mismatched acknowledgement");
			store.transitionUpdateIntent(id, "queued", "delivered", this.now());
		}
	}
}
export const createUpdateApprovalService = (
	options: ConstructorParameters<typeof UpdateApprovalService>[0],
) => new UpdateApprovalService(options);
