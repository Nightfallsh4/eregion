import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const review = fs.readFileSync(
	path.join(root, "extensions/eregion/one-for-all/review-orchestrator.ts"),
	"utf8",
);
const build = fs.readFileSync(
	path.join(root, "extensions/eregion/one-for-all/build-orchestrator.ts"),
	"utf8",
);

test("PBR and DPBR route Planner and Builder turns through Get-Docs", () => {
	assert.match(review, /runRequesterWithGetDocs/);
	assert.match(review, /const runPlannerWithGetDocs/);
	assert.match(review, /const runBuilderWithGetDocs/);
	assert.match(review, /workflowPrefix: useDesignReview \? "dpbr" : "pbr"/);
	assert.match(review, /get-docs\.md/);
	assert.match(review, /const result = await runPlannerWithGetDocs/);
	assert.match(review, /const recovery = await runPlannerWithGetDocs/);
	assert.match(
		review,
		/await runBuilderWithGetDocs\(task, `build-\$\{iteration\}`\)/,
	);
});

test("just-build routes initial and quality-repair Builder turns through Get-Docs", () => {
	assert.match(build, /runRequesterWithGetDocs/);
	assert.match(build, /const runBuilderWithGetDocs/);
	assert.match(build, /workflowPrefix: "b"/);
	assert.match(build, /get-docs\.md/);
	assert.match(build, /await runBuilderWithGetDocs\(\s*buildJustBuildTask/);
	assert.match(
		build,
		/await runBuilderWithGetDocs\(\s*buildJustBuildLintRepairTask/,
	);
	assert.match(build, /getDocs:\s*\{\s*status: "waiting"/);
});
