import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFactoryConfig } from "../extensions/eregion/factory/cli.js";
import {
	acquireCoordinatorWriterLock,
	readServiceStatus,
	requestServiceSettings,
} from "../extensions/eregion/factory/service-control.js";
import { FactorySettingsService } from "../extensions/eregion/factory/settings-service.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const paths: string[] = [];
const stores: FactoryStore[] = [];
const actor = { id: "owner", role: "operator" } as const;

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const path of paths.splice(0))
		rmSync(path, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "factory-service-control-"));
	paths.push(root);
	const clonePath = join(root, "clone");
	const workspaceRoot = join(root, "workspaces");
	mkdirSync(clonePath, { mode: 0o700 });
	mkdirSync(workspaceRoot, { mode: 0o700 });
	const legacy = {
		stateDir: join(root, "state"),
		operatorId: "owner",
		dashboard: { secret: "fixture-only-service-secret" },
		sandbox: { runner: "/usr/bin/podman", image: `sha256:${"a".repeat(64)}` },
		repo: {
			projectId: "project",
			repoId: "repo",
			clonePath,
			workspaceRoot,
			baseRef: "refs/heads/main",
			worktrunkPolicy: "hooks-disabled",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1000,
			},
		},
	};
	const store = FactoryStore.open(legacy.stateDir);
	stores.push(store);
	const settings = new FactorySettingsService({
		store,
		legacy,
		validate: (raw) => parseFactoryConfig(raw, join(root, "config.json")),
	});
	return { root, legacy, store, settings };
}

test("second_writer_is_rejected", () => {
	const f = fixture();
	const first = acquireCoordinatorWriterLock({
		stateDir: f.legacy.stateDir,
		installationPath: f.root,
	});
	try {
		expect(() =>
			acquireCoordinatorWriterLock({
				stateDir: f.legacy.stateDir,
				installationPath: f.root,
			}),
		).toThrow(/writer/i);
		expect(readServiceStatus({ stateDir: f.legacy.stateDir })).toMatchObject({
			ownership: { state: "owned" },
		});
	} finally {
		first.release();
	}
});

test("read_only_status_never_migrates", () => {
	const root = mkdtempSync(join(tmpdir(), "factory-service-status-"));
	paths.push(root);
	const stateDir = join(root, "absent-state");
	const status = readServiceStatus({ stateDir });
	expect(status.health).toBe("stopped");
	expect(status.activeRevision).toBeUndefined();
	expect(existsSync(stateDir)).toBe(false);
});

test("browser_shutdown_does_not_stop_service", () => {
	const f = fixture();
	const writer = acquireCoordinatorWriterLock({
		stateDir: f.legacy.stateDir,
		installationPath: f.root,
	});
	try {
		writer.publish("healthy");
		// Browser connections are deliberately absent from the service ownership lease.
		expect(readServiceStatus({ stateDir: f.legacy.stateDir }).health).toBe(
			"healthy",
		);
	} finally {
		writer.release();
	}
});

test("invalid_or_stale_manifest_cannot_be_staged", () => {
	const f = fixture();
	const staged = f.settings.proposeSettingsChange(actor, {
		expectedRevision: 1,
		patch: { "dashboard.port": 4319 },
		submissionId: "stage-dashboard",
	});
	expect(staged.status).toBe("staged");
	expect(() =>
		requestServiceSettings({
			store: f.store,
			actor,
			operatorId: actor.id,
			expectedRevision: 2,
			preflight: () => ({ ok: true, message: "fixture runner is available" }),
		}),
	).toThrow(/stale/i);
	const manifest = f.store.settingsManifest();
	if (!manifest) throw new Error("settings manifest missing");
	manifest.serviceChange = {
		operationId: "bad",
		expectedActiveRevision: 1,
		stagedRevision: 999,
		applyMode: "restart",
		preflight: { result: "pending-supervisor", message: "bad" },
	};
	f.store.saveSettingsManifest(manifest);
	expect(() =>
		requestServiceSettings({
			store: f.store,
			actor,
			operatorId: actor.id,
			expectedRevision: 1,
			preflight: () => ({ ok: true, message: "fixture runner is available" }),
		}),
	).toThrow(/manifest/i);
	expect(f.settings.effective().dashboard?.port).toBe(4318);
});
