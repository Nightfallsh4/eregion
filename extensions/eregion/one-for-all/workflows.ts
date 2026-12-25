/** Workflow catalog loaded from .pi/workflows/*.json.
 *
 * The catalog is deliberately separate from the PBT implementation: the
 * extension can expose several runnable workflows while PBT remains one
 * workflow among them.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, asString, asNumber } from "./util.js";
import { packagePath } from "../package-paths.js";
import {
	isModelTier,
	type ModelTier,
} from "../global/model-config-settings.js";
import {
	parseSubagentEffort,
	type SubagentEfforts,
	type SubagentModels,
	type SubagentRole,
} from "./subagent.js";
import {
	mergeClaudeConfiguration,
	mergeExecutionConfiguration,
	parseExecutionConfiguration,
	type ClaudeConfiguration,
	type ExecutionConfiguration,
} from "./execution.js";

export interface WorkflowDefinition {
	/** Public name used by /flow and workflow_start. */
	id: string;
	/** State/storage namespace. Variants of a workflow share this namespace. */
	workflowName: string;
	variant?: string;
	description: string;
	runner: "pbt" | "dpbt" | "pbr" | "dpbr" | "build";
	interactive: boolean;
	maxIterations: number;
	configPath?: string;
	/** Per-subagent LLM provider/model pins declared by the workflow JSON. */
	models?: SubagentModels;
	/** Per-subagent Pi reasoning levels declared by the workflow JSON. */
	efforts?: SubagentEfforts;
	/** Subscription model class declared on individual Pi phases. */
	modelTiers?: Partial<Record<SubagentRole, ModelTier>>;
	/** Named model-and-effort policy selected by this workflow. */
	tier?: string;
	/** Role executor selection, independent of Pi provider/model pins. */
	execution?: ExecutionConfiguration;
	/** Claude Code options for roles selected by `execution`. */
	claude?: ClaudeConfiguration;
	/** Invalid executor configuration retained so workflow startup can fail explicitly. */
	configurationError?: string;
}

export function workflowModelOptions(
	definition: WorkflowDefinition | null | undefined,
	role: SubagentRole,
) {
	return {
		modelTier: definition?.modelTiers?.[role],
		legacyModelPinned: Boolean(
			definition?.models?.[role] ||
				definition?.models?.default ||
				definition?.efforts?.[role] ||
				definition?.efforts?.default,
		),
	};
}

const DEFAULT_EFFORTS: SubagentEfforts = { default: "high" };

export interface WorkflowTier {
	name: string;
	models: SubagentModels;
	efforts: SubagentEfforts;
}

export interface ResolvedWorkflowTier {
	tier?: string;
	models?: SubagentModels;
	efforts?: SubagentEfforts;
	error?: string;
}

const FALLBACKS: WorkflowDefinition[] = [
	{
		id: "pbt-simple",
		workflowName: "pbt",
		variant: "simple",
		description:
			"Plan, build, author tests, and verify with an automatic fix loop.",
		runner: "pbt",
		interactive: false,
		maxIterations: 5,
		efforts: DEFAULT_EFFORTS,
	},
	{
		id: "pbt-interactive",
		workflowName: "pbt",
		variant: "interactive",
		description:
			"The plan/build/test workflow with planner clarification rounds.",
		runner: "pbt",
		interactive: true,
		maxIterations: 5,
		efforts: DEFAULT_EFFORTS,
	},
	{
		id: "dpbt",
		workflowName: "dpbt",
		variant: "design-review",
		description:
			"Design an isolated reviewable mockup, get explicit approval, then plan, build, and test.",
		runner: "dpbt",
		interactive: false,
		maxIterations: 5,
		efforts: DEFAULT_EFFORTS,
	},
	{
		id: "dpbt-interactive",
		workflowName: "dpbt",
		variant: "interactive",
		description:
			"Ask focused product/design questions during design, then review, plan, build, and test.",
		runner: "dpbt",
		interactive: true,
		maxIterations: 5,
		efforts: DEFAULT_EFFORTS,
	},
	{
		id: "pbr-simple",
		workflowName: "pbr",
		variant: "simple",
		description:
			"Plan, build with TDD, then review with an automatic fix loop.",
		runner: "pbr",
		interactive: false,
		maxIterations: 5,
		efforts: DEFAULT_EFFORTS,
	},
	{
		id: "pbr-interactive",
		workflowName: "pbr",
		variant: "interactive",
		description:
			"The plan/build/review workflow with planner clarification rounds.",
		runner: "pbr",
		interactive: true,
		maxIterations: 5,
		efforts: DEFAULT_EFFORTS,
	},
	{
		id: "dpbr",
		workflowName: "dpbr",
		variant: "design-review",
		description:
			"Design an isolated reviewable mockup, get explicit approval, then plan, build, and review.",
		runner: "dpbr",
		interactive: false,
		maxIterations: 5,
		efforts: DEFAULT_EFFORTS,
	},
	{
		id: "dpbr-interactive",
		workflowName: "dpbr",
		variant: "interactive",
		description:
			"Ask focused product/design questions during design, then review, plan, build, and review.",
		runner: "dpbr",
		interactive: true,
		maxIterations: 5,
		efforts: DEFAULT_EFFORTS,
	},
	{
		id: "b",
		workflowName: "b",
		variant: "just-build",
		description:
			"Build a focused request, then run required quality-profile commands and return findings to the same Builder session.",
		runner: "build",
		interactive: false,
		maxIterations: 3,
		efforts: DEFAULT_EFFORTS,
	},
];

