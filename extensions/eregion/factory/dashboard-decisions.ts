import { createHash } from "node:crypto";
import type { DecisionRequest } from "./contracts.js";
import {
	escapeHtml,
	requestAnchor,
	requestFragment,
	scopedPath,
	taskPath,
} from "./dashboard-layout.js";
import type { DashboardServices } from "./dashboard.js";
import type {
	DashboardRequestView,
	DashboardView,
} from "./dashboard-view-model.js";

const kindLabel: Record<DecisionRequest["kind"], string> = {
	clarification: "Clarification",
	permission: "Permission",
	improvement: "Improvement proposal",
	canary: "Canary operation",
	local_review: "Local review",
	release: "Release approval",
};

function renderOperation(request: DecisionRequest): string {
	switch (request.kind) {
		case "release":
			return `<p>Packet <code>${escapeHtml(request.payload.packetId)}</code> v${request.payload.packetVersion}</p><ol>${request.payload.actions.map(({ operation, target, candidate }) => `<li><strong>${escapeHtml(operation)} · ${escapeHtml(target)}</strong> · ${escapeHtml(candidate.repoId)}<br>Head <code>${escapeHtml(candidate.headSha)}</code> · base <code>${escapeHtml(candidate.baseSha)}</code></li>`).join("")}</ol>`;
		case "local_review":
			return `<p>Accept packet <code>${escapeHtml(request.payload.packetId)}</code> v${request.payload.packetVersion} · candidate set <code>${escapeHtml(request.payload.candidateSetDigest)}</code></p>`;
		case "improvement":
			return `<p>Enqueue proposal <code>${escapeHtml(request.payload.proposalId)}</code> v${request.payload.proposalVersion} for ${escapeHtml(request.payload.targetResource)}</p>`;
		case "canary":
			return `<p>${canaryAction(request.payload.operation)} · ${escapeHtml(request.payload.resourceId)} · revision <code>${escapeHtml(request.payload.revision)}</code>${request.payload.digest ? ` · digest <code>${escapeHtml(request.payload.digest)}</code>` : ""}</p>`;
		case "permission":
			if (request.payload.operation === "design_signoff") {
				const { previewRevision, previewDigest } = request.payload.scope;
				return `<p>Design sign-off · preview revision ${previewRevision} · digest <code>${escapeHtml(previewDigest)}</code></p>`;
			}
			return request.payload.operation === "dependency-access"
				? `<p>Allow dependency access to registry <code>${escapeHtml(request.payload.scope.registry)}</code></p>`
				: `<p>Allow one retry for job <code>${escapeHtml(request.payload.scope.jobId)}</code></p>`;
		case "clarification":
			return "";
	}
}

function canaryAction(
	operation: Extract<
		DecisionRequest,
		{ kind: "canary" }
	>["payload"]["operation"],
): string {
	return {
		activate_factory_resource: "Activate pilot canary",
		restore_factory_resource: "Restore known-good guidance",
		promote_factory_resource: "Promote measured guidance",
	}[operation];
}

function decisionForm(
	request: DecisionRequest,
	destination: "inbox" | "task",
	projectId?: string,
): string {
	const action = `/api/requests/${encodeURIComponent(request.requestId)}/resolve`;
	const deny = (label: string) =>
		`<button class="button--deny" name="action" value="deny">${label}</button>`;
	const controls =
		request.kind === "clarification"
			? `${request.payload.questions
					.map(({ id, text, options, allowFreeform }) => {
						const name = `answer.${escapeHtml(id)}`;
						return `<label>${escapeHtml(text)} ${allowFreeform === false ? `<select required name="${name}"><option value="">Choose an answer</option>${options?.map((option) => `<option>${escapeHtml(option)}</option>`).join("") ?? ""}</select>` : `<input required name="${name}" maxlength="8192">${options?.length ? `<small>Options: ${options.map(escapeHtml).join(", ")}</small>` : ""}`}</label>`;
					})
					.join("")}<button name="action" value="answer">Answer</button>`
			: request.kind === "permission" &&
					request.payload.operation === "design_signoff"
				? `<p><a href="/api/requests/${encodeURIComponent(request.requestId)}/preview" target="_blank" rel="noopener noreferrer">View static preview</a></p><button name="action" value="approve">Approve this preview</button> ${deny("Reject design")} <label>Revision feedback <input name="feedback" maxlength="4096"></label> <button name="action" value="revise">Request revision</button>`
				: `<button name="action" value="approve">${request.kind === "local_review" ? "Accept exact packet" : request.kind === "canary" ? canaryAction(request.payload.operation) : "Approve"}</button> ${deny(request.kind === "local_review" ? "Needs work" : "Deny")}`;
	return `<form method="post" action="${action}"><input type="hidden" name="version" value="${request.version}"><input type="hidden" name="${destination === "task" ? "returnToTask" : "returnToInbox"}" value="yes">${projectId === undefined ? "" : `<input type="hidden" name="returnProject" value="${escapeHtml(projectId)}">`}${controls}</form>`;
}

