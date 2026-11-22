import copy from "./dashboard-display-copy.json" with { type: "json" };
import type { DecisionScope } from "./contracts.js";
import {
	escapeHtml as h,
	renderDashboardPage,
	taskPath,
} from "./dashboard-layout.js";
import type { DashboardFeature } from "./dashboard.js";
import type { FactoryStore } from "./store.js";
import type { UpdateJournalEntry } from "./update-journal.js";

export function renderUpdates(
	entries: readonly UpdateJournalEntry[],
	canWithdraw = false,
): string {
	return entries
		.map((row) => {
			const action = row.status === "blocked" || row.status === "rolled-back";
			const { title, taskId, packetId, approver, proposalId } = row.evidence;
			const review = `${taskPath(taskId)}?packet=${encodeURIComponent(packetId)}`;
			const version =
				row.status === "installed"
					? row.candidate.releaseId
					: row.status === "rolled-back"
						? row.previous.manifest.releaseId
						: "Pending";
			const withdrawable =
				canWithdraw &&
				(row.status === "queued" || (row.status === "deferred" && row.resumed));
			return `<article class="decision-card"><h2>${h(title)}</h2><p><a href="${taskPath(taskId)}">Task</a> · <a href="${review}">Exact review evidence</a>${proposalId ? ` · Proposal <code>${h(proposalId)}</code>` : ""}</p><p>Approval: ${h(approver.id)} (${h(approver.role)}) · Queued ${h(new Date(row.intent.createdAt).toISOString())}</p><p>${row.status === "installed" ? `<span role="status">${h(copy.updatesSuccess)}</span>` : h(row.status)} · Release ${h(version)} · ${action ? "Operator action required" : "No operator action required"}</p>${row.blocker ? `<p>${h(row.blocker)}</p>` : ""}<p>Package <code>${h(row.intent.artifactDigest)}</code></p>${withdrawable ? `<form method="post" action="/api/updates/${encodeURIComponent(row.operationId)}/withdraw"><button class="button--deny">Withdraw update</button></form>` : ""}</article>`;
		})
		.join("");
}

export function createDashboardUpdates(options: {
	store: FactoryStore;
	history?: () => Promise<UpdateJournalEntry[]>;
	withdraw?: (id: string) => Promise<void>;
	allowsScope(scope: DecisionScope): boolean;
}): DashboardFeature {
	return async (request, url, { redirect }) => {
		const { store, allowsScope } = options;
		const withdraw = /^\/api\/updates\/([a-zA-Z0-9_-]{1,128})\/withdraw$/.exec(
			url.pathname,
		);
		if (withdraw && request.method === "POST" && options.withdraw) {
			const intent = store.updateInstallIntent(withdraw[1]);
			const decision = intent && store.getDecision(intent.requestId);
			if (!decision || !allowsScope(decision.scope))
				return new Response("Update not found", { status: 404 });
			try {
				await options.withdraw(withdraw[1]);
				return redirect("/updates");
			} catch {
				return new Response(
					"Update could not be withdrawn; refresh its history",
					{ status: 409 },
				);
			}
		}
		if (request.method !== "GET" || url.pathname !== "/updates") return;
		const rows = await options.history?.().catch(() => null);
		const selected = url.searchParams.get("project");
		const visible = (scope: DecisionScope) =>
			(!selected || selected === scope.projectId) && allowsScope(scope);
		const entries = (rows ?? []).filter(({ evidence }) => visible(evidence));
		const tracked = new Set(entries.map(({ evidence }) => evidence.taskId));
		const requests = store
			.decisions()
			.filter(({ kind }) => kind === "update_install");
		const tasks = store
			.tasks()
			.filter(
				(task) =>
					task.selfUpdate &&
					visible({ projectId: task.projectId, taskId: task.id }),
			);
		const pending = tasks
			.filter(
				({ id }) =>
					!tracked.has(id) ||
					requests.some(
						({ scope, status }) => scope.taskId === id && status === "pending",
					),
			)
			.reverse()
			.map((task) => {
				const decisions = requests.filter(
					({ scope }) => scope.taskId === task.id,
				);
				const decision =
					decisions.find(({ status }) => status === "pending") ??
					decisions.at(-1);
				const intent =
					decision && store.updateInstallIntentForRequest(decision.requestId);
				const status =
					intent?.status ??
					(decision?.resolution?.decision.action === "deny"
						? "Denied"
						: decision
							? "Awaiting operator review"
							: task.state);
				return `<article class="decision-card"><h2><a href="${taskPath(task.id)}">${h(task.title)}</a></h2><p>${h(status)}${task.blocker ? ` · ${h(task.blocker)}` : ""}</p>${options.withdraw && intent?.status === "queued" ? `<form method="post" action="/api/updates/${encodeURIComponent(intent.intentId)}/withdraw"><button class="button--deny">Withdraw update</button></form>` : ""}</article>`;
			})
			.join("");
		const sponsored = new Set(tasks.map((task) => task.selfUpdate?.proposalId));
		const proposals = store
			.improvementProposals()
			.filter(
				(proposal) =>
					proposal.subject?.kind === "self-fix" &&
					!sponsored.has(proposal.proposalId) &&
					visible({
						taskId: proposal.proposalId,
						projectId: proposal.projectId,
					}),
			)
			.map(
				(proposal) =>
					`<article class="decision-card"><h2>Proposed self-fix</h2><p>${h(proposal.observedPattern)}</p><p>Proposal <code>${h(proposal.proposalId)}</code> · Not started. <a href="/chat">Open a brief</a> for an operator start if delegation does not apply.</p></article>`,
			)
			.join("");
		return renderDashboardPage(
			`<h1>${h(copy.updatesHeading)}</h1>${rows === undefined ? "<p>Installation is disabled: no owner-controlled updater is enrolled.</p>" : rows === null ? '<p role="status">Trusted updater history is temporarily unavailable.</p>' : ""}${renderUpdates(entries.slice().reverse(), Boolean(options.withdraw))}${pending}${proposals}${!entries.length && !pending && !proposals ? `<p class="empty">${h(copy.updatesEmpty)}</p>` : ""}`,
			{ currentPath: "/updates", projectId: selected ?? undefined },
		);
	};
}
