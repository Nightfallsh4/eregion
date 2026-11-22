import { createHash, randomUUID } from "node:crypto";
import type { AuthenticatedActor, ServiceSettingsChange } from "./contracts.js";
import type { FactoryConfig } from "./cli.js";
import type { FactoryStore } from "./store.js";
import {
	type ApplyMode,
	getSetting,
	setSetting,
	SETTINGS,
	settingByKey,
	type SettingScope,
	resettableSettings,
	validateSettingsInventory,
} from "./settings-registry.js";

type Document = Record<string, unknown>;
const object = (value: unknown): value is Document =>
	!!value && typeof value === "object" && !Array.isArray(value);
const canonical = (value: unknown): unknown =>
	Array.isArray(value)
		? value.map(canonical)
		: object(value)
			? Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((k) => [k, canonical(value[k])]),
				)
			: value;
export const legacySettingsFingerprint = (value: unknown) =>
	createHash("sha256")
		.update(JSON.stringify(canonical(value)))
		.digest("hex");
export interface SettingsManifest {
	version: 1;
	importMarker: string;
	recoveryRevision: number;
	activeRevision: number;
	nextRevision: number;
	serviceChange?: ServiceSettingsChange;
}
export interface SettingsProposal {
	expectedRevision: number;
	expectedStagedRevision?: number;
	patch: Document;
	submissionId: string;
}
export interface SettingsChange {
	status: "applied" | "staged" | "rejected" | "conflict";
	revision: number;
	operationId?: string;
	applyMode?: ApplyMode;
	message?: string;
}
interface EnrollmentReference {
	projectId: string;
	repoId: string;
	revision: number;
}
export interface StoredSettingsRevision {
	revision: number;
	config?: Document;
	enrollments: EnrollmentReference[];
	changed: string[];
	actorId: string;
	time: number;
	submissionId?: string;
	requestFingerprint?: string;
	result: SettingsChange;
}
export interface SettingsView {
	revision: number;
	legacyConflict: boolean;
	entries: {
		key: string;
		scope: SettingScope;
		applyMode: ApplyMode;
		source: "active revision" | "package default" | "host bootstrap" | "unset";
		value?: unknown;
		writeOnly: boolean;
		editable: boolean;
		input?: "text" | "json";
		reason?: string;
	}[];
	enrollments: EnrollmentReference[];
	serviceChange?: ServiceSettingsChange;
	audit: Omit<
		StoredSettingsRevision,
		"config" | "enrollments" | "submissionId" | "requestFingerprint"
	>[];
}
const order: ApplyMode[] = ["live", "new-run", "restart", "supervisor"];
function enrollments(store: FactoryStore): EnrollmentReference[] {
	return store.activeProjectEnrollments().flatMap(({ revision, record }) => {
		if (
			!object(record) ||
			!object(record.repo) ||
			typeof record.repo.projectId !== "string" ||
			typeof record.repo.repoId !== "string"
		)
			return [];
		return [
			{
				revision,
				projectId: record.repo.projectId,
				repoId: record.repo.repoId,
			},
		];
	});
}
function sources(doc: Document): Document[] {
	const rows = getSetting(doc, "ingress.sources");
	return Array.isArray(rows) ? rows.filter(object) : [];
}
function effectiveValue(config: FactoryConfig, key: string): unknown {
	switch (key) {
		case "stateDir":
			return config.stateDir;
		case "repo":
			return config.repos ? undefined : config.repo;
		case "repos":
			return config.repos;
		case "projects":
			return config.projectRegistry
				? [...config.projectRegistry.projects.values()]
				: undefined;
		case "intent":
			return config.projectRegistry?.intent;
		case "management.endpoint":
			return config.management?.endpoint.replace(/\?.*$/, "?[redacted]");
		case "management.models":
			return config.management?.models;
		case "ingress.sources":
			return config.ingress?.sources.bindings();
		case "release.targets":
			return config.release?.targets;
		case "retention":
			return config.retention;
		default:
			return undefined;
	}
}
const secretKeys = ["dashboard.secret", "release.credentialsFile"];
function mapSecrets(doc: Document, map: (value: unknown) => unknown): Document {
	const result = structuredClone(doc);
	for (const key of secretKeys) {
		const value = getSetting(result, key);
		if (value !== undefined) setSetting(result, key, map(value));
	}
	for (const row of sources(result))
		if (Object.hasOwn(row, "secret")) row.secret = map(row.secret);
	return result;
}

