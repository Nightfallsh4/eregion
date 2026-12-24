/** Shared guardrail policy: path/bash classification, prompt rendering, and grant application. */
import {
	resolve,
	normalize,
	basename,
	dirname,
	isAbsolute,
	join,
} from "node:path";
import { execFileSync } from "node:child_process";
import {
	realpathSync,
	existsSync,
	readFileSync,
	mkdirSync,
	statSync,
	writeFileSync,
	renameSync,
	unlinkSync,
} from "node:fs";
import { homedir } from "node:os";

// ─────────────────────────────────────────────────────

const SENSITIVE_FILE_PATTERNS: Array<{
	name: string;
	match: (fullPath: string, fileName: string) => boolean;
}> = [
	{
		name: ".env file",
		match: (_fullPath, fileName) =>
			fileName === ".env" || /^\.env\.[a-zA-Z0-9._-]+$/.test(fileName),
	},
	{
		name: "Git credentials",
		match: (fullPath, _fileName) =>
			/\/\.git\/config$/.test(fullPath) ||
			/\/\.git\/credentials$/.test(fullPath),
	},
	{
		name: "SSH private key",
		match: (fullPath, fileName) =>
			/\/\.ssh\//.test(fullPath) ||
			/^id_(rsa|dsa|ecdsa|ed25519)$/.test(fileName),
	},
	{
		name: "Credentials file",
		match: (_fullPath, fileName) =>
			fileName === "credentials" ||
			fileName === "credentials.json" ||
			fileName === "secrets" ||
			fileName === "secrets.json" ||
			/\.pem$/.test(fileName) ||
			/\.key$/.test(fileName),
	},
	{
		name: "Cloud credentials",
		match: (fullPath, _fileName) =>
			/\/\.aws\/(credentials|config)$/.test(fullPath) ||
			/\/\.config\/gcloud\//.test(fullPath) ||
			/\/\.azure\//.test(fullPath),
	},
	{
		name: "Docker config",
		match: (fullPath, _fileName) => /\/\.docker\/config\.json$/.test(fullPath),
	},
	{
		name: "Guardrails settings",
		match: (fullPath) =>
			fullPath === globalWhitelistFile() ||
			/\/\.pi\/guardrails\.json$/.test(fullPath) ||
			fullPath.endsWith(".jsonl.guardrails-relay.json"),
	},
	{
		name: "Guardrails extension",
		match: (fullPath, _fileName) =>
			/\/\.pi\/extensions\/guardrails\//.test(fullPath),
	},
];

function isSensitiveFile(absolutePath: string): string | null {
	const fileName = basename(absolutePath);
	for (const pattern of SENSITIVE_FILE_PATTERNS) {
		if (pattern.match(absolutePath, fileName)) {
			return pattern.name;
		}
	}
	return null;
}

// ─────────────────────────────────────────────────────
// Always-safe paths — never prompt for these
// ─────────────────────────────────────────────────────

const ALWAYS_SAFE_PATHS: Array<{ path: string; prefix: boolean }> = [
	// Writes to /dev/null are discarded by the kernel — zero risk.
	{ path: "/dev/null", prefix: false },
	// /tmp is world-writable scratch space, auto-cleaned on reboot.
	// Prefix match covers everything under it. NOTE: executing files
	// from /tmp is still gated separately (see analyzeBashCommand).
	{ path: "/tmp", prefix: true },
	// The installed pi package is explicitly trusted by the user, including
	// writes and edits. Prefix match covers the package and its contents.
	{
		path: "/usr/lib/node_modules/@earendil-works/pi-coding-agent",
		prefix: true,
	},
];

/** Paths the user approved for the remainder of this session. */
const sessionApprovedPaths = new Set<string>();

// Keep guardrails configuration separate from pi's own settings.json so it
// cannot be overwritten by Pi's settings writer. Entries are absolute paths;
// approving a directory also approves its descendants.
function globalWhitelistFile(): string {
	return resolve(
		process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
		"guardrails.json",
	);
}

