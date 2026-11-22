import type { ProjectCharter, Task } from "./contracts.js";
import type { TriageProposal } from "./managers.js";

export const FACTORY_WORKFLOWS = [
	"b",
	"pbt-simple",
	"pbt-interactive",
	"pbr-simple",
	"pbr-interactive",
	"dpbt",
	"dpbt-interactive",
	"dpbr",
	"dpbr-interactive",
] as const;
export type FactoryWorkflowId = (typeof FACTORY_WORKFLOWS)[number];
export type BlockedReason = { reason: string };
export type TaskClass = "focused" | "independent-tests" | "independent-review";

export function workflowForClass(
	taskClass: TaskClass,
	interactive: boolean,
	preview: boolean,
): FactoryWorkflowId | undefined {
	if (taskClass === "focused") return preview || interactive ? undefined : "b";
	if (taskClass === "independent-tests")
		return preview
			? interactive
				? "dpbt-interactive"
				: "dpbt"
			: interactive
				? "pbt-interactive"
				: "pbt-simple";
	if (taskClass === "independent-review")
		return preview
			? interactive
				? "dpbr-interactive"
				: "dpbr"
			: interactive
				? "pbr-interactive"
				: "pbr-simple";
}

export function isFactoryWorkflow(value: unknown): value is FactoryWorkflowId {
	return FACTORY_WORKFLOWS.some((id) => id === value);
}

export function isDesignWorkflow(id: FactoryWorkflowId): boolean {
	return id.startsWith("dpb");
}

export function isReviewWorkflow(id: FactoryWorkflowId): boolean {
	return id.includes("pbr");
}

export function factoryRoles(
	workflow: string,
): import("./agent-catalog.js").WorkerAgentId[] {
	const id = workflow === "pbt" ? "pbt-interactive" : workflow;
	if (!isFactoryWorkflow(id)) return [];
	if (id === "b") return ["builder", "get-docs"];
	return [
		...(isDesignWorkflow(id) ? ["designer" as const] : []),
		id.endsWith("-interactive") ? "planner-interactive" : "planner-simple",
		"builder",
		"get-docs",
		isReviewWorkflow(id) ? "reviewer" : "tester",
	];
}

export function selectFactoryWorkflow(
	task: Task,
	charter: ProjectCharter,
	proposal: TriageProposal,
): FactoryWorkflowId | BlockedReason {
	if (task.projectId !== charter.id || task.charterVersion !== charter.version)
		return { reason: "Project charter has changed" };
	if (proposal.kind !== "dispatch")
		return { reason: "Project triage did not authorize dispatch" };
	if (
		!("workflow" in proposal) &&
		((proposal.interactive !== undefined &&
			typeof proposal.interactive !== "boolean") ||
			(proposal.preview !== undefined && typeof proposal.preview !== "boolean"))
	)
		return { reason: "Invalid task class policy" };
	const requested =
		"workflow" in proposal
			? proposal.workflow
			: workflowForClass(
					proposal.taskClass,
					proposal.interactive === true,
					proposal.preview === true,
				);
	const legacy = requested === "pbt" && charter.workflows.includes("pbt");
	const id = legacy ? "pbt-interactive" : requested;
	if (proposal.executor !== undefined && proposal.executor !== "pi")
		return { reason: "Factory workflows require Pi" };
	if (
		!isFactoryWorkflow(id) ||
		(!legacy &&
			!charter.workflows.includes(id) &&
			!(id === "pbt-interactive" && charter.workflows.includes("pbt")))
	)
		return { reason: "Workflow is not allowed by the charter" };
	if (task.workflow && task.workflow !== id)
		return {
			reason:
				"Workflow does not match the task's pinned class and preview policy",
		};
	return id;
}

export function defaultTriage(
	task: Pick<Task, "workflow">,
	charter: Pick<ProjectCharter, "workflows">,
): TriageProposal {
	const workflow =
		task.workflow ??
		(charter.workflows.includes("pbt")
			? "pbt"
			: charter.workflows.find(isFactoryWorkflow));
	return workflow
		? { kind: "dispatch", workflow }
		: { kind: "block", reason: "No enrolled Pi workflow" };
}
