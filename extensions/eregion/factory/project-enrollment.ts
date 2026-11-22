import { resolve } from "node:path";
import type { EnrolledRepo, ProjectCharter } from "./contracts.js";
import {
	createRuntimeGeneration,
	type RuntimeGeneration,
} from "./runtime-registry.js";
import { ProjectRegistry } from "./projects.js";
import type { FactoryStore } from "./store.js";
import { publishSettingsEnrollment } from "./settings-service.js";

const sha = /^[a-f0-9]{40}$/;
const context = /^[a-zA-Z0-9:_-]{1,256}$/;

/** Owner-prepared data which may be promoted into the live registry. */
export interface EnrollmentRecord {
	project: ProjectCharter;
	repo: EnrolledRepo;
	/** Exact base resolved from the prepared clone, never a branch name. */
	preparedBase: string;
	/** Opaque identity selected by the coordinator's trusted worker factory. */
	workerContext: string;
	/** A recipe already declared by the enrolled project charter. */
	recipeId: string;
}

export interface EnrollmentRevision {
	revision: number;
	record: EnrollmentRecord;
}

export interface PreparedEnrollment {
	workerContext: string;
}

export interface ProjectEnrollmentServiceOptions {
	store: FactoryStore;
	ownerRegistry: ProjectRegistry;
	ownerRepos: readonly EnrolledRepo[];
	readOnly?: boolean;
	strictRecovery?: boolean;
	/**
	 * Performs host-dependent verification (clone, resolved base and worker
	 * context) before any SQLite publication is attempted.
	 */
	prepare(record: EnrollmentRecord): PreparedEnrollment;
}

function isRecord(value: unknown): value is EnrollmentRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Partial<EnrollmentRecord>;
	return (
		Boolean(record.project && record.repo) &&
		typeof record.preparedBase === "string" &&
		typeof record.workerContext === "string" &&
		typeof record.recipeId === "string"
	);
}

/**
 * Owns the durable project overlay and atomically publishes complete runtime
 * generations. The owner-installed configuration is never rewritten.
 */
export class ProjectEnrollmentService {
	private runtime: RuntimeGeneration;

	constructor(private readonly options: ProjectEnrollmentServiceOptions) {
		this.runtime = this.reconcile();
	}

	stage(record: EnrollmentRecord): EnrollmentRevision {
		this.validateRecord(record);
		const revision = this.options.store.stageProjectEnrollment(record);
		return { revision, record };
	}

	activateEnrollment(
		expectedGeneration: number,
		revision: EnrollmentRevision,
	): RuntimeGeneration {
		if (expectedGeneration !== this.runtime.generation)
			throw new Error("Stale runtime generation");
		const stored = this.options.store.projectEnrollmentRevision(
			revision.revision,
		);
		if (
			!stored ||
			stored.state !== "staged" ||
			JSON.stringify(stored.record) !== JSON.stringify(revision.record)
		)
			throw new Error("Enrollment revision is not staged");
		const record = revision.record;
		let next: RuntimeGeneration;
		try {
			next = this.add(this.runtime, record, this.runtime.generation + 1);
		} catch (error) {
			this.options.store.blockProjectEnrollment(
				revision.revision,
				error instanceof Error ? error.message : "Enrollment preflight failed",
			);
			throw error;
		}
		const generation = this.options.store.activateProjectEnrollment(
			expectedGeneration,
			revision.revision,
			() => publishSettingsEnrollment(this.options.store),
		);
		if (generation !== next.generation)
			throw new Error("Runtime generation publication mismatch");
		this.runtime = next;
		return this.runtime;
	}

	currentRuntime(): RuntimeGeneration {
		return this.runtime;
	}

	revision(revision: number): EnrollmentRevision | undefined {
		const stored = this.options.store.projectEnrollmentRevision(revision);
		return stored && stored.state !== "blocked" && isRecord(stored.record)
			? { revision: stored.revision, record: stored.record }
			: undefined;
	}

	blockers(): string[] {
		return this.options.store.projectEnrollmentBlockers();
	}

	private reconcile(): RuntimeGeneration {
		const { store, ownerRegistry, ownerRepos } = this.options;
		const generation = store.projectRuntimeGeneration();
		let runtime = createRuntimeGeneration(
			generation,
			ownerRegistry,
			ownerRepos.map((repo) => ({
				repo,
				workerContext: `owner:${repo.projectId}:${repo.repoId}`,
			})),
		);
		for (const { revision, record } of store.activeProjectEnrollments()) {
			try {
				if (!isRecord(record))
					throw new Error("Invalid persisted project enrollment");
				runtime = this.add(runtime, record, generation);
			} catch (error) {
				if (this.options.strictRecovery)
					throw new Error(
						"Candidate invalidates a recorded project enrollment",
						{ cause: error },
					);
				if (this.options.readOnly) continue;
				store.blockProjectEnrollment(
					revision,
					error instanceof Error
						? error.message
						: "Enrollment reconciliation failed",
				);
			}
		}
		return runtime;
	}

	private add(
		runtime: RuntimeGeneration,
		record: EnrollmentRecord,
		generation: number,
	): RuntimeGeneration {
		this.validateRecord(record);
		if (runtime.registry.project(record.project.id))
			throw new Error(
				"Enrollment overlay cannot shadow an enrolled project ID",
			);
		const paths = [record.repo.clonePath, record.repo.workspaceRoot];
		const overlaps = (a: string, b: string) =>
			a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
		if (
			paths.some((p) => resolve(p) !== p) ||
			overlaps(paths[0], paths[1]) ||
			paths.some((p) =>
				runtime.workers.some(({ repo }) =>
					[repo.clonePath, repo.workspaceRoot].some((prior) =>
						overlaps(p, prior),
					),
				),
			)
		)
			throw new Error("Enrollment overlay reuses an enrolled repository root");
		const prepared = this.options.prepare(record);
		if (prepared.workerContext !== record.workerContext)
			throw new Error("Prepared worker context does not match enrollment");
		return createRuntimeGeneration(
			generation,
			new ProjectRegistry(
				[...runtime.registry.projects.values(), record.project],
				runtime.registry.intent,
			),
			[
				...runtime.workers,
				{ repo: record.repo, workerContext: prepared.workerContext },
			],
		);
	}

	private validateRecord(record: EnrollmentRecord): void {
		if (!isRecord(record)) throw new Error("Invalid enrollment record");
		if (!sha.test(record.preparedBase))
			throw new Error("Enrollment requires an exact prepared base revision");
		if (!context.test(record.workerContext))
			throw new Error("Invalid enrollment worker context");
		if (
			record.repo.projectId !== record.project.id ||
			!record.project.repos.some(({ id }) => id === record.repo.repoId)
		)
			throw new Error("Enrollment project and repository do not agree");
		if (
			!record.project.integrationRecipes?.some(
				({ id }) => id === record.recipeId,
			)
		)
			throw new Error(
				"Enrollment recipe is not trusted by its project charter",
			);
		if (this.options.ownerRegistry.project(record.project.id))
			throw new Error(
				"Enrollment overlay cannot shadow an owner-enrolled project ID",
			);
	}
}