function whitelistFile(scope: "global" | "project", cwd: string): string {
	return scope === "global"
		? globalWhitelistFile()
		: join(cwd, ".pi", "guardrails.json");
}

function readWhitelist(file: string): string[] {
	if (!existsSync(file)) return [];
	const data: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (
		!data ||
		typeof data !== "object" ||
		!Array.isArray((data as { whitelist?: unknown }).whitelist) ||
		!(data as { whitelist: unknown[] }).whitelist.every(
			(path) =>
				typeof path === "string" &&
				path.startsWith("/") &&
				normalize(path) === path,
		)
	) {
		throw new Error(
			`Invalid guardrails whitelist in ${file}: expected { "whitelist": [absolute paths] }`,
		);
	}
	return (data as { whitelist: string[] }).whitelist;
}

export function addWhitelistedPath(
	scope: "global" | "project",
	path: string,
	cwd: string,
): void {
	const file = whitelistFile(scope, cwd);
	const whitelist = readWhitelist(file);
	const absolute = resolve(cwd, path);
	if (whitelist.includes(absolute)) return;
	whitelist.push(absolute);
	mkdirSync(dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify({ whitelist }, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temporary, file);
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {
			/* Nothing to clean up */
		}
		throw error;
	}
}

function isDirectWorktrunkCreate(command: string, cwd: string): boolean {
	if (/[;&|`$()<>\n]/.test(command)) return false;
	const tokens = command.trim().split(/\s+/);
	if (tokens[0] !== "wt") return false;
	let index = 1;
	let directory: string | undefined;
	while (tokens[index] === "-C" || tokens[index] === "-y") {
		if (tokens[index] === "-C") {
			if (directory || !tokens[index + 1]) return false;
			directory = tokens[index + 1];
			index += 2;
		} else {
			index++;
		}
	}
	if (tokens[index] !== "switch") return false;
	if (directory) {
		try {
			if (realpathSync(resolve(cwd, directory)) !== realpathSync(cwd))
				return false;
		} catch {
			return false;
		}
	}
	const creates = tokens.includes("--create") || tokens.includes("-c");
	const json =
		tokens.includes("--format=json") ||
		tokens.some(
			(token, index) => token === "--format" && tokens[index + 1] === "json",
		);
	return creates && json;
}

function isPostCreateAvailabilityCheck(command: string): boolean {
	return /^command\s+-v\s+(?:bun|podman)\s*$/.test(command.trim());
}

function isWorktrunkCreate(command: string, cwd: string): boolean {
	if (isDirectWorktrunkCreate(command, cwd)) return true;
	const preflight = command
		.trim()
		.match(/^wt\s+list\s+--format=json\s*>\s*\/dev\/null\s*&&\s*(.+)$/);
	if (preflight !== null && isDirectWorktrunkCreate(preflight[1], cwd))
		return true;
	const [create, ...checks] = command.split(";");
	return (
		checks.length > 0 &&
		isDirectWorktrunkCreate(create, cwd) &&
		checks.every(isPostCreateAvailabilityCheck)
	);
}

function createdWorktreePath(output: string): string | undefined {
	for (const line of output.split(/\r?\n/)) {
		try {
			const result: unknown = JSON.parse(line);
			if (
				result &&
				typeof result === "object" &&
				(result as { action?: unknown }).action === "created" &&
				typeof (result as { path?: unknown }).path === "string"
			) {
				return (result as { path: string }).path;
			}
		} catch {
			/* Ignore non-JSON tool output. */
		}
	}
	return undefined;
}

function linkedWorktreePaths(cwd: string): Set<string> {
	const output = execFileSync(
		"git",
		["-C", cwd, "worktree", "list", "--porcelain"],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
	);
	return new Set(
		output
			.split(/\r?\n/)
			.filter((line) => line.startsWith("worktree "))
			.map((line) => realpathSync(line.slice("worktree ".length))),
	);
}

export function snapshotPlainWorktrunkCreate(
	command: string,
	cwd: string,
): { branch: string; paths: Set<string> } | undefined {
	const match = command
		.trim()
		.match(/^wt\s+switch\s+--create\s+([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/);
	if (!match) return undefined;
	try {
		return { branch: match[1], paths: linkedWorktreePaths(cwd) };
	} catch {
		return undefined;
	}
}

export function grantPlainWorktrunkCreate(
	snapshot: { branch: string; paths: Set<string> },
	cwd: string,
): string | undefined {
	try {
		const output = execFileSync(
			"git",
			["-C", cwd, "worktree", "list", "--porcelain", "-z"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		);
		const matches = output
			.split("\0\0")
			.map((entry) => {
				const fields = entry.split("\0");
				const path = fields
					.find((field) => field.startsWith("worktree "))
					?.slice(9);
				return path && fields.includes(`branch refs/heads/${snapshot.branch}`)
					? realpathSync(path)
					: undefined;
			})
			.filter((path): path is string => !!path && !snapshot.paths.has(path));
		if (matches.length !== 1 || !statSync(join(matches[0], ".git")).isFile())
			return undefined;
		addWhitelistedPath("project", matches[0], cwd);
		return matches[0];
	} catch {
		return undefined;
	}
}

/** Persist access for a newly-created, verified linked Worktrunk worktree. */
export function grantCreatedWorktrunkPath(
	command: string,
	output: string,
	cwd: string,
): string | undefined {
	if (!isWorktrunkCreate(command, cwd)) return undefined;
	const path = createdWorktreePath(output);
	if (!path || !isAbsolute(path)) return undefined;
	try {
		const target = realpathSync(path);
		if (
			!statSync(join(target, ".git")).isFile() ||
			!linkedWorktreePaths(cwd).has(target)
		)
			return undefined;
		addWhitelistedPath("project", target, cwd);
		return target;
	} catch {
		return undefined;
	}
}

function isApproved(absolutePath: string, cwd: string): boolean {
	const normalized = normalize(absolutePath);
	for (const path of [
		...sessionApprovedPaths,
		...readWhitelist(globalWhitelistFile()),
		...readWhitelist(whitelistFile("project", cwd)),
	]) {
		if (
			normalized === path ||
			normalized.startsWith(path === "/" ? path : `${path}/`)
		)
			return true;
	}
	return false;
}

function isAlwaysSafe(absolutePath: string): boolean {
	const normalized = normalize(absolutePath);
	for (const safe of ALWAYS_SAFE_PATHS) {
		if (normalized === safe.path) return true;
		if (safe.prefix && normalized.startsWith(`${safe.path}/`)) return true;
	}
	return false;
}

// ─────────────────────────────────────────────────────
// Pi install directory — all access is always allowed
// ─────────────────────────────────────────────────────

/**
 * Resolve the directory where pi itself is installed (the package root of
 * @earendil-works/pi-coding-agent). Determined by following the real path of
 * the running CLI entry point and walking up to its package.json.
 * Returns null if it cannot be determined.
 */
function resolvePiInstallDir(): string | null {
	try {
		const entry = process.argv[1];
		if (!entry) return null;
		let dir = dirname(realpathSync(entry));
		while (true) {
			const pkgPath = join(dir, "package.json");
			if (existsSync(pkgPath)) {
				try {
					const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
					if (
						pkg.name === "@earendil-works/pi-coding-agent" ||
						pkg.name === "@mariozechner/pi-coding-agent"
					) {
						return normalize(dir);
					}
				} catch {
					// Malformed package.json — keep walking up
				}
			}
			const parent = dirname(dir);
			if (parent === dir) return null;
			dir = parent;
		}
	} catch {
		return null;
	}
}

const PI_INSTALL_DIR = resolvePiInstallDir();

/** Check whether the given absolute path is pi's install dir or inside it. */
function isPiInstallPath(absolutePath: string): boolean {
	if (!PI_INSTALL_DIR) return false;
	const normalized = normalize(absolutePath);
	return (
		normalized === PI_INSTALL_DIR || normalized.startsWith(`${PI_INSTALL_DIR}/`)
	);
}

// ─────────────────────────────────────────────────────
// Skill file detection
// ─────────────────────────────────────────────────────

/**
 * Check whether the given absolute path is a skill file or lives inside
 * a known skills directory. Skill files are safe to read without permission
 * prompts — they are part of normal agent operation.
 */
const SKILL_DIR_MARKERS = ["/skills/"];

function isSkillPath(absolutePath: string): boolean {
	const normalized = normalize(absolutePath);
	// Any SKILL.md file
	if (normalized.endsWith("/SKILL.md")) return true;
	// Any path containing /skills/
	for (const marker of SKILL_DIR_MARKERS) {
		if (normalized.includes(marker)) return true;
	}
	return false;
}

/** Remember this path for the rest of the session. */
function addSessionApprovedPath(absolutePath: string): void {
	sessionApprovedPaths.add(normalize(absolutePath));
}

// ─────────────────────────────────────────────────────
// Path utilities
// ─────────────────────────────────────────────────────

function isInsideCwd(absolutePath: string, cwd: string): boolean {
	const normalizedCwd = normalize(cwd);
	const normalizedPath = normalize(absolutePath);
	// Exactly equals cwd, or is a subdirectory/file within cwd
	if (normalizedPath === normalizedCwd) return true;
	return normalizedPath.startsWith(`${normalizedCwd}/`);
}

interface PathInfo {
	absolute: string;
	outside: boolean;
	sensitive: string | null;
}

function inspectPath(path: string, cwd: string): PathInfo {
	const absolute = resolve(cwd, path);
	const outside = !isInsideCwd(absolute, cwd);
	const sensitive = isSensitiveFile(absolute);
	return { absolute, outside, sensitive };
}

/**
 * Like inspectPath but exempts always-safe paths, skill files, and
 * session-approved paths from the "outside" check.
 */
function inspectPathExemptApproved(
	path: string,
	cwd: string,
	allowApprovals: boolean,
): PathInfo | null {
	const absolute = resolve(cwd, path);
	// Always-safe paths (e.g. /dev/null)
	if (isAlwaysSafe(absolute)) return null;
	// Skill files and skill directories
	if (isSkillPath(absolute)) return null;
	// Paths the user already approved this session
	if (allowApprovals && isApproved(absolute, cwd)) return null;
	const outside = !isInsideCwd(absolute, cwd);
	const sensitive = isSensitiveFile(absolute);
	return { absolute, outside, sensitive };
}

// ─────────────────────────────────────────────────────
// Bash command analysis
// ─────────────────────────────────────────────────────

/**
 * Commands that operate on files. We only check these for outside/sensitive paths
 * when they receive absolute or parent-relative arguments.
 */
const FILE_OPS = new Set([
	"cat",
	"cp",
	"mv",
	"rm",
	"ln",
	"touch",
	"mkdir",
	"chmod",
	"chown",
	"head",
	"tail",
	"nano",
	"vim",
	"vi",
	"diff",
	"patch",
	"tar",
	"unzip",
	"gzip",
	"gunzip",
	"rsync",
	"scp",
	"dd",
	"truncate",
	"fallocate",
]);

/** Listing / discovery commands — only check for outside paths, not sensitive files. */
const LIST_OPS = new Set([
	"ls",
	"dir",
	"find",
	"grep",
	"rg",
	"ag",
	"ack",
	"fd",
	"tree",
	"which",
	"type",
]);

interface BashIssue {
	type: "outside" | "sensitive" | "tmp-exec";
	path: string;
	description: string;
}

/**
 * Check a bash command for references to files outside cwd or sensitive files.
 * Returns the first issue detected, or null if the command is fine.
 */
function analyzeBashCommand(
	command: string,
	cwd: string,
	allowApprovals: boolean,
): BashIssue | null {
	const approved = (path: string) => allowApprovals && isApproved(path, cwd);
	// Strip heredocs (content between <<EOF and EOF)
	const noHeredoc = command.replace(/<<-?\s*\w+[\s\S]*?(?=\n\s*\w+\n|$)/g, "");

	// Strip quotes — remove the quoted content to avoid matching inside strings
	const noQuotes = noHeredoc
		.replace(/'[^']*'/g, " '' ")
		.replace(/"[^"]*"/g, ' "" ')
		.replace(/`[^`]*`/g, " `` ");

	const tokens = noQuotes.split(/\s+/).filter(Boolean);

	// ── Helper: check if a path-like argument is outside or sensitive ──
	const checkArg = (arg: string): BashIssue | null => {
		// Only check absolute paths (starts with /) or parent-relative (starts with ../)
		if (!arg.startsWith("/") && !arg.startsWith("../")) return null;
		const resolved = resolve(cwd, arg);
		// Always-safe paths (e.g. /dev/null)
		if (isAlwaysSafe(resolved)) return null;
		// Any installed pi package path is explicitly trusted.
		if (isPiInstallPath(resolved)) return null;
		// Skill files and skill directories
		if (isSkillPath(resolved)) return null;
		// Paths the user already approved this session
		if (approved(resolved)) return null;
		const { absolute, outside, sensitive } = inspectPath(arg, cwd);
		if (outside)
			return {
				type: "outside",
				path: absolute,
				description: "outside working directory",
			};
		if (sensitive)
			return {
				type: "sensitive",
				path: absolute,
				description: `sensitive file: ${sensitive}`,
			};
		return null;
	};

	// ── Helper: get the first non-flag argument after an index ──
	const firstRealArgAfter = (startIdx: number): string | undefined => {
		for (let j = startIdx + 1; j < tokens.length; j++) {
			if (!tokens[j].startsWith("-")) return tokens[j];
		}
		return undefined;
	};

	// 1) Check `cd` to an outside path
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] === "cd" && tokens[i + 1]) {
			const target = tokens[i + 1];
			// skip `cd -` (previous dir)
			if (target === "-") continue;

			// If target starts with / or ../, resolve and check
			if (target.startsWith("/") || target.startsWith("../")) {
				const resolved = resolve(cwd, target);
				if (isSkillPath(resolved)) continue;
				if (isPiInstallPath(resolved)) continue;
				if (approved(resolved)) continue;
				const { absolute, outside } = inspectPath(target, cwd);
				if (outside) {
					return {
						type: "outside",
						path: absolute,
						description: "outside working directory",
					};
				}
			}
		}
	}

	// 2) Check file-op commands with absolute or ../ paths
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!FILE_OPS.has(token)) continue;

		const arg = firstRealArgAfter(i);
		if (!arg) continue;

		// Only act if the argument itself looks like a path we care about
		if (arg.startsWith("/") || arg.startsWith("../")) {
			const result = checkArg(arg);
			if (result) return result;
		} else {
			// Relative path — check for sensitive files within cwd
			const resolved = resolve(cwd, arg);
			const sensitive = isSensitiveFile(resolved);
			if (sensitive && !approved(resolved)) {
				return {
					type: "sensitive",
					path: resolved,
					description: `sensitive file: ${sensitive}`,
				};
			}
		}
	}

	// 3) Check list/discovery commands with absolute or ../ paths (outside only)
	for (let i = 0; i < tokens.length; i++) {
		if (!LIST_OPS.has(tokens[i])) continue;

		const arg = firstRealArgAfter(i);
		if (!arg || (!arg.startsWith("/") && !arg.startsWith("../"))) continue;

		const resolved = resolve(cwd, arg);
		if (isAlwaysSafe(resolved)) continue;
		if (isSkillPath(resolved)) continue;
		if (isPiInstallPath(resolved)) continue;
		if (approved(resolved)) continue;

		const { absolute, outside } = inspectPath(arg, cwd);
		if (outside) {
			return {
				type: "outside",
				path: absolute,
				description: "outside working directory",
			};
		}
	}

	// 4) Check for execution of files from /tmp. /tmp is world-writable, so any
	// local process can plant a script there — reads/writes to /tmp are
	// auto-allowed, but *running* something from /tmp always prompts.
	const INTERPRETERS = new Set([
		"bash",
		"sh",
		"zsh",
		"dash",
		"python",
		"python3",
		"node",
		"deno",
		"bun",
		"perl",
		"ruby",
		"php",
		"source",
		".",
	]);
	const SHELL_OPERATORS = new Set(["&&", "||", ";", "|", "|&"]);

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		// Interpreter followed by a /tmp script: `bash /tmp/x.sh`, `python3 /tmp/x.py`
		if (INTERPRETERS.has(token)) {
			const script = firstRealArgAfter(i);
			if (script?.startsWith("/tmp/") && !approved(resolve(cwd, script))) {
				return {
					type: "tmp-exec",
					path: resolve(cwd, script),
					description: "executing a file from world-writable /tmp",
				};
			}
		}
		// Direct execution in command position: `/tmp/x.sh`, `cmd && /tmp/x.sh`
		if (
			token.startsWith("/tmp/") &&
			!approved(resolve(cwd, token)) &&
			(i === 0 || SHELL_OPERATORS.has(tokens[i - 1]))
		) {
			return {
				type: "tmp-exec",
				path: resolve(cwd, token),
				description: "executing a file from world-writable /tmp",
			};
		}
	}

	// 5) Check output redirection to outside or sensitive paths
	const redirectMatch = noQuotes.match(/(?:>|>>)\s*(\S+)/);
	if (redirectMatch) {
		const target = redirectMatch[1];
		if (target.startsWith("/") || target.startsWith("../")) {
			const result = checkArg(target);
			if (result) return result;
		} else {
			const resolved = resolve(cwd, target);
			const sensitive = isSensitiveFile(resolved);
			if (sensitive && !approved(resolved)) {
				return {
					type: "sensitive",
					path: resolved,
					description: `sensitive file: ${sensitive}`,
				};
			}
		}
	}

	return null;
}

