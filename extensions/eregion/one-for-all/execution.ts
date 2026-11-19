import type { SubagentRole } from "./subagent.js";
import type { WorkflowState } from "./types.js";

export type SubagentExecutor = "pi" | "claude";
export type ClaudePermissionMode = "manual" | "plan" | "dontAsk";
export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeExecutionOptions {
	model?: string;
	effort?: ClaudeEffort;
	permissionMode?: ClaudePermissionMode;
}

export type ExecutionConfiguration = Partial<
	Record<SubagentRole | "default", SubagentExecutor>
>;
export type ClaudeConfiguration = Partial<
	Record<SubagentRole | "default", ClaudeExecutionOptions>
>;
export type ExecutionOverrides = Partial<
	Record<SubagentRole | "default", SubagentExecutor>
> & {
	/** Deprecated compatibility flag; Eregion now auto-approves project-local Claude operations by default. */
	claudeAuto?: boolean;
};

export interface AgentSessionRecord {
	provider: SubagentExecutor;
	sessionId?: string;
	role: SubagentRole;
	lastPhase?: string;
	status?: "running" | "completed" | "failed" | "aborted";
	cliVersion?: string;
	/** Best-effort Herdr mirror identity; Claude itself remains Pi-owned. */
	herdrAgentName?: string;
	herdrTabId?: string;
	herdrPaneId?: string;
	updatedAt: number;
}

export interface ResolvedExecution {
	executors: Record<SubagentRole, SubagentExecutor>;
	claude: Partial<
		Record<
			SubagentRole,
			Required<Pick<ClaudeExecutionOptions, "permissionMode">> &
				ClaudeExecutionOptions
		>
	>;
}

export interface ResolvedRoleExecution {
	executor: SubagentExecutor;
	claude?: Required<Pick<ClaudeExecutionOptions, "permissionMode">> &
		ClaudeExecutionOptions;
	session?: AgentSessionRecord;
}

