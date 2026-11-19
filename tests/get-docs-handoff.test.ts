import assert from "node:assert/strict";
import { test } from "node:test";
import {
	parseGetDocsRequest,
	validateGetDocsHandoff,
} from "../extensions/eregion/one-for-all/get-docs.js";
import type { PhaseHandoff } from "../extensions/eregion/one-for-all/types.js";

const request = {
	type: "get_docs_request",
	phase: "plan",
	requestId: "plan-react-router-1",
	library: "React Router",
	topic: "loader errors",
	problem: "Need to model errors accurately.",
	why: "The plan depends on documented behaviour.",
	knownVersion: "7.x",
} as const;

function handoff(overrides: Partial<PhaseHandoff> = {}): PhaseHandoff {
	return {
		phase: "get-docs",
		iteration: 1,
		status: "pass",
		requestId: request.requestId,
		requesterPhase: "plan",
		library: request.library,
		topic: request.topic,
		summary: "Context7 documentation retrieved",
		artifacts: [
			{
				path: "docs/react-router/loader-errors.md",
				description: "Loader errors",
				action: "created",
			},
		],
		decisions: [],
		completedAt: 1,
		...overrides,
	};
}

test("parses complete Planner and Builder documentation requests only", () => {
	assert.deepEqual(
		parseGetDocsRequest(
			`\`\`\`json\n${JSON.stringify(request)}\n\`\`\``,
			"plan",
		),
		{ ...request, requesterPhase: "plan" },
	);
	assert.deepEqual(
		parseGetDocsRequest(
			JSON.stringify({
				...request,
				phase: "build",
				requestId: "build-react-router-1",
			}),
			"build",
		),
		{
			...request,
			phase: "build",
			requestId: "build-react-router-1",
			requesterPhase: "build",
		},
	);
	for (const broken of [
		{ ...request, phase: "test" },
		{ ...request, requestId: "" },
		{ ...request, library: "" },
		{ ...request, topic: "" },
		{ ...request, problem: "" },
		{ ...request, why: "" },
	])
		assert.equal(parseGetDocsRequest(JSON.stringify(broken), "plan"), null);
	assert.equal(
		parseGetDocsRequest(
			JSON.stringify({ phase: "plan", summary: "ordinary handoff" }),
			"plan",
		),
		null,
	);
});

test("accepts only a correlated passing handoff scoped to the requested library docs", () => {
	assert.doesNotThrow(() =>
		validateGetDocsHandoff(handoff(), { ...request, requesterPhase: "plan" }),
	);
	for (const broken of [
		handoff({ status: "fail" }),
		handoff({ requestId: "other" }),
		handoff({ requesterPhase: "build" }),
		handoff({ library: "Other" }),
		handoff({ topic: "other" }),
		handoff({ artifacts: [] }),
		handoff({
			artifacts: [
				{
					path: "docs/other/page.md",
					description: "wrong directory",
					action: "created",
				},
			],
		}),
	])
		assert.throws(() =>
			validateGetDocsHandoff(broken, { ...request, requesterPhase: "plan" }),
		);
});
