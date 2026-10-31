import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const prompt = fs.readFileSync(
	path.join(root, "agents", "get-docs.md"),
	"utf8",
);

test("Get-Docs uses Context7 only and writes focused library documentation", () => {
	assert.match(prompt, /Context7/i);
	assert.match(prompt, /only.*Context7|Context7.*only/is);
	assert.match(prompt, /docs\/<normalised-library-name>/i);
	assert.match(prompt, /README\.md/);
	assert.match(prompt, /focused.*topic|topic.*page/is);
	assert.match(prompt, /source|retriev/i);
	assert.match(prompt, /phase"\s*:\s*"get-docs"/);
	assert.match(prompt, /status"\s*:/);
	assert.match(prompt, /requestId"\s*:/);
	assert.match(prompt, /artifacts"\s*:/);
	assert.match(prompt, /do not.*(?:production code|tests|configuration)/is);
	assert.match(prompt, /do not.*(?:web search|fabricate|invent)/is);
});
