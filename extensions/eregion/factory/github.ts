import { createHash } from "node:crypto";
import type { DraftPr } from "./contracts.js";
import {
	type DeploymentTarget,
	type DraftOperation,
	type Forge,
	type ForgeInspection,
	type ForgeOperation,
	type ForgeResult,
	type ForgeTarget,
	isCommitSha,
} from "./forge.js";

type Authority = "read" | "draft" | "merge" | "deploy";
export type GitHubTokens = {
	read: string;
	draft?: string;
	merge?: string;
	deploy?: string;
};
export interface GitHubForgeOptions {
	tokens: GitHubTokens | ((target: ForgeTarget) => GitHubTokens | undefined);
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const unknown: ForgeResult = { status: "unknown" };
const failed: ForgeResult = { status: "failed" };
const stale: ForgeResult = { status: "stale" };
const expired = (operation: ForgeOperation) =>
	operation.authorizationExpiresAt !== undefined &&
	Date.now() >= operation.authorizationExpiresAt;
const encode = encodeURIComponent;
const refPath = (value: string) => value.split("/").map(encode).join("/");
function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
function branch(operation: DraftOperation): string {
	const digest = createHash("sha256")
		.update(JSON.stringify([operation.packetId, operation.candidate.repoId]))
		.digest("hex");
	return `factory/review-${digest}`;
}
function repository(target: ForgeTarget): string {
	return `${target.owner}/${target.repository}`.toLowerCase();
}
function repoMatches(value: unknown, target: ForgeTarget): boolean {
	const fullName = object(value).full_name;
	return (
		typeof fullName === "string" &&
		fullName.toLowerCase() === repository(target)
	);
}
function baseBranch(target: ForgeTarget): string {
	if (!target.baseRef.startsWith("refs/heads/"))
		throw new Error("Expected an enrolled branch ref");
	return target.baseRef.slice(11);
}

export class GitHubForge implements Forge {
	private readonly request: NonNullable<GitHubForgeOptions["fetch"]>;
	private readonly tokens: (target: ForgeTarget) => GitHubTokens | undefined;

	constructor(options: GitHubForgeOptions) {
		this.request = options.fetch ?? ((url, init) => fetch(url, init));
		const tokens = options.tokens;
		this.tokens = typeof tokens === "function" ? tokens : () => tokens;
	}

