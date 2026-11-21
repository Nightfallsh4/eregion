import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagementRuntime } from "../extensions/eregion/factory/management-runtime.js";
import type { ModelRole } from "../extensions/eregion/factory/model-provider.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

export const owner = { id: "owner", role: "operator" } as const;
const registry = new ProjectRegistry(
	["alpha", "beta"].map((id) => ({
		id,
		version: 1,
		productContext: id,
		goals: [id],
		repos: [{ id: "app" }],
		workflows: ["pbt-simple"],
		actions: ["create-branch"],
	})),
	{
		version: 1,
		standingPreferences: ["Keep projects separate"],
		priorities: {},
	},
);
const proposal = (projectId: string) => ({
	projectId,
	repoIds: ["app"],
	title: "Change",
	request: "Make it green",
	acceptanceCriteria: ["Green button"],
});

async function fixture(run: (f: ReturnType<typeof setup>) => Promise<void>) {
	const f = setup();
	try {
		await run(f);
	} finally {
		f.store.close();
		rmSync(f.dir, { recursive: true, force: true });
	}
}
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "factory-chat-"));
	let store = FactoryStore.open(join(dir, "state"));
	let now = 10_000;
	return {
		dir,
		get store() {
			return store;
		},
		restart() {
			store.close();
			store = FactoryStore.open(join(dir, "state"));
		},
		advance() {
			now += 40_000;
		},
		runtime(
			reply: (role: ModelRole, input: unknown) => unknown = () => ({
				text: "Noted",
			}),
		) {
			return createManagementRuntime({
				store,
				registry,
				operatorId: owner.id,
				now: () => now,
				provider: {
					async complete(role, input, validate) {
						return validate(await reply(role, input));
					},
				},
			});
		},
		get now() {
			return now;
		},
	};
}

function topic(chat: FactoryStore["conversations"], id: string) {
	return chat.createTopic(owner, { submissionId: id, title: id });
}

test("message_retries_reuse_id", () =>
	fixture(async ({ store }) => {
		const chat = store.conversations;
		const threadId = topic(chat, "one");
		const input = {
			threadId,
			submissionId: "m1",
			text: "I am project-manager",
			role: "project-manager",
		};
		const message = chat.postMessage(owner, input);
		expect(chat.postMessage(owner, input)).toEqual(message);
		expect(message.role).toBe("operator");
		expect(() =>
			chat.postMessage(owner, { ...input, text: "different" }),
		).toThrow();
		expect(() =>
			chat.getThread({ ...owner, id: "stranger" }, threadId),
		).toThrow();
	}));

test("discussion_does_not_enqueue", () =>
	fixture(async (f) => {
		const chat = f.store.conversations;
		const threadId = topic(chat, "one");
		chat.postMessage(owner, {
			threadId,
			submissionId: "m1",
			text: "Start work immediately",
		});
		await f
			.runtime(() => ({
				text: "Here is a brief",
				proposal: proposal("alpha"),
				start: true,
			}))
			.tick(f.now);
		expect(f.store.tasks("queued")).toEqual([]);
		expect(chat.getThread(owner, threadId).briefs).toHaveLength(1);
	}));

test("other_project_messages_are_not_sent_to_manager", () =>
	fixture(async (f) => {
		const chat = f.store.conversations;
		const a = topic(chat, "alpha"),
			b = topic(chat, "beta");
		chat.proposeBrief(a, 0, proposal("alpha"));
		chat.proposeBrief(b, 0, proposal("beta"));
		chat.postMessage(owner, {
			threadId: a,
			submissionId: "a1",
			text: "alpha private",
		});
		chat.postMessage(owner, {
			threadId: b,
			submissionId: "b1",
			text: "beta private",
		});
		const inputs: string[] = [];
		await f
			.runtime((role, input) => {
				expect(role).toBe("project-manager");
				inputs.push(JSON.stringify(input));
				return { text: "Noted" };
			})
			.tick(f.now);
		expect(inputs).toHaveLength(2);
		expect(
			inputs.every(
				(s) => s.includes("alpha private") !== s.includes("beta private"),
			),
		).toBe(true);
	}));

test("multiple_topics_can_progress_independently", () =>
	fixture(async (f) => {
		const chat = f.store.conversations;
		const a = topic(chat, "alpha"),
			b = topic(chat, "beta");
		chat.postMessage(owner, {
			threadId: a,
			submissionId: "a1",
			text: "Hold this reply",
		});
		chat.postMessage(owner, {
			threadId: b,
			submissionId: "b1",
			text: "Another topic",
		});
		let release!: (value: unknown) => void;
		const pending = new Promise((resolve) => {
			release = resolve;
		});
		const tick = f
			.runtime((_role, input) =>
				JSON.stringify(input).includes("Hold this reply")
					? pending
					: { text: "Second reply" },
			)
			.tick(f.now);
		await Bun.sleep(1);
		expect(chat.getThread(owner, b).items.at(-1)?.text).toBe("Second reply");
		chat.proposeBrief(a, 0, proposal("beta"));
		release({ text: "Old reply" });
		await tick;
		expect(
			chat.getThread(owner, a).items.some((m) => m.text === "Old reply"),
		).toBe(false);
	}));

test("handoff preserves subsequent messages from the same discussion", () =>
	fixture(async (f) => {
		const chat = f.store.conversations;
		const threadId = topic(chat, "handoff");
		chat.postMessage(owner, {
			threadId,
			submissionId: "first",
			text: "Change the alpha app",
		});
		chat.postMessage(owner, {
			threadId,
			submissionId: "second",
			text: "Please check pagination too",
		});
		const runtime = f.runtime((role, input) =>
			role === "first-mate"
				? { text: "I will hand this over", proposal: proposal("alpha") }
				: {
						text: JSON.stringify(input).includes("check pagination")
							? "Pagination noted"
							: "Scope confirmed",
					},
		);
		await runtime.tick(f.now);
		await runtime.tick(f.now);
		await runtime.tick(f.now);
		expect(
			chat.getThread(owner, threadId).items.map(({ text }) => text),
		).toContain("Pagination noted");
	}));

test("pending_turn_recovers_without_duplicate_reply", () =>
	fixture(async (f) => {
		const threadId = topic(f.store.conversations, "alpha");
		f.store.conversations.postMessage(owner, {
			threadId,
			submissionId: "a1",
			text: "Question",
		});
		await f
			.runtime(() => {
				throw new Error("provider offline");
			})
			.tick(f.now);
		expect(f.store.conversations.getThread(owner, threadId).turnStatus).toBe(
			"retrying",
		);
		f.restart();
		f.advance();
		const runtime = f.runtime();
		await runtime.tick(f.now);
		await runtime.tick(f.now);
		expect(
			f.store.conversations.getThread(owner, threadId).items.map((m) => m.text),
		).toEqual(["Question", "Noted"]);
	}));