// ─────────────────────────────────────────────────────
// Decision helper
// ─────────────────────────────────────────────────────

export interface AccessCheck {
	shouldBlock: boolean;
	reasonType: "outside" | "sensitive" | "tmp-exec";
	offendingPaths: string[];
	description: string;
}

function checkPath(
	path: string,
	cwd: string,
	allowApprovals: boolean,
): AccessCheck | null {
	if (!path) return null;
	// Any detected pi installation, including the explicit system install path
	// above, is always safe for both reads and writes.
	if (isPiInstallPath(resolve(cwd, path))) return null;
	const info = inspectPathExemptApproved(path, cwd, allowApprovals);
	if (!info) return null;
	const { absolute, outside, sensitive } = info;
	if (outside) {
		return {
			shouldBlock: true,
			reasonType: "outside",
			offendingPaths: [absolute],
			description: "outside working directory",
		};
	}
	if (sensitive) {
		return {
			shouldBlock: true,
			reasonType: "sensitive",
			offendingPaths: [absolute],
			description: `sensitive file: ${sensitive}`,
		};
	}
	return null;
}

// ─────────────────────────────────────────────────────
// Request classification, prompt rendering, and choices
// ─────────────────────────────────────────────────────

export type GuardrailTool =
	| "read"
	| "write"
	| "edit"
	| "ls"
	| "grep"
	| "find"
	| "bash";

