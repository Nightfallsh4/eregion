import { expect, test } from "bun:test";
import {
	confirmedIntegrationExit,
	createIntegrationRunner,
} from "../extensions/eregion/factory/integration-runner.js";

// A fast Podman process can stop before conmon finishes publishing the exit code.
test("a verification exit is read only after Podman settles its stopped status", async () => {
	const id = "a".repeat(64),
		image = `sha256:${"b".repeat(64)}`,
		attempt = "fixture";
	const executable = "/opt/eregion/factory-agent/bin/check";
	let inspections = 0;
	const timeline: string[] = [];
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
			if (args[0] === "start" || args[0] === "rm") timeline.push(args[0]);
			return "";
		},
		false,
		{
			starting: (id) => timeline.push(`lease:${id}`),
			exited: (id) => timeline.push(`exit:${id}`),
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
	expect(timeline).toEqual(["lease:fixture", "start", "exit:fixture", "rm"]);
});

test("maintenance only settles an interrupted integration after a matching exit receipt", async () => {
	const profile = {
		runner: "/usr/bin/podman",
		image: `sha256:${"a".repeat(64)}`,
	};
	const exited = {
		Name: "eregion-verification-attempt",
		Config: { Labels: { "org.eregion.verification": "attempt" } },
		State: { Status: "exited", Running: false, ExitCode: 1 },
	};
	for (const [response, confirmed] of [
		[[], false],
		[[{ ...exited, Name: "other" }], false],
		[
			[
				{
					...exited,
					State: { Status: "stopped", Running: false, ExitCode: 0 },
				},
			],
			false,
		],
		[[exited], true],
	] as const) {
		expect(
			await confirmedIntegrationExit(
				profile,
				"/tmp",
				"attempt",
				async (_command, args) => {
					expect(args).toEqual(["container", "inspect", exited.Name]);
					return JSON.stringify(response);
				},
			),
		).toBe(confirmed);
	}
});
