import { expect, test } from "bun:test";
import type { ForgeOperation } from "../extensions/eregion/factory/forge.js";
import { GitHubForge } from "../extensions/eregion/factory/github.js";

const sha = (value: string) => value.repeat(40);
const candidate = { repoId: "api", headSha: sha("a"), baseSha: sha("b") };
const target = {
	projectId: "alpha",
	repoId: "api",
	owner: "org",
	repository: "api",
	baseRef: "refs/heads/main",
	publishDrafts: true,
	merge: true,
	deployments: [],
};
const operation: ForgeOperation = {
	candidate,
	target,
	packetId: "packet",
	key: "1".repeat(64),
	draft: { repoId: "api", url: "https://github.com/org/api/pull/1", number: 1 },
	action: {
		candidate,
		operation: "merge",
		order: 1,
		target: "refs/heads/main",
	},
	expectedTree: sha("c"),
};

function fixture(
	t: {
		getRef?: string;
		resultingTree?: string;
		strict?: boolean;
		receiptEnvironment?: string;
	} = {},
) {
	const writes: Array<{ url: string; data: unknown; token: string | null }> =
		[];
	let merged = t.getRef === sha("d");
	const forge = new GitHubForge({
		tokens: { read: "read", draft: "draft", merge: "merge", deploy: "deploy" },
		fetch: async (url, options) => {
			const u = new URL(String(url));
			expect(u.origin).toBe("https://api.github.com");
			if (options?.method !== "GET") {
				writes.push({
					url: u.pathname,
					data: JSON.parse(String(options?.body)),
					token: new Headers(options?.headers).get("authorization"),
				});
				if (u.pathname.endsWith("/merge")) {
					merged = true;
					return Response.json({ merged: true, sha: sha("d") });
				}
				return new Response(null, { status: 204 });
			}
			if (u.pathname.endsWith("/git/ref/heads/main"))
				return Response.json({
					object: {
						type: "commit",
						sha: t.getRef ?? (merged ? sha("d") : candidate.baseSha),
					},
				});
			if (u.pathname.endsWith("/git/ref/heads/owner-release"))
				return Response.json({ object: { type: "commit", sha: sha("f") } });
			if (u.pathname.endsWith(`/git/commits/${candidate.headSha}`))
				return Response.json({ tree: { sha: sha("c") } });
			if (u.pathname.endsWith(`/git/commits/${sha("d")}`))
				return Response.json({
					tree: { sha: t.resultingTree ?? sha("c") },
					parents: [{ sha: candidate.baseSha }],
				});
			if (u.pathname.endsWith("/pulls/1"))
				return Response.json({
					number: 1,
					html_url: "https://github.com/org/api/pull/1",
					state: merged ? "closed" : "open",
					draft: false,
					mergeable_state: "clean",
					merged,
					merge_commit_sha: merged ? sha("d") : null,
					head: {
						sha: candidate.headSha,
						ref: "candidate",
						repo: { full_name: "org/api" },
					},
					base: {
						sha: candidate.baseSha,
						ref: "main",
						repo: { full_name: "org/api" },
					},
				});
			if (u.pathname.endsWith("/protection"))
				return Response.json({
					required_status_checks: {
						strict: t.strict ?? true,
						contexts: ["tests"],
					},
					enforce_admins: { enabled: true },
					allow_force_pushes: { enabled: false },
					allow_deletions: { enabled: false },
				});
			if (u.pathname.endsWith("/environments/staging"))
				return Response.json({ name: "staging" });
			if (u.pathname.endsWith("/actions/workflows/deploy.yml"))
				return Response.json({
					path: ".github/workflows/deploy.yml",
					state: "active",
				});
			if (u.pathname.endsWith("/actions/workflows/deploy.yml/runs"))
				return Response.json({
					workflow_runs: t.receiptEnvironment
						? [
								{
									display_title: `factory:${operation.key}`,
									head_sha: sha("f"),
									head_branch: "owner-release",
									event: "workflow_dispatch",
									repository: { full_name: "org/api" },
									conclusion: "success",
									status: "completed",
								},
							]
						: [],
				});
			if (u.pathname.endsWith("/deployments"))
				return Response.json([
					{
						id: 123,
						sha: sha("d"),
						environment: t.receiptEnvironment,
						payload: { factory_key: operation.key },
					},
				]);
			if (u.pathname.endsWith("/deployments/123/statuses"))
				return Response.json([{ state: "success" }]);
			throw new Error(`Unexpected GitHub request ${url}`);
		},
	});
	return { forge, writes };
}

test("GitHub merge carries the expected head and verifies the actual resulting tree", async () => {
	const { forge, writes } = fixture({ resultingTree: sha("e") });
	expect((await forge.inspect(operation)).strictProtection).toBe(true);
	expect(await forge.mergeExpectedHead(operation)).toEqual({
		status: "unknown",
	});
	expect(writes).toEqual([
		{
			url: "/repos/org/api/pulls/1/merge",
			data: { sha: candidate.headSha, merge_method: "squash" },
			token: "Bearer merge",
		},
	]);
});

test("GitHub checks base and strict protection immediately before merge", async () => {
	for (const state of [{ strict: false }, { getRef: sha("9") }]) {
		const { forge, writes } = fixture(state);
		expect(await forge.mergeExpectedHead(operation)).toEqual({
			status: "getRef" in state ? "stale" : "failed",
		});
		expect(writes).toEqual([]);
	}
});

function deploymentOperation(): ForgeOperation {
	const deployment = {
		environment: "staging",
		workflow: "deploy.yml",
		ref: "owner-release",
		workflowRefSha: sha("f"),
	};
	const enrolled = { ...target, deployments: [deployment] };
	return {
		...operation,
		target: enrolled,
		action: { ...operation.action, operation: "deploy", target: "staging" },
		deployment,
		mergedSha: sha("d"),
	};
}

test("GitHub reconciliation needs a successful deployment receipt from the exact named environment", async () => {
	for (const receiptEnvironment of ["production", "staging"]) {
		const { forge, writes } = fixture({ getRef: sha("d"), receiptEnvironment });
		expect(await forge.reconcile(deploymentOperation())).toEqual(
			receiptEnvironment === "staging"
				? { status: "applied", deployedSha: sha("d"), environment: "staging" }
				: { status: "unknown" },
		);
		expect(writes).toEqual([]);
	}
});

test("GitHub dispatch is pinned to the enrolled workflow ref and exact deployment inputs", async () => {
	const { forge, writes } = fixture({ getRef: sha("d") });
	expect(await forge.dispatchDeployment(deploymentOperation())).toEqual({
		status: "unknown",
	});
	expect(writes).toEqual([
		{
			url: "/repos/org/api/actions/workflows/deploy.yml/dispatches",
			data: {
				ref: "owner-release",
				inputs: {
					environment: "staging",
					merged_sha: sha("d"),
					factory_key: operation.key,
				},
			},
			token: "Bearer deploy",
		},
	]);
});