export interface GuardrailRequest {
	/** Human-readable operation, e.g. "Read file". */
	operation: string;
	/** Guardrail finding; null for a request that is shown but has no path/bash finding. */
	check: AccessCheck | null;
	/** Extra sanitized context lines rendered after the target (host-supplied callers only). */
	context?: string[];
}

const OPERATIONS: Record<GuardrailTool, string> = {
	read: "Read file",
	write: "Write file",
	edit: "Edit file",
	ls: "List directory",
	grep: "Search files (grep)",
	find: "Find files",
	bash: "Bash command",
};

/** Classify a Pi-normalized tool request. Returns null when no guardrail applies. */
export function classifyGuardrailRequest(
	request: { tool: GuardrailTool; path?: string; command?: string },
	cwd: string,
	allowApprovals = true,
): GuardrailRequest | null {
	const operation = OPERATIONS[request.tool];
	if (request.tool === "bash") {
		const issue = request.command
			? analyzeBashCommand(request.command, cwd, allowApprovals)
			: null;
		return issue
			? {
					operation,
					check: {
						shouldBlock: true,
						reasonType: issue.type,
						offendingPaths: [issue.path],
						description: issue.description,
					},
				}
			: null;
	}
	const check = request.path
		? checkPath(request.path, cwd, allowApprovals)
		: null;
	return check ? { operation, check } : null;
}

