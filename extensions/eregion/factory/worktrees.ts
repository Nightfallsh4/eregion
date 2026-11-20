import { execFile } from "node:child_process";
import {
	lstatSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { EnrolledRepo, RepoRunKey, WorktreeLease } from "./contracts.js";
import { readBoundedBytes } from "./files.js";
import { UNTRACKED_CANDIDATE_FILES } from "./reviewer-candidate.js";

export type CommandTransport = (
	command: string,
	args: string[],
	cwd: string,
	env?: NodeJS.ProcessEnv,
) => Promise<string>;
export const execCommand: CommandTransport = (command, args, cwd, env) =>
	new Promise((accept, reject) => {
		const child = execFile(
			command,
			args,
			{ cwd, env, timeout: 60_000, maxBuffer: 1_048_576 },
			(error, stdout) => {
				if (error)
					reject(new Error(`${command} ${args[0]} failed`, { cause: error }));
				else accept(stdout);
			},
		);
		child.stdin?.end();
	});

export const safeComponent = (value: string): boolean =>
	/^[a-zA-Z0-9_-]{1,100}$/.test(value);
const sha = (value: string): boolean =>
	/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export function canonicalDirectory(path: string): string {
	if (
		!isAbsolute(path) ||
		realpathSync(path) !== path ||
		!lstatSync(path).isDirectory()
	)
		throw new Error("Expected a canonical directory");
	return path;
}

function readPointer(path: string): string {
	const stat = lstatSync(path);
	if (
		!stat.isFile() ||
		stat.nlink !== 1 ||
		stat.size > 8192 ||
		realpathSync(path) !== path
	)
		throw new Error("Invalid linked-worktree pointer");
	return readFileSync(path, "utf8").trimEnd();
}

function gitEnvironment(): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH,
		HOME: "/nonexistent",
		LANG: "C.UTF-8",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "core.hooksPath",
		GIT_CONFIG_VALUE_0: "/dev/null",
		WORKTRUNK_CONFIG_PATH: "/dev/null",
		WORKTRUNK_SYSTEM_CONFIG_PATH: "/dev/null",
		WORKTRUNK_PROJECT_CONFIG_PATH: "/dev/null",
	};
}

interface WorktrunkItem {
	branch?: string;
	head?: { sha?: string };
	worktree?: {
		path?: string;
		main?: boolean;
		detached?: boolean;
		branch_mismatch?: boolean;
		duplicate_branch?: boolean;
	};
}

