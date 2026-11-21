import type { EnrolledRepo } from "./contracts.js";
import type { ProjectRegistry } from "./projects.js";

/** A worker binding is immutable for the lifetime of a leased job. */
export interface RuntimeWorkerDescriptor {
	repo: EnrolledRepo;
	workerContext: string;
}

/**
 * Coherent admission snapshot. Consumers obtain a complete snapshot at a
 * coordinator boundary; they never combine a registry from one revision with
 * workers from another.
 */
export interface RuntimeGeneration {
	generation: number;
	registry: ProjectRegistry;
	workers: readonly RuntimeWorkerDescriptor[];
}

export function createRuntimeGeneration(
	generation: number,
	registry: ProjectRegistry,
	workers: readonly RuntimeWorkerDescriptor[],
): RuntimeGeneration {
	if (!Number.isSafeInteger(generation) || generation < 0)
		throw new Error("Invalid runtime generation");
	return Object.freeze({
		generation,
		registry,
		workers: Object.freeze([...workers]),
	});
}

/**
 * Stable dependency passed to coordinator services. Its methods always read one
 * currently published generation, so an existing service need not restart when
 * a later coordinator tick activates an enrollment.
 */
export class RuntimeProjectRegistry {
	constructor(
		private readonly runtime: Pick<
			{ currentRuntime(): RuntimeGeneration },
			"currentRuntime"
		>,
	) {}

	get projects() {
		return this.runtime.currentRuntime().registry.projects;
	}

	get intent() {
		return this.runtime.currentRuntime().registry.intent;
	}

	project(id: string) {
		return this.runtime.currentRuntime().registry.project(id);
	}

	recipe(projectId: string, id: string) {
		return this.runtime.currentRuntime().registry.recipe(projectId, id);
	}

	allowsRepo(projectId: string, repoId: string): boolean {
		return this.runtime.currentRuntime().registry.allowsRepo(projectId, repoId);
	}

	allowsSource(
		binding: Parameters<ProjectRegistry["allowsSource"]>[0],
	): boolean {
		return this.runtime.currentRuntime().registry.allowsSource(binding);
	}

	updateIntent(next: Parameters<ProjectRegistry["updateIntent"]>[0]): void {
		this.runtime.currentRuntime().registry.updateIntent(next);
	}
}
