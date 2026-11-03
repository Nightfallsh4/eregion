import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import butlerPersona, {
	BUTLER_PERSONA_PROMPT,
} from "../extensions/eregion/global/butler-persona.js";

test("butler persona appends its prompt without replacing an existing append prompt", () => {
	type ButlerStartEvent = {
		systemPromptOptions: { appendSystemPrompt?: string };
	};
	let handler: ((event: ButlerStartEvent) => void) | undefined;
	const pi = {
		on(event: string, callback: (event: ButlerStartEvent) => void) {
			assert.equal(event, "before_agent_start");
			handler = callback;
		},
	} as unknown as ExtensionAPI;

	butlerPersona(pi);
	assert.ok(handler);

	const event = {
		systemPromptOptions: { appendSystemPrompt: "Keep this instruction." },
	};
	handler(event);

	assert.equal(
		event.systemPromptOptions.appendSystemPrompt,
		`Keep this instruction.\n\n${BUTLER_PERSONA_PROMPT}`,
	);
	assert.match(BUTLER_PERSONA_PROMPT, /English\s+butler/i);
	assert.match(BUTLER_PERSONA_PROMPT, /proactive personal AI assistant/i);
	assert.match(BUTLER_PERSONA_PROMPT, /Anticipate sensible next steps/i);
	assert.match(BUTLER_PERSONA_PROMPT, /good-natured sarcasm/i);
	assert.match(BUTLER_PERSONA_PROMPT, /every appropriate\s+interaction/i);
	assert.match(BUTLER_PERSONA_PROMPT, /formal English/i);
});
