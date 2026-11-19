import { afterEach, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	EnrolledRepo,
	RepoRunKey,
} from "../extensions/eregion/factory/contracts.js";
import { WorkerSandbox } from "../extensions/eregion/factory/sandbox.js";
import {
	type CommandTransport,
	WorktreeProvisioner,
} from "../extensions/eregion/factory/worktrees.js";

const key: RepoRunKey = {
	projectId: "project",
	taskId: "task",
	repoId: "repo",
	jobId: "job",
};
const base = "a".repeat(40);
const next = "b".repeat(40);
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "factory-worktrees-"));
	dirs.push(dir);
	const repo: EnrolledRepo = {
		projectId: "project",
		repoId: "repo",
		clonePath: join(dir, "clone"),
		workspaceRoot: join(dir, "workspaces"),
		baseRef: "refs/heads/main",
		qualityProfile: {
			commands: { unit: "true" },
			required: ["unit"],
			timeoutMs: 1000,
		},
		worktrunkPolicy: "hooks-disabled",
	};
	const path = join(repo.workspaceRoot, "job");
	const common = join(repo.clonePath, ".git");
	const control = join(common, "worktrees", "job");
	mkdirSync(control, { recursive: true });
	mkdirSync(repo.workspaceRoot);
	let created = false;
	let head = base;
	let registered = true;
	const calls: string[][] = [];
	const command: CommandTransport = async (command, args, cwd) => {
		expect(cwd).toBe(repo.clonePath);
		calls.push([command, ...args]);
		if (command === "wt" && args.includes("--version")) return "wt 0.80.0";
		if (args.includes("list") && command === "wt")
			return JSON.stringify({
				schema: 2,
				items: created
					? [
							{
								branch: "factory/job",
								head: { sha: head },
								worktree: {
									path,
									main: false,
									branch_mismatch: !args.includes(
										`worktree-path = ${JSON.stringify(path)}`,
									),
								},
							},
						]
					: [],
			});
		if (args.includes("switch") && command === "wt") {
			created = true;
			mkdirSync(path);
			writeFileSync(join(path, ".git"), `gitdir: ${control}\n`);
			writeFileSync(join(control, "gitdir"), `${path}/.git\n`);
			return JSON.stringify({
				action: "created",
				path,
				branch: "factory/job",
				created_branch: true,
			});
		}
		if (args.includes("--show-toplevel"))
			return `${repo.clonePath}\n${common}\n`;
		if (args.includes("rev-parse")) return base;
		if (args.includes("merge-base")) return "";
		if (args.includes("worktree") && args.includes("list"))
			return created && registered
				? `worktree ${path}\0HEAD ${head}\0branch refs/heads/factory/job\0\0`
				: "";
		throw new Error(`Unexpected command ${command} ${args.join(" ")}`);
	};
	return {
		dir,
		repo,
		path,
		common,
		control,
		calls,
		command,
		rejectRegistration: () => {
			registered = false;
		},
		advance: () => {
			head = next;
		},
	};
}

test("wt_is_the_only_provisioner", async () => {
	const f = fixture();
	const provisioner = new WorktreeProvisioner(f.command);
	expect(await provisioner.ensureWorktree(key, f.repo, base)).toEqual({
		path: f.path,
		branch: "factory/job",
		baseSha: base,
	});
	expect(f.calls.filter((call) => call.includes("switch"))).toEqual([
		expect.arrayContaining([
			"wt",
			"--create",
			"factory/job",
			`--base=${base}`,
			"--no-hooks",
			"--format=json",
		]),
	]);
	expect(f.calls.some((call) => call.includes("add"))).toBe(false);
});

test("workspace_path_must_be_a_registered_linked_worktree", async () => {
	const f = fixture();
	f.rejectRegistration();
	await expect(
		new WorktreeProvisioner(f.command).ensureWorktree(key, f.repo, base),
	).rejects.toThrow(/registered/);
});

test("retry_reuses_the_same_branch", async () => {
	const f = fixture();
	const first = await new WorktreeProvisioner(f.command).ensureWorktree(
		key,
		f.repo,
		base,
	);
	f.advance();
	expect(
		await new WorktreeProvisioner(f.command).ensureWorktree(
			key,
			f.repo,
			base,
			first,
		),
	).toEqual(first);
	expect(f.calls.filter((call) => call.includes("switch"))).toHaveLength(1);
});

