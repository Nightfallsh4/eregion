import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import type {
	EnrolledRepo,
	HostedPhaseLease,
	JobLease,
	Liveness,
	ProcessIdentity,
	WorkerInvocation,
	WorktreeLease,
} from "./contracts.js";
import { assertPrivate } from "./store.js";
import type { HostedPhaseRequest } from "./phase-launcher.js";
import type { PiTurnBinding } from "./pi-broker-protocol.js";

const ENTRYPOINT = "/opt/eregion/extensions/eregion/factory/worker-entry.mjs";
const PHASE_ENV = [
	"PATH=/usr/local/bin:/usr/bin:/bin",
	"HOME=/tmp/factory-home",
	"GIT_CONFIG_NOSYSTEM=1",
	"GIT_OPTIONAL_LOCKS=0",
];
export const PHASE_LAUNCH_SOCKET = "/factory-launch/launcher.sock";
export interface PhaseBridgeMount {
	directory: string;
	binding: PiTurnBinding;
}
function privateSocketMount(path: string, name: string): string {
	const source = safeMountPath(path);
	assertPrivate(source, "directory");
	const stat = lstatSync(join(source, name));
	if (
		readdirSync(source).length !== 1 ||
		!stat.isSocket() ||
		stat.uid !== process.getuid?.() ||
		(stat.mode & 0o077) !== 0
	)
		throw new BoundaryRejectedError("Invalid private phase socket mount");
	return source;
}
import {
	type CommandTransport,
	execCommand,
	safeComponent,
	safeMountPath,
	WorktreeProvisioner,
} from "./worktrees.js";

/** Owner-approved local image with Node, Pi and the trusted Eregion package preinstalled. */
export interface LinuxSandboxProfile {
	runner: string;
	image: string;
}
export interface WorkerProcess {
	identity: string;
	containerId?: string;
	/** Effective host process, if it is still live; container identity is separate. */
	processIdentity?(): Promise<ProcessIdentity | null>;
	wait(): Promise<number>;
	cancel(): Promise<void>;
}

