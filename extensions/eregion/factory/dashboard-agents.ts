import { randomUUID } from "node:crypto";
import {
	MANAGEMENT_SAFETY,
	type FactoryAgentCatalog,
} from "./agent-catalog.js";
import type { CommandDispatcher, CommandResult } from "./commands.js";
import type { AuthenticatedActor } from "./contracts.js";
import { escapeHtml, renderDashboardPage } from "./dashboard-layout.js";
import { hidden } from "./dashboard-settings.js";
import type { DashboardFeature } from "./dashboard.js";

const budgetFields = [
	["maxTurns", "Maximum turns"],
	["maxPhaseMs", "Maximum phase duration (ms)"],
	["maxInputTokens", "Maximum input tokens"],
	["maxOutputTokens", "Maximum output tokens"],
	["maxConcurrentTurns", "Maximum concurrent turns"],
	["maxReportedCost", "Maximum reported cost (required for priced models)"],
] as const;

const agentPath = (scope: string) =>
	scope === "portfolio"
		? "/agents"
		: `/agents?project=${encodeURIComponent(scope)}`;
const stateMessage = (result: CommandResult) =>
	result.status === "fencing"
		? "Revocation recorded. Waiting for affected workers to stop before reporting it effective."
		: result.status === "blocked"
			? result.reason
			: undefined;
