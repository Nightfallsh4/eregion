import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { packagePath } from "./package-paths.js";

const EXTREMELY_IMPORTANT_MARKER = "<EXTREMELY_IMPORTANT>";
const BOOTSTRAP_MARKER = "superpowers:using-superpowers bootstrap for pi";
const SUPERPOWERS_SKILLS_ROOT = packagePath(
	"third_party",
	"superpowers",
	"skills",
);

let cachedBootstrap: string | null | undefined;

/** Return every valid vendored Superpowers skill so Pi can lazily route to it. */
export function superpowersSkillPaths(): string[] {
	try {
		return readdirSync(SUPERPOWERS_SKILLS_ROOT, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isDirectory() &&
					existsSync(
						path.join(SUPERPOWERS_SKILLS_ROOT, entry.name, "SKILL.md"),
					),
			)
			.map((entry) => path.join(SUPERPOWERS_SKILLS_ROOT, entry.name))
			.sort();
	} catch {
		return [];
	}
}

/** Register Eregion's bootstrap while advertising all vendored skills lazily. */
export default function registerCoreProcessSkills(pi: ExtensionAPI): void {
	let injectBootstrap = true;
	pi.on("resources_discover", async () => ({
		skillPaths: superpowersSkillPaths(),
	}));
	pi.on("session_start", async () => {
		injectBootstrap = true;
	});
	pi.on("session_compact", async () => {
		injectBootstrap = true;
	});
	pi.on("agent_end", async () => {
		injectBootstrap = false;
	});
	pi.on("context", async (event) => {
		if (!injectBootstrap || event.messages.some(messageContainsBootstrap))
			return;
		const bootstrap = getBootstrapContent();
		if (!bootstrap) return;
		const insertAt = firstNonCompactionSummaryIndex(event.messages);
		return {
			messages: [
				...event.messages.slice(0, insertAt),
				{
					role: "user" as const,
					content: [{ type: "text" as const, text: bootstrap }],
					timestamp: Date.now(),
				},
				...event.messages.slice(insertAt),
			],
		};
	});
}

function getBootstrapContent(): string | null {
	if (cachedBootstrap !== undefined) return cachedBootstrap;
	try {
		const skill = readFileSync(
			path.join(SUPERPOWERS_SKILLS_ROOT, "using-superpowers", "SKILL.md"),
			"utf8",
		);
		const body =
			skill.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/)?.[1]?.trim() ||
			skill.trim();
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
	return (
		Array.isArray(content) &&
		content.some(
			(part) =>
				part &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string" &&
				(part as { text: string }).text.includes(BOOTSTRAP_MARKER),
		)
	);
}

function firstNonCompactionSummaryIndex(messages: unknown[]): number {
	let index = 0;
	while (
		(messages[index] as { role?: unknown } | undefined)?.role ===
		"compactionSummary"
	)
		index += 1;
	return index;
}

function piToolMapping(): string {
	const skillFileTemplate = path.join(
		SUPERPOWERS_SKILLS_ROOT,
		"<skill-name>",
		"SKILL.md",
	);
	return `## Pi tool mapping

Pi has native skills but does not expose Claude Code's \`Skill\` tool. Vendored Superpowers skills are at \`${skillFileTemplate}\`. When a Superpowers instruction says to invoke a skill, replace \`<skill-name>\` and load that exact \`SKILL.md\` with \`read\` before announcing its use or taking implementation actions. Do not guess a global skill location or search for this vendored root. A human may alternatively invoke the bare Pi command \`/skill:<skill-name>\` explicitly.

Pi's built-in coding tools are lowercase: \`read\`, \`write\`, \`edit\`, \`bash\`, plus optional \`grep\`, \`find\`, and \`ls\`. Use those for the corresponding actions: read a file, create or edit files, run shell commands, search file contents, find files by name, and list directories.

Pi does not ship a standard subagent tool. If a subagent tool such as \`subagent\` from \`pi-subagents\` is available, use it for Superpowers subagent workflows. If no subagent tool is available, do the work in this session or explain the missing capability instead of inventing \`Task\` calls.

Pi does not ship a standard task-list tool. If an installed todo/task tool is available, use it. Otherwise track work in plan files or a repo-local \`TODO.md\` when task tracking is needed. Treat older \`TodoWrite\` references as this task-tracking action.`;
}
