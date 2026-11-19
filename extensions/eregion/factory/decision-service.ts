import type {
	AuthenticatedActor,
	DecisionInput,
	DecisionRequest,
} from "./contracts.js";
import type { ManagerService } from "./managers.js";

/** Shared routed-decision front door for CLI and dashboard callers. */
export function requestDecision(
	service: ManagerService,
	input: DecisionInput,
	actor: AuthenticatedActor,
): DecisionRequest {
	return service.requestDecision(input, actor);
}
