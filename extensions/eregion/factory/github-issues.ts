import type { SourceEvent } from "./contracts.js";
import type { VerifiedDelivery } from "./ingress.js";

export function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function displayText(value: unknown, max: number): string {
	return typeof value === "string"
		? value
				.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, (char) =>
					char === "\n" || char === "\t" ? char : " ",
				)
				.replace(
					/\b(?:Bearer\s+[\w.-]+|(?:gh[pousr]_|github_pat_|sk-)[\w-]+|https?:\/\/[^\s/@]+:[^\s/@]+@[^\s]+|(?:token|secret|password|api[_ -]?key)\s*[:=]\s*[^\s]+)\b/gi,
					"[redacted]",
				)
				.trim()
				.slice(0, max)
		: "";
}

export function normalizeGitHubIssue(
	delivery: VerifiedDelivery,
): SourceEvent | null {
	const { binding, providerEventId, event, payload } = delivery;
	if (
		binding.kind !== "github" ||
		event !== "issues" ||
		payload.action !== "opened"
	)
		return null;
	const { installationId, repositoryId, owner, repository, labels } =
		binding.github;
	const installation = object(payload.installation);
	const repo = object(payload.repository);
	const issue = object(payload.issue);
	const issueLabels = issue?.labels;
	if (
		!issue ||
		!Number.isSafeInteger(installation?.id) ||
		String(installation?.id) !== installationId ||
		!Number.isSafeInteger(repo?.id) ||
		String(repo?.id) !== repositoryId ||
		typeof repo?.full_name !== "string" ||
		repo.full_name.toLowerCase() !== `${owner}/${repository}` ||
		!Array.isArray(issueLabels) ||
		!labels.every((label) =>
			issueLabels.some((item) => object(item)?.name === label),
		) ||
		!Number.isSafeInteger(issue.id) ||
		(issue.id as number) < 1 ||
		!Number.isSafeInteger(issue.number) ||
		(issue.number as number) < 1
	)
		return null;
	const timestamp =
		typeof issue.created_at === "string" ? Date.parse(issue.created_at) : NaN;
	const title = displayText(issue.title, 256);
	if (!title || !Number.isSafeInteger(timestamp) || timestamp < 0) return null;
	return {
		binding,
		providerEventId,
		itemId: String(issue.id),
		eventClass: "issues.opened",
		timestamp,
		title,
		text: displayText(issue.body, 8192),
		url: `https://github.com/${owner}/${repository}/issues/${issue.number}`,
	};
}
