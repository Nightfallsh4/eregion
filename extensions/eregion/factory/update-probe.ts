import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { runFactoryCli } from "./cli.js";
import { FactoryMaintenance, MutationWithheldError } from "./maintenance.js";
import { FactoryStore } from "./store.js";

// The image and this entry point are pinned by the owner. The production service, its
// configuration, credentials, worktrees and recovery files are not mounted here.
if (import.meta.main) {
	const [operation, schema] = process.argv.slice(2);
	if (
		!operation ||
		!/^[1-9][0-9]{0,4}$/.test(schema ?? "") ||
		!/^[a-zA-Z0-9_-]{1,128}$/.test(operation) ||
		typeof runFactoryCli !== "function"
	)
		throw new Error("Missing coordinator entry point or probation operation");
	mkdirSync("/scratch/state", { mode: 0o700 });
	copyFileSync("/repos/trial/factory.sqlite", "/scratch/state/factory.sqlite");
	const store = FactoryStore.open("/scratch/state");
	try {
		store.verifyIntegrity();
		if (store.schemaVersion() !== Number(schema))
			throw new Error("Candidate requires an unsupported schema migration");
		const maintenance = new FactoryMaintenance(store);
		const status = maintenance.status();
		if (
			status.mode !== "frozen" ||
			status.operationId !== operation ||
			status.blockers.length
		)
			throw new Error("Probation copy has no settled update fence");
		for (const participant of [
			"ingress",
			"dashboard",
			"cli",
			"scheduler",
			"broker",
		]) {
			try {
				maintenance.admit(participant);
			} catch (error) {
				if (error instanceof MutationWithheldError) continue;
				throw error;
			}
			throw new Error("Probation mutation was not fenced");
		}
		// Recoverability includes deserializing the durable queued and parked work.
		store.tasks();
		store.jobs();
		store.decisions();
		store.schedules();
	} finally {
		store.close();
	}

	// Run the exact coordinator in isolation as well as opening its store. The
	// disposable configuration is derived here, never from production bootstrap.
	const db = new Database("/scratch/state/factory.sqlite");
	try {
		db.exec(
			"DELETE FROM settings_control_manifest; DELETE FROM settings_revisions; DELETE FROM settings_secrets;",
		);
	} finally {
		db.close();
	}
	for (const path of ["clone", "work", "runtime"])
		mkdirSync(`/scratch/${path}`, { mode: 0o700 });
	const secret = randomBytes(32).toString("hex");
	const path = "/scratch/runtime/config.json";
	writeFileSync(
		path,
		JSON.stringify({
			stateDir: "/scratch/state",
			operatorId: "probation",
			dashboard: { secret, port: 0 },
			sandbox: { runner: "/usr/bin/false", image: `sha256:${"0".repeat(64)}` },
			repo: {
				projectId: "probation",
				repoId: "probation",
				clonePath: "/scratch/clone",
				workspaceRoot: "/scratch/work",
				baseRef: "refs/heads/main",
				worktrunkPolicy: "hooks-disabled",
				qualityProfile: {
					required: ["check"],
					commands: { check: "false" },
					timeoutMs: 1000,
				},
			},
		}),
		{ flag: "wx", mode: 0o600 },
	);
	const controller = new AbortController();
	let origin: string | undefined;
	const ready = Promise.withResolvers<void>();
	const panic = () => {
		throw new Error("Probation may not start or cancel workers");
	};
	const run = runFactoryCli(
		["serve", "--config", path],
		(line) => {
			if (line.startsWith("Factory coordinator started; dashboard at ")) {
				origin = line.split(" ").at(-1);
				ready.resolve();
			}
		},
		{
			signal: controller.signal,
			createSandbox: () => ({
				verify: async () => {},
				identity: () => "probation",
				liveness: async () => "unknown",
				exitCode: async () => undefined,
				cancel: async () => panic(),
				launch: async () => panic(),
			}),
		},
	);
	try {
		await Promise.race([ready.promise, run]);
		if (!origin || !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(origin))
			throw new Error("Candidate did not start its isolated dashboard");
		const login = await fetch(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			body: JSON.stringify({ secret }),
			redirect: "error",
		});
		const cookie = login.headers.get("set-cookie")?.split(";")[0];
		if (login.status !== 204 || !cookie)
			throw new Error("Candidate dashboard failed its local health check");
		const mutation = await fetch(`${origin}/api/tasks`, {
			method: "POST",
			headers: { origin, cookie, "content-type": "application/json" },
			body: "{}",
			redirect: "error",
		});
		if (mutation.status !== 503 || !mutation.headers.get("retry-after"))
			throw new Error("Candidate accepted mutations during probation");
	} finally {
		controller.abort();
		await run;
	}
}