export class WorktreeProvisioner {
	constructor(private readonly command: CommandTransport = execCommand) {}
	private git(repo: EnrolledRepo, args: string[]): Promise<string> {
		return this.command("git", args, repo.clonePath, gitEnvironment());
	}
	private wt(repo: EnrolledRepo, args: string[]): Promise<string> {
		return this.command("wt", args, repo.clonePath, gitEnvironment());
	}
	private async common(repo: EnrolledRepo): Promise<string> {
		if (repo.worktrunkPolicy !== "hooks-disabled")
			throw new Error("Worktrunk policy not approved");
		const clone = canonicalDirectory(repo.clonePath);
		const root = canonicalDirectory(repo.workspaceRoot);
		if (
			clone === root ||
			clone.startsWith(`${root}/`) ||
			root.startsWith(`${clone}/`) ||
			!/^\/[a-zA-Z0-9/_.-]+$/.test(root)
		)
			throw new Error("Expected a separate factory-owned workspace root");
		const [top, common] = (
			await this.git(repo, [
				"rev-parse",
				"--path-format=absolute",
				"--show-toplevel",
				"--git-common-dir",
			])
		)
			.trimEnd()
			.split("\n");
		if (top !== clone || common !== join(clone, ".git"))
			throw new Error("Expected a dedicated main clone");
		return canonicalDirectory(common);
	}
	async resolveBase(repo: EnrolledRepo): Promise<string> {
		await this.common(repo);
		if (
			!/^refs\/(?:heads|remotes)\/[a-zA-Z0-9_./-]+$/.test(repo.baseRef) ||
			repo.baseRef.startsWith("refs/heads/factory/")
		)
			throw new Error("Invalid enrolled base ref");
		await this.git(repo, ["check-ref-format", repo.baseRef]);
		const base = (
			await this.git(repo, [
				"rev-parse",
				"--verify",
				`${repo.baseRef}^{commit}`,
			])
		).trim();
		if (!sha(base)) throw new Error("Invalid base SHA");
		return base;
	}
	private async list(
		repo: EnrolledRepo,
		expectedPath: string,
	): Promise<WorktrunkItem[]> {
		const data = JSON.parse(
			await this.wt(repo, [
				"--config-set",
				`worktree-path = ${JSON.stringify(expectedPath)}`,
				"list",
				"--format=json",
			]),
		);
		if (data?.schema !== 2 || !Array.isArray(data.items))
			throw new Error("Unsupported Worktrunk JSON response");
		return data.items;
	}
	private expected(
		job: RepoRunKey,
		repo: EnrolledRepo,
		baseSha: string,
	): WorktreeLease {
		if (
			repo.projectId !== job.projectId ||
			repo.repoId !== job.repoId ||
			!safeComponent(job.jobId) ||
			!sha(baseSha)
		)
			throw new Error("Invalid worktree scope or base");
		return {
			branch: `factory/${job.jobId}`,
			path: join(repo.workspaceRoot, job.jobId),
			baseSha,
		};
	}
	async validate(
		job: RepoRunKey,
		repo: EnrolledRepo,
		workspace: WorktreeLease,
		initial = false,
		items?: WorktrunkItem[],
	): Promise<string> {
		const expected = this.expected(job, repo, workspace.baseSha);
		const common = await this.common(repo);
		const matches = (items ?? (await this.list(repo, expected.path))).filter(
			(item) =>
				item.branch === expected.branch ||
				item.worktree?.path === expected.path,
		);
		const item = matches[0];
		const wt = item?.worktree;
		const head = item?.head?.sha;
		if (
			workspace.path !== expected.path ||
			workspace.branch !== expected.branch ||
			matches.length !== 1 ||
			item.branch !== expected.branch ||
			wt?.path !== expected.path ||
			wt.main !== false ||
			wt.detached ||
			wt.branch_mismatch ||
			wt.duplicate_branch ||
			!head ||
			!sha(head)
		)
			throw new Error("Worktrunk did not report the expected linked worktree");
		canonicalDirectory(expected.path);
		const worktrees = await this.git(repo, [
			"worktree",
			"list",
			"--porcelain",
			"-z",
		]);
		const records = worktrees.split("\0\0").map((entry) => entry.split("\0"));
		const registered = records.filter(
			(fields) =>
				fields.includes(`worktree ${expected.path}`) ||
				fields.includes(`branch refs/heads/${expected.branch}`),
		);
		if (
			registered.length !== 1 ||
			![
				`worktree ${expected.path}`,
				`HEAD ${head}`,
				`branch refs/heads/${expected.branch}`,
			].every((field) => registered[0].includes(field)) ||
			registered[0].some((field) => field.startsWith("prunable"))
		)
			throw new Error(
				"Expected workspace is not a registered linked worktree of the enrolled clone",
			);
		const gitfile = join(expected.path, ".git");
		const pointer = /^gitdir: (.+)$/.exec(readPointer(gitfile));
		if (!pointer || !isAbsolute(pointer[1]))
			throw new Error("Invalid Git worktree pointer");
		const gitdir = canonicalDirectory(pointer[1]);
		if (
			dirname(gitdir) !== join(common, "worktrees") ||
			readPointer(join(gitdir, "gitdir")) !== gitfile
		)
			throw new Error("Linked worktree ownership mismatch");
		if (head !== expected.baseSha) {
			if (initial)
				throw new Error("Worktree does not start at its pinned base");
			await this.git(repo, [
				"merge-base",
				"--is-ancestor",
				expected.baseSha,
				head,
			]);
		}
		return common;
	}
	/** Promote only the verified single commit, with a compare-and-swap on its assigned ref. */
	async acceptReviewerCandidate(
		job: RepoRunKey,
		repo: EnrolledRepo,
		workspace: WorktreeLease,
		path: string,
		head: string,
	): Promise<void> {
		if (!sha(head) || head === workspace.baseSha)
			throw new Error("Invalid reviewer candidate head");
		await this.validate(job, repo, workspace);
		const privateDir = mkdtempSync(join(repo.clonePath, ".eregion-candidate-"));
		try {
			const bundle = join(privateDir, "candidate.bundle");
			writeFileSync(bundle, readBoundedBytes(path, 16 * 1024 * 1024), {
				flag: "wx",
				mode: 0o600,
			});
			const ref = `refs/heads/${workspace.branch}`;
			const git = (args: string[], index?: string) =>
				this.command(
					"git",
					["-c", "core.fsmonitor=false", ...args],
					workspace.path,
					{ ...gitEnvironment(), ...(index ? { GIT_INDEX_FILE: index } : {}) },
				);
			if (
				(await git(["bundle", "list-heads", bundle])).trim() !==
				`${head} ${ref}`
			)
				throw new Error("Bundle does not name the assigned commit and branch");
			const current = (await git(["rev-parse", "HEAD"])).trim();
			if (current !== head && current !== workspace.baseSha)
				throw new Error("Candidate branch already moved");
			if (current !== head) {
				await git(["bundle", "verify", bundle]);
				await git([
					"-c",
					"fetch.fsckObjects=true",
					"fetch",
					"--no-auto-maintenance",
					"--no-write-fetch-head",
					"--no-tags",
					"--no-recurse-submodules",
					"--",
					bundle,
					ref,
				]);
			}
			if (
				(await git(["rev-list", "--parents", "-n1", head])).trim() !==
					`${head} ${workspace.baseSha}` ||
				(await git(["symbolic-ref", "HEAD"])).trim() !== ref
			)
				throw new Error(
					"Candidate commit is not scoped to the assigned base and branch",
				);
			const index = join(privateDir, "index");
			await git(["read-tree", head], index);
			await git(
				["diff", "--no-ext-diff", "--no-textconv", "--quiet", head, "--"],
				index,
			);
			if ((await git(UNTRACKED_CANDIDATE_FILES, index)).trim())
				throw new Error("Candidate omits untracked working files");
			await git(["update-ref", ref, head, current]);
			await git(["read-tree", head]);
		} finally {
			rmSync(privateDir, { recursive: true, force: true });
		}
	}
	async ensureWorktree(
		job: RepoRunKey,
		repo: EnrolledRepo,
		baseSha: string,
		recorded?: WorktreeLease,
	): Promise<WorktreeLease> {
		const expected = this.expected(job, repo, baseSha);
		await this.common(repo);
		if (!(await this.wt(repo, ["--version"])).startsWith("wt "))
			throw new Error("Worktrunk unavailable");
		const items = await this.list(repo, expected.path);
		if (
			recorded ||
			items.some(
				(item) =>
					item.branch === expected.branch ||
					item.worktree?.path === expected.path,
			)
		) {
			const workspace = recorded ?? expected;
			if (workspace.baseSha !== baseSha)
				throw new Error("Recorded base changed");
			await this.validate(job, repo, workspace, !recorded, items);
			return workspace;
		}
		try {
			lstatSync(expected.path);
			throw new Error("Unexpected path already occupies the job workspace");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const result = JSON.parse(
			await this.wt(repo, [
				"--config-set",
				`worktree-path = ${JSON.stringify(expected.path)}`,
				"switch",
				"--create",
				expected.branch,
				`--base=${baseSha}`,
				"--no-hooks",
				"--no-cd",
				"--format=json",
			]),
		);
		if (
			result?.path !== expected.path ||
			result.branch !== expected.branch ||
			result.action !== "created" ||
			result.created_branch !== true
		)
			throw new Error("Unexpected Worktrunk creation result");
		await this.validate(job, repo, expected, true);
		return expected;
	}
}

export function ensureWorktree(
	job: RepoRunKey,
	repo: EnrolledRepo,
	baseSha: string,
): Promise<WorktreeLease> {
	return new WorktreeProvisioner().ensureWorktree(job, repo, baseSha);
}

export function safeMountPath(path: string): string {
	if (path !== resolve(path) || !/^\/[a-zA-Z0-9/_.-]+$/.test(path))
		throw new Error("Unsupported sandbox mount path");
	return path;
}
