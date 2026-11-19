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

/** Resolve only the stored scope, never an actor or scope from the browser. */
export function resolveOperatorDecision(
	store: FactoryStore,
	requestId: string,
	version: number,
	decision: Decision,
	actor: AuthenticatedActor,
	allowsScope: (scope: DecisionScope) => boolean,
	now = Date.now(),
): DecisionRequest {
	const request = store.getDecision(requestId);
	if (!request || !allowsScope(request.scope))
		throw new Error("Unknown decision in this enrollment");
	return store.resolveDecision(
		{ requestId, version, decision, scope: request.scope },
		actor,
		now,
	);
}
