import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// A deterministic worker substitute, built only into the labelled fixture image.
const { invocation, version } = JSON.parse(
	readFileSync("/factory-job/invocation.json", "utf8"),
);
const { key, runId, options, response } = invocation;
let sequence = 0;
function activity(event) {
	appendFileSync(
		"/factory-job/live-activity.jsonl",
		`${JSON.stringify({ sequence: ++sequence, ...event })}\n`,
		{ mode: 0o600 },
	);
}
if (options.request.startsWith("Barrier:")) {
	activity({ role: "builder", stage: "build-1", kind: "started" });
	activity({
		role: "builder",
		stage: "build-1",
		kind: "assistant",
		text: "Fixture worker reached the barrier",
	});
	if (key.repoId !== "front") {
		const deadline = Date.now() + 55_000;
		while (!existsSync("/factory-job/fixture-release")) {
			if (Date.now() >= deadline) throw new Error("Fixture barrier timed out");
			await delay(100);
		}
	}
	activity({ role: "builder", stage: "build-1", kind: "completed" });
}
if (options.request.startsWith("Pause:") && !response) {
	const state = join(process.cwd(), "acache/workflow-runs", runId);
	mkdirSync(state, { recursive: true });
	writeFileSync(
		join(state, "state.json"),
		JSON.stringify({
			runId,
			workflowId: options.workflow,
			status: "awaiting-clarification",
			phase: "plan",
			factory: {
				key,
				version,
				checkpoint: {
					id: "delivery",
					questions: [
						{
							id: "colour",
							text: "Which colour?",
							options: ["green", "blue"],
							allowFreeform: false,
						},
					],
				},
			},
		}),
	);
	process.exit(0);
}
let outcome = { status: "completed" };
if (options.request.startsWith("Fail:")) outcome = { status: "failed" };
else if (options.request.startsWith("Pause:")) {
	if (
		response?.checkpointId !== "delivery" ||
		response?.answers?.colour !== "blue"
	)
		outcome = { status: "failed" };
	else if (options.request.startsWith("Pause: chat"))
		writeFileSync("contract.txt", "compatible\n");
} else if (options.request.startsWith("Fixture guidance:")) {
	const expected = options.request.slice("Fixture guidance:".length).trim();
	if (!(invocation.resourceGuidance ?? "").includes(expected))
		outcome = { status: "failed" };
} else if (options.request.startsWith("Fixture no guidance")) {
	if (invocation.resourceGuidance) outcome = { status: "failed" };
} else if (
	options.request.startsWith(
		"Implement approved change to prompts/factory-planner-guidance.md.",
	)
) {
	writeFileSync(
		"prompts/factory-planner-guidance.md",
		"# Candidate planner guidance\nFixture candidate phrase\n",
	);
} else if (options.request.startsWith("Edit guidance:")) {
	writeFileSync(
		"prompts/factory-planner-guidance.md",
		`${options.request.slice("Edit guidance:".length).trim()}\n`,
	);
} else {
	writeFileSync(
		"contract.txt",
		`${options.request.startsWith("Break:") && key.repoId === "front" ? "unexpected" : "compatible"}\n`,
	);
}
for (const name of options.qualityProfile.required) {
	const result = spawnSync(
		"/bin/sh",
		["-c", options.qualityProfile.commands[name]],
		{ timeout: options.qualityProfile.timeoutMs },
	);
	if (result.status !== 0) outcome = { status: "failed" };
}
writeFileSync(
	"/factory-job/result.json",
	JSON.stringify({ key, runId, version, outcome }),
);
