import { stripVTControlCharacters } from "node:util";

/** Use at admission, not just HTML rendering: private display records can be exported. */
export function displayText(
	value: string,
	secrets: readonly string[] = [],
): string {
	for (const secret of secrets)
		if (secret) value = value.replaceAll(secret, "[redacted]");
	return (
		stripVTControlCharacters(value)
			.replace(
				/<(think(?:ing)?|analysis)(?:\s[^>]*)?>[\s\S]*?(?:<\/\1\s*>|$)/gi,
				"",
			)
			.replace(
				/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g,
				"[redacted private key]",
			)
			.replace(
				/\b(?:github_pat_|gh[pousr]_|sk-(?:proj-)?|AKIA)[\w-]{8,}\b/g,
				"[redacted]",
			)
			.replace(/\bBearer\s+[\w.+/=-]+/gi, "Bearer [redacted]")
			.replace(
				/\b([\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|eregion_session)[\w-]*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi,
				"$1[redacted]",
			)
			// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are deliberately stripped from display records.
			.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
	);
}
