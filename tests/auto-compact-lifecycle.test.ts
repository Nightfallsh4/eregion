import { expect, test } from "bun:test";
import { runAutoCompactScenario } from "./fixtures/auto-compact-session.js";

const timeout = 15_000;

test(
	"compacts_after_all_tool_results_before_next_request",
	async () => {
		const result = await runAutoCompactScenario("success");
		expect(result.trace).toEqual([
			"tools-persisted",
			"compact-requested",
			"original-settled",
			"summary-started",
			"compaction-committed",
			"resume-sent",
			"continuation-started",
		]);
		expect(result.completedToolIds).toEqual(["call_one", "call_two"]);
		expect(result.customMessages).toEqual(["eregion-auto-compact-resume"]);
		expect(result.providerRequests).toEqual([
			"seed",
			"task",
			"summary",
			"continue",
		]);
		expect(result.continuationContext).toContain("fixture summary");
		expect(result.continuationContext).toContain("retained-call_one");
		expect(result.continuationContext).toContain("retained-call_two");
	},
	timeout,
);

test(
	"cancel_during_handoff_does_not_resume",
	async () => {
		const result = await runAutoCompactScenario("cancel-handoff");
		expect(result.trace).toContain("handoff-escape");
		expect(result.trace.indexOf("handoff-escape")).toBeLessThan(
			result.trace.indexOf("original-settled"),
		);
		expect(result.customMessages).toEqual([]);
		expect(result.providerRequests).not.toContain("continue");
	},
	timeout,
);

test(
	"cancel_summary_does_not_resume",
	async () => {
		const result = await runAutoCompactScenario("cancel-summary");
		expect(result.trace).toContain("summary-escape");
		expect(result.trace).toContain("compaction-failed");
		expect(result.trace).not.toContain("compaction-committed");
		expect(result.customMessages).toEqual([]);
	},
	timeout,
);

test(
	"failed_summary_does_not_resume",
	async () => {
		const result = await runAutoCompactScenario("failed-summary");
		expect(result.trace).toContain("compaction-failed");
		expect(result.trace).not.toContain("compaction-committed");
		expect(result.customMessages).toEqual([]);
	},
	timeout,
);

test(
	"queued_input_is_preserved_without_duplicate_resume",
	async () => {
		const result = await runAutoCompactScenario("queued-input");
		expect(result.providerRequests).toEqual([
			"seed",
			"task",
			"summary",
			"queued",
		]);
		expect(result.trace).toContain("compaction-committed");
		expect(result.customMessages).toEqual([]);
	},
	timeout,
);

test(
	"queued_input_during_handoff_is_not_stranded",
	async () => {
		const result = await runAutoCompactScenario("queued-handoff");
		expect(result.providerRequests).toEqual([
			"seed",
			"task",
			"summary",
			"queued",
		]);
		expect(result.customMessages).toEqual([]);
		expect(result.trace).toContain("handoff-input-buffered");
	},
	timeout,
);

test(
	"handoff_input_precedes_input_queued_during_summary",
	async () => {
		const result = await runAutoCompactScenario("mixed-input");
		const expected = [
			"fixture queued first",
			"fixture queued second",
			"fixture queued third",
			"fixture queued fourth",
		];
		expect(result.deliveredInputs).toEqual(expected);
		const persistedInputs = result.savedEntries.flatMap(({ message }) => {
			if (message?.role !== "user") return [];
			const content = message.content;
			const text =
				typeof content === "string"
					? content
					: content?.map((part) => part.text ?? "").join("");
			return text?.startsWith("fixture queued ") ? [text] : [];
		});
		expect(persistedInputs).toEqual(expected);
		expect(result.customMessages).toEqual([]);
	},
	timeout,
);

test(
	"native_reserve_overlap_only_commits_one_summary",
	async () => {
		const result = await runAutoCompactScenario("native-overlap");
		expect(result.providerRequests).toEqual([
			"seed",
			"task",
			"summary",
			"continue",
		]);
		expect(
			result.savedEntries.filter((entry) => entry.type === "compaction"),
		).toHaveLength(1);
		expect(result.trace).toContain("compaction-reason:threshold");
		expect(result.trace).not.toContain("compact-requested");
		expect(result.trace).not.toContain("compaction-failed");
		expect(result.customMessages).toEqual([]);
		expect(result.continuationContext).toContain("fixture summary");
	},
	timeout,
);

test(
	"a final answer does not initiate compaction",
	async () => {
		const result = await runAutoCompactScenario("final-answer");
		expect(result.providerRequests).toEqual(["seed", "task"]);
		expect(result.trace).not.toContain("compact-requested");
	},
	timeout,
);