function procIdentity(pid: number): ProcessIdentity | null {
	const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	if (!/^[a-f0-9-]{36}$/.test(bootId))
		throw new Error("Cannot verify host boot ID");
	let stat: string;
	try {
		stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	if (fields[0] === "Z" || fields[0] === "X") return null;
	if (!/^\d+$/.test(fields[19] ?? ""))
		throw new Error("Cannot verify process start time");
	return { pid, bootId, startTime: fields[19] };
}
export function coordinatorIdentity(): ProcessIdentity {
	const identity = procIdentity(process.pid);
	if (!identity) throw new Error("Cannot verify coordinator process");
	return identity;
}
export function processLiveness(identity?: ProcessIdentity): Liveness {
	if (!identity || !Number.isSafeInteger(identity.pid) || identity.pid < 1)
		return "unknown";
	try {
		const current = procIdentity(identity.pid);
		return current?.bootId === identity.bootId &&
			current.startTime === identity.startTime
			? "live"
			: "dead";
	} catch {
		return "unknown";
	}
}

export class BoundaryRejectedError extends Error {}

export interface BindMount {
	Type: string;
	Source: string;
	Destination: string;
	RW: boolean;
}

// Podman can report --cap-drop=all either literally or as the complete
// default set that it subtracted. A partial drop or any added capability
// is not evidence of the boundary we requested.
const podmanDefaultCapabilities = [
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
];
export function droppedAllCapabilities(
	dropped: unknown,
	added: unknown,
): boolean {
	if (!Array.isArray(dropped) || !Array.isArray(added) || added.length !== 0)
		return false;
	const names = new Set(
		dropped
			.filter((value): value is string => typeof value === "string")
			.map((value) => value.toUpperCase()),
	);
	return (
		names.has("ALL") ||
		podmanDefaultCapabilities.every((value) => names.has(value))
	);
}
export function matchesBind(
	actual: BindMount & { Options?: string[]; Propagation?: string },
	expected: BindMount,
): boolean {
	return (
		actual.Type === expected.Type &&
		actual.Source === expected.Source &&
		actual.Destination === expected.Destination &&
		actual.RW === expected.RW &&
		actual.Propagation === "rprivate" &&
		Array.isArray(actual.Options) &&
		["bind", "nosuid", "nodev"].every((option) =>
			actual.Options?.includes(option),
		) &&
		!actual.Options.includes("rbind")
	);
}

export interface HostedPhaseContainerExpectation {
	id: string;
	image: string;
	cwd: string;
	mounts: BindMount[];
	environment: string[];
	command?: string[];
	user?: string;
}

/** Verify the effective, not merely requested, phase specification before start. */
export function verifyHostedPhaseContainer(
	value: unknown,
	expected: HostedPhaseContainerExpectation,
): void {
	const info = value as {
		Id?: unknown;
		Image?: unknown;
		State?: { Status?: unknown };
		Config?: {
			WorkingDir?: unknown;
			Env?: unknown;
			Entrypoint?: unknown;
			Cmd?: unknown;
			User?: unknown;
			Healthcheck?: { Test?: unknown };
		};
		HostConfig?: {
			Privileged?: unknown;
			ReadonlyRootfs?: unknown;
			NetworkMode?: unknown;
			PidMode?: unknown;
			IpcMode?: unknown;
			UTSMode?: unknown;
			PidsLimit?: unknown;
			Memory?: unknown;
			UsernsMode?: unknown;
			Devices?: unknown;
			SecurityOpt?: unknown;
			CapDrop?: unknown;
			CapAdd?: unknown;
			CgroupMode?: unknown;
			LogConfig?: { Type?: unknown };
			RestartPolicy?: { Name?: unknown; MaximumRetryCount?: unknown };
			AutoRemove?: unknown;
			Tmpfs?: Record<string, string>;
			Ulimits?: { Name: string; Soft: number; Hard: number }[];
		};
		EffectiveCaps?: unknown;
		BoundingCaps?: unknown;
		Mounts?: unknown;
	} | null;
	const config = info?.Config;
	const host = info?.HostConfig;
	const exact = (actual: unknown, wanted: string[]) =>
		Array.isArray(actual) &&
		actual.length === wanted.length &&
		actual.every((value, index) => value === wanted[index]);
	const env = config?.Env;
	if (
		!info ||
		info.Id !== expected.id ||
		(info.Image !== expected.image &&
			`sha256:${info.Image}` !== expected.image) ||
		info.State?.Status !== "created" ||
		config?.WorkingDir !== expected.cwd ||
		!Array.isArray(env) ||
		env.length !== expected.environment.length ||
		new Set(env).size !== env.length ||
		!expected.environment.every((entry) => env.includes(entry)) ||
		!exact(config.Entrypoint, ["/usr/bin/node"]) ||
		!exact(config.Cmd, expected.command ?? [ENTRYPOINT]) ||
		!exact(config.Healthcheck?.Test, ["NONE"]) ||
		(expected.user !== undefined &&
			(config.User !== expected.user ||
				host?.UsernsMode !== "private" ||
				!exact(host.Devices, []))) ||
		host?.Privileged !== false ||
		host.ReadonlyRootfs !== true ||
		host.NetworkMode !== "none" ||
		host.PidMode !== "private" ||
		host.IpcMode !== "private" ||
		host.UTSMode !== "private" ||
		host.PidsLimit !== 128 ||
		host.Memory !== 2 * 1024 * 1024 * 1024 ||
		host.CgroupMode !== "private" ||
		host.LogConfig?.Type !== "none" ||
		host.RestartPolicy?.Name !== "no" ||
		host.RestartPolicy.MaximumRetryCount !== 0 ||
		host.AutoRemove !== false ||
		!host.Tmpfs ||
		Object.keys(host.Tmpfs).length !== 1 ||
		host.Tmpfs["/tmp"] !==
			"rw,nosuid,nodev,size=128m,mode=1777,rprivate,tmpcopyup" ||
		!Array.isArray(host.Ulimits) ||
		!host.Ulimits.some(
			({ Name, Soft, Hard }) =>
				Name === "RLIMIT_FSIZE" && Soft === 16777216 && Hard === 16777216,
		) ||
		!Array.isArray(host.SecurityOpt) ||
		!host.SecurityOpt.some(
			(value: unknown) =>
				value === "no-new-privileges" || value === "no-new-privileges:true",
		) ||
		host.SecurityOpt.some(
			(value: unknown) =>
				value !== "no-new-privileges" && value !== "no-new-privileges:true",
		) ||
		!droppedAllCapabilities(host.CapDrop, host.CapAdd) ||
		[info.EffectiveCaps, info.BoundingCaps].some(
			(caps) => caps != null && (!Array.isArray(caps) || caps.length > 0),
		) ||
		!Array.isArray(info.Mounts) ||
		info.Mounts.length !== expected.mounts.length ||
		!expected.mounts.every((mount) =>
			(info.Mounts as BindMount[]).some((actual) => matchesBind(actual, mount)),
		)
	)
		throw new BoundaryRejectedError(
			"Hosted phase container specification is not permitted",
		);
}

/** The coordinator looks up only its deterministic attempt name, never a worker-supplied PID. */
export class WorkerSandbox {
	constructor(
		private readonly profile: LinuxSandboxProfile | undefined,
		private readonly repo: EnrolledRepo,
		private readonly stateDir: string,
		private readonly command: CommandTransport = execCommand,
		private readonly worktrees = new WorktreeProvisioner(),
	) {}

	attemptDir(jobId: string, version: number): string {
		if (!safeComponent(jobId) || !Number.isSafeInteger(version) || version < 1)
			throw new Error("Invalid worker attempt");
		return join(this.stateDir, "jobs", jobId, String(version));
	}
	identity(lease: JobLease): string {
		this.attemptDir(lease.key.jobId, lease.version);
		return `eregion-${createHash("sha256")
			.update(JSON.stringify([this.stateDir, lease.key.jobId, lease.version]))
			.digest("hex")
			.slice(0, 48)}`;
	}
	private run(args: string[]): Promise<string> {
		if (
			process.platform !== "linux" ||
			!this.profile ||
			!isAbsolute(this.profile.runner) ||
			!/^sha256:[a-f0-9]{64}$/.test(this.profile.image)
		)
			throw new Error("No verifiable Linux worker isolation profile");
		// Do not inherit ambient container remotes, registry auth, shell variables or proxies.
		const {
			PATH,
			HOME,
			XDG_RUNTIME_DIR,
			XDG_CONFIG_HOME,
			DBUS_SESSION_BUS_ADDRESS,
		} = process.env;
		return this.command(this.profile.runner, args, this.stateDir, {
			PATH,
			HOME,
			XDG_RUNTIME_DIR,
			XDG_CONFIG_HOME,
			DBUS_SESSION_BUS_ADDRESS,
		});
	}
	async verify(): Promise<void> {
		if (
			(
				await this.run(["info", "--format", "{{.Host.Security.Rootless}}"])
			).trim() !== "true"
		)
			throw new Error("Worker isolation requires a local rootless runner");
	}
	async launch(
		workspace: WorktreeLease,
		invocation: WorkerInvocation,
		version = 1,
	): Promise<WorkerProcess> {
		return this.launchJob(workspace, invocation, version);
	}
	async launchController(
		workspace: WorktreeLease,
		invocation: WorkerInvocation,
		lease: JobLease,
		launcherDirectory: string,
	): Promise<WorkerProcess> {
		if (
			invocation.runId !== lease.runId ||
			invocation.key.jobId !== lease.key.jobId
		)
			throw new Error("Controller identity mismatch");
		return this.launchJob(
			workspace,
			invocation,
			lease.version,
			privateSocketMount(launcherDirectory, "launcher.sock"),
		);
	}
	private async launchJob(
		workspace: WorktreeLease,
		invocation: WorkerInvocation,
		version: number,
		launcherDirectory?: string,
	): Promise<WorkerProcess> {
		await this.verify();
		if (!this.profile) throw new Error("Missing worker isolation profile");
		if (
			workspace.path !== invocation.workspace.path ||
			workspace.branch !== invocation.workspace.branch ||
			workspace.baseSha !== invocation.workspace.baseSha
		)
			throw new Error("Worker invocation workspace mismatch");
		const common = safeMountPath(
			await this.worktrees.validate(invocation.key, this.repo, workspace),
		);
		const cwd = safeMountPath(workspace.path);
		const attempt = safeMountPath(
			this.attemptDir(invocation.key.jobId, version),
		);
		const identity = this.identity({
			key: invocation.key,
			runId: invocation.runId,
			version,
		});
		const uid = process.getuid?.();
		const gid = process.getgid?.();
		if (!uid || gid === undefined)
			throw new Error("Factory worker requires an unprivileged Linux owner");
		for (const dir of [
			this.stateDir,
			join(this.stateDir, "jobs"),
			join(this.stateDir, "jobs", invocation.key.jobId),
		]) {
			mkdirSync(dir, { mode: 0o700, recursive: true });
			assertPrivate(dir, "directory");
		}
		mkdirSync(attempt, { mode: 0o700 });
		writeFileSync(
			join(attempt, "invocation.json"),
			JSON.stringify({
				version,
				invocation,
				...(launcherDirectory ? { launcherSocket: PHASE_LAUNCH_SOCKET } : {}),
			}),
			{ mode: 0o600, flag: "wx" },
		);
		const mounts: BindMount[] = [
			{ Type: "bind", Source: cwd, Destination: cwd, RW: true },
			{ Type: "bind", Source: common, Destination: common, RW: false },
			{ Type: "bind", Source: attempt, Destination: "/factory-job", RW: true },
		];
		if (launcherDirectory) {
			mounts.push(this.readOnlyGitPointer(cwd));
			mounts.push({
				Type: "bind",
				Source: launcherDirectory,
				Destination: "/factory-launch",
				RW: false,
			});
			return this.launchIsolated(
				identity,
				cwd,
				mounts,
				[ENTRYPOINT, "--factory-controller"],
				`${uid}:${gid}`,
			);
		}
		const id = (
			await this.run([
				"create",
				"--name",
				identity,
				"--label",
				`org.eregion.attempt=${identity}`,
				"--pull=never",
				"--network=none",
				"--http-proxy=false",
				"--read-only",
				"--image-volume=ignore",
				"--no-healthcheck",
				"--log-driver=none",
				"--ipc=private",
				"--pid=private",
				"--uts=private",
				"--cap-drop=all",
				"--security-opt=no-new-privileges",
				"--userns=keep-id",
				"--user",
				`${uid}:${gid}`,
				"--pids-limit=128",
				"--memory=2g",
				"--ulimit",
				"fsize=16777216:16777216",
				"--tmpfs",
				"/tmp:rw,nosuid,nodev,size=128m,mode=1777",
				...mounts.flatMap(({ Source, Destination, RW }) => [
					"--volume",
					`${Source}:${Destination}:${RW ? "rw" : "ro"},bind,rprivate,nosuid,nodev`,
				]),
				"--workdir",
				cwd,
				"--env",
				"HOME=/tmp/factory-home",
				"--env",
				"GIT_CONFIG_NOSYSTEM=1",
				"--env",
				"GIT_OPTIONAL_LOCKS=0",
				"--entrypoint",
				"/usr/bin/node",
				this.profile.image,
				ENTRYPOINT,
			])
		).trim();
		if (!/^[a-f0-9]{64}$/.test(id))
			throw new Error("Worker creation did not return a verifiable ID");
		// The runner can have ambient default mounts. Check the effective worker
		// specification before any repository/model code can execute.
		try {
			const info = await this.container(identity);
			const host = info?.HostConfig;
			if (
				info?.Id !== id ||
				info.State?.Status !== "created" ||
				info.Config?.WorkingDir !== cwd ||
				host?.Privileged !== false ||
				host.ReadonlyRootfs !== true ||
				host.NetworkMode !== "none" ||
				!Array.isArray(host.SecurityOpt) ||
				!host.SecurityOpt.some(
					(value: unknown) =>
						value === "no-new-privileges" || value === "no-new-privileges:true",
				) ||
				!droppedAllCapabilities(host.CapDrop, host.CapAdd) ||
				[info.EffectiveCaps, info.BoundingCaps].some(
					(caps: unknown) =>
						caps != null && (!Array.isArray(caps) || caps.length > 0),
				) ||
				!Array.isArray(info.Mounts) ||
				info.Mounts.length !== mounts.length ||
				!mounts.every((expected) =>
					info.Mounts.some((mount: BindMount) => matchesBind(mount, expected)),
				)
			) {
				throw new Error("Unexpected container specification");
			}
		} catch (error) {
			throw new BoundaryRejectedError(
				"Container boundary could not be verified before start",
				{ cause: error },
			);
		}
		await this.run(["start", id]);
		return this.workerProcess(identity);
	}
	phaseAttemptDir(lease: HostedPhaseLease): string {
		if (!safeComponent(lease.id)) throw new Error("Invalid hosted phase lease");
		return join(this.stateDir, "hosted-phases", lease.id);
	}
	/** Remove transient exchange files only after a settled phase, not its workflow checkpoint. */
	discardHostedPhasePayloads(lease: HostedPhaseLease): void {
		const attempt = this.phaseAttemptDir(lease);
		try {
			assertPrivate(attempt, "directory");
		} catch {
			return;
		}
		for (const name of ["input.json", "result.json"]) {
			try {
				unlinkSync(join(attempt, name));
			} catch {
				/* Never follow candidate links or delete a directory tree. */
			}
		}
	}
	phaseIdentity(lease: HostedPhaseLease): string {
		return `eregion-${createHash("sha256").update(this.phaseAttemptDir(lease)).digest("hex").slice(0, 48)}`;
	}
	private sessionRoot(jobId: string): string {
		if (!safeComponent(jobId)) throw new Error("Invalid session ownership");
		return join(this.stateDir, "jobs", jobId, "phase-sessions");
	}
	discardHostedSessions(jobId: string): void {
		const root = this.sessionRoot(jobId);
		try {
			assertPrivate(root, "directory");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		rmSync(root, { recursive: true, force: true });
	}
	private readOnlyGitPointer(cwd: string): BindMount {
		const file = join(cwd, ".git");
		return { Type: "bind", Source: file, Destination: file, RW: false };
	}
	async launchHostedPhase(
		lease: HostedPhaseLease,
		request: HostedPhaseRequest,
		bridge: PhaseBridgeMount | undefined,
		workspace: WorktreeLease,
		beforeStart: (id: string) => void,
		docsDirectory?: string,
		reviewAttempt?: number,
	): Promise<WorkerProcess> {
		await this.verify();
		const binding = bridge?.binding;
		if (
			lease.state !== "reserved" ||
			lease.runId !== request.runId ||
			lease.phaseId !== request.phaseId ||
			lease.role !== request.role ||
			Boolean(bridge) !== Boolean(request.profile.hosted) ||
			(lease.role === "reviewer"
				? reviewAttempt !== lease.attempt
				: reviewAttempt !== undefined) ||
			(binding &&
				(binding.taskId !== lease.key.taskId ||
					binding.jobId !== lease.key.jobId ||
					binding.attempt !== lease.attempt ||
					binding.phaseId !== lease.phaseId ||
					binding.agentId !== lease.role ||
					binding.budgetRevision !== lease.budgetRevision ||
					binding.profileRevision !== lease.profileRevision ||
					binding.policyRevision !== lease.policyRevision ||
					`${binding.provider}/${binding.model}` !==
						request.profile.hosted?.model)) ||
			(lease.role === "get-docs"
				? !docsDirectory || !/^docs\/[a-z0-9-]{1,120}$/.test(docsDirectory)
				: docsDirectory !== undefined)
		)
			throw new Error("Hosted phase identity mismatch");
		const cwd = safeMountPath(workspace.path);
		const common = safeMountPath(
			await this.worktrees.validate(lease.key, this.repo, workspace),
		);
		const bridgeSource =
			bridge && privateSocketMount(bridge.directory, "model.sock");
		const reviewSource =
			reviewAttempt === undefined
				? undefined
				: safeMountPath(
						join(this.attemptDir(lease.key.jobId, reviewAttempt), "review-git"),
					);
		if (reviewSource) assertPrivate(reviewSource, "directory");
		if (!safeComponent(lease.role)) throw new Error("Invalid session scope");
		const sessionRoot = this.sessionRoot(lease.key.jobId);
		const sessionDir = safeMountPath(join(sessionRoot, lease.role));
		for (const dir of [sessionRoot, sessionDir]) {
			mkdirSync(dir, { mode: 0o700, recursive: true });
			assertPrivate(dir, "directory");
		}
		const attempt = safeMountPath(this.phaseAttemptDir(lease));
		const phaseRoot = join(this.stateDir, "hosted-phases");
		mkdirSync(phaseRoot, { mode: 0o700, recursive: true });
		assertPrivate(phaseRoot, "directory");
		mkdirSync(attempt, { mode: 0o700 });
		const uid = process.getuid?.();
		const gid = process.getgid?.();
		if (!uid || gid === undefined)
			throw new Error("Factory worker requires an unprivileged Linux owner");
		writeFileSync(
			join(attempt, "input.json"),
			JSON.stringify({
				hosted: Boolean(bridge),
				role: lease.role,
				bridgeSocket: bridge ? "/factory-bridge/model.sock" : undefined,
				docsDirectory,
				binding,
				review: reviewSource
					? { branch: workspace.branch, base: workspace.baseSha }
					: undefined,
				model: request.profile.model,
				agentPath: request.agentPath,
				sessionPath: request.sessionPath,
				task: request.task,
				tools: request.profile.tools,
				resources: {
					protocol: 1,
					systemPrompt: request.profile.systemPrompt,
					skills: request.profile.skills,
				},
			}),
			{ flag: "wx", mode: 0o600 },
		);
		return this.launchIsolated(
			this.phaseIdentity(lease),
			cwd,
			[
				{ Type: "bind", Source: cwd, Destination: cwd, RW: true },
				{ Type: "bind", Source: common, Destination: common, RW: false },
				{
					Type: "bind",
					Source: attempt,
					Destination: "/factory-phase",
					RW: true,
				},
				this.readOnlyGitPointer(cwd),
				{
					Type: "bind",
					Source: sessionDir,
					Destination: "/factory-session",
					RW: true,
				},
				...(reviewSource
					? [
							{
								Type: "bind",
								Source: reviewSource,
								Destination: "/factory-job/review-git",
								RW: true,
							},
						]
					: []),
				...(bridgeSource
					? [
							{
								Type: "bind",
								Source: bridgeSource,
								Destination: "/factory-bridge",
								RW: false,
							},
						]
					: []),
			],
			[ENTRYPOINT, bridge ? "--factory-hosted-phase" : "--factory-image-phase"],
			`${uid}:${gid}`,
			beforeStart,
		);
	}
	async launchHostedQuality(
		lease: HostedPhaseLease,
		workspace: WorktreeLease,
		quality: { name: string; command: string; timeoutMs: number },
		beforeStart: (id: string) => void,
	): Promise<WorkerProcess> {
		await this.verify();
		if (lease.state !== "reserved" || lease.role !== "quality")
			throw new Error("Invalid quality lease");
		const cwd = safeMountPath(workspace.path);
		const common = safeMountPath(
			await this.worktrees.validate(lease.key, this.repo, workspace),
		);
		const attempt = safeMountPath(this.phaseAttemptDir(lease));
		const phaseRoot = join(this.stateDir, "hosted-phases");
		mkdirSync(phaseRoot, { mode: 0o700, recursive: true });
		assertPrivate(phaseRoot, "directory");
		mkdirSync(attempt, { mode: 0o700 });
		const uid = process.getuid?.();
		const gid = process.getgid?.();
		if (!uid || gid === undefined)
			throw new Error("Factory worker requires an unprivileged Linux owner");
		writeFileSync(join(attempt, "input.json"), JSON.stringify(quality), {
			flag: "wx",
			mode: 0o600,
		});
		return this.launchIsolated(
			this.phaseIdentity(lease),
			cwd,
			[
				{ Type: "bind", Source: cwd, Destination: cwd, RW: true },
				{ Type: "bind", Source: common, Destination: common, RW: false },
				{
					Type: "bind",
					Source: attempt,
					Destination: "/factory-phase",
					RW: true,
				},
				this.readOnlyGitPointer(cwd),
			],
			[ENTRYPOINT, "--factory-quality"],
			`${uid}:${gid}`,
			beforeStart,
		);
	}
	private async launchIsolated(
		identity: string,
		cwd: string,
		mounts: BindMount[],
		command: string[],
		user: string,
		beforeStart?: (id: string) => void,
	): Promise<WorkerProcess> {
		const image = this.profile?.image;
		if (!image) throw new Error("Missing worker isolation profile");
		const id = (
			await this.run([
				"create",
				"--name",
				identity,
				"--label",
				`org.eregion.attempt=${identity}`,
				"--pull=never",
				"--network=none",
				"--http-proxy=false",
				"--read-only",
				"--read-only-tmpfs=false",
				"--image-volume=ignore",
				"--no-healthcheck",
				"--log-driver=none",
				"--ipc=private",
				"--pid=private",
				"--uts=private",
				"--cap-drop=all",
				"--security-opt=no-new-privileges",
				"--userns=keep-id",
				"--user",
				user,
				"--pids-limit=128",
				"--memory=2g",
				"--ulimit",
				"fsize=16777216:16777216",
				"--tmpfs",
				"/tmp:rw,nosuid,nodev,size=128m,mode=1777",
				...mounts.flatMap(({ Source, Destination, RW }) => [
					"--volume",
					`${Source}:${Destination}:${RW ? "rw" : "ro"},bind,rprivate,nosuid,nodev`,
				]),
				"--workdir",
				cwd,
				"--unsetenv-all",
				...PHASE_ENV.flatMap((value) => ["--env", value]),
				"--entrypoint",
				"/usr/bin/node",
				image,
				...command,
			])
		).trim();
		if (!/^[a-f0-9]{64}$/.test(id))
			throw new BoundaryRejectedError("Unverifiable hosted container ID");
		try {
			verifyHostedPhaseContainer(await this.container(identity), {
				id,
				image,
				cwd,
				mounts,
				environment: PHASE_ENV,
				command,
				user,
			});
			beforeStart?.(id);
		} catch (error) {
			await this.run(["rm", id]).catch(() => {});
			throw new BoundaryRejectedError(
				"Hosted container boundary could not be verified before start",
				{ cause: error },
			);
		}
		await this.run(["start", id]);
		return this.workerProcess(identity, id);
	}
	private workerProcess(identity: string, containerId?: string): WorkerProcess {
		return {
			identity,
			containerId,
			processIdentity: async () => {
				const info = await this.container(identity, containerId);
				const pid = info?.State?.Pid;
				const process =
					Number.isSafeInteger(pid) && pid > 0 ? procIdentity(pid) : null;
				if (
					process &&
					(await this.container(identity, containerId))?.State?.Pid === pid &&
					processLiveness(process) === "live"
				)
					return process;
				if ((await this.inspect(identity, containerId)).liveness === "dead")
					return null;
				throw new Error("Hosted process identity is unconfirmed");
			},
			wait: async () => {
				// Podman can briefly report a transition between running and exited.
				let transitional = 0;
				for (;;) {
					const state = await this.inspect(identity, containerId);
					if (state.liveness === "dead" && state.exitCode !== undefined)
						return state.exitCode;
					if (state.liveness === "live") transitional = 0;
					else if (++transitional >= 5)
						throw new Error("Worker exit could not be verified");
					await new Promise((resolve) => setTimeout(resolve, 500));
				}
			},
			cancel: () => this.cancel(identity, containerId),
		};
	}
	private async container(identity: string, containerId?: string) {
		if (!/^eregion-[a-f0-9]{48}$/.test(identity)) return undefined;
		const result = JSON.parse(
			await this.run(["container", "inspect", identity]),
		);
		const info =
			Array.isArray(result) && result.length === 1 ? result[0] : undefined;
		return info?.Name === identity &&
			(!containerId || info.Id === containerId) &&
			info.Config?.Labels?.["org.eregion.attempt"] === identity
			? info
			: undefined;
	}
	private async inspect(
		identity: string,
		containerId?: string,
	): Promise<{ liveness: Liveness; exitCode?: number }> {
		try {
			const info = await this.container(identity, containerId);
			if (!info) return { liveness: "unknown" };
			if (
				info.State?.Status === "running" ||
				info.State?.Status === "paused" ||
				info.State?.Running === true
			)
				return { liveness: "live" };
			if (
				info.State?.Status === "exited" &&
				Number.isInteger(info.State.ExitCode)
			)
				return { liveness: "dead", exitCode: info.State.ExitCode };
		} catch {
			/* Missing or uninspectable is not evidence of exit. */
		}
		return { liveness: "unknown" };
	}
	async liveness(identity: string): Promise<Liveness> {
		return (await this.inspect(identity)).liveness;
	}
	async exitCode(identity: string): Promise<number | undefined> {
		return (await this.inspect(identity)).exitCode;
	}
	async cancel(identity: string, containerId?: string): Promise<void> {
		if ((await this.inspect(identity, containerId)).liveness === "live")
			await this.run(["stop", "--time", "5", containerId ?? identity]);
	}
	async hostedPhaseExit(phase: HostedPhaseLease): Promise<boolean> {
		const identity = this.phaseIdentity(phase);
		await this.cancel(identity, phase.containerId).catch(() => {});
		return (
			(await this.inspect(identity, phase.containerId)).liveness === "dead" &&
			(!phase.process || processLiveness(phase.process) === "dead")
		);
	}
}
