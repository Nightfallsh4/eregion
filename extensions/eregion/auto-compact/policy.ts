export interface AutoCompactPreferences {
	enabled: boolean;
	thresholdPercent: number;
}

export const DEFAULT_PREFERENCES: Readonly<AutoCompactPreferences> =
	Object.freeze({ enabled: true, thresholdPercent: 60 });

export function validThreshold(value: unknown): value is number {
	return (
		typeof value === "number" &&
		value > 0 &&
		value < 100 &&
		Number.isInteger(value * 10)
	);
}

export function parseThresholdInput(text: string): number | undefined {
	const trimmed = text.trim();
	if (!/^\d+(?:\.\d)?$/.test(trimmed)) return undefined;
	const value = Number(trimmed);
	return validThreshold(value) ? value : undefined;
}

export function crossedThreshold(
	tokens: number | null | undefined,
	window: number,
	percent: number,
): boolean {
	if (
		tokens == null ||
		!Number.isFinite(tokens) ||
		tokens < 0 ||
		!Number.isSafeInteger(window) ||
		window <= 0 ||
		!validThreshold(percent)
	)
		return false;
	if (Number.isSafeInteger(tokens))
		return BigInt(tokens) * 1000n > BigInt(window) * BigInt(percent * 10);
	return tokens > window * (percent / 100);
}
