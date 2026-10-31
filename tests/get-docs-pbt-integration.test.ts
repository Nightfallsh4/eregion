import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(
	path.join(root, "extensions/eregion/one-for-all/orchestrator.ts"),
	"utf8",
);

test("PBT and DPBT route every Planner and Builder turn through the Get-Docs mediator", () => {
	assert.match(
		source,
		/import \{ runRequesterWithGetDocs(?:, type GetDocsRunOptions)? \} from "\.\/get-docs\.js"/,
	);
	assert.match(source, /const runPlannerWithGetDocs = async \(task: string\)/);
	assert.match(
		source,
		/const runBuilderWithGetDocs = async \(task: string, activity: string\)/,
	);
	assert.match(source, /runPlannerWithGetDocs\(plannerTask\)/);
	assert.match(
		source,
		/runBuilderWithGetDocs\(buildTask, `build-\$\{state\.iteration\}`\)/,
	);
	assert.match(source, /runBuilderWithGetDocs\(\s*buildIssueFixTask/);
	assert.match(source, /runBuilderWithGetDocs\(\s*buildIssueFixRetryTask/);
	assert.match(source, /runBuilderWithGetDocs\(\s*buildCompletionTask/);
	assert.match(source, /runBuilderWithGetDocs\(\s*buildLintRepairTask/);
	assert.doesNotMatch(source, /const plannerResult = await runSubagent/);
	assert.doesNotMatch(source, /let fixResult = await runSubagent/);
});

test("PBT/DPBT Get-Docs dispatch keeps the strict scoped runner contract", () => {
	assert.match(source, /agentPath: projectAgentPath\(cwd, "get-docs\.md"\)/);
	assert.match(source, /model: modelFor\("getDocs"\)/);
	assert.match(
		source,
		/tools: \["edit", "write", "read", "grep", "find", "ls"\]/,
	);
	assert.match(source, /sessionPath: options\.sessionPath/);
	assert.match(
		source,
		/tui: herdrTui && options\.tui \? \{ \.\.\.options\.tui, runId \} : undefined/,
	);
});
