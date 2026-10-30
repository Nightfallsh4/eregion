import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { packagePath } from "./package-paths.js";
import { parseSkillProfiles } from "./resources.js";

const EXTREMELY_IMPORTANT_MARKER = "<EXTREMELY_IMPORTANT>";
const BOOTSTRAP_MARKER = "superpowers:using-superpowers bootstrap for pi";

export const CORE_PROCESS_SKILL_NAMES = [
	"using-superpowers",
	"brainstorming",
	"systematic-debugging",
	"test-driven-development",
	"writing-plans",
	"executing-plans",
	"verification-before-completion",
	"receiving-code-review",
	"requesting-code-review",
	"subagent-driven-development",
	"dispatching-parallel-agents",
	"using-git-worktrees",
	"finishing-a-development-branch",
] as const;

let cachedBootstrap: string | null | undefined;

export function coreProcessSkillPaths(): string[] {
	return CORE_PROCESS_SKILL_NAMES.map((name) => packagePath("third_party", "superpowers", "skills", name));
}

/** Include specialist process guidance only with the matching optional profile. */
export function processSkillPaths(profiles: readonly string[] = parseSkillProfiles()): string[] {
	const names = profiles.includes("eregion-workflow-dev")
		? [...CORE_PROCESS_SKILL_NAMES, "diagnosing-superpowers", "writing-skills"]
		: CORE_PROCESS_SKILL_NAMES;
	return names.map((name) => packagePath("third_party", "superpowers", "skills", name));
}

/** Register the selective replacement for Superpowers' all-skills Pi bootstrap. */
export default function registerCoreProcessSkills(pi: ExtensionAPI): void {
	let injectBootstrap = true;

	pi.on("resources_discover", async () => ({ skillPaths: processSkillPaths() }));
	pi.on("session_start", async () => { injectBootstrap = true; });
	pi.on("session_compact", async () => { injectBootstrap = true; });
	pi.on("agent_end", async () => { injectBootstrap = false; });
	pi.on("context", async (event) => {
		if (!injectBootstrap || event.messages.some(messageContainsBootstrap)) return;
		const bootstrap = getBootstrapContent();
		if (!bootstrap) return;
		const insertAt = firstNonCompactionSummaryIndex(event.messages);
		return {
			messages: [
				...event.messages.slice(0, insertAt),
				{ role: "user" as const, content: [{ type: "text" as const, text: bootstrap }], timestamp: Date.now() },
				...event.messages.slice(insertAt),
			],
		};
	});
}

function getBootstrapContent(): string | null {
	if (cachedBootstrap !== undefined) return cachedBootstrap;
	try {
		const skill = readFileSync(path.join(coreProcessSkillPaths()[0], "SKILL.md"), "utf8");
		const body = skill.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/)?.[1]?.trim() || skill.trim();
		cachedBootstrap = `${EXTREMELY_IMPORTANT_MARKER}
${BOOTSTRAP_MARKER}

You have superpowers.

The using-superpowers skill content is included below and is already loaded for this Pi session. Follow it now. Do not try to load using-superpowers again.

${body}

${piToolMapping()}
</EXTREMELY_IMPORTANT>`;
		return cachedBootstrap;
	} catch {
		cachedBootstrap = null;
		return null;
	}
}

function messageContainsBootstrap(message: unknown): boolean {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content.includes(BOOTSTRAP_MARKER);
	return Array.isArray(content) && content.some((part) => (
		part && typeof part === "object" && (part as { type?: unknown }).type === "text"
			&& typeof (part as { text?: unknown }).text === "string"
			&& (part as { text: string }).text.includes(BOOTSTRAP_MARKER)
	));
}

function firstNonCompactionSummaryIndex(messages: unknown[]): number {
	let index = 0;
	while ((messages[index] as { role?: unknown } | undefined)?.role === "compactionSummary") index += 1;
	return index;
}

function piToolMapping(): string {
	return `## Pi tool mapping

Pi has native skills but does not expose Claude Code's \`Skill\` tool. When a Superpowers instruction says to invoke a skill, use Pi's native skill system instead: load the relevant \`SKILL.md\` with \`read\` when the skill applies, or let a human invoke \`/skill:name\` explicitly.

Pi's built-in coding tools are lowercase: \`read\`, \`write\`, \`edit\`, \`bash\`, plus optional \`grep\`, \`find\`, and \`ls\`. Use those for the corresponding actions: read a file, create or edit files, run shell commands, search file contents, find files by name, and list directories.

Pi does not ship a standard subagent tool. If a subagent tool such as \`subagent\` from \`pi-subagents\` is available, use it for Superpowers subagent workflows. If no subagent tool is available, do the work in this session or explain the missing capability instead of inventing \`Task\` calls.

Pi does not ship a standard task-list tool. If an installed todo/task tool is available, use it. Otherwise track work in plan files or a repo-local \`TODO.md\` when task tracking is needed. Treat older \`TodoWrite\` references as this task-tracking action.`;
}