const ROLE_NAMES = [
	"designer",
	"planner",
	"builder",
	"tester",
	"reviewer",
	"documentation",
	"getDocs",
] as const satisfies readonly SubagentRole[];
const EXECUTORS = new Set<SubagentExecutor>(["pi", "claude"]);
const CLAUDE_EFFORTS = new Set<ClaudeEffort>([
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
const CLAUDE_PERMISSION_MODES = new Set<ClaudePermissionMode>([
	"manual",
	"plan",
	"dontAsk",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionFor(
	value: unknown,
	path: string,
	errors: string[],
): ClaudeExecutionOptions | undefined {
	if (!isRecord(value)) {
		errors.push(`${path} must be an object`);
		return undefined;
	}
	const result: ClaudeExecutionOptions = {};
	if (value.model !== undefined) {
		if (typeof value.model !== "string" || !value.model.trim())
			errors.push(`${path}.model must be a non-empty string`);
		else result.model = value.model.trim();
	}
	if (value.effort !== undefined) {
		if (
			typeof value.effort !== "string" ||
			!CLAUDE_EFFORTS.has(value.effort as ClaudeEffort)
		)
			errors.push(
				`${path}.effort must be one of ${[...CLAUDE_EFFORTS].join(", ")}`,
			);
		else result.effort = value.effort as ClaudeEffort;
	}
	if (value.permissionMode !== undefined) {
		if (
			typeof value.permissionMode !== "string" ||
			!CLAUDE_PERMISSION_MODES.has(value.permissionMode as ClaudePermissionMode)
		) {
			errors.push(
				`${path}.permissionMode must be manual, plan, or dontAsk; ${String(value.permissionMode)} is not permitted`,
			);
		} else result.permissionMode = value.permissionMode as ClaudePermissionMode;
	}
	return result;
}

export function parseExecutionConfiguration(value: unknown): {
	execution?: ExecutionConfiguration;
	claude?: ClaudeConfiguration;
	error?: string;
} {
	if (!isRecord(value)) return {};
	const errors: string[] = [];
	let execution: ExecutionConfiguration | undefined;
	let claude: ClaudeConfiguration | undefined;
	if (value.execution !== undefined) {
		if (!isRecord(value.execution)) errors.push("execution must be an object");
		else {
			execution = {};
			for (const [key, executor] of Object.entries(value.execution)) {
				if (key !== "default" && !ROLE_NAMES.includes(key as SubagentRole)) {
					errors.push(`execution.${key} is not a workflow role`);
					continue;
				}
				if (
					typeof executor !== "string" ||
					!EXECUTORS.has(executor as SubagentExecutor)
				) {
					errors.push(`execution.${key} must be pi or claude`);
					continue;
				}
				execution[key as SubagentRole | "default"] =
					executor as SubagentExecutor;
			}
		}
	}
	if (value.claude !== undefined) {
		if (!isRecord(value.claude)) errors.push("claude must be an object");
		else {
			claude = {};
			for (const [key, options] of Object.entries(value.claude)) {
				if (key !== "default" && !ROLE_NAMES.includes(key as SubagentRole)) {
					errors.push(`claude.${key} is not a workflow role`);
					continue;
				}
				const parsed = optionFor(options, `claude.${key}`, errors);
				if (parsed) claude[key as SubagentRole | "default"] = parsed;
			}
		}
	}
	return {
		...(execution && Object.keys(execution).length ? { execution } : {}),
		...(claude && Object.keys(claude).length ? { claude } : {}),
		...(errors.length ? { error: errors.join("; ") } : {}),
	};
}

export function mergeExecutionConfiguration(
	base?: ExecutionConfiguration,
	override?: ExecutionConfiguration,
): ExecutionConfiguration | undefined {
	const merged = { ...base, ...override };
	return Object.keys(merged).length ? merged : undefined;
}

export function mergeClaudeConfiguration(
	base?: ClaudeConfiguration,
	override?: ClaudeConfiguration,
): ClaudeConfiguration | undefined {
	const merged: ClaudeConfiguration = { ...base };
	for (const key of ["default", ...ROLE_NAMES] as const) {
		if (override?.[key]) merged[key] = { ...base?.[key], ...override[key] };
	}
	return Object.keys(merged).length ? merged : undefined;
}

export function resolveExecution(
	definition: {
		execution?: ExecutionConfiguration;
		claude?: ClaudeConfiguration;
		configurationError?: string;
	},
	overrides: ExecutionOverrides = {},
): ResolvedExecution {
	if (definition.configurationError)
		throw new Error(
			`Invalid workflow execution configuration: ${definition.configurationError}`,
		);
	const { claudeAuto = false, ...providerOverrides } = overrides;
	for (const [key, executor] of Object.entries(providerOverrides)) {
		if (
			(key !== "default" && !ROLE_NAMES.includes(key as SubagentRole)) ||
			!EXECUTORS.has(executor as SubagentExecutor)
		) {
			throw new Error(
				`Invalid workflow provider override for ${key}: ${String(executor)}; expected pi or claude`,
			);
		}
	}
	const executors = {} as Record<SubagentRole, SubagentExecutor>;
	const claude: ResolvedExecution["claude"] = {};
	for (const role of ROLE_NAMES) {
		const executor =
			providerOverrides[role] ||
			providerOverrides.default ||
			definition.execution?.[role] ||
			definition.execution?.default ||
			"pi";
		executors[role] = executor;
		if (executor === "claude") {
			claude[role] = {
				...definition.claude?.default,
				...definition.claude?.[role],
				// Keep Claude's host permission channel active: Eregion automatically approves
				// recognised project-local operations and applies guardrails to external ones.
				permissionMode:
					definition.claude?.[role]?.permissionMode ||
					definition.claude?.default?.permissionMode ||
					"manual",
			};
		}
	}
	if (claudeAuto && !Object.values(executors).includes("claude"))
		throw new Error("--claude-auto requires at least one Claude executor");
	return { executors, claude };
}

export function executionForRole(
	state: WorkflowState,
	role: SubagentRole,
): ResolvedRoleExecution {
	const executor = state.agentExecutors?.[role] || "pi";
	if (executor !== "claude") return { executor: "pi" };
	return {
		executor,
		claude: {
			...(state.claudeOptions?.[role] || {}),
			permissionMode: state.claudeOptions?.[role]?.permissionMode || "manual",
		},
		...(state.agentSessions?.[role]
			? { session: state.agentSessions[role] }
			: {}),
	};
}
