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
	agent_permission: "Agent capability grant",
	improvement: "Improvement proposal",
	canary: "Canary operation",
	update_install: "Self-update installation",
	local_review: "Local review",
	release: "Release approval",
};

function renderOperation(request: DecisionRequest): string {
	switch (request.kind) {
		case "release":
			return `<p>Packet <code>${escapeHtml(request.payload.packetId)}</code> v${request.payload.packetVersion}</p><ol>${request.payload.actions.map(({ operation, target, candidate }) => `<li><strong>${escapeHtml(operation)} · ${escapeHtml(target)}</strong> · ${escapeHtml(candidate.repoId)}<br>Head <code>${escapeHtml(candidate.headSha)}</code> · base <code>${escapeHtml(candidate.baseSha)}</code></li>`).join("")}</ol>`;
		case "update_install":
			return `<p>Install exact candidate <code>${escapeHtml(request.payload.candidateId)}</code> · package <code>${escapeHtml(request.payload.artifactDigest)}</code> · base <code>${escapeHtml(request.payload.baseReleaseId)}</code></p>`;
		case "local_review":
			return `<p>Accept packet <code>${escapeHtml(request.payload.packetId)}</code> v${request.payload.packetVersion} · candidate set <code>${escapeHtml(request.payload.candidateSetDigest)}</code></p>`;
		case "improvement":
			return `<p>Enqueue proposal <code>${escapeHtml(request.payload.proposalId)}</code> v${request.payload.proposalVersion} for ${escapeHtml(request.payload.targetResource)}</p>`;
		case "canary":
			return `<p>${canaryAction(request.payload.operation)} · ${escapeHtml(request.payload.resourceId)} · revision <code>${escapeHtml(request.payload.revision)}</code>${request.payload.digest ? ` · digest <code>${escapeHtml(request.payload.digest)}</code>` : ""}</p>`;
		case "agent_permission": {
			const {
				agentId,
				projectId,
				tool,
				profileRevision,
				before,
				after,
				beforeTools,
				afterTools,
			} = request.payload;
			return `<p>Grant <code>${escapeHtml(tool)}</code> to <strong>${escapeHtml(agentId)}</strong> in <strong>${escapeHtml(projectId)}</strong> · profile v${profileRevision}</p><p>Policy v${before.version}: ${escapeHtml(before.grants.join(", ") || "no optional tools")} → v${after.version}: ${escapeHtml(after.grants.join(", ") || "no optional tools")}</p><p>Effective tools before: <code>${escapeHtml(beforeTools.join(", ") || "none")}</code><br>Effective tools after: <code>${escapeHtml(afterTools.join(", ") || "none")}</code></p>${request.agentConfirmation ? `<p>Confirmation outcome: <strong>${escapeHtml(request.agentConfirmation.outcome)}</strong> · ${new Date(request.agentConfirmation.confirmedAt).toISOString()}</p>` : ""}`;
		}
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
				? `<p><a href="/api/requests/${encodeURIComponent(request.requestId)}/preview" target="_blank" rel="noopener noreferrer">View static preview</a></p><button name="action" value="approve">Approve this preview</button> ${deny("Reject design")} <label>Revision feedback <input name="feedback" maxlength="4096"></label> <button class="button--secondary" name="action" value="revise">Request revision</button>`
				: request.kind === "agent_permission"
					? `<input type="hidden" name="grantBinding" value="${escapeHtml(request.payload.binding)}"><button name="action" value="approve">Confirm exact grant</button> ${deny("Deny grant")}`
					: `<button name="action" value="approve">${request.kind === "update_install" ? "Approve and queue exact installation" : request.kind === "local_review" ? "Accept exact packet" : request.kind === "canary" ? canaryAction(request.payload.operation) : request.kind === "release" ? "Approve exact release actions" : request.kind === "improvement" ? "Approve proposal" : request.payload.operation === "add_one_retry" ? "Allow one retry" : "Allow registry access"}</button> ${deny(request.kind === "local_review" ? "Needs work" : "Deny")}`;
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
	return `<article class="decision-card" id="${escapeHtml(requestAnchor(request.requestId))}" data-live-key="${escapeHtml(requestAnchor(request.requestId))}" data-progress-decision="${escapeHtml(request.requestId)}" data-state="${state}" data-binding="${binding}"><p class="decision-kicker"><span class="status status--${state === "actionable" ? "warning" : "neutral"}">${label}</span> · ${kindLabel[request.kind]}</p><h3>${escapeHtml(request.reason)}</h3><p><strong>${escapeHtml(item.projectId)}</strong>${location ? ` · ${location}` : ""} · ${escapeHtml(item.scope)}${request.scope.repoId ? ` · ${escapeHtml(request.scope.repoId)}` : ""}</p><p class="decision-routing">From ${escapeHtml(request.requester.id)} <span class="meta">(${escapeHtml(request.requester.role)})</span>${request.thread ? `<br>Via ${escapeHtml(item.origin)} <span class="meta">(origin: ${escapeHtml(request.thread.origin.requester.id)})</span>` : ""}<br>Assigned to ${escapeHtml(item.currentAssignee)}${request.thread ? ` <span class="meta">(${escapeHtml(request.thread.stage)})</span>` : ""}</p><div class="decision-confirmation">${renderOperation(request)}<p class="meta">Request version ${request.version} · Expires <time datetime="${expiry}">${expiry.replace("T", " ").slice(0, 19)} UTC</time></p>${state === "actionable" ? decisionForm(request, section, projectId) : operation}</div><details><summary>Request details${request.thread ? " and routing history" : ""}</summary><p>Scope: <code>${escapeHtml(JSON.stringify(request.scope))}</code></p><pre>${escapeHtml(JSON.stringify(request.payload, null, 2))}</pre>${request.thread?.turns.map(({ role, reason }) => `<p>${escapeHtml(role)}: ${escapeHtml(reason)}</p>`).join("") ?? ""}${request.thread?.escalation ? `<pre>${escapeHtml(JSON.stringify(request.thread.escalation, null, 2))}</pre>` : ""}${request.resolution ? `<p>Resolved by ${escapeHtml(request.resolution.actor.id)} (${escapeHtml(request.resolution.actor.role)})</p><pre>${escapeHtml(JSON.stringify(request.resolution.decision, null, 2))}</pre>` : ""}</details></article>`;
}

export function renderDecisionInbox(
	view: DashboardView,
	services: DashboardServices,
	projectId?: string,
	task = false,
	portion: "all" | "current" | "history" = "all",
): string {
	const section = task ? "task" : "inbox";
	const group = (
		id: string,
		title: string,
		items: DashboardRequestView[],
		state: Parameters<typeof renderDecisionCard>[1]["state"],
		empty: string,
	) => {
		const cards = `<div data-live-list="${id}">${items.map((item) => renderDecisionCard(item, { state, section, projectId, apply: Boolean(services.applyRelease) })).join("") || `<p class="empty">${empty}</p>`}</div>`;
		return state === "history" || state === "waiting"
			? `<details class="decision-secondary" id="${id}"><summary data-live-key="${id}-count">${title} (${items.length})</summary>${cards}</details>`
			: `<section class="decision-queue" id="${id}"><div data-live-key="${id}-heading">${(!task && state === "actionable") || items.length ? `<h2>${title} <span class="meta">· ${items.length}</span></h2>` : ""}</div>${cards}</section>`;
	};
	const current =
		portion === "history"
			? ""
			: group(
					"actionable",
					"Needs your decision",
					view.actionableRequests,
					"actionable",
					task ? "" : "No decisions owed.",
				);
	const secondary =
		portion === "current"
			? ""
			: `${services.applyRelease ? group("approved-releases", "Approved release operations", view.approvedReleaseRequests, "approved", "No release operations to apply.") : ""}${group("waiting-decisions", "Pending with someone else", view.waitingRequests, "waiting", "No requests are with someone else.")}${group("decision-history", "Decision history", services.applyRelease ? view.historyRequests : [...view.historyRequests, ...view.approvedReleaseRequests], "history", "No expired or resolved decisions.")}`;
	return current + secondary;
}
