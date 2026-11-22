import type {
	AuthenticatedActor,
	Decision,
	DecisionInput,
	DecisionRequest,
	DecisionScope,
} from "./contracts.js";
import type { ManagerService } from "./managers.js";
import type { FactoryStore } from "./store.js";

/** Shared routed-decision front door for CLI and dashboard callers. */
export function requestDecision(
	service: ManagerService,
	input: DecisionInput,
	actor: AuthenticatedActor,
): DecisionRequest {
	return service.requestDecision(input, actor);
}

export function allowsDecisionScope(
	request: DecisionRequest,
	allowsScope: (scope: DecisionScope) => boolean,
): boolean {
	return (
		allowsScope(request.scope) &&
		(request.kind !== "release" ||
			request.payload.actions.every(({ candidate }) =>
				allowsScope({ ...request.scope, repoId: candidate.repoId }),
			))
	);
}

/** Resolve only the stored scope, never an actor or scope from the browser. */
export function resolveOperatorDecision(
	store: FactoryStore,
	requestId: string,
	version: number,
	decision: Decision,
	actor: AuthenticatedActor,
	allowsScope: (scope: DecisionScope) => boolean,
	now = Date.now(),
	channel: "cli" | "dashboard" = "cli",
	verifiedLocalPacketId?: string,
	verifiedResource = false,
): DecisionRequest {
	const request = store.getDecision(requestId);
	if (!request || !allowsDecisionScope(request, allowsScope))
		throw new Error("Unknown decision in this enrollment");
	if (request.kind === "agent_permission")
		throw new Error(
			"Agent permission requires explicit authenticated inbox confirmation",
		);
	if (
		request.kind === "permission" &&
		request.payload.operation === "design_signoff" &&
		channel !== "dashboard"
	)
		throw new Error("Design sign-off requires the authenticated preview inbox");
	const input = { requestId, version, decision, scope: request.scope };
	if (request.kind === "update_install" && decision.action === "approve") {
		store.approveUpdateInstall(requestId, version, actor, now);
		return store.getDecision(requestId)!;
	}
	if (request.kind === "canary" && verifiedResource)
		return store.resolveVerifiedResourceDecision(input, actor, now);
	return request.kind === "local_review" && verifiedLocalPacketId
		? store.resolveVerifiedLocalReview(input, actor, now, verifiedLocalPacketId)
		: store.resolveDecision(input, actor, now);
}
