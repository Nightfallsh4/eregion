import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const htmlPath = new URL("../docs/compaction-guide.html", import.meta.url);

test("standalone guide calculates a token reserve for a target percentage", () => {
	const html = readFileSync(htmlPath, "utf8");
	const script = html.match(
		/<script id="calculator-logic">([\s\S]*?)<\/script>/,
	)?.[1];
	assert.ok(script, "calculator logic is present");
	const context = vm.createContext({});
	vm.runInContext(script, context);
	assert.deepEqual(
		JSON.parse(JSON.stringify(context.calculateThreshold(200000, 80))),
		{ reserve: 40000, threshold: 160000 },
	);
	assert.deepEqual(
		JSON.parse(JSON.stringify(context.calculateThreshold(128000, 90))),
		{ reserve: 12800, threshold: 115200 },
	);
	assert.equal(context.calculateThreshold(0, 80), null);
	assert.equal(context.calculateThreshold(100000, 101), null);
});

test("guide explains strict triggering and identifies settings as an example", () => {
	const html = readFileSync(htmlPath, "utf8");
	assert.match(
		html,
		/contextTokens\s*&gt;\s*contextWindow\s*−\s*reserveTokens/,
	);
	assert.match(html, /does not change (your |any )?settings/i);
	assert.match(html, /16,384/);
	assert.match(html, /20,000/);
});
