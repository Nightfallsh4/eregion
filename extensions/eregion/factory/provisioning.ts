import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthenticatedActor, NewProjectBrief } from "./contracts.js";
import type {
	EnrollmentRecord,
	ProjectEnrollmentService,
} from "./project-enrollment.js";
import {
	STATIC_WEB_CHECK,
	STATIC_WEB_RECIPE,
	WEB_REPO,
	staticWebScaffold,
	staticWebVerification,
} from "./project-recipes.js";
import { assertPrivate, type FactoryStore } from "./store.js";
import { readBoundedBytes } from "./files.js";
import { execCommand, gitEnvironment, safeMountPath } from "./worktrees.js";

export interface RequestProject {
	threadId: string;
	briefVersion: number;
	recipeId: string;
	slug: string;
	submissionId: string;
}
export type ProvisionPhase =
	| "queued"
	| "staging"
	| "prepared"
	| "enrolled"
	| "implementation-queued"
	| "blocked";
export interface ProvisionRequest extends Omit<RequestProject, "submissionId"> {
	requestId: string;
	phase: ProvisionPhase;
	stagingRoot: string;
	brief: NewProjectBrief;
	enrollmentRevision?: number;
	taskId?: string;
	blocker?: string;
}
class Blocked extends Error {}
function exists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return false;
	}
}
function privateChild(path: string) {
	if (!exists(path)) mkdirSync(path, { mode: 0o700 });
	assertPrivate(path, "directory");
}

