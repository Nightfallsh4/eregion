import { expect, test } from "bun:test";
import type { DecisionRequest } from "../extensions/eregion/factory/contracts.js";
import { createDashboardHandler } from "../extensions/eregion/factory/dashboard.js";

const origin = "http://127.0.0.1:4318";
async function signedHandler() {
	const expiresAt = Date.now() + 60_000;
	const base = {
		requester: { id: "coordinator", role: "coordinator" },
		assignee: "owner",
		reason: "Review the exact operation",
		expiresAt,
		status: "pending",
		version: 2,
	} as const;
	const decisions: DecisionRequest[] = [
		{
			...base,
			requestId: "other",
			assignee: "not-owner",
			kind: "permission",
			payload: { operation: "add_one_retry", scope: { jobId: "job-1" } },
			scope: { projectId: "alpha", taskId: "task-1" },
		},
		{
			...base,
			requestId: "expired",
			expiresAt: 1,
			kind: "permission",
			payload: { operation: "add_one_retry", scope: { jobId: "job-1" } },
			scope: { projectId: "alpha", taskId: "task-1" },
		},
		{
			...base,
			requestId: "proposal",
			kind: "improvement",
			payload: {
				proposalId: "not-a-task",
				proposalVersion: 1,
				targetResource: "planner",
			},
			scope: { projectId: "alpha", taskId: "not-a-task" },
		},
		{
			...base,
			requestId: "canary",
			kind: "canary",
			payload: {
				operation: "promote_factory_resource",
				revision: "fixture-ref",
				resourceId: "planner",
				minimumSample: 10,
				knownGoodRevision: "previous-ref",
				targetMetric: "quality",
				baseline: { passed: 10, failed: 0 },
			},
			scope: { projectId: "alpha", taskId: "canary:planner" },
		},
		{
			...base,
			requestId: "local",
			kind: "local_review",
			payload: {
				packetId: "packet-1",
				packetVersion: 3,
				candidateSetDigest: "fixture-digest",
			},
			scope: { projectId: "alpha", taskId: "task-1" },
		},
		{
			...base,
			requestId: "design",
			kind: "permission",
			payload: {
				operation: "design_signoff",
				scope: {
					jobId: "job-1",
					previewRevision: 2,
					previewDigest: "fixture-digest",
				},
			},
			scope: { projectId: "alpha", taskId: "task-1", jobId: "job-1" },
		},
	];
	const source = {
		sourceId: "fixture-source",
		kind: "support",
		projectId: "alpha",
		paused: false,
		ignored: 0,
		discardedPaused: 0,
		rateLimited: 0,
		backlogFull: 0,
		archivedReceipts: 0,
	};
	const handler = createDashboardHandler({
		secret: "secret",
		actorId: "owner",
		submitTask: (input) => {
			if (input.projectId !== "alpha") throw new Error("Invalid task");
			return { id: "task-1" };
		},
		resolveRequest: () => ({ status: "resolved" }),
		requestQuestion: () => decisions[0],
		setSourcePaused: (_, paused) => ({ ...source, paused }),
		packetArtifact: () => "fixture output",
		designPreview: () => ({
			html: '<p onclick="x()">Preview</p><script>x()</script>',
			scope: {
				jobId: "job-1",
				previewRevision: 2,
				previewDigest: "fixture-digest",
			},
		}),
		snapshot: () => ({
			events: [],
			sources: [source],
			projects: [
				{ id: "alpha", repoIds: ["app"], workflows: ["b"], waiting: 0 },
			],
			tasks: [
				{
					id: "task-1",
					projectId: "alpha",
					title: "Task",
					state: "waiting",
					source: "manual",
				},
			],
			requests: [
				{
					requestId: "request-1",
					version: 1,
					kind: "clarification",
					payload: { questions: [{ id: "answer", text: "Proceed?" }] },
					requester: { id: "worker-1", role: "coordinator" },
					assignee: "owner",
					reason: "A safe choice is needed",
					scope: { projectId: "alpha", taskId: "task-1" },
					expiresAt,
					status: "pending",
					thread: {
						origin: {
							kind: "workflow",
							requester: { id: "worker-1", role: "coordinator" },
						},
						stage: "operator",
						turns: [{ role: "project-manager", reason: "Escalated" }],
					},
				},
				...decisions,
			],
		}),
	});
	const session = await handler(
		new Request(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			body: new URLSearchParams({ secret: "secret" }),
		}),
	);
	return { handler, cookie: session.headers.get("set-cookie") ?? "" };
}

