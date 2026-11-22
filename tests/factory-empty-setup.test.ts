import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFactoryCli } from "../extensions/eregion/factory/cli.js";
import { servePiBroker } from "../extensions/eregion/factory/pi-broker-transport.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

test("idle empty setup starts an authenticated dashboard without a repo, image or provider call", async () => {
	const root = mkdtempSync(join(tmpdir(), "empty-factory-"));
	const configPath = join(root, "config.json");
	const stateDir = join(root, "state");
	const socketPath = join(root, "model.sock");
	const secret = "factory-empty-dashboard-sentinel";
	const controller = new AbortController();
	let service: Promise<void> | undefined;
	let providerCalls = 0;
	const broker = await servePiBroker({
		socketPath,
		installationId: "factory-empty",
		allowedModels: ["custom/fixture"],
		backend: {
			async listFactoryPiModels() {
				return [{ provider: "custom", id: "fixture", available: true }];
			},
			stream() {
				providerCalls++;
				throw new Error("must stay idle");
			},
		},
	});
	try {
		writeFileSync(
			configPath,
			JSON.stringify({
				stateDir,
				operatorId: "owner",
				projects: [],
				repos: [],
				intent: { version: 1, standingPreferences: [], priorities: {} },
				dashboard: { secret, port: 0 },
				piBroker: { socketPath, installationId: "factory-empty" },
			}),
			{ mode: 0o600 },
		);
		const doctor: string[] = [];
		await runFactoryCli(["doctor", "--config", configPath], (line) =>
			doctor.push(line),
		);
		expect(doctor.join("\n")).toContain("no-projects");
		expect(existsSync(stateDir)).toBe(false);
		let ready!: (origin: string) => void;
		const listening = new Promise<string>((resolve) => {
			ready = resolve;
		});
		service = runFactoryCli(
			["serve", "--config", configPath],
			(line) => {
				const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
				if (origin) ready(origin);
			},
			{ signal: controller.signal },
		);
		const origin = await Promise.race([
			listening,
			service.then(() => {
				throw new Error("Factory exited before dashboard startup");
			}),
		]);
		expect((await fetch(`${origin}/api/agents`)).status).toBe(401);
		const signIn = await fetch(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			redirect: "manual",
			body: JSON.stringify({ secret }),
		});
		const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
		const view = await (
			await fetch(`${origin}/api/agents`, { headers: { cookie } })
		).json();
		expect(view.readiness).toMatchObject({
			projects: "no-projects",
			broker: "ready",
			models: [{ provider: "custom", id: "fixture", available: true }],
		});
		const setModel = await fetch(`${origin}/api/agents/changes`, {
			method: "POST",
			headers: { origin, cookie, "content-type": "application/json" },
			body: JSON.stringify({
				action: "model.select",
				nonce: "fixture-selection",
				agentId: "first-mate",
				scope: "portfolio",
				expectedRevision: 1,
				provider: "custom",
				model: "fixture",
			}),
		});
		expect(setModel.status).toBe(200);
		const after = await (
			await fetch(`${origin}/api/agents`, { headers: { cookie } })
		).json();
		expect(
			after.profiles.find(
				(profile: { agentId: string }) => profile.agentId === "first-mate",
			).model,
		).toBe("custom/fixture");
		expect(providerCalls).toBe(0);
		const readOnly = FactoryStore.readOnly(stateDir);
		try {
			expect(readOnly?.tasks()).toEqual([]);
			expect(readOnly?.jobs()).toEqual([]);
		} finally {
			readOnly?.close();
		}
	} finally {
		controller.abort();
		await service?.catch(() => {});
		await broker.stop();
		rmSync(root, { recursive: true, force: true });
	}
});
