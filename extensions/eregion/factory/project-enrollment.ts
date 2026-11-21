import type { EnrolledRepo, ProjectCharter } from "./contracts.js";
import {
	createRuntimeGeneration,
	type RuntimeGeneration,
	type RuntimeWorkerDescriptor,
} from "./runtime-registry.js";
import { ProjectRegistry } from "./projects.js";
import type { FactoryStore } from "./store.js";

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

function identity(repo: EnrolledRepo): string {
	return `${repo.projectId}\0${repo.repoId}`;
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
		const records = [...this.activeRecords(), revision.record];
		// Verify every member before persistence so a failed activation leaves the
		// currently published generation completely untouched.
		const next = this.build(this.runtime.generation + 1, records);
		const generation = this.options.store.activateProjectEnrollment(
			expectedGeneration,
			revision.revision,
		);
		if (generation !== next.generation)
			throw new Error("Runtime generation publication mismatch");
		this.runtime = next;
		return this.runtime;
	}

	currentRuntime(): RuntimeGeneration {
		return this.runtime;
	}

	private reconcile(): RuntimeGeneration {
		// A crash after SQLite publication but before memory publication is repaired
		// here, before callers can admit a task. Invalid overlays are isolated while
		// unrelated owner/previous overlays continue to run.
		for (;;) {
			const records = this.activeRecords();
			try {
				return this.build(
					this.options.store.projectRuntimeGeneration(),
					records,
				);
			} catch (error) {
				const active = this.options.store.activeProjectEnrollments();
				const latest = active.at(-1);
				if (!latest) throw error;
				this.options.store.blockProjectEnrollment(
					latest.revision,
					error instanceof Error
						? error.message
						: "Enrollment reconciliation failed",
				);
			}
		}
	}

	private activeRecords(): EnrollmentRecord[] {
		return this.options.store.activeProjectEnrollments().map(({ record }) => {
			if (!isRecord(record))
				throw new Error("Invalid persisted project enrollment");
			return record;
		});
	}

	private build(
		generation: number,
		overlays: readonly EnrollmentRecord[],
	): RuntimeGeneration {
		const projects = [...this.options.ownerRegistry.projects.values()];
		const repos = [...this.options.ownerRepos];
		const workers: RuntimeWorkerDescriptor[] = this.options.ownerRepos.map(
			(repo) => ({
				repo,
				workerContext: `owner:${repo.projectId}:${repo.repoId}`,
			}),
		);
		const projectIds = new Set(projects.map(({ id }) => id));
		const repoIds = new Set(repos.map(identity));
		const roots = new Set(
			repos.flatMap((repo) => [repo.clonePath, repo.workspaceRoot]),
		);
		for (const record of overlays) {
			this.validateRecord(record);
			if (projectIds.has(record.project.id))
				throw new Error(
					"Enrollment overlay cannot shadow an owner-enrolled project ID",
				);
			if (repoIds.has(identity(record.repo)))
				throw new Error(
					"Enrollment overlay cannot shadow an owner-enrolled repository ID",
				);
			if (
				roots.has(record.repo.clonePath) ||
				roots.has(record.repo.workspaceRoot)
			)
				throw new Error(
					"Enrollment overlay reuses an enrolled repository root",
				);
			const prepared = this.options.prepare(record);
			if (prepared.workerContext !== record.workerContext)
				throw new Error("Prepared worker context does not match enrollment");
			projectIds.add(record.project.id);
			repoIds.add(identity(record.repo));
			roots.add(record.repo.clonePath);
			roots.add(record.repo.workspaceRoot);
			projects.push(record.project);
			repos.push(record.repo);
			workers.push({
				repo: record.repo,
				workerContext: prepared.workerContext,
			});
		}
		return createRuntimeGeneration(
			generation,
			new ProjectRegistry(projects, this.options.ownerRegistry.intent),
			workers,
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
