import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	crossedThreshold,
	parseThresholdInput,
} from "../extensions/eregion/auto-compact/policy.js";
import {
	loadPreferences,
	savePreferences,
} from "../extensions/eregion/auto-compact/settings.js";
import { getContinuationCoordinator } from "../extensions/eregion/global/continuation-coordinator.js";
import { missingGlobalExtensionNames } from "../extensions/eregion/resources.js";
import { runAutoCompactScenario } from "./fixtures/auto-compact-session.js";

test("compaction uses a strict percentage of the current model window", () => {
	expect(crossedThreshold(120_000, 200_000, 60)).toBe(false);
	expect(crossedThreshold(120_001, 200_000, 60)).toBe(true);
	expect(crossedThreshold(140_001, 200_000, 70)).toBe(true);
	expect(crossedThreshold(120_001, 1_000_000, 60)).toBe(false);
	expect(crossedThreshold(null, 100_000, 60)).toBe(false);
	expect(crossedThreshold(65_000, 0, 60)).toBe(false);
	expect(parseThresholdInput(" 60.5 ")).toBe(60.5);
	for (const invalid of ["0", "100", "60.55", "6e1", "", "NaN"])
		expect(parseThresholdInput(invalid)).toBeUndefined();
});

test("configuration is saved explicitly and conflicting revisions do not overwrite", () => {
	const dir = mkdtempSync(join(tmpdir(), "eregion-compact-settings-"));
	try {
		const file = join(dir, "eregion-auto-compact.json");
		const initial = loadPreferences(dir);
		expect(initial.preferences).toEqual({
			enabled: true,
			thresholdPercent: 60,
		});
		expect(() => readFileSync(file)).toThrow();
		const settings = { enabled: false, thresholdPercent: 70.5 };
		expect(savePreferences(dir, settings, initial.revision).kind).toBe("saved");
		expect(loadPreferences(dir).preferences).toEqual(settings);
		expect(
			savePreferences(
				dir,
				{ enabled: true, thresholdPercent: 60 },
				initial.revision,
			).kind,
		).toBe("conflict");
		writeFileSync(file, "not json");
		expect(loadPreferences(dir).warning).toBeDefined();
		expect(readFileSync(file, "utf8")).toBe("not json");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("preferences refuse to follow a destination symlink", () => {
	const dir = mkdtempSync(join(tmpdir(), "eregion-compact-symlink-"));
	try {
		const target = join(dir, "settings.json");
		writeFileSync(target, "preserve");
		symlinkSync(target, join(dir, "eregion-auto-compact.json"));
		expect(loadPreferences(dir).warning).toBeDefined();
		expect(
			savePreferences(dir, { enabled: false, thresholdPercent: 75 }, null).kind,
		).toBe("error");
		expect(readFileSync(target, "utf8")).toBe("preserve");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("quota and compaction share one continuation owner without stale release", () => {
	const runtime = {} as ExtensionAPI;
	const coordinator = getContinuationCoordinator(runtime);
	const compact = coordinator.claim("auto-compact");
	expect(compact).toBeDefined();
	if (!compact) throw new Error("expected compaction lease");
	const quota = getContinuationCoordinator(runtime).claim("openai-quota");
	expect(quota).toBeDefined();
	if (!quota) throw new Error("expected quota lease");
	expect(coordinator.isCurrent(compact)).toBe(false);
	coordinator.release(compact);
	expect(coordinator.isCurrent(quota)).toBe(true);
	expect(coordinator.claim("auto-compact")).toBeUndefined();
});

test("registered production extension compacts using stock Pi and resumes once", async () => {
	const result = await runAutoCompactScenario("success", { production: true });
	expect(result.providerRequests).toEqual([
		"seed",
		"task",
		"summary",
		"continue",
	]);
	expect(result.customMessages).toEqual(["eregion-auto-compact-resume"]);
	expect(result.continuationContext).toContain("fixture summary");
}, 15_000);

test("OpenAI Responses compacts above a saved 50 percent before the next request", async () => {
	const result = await runAutoCompactScenario("success", {
		production: true,
		threshold: 50,
		transport: "openai-responses",
	});
	expect(result.providerRequests).toEqual([
		"seed",
		"task",
		"summary",
		"continue",
	]);
	expect(result.customMessages).toEqual(["eregion-auto-compact-resume"]);
	expect(result.continuationContext).toContain("fixture summary");
	expect(result.continuationContext).toContain("retained-call_one");
	expect(result.continuationContext).toContain("retained-call_two");
}, 15_000);

test("OpenAI Responses Escape during compaction does not resume", async () => {
	const result = await runAutoCompactScenario("cancel-summary", {
		production: true,
		threshold: 50,
		transport: "openai-responses",
	});
	expect(result.trace).toContain("summary-escape");
	expect(result.trace).not.toContain("compaction-committed");
	expect(result.providerRequests).toEqual(["seed", "task", "summary"]);
	expect(result.customMessages).toEqual([]);
}, 15_000);

test("OpenAI Responses leaves native threshold compaction in charge", async () => {
	const result = await runAutoCompactScenario("native-overlap", {
		production: true,
		threshold: 50,
		transport: "openai-responses",
	});
	expect(result.trace).toContain("compaction-reason:threshold");
	expect(result.trace).not.toContain("compact-requested");
	expect(result.providerRequests).toEqual([
		"seed",
		"task",
		"summary",
		"continue",
	]);
	expect(result.customMessages).toEqual([]);
}, 15_000);

test("configured 70 percent does not compact at 65 percent", async () => {
	const result = await runAutoCompactScenario("below-threshold", {
		production: true,
		threshold: 70,
	});
	expect(result.providerRequests).toEqual(["seed", "task", "continue"]);
	expect(result.customMessages).toEqual([]);
}, 15_000);

test("the stock CLI settings panel edits the threshold without saving", async () => {
	const result = await runAutoCompactScenario("below-threshold", {
		production: true,
		editThreshold: 70,
	});
	expect(result.providerRequests).toEqual(["seed", "task", "continue"]);
	expect(result.customMessages).toEqual([]);
}, 15_000);

test("production hands off to native compaction when Pi wins", async () => {
	const result = await runAutoCompactScenario("native-overlap", {
		production: true,
	});
	expect(result.providerRequests).toEqual([
		"seed",
		"task",
		"summary",
		"continue",
	]);
	expect(result.trace).toContain("compaction-reason:threshold");
	expect(result.trace).not.toContain("compact-requested");
	expect(result.customMessages).toEqual([]);
}, 15_000);

test("production does not replay a continuation after summary Escape", async () => {
	const result = await runAutoCompactScenario("cancel-summary", {
		production: true,
	});
	expect(result.trace).toContain("summary-escape");
	expect(result.trace).toContain("compaction-failed");
	expect(result.providerRequests).toEqual(["seed", "task", "summary"]);
	expect(result.customMessages).toEqual([]);
}, 15_000);

test("production never starts a continuation after a failed summary", async () => {
	const result = await runAutoCompactScenario("failed-summary", {
		production: true,
	});
	expect(result.trace).toContain("compaction-failed");
	expect(result.trace).not.toContain("compaction-committed");
	expect(result.providerRequests).toEqual(["seed", "task", "summary"]);
	expect(result.customMessages).toEqual([]);
}, 15_000);

test("production delivers mixed handoff and compaction input in order", async () => {
	const result = await runAutoCompactScenario("mixed-input", {
		production: true,
	});
	expect(result.deliveredInputs).toEqual([
		"fixture queued first",
		"fixture queued second",
		"fixture queued third",
		"fixture queued fourth",
	]);
	expect(result.customMessages).toEqual([]);
}, 15_000);

test("project-local extension overrides the bundled command", () => {
	const dir = mkdtempSync(join(tmpdir(), "eregion-compact-override-"));
	try {
		expect(missingGlobalExtensionNames(dir)).toContain("eregion-auto-compact");
		const extension = join(dir, ".pi", "extensions", "eregion-auto-compact");
		mkdirSync(extension, { recursive: true });
		writeFileSync(join(extension, "index.ts"), "export default () => {};");
		expect(missingGlobalExtensionNames(dir)).not.toContain(
			"eregion-auto-compact",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
