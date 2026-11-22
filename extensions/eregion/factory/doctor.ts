import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Database, constants as sqlite } from "bun:sqlite";
import {
	legacySettingsFingerprint,
	readPrivateSettingsDocument,
	type SettingsManifest,
	type StoredSettingsRevision,
} from "./settings-service.js";
import type { FactoryConfig } from "./cli.js";
import { inspectOwnerResource } from "./resource-overlays.js";
import { assertPrivate, FACTORY_SCHEMA } from "./store.js";
import {
	execCommand,
	gitEnvironment,
	WorktreeProvisioner,
} from "./worktrees.js";

function database(dir: string) {
	const file = join(dir, "factory.sqlite");
	try {
		assertPrivate(dir, "directory");
		assertPrivate(file, "file");
		const fd = openSync(
			file,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const bytes = Buffer.alloc(100);
			if (
				readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
				bytes.subarray(0, 16).toString() !== "SQLite format 3\0"
			)
				throw new Error("Invalid factory database header");
			const schema = bytes.readUInt32BE(60);
			let walPending = false;
			try {
				walPending = lstatSync(`${file}-wal`).size > 32;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			return {
				schema,
				latest: FACTORY_SCHEMA,
				migrationsNeeded: schema < FACTORY_SCHEMA,
				walPending,
				supported: schema <= FACTORY_SCHEMA,
			};
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return {
			schema: 0,
			latest: FACTORY_SCHEMA,
			migrationsNeeded: true,
			walPending: false,
			supported: true,
		};
	}
}

type SettingsDiagnostic = {
	status: "legacy" | "managed" | "unavailable";
	activeRevision?: number;
	legacyConflict?: boolean;
	serviceChange?: SettingsManifest["serviceChange"];
	maintenance?: {
		mode: "normal" | "draining" | "frozen";
		operationId?: string;
		blockers: string[];
	};
	reason?: string;
};
export function inspectSettingsForDoctor(
	stateDir: string,
	legacy: Record<string, unknown>,
): { report: SettingsDiagnostic; document?: Record<string, unknown> } {
	const state = database(stateDir);
	if (!state.supported)
		return {
			report: { status: "unavailable", reason: "Unsupported state schema" },
		};
	if (state.schema < 19) return { report: { status: "legacy" } };
	const path = join(stateDir, "factory.sqlite");
	let db: Database | undefined;
	try {
		// Immutable mode never creates SQLite sidecars. A live WAL is only read
		// when the writer already owns both private sidecars.
		if (state.walPending) {
			assertPrivate(`${path}-wal`, "file");
			assertPrivate(`${path}-shm`, "file");
			db = new Database(path, { readonly: true });
		} else
			db = new Database(
				`${pathToFileURL(path).href}?immutable=1`,
				sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI,
			);
		const row = db
			.query<{ body: string }, []>(
				"SELECT body FROM settings_control_manifest WHERE id=1",
			)
			.get();
		if (!row) return { report: { status: "legacy" } };
		const manifest = JSON.parse(row.body) as SettingsManifest;
		if (manifest.version !== 1)
			throw new Error("Unsupported settings manifest");
		const revision = db
			.query<{ body: string }, [number]>(
				"SELECT body FROM settings_revisions WHERE revision=?",
			)
			.get(manifest.activeRevision);
		const stored =
			revision && (JSON.parse(revision.body) as StoredSettingsRevision);
		if (!stored?.config) throw new Error("Missing active settings revision");
		const secret = db.query<{ value: string }, [string]>(
			"SELECT value FROM settings_secrets WHERE reference=?",
		);
		const maintenance =
			state.schema < 22
				? undefined
				: db
						.query<{ body: string }, []>(
							"SELECT body FROM maintenance_control WHERE id=1",
						)
						.get();
		const handoff =
			maintenance &&
			(JSON.parse(maintenance.body) as {
				mode?: unknown;
				operationId?: unknown;
				participants?: unknown;
			});
		const maintenanceStatus =
			handoff &&
			["normal", "draining", "frozen"].includes(String(handoff.mode)) &&
			handoff.participants &&
			typeof handoff.participants === "object"
				? {
						mode: handoff.mode as "normal" | "draining" | "frozen",
						operationId:
							typeof handoff.operationId === "string"
								? handoff.operationId
								: undefined,
						blockers: Object.keys(handoff.participants as object).sort(),
					}
				: undefined;
		return {
			report: {
				status: "managed",
				activeRevision: manifest.activeRevision,
				legacyConflict:
					manifest.importMarker !== legacySettingsFingerprint(legacy),
				serviceChange: manifest.serviceChange,
				maintenance: maintenanceStatus,
			},
			document: readPrivateSettingsDocument(
				stored.config,
				(reference) => secret.get(reference)?.value,
			),
		};
	} catch {
		return {
			report: {
				status: "unavailable",
				reason:
					"Could not inspect a private settings snapshot. Stop foreground serve and retry.",
			},
		};
	} finally {
		db?.close();
	}
}

export function runnerCommand(
	config: FactoryConfig,
): (argv: string[]) => Promise<string> {
	const {
		PATH,
		HOME,
		XDG_RUNTIME_DIR,
		XDG_CONFIG_HOME,
		DBUS_SESSION_BUS_ADDRESS,
	} = process.env;
	return (argv) =>
		execCommand(config.sandbox.runner, argv, config.repo.clonePath, {
			PATH,
			HOME,
			XDG_RUNTIME_DIR,
			XDG_CONFIG_HOME,
			DBUS_SESSION_BUS_ADDRESS,
		});
}
export async function factoryImagePresent(
	config: FactoryConfig,
): Promise<boolean> {
	return runnerCommand(config)([
		"image",
		"inspect",
		"--format",
		"{{.Id}}",
		config.sandbox.image,
	]).then(
		(id) => id.trim().replace(/^sha256:/, "") === config.sandbox.image.slice(7),
		() => false,
	);
}

export async function factoryImageProfileProtocol(
	config: FactoryConfig,
): Promise<number> {
	return runnerCommand(config)([
		"image",
		"inspect",
		"--format",
		'{{.Id}} {{index .Labels "org.eregion.factory-profile-protocol"}}',
		config.sandbox.image,
	]).then(
		(value) => {
			const [id, version] = value.trim().split(/\s+/);
			return id.replace(/^sha256:/, "") === config.sandbox.image.slice(7) &&
				version === "1"
				? 1
				: 0;
		},
		() => 0,
	);
}

export async function factoryDoctor(
	config: FactoryConfig,
	settings?: SettingsDiagnostic,
) {
	const run = runnerCommand(config);
	const repo = config.repo.clonePath;
	const git = gitEnvironment();
	const worktrunk = async () => {
		try {
			const version = (
				await execCommand("wt", ["--version"], repo, git)
			).trim();
			const { schema } = JSON.parse(
				await execCommand("wt", ["list", "--format=json"], repo, git),
			);
			return {
				version: /^wt [\d.]+$/.test(version) ? version : "unrecognised",
				schema: typeof schema === "number" ? schema : null,
				usable: schema === 2,
			};
		} catch {
			return { usable: false };
		}
	};
	const model = async () => {
		if (!config.management) return "not enrolled";
		try {
			const response = await fetch(config.management.endpoint, {
				method: "HEAD",
				proxy: false,
				redirect: "manual",
				signal: AbortSignal.timeout(
					Math.min(config.management.timeoutMs ?? 2_000, 2_000),
				),
			});
			return response.status >= 300 && response.status < 400
				? "redirect rejected"
				: "reachable (models not invoked)";
		} catch {
			return "unreachable";
		}
	};
	const [wt, rootless, imagePresent, reachability, profileProtocol] =
		await Promise.all([
			worktrunk(),
			run(["info", "--format", "{{.Host.Security.Rootless}}"]).then(
				(output) =>
					process.platform === "linux" &&
					Boolean(process.getuid?.()) &&
					output.trim() === "true",
				() => false,
			),
			factoryImagePresent(config),
			model(),
			factoryImageProfileProtocol(config),
		]);
	const recipes = [
		...(config.projectRegistry?.projects.values() ?? []),
	].flatMap((project) =>
		(project.integrationRecipes ?? []).map(({ id, version }) => ({
			projectId: project.id,
			id,
			version,
		})),
	);
	const localResources = await Promise.all(
		(config.improvement?.localResources ?? []).map(async (entry) => {
			const owner = (config.repos ?? [config.repo]).find(
				(repo) => repo.projectId === entry.ownerProjectId,
			);
			let knownGood = false;
			try {
				if (owner) {
					await inspectOwnerResource(entry, owner, new WorktreeProvisioner());
					knownGood = true;
				}
			} catch {
				/* Report only the status, not the host path or Git error. */
			}
			return {
				projectId: entry.targetProjectId,
				resourceId: entry.resourceId,
				knownGood,
			};
		}),
	);
	return {
		config: "valid",
		database: database(config.stateDir),
		worktrunk: wt,
		runner: { rootless, imagePresent, profileProtocol },
		settings: settings ?? { status: "legacy" },
		capabilities: {
			dashboard: config.dashboard ? "enabled" : "disabled",
			management: config.managementCapability,
			integration: recipes.length ? "enabled" : "disabled",
			improvement: config.improvement ? "model-backed" : "disabled",
			ingress: config.ingress ? "enabled" : "disabled",
			release: config.release ? "enabled" : "disabled",
		},
		managementReachability: reachability,
		recipes,
		localResources,
	};
}