function renderDecisionCard(
	item: DashboardRequestView,
	options: {
		state: "actionable" | "waiting" | "history" | "approved";
		section?: "inbox" | "task";
		projectId?: string;
		apply?: boolean;
	},
): string {
	const { request } = item;
	const { state, section = "inbox", projectId } = options;
	const expiry = new Date(request.expiresAt).toISOString();
	const taskLink =
		item.taskId && section !== "task"
			? `<a href="${scopedPath(taskPath(item.taskId), projectId)}${requestFragment(request.requestId)}">${escapeHtml(item.taskTitle ?? item.taskId)}</a>`
			: "";
	const resourceLink =
		request.kind === "improvement" || request.kind === "canary"
			? `<a href="${scopedPath("/operations", item.projectId)}#${request.kind === "improvement" ? "improvement-review" : "canaries"}">${request.kind === "improvement" ? "Improvement review" : "Canaries"}</a>`
			: "";
	const location = [taskLink, resourceLink].filter(Boolean).join(" · ");
	const operation =
		state === "approved" && options.apply
			? `<form method="post" action="/api/requests/${encodeURIComponent(request.requestId)}/apply-release"><input type="hidden" name="${section === "task" ? "returnToTask" : "returnToInbox"}" value="yes">${projectId === undefined ? "" : `<input type="hidden" name="returnProject" value="${escapeHtml(projectId)}">`}<button class="button--deny">Apply approved release or reconcile</button></form>`
			: "";
	const label =
		state === "actionable"
			? "Needs your decision"
			: state === "waiting"
				? "Pending with someone else"
				: state === "approved"
					? "Approved"
					: request.status === "pending"
						? "Expired"
						: request.status === "resolved"
							? "Resolved"
							: "Cancelled";
	const binding = createHash("sha256")
		.update(
			JSON.stringify([
				request.version,
				request.scope,
				request.payload,
				request.assignee,
				request.expiresAt,
			]),
		)
		.digest("hex");
	return `<article class="decision-card" id="${escapeHtml(requestAnchor(request.requestId))}" data-live-key="${escapeHtml(requestAnchor(request.requestId))}" data-state="${state}" data-binding="${binding}"><p class="status status--${state === "actionable" ? "warning" : "neutral"}">${label}</p><h3>${kindLabel[request.kind]}</h3><p>${escapeHtml(request.reason)}</p><p class="meta">From ${escapeHtml(request.requester.id)} (${escapeHtml(request.requester.role)})${request.thread ? ` · Via ${escapeHtml(item.origin)} · Origin: ${escapeHtml(request.thread.origin.requester.id)}` : ""}<br>Assigned to ${escapeHtml(item.currentAssignee)}${request.thread ? ` · ${escapeHtml(request.thread.stage)}` : ""}</p><p><strong>${escapeHtml(item.projectId)}</strong>${location ? ` · ${location}` : ""} · exact scope: ${escapeHtml(item.scope)}${request.scope.repoId ? ` · ${escapeHtml(request.scope.repoId)}` : ""}${request.scope.jobId ? ` · job <code>${escapeHtml(request.scope.jobId)}</code>` : ""}</p><p class="meta">Request version ${request.version} · Expires <time datetime="${expiry}">${expiry.replace("T", " ").slice(0, 16)} UTC</time></p>${renderOperation(request)}${state === "actionable" ? decisionForm(request, section, projectId) : operation}<details><summary>Request details${request.thread ? " and routing history" : ""}</summary><p>Scope: <code>${escapeHtml(JSON.stringify(request.scope))}</code></p><pre>${escapeHtml(JSON.stringify(request.payload, null, 2))}</pre>${request.thread?.turns.map(({ role, reason }) => `<p>${escapeHtml(role)}: ${escapeHtml(reason)}</p>`).join("") ?? ""}${request.thread?.escalation ? `<pre>${escapeHtml(JSON.stringify(request.thread.escalation, null, 2))}</pre>` : ""}${request.resolution ? `<p>Resolved by ${escapeHtml(request.resolution.actor.id)} (${escapeHtml(request.resolution.actor.role)})</p><pre>${escapeHtml(JSON.stringify(request.resolution.decision, null, 2))}</pre>` : ""}</details></article>`;
}

export function renderDecisionInbox(
	view: DashboardView,
	services: DashboardServices,
	projectId?: string,
	task = false,
): string {
	const section = task ? "task" : "inbox";
	const group = (
		id: string,
		title: string,
		items: DashboardRequestView[],
		state: Parameters<typeof renderDecisionCard>[1]["state"],
		empty: string,
	) =>
		`<section id="${id}"><h2>${title}</h2><div data-live-list="${id}">${items.map((item) => renderDecisionCard(item, { state, section, projectId, apply: Boolean(services.applyRelease) })).join("") || `<p class="empty">${empty}</p>`}</div></section>`;
	return `${group("actionable", "Needs your decision", view.actionableRequests, "actionable", "You’re caught up.")}${group("waiting-decisions", "Pending with someone else", view.waitingRequests, "waiting", "No requests are with someone else.")}${group("approved-releases", "Approved release operations", services.applyRelease ? view.approvedReleaseRequests : [], "approved", "No release operations to apply.")}${group("decision-history", "Decision history", services.applyRelease ? view.historyRequests : [...view.historyRequests, ...view.approvedReleaseRequests], "history", "No expired or resolved decisions.")}`;
}
