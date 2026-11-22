import type { FactoryStore } from "./store.js";

export type MaintenanceMode = "normal" | "draining" | "frozen";
type ParticipantState = "active" | "uncertain";

export interface DrainStatus {
	mode: MaintenanceMode;
	operationId?: string;
	blockers: string[];
	startedAt?: number;
}
export type FreezeStatus = DrainStatus;

type PersistedMaintenance = {
	version: 1;
	mode: MaintenanceMode;
	operationId?: string;
	startedAt?: number;
	participants: Record<string, ParticipantState>;
};

export class MutationWithheldError extends Error {
	readonly retriable = true;
	constructor(mode: MaintenanceMode) {
		super(
			`Factory maintenance is ${mode}; retry after the controlling operation resumes`,
		);
		this.name = "MutationWithheldError";
	}
}

function normal(): PersistedMaintenance {
	return { version: 1, mode: "normal", participants: {} };
}

function valid(value: unknown): value is PersistedMaintenance {
	if (!value || typeof value !== "object") return false;
	const state = value as Partial<PersistedMaintenance>;
	return (
		state.version === 1 &&
		["normal", "draining", "frozen"].includes(state.mode ?? "") &&
		(state.operationId === undefined ||
			typeof state.operationId === "string") &&
		(state.startedAt === undefined || typeof state.startedAt === "number") &&
		!!state.participants &&
		Object.values(state.participants).every(
			(value) => value === "active" || value === "uncertain",
		)
	);
}

/** One durable mutation gate shared by foreground and supervised participants. */
export class FactoryMaintenance {
	#state: PersistedMaintenance;
	constructor(
		private readonly store: FactoryStore,
		private readonly now: () => number = Date.now,
	) {
		const saved = store.maintenanceState<PersistedMaintenance>();
		if (saved && !valid(saved))
			throw new Error("Invalid durable maintenance supervisor handoff");
		this.#state = saved ?? normal();
	}
	#save() {
		this.store.saveMaintenanceState(this.#state);
	}
	status(): DrainStatus {
		return {
			mode: this.#state.mode,
			operationId: this.#state.operationId,
			startedAt: this.#state.startedAt,
			blockers: Object.keys(this.#state.participants).sort(),
		};
	}
	admit(_participant: string): DrainStatus {
		if (this.#state.mode !== "normal")
			throw new MutationWithheldError(this.#state.mode);
		return this.status();
	}
	track(identity: string, state: ParticipantState = "active"): void {
		if (!/^[a-z][a-z0-9:_./-]{0,255}$/i.test(identity))
			throw new Error("Invalid maintenance participant identity");
		this.#state.participants[identity] = state;
		this.#save();
	}
	settle(identity: string): void {
		delete this.#state.participants[identity];
		this.#save();
	}
	requestDrain(operationId: string): DrainStatus {
		if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(operationId))
			throw new Error("Invalid maintenance operation");
		if (this.#state.mode === "normal") {
			this.#state = {
				...this.#state,
				mode: "draining",
				operationId,
				startedAt: this.now(),
			};
			this.#save();
		} else if (this.#state.operationId !== operationId)
			throw new Error("Another maintenance operation owns the factory fence");
		return this.status();
	}
	freeze(operationId: string): FreezeStatus {
		this.requestDrain(operationId);
		if (Object.keys(this.#state.participants).length) return this.status();
		this.#state.mode = "frozen";
		this.#save();
		return this.status();
	}
	resume(operationId: string): void {
		if (
			this.#state.mode === "normal" ||
			this.#state.operationId !== operationId
		)
			throw new Error("Only the owning maintenance operation may resume");
		if (Object.keys(this.#state.participants).length)
			throw new Error(
				"Cannot resume while active or uncertain participants remain",
			);
		this.#state = normal();
		this.#save();
	}
	async mutate<T>(
		participant: string,
		operation: () => Promise<T> | T,
	): Promise<T> {
		this.admit(participant);
		const identity = `mutation:${participant}:${this.now()}`;
		this.track(identity);
		try {
			return await operation();
		} finally {
			this.settle(identity);
		}
	}
}

/** Apply a staged revision only through the durable frozen mutation boundary. */
export async function applyStagedServiceSettings(options: {
	store: FactoryStore;
	maintenance: FactoryMaintenance;
	operationId: string;
	validate: (config: Record<string, unknown>) => void | Promise<void>;
	healthCheck: () => boolean | Promise<boolean>;
}): Promise<void> {
	const manifest = options.store.settingsManifest();
	const change = manifest?.serviceChange;
	if (
		!manifest ||
		!change ||
		change.operationId !== options.operationId ||
		change.expectedActiveRevision !== manifest.activeRevision
	)
		throw new Error("Stale service settings manifest");
	const staged = options.store.settingsRevision(change.stagedRevision);
	if (!staged?.config || staged.result.operationId !== change.operationId)
		throw new Error("Invalid service settings manifest");
	const frozen = options.maintenance.freeze(options.operationId);
	if (frozen.mode !== "frozen")
		throw new Error("Service settings await active or uncertain participants");
	try {
		await options.validate(staged.config);
		if (!(await options.healthCheck()))
			throw new Error("Service health check failed");
		manifest.activeRevision = change.stagedRevision;
		delete manifest.serviceChange;
		options.store.saveSettingsManifest(manifest);
	} finally {
		options.maintenance.resume(options.operationId);
	}
}