for (const fallback of FALLBACKS)
	fallback.tier = fallback.id === "b" ? "fast" : "standard";

const PHASE_ROLE_KEYS: Record<string, SubagentRole> = {
	plan: "planner",
	design: "designer",
	build: "builder",
	test: "tester",
	review: "reviewer",
	documentation: "documentation",
	getDocs: "getDocs",
};

/**
 * Parse the workflow's per-subagent model configuration. Supports the
 * top-level `models` block (`default`/`planner`/`designer`/`builder`/`tester`)
 * plus a per-phase `model` override inside `plan`/`design`/`build`/`test`.
 * Values are `provider/modelId` identifiers or bare `modelId`s resolved at
 * run time against the model registry. Returns undefined when nothing is set.
 */
function parseSubagentModels(value: unknown): SubagentModels | undefined {
	if (!isRecord(value)) return undefined;
	const result: SubagentModels = {};
	const modelConfig = isRecord(value.models) ? value.models : value;
	for (const key of [
		"default",
		"planner",
		"designer",
		"builder",
		"tester",
		"reviewer",
		"documentation",
		"getDocs",
	] as const) {
		const raw = asString(modelConfig[key]);
		if (raw?.trim()) result[key] = raw.trim();
	}
	for (const [phaseKey, role] of Object.entries(PHASE_ROLE_KEYS)) {
		const phase = isRecord(value[phaseKey]) ? value[phaseKey] : undefined;
		const raw = phase ? asString(phase.model) : undefined;
		if (raw?.trim()) result[role] = raw.trim();
	}
	return Object.keys(result).length ? result : undefined;
}

/**
 * Parse `efforts` just like `models`: a default/role map plus a per-phase
 * `effort` override. Invalid levels are ignored so a malformed local override
 * inherits the bundled preset (whose default is high) instead of breaking a
 * workflow command.
 */
function parseSubagentEfforts(value: unknown): SubagentEfforts | undefined {
	if (!isRecord(value)) return undefined;
	const result: SubagentEfforts = {};
	const effortConfig = isRecord(value.efforts) ? value.efforts : value;
	for (const key of [
		"default",
		"planner",
		"designer",
		"builder",
		"tester",
		"reviewer",
		"documentation",
		"getDocs",
	] as const) {
		const effort = parseSubagentEffort(effortConfig[key]);
		if (effort) result[key] = effort;
	}
	for (const [phaseKey, role] of Object.entries(PHASE_ROLE_KEYS)) {
		const phase = isRecord(value[phaseKey]) ? value[phaseKey] : undefined;
		const effort = phase ? parseSubagentEffort(phase.effort) : undefined;
		if (effort) result[role] = effort;
	}
	return Object.keys(result).length ? result : undefined;
}

