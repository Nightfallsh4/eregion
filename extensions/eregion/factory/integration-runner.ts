import { setTimeout as delay } from "node:timers/promises";
import type { IntegrationRecipeConfig } from "./contracts.js";
import {
	BoundaryRejectedError,
	droppedAllCapabilities,
	matchesBind,
	type LinuxSandboxProfile,
} from "./sandbox.js";
import {
	execCommand,
	safeComponent,
	safeMountPath,
	type CandidateSnapshot,
	type CommandTransport,
} from "./worktrees.js";

export interface IntegrationResult {
	sandboxId: string;
	exitCode: number;
	logs: string;
	startedAt: number;
	completedAt: number;
}
export type RunIntegration = (
	recipe: IntegrationRecipeConfig,
	candidates: CandidateSnapshot[],
	attemptId: string,
	signal?: AbortSignal,
) => Promise<IntegrationResult>;

function integrationCommand(
	profile: LinuxSandboxProfile,
	stateDir: string,
	command: CommandTransport,
) {
	const {
		PATH,
		HOME,
		XDG_RUNTIME_DIR,
		XDG_CONFIG_HOME,
		DBUS_SESSION_BUS_ADDRESS,
	} = process.env;
	return (args: string[]) =>
		command(safeMountPath(profile.runner), args, stateDir, {
			PATH,
			HOME,
			XDG_RUNTIME_DIR,
			XDG_CONFIG_HOME,
			DBUS_SESSION_BUS_ADDRESS,
		});
}

/** Missing or ambiguous runner evidence is not proof of exit. Never adopt the output of an interrupted attempt. */
export async function confirmedIntegrationExit(
	profile: LinuxSandboxProfile | undefined,
	stateDir: string,
	attemptId: string,
	command: CommandTransport = execCommand,
): Promise<boolean> {
	if (!profile || !safeComponent(attemptId)) return false;
	const run = integrationCommand(profile, stateDir, command);
	try {
		const name = `eregion-verification-${attemptId}`;
		const info = JSON.parse(await run(["container", "inspect", name]));
		if (!Array.isArray(info) || info.length !== 1) return false;
		const [container] = info;
		return (
			container.Name === name &&
			container.Config?.Labels?.["org.eregion.verification"] === attemptId &&
			container.State?.Status === "exited" &&
			container.State.Running === false &&
			Number.isSafeInteger(container.State.ExitCode)
		);
	} catch {
		return false;
	}
}

