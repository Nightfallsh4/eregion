import { getApiProvider, streamSimple } from "@mariozechner/pi-ai";
import type { Api, Model } from "@mariozechner/pi-ai";
import type { ModelRegistry } from "@mariozechner/pi-coding-agent";
type ResolvedRequestAuth = Extract<
	Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>,
	{ ok: true }
>;
import {
	parsePiModel,
	PiBrokerError,
	type PiProviderBackend,
} from "./pi-broker-protocol.js";

export const FACTORY_PI_VERSION = "0.73.1";
const MAX_OUTPUT_TOKENS = 8192;
export type PiAuthMode = "stored" | "oauth" | "api-key" | "pi-config";

/** Only run in the trusted broker process. Inventory does not resolve request auth. */
export function createPiProviderBackend(
	registry: ModelRegistry,
	authModes: ReadonlyMap<string, PiAuthMode> = new Map(),
): PiProviderBackend {
	const authorizing = new Map<string, Promise<ResolvedRequestAuth>>();
	const storedKeys = new Map<string, Promise<string | undefined>>();
	const rejected = new Set<string>();
	const key = (model: Model<Api>) => `${model.provider}/${model.id}`;
	const storage = registry.authStorage;
	const storedType = (provider: string) => storage.get(provider)?.type;
	const mode = (provider: string) => authModes.get(provider) ?? "stored";
	const configured = (model: Model<Api>) => {
		const type = storedType(model.provider);
		switch (mode(model.provider)) {
			case "oauth":
				return type === "oauth";
			case "api-key":
				return type === "api_key";
			case "stored":
				return type === "oauth" || type === "api_key";
			case "pi-config":
				return !type && registry.hasConfiguredAuth(model);
		}
	};
	const safeModel = (model: Model<Api>) => {
		try {
			const parsed = parsePiModel(key(model));
			return parsed.provider === model.provider && parsed.model === model.id;
		} catch {
			return false;
		}
	};
	const supported = (model: Model<Api>) =>
		safeModel(model) && Boolean(getApiProvider(model.api));
	function storedKey(provider: string) {
		const pending = storedKeys.get(provider);
		if (pending) return pending;
		const request = storage
			.getApiKey(provider, { includeFallback: false })
			.finally(() => storedKeys.delete(provider));
		storedKeys.set(provider, request);
		return request;
	}
	async function resolve(model: Model<Api>) {
		try {
			if (!configured(model)) throw new PiBrokerError("not-authenticated");
			// A failed or removed login must never turn into an environment or
			// models.json key. Keep Pi's header resolution, but verify its key.
			const requiresStored = mode(model.provider) !== "pi-config";
			const expected = requiresStored
				? await storedKey(model.provider)
				: undefined;
			if (requiresStored && !expected)
				throw new PiBrokerError("not-authenticated");
			const auth = await registry.getApiKeyAndHeaders(model);
			if (
				!auth.ok ||
				!auth.apiKey ||
				!configured(model) ||
				(requiresStored && auth.apiKey !== expected)
			)
				throw new PiBrokerError("not-authenticated");
			rejected.delete(key(model));
			return auth;
		} catch {
			rejected.add(key(model));
			throw new PiBrokerError("not-authenticated");
		} finally {
			// Pi may retain raw refresh diagnostics containing provider payloads.
			storage.drainErrors();
		}
	}
	async function authenticate(model: Model<Api>) {
		const id = key(model);
		const prior = authorizing.get(id);
		if (prior) return prior;
		const pending = resolve(model).finally(() => authorizing.delete(id));
		authorizing.set(id, pending);
		return pending;
	}
	const stream: PiProviderBackend["stream"] = async function* (
		binding,
		context,
		options,
	) {
		const model = registry.find(binding.provider, binding.model);
		if (!model || registry.getError())
			throw new PiBrokerError("model-unavailable");
		if (!supported(model)) throw new PiBrokerError("unsupported");
		const maxTokens = Math.min(
			MAX_OUTPUT_TOKENS,
			model.maxTokens,
			options?.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
		);
		if (binding.budgetRevision) {
			if (mode(model.provider) === "pi-config")
				throw new PiBrokerError("not-authenticated");
			const rates = Object.values(model.cost);
			if (rates.some((rate) => !Number.isFinite(rate) || rate < 0))
				throw new PiBrokerError("unsupported");
			if (rates.some((rate) => rate > 0)) {
				if (options?.remainingReportedCost === undefined)
					throw new PiBrokerError("budget-required");
				// Reserve against the entire advertised context window. Estimate against
				// Pi's prices only: this is not a provider invoice or a billing guarantee.
				const maximum =
					(model.contextWindow *
						(model.cost.input + model.cost.cacheRead + model.cost.cacheWrite) +
						maxTokens * model.cost.output) /
					1_000_000;
				if (
					!Number.isFinite(maximum) ||
					maximum > options.remainingReportedCost
				)
					throw new PiBrokerError("budget-exhausted");
			}
		}
		options?.signal?.throwIfAborted();
		const auth = await authenticate(model);
		options?.signal?.throwIfAborted();
		try {
			const events = streamSimple(model, context, {
				...options,
				apiKey: auth.apiKey,
				headers: auth.headers,
				maxTokens,
				maxRetries: 0,
				cacheRetention: "none",
			});
			for await (const event of events) {
				options?.signal?.throwIfAborted();
				if (event.type === "error")
					throw new PiBrokerError("provider-rejected");
				// Raw diagnostics can contain provider response data. Native content,
				// tool calls, signatures, usage and stop reasons remain intact.
				if (event.type === "done") {
					const {
						diagnostics: _,
						errorMessage: _error,
						...message
					} = event.message;
					yield { ...event, message };
				} else {
					const {
						diagnostics: _,
						errorMessage: _error,
						...partial
					} = event.partial;
					yield { ...event, partial };
				}
			}
		} catch (error) {
			options?.signal?.throwIfAborted();
			if (error instanceof PiBrokerError) throw error;
			throw new PiBrokerError("provider-rejected");
		}
	};
	return {
		async listFactoryPiModels() {
			if (registry.getError()) throw new PiBrokerError("model-unavailable");
			return registry
				.getAll()
				.filter(safeModel)
				.map((model) => {
					const reason = !supported(model)
						? ("unsupported" as const)
						: rejected.has(key(model)) || !configured(model)
							? ("not-authenticated" as const)
							: undefined;
					return {
						provider: model.provider,
						id: model.id,
						available: !reason,
						...(mode(model.provider) === "pi-config"
							? { hostedEligible: false as const }
							: {}),
						...(Object.values(model.cost).some((cost) => cost > 0)
							? { reportsCost: true as const }
							: {}),
						...(reason ? { reason } : {}),
					};
				});
		},
		stream,
	};
}
