import type { SourceEvent } from "./contracts.js";
import { displayText } from "./github-issues.js";
import type { VerifiedDelivery } from "./ingress.js";

export function isProviderId(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9_.:@-]{1,128}$/.test(value);
}

export function normalizeSupportMessage(
	delivery: VerifiedDelivery,
): SourceEvent | null {
	const { binding, providerEventId, payload, signedAt } = delivery;
	const { messageId, threadId } = payload;
	const title = displayText(payload.subject, 256);
	if (
		binding.kind !== "support" ||
		signedAt === undefined ||
		!title ||
		!isProviderId(messageId) ||
		!isProviderId(threadId)
	)
		return null;
	return {
		binding,
		providerEventId,
		itemId: messageId,
		threadId,
		eventClass: "support.message",
		timestamp: signedAt,
		title,
		text: displayText(payload.text, 8192),
	};
}

export function normalizeMonitoringAlert(
	delivery: VerifiedDelivery,
): SourceEvent | null {
	const { binding, providerEventId, payload, signedAt } = delivery;
	const { incidentId, transition } = payload;
	const title = displayText(payload.title, 256);
	if (
		binding.kind !== "monitoring" ||
		signedAt === undefined ||
		!title ||
		!isProviderId(incidentId) ||
		typeof transition !== "string" ||
		!binding.monitoring.transitions.includes(transition)
	)
		return null;
	return {
		binding,
		providerEventId,
		itemId: incidentId,
		eventClass: `monitoring.${transition}`,
		timestamp: signedAt,
		title,
		text: displayText(payload.text, 8192),
	};
}