export function createIntegrationRunner(
	profile: LinuxSandboxProfile | undefined,
	stateDir: string,
	command: CommandTransport = execCommand,
	boundedRecipe: boolean | "update-probation" = false,
	lease?: {
		starting(attemptId: string): void;
		exited(attemptId: string): void;
	},
): RunIntegration {
	// The full Bun coordinator imports the local model client and needs more
	// runtime threads than the small pre-enrolled verification recipes.
	const pids = boundedRecipe === "update-probation" ? 128 : 32;
	const memory = boundedRecipe === "update-probation" ? 512 : 256;
	const runtimeEnv =
		boundedRecipe === "update-probation"
			? ["BUN_RUNTIME_TRANSPILER_CACHE_PATH=0"]
			: [];
	return async (recipe, candidates, attemptId, signal) => {
		const uid = process.getuid?.();
		const gid = process.getgid?.();
		if (
			process.platform !== "linux" ||
			!profile ||
			!uid ||
			gid === undefined ||
			!safeComponent(attemptId) ||
			!/^sha256:[a-f0-9]{64}$/.test(profile.image)
		)
			throw new BoundaryRejectedError(
				"Local verification requires a pinned rootless Linux runner",
			);
		const run = integrationCommand(profile, stateDir, command);
		if (
			(
				await run(["info", "--format", "{{.Host.Security.Rootless}}"])
			).trim() !== "true"
		)
			throw new BoundaryRejectedError(
				"Local verification runner is not rootless",
			);
		const name = `eregion-verification-${attemptId}`;
		const mounts = candidates.map(({ revision, checkout }) => {
			if (!safeComponent(revision.repoId))
				throw new BoundaryRejectedError("Invalid snapshot repository identity");
			return {
				Type: "bind",
				Source: safeMountPath(checkout),
				Destination: `/repos/${revision.repoId}`,
				RW: false,
			};
		});
		const manifest = JSON.stringify(
			candidates.map(({ revision }, index) => ({
				...revision,
				path: mounts[index].Destination,
			})),
		);
		const id = (
			await run([
				"create",
				"--name",
				name,
				"--label",
				`org.eregion.verification=${attemptId}`,
				"--pull=never",
				"--network=none",
				"--http-proxy=false",
				"--read-only",
				"--image-volume=ignore",
				"--no-healthcheck",
				"--log-driver=k8s-file",
				"--log-opt=max-size=256kb",
				"--ipc=private",
				"--pid=private",
				"--uts=private",
				"--cap-drop=all",
				"--security-opt=no-new-privileges",
				"--userns=keep-id",
				"--user",
				`${uid}:${gid}`,
				...(boundedRecipe
					? [
							`--pids-limit=${pids}`,
							`--memory=${memory}m`,
							"--cpu-period=100000",
							"--cpu-quota=100000",
							"--unsetenv-all",
							"--env",
							"PATH=/usr/bin:/bin",
							...runtimeEnv.flatMap((value) => ["--env", value]),
						]
					: ["--pids-limit=128", "--memory=2g"]),
				"--ulimit",
				"fsize=16777216:16777216",
				"--tmpfs",
				"/scratch:rw,nosuid,nodev,size=128m,mode=1777",
				"--workdir",
				"/scratch",
				"--env",
				"HOME=/scratch",
				"--env",
				`EREGION_CANDIDATES=${manifest}`,
				...mounts.flatMap(({ Source, Destination }) => [
					"--volume",
					`${Source}:${Destination}:ro,bind,rprivate,nosuid,nodev`,
				]),
				"--entrypoint",
				recipe.executable,
				profile.image,
				...recipe.args,
			])
		).trim();
		if (!/^[a-f0-9]{64}$/.test(id))
			throw new BoundaryRejectedError(
				"Verification container ID could not be confirmed",
			);
		const inspect = async () => {
			const response = JSON.parse(await run(["container", "inspect", id]));
			const info =
				Array.isArray(response) && response.length === 1 ? response[0] : null;
			if (
				info?.Id !== id ||
				info.Name !== name ||
				info.Config?.Labels?.["org.eregion.verification"] !== attemptId
			)
				throw new Error(
					"Verification container identity could not be confirmed",
				);
			return info;
		};
		try {
			const info = await inspect();
			const host = info.HostConfig;
			if (
				info.State?.Status !== "created" ||
				info.Image?.replace(/^sha256:/, "") !== profile.image.slice(7) ||
				info.Config?.WorkingDir !== "/scratch" ||
				info.Config?.User !== `${uid}:${gid}` ||
				info.Path !== recipe.executable ||
				JSON.stringify(info.Args ?? []) !== JSON.stringify(recipe.args) ||
				host?.Privileged !== false ||
				host.ReadonlyRootfs !== true ||
				host.NetworkMode !== "none" ||
				(boundedRecipe &&
					(host.PidsLimit !== pids ||
						host.Memory !== memory * 1024 * 1024 ||
						host.CpuPeriod !== 100000 ||
						host.CpuQuota !== 100000 ||
						!Array.isArray(info.Config.Env) ||
						info.Config.Env.some(
							(value: unknown) =>
								typeof value !== "string" ||
								![
									"PATH=/usr/bin:/bin",
									"HOME=/scratch",
									"container=podman",
									`EREGION_CANDIDATES=${manifest}`,
									...runtimeEnv,
								].includes(value),
						))) ||
				!Array.isArray(host.SecurityOpt) ||
				!host.SecurityOpt.some(
					(value: unknown) =>
						value === "no-new-privileges" || value === "no-new-privileges:true",
				) ||
				!droppedAllCapabilities(host.CapDrop, host.CapAdd) ||
				[info.EffectiveCaps, info.BoundingCaps].some(
					(caps) => caps != null && (!Array.isArray(caps) || caps.length !== 0),
				) ||
				!Array.isArray(info.Mounts) ||
				info.Mounts.length !== mounts.length ||
				!mounts.every((expected) =>
					info.Mounts.some((actual: Parameters<typeof matchesBind>[0]) =>
						matchesBind(actual, expected),
					),
				)
			)
				throw new Error("Unexpected integration container specification");
		} catch (error) {
			await run(["rm", id]).catch(() => {});
			throw new BoundaryRejectedError(
				"Verification boundary could not be verified before start",
				{ cause: error },
			);
		}
		if (signal?.aborted) {
			await run(["rm", id]).catch(() => {});
			throw new BoundaryRejectedError("Verification stopped before start");
		}
		const startedAt = Date.now();
		lease?.starting(attemptId);
		await run(["start", id]);
		let exitCode: number | undefined;
		let timedOut = false;
		let stoppedDeadline: number | undefined;
		for (;;) {
			const info = await inspect();
			if (
				info.State?.Status === "exited" &&
				Number.isSafeInteger(info.State.ExitCode)
			) {
				exitCode = info.State.ExitCode;
				break;
			}
			// Podman can report stopped before conmon publishes the final exit
			// code. Keep the lease; do not accept that state as verification.
			if (info.State?.Status === "stopped") {
				stoppedDeadline ??= Date.now() + 2_000;
				if (signal?.aborted) timedOut = true;
				if (Date.now() < stoppedDeadline) {
					await delay(100);
					continue;
				}
			}
			if (timedOut || info.State?.Status !== "running")
				throw new Error("Verification exit could not be confirmed");
			if (signal?.aborted || Date.now() >= startedAt + recipe.timeoutMs) {
				timedOut = true;
				await run(["stop", "--time", "1", id]);
			} else await delay(100, undefined, { signal }).catch(() => {});
		}
		if (exitCode === undefined)
			throw new Error("Verification exit code was not confirmed");
		lease?.exited(attemptId);
		const output = await run(["logs", id]).catch(
			() => "Integration output unavailable or exceeded the capture limit",
		);
		await run(["rm", id]).catch(() => {});
		return {
			sandboxId: id,
			exitCode: timedOut ? 124 : exitCode,
			logs: Buffer.from(output)
				.subarray(0, 256 * 1024)
				.toString(),
			startedAt,
			completedAt: Date.now(),
		};
	};
}