test("missing_isolation_blocks_start", async () => {
	const f = fixture();
	const workspace = await new WorktreeProvisioner(f.command).ensureWorktree(
		key,
		f.repo,
		base,
	);
	let calls = 0;
	const sandbox = new WorkerSandbox(undefined, f.repo, f.dir, async () => {
		calls++;
		return "";
	});
	await expect(
		sandbox.launch(workspace, {
			key,
			workspace,
			runId: "run",
			options: { request: "Task", qualityProfile: f.repo.qualityProfile },
		}),
	).rejects.toThrow(/isolation/);
	expect(calls).toBe(0);
});

async function sandboxFixture(
	injectedMount: boolean,
	extraCapability?: string,
) {
	const f = fixture();
	const provisioner = new WorktreeProvisioner(f.command);
	const workspace = await provisioner.ensureWorktree(key, f.repo, base);
	const commands: string[][] = [];
	const sandbox = new WorkerSandbox(
		{ runner: "/usr/bin/podman", image: `sha256:${"c".repeat(64)}` },
		f.repo,
		f.dir,
		async (_command, args) => {
			commands.push(args);
			if (args[0] === "info") return "true";
			if (args[0] === "create") return "c".repeat(64);
			if (args[0] === "container" && args[1] === "inspect") {
				const create = commands.find((call) => call[0] === "create");
				assert.ok(create);
				const identity = create[create.indexOf("--name") + 1];
				const bind = {
					Type: "bind",
					Options: ["bind", "nosuid", "nodev"],
					Propagation: "rprivate",
				};
				return JSON.stringify([
					{
						Id: "c".repeat(64),
						Name: identity,
						State: { Status: "created" },
						Config: {
							WorkingDir: workspace.path,
							Labels: { "org.eregion.attempt": identity },
						},
						HostConfig: {
							ReadonlyRootfs: true,
							NetworkMode: "none",
							Privileged: false,
							SecurityOpt: ["no-new-privileges"],
							CapAdd: extraCapability ? [extraCapability] : [],
							CapDrop: [
								"CAP_CHOWN",
								"CAP_DAC_OVERRIDE",
								"CAP_FOWNER",
								"CAP_FSETID",
								"CAP_KILL",
								"CAP_NET_BIND_SERVICE",
								"CAP_SETFCAP",
								"CAP_SETGID",
								"CAP_SETPCAP",
								"CAP_SETUID",
								"CAP_SYS_CHROOT",
							],
						},
						EffectiveCaps: null,
						BoundingCaps: null,
						Mounts: [
							{
								...bind,
								Source: workspace.path,
								Destination: workspace.path,
								RW: true,
							},
							{
								...bind,
								Source: f.common,
								Destination: f.common,
								RW: false,
							},
							{
								...bind,
								Source: join(f.dir, "jobs", "job", "1"),
								Destination: "/factory-job",
								RW: true,
							},
							...(injectedMount
								? [
										{
											Type: "bind",
											Source: "/home/operator/.config",
											Destination: "/host-config",
											RW: false,
										},
									]
								: []),
						],
					},
				]);
			}
			if (args[0] === "start") return args[1];
			throw new Error("Unexpected runner operation");
		},
		provisioner,
	);
	const launch = () =>
		sandbox.launch(workspace, {
			key,
			workspace,
			runId: "run",
			options: { request: "Task", qualityProfile: f.repo.qualityProfile },
		});
	return { f, workspace, commands, launch };
}

test("runner-added mount blocks start before any worker executes", async () => {
	const { commands, launch } = await sandboxFixture(true);
	await expect(launch()).rejects.toThrow(/boundary/);
	expect(commands.some((call) => call[0] === "start")).toBe(false);
});

test("runner-added capabilities block start", async () => {
	const { commands, launch } = await sandboxFixture(false, "CAP_NET_RAW");
	await expect(launch()).rejects.toThrow(/boundary/);
	expect(commands.some((call) => call[0] === "start")).toBe(false);
});

test("worker_profile_excludes_host_and_other_project_mounts", async () => {
	const { f, workspace, commands, launch } = await sandboxFixture(false);
	await launch();
	const args = commands.find((call) => call[0] === "create");
	assert.ok(args);
	const volumes = args.flatMap((arg, index) =>
		arg === "--volume" ? [args[index + 1]] : [],
	);
	expect(volumes).toEqual([
		`${workspace.path}:${workspace.path}:rw,bind,rprivate,nosuid,nodev`,
		`${f.common}:${f.common}:ro,bind,rprivate,nosuid,nodev`,
		`${join(f.dir, "jobs", "job", "1")}:/factory-job:rw,bind,rprivate,nosuid,nodev`,
	]);
	expect(args).toEqual(
		expect.arrayContaining([
			"--network=none",
			"--read-only",
			"--image-volume=ignore",
			"--security-opt=no-new-privileges",
		]),
	);
});
