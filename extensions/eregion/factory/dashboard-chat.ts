import { randomUUID } from "node:crypto";
import {
	dispatchOperatorOperation,
	type ChatCommands,
	type OperatorOperation,
	type StartChatTask,
} from "./commands.js";
import type {
	AuthenticatedActor,
	DecisionScope,
	NewProjectBrief,
} from "./contracts.js";
import type { BriefProposal } from "./conversations.js";
import { readCursor } from "./dashboard-activity.js";
import {
	escapeHtml,
	renderDashboardPage,
	requestFragment,
	taskPath,
} from "./dashboard-layout.js";
import { describeStatus, displayRole } from "./dashboard-view-model.js";
import { displayText } from "./display-text.js";
import { record } from "./files.js";
import { recipeBinding, type ProjectRegistry } from "./projects.js";
import type { RequestProject } from "./provisioning.js";
import type { FactoryStore } from "./store.js";

export function createDashboardChat({
	store,
	actor,
	secret,
	allowsScope,
	commands,
	registry,
}: {
	store: FactoryStore;
	actor: AuthenticatedActor;
	secret: string;
	allowsScope: (scope: DecisionScope) => boolean;
	commands?: ChatCommands;
	registry?: ProjectRegistry;
}) {
	const chat = store.conversations;
	const secrets = [secret];
	const assertScope = (id: string) => chat.assertScope(actor, id, allowsScope);
	const getThread = (id: string, after?: number) => {
		assertScope(id);
		const page = chat.getThread(actor, id, after, allowsScope);
		const task = page.topic.taskId
			? store.getTask(page.topic.taskId)
			: undefined;
		if (task?.recipe && page.review) {
			const recipe = registry?.recipe(task.projectId, task.recipe.id);
			page.review.stale ||=
				!recipe ||
				task.recipe.digest !== recipeBinding(recipe).digest ||
				registry?.project(task.projectId)?.version !== task.charterVersion;
		}
		const provision = store.provisionForThread(id);
		return {
			...page,
			provision: provision && {
				requestId: provision.requestId,
				phase: provision.phase,
				slug: provision.slug,
				blocker: provision.blocker,
				taskId: provision.taskId,
			},
		};
	};
	const allProjects = () =>
		[...(registry?.projects.values() ?? [])]
			.filter(({ id }) => allowsScope({ projectId: id, taskId: "" }))
			.map(({ id, repos }) => ({
				id,
				repoIds: repos
					.filter((repo) =>
						allowsScope({ projectId: id, taskId: "", repoId: repo.id }),
					)
					.map((repo) => repo.id),
			}));
	return {
		enabled: Boolean(commands),
		projectRecipes: commands?.projectRecipes ?? [],
		updateInstallationIds: commands?.updateInstallationIds ?? [],
		getConversation() {
			return {
				...chat.getConversation(actor, (id) => {
					try {
						assertScope(id);
						return true;
					} catch {
						return false;
					}
				}),
				enabled: Boolean(commands),
				projects: allProjects(),
			};
		},
		getThread,
		getStatus(id: string) {
			const task = store.getTask(id);
			return describeStatus(task?.state).label;
		},
		mutate(action: string, input: Record<string, unknown>) {
			if (
				![
					"topics",
					"messages",
					"start",
					"self-update",
					"create-project",
					"new-project-brief",
					"briefs",
				].includes(action)
			)
				throw new Error("Unknown chat action");
			return dispatchOperatorOperation(
				actor,
				actor.id,
				`chat.${action}` as OperatorOperation,
				() => {
					if (!commands)
						throw new Error(
							"Chat starts require model-backed management and local review",
						);
					if (action === "topics")
						return {
							threadId: chat.createTopic(
								actor,
								input as { submissionId: string; title: string },
								secrets,
							),
						};
					const threadId =
						typeof input.threadId === "string" ? input.threadId : "";
					assertScope(threadId);
					if (action === "messages")
						return chat.postMessage(
							actor,
							input as { threadId: string; submissionId: string; text: string },
							Date.now(),
							secrets,
						);
					if (action === "start" || action === "self-update") {
						const result =
							action === "self-update"
								? commands.startSelfUpdate(
										actor,
										input as unknown as import("./commands.js").StartSelfUpdate,
									)
								: commands.startTask(actor, input as unknown as StartChatTask);
						return {
							threadId,
							taskId: result.id,
							status: describeStatus(result.state).label,
						};
					}
					if (action === "create-project") {
						const row = commands.requestProject(
							actor,
							input as unknown as RequestProject,
						);
						return {
							threadId,
							requestId: row.requestId,
							phase: row.phase,
							taskId: row.taskId,
							blocker: row.blocker,
						};
					}
					if (action === "new-project-brief") {
						if (!commands.projectRecipes.length)
							throw new Error("Managed project provisioning is not enrolled");
						const proposal = record(
							input.proposal,
						) as unknown as NewProjectBrief;
						return chat.idempotent(
							actor,
							input.submissionId as string,
							[action, threadId, input.expectedVersion, proposal],
							() =>
								chat.proposeNewProjectBrief(
									actor,
									threadId,
									input.expectedVersion as number,
									proposal,
									secrets,
								),
						);
					}
					if (action === "briefs") {
						const proposal = record(input.proposal) as unknown as BriefProposal;
						const project = allProjects().find(
							({ id }) => id === proposal.projectId,
						);
						if (
							!project ||
							!Array.isArray(proposal.repoIds) ||
							proposal.repoIds.some((id) => !project.repoIds.includes(id))
						)
							throw new Error("Select repositories from an enrolled project");
						return chat.idempotent(
							actor,
							input.submissionId as string,
							["brief", threadId, input.expectedVersion, proposal],
							() =>
								chat.operatorBrief(
									actor,
									threadId,
									input.expectedVersion as number,
									proposal,
									secrets,
								),
						);
					}
					throw new Error("Unknown chat action");
				},
			);
		},
	};
}
export type DashboardChat = ReturnType<typeof createDashboardChat>;
const chatPath = (threadId: string) =>
	`/chat?thread=${encodeURIComponent(threadId)}`;