function definitionFromJson(
	value: unknown,
	configPath: string,
): WorkflowDefinition | null {
	if (!isRecord(value)) return null;
	const id = asString(value.name)?.trim();
	if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) return null;
	const workflowName = (
		asString(value.workflow) ||
		(id.startsWith("dpbr")
			? "dpbr"
			: id.startsWith("pbr")
				? "pbr"
				: id.startsWith("pbt")
					? "pbt"
					: id)
	).trim();
	const runner = (asString(value.runner) ||
		(workflowName === "pbt" || id.startsWith("pbt")
			? "pbt"
			: workflowName === "dpbt" || id.startsWith("dpbt")
				? "dpbt"
				: workflowName === "pbr" || id.startsWith("pbr")
					? "pbr"
					: workflowName === "dpbr" || id.startsWith("dpbr")
						? "dpbr"
						: workflowName === "b" || id === "b" || id === "just-build"
							? "build"
							: "")) as WorkflowDefinition["runner"] | "";
	if (
		runner !== "pbt" &&
		runner !== "dpbt" &&
		runner !== "pbr" &&
		runner !== "dpbr" &&
		runner !== "build"
	)
		return null;
	const loop = isRecord(value.loop) ? value.loop : undefined;
	const configuredIterations = loop
		? asNumber(loop.maxIterations, 5)
		: undefined;
	const models = parseSubagentModels(value);
	const efforts = parseSubagentEfforts(value);
	const tier = asString(value.tier)?.trim();
	const execution = parseExecutionConfiguration(value);
	const modelTiers: NonNullable<WorkflowDefinition["modelTiers"]> = {};
	for (const [phaseKey, role] of Object.entries(PHASE_ROLE_KEYS)) {
		const phase = value[phaseKey];
		if (isRecord(phase) && isModelTier(phase.modelTier))
			modelTiers[role] = phase.modelTier;
	}
	return {
		id,
		workflowName,
		variant:
			asString(value.variant) ||
			(id.endsWith("-interactive")
				? "interactive"
				: id.endsWith("-simple")
					? "simple"
					: undefined),
		description: asString(value.description) || id,
		runner,
		interactive: value.interactive === true,
		maxIterations: Math.max(
			1,
			Math.min(20, Math.floor(configuredIterations || 5)),
		),
		configPath,
		...(models ? { models } : {}),
		...(efforts ? { efforts } : {}),
		...(Object.keys(modelTiers).length ? { modelTiers } : {}),
		...(tier ? { tier } : {}),
		...(execution.execution ? { execution: execution.execution } : {}),
		...(execution.claude ? { claude: execution.claude } : {}),
		...(execution.error ? { configurationError: execution.error } : {}),
	};
}

function collectWorkflowTiers(filePath: string): Map<string, WorkflowTier> {
	const tiers = new Map<string, WorkflowTier>();
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
		if (!isRecord(parsed)) return tiers;
		for (const [name, value] of Object.entries(parsed)) {
			if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || !isRecord(value)) continue;
			tiers.set(name, {
				name,
				models: parseSubagentModels(value) || {},
				efforts: parseSubagentEfforts(value) || {},
			});
		}
	} catch {
		// Tier files are optional; malformed entries do not hide valid workflows.
	}
	return tiers;
}

/** Load bundled tier policies merged with optional project-local role overrides. */
export function loadWorkflowTiers(cwd: string): Map<string, WorkflowTier> {
	const tiers = collectWorkflowTiers(packagePath("workflows", "tiers.json"));
	for (const [name, override] of collectWorkflowTiers(
		path.join(cwd, ".pi", "workflows", "tiers.json"),
	)) {
		const base = tiers.get(name);
		tiers.set(name, {
			name,
			models: { ...base?.models, ...override.models },
			efforts: { ...base?.efforts, ...override.efforts },
		});
	}
	return tiers;
}

/** Resolve the named policy for a workflow, retaining legacy direct role maps when it has no tier. */
export function resolveWorkflowTier(
	cwd: string,
	definition: WorkflowDefinition,
	requestedTier?: string,
): ResolvedWorkflowTier {
	const tierName = requestedTier?.trim() || definition.tier;
	if (!tierName)
		return {
			...(definition.models ? { models: definition.models } : {}),
			...(definition.efforts ? { efforts: definition.efforts } : {}),
		};
	const tier = loadWorkflowTiers(cwd).get(tierName);
	if (!tier) return { error: `Unknown workflow tier: ${tierName}` };
	return {
		tier: tier.name,
		models: { ...tier.models },
		efforts: { ...tier.efforts },
	};
}

function collectWorkflowDirectory(
	directory: string,
): Map<string, WorkflowDefinition> {
	const definitions = new Map<string, WorkflowDefinition>();
	try {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
			try {
				const parsed = JSON.parse(
					fs.readFileSync(path.join(directory, entry.name), "utf8"),
				);
				const definition = definitionFromJson(
					parsed,
					path.join(directory, entry.name),
				);
				if (definition) definitions.set(definition.id, definition);
			} catch {
				// One malformed optional preset should not hide the other workflows.
			}
		}
	} catch {
		// The directory may not exist yet.
	}
	return definitions;
}