/** Runs inside the enrollment publication transaction. The overlay remains the source of its stable IDs. */
export function publishSettingsEnrollment(store: FactoryStore): void {
	const head = store.settingsManifest();
	if (!head) return;
	const prior = store.settingsRevision(head.activeRevision);
	if (!prior?.config) throw new Error("Active settings revision is missing");
	const refs = enrollments(store);
	if (JSON.stringify(prior.enrollments) === JSON.stringify(refs)) return;
	const revision = head.nextRevision++;
	const operationId = randomUUID();
	store.saveSettingsRevision({
		revision,
		config: prior.config,
		enrollments: refs,
		changed: ["project-enrollment"],
		actorId: "coordinator",
		time: Date.now(),
		result: { status: "applied", revision, operationId, applyMode: "live" },
	});
	head.activeRevision = revision;
	store.saveSettingsManifest(head);
}

export function readPrivateSettingsDocument(
	config: Document,
	getSecret: (reference: string) => string | undefined,
): Document {
	return mapSecrets(config, (ref) => {
		const value = typeof ref === "string" ? getSecret(ref) : undefined;
		if (value === undefined)
			throw new Error("Settings credential reference cannot be resolved");
		return value;
	});
}

export class FactorySettingsService {
	readonly #store: FactoryStore;
	readonly #validate: (doc: Document) => FactoryConfig;
	readonly legacyConflict: boolean;
	readonly #bootstrapPath?: string;
	#cached?: { revision: number; config: FactoryConfig };
	constructor(options: {
		store: FactoryStore;
		legacy: Document;
		validate: (input: Document) => FactoryConfig;
		bootstrapPath?: string;
	}) {
		this.#bootstrapPath = options.bootstrapPath;
		this.#store = options.store;
		this.#validate = options.validate;
		const marker = legacySettingsFingerprint(options.legacy);
		this.legacyConflict = this.#store.settingsTransaction(() => {
			const prior = this.#store.settingsManifest();
			if (prior) return prior.importMarker !== marker;
			validateSettingsInventory(options.legacy);
			this.#validate(options.legacy);
			this.#store.saveSettingsRevision({
				revision: 1,
				config: this.#seal(options.legacy),
				enrollments: enrollments(this.#store),
				changed: [],
				actorId: "legacy import",
				time: Date.now(),
				result: { status: "applied", revision: 1 },
			});
			this.#store.saveSettingsManifest({
				version: 1,
				importMarker: marker,
				recoveryRevision: 1,
				activeRevision: 1,
				nextRevision: 2,
			});
			return false;
		});
	}
	#head(): SettingsManifest {
		const head = this.#store.settingsManifest();
		if (head?.version !== 1)
			throw new Error("Unsupported private settings manifest");
		return head;
	}
	#active(head = this.#head()) {
		const row = this.#store.settingsRevision(head.activeRevision);
		if (!row?.config) throw new Error("Missing active settings revision");
		return { ...row, config: row.config };
	}
	#seal(doc: Document, prior?: Document): Document {
		const refs = new Map<string, unknown>();
		if (prior)
			mapSecrets(prior, (value) => {
				if (typeof value === "string") {
					const plain = this.#store.settingsSecret(value);
					if (plain !== undefined) refs.set(plain, value);
				}
				return value;
			});
		return mapSecrets(doc, (value) => {
			if (typeof value !== "string")
				throw new Error("Invalid settings credential");
			const found = refs.get(value);
			if (found) return found;
			const reference = randomUUID();
			this.#store.saveSettingsSecret(reference, value);
			refs.set(value, reference);
			return reference;
		});
	}
	#open(doc: Document): Document {
		return readPrivateSettingsDocument(doc, (ref) =>
			this.#store.settingsSecret(ref),
		);
	}
	effective(): FactoryConfig {
		const head = this.#head();
		if (this.#cached?.revision !== head.activeRevision)
			this.#cached = {
				revision: head.activeRevision,
				config: this.#validate(this.#open(this.#active(head).config)),
			};
		return this.#cached.config;
	}
	serviceCandidate(operationId: string): FactoryConfig {
		const head = this.#head();
		const change = head.serviceChange;
		const row = change && this.#store.settingsRevision(change.stagedRevision);
		if (
			!change ||
			change.operationId !== operationId ||
			change.expectedActiveRevision !== head.activeRevision ||
			row?.result.operationId !== operationId ||
			row.result.status !== "staged" ||
			!row.config
		)
			throw new Error("Stale or invalid staged settings");
		const doc = this.#open(row.config);
		validateSettingsInventory(doc);
		return this.#validate(doc);
	}
	finishServiceChange(operationId: string, applied: boolean): void {
		const head = this.#head(),
			change = head.serviceChange;
		if (
			!change ||
			change.operationId !== operationId ||
			change.expectedActiveRevision !== head.activeRevision
		)
			throw new Error("Stale staged settings at publication");
		if (applied) {
			head.recoveryRevision = head.activeRevision;
			head.activeRevision = change.stagedRevision;
			delete head.serviceChange;
		} else
			change.preflight = {
				result: "failed",
				message:
					"Candidate did not pass supervised startup; the active revision is unchanged.",
			};
		this.#store.saveSettingsManifest(head);
		this.#store.recordCommandEvent(
			Date.now(),
			"",
			"service.apply",
			applied ? "applied" : "rejected",
		);
	}
	secretsForRedaction(includeStaged = false): string[] {
		const config = this.#active().config;
		const result: string[] = [];
		const staged = includeStaged && this.#head().serviceChange;
		const pending =
			staged && this.#store.settingsRevision(staged.stagedRevision)?.config;
		for (const doc of pending ? [config, pending] : [config])
			mapSecrets(doc, (ref) => {
				if (typeof ref === "string") {
					const value = this.#store.settingsSecret(ref);
					if (value) result.push(value);
				}
				return ref;
			});
		return result;
	}
	#assertOperator(actor: AuthenticatedActor) {
		if (actor.role !== "operator" || actor.id !== this.effective().operatorId)
			throw new Error(
				"Only the authenticated operator can access factory settings",
			);
	}
	modelContext() {
		const effective = this.effective();
		return {
			revision: this.#head().activeRevision,
			previewEnabled: Boolean(effective.localProjects),
			management: effective.managementCapability,
		};
	}
	readSettings(actor: AuthenticatedActor, scope?: SettingScope): SettingsView {
		this.#assertOperator(actor);
		const head = this.#head();
		const active = this.#active(head);
		const effective = this.effective();
		const redactions = this.secretsForRedaction();
		const redact = (value: unknown): unknown =>
			typeof value === "string"
				? redactions
						.filter((secret) => secret.length >= 8)
						.reduce(
							(text, secret) => text.split(secret).join("[redacted]"),
							value,
						)
				: Array.isArray(value)
					? value.map(redact)
					: object(value)
						? Object.fromEntries(
								Object.entries(value).map(([key, item]) => [key, redact(item)]),
							)
						: value;
		const entries: SettingsView["entries"] = SETTINGS.filter(
			(s) => !scope || scope === s.scope,
		).map((s) => {
			const raw = getSetting(active.config, s.key);
			const missing =
				s.requires && getSetting(active.config, s.requires) === undefined;
			const value =
				s.redaction === "write-only"
					? undefined
					: s.redaction === "source-list"
						? effectiveValue(effective, s.key)
						: s.key === "bootstrap.configPath"
							? this.#bootstrapPath
							: (effectiveValue(effective, s.key) ??
								raw ??
								(missing ? undefined : s.defaultValue));
			return {
				key: s.key,
				scope: s.scope,
				applyMode: s.applyMode,
				source: s.key.startsWith("bootstrap.")
					? "host bootstrap"
					: raw !== undefined
						? "active revision"
						: value !== undefined
							? "package default"
							: "unset",
				value: redact(value),
				input: s.input,
				writeOnly: s.redaction === "write-only",
				editable: s.authority === "operator" && !missing,
				reason: missing
					? `Requires an enrolled ${s.requires} configuration`
					: (s.reason ??
						(value === undefined && s.redaction !== "write-only"
							? "Not enrolled; use an atomic settings batch if this setting requires companion values."
							: undefined)),
			};
		});
		if (!scope || scope === "project")
			for (const enrollment of active.enrollments) {
				const row = this.#store.projectEnrollmentRevision(enrollment.revision);
				const binding = object(row?.record) ? row.record : undefined;
				entries.push({
					key: `managed.${enrollment.projectId}.${enrollment.repoId}`,
					scope: "project",
					applyMode: "supervisor",
					source: "active revision",
					value: redact(binding),
					writeOnly: false,
					editable: false,
					reason:
						row?.state === "blocked"
							? "Enrollment is fenced: its prepared binding could not be verified"
							: "Provisioned by a trusted recipe. Its project ID, charter, checkout, worker and recipe are a single pinned enrollment and cannot be rewritten in foreground serve.",
				});
			}
		for (const row of sources(active.config)) {
			if (
				typeof row.sourceId !== "string" ||
				!/^[-\w]+$/.test(row.sourceId) ||
				(scope && scope !== "factory")
			)
				continue;
			entries.push({
				key: `ingress.sourceSecret.${row.sourceId}`,
				scope: "factory",
				applyMode: "restart",
				source: "active revision",
				writeOnly: true,
				editable: true,
				reason:
					"Replace only; active ingress keeps its current credential until supervised application",
			});
		}
		return {
			revision: head.activeRevision,
			legacyConflict: this.legacyConflict,
			entries,
			enrollments: active.enrollments,
			serviceChange: head.serviceChange,
			audit: this.#store
				.settingsHistory()
				.map(({ revision, actorId, time, changed, result }) => ({
					revision,
					actorId,
					time,
					changed,
					result,
				})),
		};
	}
	proposeSettingsChange(
		actor: AuthenticatedActor,
		proposal: SettingsProposal,
	): SettingsChange {
		this.#assertOperator(actor);
		const { expectedRevision, expectedStagedRevision, patch, submissionId } =
			proposal;
		if (
			!Number.isSafeInteger(expectedRevision) ||
			expectedRevision < 1 ||
			typeof submissionId !== "string" ||
			!/^[a-zA-Z0-9:_-]{1,128}$/.test(submissionId) ||
			!object(patch) ||
			!Object.keys(patch).length ||
			Object.keys(patch).length > 32 ||
			Buffer.byteLength(JSON.stringify(patch)) > 256 * 1024
		)
			throw new Error("Invalid settings submission");
		return this.#store.settingsTransaction(() => {
			const head = this.#head();
			const requestFingerprint = legacySettingsFingerprint(proposal);
			const replay = this.#store.settingsSubmission(actor.id, submissionId);
			if (replay)
				return replay.requestFingerprint === requestFingerprint
					? replay.result
					: {
							status: "conflict",
							revision: head.activeRevision,
							message: "Submission ID already binds different settings",
						};
			const active = this.#active(head);
			if (head.activeRevision !== expectedRevision)
				return {
					status: "conflict",
					revision: head.activeRevision,
					message:
						"Settings changed; reload the effective revision and review your draft",
				};
			const revision = head.nextRevision++;
			const operationId = randomUUID();
			let result: SettingsChange;
			let config: Document | undefined;
			const changed: string[] = [];
			try {
				let applyMode: ApplyMode = "live";
				const draft = this.#open(active.config);
				for (const [key, value] of Object.entries(patch)) {
					const descriptor = settingByKey.get(key);
					if (value === null && resettableSettings.has(key)) {
						delete draft[key];
						changed.push(key);
						const resetMode = descriptor?.applyMode ?? "restart";
						applyMode =
							order[
								Math.max(order.indexOf(applyMode), order.indexOf(resetMode))
							];
						continue;
					}
					if (!descriptor && key.startsWith("ingress.sourceSecret.")) {
						const row = sources(draft).find(
							(row) =>
								row.sourceId === key.slice("ingress.sourceSecret.".length),
						);
						if (!row || typeof value !== "string" || value.length > 1024)
							throw new Error("Invalid intake credential");
						row.secret = value;
						applyMode =
							order[
								Math.max(order.indexOf(applyMode), order.indexOf("restart"))
							];
						changed.push("ingress source credential");
						continue;
					}
					if (!descriptor || descriptor.authority !== "operator")
						throw new Error("Setting cannot be edited");
					changed.push(descriptor.key);
					const parsed = descriptor.parse(value);
					if (descriptor.key === "ingress.sources" && Array.isArray(parsed)) {
						const existing = sources(draft);
						for (const row of parsed.filter(object)) {
							if (!Object.hasOwn(row, "secret"))
								row.secret = existing.find(
									(item) => item.sourceId === row.sourceId,
								)?.secret;
						}
					}
					setSetting(draft, key, parsed);
					applyMode =
						order[
							Math.max(
								order.indexOf(applyMode),
								order.indexOf(descriptor.applyMode),
							)
						];
				}
				validateSettingsInventory(draft);
				this.#validate(draft);
				const stage = applyMode === "restart" || applyMode === "supervisor";
				if (
					stage &&
					head.serviceChange?.stagedRevision !== expectedStagedRevision
				)
					return {
						status: "conflict",
						revision: head.activeRevision,
						message:
							"A pending service change changed; review the existing stage before replacing it",
					};
				config = this.#seal(draft, active.config);
				if (applyMode === "restart" || applyMode === "supervisor") {
					head.serviceChange = {
						operationId,
						expectedActiveRevision: expectedRevision,
						stagedRevision: revision,
						applyMode,
						preflight: {
							result: "pending-supervisor",
							message:
								"Configuration validated. Foreground serve cannot safely apply this change; active settings are unchanged.",
						},
					};
					result = {
						status: "staged",
						revision,
						operationId,
						applyMode,
						message: head.serviceChange.preflight.message,
					};
				} else {
					head.activeRevision = revision;
					result = { status: "applied", revision, operationId, applyMode };
				}
			} catch {
				result = {
					status: "rejected",
					revision,
					operationId,
					message:
						"Configuration failed validation; the active revision is unchanged",
				};
			}
			this.#store.saveSettingsRevision({
				revision,
				config,
				enrollments: active.enrollments,
				changed,
				actorId: actor.id,
				time: Date.now(),
				submissionId,
				requestFingerprint,
				result,
			});
			this.#store.saveSettingsManifest(head);
			this.#store.recordCommandEvent(
				Date.now(),
				"",
				"settings.change",
				result.status,
			);
			return result;
		});
	}
}
