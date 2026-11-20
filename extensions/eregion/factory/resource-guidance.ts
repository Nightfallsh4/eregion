import { createHash } from "node:crypto";
import {
	FACTORY_PLANNER_GUIDANCE,
	type WorkerInvocation,
} from "./contracts.js";

export function validatePlannerGuidance(value: unknown): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		Buffer.byteLength(value) > 16 * 1024 ||
		[...value].some((char) => {
			const code = char.charCodeAt(0);
			return (
				(code < 32 && code !== 9 && code !== 10 && code !== 13) ||
				code === 127 ||
				char === "\ufffd"
			);
		})
	)
		throw new Error("Planner guidance must be bounded UTF-8 Markdown");
	return value;
}
export function guidanceDigest(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}
export function invocationGuidance(
	input: WorkerInvocation,
): string | undefined {
	const overlay = input.options.resourceOverlay;
	if (!overlay && input.resourceGuidance === undefined) return undefined;
	if (
		!overlay ||
		overlay.targetProjectId !== input.key.projectId ||
		overlay.resourceId !== FACTORY_PLANNER_GUIDANCE ||
		!/^[a-f0-9]{40}$/.test(overlay.revision) ||
		!["pbt-simple", "pbt-interactive"].includes(
			input.options.workflow ?? "pbt-interactive",
		)
	)
		throw new Error("Invalid project-scoped planner resource");
	const content = validatePlannerGuidance(input.resourceGuidance);
	if (guidanceDigest(content) !== overlay.digest)
		throw new Error("Planner guidance digest mismatch");
	return content;
}
