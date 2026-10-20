import { parseJsonCandidates } from "./handoffs.js";
import type { GetDocsRequest, PhaseHandoff } from "./types.js";

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Convert a dependency label to the one directory the Get-Docs agent may edit. */
export function normaliseLibraryName(library: string): string {
	const slug = library
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "library";
}

/** Parse the final structured request emitted by a paused Planner or Builder. */
export function parseGetDocsRequest(output: string, requesterPhase: "plan" | "build"): GetDocsRequest | null {
	for (const candidate of parseJsonCandidates(output)) {
		if (!candidate || typeof candidate !== "object") continue;
		const value = candidate as Record<string, unknown>;
		if (value.type !== "get_docs_request" || value.phase !== requesterPhase) continue;
		if (!["requestId", "library", "topic", "problem", "why"].every((key) => nonEmpty(value[key]))) continue;
		if (value.knownVersion !== undefined && !nonEmpty(value.knownVersion)) continue;
		return {
			type: "get_docs_request",
			phase: requesterPhase,
			requesterPhase,
			requestId: value.requestId.trim(),
			library: value.library.trim(),
			topic: value.topic.trim(),
			problem: value.problem.trim(),
			why: value.why.trim(),
			...(typeof value.knownVersion === "string" ? { knownVersion: value.knownVersion.trim() } : {}),
		};
	}
	return null;
}

/** Verify that a completed Get-Docs handoff unblocks exactly the request that made it. */
export function validateGetDocsHandoff(handoff: PhaseHandoff, request: GetDocsRequest): void {
	if (handoff.phase !== "get-docs") throw new Error("Get-Docs handoff must declare phase=get-docs");
	if (handoff.status !== "pass") throw new Error("Get-Docs handoff must declare status=pass");
	if (handoff.requestId !== request.requestId) throw new Error("Get-Docs handoff requestId does not match the active request");
	if (handoff.requesterPhase !== request.requesterPhase) throw new Error("Get-Docs handoff requesterPhase does not match the active request");
	if (handoff.library !== request.library) throw new Error("Get-Docs handoff library does not match the active request");
	if (handoff.topic !== request.topic) throw new Error("Get-Docs handoff topic does not match the active request");
	const root = `docs/${normaliseLibraryName(request.library)}/`;
	if (!handoff.artifacts.length || handoff.artifacts.some((artifact) => !artifact.path.startsWith(root) || artifact.path.includes(".."))) {
		throw new Error(`Get-Docs handoff must include artifacts only under ${root}`);
	}
}