export function createDashboardAgents({
	catalog,
	dispatcher,
	actor,
	projects,
	cursor,
}: {
	catalog: FactoryAgentCatalog;
	dispatcher: CommandDispatcher;
	actor: AuthenticatedActor;
	projects: () => string[];
	cursor: () => number;
}): DashboardFeature {
	const scopes = () =>
		["portfolio", ...projects()].filter((scope) =>
			catalog.canView(actor, scope),
		);
	const view = async (scope: string) => ({
		readiness: await catalog.piReadiness(actor, scope),
		scope,
		scopes: scopes(),
		profiles: catalog.getAgentCatalog(actor, scope),
		capabilities: dispatcher.capabilities(actor, scope),
		fencing: dispatcher
			.fencing()
			.filter(
				(job) =>
					catalog.canView(actor, job.projectId) &&
					(scope === "portfolio" || job.projectId === scope),
			),
	});
	async function page(
		scope: string,
		options: { status?: number; message?: string } = {},
	) {
		const { profiles, capabilities, fencing, readiness } = await view(scope);
		const cards = profiles
			.map((profile) => {
				const {
					agentId,
					stage,
					model,
					revision,
					skills,
					tools,
					systemPrompt,
					policyVersion,
					provenance,
					availableSkills,
					hosted,
				} = profile;
				const capability = capabilities.find(
					(item) => item.agentId === agentId,
				);
				const base =
					hidden("scope", scope) +
					hidden("agentId", agentId) +
					hidden("expectedRevision", revision);
				const toolControl = (
					tool: string,
					action: "permission.request" | "permission.revoke",
				) =>
					`<form method="post" action="/api/agents/changes">${base + hidden("action", action) + hidden("tool", tool) + hidden("expectedPolicyVersion", policyVersion) + hidden("nonce", randomUUID())}<button>${action === "permission.request" ? "Request grant" : "Revoke"}: ${escapeHtml(tool)}</button></form>`;
				const prompt = systemPrompt.endsWith(`\n${MANAGEMENT_SAFETY}`)
					? systemPrompt.slice(0, -MANAGEMENT_SAFETY.length - 1)
					: systemPrompt;
				const brokered = catalog.usesPiBroker(agentId);
				const selection =
					brokered && catalog.operator(actor)
						? `<p>Pi model readiness: ${escapeHtml(readiness.agents[agentId] ?? "model-unavailable")}</p>${
								readiness.models.some(({ available }) => available)
									? `<form method="post" action="/api/agents/changes">${base + hidden("action", "model.select") + hidden("nonce", randomUUID())}<label>Owner-enrolled Pi model <select name="model" required><option value="">Select a model</option>${readiness.models
											.map((row) => {
												const id = `${row.provider}/${row.id}`;
												return `<option value="${escapeHtml(id)}"${id === model ? " selected" : ""}${row.available ? "" : " disabled"}>${escapeHtml(id)}${row.reason ? ` (${escapeHtml(row.reason)})` : ""}</option>`;
											})
											.join(
												"",
											)}</select></label><button>Apply to new turns</button></form>`
									: ""
							}`
						: "";
				const hostedControl =
					!brokered && catalog.usesHostedWorkerBroker(agentId)
						? `<p>Worker: ${escapeHtml(readiness.agents[agentId] ?? (hosted ? "hosted Pi" : "offline-image-model"))}${hosted ? ` · budget v${hosted.budgetRevision}` : ""}. Selections apply only to new attempts.</p>${hosted ? `<dl>${budgetFields.map(([key, label]) => `<dt>${label}</dt><dd>${hosted.budget[key] ?? "Not reported"}</dd>`).join("")}</dl>` : ""}${
								catalog.operator(actor) && profile.editable
									? `${
											catalog.hostedWorkerAvailable(agentId, scope) &&
											readiness.models.some(
												({ available, hostedEligible }) =>
													available && hostedEligible !== false,
											)
												? `<details><summary>Select hosted builder model</summary><form method="post" action="/api/agents/changes">${base + hidden("action", "hosted-worker.select") + hidden("nonce", randomUUID()) + hidden("budgetRevision", catalog.nextHostedBudgetRevision(agentId, scope))}<label>Allowlisted model <select name="model" required><option value="">Select a model</option>${readiness.models
														.filter(
															({ available, hostedEligible }) =>
																available && hostedEligible !== false,
														)
														.map((row) => {
															const id = `${row.provider}/${row.id}`;
															return `<option value="${escapeHtml(id)}"${id === model ? " selected" : ""}>${escapeHtml(id)}${row.reportsCost ? " (cost ceiling required)" : ""}</option>`;
														})
														.join(
															"",
														)}</select></label>${budgetFields.map(([key, label]) => `<label>${label} <input type="number" name="${key}" step="${key === "maxReportedCost" ? "any" : "1"}" value="${hosted?.budget[key] ?? ""}"${key === "maxReportedCost" ? "" : ' min="1" required'}></label>`).join("")}<button>Apply to new attempts</button></form></details>`
												: ""
										}${hosted ? `<form method="post" action="/api/agents/changes">${base + hidden("action", "hosted-worker.revoke") + hidden("nonce", randomUUID())}<button>Revoke hosted model and stop affected jobs</button></form>` : ""}`
									: ""
							}`
						: "";
				return `<article class="decision-card" data-live-key="agent-${escapeHtml(agentId)}" data-config-version="${revision}:${policyVersion}"><h2>${escapeHtml(agentId)}</h2><p class="meta">${escapeHtml(stage)} · ${escapeHtml(scope)} · profile v${revision} · policy v${policyVersion} · <code>${escapeHtml(profile.digest.slice(0, 16))}</code></p><dl><dt>Model</dt><dd>${escapeHtml(model ?? "Installed worker model, resolved in the image")} · ${escapeHtml(provenance.model)}</dd><dt>Tools</dt><dd>${tools.map((tool) => `<code>${escapeHtml(tool)}</code>`).join(", ") || "No direct tools"} · ${escapeHtml(provenance.tools)}</dd><dt>Ordered skills</dt><dd>${skills.map(({ id, digest }) => `<code>${escapeHtml(id)}</code> <small>${escapeHtml(digest.slice(0, 16))}</small>`).join(", ") || "None"} · ${escapeHtml(provenance.skills)}</dd></dl>${selection}${hostedControl}<details><summary>Effective system prompt · ${escapeHtml(provenance.prompt)}</summary><pre>${escapeHtml(systemPrompt)}</pre></details>${profile.unavailable ? `<p>${escapeHtml(profile.unavailable)}</p>` : ""}${profile.editable ? `<details><summary>Edit for new runs</summary><form method="post" action="/api/agents/changes">${base + hidden("action", "profile.change") + hidden("nonce", randomUUID())}<label>System prompt <textarea maxlength="24576" name="systemPrompt">${escapeHtml(prompt)}</textarea></label>${brokered ? "" : `<label>Model <input name="model" maxlength="512" value="${escapeHtml(model ?? "")}"></label>`}${availableSkills.length ? `<label>Ordered packaged skill IDs (comma separated: ${escapeHtml(availableSkills.join(", "))}) <input name="skills" value="${escapeHtml(skills.map((s) => s.id).join(", "))}"></label>` : ""}<button>Save for new runs</button></form></details>` : ""}${capability?.requestGrant.map((tool) => toolControl(tool, "permission.request")).join("") ?? ""}${capability?.revokeGrant.map((tool) => toolControl(tool, "permission.revoke")).join("") ?? ""}</article>`;
			})
			.join("");
		return renderDashboardPage(
			`<section><header class="production-heading"><p class="instrument-label">Factory configuration</p><h1>Agents</h1><p>Profile edits apply to new runs; a resumed run keeps its pinned revisions. Capability increases need an exact decision in the operator inbox. A shell-capable role is not made read-only merely by hiding file editing tools.</p>${readiness.projects === "no-projects" ? "<p>No projects enrolled. This factory is idle.</p>" : ""}${readiness.broker !== "not-enrolled" ? `<p>Pi broker: ${escapeHtml(readiness.broker)}. Sign in or rotate credentials outside the dashboard using Pi under the dedicated broker account, then restart the broker. Provider entitlements, quota and billing depend on the selected login.</p>` : ""}</header><nav aria-label="Agent scope">${scopes()
				.map(
					(item) =>
						`<a href="${escapeHtml(agentPath(item))}"${scope === item ? ' aria-current="page"' : ""}>${escapeHtml(item === "portfolio" ? "Portfolio" : item)}</a>`,
				)
				.join(
					" · ",
				)}</nav>${options.message ? `<p role="status" class="alert">${escapeHtml(options.message)}</p>` : ""}<div data-live-key="agent-fencing">${fencing.length ? `<p class="alert">Revocation fencing: ${fencing.map((row) => `${escapeHtml(row.projectId)}/${escapeHtml(row.jobId)}`).join(", ")}. Waiting for confirmed worker exit.</p>` : ""}</div><div data-live-list="agent-cards">${cards}</div></section>`,
			{
				currentPath: "/agents",
				cursor: cursor(),
				status: options.status,
				nextExpiry: Date.now() + 5000,
			},
		);
	}
	return async (request, url, { form, json, redirect }) => {
		if (
			!["/agents", "/api/agents", "/api/agents/changes"].includes(url.pathname)
		)
			return;
		try {
			const scope = url.searchParams.get("project") ?? "portfolio";
			if (request.method === "GET") {
				if (url.pathname === "/agents") return page(scope);
				if (url.pathname === "/api/agents") return json(await view(scope));
			}
			if (request.method !== "POST" || url.pathname !== "/api/agents/changes")
				return;
			if (!form) {
				const result = await dispatcher.dispatchCommand(
					actor,
					await request.json(),
				);
				return json(
					result,
					result.status === "blocked"
						? 409
						: result.status === "pending" || result.status === "fencing"
							? 202
							: 200,
				);
			}
			const fields = await request.formData();
			const action = fields.get("action");
			const formScope = fields.get("scope");
			if (typeof formScope !== "string" || !catalog.canView(actor, formScope))
				return json({ error: "Unknown agent scope" }, 400);
			const common = {
				action,
				scope: formScope,
				agentId: fields.get("agentId"),
				nonce: fields.get("nonce"),
				expectedRevision: Number(fields.get("expectedRevision")),
			};
			const skills = fields.get("skills");
			const modelSelection = String(fields.get("model") ?? "");
			const slash = modelSelection.indexOf("/");
			const result = await dispatcher.dispatchCommand(
				actor,
				action === "profile.change"
					? {
							...common,
							patch: {
								systemPrompt: fields.get("systemPrompt"),
								...(fields.get("model") ? { model: fields.get("model") } : {}),
								...(typeof skills === "string"
									? {
											skills: skills
												.split(",")
												.map((value) => value.trim())
												.filter(Boolean),
										}
									: {}),
							},
						}
					: action === "hosted-worker.revoke"
						? common
						: action === "hosted-worker.select"
							? {
									...common,
									profile: {
										transport: "pi-broker",
										model: modelSelection,
										budgetRevision: Number(fields.get("budgetRevision")),
										budget: Object.fromEntries(
											budgetFields
												.filter(
													([key]) =>
														key !== "maxReportedCost" || fields.get(key),
												)
												.map(([key]) => [key, Number(fields.get(key))]),
										),
									},
								}
							: action === "model.select" && slash > 0
								? {
										...common,
										provider: modelSelection.slice(0, slash),
										model: modelSelection.slice(slash + 1),
									}
								: {
										...common,
										tool: fields.get("tool"),
										expectedPolicyVersion: Number(
											fields.get("expectedPolicyVersion"),
										),
									},
			);
			if (result.status === "pending")
				return redirect(
					`/decisions#request-${encodeURIComponent(result.decisionId)}`,
				);
			if (result.status === "blocked" || result.status === "fencing")
				return page(formScope, {
					message: stateMessage(result),
					status: result.status === "fencing" ? 202 : 409,
				});
			return redirect(agentPath(formScope));
		} catch {
			return json({ error: "Agent request was not accepted" }, 400);
		}
	};
}
