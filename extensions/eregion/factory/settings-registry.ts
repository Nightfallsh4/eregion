import { DEFAULT_RETENTION } from "./retention.js";
import { PREVIEW_CAPACITY, PREVIEW_IDLE_MS } from "./preview-broker.js";
import { parseQuickFixPolicy } from "./quick-fix-policy.js";
import { FACTORY_WORKFLOWS } from "./workflow-policy.js";

export type ApplyMode = "live" | "new-run" | "restart" | "supervisor";
export type SettingScope = "factory" | "project" | "host";
export interface SettingDescriptor<T = unknown> {
	readonly key: string;
	readonly scope: SettingScope;
	readonly parse: (value: unknown) => T;
	readonly redaction: "public" | "write-only" | "source-list";
	readonly authority: "operator" | "read-only";
	readonly applyMode: ApplyMode;
	readonly defaultValue?: T;
	readonly input?: "text" | "json";
	readonly reason?: string;
	readonly requires?: string;
}
const int = (min: number, max: number) => (value: unknown) => {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < min ||
		value > max
	)
		throw new Error("Expected an integer in the supported range");
	return value;
};
const string = (value: unknown) => {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.includes("\0") ||
		value.length > 4096
	)
		throw new Error("Expected bounded text");
	return value;
};
const json = (value: unknown) => {
	if (!value || typeof value !== "object")
		throw new Error("Expected structured JSON");
	return value;
};
const port = int(0, 65535);
const maxDay = 365 * 86_400_000;
export function parseRetention(value: unknown) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).some((key) => !Object.hasOwn(DEFAULT_RETENTION, key))
	)
		throw new Error("Invalid retention policy");
	const raw = value as Partial<typeof DEFAULT_RETENTION>;
	return {
		successMs: int(
			60_000,
			maxDay,
		)(raw.successMs ?? DEFAULT_RETENTION.successMs),
		failureMs: int(
			60_000,
			maxDay,
		)(raw.failureMs ?? DEFAULT_RETENTION.failureMs),
		telemetryMs: int(
			60_000,
			maxDay,
		)(raw.telemetryMs ?? DEFAULT_RETENTION.telemetryMs),
		maxBytes: int(
			1024 * 1024,
			16 * 1024 * 1024 * 1024,
		)(raw.maxBytes ?? DEFAULT_RETENTION.maxBytes),
	};
}
export const parsePreviewCapacity = int(1, PREVIEW_CAPACITY);
export const parsePreviewIdle = int(1000, 2 * 60 * 60_000);
const setting = (
	key: string,
	applyMode: ApplyMode,
	parse: SettingDescriptor["parse"],
	options: Partial<SettingDescriptor> = {},
): SettingDescriptor => ({
	key,
	scope: "factory",
	authority: "operator",
	redaction: "public",
	applyMode,
	parse,
	input: parse === string ? "text" : "json",
	...options,
});
const readOnly = (
	key: string,
	value: unknown,
	reason: string,
	scope: SettingScope = "host",
) =>
	setting(
		key,
		"supervisor",
		() => {
			throw new Error(reason);
		},
		{ authority: "read-only", defaultValue: value, reason, scope },
	);
const restart = (
	key: string,
	parse: SettingDescriptor["parse"] = json,
	options: Partial<SettingDescriptor> = {},
) => setting(key, "restart", parse, options);
const requires = (key: string) => ({ requires: key });
const project = { scope: "project" } as const;
const writeOnly = { redaction: "write-only" } as const;

