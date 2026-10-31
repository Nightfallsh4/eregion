import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import {
	buildGetDocsResumeTask,
	buildGetDocsTask,
} from "../extensions/eregion/one-for-all/prompts.js";
import type {
	GetDocsRequest,
	PhaseHandoff,
} from "../extensions/eregion/one-for-all/types.js";

const request: GetDocsRequest = {
	type: "get_docs_request",
	phase: "build",
	requesterPhase: "build",
	requestId: "build-zod-1",
	library: "zod",
	topic: "safeParse errors",
	problem: "Need exact error-shape handling.",
	why: "Implementation needs documented behaviour.",
};
const handoff: PhaseHandoff = {
	phase: "get-docs",
	iteration: 1,
	status: "pass",
	requestId: request.requestId,
	requesterPhase: "build",
	library: "zod",
	topic: request.topic,
	summary: "Documented safeParse errors",
	artifacts: [
		{
			path: "docs/zod/safeparse-errors.md",
			description: "Errors",
			action: "created",
		},
	],
	decisions: [],
	completedAt: 1,
};

test("Get-Docs task and return task preserve request and artifact correlation", () => {
	assert.match(buildGetDocsTask(request), /build-zod-1/);
	assert.match(buildGetDocsTask(request), /safeParse errors/);
	const resume = buildGetDocsResumeTask(request, handoff);
	assert.match(resume, /build-zod-1/);
	assert.match(resume, /docs\/zod\/safeparse-errors\.md/);
	assert.match(resume, /read/i);
	assert.match(resume, /resume/i);
});

test("Planner and Builder instructions require a Get-Docs pause instead of undocumented guesses", () => {
	for (const file of [
		"agents/planner-simple.md",
		"agents/planner-interactive.md",
		"agents/builder.md",
	]) {
		const prompt = fs.readFileSync(file, "utf8");
		assert.match(prompt, /get_docs_request/);
		assert.match(prompt, /Context7|external.*documentation/i);
		assert.match(prompt, /do not.*(?:memory|web)/is);
	}
});
