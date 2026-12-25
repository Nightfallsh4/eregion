import { expect, test } from "bun:test";
import {
	decideRecovery,
	quotaError,
	quotaCapacity,
} from "../extensions/eregion/global/subscription-recovery.js";

const primary = { state: "exhausted", until: 2000 } as const;
const secondary = { state: "ready" } as const;
test("failover and recovery choose the first eligible subscription, primary on ties", () => {
	const common = { primary: "openai", autoSwitch: true } as const;
	expect(
		decideRecovery({ ...common, openai: primary, claude: secondary }),
	).toEqual({ kind: "select", subscription: "claude" });
	expect(
		decideRecovery({
			...common,
			openai: primary,
			claude: { state: "exhausted", until: 1000 },
		}),
	).toEqual({ kind: "wait", until: 1000 });
	expect(
		decideRecovery({ ...common, openai: secondary, claude: secondary }),
	).toEqual({ kind: "select", subscription: "openai" });
	expect(
		decideRecovery({
			...common,
			openai: primary,
			claude: secondary,
			autoSwitch: false,
		}),
	).toEqual({ kind: "wait", until: 2000 });
	expect(
		decideRecovery({
			...common,
			openai: primary,
			claude: { state: "unavailable" },
		}),
	).toEqual({ kind: "wait", until: 2000 });
});

test("generic 429s and expired observations are not quota proof", () => {
	expect(quotaError("openai-codex", "429 Too Many Requests")).toBe(false);
	expect(
		quotaError(
			"openai",
			"ChatGPT user has reached their Subscription Sharing usage limit",
		),
	).toBe(true);
	expect(
		quotaError("anthropic", "rate_limit_error: requests per minute exceeded"),
	).toBe(false);
	expect(
		quotaCapacity(
			[
				{ id: "five_hour", label: "5h", remainingPercent: 0, resetAt: 1000 },
				{
					id: "seven_day",
					label: "Weekly",
					remainingPercent: 35,
					resetAt: 3000,
				},
			],
			1500,
		),
	).toEqual({ state: "unknown" });
});
