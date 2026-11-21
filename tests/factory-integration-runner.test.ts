import { expect, test } from "bun:test";
import { createIntegrationRunner } from "../extensions/eregion/factory/integration-runner.js";

// A fast Podman process can stop before conmon finishes publishing the exit code.
test("a verification exit is read only after Podman settles its stopped status", async () => {
	const id = "a".repeat(64),
		image = `sha256:${"b".repeat(64)}`,
		attempt = "fixture";
	const executable = "/opt/eregion/factory-agent/bin/check";
	let inspections = 0;
	const run = createIntegrationRunner(
		{ runner: "/usr/bin/podman", image },
		"/tmp",
		async (_command, args) => {
			if (args[0] === "info") return "true";
			if (args[0] === "create") return id;
			if (args[0] === "container") {
				const status = ["created", "stopped", "exited"][inspections++];
				return JSON.stringify([
					{
						Id: id,
						Name: `eregion-verification-${attempt}`,
						Image: image,
						Path: executable,
						Args: [],
						State: { Status: status, ExitCode: status === "exited" ? 0 : 1 },
						Config: {
							WorkingDir: "/scratch",
							User: `${process.getuid?.()}:${process.getgid?.()}`,
							Labels: { "org.eregion.verification": attempt },
						},
						HostConfig: {
							Privileged: false,
							ReadonlyRootfs: true,
							NetworkMode: "none",
							SecurityOpt: ["no-new-privileges"],
							CapDrop: ["ALL"],
							CapAdd: [],
						},
						Mounts: [],
					},
				]);
			}
			if (args[0] === "logs") return "Confirmed";
			return "";
		},
	);
	const recipe = {
		id: "fixture",
		version: 1,
		repoIds: [],
		scenario: "Run check",
		executable,
		args: [],
		timeoutMs: 1000,
	};
	expect(await run(recipe, [], attempt)).toMatchObject({
		exitCode: 0,
		logs: "Confirmed",
	});
	expect(inspections).toBe(3);
});