test("decision_card_shows_kind_requester_origin_scope_and_expiry", async () => {
	const { handler, cookie } = await signedHandler();
	const html = await (
		await handler(new Request(`${origin}/decisions`, { headers: { cookie } }))
	).text();
	expect(html).toContain("Clarification");
	expect(html).toContain("From worker-1");
	expect(html).toContain("Via Workflow → Project Manager");
	expect(html).toContain("scope");
	expect(html).toContain("<time datetime=");
	expect(html).toContain("request-request-1");
});

test("only_eligible_cards_submit_and_stale_approval_is_never_success", async () => {
	const { handler, cookie } = await signedHandler();
	const html = await (
		await handler(new Request(`${origin}/decisions`, { headers: { cookie } }))
	).text();
	expect(html).toContain('action="/api/requests/request-1/resolve"');
	expect(html).not.toContain('action="/api/requests/other/resolve"');
	expect(html).not.toContain('action="/api/requests/expired/resolve"');
	const stale = await handler(
		new Request(`${origin}/api/requests/request-1/resolve`, {
			method: "POST",
			headers: { cookie, origin },
			body: new URLSearchParams({
				version: "2",
				action: "answer",
				"answer.answer": "yes",
				returnToInbox: "yes",
			}),
		}),
	);
	expect(stale.status).toBe(409);
	const conflict = await stale.text();
	expect(conflict).toContain("Unsent draft");
	expect(conflict).toContain("yes");
	expect(conflict).not.toContain("<form");
});

test("proposal_and_canary_links_do_not_404", async () => {
	const { handler, cookie } = await signedHandler();
	const html = await (
		await handler(new Request(`${origin}/decisions`, { headers: { cookie } }))
	).text();
	expect(html).not.toContain('href="/tasks/not-a-task');
	expect(html).not.toContain('href="/tasks/canary');
	for (const id of ["improvement-review", "canaries"]) {
		const path = `/operations?project=alpha#${id}`;
		expect(html).toContain(`href="${path}"`);
		const operations = await handler(
			new Request(`${origin}${path}`, { headers: { cookie } }),
		);
		expect(operations.status).toBe(200);
		expect(await operations.text()).toContain(`id="${id}"`);
	}
});

test("all_core_forms_work_without_javascript", async () => {
	const { handler, cookie } = await signedHandler();
	const html = await (
		await handler(new Request(`${origin}/tasks/new`, { headers: { cookie } }))
	).text();
	expect(html).toContain('<form method="post" action="/api/tasks">');
	expect(html).toContain("submissionId");
	const get = (path: string) =>
		handler(new Request(`${origin}${path}`, { headers: { cookie } }));
	const post = (path: string, body: Record<string, string>) =>
		handler(
			new Request(`${origin}${path}`, {
				method: "POST",
				headers: { cookie, origin },
				body: new URLSearchParams(body),
			}),
		);
	const created = await post("/api/tasks", {
		title: "New",
		request: "Do it",
		projectId: "alpha",
		submissionId: "fixture",
	});
	expect(created.headers.get("location")).toBe("/tasks/task-1");
	const detail = await (await get("/tasks/task-1")).text();
	for (const label of [
		"Ask First Mate",
		"Ask Project Manager",
		"Accept exact packet",
		"View static preview",
		"Request revision",
	])
		expect(detail).toContain(label);
	const preview = await get("/api/requests/design/preview");
	expect(preview.headers.get("content-security-policy")).toBe(
		"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
	);
	expect(await preview.text()).toBe("<p>Preview</p>");
	const artifact = await get("/api/packets/packet-1/artifacts/1");
	expect(artifact.headers.get("content-security-policy")).toBe(
		"default-src 'none'; sandbox",
	);
	const answer = await post("/api/requests/request-1/resolve", {
		action: "answer",
		version: "1",
		"answer.answer": "yes",
		returnToTask: "yes",
		returnProject: "alpha",
	});
	expect(answer.headers.get("location")).toBe(
		"/tasks/task-1?project=alpha#request-request-1",
	);
	const pause = await post("/api/sources/fixture-source/pause", {
		paused: "true",
		returnProject: "alpha",
	});
	expect(pause.headers.get("location")).toBe("/operations?project=alpha");
});

test("invalid_task_resubmission_keeps_draft_and_submission_identity", async () => {
	const { handler, cookie } = await signedHandler();
	const response = await handler(
		new Request(`${origin}/api/tasks`, {
			method: "POST",
			headers: { cookie, origin },
			body: new URLSearchParams({
				projectId: "unknown",
				title: "Draft title",
				request: "Draft request",
				workflow: "not-an-enrolled-workflow",
				submissionId: "same-submission",
			}),
		}),
	);
	const html = await response.text();
	expect(response.status).toBe(400);
	expect(html).toContain("Draft title");
	expect(html).toContain("same-submission");
	expect(html).toContain("<details open><summary>Advanced options");
	expect(html).toContain('role="alert"');
});