/**
 * Load the workflow catalog as a merge of the package's bundled presets and
 * any project-local `.pi/workflows/*.json` overrides.
 *
 * The bundled presets (e.g. `dpbt.json` with its `models` block) always form
 * the baseline. A project may override any fields, but a project override that
 * does not declare its own `models` block inherits the corresponding bundled
 * preset's `models` and `efforts`. This prevents a stale older project copy
 * (which predates per-subagent configuration) from silently shadowing the
 * package's model and high-effort defaults.
 */
export function loadWorkflowDefinitions(cwd: string): WorkflowDefinition[] {
	const byId = collectWorkflowDirectory(packagePath("workflows"));
	const projectDir = path.join(cwd, ".pi", "workflows");
	for (const [id, projectDefinition] of collectWorkflowDirectory(projectDir)) {
		const base = byId.get(id);
		// A legacy local definition keeps its direct role configuration. A local
		// definition with neither map adopts the bundled workflow's tier baseline.
		if (
			!projectDefinition.tier &&
			!projectDefinition.models &&
			!projectDefinition.efforts
		) {
			projectDefinition.tier = base?.tier;
		}
		const baseTier = base ? resolveWorkflowTier(cwd, base) : {};
		if (
			!projectDefinition.tier &&
			!projectDefinition.models &&
			baseTier.models
		) {
			projectDefinition.models = baseTier.models;
		}
		if (
			!projectDefinition.tier &&
			!projectDefinition.efforts &&
			baseTier.efforts
		) {
			projectDefinition.efforts = baseTier.efforts;
		}
		projectDefinition.execution = mergeExecutionConfiguration(
			base?.execution,
			projectDefinition.execution,
		);
		projectDefinition.claude = mergeClaudeConfiguration(
			base?.claude,
			projectDefinition.claude,
		);
		const configurationErrors = [
			base?.configurationError,
			projectDefinition.configurationError,
		].filter(Boolean);
		projectDefinition.configurationError = configurationErrors.length
			? configurationErrors.join("; ")
			: undefined;
		byId.set(id, projectDefinition);
	}
	for (const fallback of FALLBACKS)
		if (!byId.has(fallback.id)) byId.set(fallback.id, fallback);
	const tiers = loadWorkflowTiers(cwd);
	for (const definition of byId.values()) {
		if (definition.tier && !tiers.has(definition.tier)) {
			definition.configurationError = [
				definition.configurationError,
				`Unknown workflow tier: ${definition.tier}`,
			]
				.filter(Boolean)
				.join("; ");
		}
	}
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function resolveWorkflow(
	cwd: string,
	requested?: string,
	interactive?: boolean,
): WorkflowDefinition | null {
	const definitions = loadWorkflowDefinitions(cwd);
	const name = requested?.trim();
	if (!name || name === "pbt") {
		return (
			definitions.find(
				(definition) =>
					definition.workflowName === "pbt" &&
					definition.interactive === Boolean(interactive),
			) ||
			definitions.find(
				(definition) =>
					definition.workflowName === "pbt" && !definition.interactive,
			) ||
			null
		);
	}
	if (name === "dpbt")
		return (
			definitions.find(
				(definition) =>
					definition.workflowName === "dpbt" &&
					definition.interactive === Boolean(interactive),
			) ||
			definitions.find(
				(definition) =>
					definition.workflowName === "dpbt" && !definition.interactive,
			) ||
			null
		);
	if (name === "pbr")
		return (
			definitions.find(
				(definition) =>
					definition.workflowName === "pbr" &&
					definition.interactive === Boolean(interactive),
			) ||
			definitions.find(
				(definition) =>
					definition.workflowName === "pbr" && !definition.interactive,
			) ||
			null
		);
	if (name === "dpbr")
		return (
			definitions.find(
				(definition) =>
					definition.workflowName === "dpbr" &&
					definition.interactive === Boolean(interactive),
			) ||
			definitions.find(
				(definition) =>
					definition.workflowName === "dpbr" && !definition.interactive,
			) ||
			null
		);
	if (name === "b" || name === "just-build")
		return (
			definitions.find((definition) => definition.runner === "build") || null
		);
	return (
		definitions.find(
			(definition) =>
				definition.id === name ||
				(definition.workflowName === name &&
					definition.interactive === Boolean(interactive)),
		) || null
	);
}

export function formatWorkflowCatalog(
	definitions: WorkflowDefinition[],
): string[] {
	return definitions.map(
		(definition) =>
			`  ${definition.id}${definition.interactive ? " (interactive)" : ""} — ${definition.description}`,
	);
}