	private api(
		target: ForgeTarget,
		path: string,
		authority: Authority = "read",
		method = "GET",
		body?: unknown,
	): Promise<Response> {
		const credential = this.tokens(target)?.[authority];
		if (!credential)
			throw new Error(`GitHub ${authority} authority is not configured`);
		return this.request(
			`https://api.github.com/repos/${encode(target.owner)}/${encode(target.repository)}${path}`,
			{
				method,
				redirect: "error",
				signal: AbortSignal.timeout(15_000),
				headers: {
					authorization: `Bearer ${credential}`,
					accept: "application/vnd.github+json",
					"x-github-api-version": "2022-11-28",
					"content-type": "application/json",
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			},
		);
	}

	private async read(target: ForgeTarget, path: string): Promise<unknown> {
		const response = await this.api(target, path);
		if (!response.ok)
			throw new Error(`GitHub read could not be verified (${response.status})`);
		return response.json();
	}

	private async ref(target: ForgeTarget, name: string): Promise<string> {
		const ref = object(
			await this.read(target, `/git/ref/heads/${refPath(name)}`),
		);
		const commit = object(ref.object);
		if (commit.type !== "commit" || !isCommitSha(commit.sha))
			throw new Error("GitHub ref is not pinned to a commit");
		return commit.sha;
	}

	private matchingPull(
		operation: DraftOperation,
		value: unknown,
	): Record<string, unknown> | null {
		const pull = object(value);
		const head = object(pull.head);
		const base = object(pull.base);
		return repoMatches(head.repo, operation.target) &&
			repoMatches(base.repo, operation.target) &&
			base.ref === baseBranch(operation.target)
			? pull
			: null;
	}

	private draft(operation: DraftOperation, value: unknown): DraftPr | null {
		const pull = this.matchingPull(operation, value);
		const head = object(pull?.head);
		const base = object(pull?.base);
		if (
			!pull ||
			head.ref !== branch(operation) ||
			head.sha !== operation.candidate.headSha ||
			base.sha !== operation.candidate.baseSha ||
			pull.state !== "open" ||
			pull.draft !== true ||
			typeof pull.number !== "number" ||
			!Number.isSafeInteger(pull.number) ||
			pull.number < 1
		)
			return null;
		return {
			repoId: operation.candidate.repoId,
			number: pull.number,
			url: `https://github.com/${operation.target.owner}/${operation.target.repository}/pull/${pull.number}`,
		};
	}

	async reconcileDraft(operation: DraftOperation): Promise<DraftPr | null> {
		const { target } = operation;
		const query = new URLSearchParams({
			state: "open",
			head: `${target.owner}:${branch(operation)}`,
			base: baseBranch(target),
			per_page: "2",
		});
		const pulls = await this.read(target, `/pulls?${query}`);
		return Array.isArray(pulls) && pulls.length === 1
			? this.draft(operation, pulls[0])
			: null;
	}

	async publishDraft(operation: DraftOperation): Promise<DraftPr> {
		const { target, candidate } = operation;
		if (
			!target.publishDrafts ||
			!isCommitSha(candidate.headSha) ||
			(await this.ref(target, baseBranch(target))) !== candidate.baseSha
		)
			throw new Error("GitHub draft publication scope or base is not current");
		const existing = await this.reconcileDraft(operation);
		if (existing) return existing;
		// Never update or force an existing branch. The trusted snapshot uploader
		// must have made the exact commit object available to this repository.
		const created = await this.api(target, "/git/refs", "draft", "POST", {
			ref: `refs/heads/${branch(operation)}`,
			sha: candidate.headSha,
		});
		if (!created.ok && created.status !== 422)
			throw new Error("GitHub candidate branch creation was not confirmed");
		if (
			(await this.ref(target, branch(operation))) !== candidate.headSha ||
			(await this.ref(target, baseBranch(target))) !== candidate.baseSha
		)
			throw new Error("GitHub draft head or base changed");
		const opened = await this.api(target, "/pulls", "draft", "POST", {
			head: branch(operation),
			base: baseBranch(target),
			title: `Factory review: ${candidate.repoId} ${candidate.headSha.slice(0, 12)}`,
			draft: true,
		});
		const draft = opened.ok
			? this.draft(operation, await opened.json())
			: await this.reconcileDraft(operation);
		if (!draft) throw new Error("GitHub did not confirm the exact draft PR");
		return draft;
	}

	private async pull(
		operation: ForgeOperation,
	): Promise<Record<string, unknown>> {
		const draft = operation.draft;
		if (
			!draft ||
			draft.repoId !== operation.candidate.repoId ||
			!Number.isSafeInteger(draft.number) ||
			draft.number < 1
		)
			throw new Error("A recorded GitHub draft PR is required");
		const pull = this.matchingPull(
			operation,
			await this.read(operation.target, `/pulls/${draft.number}`),
		);
		if (!pull || pull.number !== draft.number)
			throw new Error("GitHub PR left its enrolled repository or base branch");
		return pull;
	}

	private async commit(target: ForgeTarget, sha: string) {
		if (!isCommitSha(sha)) throw new Error("Invalid GitHub commit identity");
		return object(await this.read(target, `/git/commits/${sha}`));
	}

	private deployment(operation: ForgeOperation): DeploymentTarget | undefined {
		const selected = operation.deployment;
		return selected &&
			operation.action.operation === "deploy" &&
			selected.environment === operation.action.target &&
			selected.ref !== baseBranch(operation.target) &&
			isCommitSha(selected.workflowRefSha) &&
			operation.target.deployments.some(
				({ environment, workflow, ref, workflowRefSha }) =>
					environment === selected.environment &&
					workflow === selected.workflow &&
					ref === selected.ref &&
					workflowRefSha === selected.workflowRefSha,
			)
			? selected
			: undefined;
	}

	private async deploymentReady(
		operation: ForgeOperation,
		target: DeploymentTarget,
	): Promise<boolean> {
		const [environment, workflow, workflowSha, protection] = await Promise.all([
			this.read(
				operation.target,
				`/environments/${encode(target.environment)}`,
			),
			this.read(
				operation.target,
				`/actions/workflows/${encode(target.workflow)}`,
			),
			this.ref(operation.target, target.ref),
			this.read(operation.target, `/branches/${encode(target.ref)}/protection`),
		]);
		const rules = object(protection);
		return (
			object(environment).name === target.environment &&
			object(workflow).state === "active" &&
			object(workflow).path === `.github/workflows/${target.workflow}` &&
			workflowSha === target.workflowRefSha &&
			object(rules.enforce_admins).enabled === true &&
			object(rules.allow_force_pushes).enabled === false &&
			object(rules.allow_deletions).enabled === false
		);
	}

	async inspect(operation: ForgeOperation): Promise<ForgeInspection> {
		const target = operation.target;
		const [pull, baseSha, branchProtection, commit] = await Promise.all([
			this.pull(operation),
			this.ref(target, baseBranch(target)),
			this.read(target, `/branches/${encode(baseBranch(target))}/protection`),
			this.commit(target, operation.candidate.headSha),
		]);
		const protection = object(branchProtection);
		const required = object(protection.required_status_checks);
		const treeSha = object(commit.tree).sha;
		const headSha = object(pull.head).sha;
		if (!isCommitSha(treeSha) || !isCommitSha(headSha))
			throw new Error("GitHub candidate tree or head was not confirmed");
		const deployment = this.deployment(operation);
		return {
			repoId: target.repoId,
			headSha,
			baseSha,
			treeSha,
			targetRef: target.baseRef,
			checksPassed: operation.mergedSha
				? pull.merged === true && pull.merge_commit_sha === operation.mergedSha
				: pull.state === "open" &&
					pull.draft === false &&
					pull.mergeable_state === "clean" &&
					object(pull.base).sha === operation.candidate.baseSha,
			strictProtection:
				required.strict === true &&
				((Array.isArray(required.contexts) && required.contexts.length > 0) ||
					(Array.isArray(required.checks) && required.checks.length > 0)) &&
				object(protection.enforce_admins).enabled === true,
			forcePushesDisabled:
				object(protection.allow_force_pushes).enabled === false &&
				object(protection.allow_deletions).enabled === false,
			environment: deployment?.environment,
			deploymentReady: deployment
				? await this.deploymentReady(operation, deployment)
				: undefined,
		};
	}

	private async merged(
		operation: ForgeOperation,
		sha: string,
	): Promise<ForgeResult> {
		const target = operation.target;
		const [commit, head, pull] = await Promise.all([
			this.commit(target, sha),
			this.ref(target, baseBranch(target)),
			this.pull(operation),
		]);
		const tree = object(commit.tree).sha;
		return head === sha &&
			pull.merged === true &&
			pull.merge_commit_sha === sha &&
			object(pull.head).sha === operation.candidate.headSha &&
			Array.isArray(commit.parents) &&
			commit.parents.length === 1 &&
			object(commit.parents[0]).sha === operation.candidate.baseSha &&
			isCommitSha(tree) &&
			tree === operation.expectedTree
			? { status: "applied", mergedSha: sha, treeSha: tree }
			: unknown;
	}

	async mergeExpectedHead(operation: ForgeOperation): Promise<ForgeResult> {
		const { target, action, candidate, draft } = operation;
		if (
			!draft ||
			!target.merge ||
			action.operation !== "merge" ||
			action.target !== target.baseRef ||
			!isCommitSha(operation.expectedTree)
		)
			return failed;
		const check = await this.inspect(operation);
		if (
			check.headSha !== candidate.headSha ||
			check.baseSha !== candidate.baseSha ||
			check.treeSha !== operation.expectedTree
		)
			return stale;
		if (
			!check.checksPassed ||
			!check.strictProtection ||
			!check.forcePushesDisabled ||
			expired(operation)
		)
			return failed;
		const response = await this.api(
			target,
			`/pulls/${draft.number}/merge`,
			"merge",
			"PUT",
			{ sha: candidate.headSha, merge_method: "squash" },
		);
		if (!response.ok)
			return response.status === 409
				? stale
				: response.status === 405
					? failed
					: unknown;
		const result = object(await response.json());
		return result.merged === true && isCommitSha(result.sha)
			? this.merged(operation, result.sha)
			: unknown;
	}

	async dispatchDeployment(operation: ForgeOperation): Promise<ForgeResult> {
		const deployment = this.deployment(operation);
		const { target, mergedSha } = operation;
		if (
			!deployment ||
			!isCommitSha(mergedSha) ||
			!/^[a-f0-9]{64}$/.test(operation.key)
		)
			return failed;
		const check = await this.inspect(operation);
		if (
			check.baseSha !== mergedSha ||
			check.headSha !== operation.candidate.headSha ||
			check.treeSha !== operation.expectedTree
		)
			return stale;
		if (
			!check.strictProtection ||
			!check.forcePushesDisabled ||
			!check.checksPassed ||
			!check.deploymentReady ||
			(await this.merged(operation, mergedSha)).status !== "applied" ||
			expired(operation)
		)
			return failed;
		// The owner-controlled workflow must check out merged_sha explicitly; its
		// workflow ref is intentionally separate from candidate-controlled code.
		const response = await this.api(
			target,
			`/actions/workflows/${encode(deployment.workflow)}/dispatches`,
			"deploy",
			"POST",
			{
				ref: deployment.ref,
				inputs: {
					environment: deployment.environment,
					merged_sha: mergedSha,
					factory_key: operation.key,
				},
			},
		);
		return response.ok ? this.reconcile(operation) : unknown;
	}

	async reconcile(operation: ForgeOperation): Promise<ForgeResult> {
		if (operation.action.operation === "merge") {
			const pull = await this.pull(operation);
			return pull.merged === true && isCommitSha(pull.merge_commit_sha)
				? this.merged(operation, pull.merge_commit_sha)
				: unknown;
		}
		const deployment = this.deployment(operation);
		const { target, mergedSha } = operation;
		if (!deployment || !isCommitSha(mergedSha)) return unknown;
		const runQuery = new URLSearchParams({
			event: "workflow_dispatch",
			branch: deployment.ref,
			head_sha: deployment.workflowRefSha,
			per_page: "100",
		});
		const runs = object(
			await this.read(
				target,
				`/actions/workflows/${encode(deployment.workflow)}/runs?${runQuery}`,
			),
		).workflow_runs;
		if (!Array.isArray(runs)) return unknown;
		const matches = runs
			.map(object)
			.filter(
				(run) =>
					run.display_title === `factory:${operation.key}` &&
					run.head_sha === deployment.workflowRefSha &&
					run.head_branch === deployment.ref &&
					run.event === "workflow_dispatch" &&
					repoMatches(run.repository, target),
			);
		if (
			matches.length !== 1 ||
			matches[0].conclusion !== "success" ||
			matches[0].status !== "completed"
		)
			return unknown;
		const query = new URLSearchParams({
			sha: mergedSha,
			environment: deployment.environment,
			per_page: "100",
		});
		const entries = await this.read(target, `/deployments?${query}`);
		if (!Array.isArray(entries)) return unknown;
		const receipts = entries
			.map(object)
			.filter(
				(entry) =>
					entry.sha === mergedSha &&
					entry.environment === deployment.environment &&
					object(entry.payload).factory_key === operation.key,
			);
		const id = receipts[0]?.id;
		if (
			receipts.length !== 1 ||
			typeof id !== "number" ||
			!Number.isSafeInteger(id) ||
			id < 1
		)
			return unknown;
		const statuses = await this.read(
			target,
			`/deployments/${id}/statuses?per_page=1`,
		);
		return Array.isArray(statuses) && object(statuses[0]).state === "success"
			? {
					status: "applied",
					deployedSha: mergedSha,
					environment: deployment.environment,
				}
			: unknown;
	}
}
