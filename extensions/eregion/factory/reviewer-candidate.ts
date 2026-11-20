import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../one-for-all/constants.js";
import type { WorktreeLease } from "./contracts.js";
import { isCommitSha } from "./forge.js";

export const REVIEW_BUNDLE = "review-candidate.bundle";
export const UNTRACKED_CANDIDATE_FILES = [
	"ls-files",
	"--others",
	"--exclude-standard",
	"--",
	".",
	`:(exclude,top)${RUNS_DIR}/**`,
	":(exclude,top)acache/plans/**",
];
export interface ReviewerCandidate {
	branch: string;
	base: string;
	env: NodeJS.ProcessEnv;
	head(): string;
	export(head: string): void;
}

/** Uses a private Git directory in the sandbox. The linked-worktree metadata stays read-only. */
export function createReviewerCandidate(
	workspace: WorktreeLease,
	attempt: string,
	jobId: string,
): ReviewerCandidate {
	const { path: cwd, baseSha: base, branch } = workspace;
	if (
		branch !== `factory/${jobId}` ||
		!/^[a-zA-Z0-9_-]{1,100}$/.test(jobId) ||
		!isCommitSha(base) ||
		realpathSync(attempt) !== attempt ||
		!lstatSync(attempt).isDirectory()
	)
		throw new Error("Invalid reviewer candidate workspace");
	const clean = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
	);
	const env: NodeJS.ProcessEnv = {
		...clean,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "core.hooksPath",
		GIT_CONFIG_VALUE_0: "/dev/null",
		GIT_AUTHOR_NAME: "Eregion Reviewer",
		GIT_COMMITTER_NAME: "Eregion Reviewer",
		GIT_AUTHOR_EMAIL: "reviewer@eregion.invalid",
		GIT_COMMITTER_EMAIL: "reviewer@eregion.invalid",
	};
	const git = (args: string[], vars = env) =>
		execFileSync("git", args, {
			cwd,
			env: vars,
			encoding: "utf8",
			timeout: 30_000,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	if (
		git(["rev-parse", "HEAD"]) !== base ||
		git(["symbolic-ref", "HEAD"]) !== `refs/heads/${branch}`
	)
		throw new Error("Candidate checkout moved before review");
	const objects = realpathSync(
		join(
			git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
			"objects",
		),
	);
	const gitDir = join(attempt, "review-git");
	mkdirSync(gitDir, { mode: 0o700 });
	git([
		"init",
		"--bare",
		`--object-format=${base.length === 40 ? "sha1" : "sha256"}`,
		`--initial-branch=${branch}`,
		gitDir,
	]);
	writeFileSync(join(gitDir, "objects/info/alternates"), `${objects}\n`, {
		flag: "wx",
		mode: 0o600,
	});
	const reviewEnv = {
		...env,
		GIT_DIR: gitDir,
		GIT_WORK_TREE: cwd,
		EREGION_FACTORY_REVIEW_BRANCH: branch,
		EREGION_FACTORY_REVIEW_BASE: base,
	};
	const run = (...args: string[]) => git(args, reviewEnv);
	const ref = `refs/heads/${branch}`;
	run("update-ref", ref, base);
	run("read-tree", base);
	const head = () => {
		if (run("symbolic-ref", "HEAD") !== ref)
			throw new Error("Reviewer moved off the assigned branch");
		return run("rev-parse", "HEAD");
	};
	return {
		branch,
		base,
		env: reviewEnv,
		head,
		export: (sha) => {
			if (
				!isCommitSha(sha) ||
				sha === base ||
				head() !== sha ||
				run("rev-list", "--parents", "-n1", sha) !== `${sha} ${base}` ||
				run("status", "--porcelain", "--untracked-files=no") ||
				run(...UNTRACKED_CANDIDATE_FILES)
			)
				throw new Error("Independent reviewer commit validation failed");
			const bundle = join(attempt, REVIEW_BUNDLE);
			run("bundle", "create", bundle, ref, `^${base}`);
		},
	};
}
