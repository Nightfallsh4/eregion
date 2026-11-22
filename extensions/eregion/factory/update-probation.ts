import { execFile } from "node:child_process";
import { createIntegrationRunner } from "./integration-runner.js";
import type { IntegrationRecipeConfig } from "./contracts.js";
import type { LinuxSandboxProfile } from "./sandbox.js";
import { execCommand, safeComponent, safeMountPath } from "./worktrees.js";
import type { ReleaseSelection } from "./update-journal.js";

export interface UpdateProbationRunner {
	check(input: {
		operation: string;
		release: string;
		trial: string;
		selection: ReleaseSelection;
		signal: AbortSignal;
	}): Promise<void>;
	stop(operation: string): Promise<void>;
}

/** Owner-pinned rootless runtime, not the worker runner or a recipe taken from candidate source. */
export function createPodmanUpdateProbation(options: {
	profile: LinuxSandboxProfile;
	cwd: string;
	bunPath: string;
}): UpdateProbationRunner {
	const { profile, cwd, bunPath } = options;
	const run = createIntegrationRunner(
		profile,
		cwd,
		(file, args, cwd, env) =>
			args[0] !== "logs"
				? execCommand(file, args, cwd, env)
				: new Promise((resolve, reject) => {
						execFile(
							file,
							args,
							{ cwd, env, maxBuffer: 256 * 1024, timeout: 3_000 },
							(error, stdout, stderr) =>
								error ? reject(error) : resolve(`${stdout}${stderr}`),
						).stdin?.end();
					}),
		"update-probation",
	);
	const attempt = (operation: string) => {
		if (!safeComponent(operation) || operation.length > 85)
			throw new Error("Invalid update probation identity");
		return `update-${operation}`;
	};
	const podman = (args: string[]) => {
		const {
			PATH,
			HOME,
			XDG_RUNTIME_DIR,
			XDG_CONFIG_HOME,
			DBUS_SESSION_BUS_ADDRESS,
		} = process.env;
		return execCommand(safeMountPath(profile.runner), args, cwd, {
			PATH,
			HOME,
			XDG_RUNTIME_DIR,
			XDG_CONFIG_HOME,
			DBUS_SESSION_BUS_ADDRESS,
		});
	};
	return {
		async check({ operation, release, trial, selection, signal }) {
			const recipe: IntegrationRecipeConfig = {
				id: "update-probation",
				version: 1,
				repoIds: ["release", "trial"],
				scenario: "Exact coordinator starts with a frozen trial database",
				executable: safeMountPath(bunPath),
				args: [
					"--no-env-file",
					"--no-install",
					"run",
					"/repos/release/extensions/eregion/factory/update-probe.ts",
					operation,
					String(selection.manifest.schema.minimum),
				],
				timeoutMs: 20_000,
			};
			const { localSourceCommit: headSha } = selection.manifest;
			const result = await run(
				recipe,
				[
					{
						checkout: release,
						changedPaths: [],
						revision: { repoId: "release", baseSha: headSha, headSha },
					},
					{
						checkout: trial,
						changedPaths: [],
						revision: { repoId: "trial", baseSha: headSha, headSha },
					},
				],
				attempt(operation),
				signal,
			);
			if (result.exitCode !== 0)
				throw new Error("The isolated candidate failed probation", {
					cause: `Exit ${result.exitCode}: ${result.logs}`,
				});
		},
		async stop(operation) {
			const id = attempt(operation),
				name = `eregion-verification-${id}`;
			const matches = async () => {
				const ids = (
					await podman([
						"ps",
						"--all",
						"--no-trunc",
						"--filter",
						`name=^${name}$`,
						"--format",
						"{{.ID}}",
					])
				)
					.trim()
					.split("\n")
					.filter(Boolean);
				if (ids.length > 1 || (ids.length && !/^[a-f0-9]{64}$/.test(ids[0])))
					throw new Error("Ambiguous probation container identity");
				return ids[0];
			};
			const container = await matches();
			if (!container) return;
			const [info] = JSON.parse(
				await podman(["container", "inspect", container]),
			);
			if (
				info?.Id !== container ||
				info.Name !== name ||
				info.Config?.Labels?.["org.eregion.verification"] !== id
			)
				throw new Error("Cannot confirm probation container ownership");
			await podman(["rm", "--force", container]);
			if (await matches())
				throw new Error("Probation container exit could not be confirmed");
		},
	};
}
