import { readFileSync } from "node:fs";
import type { OperatorIntent, ProjectCharter, ProjectId } from "./contracts.js";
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
	return {
		id,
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
	const standingPreferences = strings(
		input.standingPreferences,
		"standing preferences",
	);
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
		if (
			!projects.length ||
			new Set(projects.map((project) => project.id)).size !== projects.length
		)
			throw new Error("Project IDs must be unique");
		this.projects = new Map(projects.map((project) => [project.id, project]));
		this.intent = intent(operatorIntent, this.projects);
	}

	project(id: string): ProjectCharter | undefined {
		return this.projects.get(id);
	}

	allowsRepo(projectId: ProjectId, repoId: string): boolean {
		return Boolean(
			this.project(projectId)?.repos.some((repo) => repo.id === repoId),
		);
	}

	updateIntent(next: OperatorIntent): void {
		if (next.version <= this.intent.version)
			throw new Error("Operator intent version must advance");
		this.intent = intent(next, this.projects);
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
	const config = input as Record<string, unknown>;
	if (!Array.isArray(config.projects))
		throw new Error("Invalid project registry");
	const projects = config.projects.map(charter);
	const projectMap = new Map(projects.map((project) => [project.id, project]));
	return new ProjectRegistry(projects, intent(config.intent, projectMap));
}
