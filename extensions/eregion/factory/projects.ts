import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type {
	IntegrationRecipeConfig,
	RecipeBinding,
	OperatorIntent,
	ProjectCharter,
	ProjectId,
	SourceBinding,
} from "./contracts.js";
import { record } from "./files.js";
import { PROJECT_BACKLOG_CAP, SOURCE_RATE_CAP } from "./source-budget.js";
import { isFactoryWorkflow } from "./workflow-policy.js";
import { assertPrivate } from "./store.js";

const identifier = /^[a-zA-Z0-9_-]{1,100}$/;

function text(value: unknown, label: string, max = 4096): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > max ||
		value.includes("\0")
	)
		throw new Error(`Invalid ${label}`);
	return value;
}

function strings(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || value.length < 1 || value.length > 100)
		throw new Error(`Invalid ${label}`);
	return value.map((item) => text(item, label, 4096));
}

function limit(value: unknown, cap: number, label: string): number {
	const result = value ?? cap;
	if (
		typeof result !== "number" ||
		!Number.isSafeInteger(result) ||
		result < 1 ||
		result > cap
	)
		throw new Error(`Invalid ${label}`);
	return result;
}

function recipes(
	value: unknown,
	repos: string[],
): IntegrationRecipeConfig[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || !value.length || value.length > 20)
		throw new Error("Invalid integration recipes");
	const ids = new Set<string>();
	return value.map((item) => {
		const raw = record(item);
		const id = text(raw.id, "recipe ID", 100);
		const repoIds = strings(raw.repoIds, "recipe repositories");
		const executable = text(raw.executable, "recipe executable", 256);
		if (
			!identifier.test(id) ||
			ids.has(id) ||
			typeof raw.version !== "number" ||
			!Number.isSafeInteger(raw.version) ||
			raw.version <= 0 ||
			repoIds.length > 20 ||
			new Set(repoIds).size !== repoIds.length ||
			repoIds.some((repoId) => !repos.includes(repoId)) ||
			!/^\/opt\/eregion\/factory-agent\/bin\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(
				executable,
			) ||
			!Array.isArray(raw.args) ||
			raw.args.length > 32
		)
			throw new Error("Invalid or out-of-scope integration recipe");
		ids.add(id);
		return {
			id,
			version: raw.version,
			repoIds: repoIds.sort(),
			scenario: text(raw.scenario, "integration scenario"),
			executable,
			args: raw.args.map((arg) => text(arg, "recipe argument", 1024)),
			timeoutMs: limit(raw.timeoutMs, 3_600_000, "integration timeout"),
		};
	});
}

export function recipeBinding(recipe: IntegrationRecipeConfig): RecipeBinding {
	return {
		id: recipe.id,
		version: recipe.version,
		digest: createHash("sha256").update(JSON.stringify(recipe)).digest("hex"),
	};
}

function charter(value: unknown): ProjectCharter {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid project charter");
	const input = value as Record<string, unknown>;
	const id = text(input.id, "project ID", 100);
	if (!identifier.test(id)) throw new Error("Invalid project ID");
	if (!Number.isSafeInteger(input.version) || (input.version as number) < 1)
		throw new Error("Invalid charter version");
	if (
		!Array.isArray(input.repos) ||
		input.repos.length < 1 ||
		input.repos.length > 100
	)
		throw new Error("Invalid project repositories");
	const repos = input.repos.map((repo) => {
		if (!repo || typeof repo !== "object" || Array.isArray(repo))
			throw new Error("Invalid project repository");
		const repoId = text(
			(repo as Record<string, unknown>).id,
			"repository ID",
			100,
		);
		if (!identifier.test(repoId)) throw new Error("Invalid repository ID");
		return { id: repoId };
	});
	if (new Set(repos.map((repo) => repo.id)).size !== repos.length)
		throw new Error("Duplicate project repository");
	const sources =
		input.sources === undefined
			? undefined
			: strings(input.sources, "source allowlist");
	if (
		sources?.some((source) => !identifier.test(source)) ||
		(sources && new Set(sources).size !== sources.length)
	)
		throw new Error("Invalid project source allowlist");
	return {
		id,
		sources,
		integrationRecipes: recipes(
			input.integrationRecipes,
			repos.map(({ id }) => id),
		),
		retryCeiling:
			input.retryCeiling === undefined
				? undefined
				: limit(input.retryCeiling, 3, "retry ceiling"),
		externalBacklogLimit: limit(
			input.externalBacklogLimit,
			PROJECT_BACKLOG_CAP,
			"external backlog limit",
		),
		productContext: text(input.productContext, "product context"),
		goals: strings(input.goals, "project goals"),
		version: input.version as number,
		repos,
		workflows: strings(input.workflows, "workflow allowlist"),
		actions: strings(input.actions, "action allowlist"),
	};
}