function reasonLabelFor(check: AccessCheck): string {
	if (check.reasonType === "outside") return "outside working directory";
	if (check.reasonType === "tmp-exec")
		return "executing a file from world-writable /tmp";
	return `sensitive: ${check.description.replace(/^sensitive file: /, "")}`;
}

export function renderGuardrailPrompt(
	request: GuardrailRequest,
	cwd = process.cwd(),
): string {
	const { check } = request;
	const lines = [
		check
			? `${request.operation} — ${reasonLabelFor(check)}`
			: request.operation,
		"",
	];
	lines.push(`  Working dir:  ${cwd}`);
	if (check) {
		lines.push(
			check.offendingPaths.length === 1
				? `  Target path:  ${check.offendingPaths[0]}`
				: `  Target paths:\n${check.offendingPaths.map((p) => `  • ${p}`).join("\n")}`,
		);
	}
	for (const line of request.context || []) lines.push(`  ${line}`);
	lines.push("", `"Allow" permits this operation once.`);
	return lines.join("\n");
}

export interface GuardrailDecision {
	allow: boolean;
	stop: boolean;
	/** Set when a grant could not be applied (the operation is denied). */
	error?: string;
	/** Deny reason suffix, e.g. "rejected by user". */
	reason?: string;
}

/** Apply a selector choice. Persistent grants are only honored when the request has a path finding. */
export function applyGuardrailChoice(
	choice: string | undefined,
	request: GuardrailRequest,
	cwd: string,
): GuardrailDecision {
	const paths = request.check?.offendingPaths ?? [];
	if (choice === "Allow this once") return { allow: true, stop: false };
	if (choice === "Allow and don't ask again this session") {
		for (const p of paths) addSessionApprovedPath(p);
		return { allow: true, stop: false };
	}
	if (
		choice === "Allow and add path to project whitelist" ||
		choice === "Allow and add path to global whitelist"
	) {
		try {
			const scope =
				choice === "Allow and add path to project whitelist"
					? "project"
					: "global";
			for (const p of paths) addWhitelistedPath(scope, p, cwd);
			return { allow: true, stop: false };
		} catch (error) {
			return { allow: false, stop: false, error: String(error) };
		}
	}
	if (choice === "Reject")
		return { allow: false, stop: false, reason: "rejected by user" };
	if (choice === "Reject and stop execution")
		return {
			allow: false,
			stop: true,
			reason: "rejected by user, stopping execution",
		};
	return { allow: false, stop: false };
}
