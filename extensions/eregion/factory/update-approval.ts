import type {
	AuthenticatedActor,
	DecisionRequest,
	UpdateInstallIntent,
} from "./contracts.js";
import type { FactoryStore } from "./store.js";

/** Binds the one human inbox decision to one exact staged candidate. */
export class UpdateApprovalService {
	constructor(
		private readonly options: {
			store: FactoryStore;
			operatorId: string;
			now?: () => number;
		},
	) {}
	requestUpdateApproval(candidateId: string): DecisionRequest {
		return this.options.store.openUpdateApproval(
			candidateId,
			this.options.operatorId,
			(this.options.now ?? Date.now)(),
		);
	}
	approveInstall(
		actor: AuthenticatedActor,
		input: { requestId: string; expectedVersion: number },
	): UpdateInstallIntent {
		if (actor.id !== this.options.operatorId)
			throw new Error("Operator authentication required");
		return this.options.store.approveUpdateInstall(
			input.requestId,
			input.expectedVersion,
			actor,
			(this.options.now ?? Date.now)(),
		);
	}
}
export const createUpdateApprovalService = (
	options: ConstructorParameters<typeof UpdateApprovalService>[0],
) => new UpdateApprovalService(options);
