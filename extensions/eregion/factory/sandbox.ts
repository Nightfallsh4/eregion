import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type {
	EnrolledRepo,
	JobLease,
	Liveness,
	ProcessIdentity,
	WorkerInvocation,
	WorktreeLease,
} from "./contracts.js";
import { assertPrivate } from "./store.js";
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
			JSON.stringify({ version, invocation }),
			{ mode: 0o600, flag: "wx" },
		);
		const mounts: BindMount[] = [
			{ Type: "bind", Source: cwd, Destination: cwd, RW: true },
			{ Type: "bind", Source: common, Destination: common, RW: false },
			{ Type: "bind", Source: attempt, Destination: "/factory-job", RW: true },
		];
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
				"/opt/eregion/extensions/eregion/factory/worker-entry.mjs",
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
		return {
			identity,
			wait: async () => {
				// Poll bounded inspect calls; a worker phase can outlive the command transport timeout.
				for (;;) {
					const state = await this.inspect(identity);
					if (state.liveness === "dead" && state.exitCode !== undefined)
						return state.exitCode;
					if (state.liveness !== "live")
						throw new Error("Worker exit could not be verified");
					await new Promise((resolve) => setTimeout(resolve, 500));
				}
			},
			cancel: () => this.cancel(identity),
		};
	}
	private async container(identity: string) {
		if (!/^eregion-[a-f0-9]{48}$/.test(identity)) return undefined;
		const result = JSON.parse(
			await this.run(["container", "inspect", identity]),
		);
		const info =
			Array.isArray(result) && result.length === 1 ? result[0] : undefined;
		return info?.Name === identity &&
			info.Config?.Labels?.["org.eregion.attempt"] === identity
			? info
			: undefined;
	}
	private async inspect(
		identity: string,
	): Promise<{ liveness: Liveness; exitCode?: number }> {
		try {
			const info = await this.container(identity);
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
	async cancel(identity: string): Promise<void> {
		if ((await this.liveness(identity)) === "live")
			await this.run(["stop", "--time", "5", identity]);
	}
}
