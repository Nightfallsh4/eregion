import { isDeepStrictEqual } from "node:util";
import type { AuthenticatedActor } from "./contracts.js";
import { record } from "./files.js";
import type { FactoryStore } from "./store.js";

export const DISPLAY_COPY_PATH =
	"extensions/eregion/factory/dashboard-display-copy.json";
export const SELF_FIX_RESOURCE = "self-fix:display-copy";
export const FIRST_MATE: Readonly<AuthenticatedActor> = Object.freeze({
	id: "first-mate",
	role: "first-mate",
});
export const isFirstMate = (actor: AuthenticatedActor) =>
	actor.id === FIRST_MATE.id && actor.role === FIRST_MATE.role;
export type QuickFixPolicy =
	| { enabled: false }
	| {
			enabled: true;
			category: "display-copy";
			projectId: string;
			installationId: string;
			maxStarts: number;
			maxInstalls: number;
	  };
export type QuickFixEligibility =
	| { eligible: true; category: "display-copy" }
	| { eligible: false; reason: string };

export function parseQuickFixPolicy(value: unknown): QuickFixPolicy {
	if (value === undefined) return { enabled: false };
	const body = record(value);
	if (body.enabled === false && Object.keys(body).length === 1)
		return { enabled: false };
	const {
		enabled,
		category,
		projectId,
		installationId,
		maxStarts,
		maxInstalls,
	} = body;
	if (
		enabled !== true ||
		category !== "display-copy" ||
		Object.keys(body).length !== 6 ||
		typeof projectId !== "string" ||
		!/^[a-zA-Z0-9_-]{1,100}$/.test(projectId) ||
		typeof installationId !== "string" ||
		!/^[a-zA-Z0-9_-]{1,100}$/.test(installationId)
	)
		throw new Error(
			"Quick-fix policy must name one enrolled installation and project for display copy",
		);
	if (
		typeof maxStarts !== "number" ||
		typeof maxInstalls !== "number" ||
		!Number.isSafeInteger(maxStarts) ||
		!Number.isSafeInteger(maxInstalls) ||
		maxStarts < 1 ||
		maxStarts > 10 ||
		maxInstalls < 1 ||
		maxInstalls > maxStarts
	)
		throw new Error(
			"Quick-fix budgets must be bounded to at most ten starts and no more installs than starts",
		);
	return {
		enabled,
		category,
		projectId,
		installationId,
		maxStarts,
		maxInstalls,
	};
}

export function quickFixPolicyAt(store: FactoryStore) {
	const revision = store.settingsManifest()?.activeRevision;
	const config =
		revision === undefined
			? undefined
			: store.settingsRevision(revision)?.config;
	const delegation = config?.delegation;
	return {
		revision,
		policy: parseQuickFixPolicy(delegation && record(delegation).quickFix),
	};
}

type PackagedFiles = ReadonlyMap<
	string,
	{ executable: boolean; bytes: Buffer }
>;
const keys = ["updatesHeading", "updatesEmpty", "updatesSuccess"] as const;
function plainLabels(
	file: { executable: boolean; bytes: Buffer } | undefined,
): Record<string, string> | undefined {
	if (!file || file.executable || file.bytes.length > 1024) return;
	try {
		const text = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(file.bytes);
		const body = record(JSON.parse(text));
		if (
			Object.keys(body).length !== keys.length ||
			!keys.every((key) => {
				const label = body[key];
				return (
					typeof label === "string" &&
					label.length <= 100 &&
					label === label.trim() &&
					/^[A-Za-z0-9][A-Za-z0-9 ',.!?-]*$/.test(label) &&
					!/[A-Za-z0-9]\.[A-Za-z0-9]/.test(label)
				);
			})
		)
			return;
		const normalized = Object.fromEntries(
			keys.map((key) => [key, body[key] as string]),
		);
		if (text !== `${JSON.stringify(normalized, null, 2)}\n`) return;
		return normalized;
	} catch {
		return;
	}
}

/** Compare the real bytes and file mode of every path, never the task's category or claimed diff. */
export function evaluateDisplayCopy(
	base: PackagedFiles,
	candidate: PackagedFiles,
): QuickFixEligibility {
	const changes = [...new Set([...base.keys(), ...candidate.keys()])].filter(
		(path) => !isDeepStrictEqual(base.get(path), candidate.get(path)),
	);
	if (changes.length !== 1 || changes[0] !== DISPLAY_COPY_PATH)
		return {
			eligible: false,
			reason: "Only the allowlisted display-copy file may change",
		};
	const before = plainLabels(base.get(DISPLAY_COPY_PATH)),
		after = plainLabels(candidate.get(DISPLAY_COPY_PATH));
	if (!before || !after || isDeepStrictEqual(before, after))
		return {
			eligible: false,
			reason:
				"Display copy must retain its key set, file mode and plain-text format",
		};
	return { eligible: true, category: "display-copy" };
}