function intent(
	value: unknown,
	projects: ReadonlyMap<ProjectId, ProjectCharter>,
): OperatorIntent {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid operator intent");
	const input = value as Record<string, unknown>;
	if (!Number.isSafeInteger(input.version) || (input.version as number) < 1)
		throw new Error("Invalid intent version");
	const standingPreferences =
		Array.isArray(input.standingPreferences) &&
		!input.standingPreferences.length
			? []
			: strings(input.standingPreferences, "standing preferences");
	if (
		!input.priorities ||
		typeof input.priorities !== "object" ||
		Array.isArray(input.priorities)
	)
		throw new Error("Invalid portfolio priorities");
	const priorities: Record<ProjectId, number> = {};
	for (const [projectId, priority] of Object.entries(input.priorities)) {
		if (
			!projects.has(projectId) ||
			!Number.isSafeInteger(priority) ||
			priority < -100 ||
			priority > 100
		)
			throw new Error("Invalid portfolio priority");
		priorities[projectId] = priority;
	}
	return { version: input.version as number, standingPreferences, priorities };
}

export class ProjectRegistry {
	readonly projects: ReadonlyMap<ProjectId, ProjectCharter>;
	intent: OperatorIntent;

	constructor(projects: ProjectCharter[], operatorIntent: OperatorIntent) {
		if (new Set(projects.map((project) => project.id)).size !== projects.length)
			throw new Error("Project IDs must be unique");
		this.projects = new Map(projects.map((project) => [project.id, project]));
		this.intent = intent(operatorIntent, this.projects);
	}

	project(id: string): ProjectCharter | undefined {
		return this.projects.get(id);
	}

	recipe(
		projectId: ProjectId,
		id: string,
	): IntegrationRecipeConfig | undefined {
		return this.project(projectId)?.integrationRecipes?.find(
			(recipe) => recipe.id === id,
		);
	}

	allowsRepo(projectId: ProjectId, repoId: string): boolean {
		return Boolean(
			this.project(projectId)?.repos.some((repo) => repo.id === repoId),
		);
	}

	allowsSource(binding: SourceBinding): boolean {
		return Boolean(
			this.project(binding.projectId)?.sources?.includes(binding.sourceId) &&
				this.allowsRepo(binding.projectId, binding.repoId),
		);
	}

	updateIntent(next: OperatorIntent): void {
		if (next.version <= this.intent.version)
			throw new Error("Operator intent version must advance");
		this.intent = intent(next, this.projects);
	}
}

export interface SourceEnrollment {
	binding: SourceBinding;
	secret: string;
}

export class SourceRegistry {
	readonly #entries = new Map<string, SourceEnrollment>();