const hidden = (name: string, value: unknown) =>
	`<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;

export function chatPage(
	chat: DashboardChat,
	url: URL,
	cursor: number,
	error?: string,
	draft?: Record<string, unknown>,
): Response {
	const root = chat.getConversation();
	const id = url.searchParams.get("thread") ?? undefined;
	const after = readCursor(url);
	const thread = id ? chat.getThread(id, after) : undefined;
	const topic = thread?.topic;
	const latest = thread?.briefs.at(-1);
	const newBrief = latest?.kind === "new-project" ? latest : undefined;
	const brief = latest?.kind !== "new-project" ? latest : undefined;
	const provision = thread?.provision;
	const taskLink = topic?.taskId && taskPath(topic.taskId);
	const formBody = (submission: unknown) =>
		hidden("threadId", id) + hidden("submissionId", submission ?? randomUUID());
	const options = root.projects
		.map(
			({ id, repoIds }) =>
				`<option${id === brief?.projectId ? " selected" : ""} value="${escapeHtml(id)}">${escapeHtml(id)} (${escapeHtml(repoIds.join(", "))})</option>`,
		)
		.join("");
	const formDraft = draft?.proposal as Partial<BriefProposal> | undefined;
	const messages = thread?.items ?? [];
	const older =
		id && after === undefined && messages.length === 50
			? `<a href="${chatPath(id)}&amp;after=0">Read from the beginning</a>`
			: id && after !== undefined
				? `<a href="${chatPath(id)}">Latest messages</a>${messages.length === 50 ? ` · <a href="${chatPath(id)}&amp;after=${thread?.nextCursor}">Next messages</a>` : ""}`
				: "";
	const composer =
		chat.enabled && topic
			? `<form data-chat-composer method="post" action="/api/chat/messages">${formBody(draft?.text === undefined ? undefined : draft.submissionId)}<label>Message <textarea name="text" required maxlength="8192">${escapeHtml(draft?.text)}</textarea></label><button>Send message</button></form>`
			: "";
	const drafts =
		chat.enabled && topic && !topic.taskId && !provision && !newBrief
			? `<details data-live-key="chat-draft"><summary>Draft or edit brief</summary><form method="post" action="/api/chat/briefs">${formBody(formDraft && draft?.submissionId)}${hidden("expectedVersion", topic.version)}<label>Project <select name="projectId" required>${options}</select></label><label>Repository IDs (comma separated) <input name="repoIds" required value="${escapeHtml((formDraft?.repoIds ?? brief?.repoIds)?.join(", "))}"></label><label>Title <input name="title" maxlength="256" required value="${escapeHtml(formDraft?.title ?? brief?.title ?? topic.title)}"></label><label>Request <textarea name="request" maxlength="12000" required>${escapeHtml(formDraft?.request ?? brief?.request)}</textarea></label><label>Acceptance criteria (one per line) <textarea name="acceptanceCriteria" maxlength="10240" required>${escapeHtml((formDraft?.acceptanceCriteria ?? brief?.acceptanceCriteria)?.join("\n"))}</textarea></label><label>Workflow hint (optional; enrolled only) <input name="workflow" value="${escapeHtml(formDraft?.workflow ?? brief?.workflow)}"></label><button>Save new brief version</button></form></details>`
			: "";
	const start =
		chat.enabled && brief && !topic?.taskId && brief.repoIds.length
			? `<form method="post" action="/api/chat/start">${formBody(`start-${brief.threadId}-${brief.version}`)}${hidden("briefVersion", brief.version)}<button>Start task from brief v${brief.version}</button></form>`
			: "";
	const selfUpdate =
		chat.enabled && brief && !topic?.taskId && chat.updateInstallationIds.length
			? `<form method="post" action="/api/chat/self-update">${formBody(`self-update-${brief.threadId}-${brief.version}`)}${hidden("briefVersion", brief.version)}<label>Target installation <select name="targetInstallationId">${chat.updateInstallationIds.map((id) => `<option>${escapeHtml(id)}</option>`).join("")}</select></label><button>Start self-update from this brief</button></form>`
			: "";
	const projectDraft =
		chat.projectRecipes.length &&
		topic &&
		!topic.taskId &&
		!topic.projectId &&
		!provision
			? `<details data-live-key="new-project-draft"><summary>Draft a new project</summary><form method="post" action="/api/chat/new-project-brief">${formBody(undefined)}${hidden("expectedVersion", topic.version)}<label>Project title <input name="title" required maxlength="256" value="${escapeHtml(newBrief?.title ?? topic.title)}"></label><label>Goals (one per line) <textarea name="goals" required>${escapeHtml(newBrief?.goals.join("\n"))}</textarea></label><label>Implementation request <textarea name="request" required>${escapeHtml(newBrief?.request)}</textarea></label><label>Product criteria (one per line) <textarea name="acceptanceCriteria" required>${escapeHtml(newBrief?.acceptanceCriteria.join("\n"))}</textarea></label><button>Save new-project brief</button></form></details>`
			: "";
	const createProject =
		newBrief && !provision && chat.projectRecipes.length
			? `<form method="post" action="/api/chat/create-project">${formBody(`project-${newBrief.threadId}-${newBrief.version}`)}${hidden("briefVersion", newBrief.version)}<label>Offline recipe <select name="recipeId">${chat.projectRecipes.map((recipe) => `<option>${escapeHtml(recipe)}</option>`).join("")}</select></label><label>Project slug <input name="slug" required maxlength="63" pattern="[a-z][a-z0-9\\-]*"></label><button>Create project and start</button></form>`
			: "";
	const projectState = provision
		? `<p>Project <strong>${escapeHtml(provision.slug)}</strong> · ${escapeHtml(provision.phase.replaceAll("-", " "))}${provision.blocker ? ` · ${escapeHtml(provision.blocker)}` : ""}</p>`
		: "";
	const briefRows =
		thread?.briefs
			.map((b) =>
				b.kind === "new-project"
					? `<details data-live-key="brief-${b.version}"${b.version === latest?.version ? " open" : ""}><summary>New-project brief v${b.version} · ${escapeHtml(b.title)}</summary><h3>Goals</h3><ul>${b.goals.map((goal) => `<li>${escapeHtml(goal)}</li>`).join("")}</ul><pre>${escapeHtml(b.request)}</pre><h3>Product acceptance criteria</h3><ul>${b.acceptanceCriteria.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>${b.version === latest?.version ? createProject : ""}</details>`
					: `<details data-live-key="brief-${b.version}" ${b.version === brief?.version ? "open" : ""}><summary>Brief v${b.version}${b.version === brief?.version ? " (current)" : " (superseded)"} · ${escapeHtml(b.title)}</summary><p>${escapeHtml(b.projectId)} · ${b.repoIds.length ? escapeHtml(b.repoIds.join(", ")) : "Choose exact repositories before starting"} · Workflow: ${escapeHtml(b.workflow ?? "project default")}</p><pre>${escapeHtml(b.request)}</pre><h3>Product acceptance criteria</h3><ul>${b.acceptanceCriteria.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>${b.version === brief?.version ? start + selfUpdate : ""}</details>`,
			)
			.join("") ?? "";
	const evidenceLink = (packetId: string, stale: boolean) =>
		`<a href="${taskLink}?packet=${encodeURIComponent(packetId)}#integration-evidence">${stale ? "Stale evidence" : "Exact review evidence"} · ${escapeHtml(packetId)}</a>`;
	const status =
		thread && taskLink && topic?.taskId
			? `<p><a href="${taskLink}">Task activity</a> · <strong>${chat.getStatus(topic.taskId)}</strong></p>${thread.review ? `<p>${evidenceLink(thread.review.packetId, thread.review.stale)}</p>` : ""}${thread.decisions.map(({ id, role, via, kind, status }) => `<p><a href="${taskLink}${requestFragment(id)}">${escapeHtml([...new Set([role, ...via])].map(displayRole).join(" → "))} · ${escapeHtml(displayRole(kind.replaceAll("_", "-")))} · ${escapeHtml(status)}</a></p>`).join("")}`
			: "";
	return renderDashboardPage(
		`<h1>First Mate chat</h1><p>Discussion does not start work. Start from a visible, current brief.</p>${!chat.enabled ? '<p class="alert">Starting and discussing work here requires model-backed management and local review. <a href="/tasks/new">Use existing task intake</a>.</p>' : ""}${error ? `<p role="alert" class="alert">${escapeHtml(error)}</p>` : ""}<section aria-label="Topics"><h2>Topics</h2><ul data-live-list="chat-topics">${root.topics.map((t) => `<li data-live-key="topic-${escapeHtml(t.id)}"><a href="${chatPath(t.id)}"${t.id === id ? ' aria-current="page"' : ""}>${escapeHtml(t.title)}</a>${t.taskId ? ` · ${chat.getStatus(t.taskId)}` : ""}</li>`).join("")}</ul>${chat.enabled ? `<form method="post" action="/api/chat/topics">${hidden("submissionId", randomUUID())}<label>New topic <input name="title" required maxlength="256"></label><button>Create topic</button></form>` : ""}</section>${topic ? `<section class="detail-section"><h2>${escapeHtml(topic.title)}</h2><div data-live-key="chat-state"><p>${thread.turnStatus === "retrying" ? "Manager unavailable; the saved turn will retry." : thread.turnStatus === "pending" ? "Manager turn pending." : ""}</p>${projectState}${status}</div><ol data-live-list="chat-transcript">${messages.map((m) => `<li data-live-key="message-${escapeHtml(m.id)}"><strong>${displayRole(m.role)}</strong><p class="activity-text">${escapeHtml(m.text)}</p>${taskLink && m.packetId ? `<p>${evidenceLink(m.packetId, thread.review?.packetId !== m.packetId || thread.review.stale)}</p>` : ""}</li>`).join("")}</ol><p data-live-key="chat-history-navigation">${older}</p>${composer}<section data-live-list="chat-briefs">${briefRows}</section>${projectDraft}${drafts}</section>` : root.topics.length ? "<p>Select a topic to continue the conversation.</p>" : "<p>No topics yet.</p>"}`,
		{
			currentPath: "/chat",
			cursor: error ? undefined : cursor,
			now: Date.now(),
			status: error ? 409 : 200,
		},
	);
}

async function chatInput(
	request: Request,
	form: boolean,
): Promise<Record<string, unknown>> {
	const reader = request.body?.getReader();
	if (!reader) throw new Error("Missing chat input");
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let text = "",
		bytes = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.length;
			if (bytes > 96 * 1024) throw new Error("Chat input too large");
			text += decoder.decode(chunk.value, { stream: true });
		}
		text += decoder.decode();
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	if (!form) return record(JSON.parse(text));
	const fields = Object.fromEntries(new URLSearchParams(text));
	return {
		...fields,
		briefVersion: Number(fields.briefVersion),
		expectedVersion: Number(fields.expectedVersion),
		proposal: {
			title: fields.title,
			projectId: fields.projectId,
			repoIds: fields.repoIds
				?.split(",")
				.map((s) => s.trim())
				.filter(Boolean),
			request: fields.request,
			goals: fields.goals
				?.split(/\r?\n/)
				.map((s) => s.trim())
				.filter(Boolean),
			acceptanceCriteria: fields.acceptanceCriteria
				?.split(/\r?\n/)
				.map((s) => s.trim())
				.filter(Boolean),
			workflow: fields.workflow || undefined,
		},
	};
}

export async function chatRoute(
	chat: DashboardChat | undefined,
	request: Request,
	url: URL,
	form: boolean,
	cursor: () => number,
): Promise<Response | undefined> {
	const thread = /^\/api\/chat\/threads\/([a-zA-Z0-9_-]{1,128})$/.exec(
		url.pathname,
	);
	const action =
		/^\/api\/chat\/(topics|messages|start|self-update|briefs|new-project-brief|create-project)$/.exec(
			url.pathname,
		);
	const root = url.pathname === "/api/chat",
		page = url.pathname === "/chat";
	if (!(root || page || thread || action)) return;
	const json = (value: unknown, status = 200) =>
		Response.json(value, {
			status,
			headers: {
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			},
		});
	const missing = () => new Response("Not found", { status: 404 });
	if (!chat) return missing();
	if (request.method === "GET") {
		try {
			if (root) return json(chat.getConversation());
			if (page) return chatPage(chat, url, cursor());
			if (thread) return json(chat.getThread(thread[1], readCursor(url)));
		} catch {
			return missing();
		}
	}
	if (action && request.method === "POST") {
		if (!chat.enabled)
			return json(
				{ error: "Chat requires model-backed management and local review" },
				503,
			);
		let input: Record<string, unknown> | undefined;
		try {
			input = await chatInput(request, form);
			const result = chat.mutate(action[1], input);
			return form
				? new Response(null, {
						status: 303,
						headers: {
							location: chatPath(result.threadId),
							"cache-control": "no-store",
						},
					})
				: json(result, 201);
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			const safe =
				/^(?:Brief |Start blocked:|Select |Workflow is not enrolled|Repository is not currently enrolled|Chat submission ID)/.test(
					message,
				)
					? displayText(message)
					: "Chat action was not accepted. Check the current topic, brief and enrollment.";
			if (form) {
				try {
					const destination = new URL(
						typeof input?.threadId === "string"
							? chatPath(input.threadId)
							: "/chat",
						url,
					);
					return chatPage(
						chat,
						destination,
						cursor(),
						safe,
						action[1] === "messages"
							? input
							: action[1] === "briefs"
								? input
								: undefined,
					);
				} catch {
					return missing();
				}
			}
			return json({ error: safe }, 409);
		}
	}
	return missing();
}
