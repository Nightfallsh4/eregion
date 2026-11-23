import { expect, test } from "bun:test";
import { verifyHostedPhaseContainer } from "../extensions/eregion/factory/sandbox.js";

const mounts = [
	{
		Type: "bind",
		Source: "/work/project",
		Destination: "/work/project",
		RW: true,
	},
	{ Type: "bind", Source: "/work/git", Destination: "/work/git", RW: false },
	{
		Type: "bind",
		Source: "/factory/phase",
		Destination: "/factory-phase",
		RW: true,
	},
	{
		Type: "bind",
		Source: "/factory/bridge",
		Destination: "/factory-bridge",
		RW: false,
	},
];
const expected = {
	id: "a".repeat(64),
	image: "sha256:" + "b".repeat(64),
	cwd: "/work/project",
	mounts,
	environment: ["HOME=/tmp/factory-home", "GIT_CONFIG_NOSYSTEM=1"],
};
function info() {
	return {
		Id: expected.id,
		Image: expected.image,
		State: { Status: "created" },
		Config: {
			WorkingDir: expected.cwd,
			Env: expected.environment,
			Entrypoint: ["/usr/bin/node"],
			Cmd: ["/opt/eregion/extensions/eregion/factory/worker-entry.mjs"],
			Healthcheck: { Test: ["NONE"] },
		},
		HostConfig: {
			Privileged: false,
			ReadonlyRootfs: true,
			NetworkMode: "none",
			PidMode: "private",
			IpcMode: "private",
			UTSMode: "private",
			PidsLimit: 128,
			Memory: 2147483648,
			SecurityOpt: ["no-new-privileges"],
			CapDrop: ["ALL"],
			CapAdd: [],
			CgroupMode: "private",
			LogConfig: { Type: "none" },
			RestartPolicy: { Name: "no", MaximumRetryCount: 0 },
			AutoRemove: false,
			Tmpfs: {
				"/tmp": "rw,nosuid,nodev,size=128m,mode=1777,rprivate,tmpcopyup",
			},
			Ulimits: [{ Name: "RLIMIT_FSIZE", Soft: 16777216, Hard: 16777216 }],
		},
		Mounts: mounts.map((mount) => ({
			...mount,
			Options: ["bind", "nosuid", "nodev"],
			Propagation: "rprivate",
		})),
	};
}

test("hosted phase inspection rejects extra mounts, ambient secrets, and weakened isolation before start", () => {
	expect(() => verifyHostedPhaseContainer(info(), expected)).not.toThrow();
	const extra = info();
	extra.Mounts.push({
		...extra.Mounts[0],
		Source: "/run/user/1/podman",
		Destination: "/run/podman",
	});
	expect(() => verifyHostedPhaseContainer(extra, expected)).toThrow();
	const recursive = info();
	recursive.Mounts[0].Options.push("rbind");
	expect(() => verifyHostedPhaseContainer(recursive, expected)).toThrow();
	const secret = info();
	secret.Config.Env = [...expected.environment, "API_KEY=fixture-secret"];
	expect(() => verifyHostedPhaseContainer(secret, expected)).toThrow();
	const network = info();
	network.HostConfig.NetworkMode = "host";
	expect(() => verifyHostedPhaseContainer(network, expected)).toThrow();
	const hostPid = info();
	hostPid.HostConfig.PidMode = "host";
	expect(() => verifyHostedPhaseContainer(hostPid, expected)).toThrow();
	const unbounded = info();
	unbounded.HostConfig.PidsLimit = 0;
	expect(() => verifyHostedPhaseContainer(unbounded, expected)).toThrow();
	const executable = info();
	executable.Config.Entrypoint = ["/bin/sh"];
	expect(() => verifyHostedPhaseContainer(executable, expected)).toThrow();
	const logs = info();
	logs.HostConfig.LogConfig.Type = "journald";
	expect(() => verifyHostedPhaseContainer(logs, expected)).toThrow();
	const restart = info();
	restart.HostConfig.RestartPolicy.Name = "always";
	expect(() => verifyHostedPhaseContainer(restart, expected)).toThrow();
	const tmpfs = info();
	tmpfs.HostConfig.Tmpfs["/tmp"] = "rw,size=8g";
	expect(() => verifyHostedPhaseContainer(tmpfs, expected)).toThrow();
	const image = info();
	image.Image = "sha256:" + "c".repeat(64);
	expect(() => verifyHostedPhaseContainer(image, expected)).toThrow();
});