	constructor(projects: ProjectRegistry, input: unknown) {
		if (!Array.isArray(input) || input.length < 1 || input.length > 100)
			throw new Error("Invalid intake sources");
		const secrets = new Set<string>();
		for (const value of input) {
			const source = record(value);
			const sourceId = text(source.sourceId, "intake source ID", 100);
			const projectId = text(source.projectId, "source project ID", 100);
			const repoId = text(source.repoId, "source repo ID", 100);
			const secret = text(source.secret, "source secret", 1024);
			if (
				!identifier.test(sourceId) ||
				this.#entries.has(sourceId) ||
				secrets.has(secret) ||
				secret.length < 32
			)
				throw new Error(
					"Each intake source requires a unique ID and independent signing secret",
				);
			const workflow = source.workflow;
			const charter = projects.project(projectId);
			if (
				workflow !== undefined &&
				(!isFactoryWorkflow(workflow) ||
					(!charter?.workflows.includes(workflow) &&
						!(
							workflow === "pbt-interactive" &&
							charter?.workflows.includes("pbt")
						)))
			)
				throw new Error("Intake workflow is not enrolled in its charter");
			const route = this.provider(source);
			const binding: SourceBinding = {
				sourceId,
				projectId,
				repoId,
				...route,
				request: text(source.request, "owner intake request", 24_000),
				ratePerMinute: limit(
					source.ratePerMinute,
					SOURCE_RATE_CAP,
					"source rate limit",
				),
				workflow,
			};
			if (!projects.allowsSource(binding))
				throw new Error("Source is not enrolled in its project charter");
			secrets.add(secret);
			this.#entries.set(sourceId, { binding, secret });
		}
	}

	private provider(
		source: Record<string, unknown>,
	):
		| Pick<Extract<SourceBinding, { kind: "github" }>, "kind" | "github">
		| Pick<
				Extract<SourceBinding, { kind: "monitoring" }>,
				"kind" | "monitoring"
		  >
		| { kind: "support" } {
		if (source.kind === "support") return { kind: "support" };
		if (source.kind === "monitoring") {
			const transitions = strings(
				record(source.monitoring).transitions,
				"monitoring transitions",
			);
			if (
				transitions.some(
					(value) =>
						!["opened", "escalated", "reopened", "resolved"].includes(value),
				)
			)
				throw new Error("Invalid monitoring transition");
			return { kind: "monitoring", monitoring: { transitions } };
		}
		if (source.kind !== "github") throw new Error("Unsupported intake source");
		const github = record(source.github);
		const installationId = text(
			github.installationId,
			"GitHub installation ID",
			16,
		);
		const repositoryId = text(github.repositoryId, "GitHub repository ID", 16);
		const owner = text(github.owner, "GitHub owner", 100).toLowerCase();
		const repository = text(
			github.repository,
			"GitHub repository",
			100,
		).toLowerCase();
		if (
			!/^[1-9][0-9]*$/.test(installationId) ||
			!/^[1-9][0-9]*$/.test(repositoryId) ||
			!/^[a-z0-9-]+$/.test(owner) ||
			!/^[a-z0-9_.-]+$/.test(repository) ||
			repository === "." ||
			repository === ".."
		)
			throw new Error("Invalid GitHub source identity");
		return {
			kind: "github",
			github: {
				installationId,
				repositoryId,
				owner,
				repository,
				labels: strings(github.labels, "GitHub issue labels"),
			},
		};
	}

	enrollment(sourceId: string): SourceEnrollment | undefined {
		return this.#entries.get(sourceId);
	}

	bindings(): SourceBinding[] {
		return [...this.#entries.values()].map(({ binding }) => binding);
	}
}

export function loadProjectRegistry(configPath: string): ProjectRegistry {
	assertPrivate(configPath, "file");
	const raw = readFileSync(configPath, "utf8");
	if (Buffer.byteLength(raw) > 1024 * 1024)
		throw new Error("Project config is too large");
	let input: unknown;
	try {
		input = JSON.parse(raw);
	} catch {
		throw new Error("Invalid project config JSON");
	}
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error("Invalid project config");
	return parseProjectRegistry(input as Record<string, unknown>);
}

export function parseProjectRegistry(
	config: Record<string, unknown>,
): ProjectRegistry {
	if (!Array.isArray(config.projects))
		throw new Error("Invalid project registry");
	const projects = config.projects.map(charter);
	const projectMap = new Map(projects.map((project) => [project.id, project]));
	return new ProjectRegistry(projects, intent(config.intent, projectMap));
}
