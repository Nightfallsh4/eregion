import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import {
	legacySettingsFingerprint,
	readPrivateSettingsDocument,
	type SettingsManifest,
} from "./settings-service.js";
import { configuredRepos, type FactoryConfig } from "./cli.js";
import { connectPiBroker } from "./pi-broker-transport.js";
import { FactoryAgentCatalog } from "./agent-catalog.js";
import { inspectOwnerResource } from "./resource-overlays.js";
import { assertPrivate, FACTORY_SCHEMA, FactoryStore } from "./store.js";
import { FactoryMaintenance } from "./maintenance.js";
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
	let store: FactoryStore | undefined;
	try {
		store = FactoryStore.readOnly(stateDir);
		if (!store || store.schemaVersion() < 19)
			return { report: { status: "legacy" } };
		const manifest = store.settingsManifest();
		if (!manifest) return { report: { status: "legacy" } };
		if (manifest.version !== 1)
			throw new Error("Unsupported settings manifest");
		const stored = store.settingsRevision(manifest.activeRevision);
		if (!stored?.config) throw new Error("Missing active settings revision");
		const maintenanceStatus =
			store.schemaVersion() >= 22
				? new FactoryMaintenance(store).status()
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
			document: readPrivateSettingsDocument(stored.config, (reference) =>
				store?.settingsSecret(reference),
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
		store?.close();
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
	const profile = config.sandbox;
	return async (argv) => {
		if (!profile) throw new Error("No worker runner enrolled");
		return execCommand(profile.runner, argv, config.repo?.clonePath ?? "/", {
			PATH,
			HOME,
			XDG_RUNTIME_DIR,
			XDG_CONFIG_HOME,
			DBUS_SESSION_BUS_ADDRESS,
		});
	};
}
export async function factoryImagePresent(
	config: FactoryConfig,
): Promise<boolean> {
	const profile = config.sandbox;
	if (!profile) return false;
	return runnerCommand(config)([
		"image",
		"inspect",
		"--format",
		"{{.Id}}",
		profile.image,
	]).then(
		(id) => id.trim().replace(/^sha256:/, "") === profile.image.slice(7),
		() => false,
	);
}

export async function factoryImageProfileProtocol(
	config: FactoryConfig,
): Promise<number> {
	const profile = config.sandbox;
	if (!profile) return 0;
	return runnerCommand(config)([
		"image",
		"inspect",
		"--format",
		'{{.Id}} {{index .Labels "org.eregion.factory-profile-protocol"}}',
		profile.image,
	]).then(
		(value) => {
			const [id, version] = value.trim().split(/\s+/);
			return id.replace(/^sha256:/, "") === profile.image.slice(7) &&
				version === "1"
				? 1
				: 0;
		},
		() => 0,
	);
}

export async function factoryImageHostedProtocol(
	config: FactoryConfig,
): Promise<boolean> {
	if (!config.sandbox) return false;
	return runnerCommand(config)([
		"image",
		"inspect",
		"--format",
		'{{.Id}} {{index .Labels "org.eregion.factory-hosted-phase-protocol"}}',
		config.sandbox.image,
	]).then(
		(value) => {
			const [id, version] = value.trim().split(/\s+/);
			return (
				id.replace(/^sha256:/, "") === config.sandbox?.image.slice(7) &&
				version === "2"
			);
		},
		() => false,
	);
}

async function hostedWorkerReadiness(
	config: FactoryConfig,
	profileProtocol: number,
) {
	const { piBroker, projectRegistry } = config;
	if (
		!piBroker ||
		!projectRegistry ||
		profileProtocol !== 1 ||
		!(await factoryImageHostedProtocol(config))
	)
		return "disabled";
	let store: FactoryStore | undefined;
	try {
		store = FactoryStore.readOnly(config.stateDir);
		if (!store || store.schemaVersion() < 27) return "disabled";
		const catalog = new FactoryAgentCatalog({
			store,
			registry: projectRegistry,
			operatorId: config.operatorId,
			profileProtocol,
			hostedExecution: true,
			workerModel: () => config.model,
			piInventory: () =>
				connectPiBroker(piBroker.socketPath, piBroker.installationId).inventory(
					AbortSignal.timeout(2000),
				),
		});
		const actor = { id: config.operatorId, role: "operator" } as const;
		const scopes = [...projectRegistry.projects.keys()]
			.map((scope) => ({
				scope,
				roles: catalog
					.getAgentCatalog(actor, scope)
					.filter((profile) => profile.hosted)
					.map((profile) => profile.agentId),
			}))
			.filter(({ roles }) => roles.length);
		const readiness = await Promise.all(
			scopes.map(async ({ scope, roles }) => {
				const state = await catalog.piReadiness(actor, scope);
				return roles.map((role) => state.agents[role]);
			}),
		);
		const states = readiness.flat();
		for (const status of [
			"broker-unavailable",
			"not-authenticated",
			"model-unavailable",
			"budget-required",
			"ready",
		] as const)
			if (states.includes(status)) return status;
		return "disabled";
	} catch {
		return "disabled";
	} finally {
		store?.close();
	}
}

export async function factoryDoctor(
	config: FactoryConfig,
	settings?: SettingsDiagnostic,
) {
	const run = runnerCommand(config);
	const repo = config.repo?.clonePath;
	const git = gitEnvironment();
	const worktrunk = async () => {
		if (!repo) return { usable: false, reason: "no-projects" };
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
		if (config.piBroker) {
			try {
				const { models, allowed } = await connectPiBroker(
					config.piBroker.socketPath,
					config.piBroker.installationId,
				).inventory(AbortSignal.timeout(2000));
				const enrolled = models.filter(({ provider, id }) =>
					allowed.includes(`${provider}/${id}`),
				);
				return enrolled.some((entry) => entry.available)
					? "ready"
					: enrolled.some((entry) => entry.reason === "not-authenticated")
						? "not-authenticated"
						: "model-unavailable";
			} catch {
				return "broker-unavailable";
			}
		}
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
			const owner = configuredRepos(config).find(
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
		projectReadiness: configuredRepos(config).length ? "ready" : "no-projects",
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
		hostedWorkers: await hostedWorkerReadiness(config, profileProtocol),
		recipes,
		localResources,
	};
}
