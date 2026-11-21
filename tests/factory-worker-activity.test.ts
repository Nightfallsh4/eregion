import { expect, test } from "bun:test";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import {
	appendWorkerActivity,
	ingestWorkerActivity,
} from "../extensions/eregion/factory/worker-activity.js";

function fixture(run: (f: ReturnType<typeof setup>) => void) {
	const f = setup();
	try {
		run(f);
	} finally {
		f.store.close();
		rmSync(f.dir, { recursive: true, force: true });
	}
}
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "activity-"));
	const state = join(dir, "state");
	let store = FactoryStore.open(state);
	const key = {
		projectId: "alpha",
		repoId: "web",
		taskId: "task",
		jobId: "fixture",
	};
	const job = store.submitJob(
		key,
		"Fixture",
		{
			request: "test",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1000,
			},
		},
		"fixture",
		Date.now(),
	);
	const lease = store.reserveJob(job.key, Date.now())!;
	const path = join(state, "jobs", lease.key.jobId, String(lease.version));
	mkdirSync(path, { recursive: true, mode: 0o700 });
	return {
		dir,
		path,
		lease,
		get store() {
			return store;
		},
		restart() {
			store.close();
			store = FactoryStore.open(state);
		},
		append(event: Parameters<typeof appendWorkerActivity>[1]) {
			appendWorkerActivity(path, event);
		},
		ingest() {
			return ingestWorkerActivity(store, lease.key, lease.version, {
				secrets: ["secret-sentinel-fixture"],
			});
		},
		items() {
			return store
				.taskActivity("alpha", "task", undefined, 0, 50)
				.filter((e) => e.type.startsWith("workflow."));
		},
	};
}
const build = {
	agent: "builder",
	phase: "build-1",
	kind: "started",
	message: "Builder started",
	timestamp: 100,
} as const;
test("workflow_progress_arrives_before_worker_exit", () =>
	fixture((f) => {
		f.append(build);
		f.append({
			...build,
			agent: "reviewer",
			phase: "review-1",
			kind: "assistant",
			message: "Reviewed the patch",
		});
		expect(f.ingest().imported).toBe(2);
		expect(f.store.getJob(f.lease.key)?.state).toBe("running");
		expect(f.items().map((x) => x.activity?.role)).toEqual([
			"builder",
			"reviewer",
		]);
		expect(f.store.taskActivity("beta", "task", undefined, 0, 50)).toEqual([]);
	}));
test("attempt_restart_keeps_identity_without_duplicate_rows", () =>
	fixture((f) => {
		f.append(build);
		expect(f.ingest().imported).toBe(1);
		f.restart();
		f.append({
			...build,
			agent: "quality",
			phase: "build quality",
			kind: "completed",
		});
		expect(f.ingest().imported).toBe(1);
		expect(f.ingest().imported).toBe(0);
		expect(f.items().map(({ activity }) => activity?.sequence)).toEqual([1, 2]);
		expect(
			f.items().every(({ activity }) => activity?.attempt === f.lease.version),
		).toBe(true);
	}));
test("truncated_or_replaced_stream_does_not_escape_or_replay", () =>
	fixture((f) => {
		f.append(build);
		f.ingest();
		const path = join(f.path, "live-activity.jsonl");
		const target = join(f.dir, "outside");
		renameSync(path, target);
		symlinkSync(target, path);
		expect(f.ingest().truncated).toBe(true);
		expect(f.ingest().imported).toBe(0);
		rmSync(path);
		f.append(build);
		expect(f.ingest().imported).toBe(0);
		expect(f.items().map((item) => item.type)).toEqual([
			"workflow.started",
			"workflow.truncated",
		]);
	}));
test("structured handoff output projects only its visible summary", () =>
	fixture((f) => {
		f.append({
			...build,
			kind: "assistant",
			message: JSON.stringify({
				phase: "build",
				summary: "Builder finished",
				toolArguments: { command: "unseen args" },
				analysis: "unseen reasoning",
			}),
		});
		f.ingest();
		expect(f.items().at(-1)?.activity?.text).toBe("Builder finished");
	}));

test("assistant_reasoning_tool_args_and_secret_sentinel_never_enter_activity", () =>
	fixture((f) => {
		f.append({
			...build,
			kind: "tool-start",
			message: "unseen tool args",
			details: "unseen tool args",
		});
		f.append({
			...build,
			kind: "assistant",
			message: "Visible token=secret-sentinel-fixture",
			details: "unseen private reasoning",
		});
		appendFileSync(
			join(f.path, "live-activity.jsonl"),
			'{"sequence":2,"text":"partial"',
		);
		expect(f.ingest().imported).toBe(1);
		const serialized = JSON.stringify(f.items());
		expect(serialized).toContain("Visible");
		expect(serialized).not.toMatch(/unseen|secret-sentinel|partial/);
		writeFileSync(join(f.path, "live-activity.jsonl"), "\n");
		expect(f.ingest().truncated).toBe(true);
	}));