/** Group descriptors intentionally cover complete, validated documents (charters, repo bindings, recipes). */
export const SETTINGS: readonly SettingDescriptor[] = Object.freeze([
	readOnly(
		"bootstrap.configPath",
		undefined,
		"Selected by --config, EREGION_FACTORY_CONFIG or the OS-owner installation default",
	),
	readOnly(
		"bootstrap.workerEnvironment",
		[
			"PATH",
			"HOME",
			"XDG_RUNTIME_DIR",
			"XDG_CONFIG_HOME",
			"DBUS_SESSION_BUS_ADDRESS",
		],
		"Inherited host runner environment; worker credentials are not configured here",
	),
	setting("stateDir", "supervisor", string, {
		scope: "host",
		reason:
			"Requires a supervised relocation with a verified backup; foreground serve keeps the current state root",
	}),
	restart("operatorId", string, {
		reason:
			"Changing the operator can invalidate sessions and pending decisions. Foreground serve keeps the current identity",
	}),
	restart("repo", json, project),
	restart("repos", json, project),
	restart("projects", json, project),
	restart("intent"),
	restart("sandbox.runner", string, { scope: "host" }),
	restart("sandbox.image", string),
	setting("model", "new-run", string, {
		reason: "Unset: use the worker image's installed model defaults",
	}),
	restart("dashboard.port", port, {
		...requires("dashboard"),
		defaultValue: 4318,
		reason:
			"Changing the listener can break access. Foreground serve keeps the current port",
	}),
	restart("dashboard.secret", string, {
		...writeOnly,
		reason:
			"Replacement requires a supervised restart; the previous session is not changed in foreground serve",
	}),
	restart("piBroker.socketPath", string, {
		scope: "host",
		reason: "Owner-enrolled protected local socket; no worker access",
	}),
	restart("piBroker.installationId", string),
	restart("management.endpoint", string),
	restart("management.models"),
	restart("management.timeoutMs", int(1, 30_000), {
		...requires("management"),
		defaultValue: 30_000,
	}),
	restart("ingress.port", port, { ...requires("ingress"), defaultValue: 4319 }),
	restart("ingress.sources", json, { redaction: "source-list" }),
	restart("release.targets"),
	restart("release.credentialsFile", string, {
		...writeOnly,
		reason:
			"Replace with a private credentials-file reference outside state and worker roots; the contents never enter settings",
	}),
	setting("delegation.quickFix", "live", parseQuickFixPolicy, {
		defaultValue: { enabled: false },
		reason:
			"Optional bounded First Mate display-copy installation authority for one enrolled target",
	}),
	restart("delegation.firstMateProjects", json, {
		reason:
			"Owner-selected scope for First Mate schedule management, settings and grant requests; stage a reviewed policy change",
	}),
	restart("improvement.resources"),
	restart("improvement.localResources", json, {
		...requires("improvement"),
		defaultValue: [],
	}),
	restart("localProjects.managedRoot", string, {
		reason:
			"Changing the managed root can invalidate enrolled paths; requires a supervised restart",
	}),
	restart("localProjects.previewPort", port, {
		...requires("localProjects"),
		defaultValue: 4321,
	}),
	restart("localProjects.previewProjects", json, {
		...requires("localProjects"),
		defaultValue: [],
	}),
	setting("localProjects.previewCapacity", "live", parsePreviewCapacity, {
		...requires("localProjects"),
		defaultValue: PREVIEW_CAPACITY,
	}),
	setting("localProjects.previewIdleMs", "live", parsePreviewIdle, {
		...requires("localProjects"),
		defaultValue: PREVIEW_IDLE_MS,
	}),
	setting("retention", "live", parseRetention, {
		defaultValue: DEFAULT_RETENTION,
	}),
	readOnly(
		"capacity.jobs",
		{ portfolio: 2, legacy: 1 },
		"Fixed coordinator safety limit in this release",
		"factory",
	),
	readOnly(
		"workflow.templates",
		FACTORY_WORKFLOWS,
		"Packaged workflow templates; customize eligible roles in Agents and project allowlists in Projects",
		"factory",
	),
	readOnly(
		"localProjects.recipe",
		"static-web-v1",
		"An owner-installed pinned toolchain is required; no downloaded or host fallback recipes",
		"factory",
	),
	readOnly(
		"localProjects.previewHardLifetimeMs",
		2 * 60 * 60_000,
		"Hard preview session safety ceiling",
		"factory",
	),
]);
export const settingByKey = new Map(
	SETTINGS.map((descriptor) => [descriptor.key, descriptor]),
);
export function getSetting(
	input: Record<string, unknown>,
	key: string,
): unknown {
	let at: unknown = input;
	for (const part of key.split(".")) {
		if (!at || typeof at !== "object" || !Object.hasOwn(at, part))
			return undefined;
		at = (at as Record<string, unknown>)[part];
	}
	return at;
}
export function setSetting(
	input: Record<string, unknown>,
	key: string,
	value: unknown,
) {
	const parts = key.split(".");
	const last = parts.pop();
	if (!last) throw new Error("Invalid setting");
	let at = input;
	for (const part of parts) {
		if (!Object.hasOwn(at, part)) at[part] = {};
		at = at[part] as Record<string, unknown>;
	}
	at[last] = value;
}
type Shape = true | { [key: string]: Shape } | readonly [Shape];
const repoShape = {
	projectId: true,
	repoId: true,
	clonePath: true,
	workspaceRoot: true,
	baseRef: true,
	worktrunkPolicy: true,
	qualityProfile: { required: true, commands: true, timeoutMs: true },
} satisfies Shape;
const groups: Readonly<Record<string, Shape>> = {
	repo: repoShape,
	repos: [repoShape],
	projects: [
		{
			id: true,
			version: true,
			productContext: true,
			goals: true,
			repos: [{ id: true }],
			workflows: true,
			actions: true,
			sources: true,
			retryCeiling: true,
			externalBacklogLimit: true,
			integrationRecipes: [
				{
					id: true,
					version: true,
					repoIds: true,
					scenario: true,
					executable: true,
					args: true,
					timeoutMs: true,
				},
			],
		},
	],
	intent: { version: true, standingPreferences: true, priorities: true },
	"management.models": {
		firstMate: true,
		projectManager: true,
		improvement: true,
	},
	"ingress.sources": [
		{
			sourceId: true,
			kind: true,
			projectId: true,
			repoId: true,
			secret: true,
			workflow: true,
			request: true,
			ratePerMinute: true,
			github: {
				installationId: true,
				repositoryId: true,
				owner: true,
				repository: true,
				labels: true,
			},
			monitoring: { transitions: true },
		},
	],
	"release.targets": [
		{
			projectId: true,
			repoId: true,
			owner: true,
			repository: true,
			baseRef: true,
			publishDrafts: true,
			merge: true,
			deployments: [
				{ environment: true, workflow: true, ref: true, workflowRefSha: true },
			],
		},
	],
	"improvement.localResources": [
		{
			ownerProjectId: true,
			targetProjectId: true,
			resourceId: true,
			minimumSample: true,
		},
	],
};
function checkRegisteredMembers(value: unknown, shape: Shape): void {
	if (shape === true) return;
	if (Array.isArray(shape)) {
		if (Array.isArray(value))
			for (const item of value) checkRegisteredMembers(item, shape[0]);
		return;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	for (const [key, item] of Object.entries(value)) {
		if (!Object.hasOwn(shape, key))
			throw new Error(
				"Legacy config contains an unregistered structured setting",
			);
		checkRegisteredMembers(item, (shape as Record<string, Shape>)[key]);
	}
}
export const resettableSettings = new Set([
	"repo",
	"repos",
	"model",
	"dashboard",
	"ingress",
	"release",
	"improvement",
	"localProjects",
	"management",
	"piBroker",
	"delegation",
	"retention",
]);
export function validateSettingsInventory(input: Record<string, unknown>) {
	const writable = SETTINGS.filter((s) => s.authority === "operator");
	const walk = (object: Record<string, unknown>, prefix = "") => {
		for (const [part, value] of Object.entries(object)) {
			const key = `${prefix}${part}`;
			if (writable.some((item) => item.key === key)) {
				const shape = groups[key];
				if (shape) checkRegisteredMembers(value, shape);
				continue;
			}
			if (
				value &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				writable.some((item) => item.key.startsWith(`${key}.`))
			) {
				walk(value as Record<string, unknown>, `${key}.`);
			} else throw new Error("Legacy config contains an unregistered setting");
		}
	};
	walk(input);
}