/** No model text is an executable, path, or recipe. The recipe is explicitly owner-enabled. */
export class ProjectProvisioningService {
	readonly #active = new Map<string, Promise<ProvisionRequest>>();
	constructor(
		private readonly options: {
			store: FactoryStore;
			managedRoot: string;
			operatorId: string;
			signal?: AbortSignal;
			enrollment: ProjectEnrollmentService;
			scaffold(): Promise<Readonly<Record<string, unknown>>>;
			verify(record: EnrollmentRecord): Promise<string | undefined>;
			prepareWorker?(record: EnrollmentRecord): Promise<void>;
			publish?(activate: () => void): Promise<void>;
			enqueue(row: ProvisionRequest, brief: NewProjectBrief): string;
		},
	) {
		safeMountPath(options.managedRoot);
		assertPrivate(options.managedRoot, "directory");
	}
	requestProject(
		actor: AuthenticatedActor,
		input: RequestProject,
	): ProvisionRequest {
		if (
			actor.role !== "operator" ||
			actor.id !== this.options.operatorId ||
			!/^[a-z][a-z0-9-]{0,62}$/.test(input.slug) ||
			!/^[a-z0-9_-]{1,100}$/.test(input.recipeId) ||
			!Number.isSafeInteger(input.briefVersion) ||
			input.briefVersion < 1
		)
			throw new Error("Invalid project provisioning request");
		const { store } = this.options;
		const id = store.conversations.idempotent(
			actor,
			input.submissionId,
			[
				"project",
				input.threadId,
				input.briefVersion,
				input.recipeId,
				input.slug,
			],
			() => {
				const prior = store.provisionForThread(input.threadId);
				if (prior) {
					if (
						prior.briefVersion !== input.briefVersion ||
						prior.recipeId !== input.recipeId ||
						prior.slug !== input.slug
					)
						throw new Error("Brief already has an approved project request");
					return prior.requestId;
				}
				if (store.provisions().length >= 100)
					throw new Error("Managed project request limit reached");
				const brief = store.conversations.newProjectBrief(
					actor,
					input.threadId,
					input.briefVersion,
				);
				const row: ProvisionRequest = {
					requestId: randomUUID(),
					threadId: brief.threadId,
					briefVersion: brief.version,
					recipeId: input.recipeId,
					slug: input.slug,
					stagingRoot: join(this.options.managedRoot, input.slug),
					phase: "queued",
					brief,
				};
				store.saveProvision(row);
				store.conversations.recordStartBlock(
					row.threadId,
					"Project creation queued.",
					Date.now(),
				);
				return row.requestId;
			},
		);
		return this.lookup(id);
	}
	private lookup(id: string) {
		const row = this.options.store.provisions().find((r) => r.requestId === id);
		if (!row) throw new Error("Unknown project request");
		return row;
	}
	reconcileProvision(id: string): Promise<ProvisionRequest> {
		const prior = this.#active.get(id);
		if (prior) return prior;
		const operation = this.advance(id).finally(() => this.#active.delete(id));
		this.#active.set(id, operation);
		return operation;
	}
	private async advance(id: string): Promise<ProvisionRequest> {
		let row = this.lookup(id);
		const { store, enrollment, managedRoot } = this.options;
		const save = (change: Partial<ProvisionRequest>) => {
			row = { ...row, ...change };
			store.saveProvision(row);
			return row;
		};
		if (row.phase === "blocked" || row.phase === "implementation-queued")
			return row;
		try {
			if (row.recipeId !== STATIC_WEB_RECIPE)
				throw new Blocked("Unsupported project recipe; no network fallback");
			const root = join(managedRoot, row.slug);
			const owner = join(root, ".provision");
			if (root !== row.stagingRoot || !/^[a-z][a-z0-9-]{0,62}$/.test(row.slug))
				throw new Blocked("Invalid managed project reservation");
			assertPrivate(managedRoot, "directory");
			if (row.phase === "queued" || row.phase === "staging") {
				if (enrollment.currentRuntime().registry.project(row.slug))
					throw new Blocked("Project slug collision");
				const disk = statfsSync(managedRoot);
				if (disk.bavail * disk.bsize < 32 * 1024 * 1024)
					throw new Blocked("Insufficient managed storage");
				if (row.phase === "queued") {
					if (exists(root))
						throw new Blocked(
							"Project slug collision: managed path already exists",
						);
					save({ phase: "staging" });
				}
				if (!exists(root)) {
					mkdirSync(root, { mode: 0o700 });
					writeFileSync(owner, id, { flag: "wx", mode: 0o600 });
				}
				try {
					assertPrivate(root, "directory");
					assertPrivate(owner, "file");
					if (readBoundedBytes(owner, 128).toString() !== id)
						throw new Error("Owner mismatch");
				} catch {
					throw new Blocked(
						"Project slug collision: staging ownership could not be confirmed",
					);
				}
				const clonePath = join(root, "repo"),
					workspaceRoot = join(root, "workspaces");
				try {
					privateChild(clonePath);
					privateChild(join(clonePath, "public"));
					privateChild(workspaceRoot);
				} catch {
					throw new Blocked("Unsafe managed staging directory");
				}
				let generated: Readonly<Record<string, unknown>>;
				try {
					generated = await this.options.scaffold();
				} catch {
					throw new Blocked(
						"Pinned scaffold recipe unavailable or failed; no network fallback",
					);
				}
				if (
					Object.keys(generated).length !==
						Object.keys(staticWebScaffold).length ||
					Object.entries(staticWebScaffold).some(
						([name, content]) => generated[name] !== content,
					)
				)
					throw new Blocked(
						"Pinned scaffold output did not match its approved manifest",
					);
				for (const [name, content] of Object.entries(staticWebScaffold)) {
					const path = join(clonePath, name);
					if (!exists(path))
						writeFileSync(path, content, { flag: "wx", mode: 0o600 });
					assertPrivate(path, "file");
					if (readBoundedBytes(path, 4096).toString() !== content)
						throw new Blocked("Owned scaffold no longer matches its recipe");
				}
				const git = (args: string[]) =>
					execCommand(
						"git",
						[
							"-c",
							"core.hooksPath=/dev/null",
							"-c",
							"core.fsmonitor=false",
							...args,
						],
						clonePath,
						gitEnvironment(),
					);
				if (!exists(join(clonePath, ".git")))
					await git(["init", "--template=", "-b", "main"]);
				else if (!lstatSync(join(clonePath, ".git")).isDirectory())
					throw new Blocked("Invalid managed Git metadata");
				if ((await git(["rev-parse", "--show-toplevel"])).trim() !== clonePath)
					throw new Blocked("Managed base is not a standalone repository");
				let base = await git([
					"rev-parse",
					"--verify",
					"refs/heads/main^{commit}",
				]).then(
					(x) => x.trim(),
					() => undefined,
				);
				if (!base) {
					await git(["add", "--", ...Object.keys(staticWebScaffold)]);
					await git([
						"-c",
						"user.name=Eregion Factory",
						"-c",
						"user.email=factory@localhost",
						"-c",
						"commit.gpgsign=false",
						"commit",
						"-m",
						"Initial offline static web scaffold",
					]);
					base = (
						await git(["rev-parse", "--verify", "refs/heads/main^{commit}"])
					).trim();
				}
				if (
					(await git(["status", "--porcelain", "--untracked-files=all"])).trim()
				)
					throw new Blocked("Managed scaffold differs from its base");
				const record: EnrollmentRecord = {
					project: {
						id: row.slug,
						version: 1,
						productContext: row.brief.title,
						goals: row.brief.goals,
						actions: ["create-branch"],
						workflows: ["b"],
						repos: [{ id: WEB_REPO }],
						integrationRecipes: [staticWebVerification],
					},
					repo: {
						projectId: row.slug,
						repoId: WEB_REPO,
						clonePath,
						workspaceRoot,
						baseRef: "refs/heads/main",
						worktrunkPolicy: "hooks-disabled",
						qualityProfile: {
							required: ["verify"],
							commands: { verify: STATIC_WEB_CHECK },
							timeoutMs: 15_000,
						},
					},
					recipeId: STATIC_WEB_RECIPE,
					preparedBase: base,
					workerContext: `managed:${id}`,
				};
				const failure = await this.options.verify(record);
				if (failure) throw new Blocked(failure);
				save({
					phase: "prepared",
					enrollmentRevision: enrollment.stage(record).revision,
				});
			}
			if (row.phase === "prepared") {
				const revision = enrollment.revision(row.enrollmentRevision ?? 0);
				if (!revision || revision.record.workerContext !== `managed:${id}`)
					throw new Blocked("Prepared enrollment is missing or blocked");
				try {
					await this.options.prepareWorker?.(revision.record);
				} catch {
					throw new Blocked(
						"Managed worker preflight failed; check the pinned toolchain and runner",
					);
				}
				const activate = () => {
					const runtime = enrollment.currentRuntime();
					if (
						!runtime.workers.some(
							(w) => w.workerContext === revision.record.workerContext,
						)
					) {
						try {
							enrollment.activateEnrollment(runtime.generation, revision);
						} catch {
							throw new Blocked(
								"Prepared enrollment could not be activated; check factory status",
							);
						}
					}
					save({ phase: "enrolled" });
				};
				if (this.options.publish) await this.options.publish(activate);
				else activate();
			}
			if (row.phase === "enrolled") {
				if (
					!enrollment
						.currentRuntime()
						.workers.some((w) => w.workerContext === `managed:${id}`)
				)
					throw new Blocked("Managed enrollment is not runnable");
				const actor = {
					role: "operator",
					id: this.options.operatorId,
				} as const;
				store.conversations.idempotent(
					actor,
					`provision-${id}`,
					["provision-admit", id],
					() => {
						const taskId = this.options.enqueue(row, row.brief);
						store.conversations.linkTask(
							row.threadId,
							row.briefVersion,
							taskId,
							Date.now(),
						);
						save({ phase: "implementation-queued", taskId });
						return taskId;
					},
				);
			}
			return row;
		} catch (error) {
			// Preserve the last durable phase on shutdown so boot can retry it.
			if (this.options.signal?.aborted) throw error;
			if (error instanceof Blocked)
				return save({ phase: "blocked", blocker: error.message });
			if ((error as NodeJS.ErrnoException).code === "ENOSPC")
				return save({
					phase: "blocked",
					blocker: "Insufficient managed storage",
				});
			throw error;
		}
	}
}
