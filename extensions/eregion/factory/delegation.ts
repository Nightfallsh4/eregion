import { createHash } from "node:crypto";
import type { FactoryAgentCatalog } from "./agent-catalog.js";
import type { AgentPermissionDiff, AuthenticatedActor } from "./contracts.js";

export function isOperator(
	actor: AuthenticatedActor,
	operatorId: string,
): boolean {
	return actor.role === "operator" && actor.id === operatorId;
}
export function assertOperator(
	actor: AuthenticatedActor,
	operatorId: string,
): void {
	if (!isOperator(actor, operatorId))
		throw new Error("Authenticated operator required");
}
export function mayRequestGrant(
	catalog: FactoryAgentCatalog,
	actor: AuthenticatedActor,
	agentId: string,
	scope: string,
	tool: string,
): boolean {
	// A request is not delegation to use or add a capability. First Mate can
	// prepare requests within the portfolio grants, but only the operator can grant.
	return (
		catalog.canView(actor, scope) && catalog.canGrant(agentId, scope, tool)
	);
}
export function mayRevokeGrant(
	catalog: FactoryAgentCatalog,
	actor: AuthenticatedActor,
	agentId: string,
	scope: string,
	tool: string,
): boolean {
	return (
		(catalog.operator(actor) ||
			(actor.role === "project-manager" &&
				catalog.canEdit(actor, agentId, scope))) &&
		mayRequestGrant(catalog, actor, agentId, scope, tool)
	);
}
export function agentCapabilities(
	catalog: FactoryAgentCatalog,
	actor: AuthenticatedActor,
	scope: string,
) {
	if (!catalog.canView(actor, scope)) return [];
	return catalog.getAgentCatalog(actor, scope).map((profile) => ({
		agentId: profile.agentId,
		scope,
		revision: profile.revision,
		policyVersion: profile.policyVersion,
		view: true,
		change: profile.editable,
		requestGrant: profile.grantableTools.filter(
			(tool) =>
				!profile.tools.includes(tool) &&
				mayRequestGrant(catalog, actor, profile.agentId, scope, tool),
		),
		revokeGrant: profile.grantableTools.filter(
			(tool) =>
				profile.tools.includes(tool) &&
				mayRevokeGrant(catalog, actor, profile.agentId, scope, tool),
		),
		confirmGrant: catalog.operator(actor) && profile.grantableTools.length > 0,
	}));
}
export function bindPermission(
	actor: AuthenticatedActor,
	operatorId: string,
	nonce: string,
	expiresAt: number,
	diff: Omit<AgentPermissionDiff, "binding">,
): AgentPermissionDiff {
	return {
		...diff,
		binding: createHash("sha256")
			.update(JSON.stringify([actor, operatorId, nonce, expiresAt, diff]))
			.digest("hex"),
	};
}
