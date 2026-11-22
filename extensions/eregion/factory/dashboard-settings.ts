import { randomUUID } from "node:crypto";
import type { AuthenticatedActor } from "./contracts.js";
import type { CommandDispatcher } from "./commands.js";
import { escapeHtml, renderDashboardPage } from "./dashboard-layout.js";
import type { DashboardFeature } from "./dashboard.js";
import type {
	FactorySettingsService,
	SettingsView,
} from "./settings-service.js";

export const hidden = (name: string, value: unknown) =>
	`<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
const appMode = {
	live: "Live",
	"new-run": "New runs only",
	restart: "Restart pending in foreground",
	supervisor: "Requires supervisor",
};
function render(
	view: SettingsView,
	cursor: number,
	options: {
		status?: number;
		message?: string;
		draft?: {
			key: string;
			value: string;
			revision: number;
			stagedRevision?: number;
			nonce: string;
		};
	} = {},
) {
	const { draft, status, message } = options;
	const stage = view.serviceChange;
	const batch = `<details data-live-key="settings-batch" data-config-version="${view.revision}:${stage?.stagedRevision ?? 0}"><summary>Edit an atomic settings batch</summary><p>Use JSON keys from the inventory. Optional sections can be unset with <code>null</code>. Batches containing credentials are never echoed.</p><form method="post" action="/api/settings/changes">${hidden("key", "__batch")}${hidden("expectedRevision", view.revision)}${stage ? hidden("expectedStagedRevision", stage.stagedRevision) : ""}${hidden("submissionId", randomUUID())}<label>Settings patch <textarea required maxlength="48000" name="value" placeholder='{"model":"provider/model"}'></textarea></label><button>${stage ? "Save batch or replace pending stage" : "Save batch"}</button></form></details>`;
	const cards = view.entries
		.map((entry) => {
			const revision =
				draft?.key === entry.key ? draft.revision : view.revision;
			const nonce = draft?.key === entry.key ? draft.nonce : randomUUID();
			const stagedRevision =
				draft?.key === entry.key ? draft.stagedRevision : stage?.stagedRevision;
			const effective =
				entry.value === undefined
					? ""
					: entry.input === "text"
						? String(entry.value)
						: JSON.stringify(entry.value, null, 2);
			const edited = entry.writeOnly
				? ""
				: draft?.key === entry.key
					? draft.value
					: effective;
			const button = entry.writeOnly
				? "Replace secret"
				: entry.applyMode === "restart" || entry.applyMode === "supervisor"
					? stage
						? "Replace pending stage"
						: "Stage change"
					: "Save change";
			const input = entry.writeOnly
				? '<input required type="password" name="value" maxlength="4096" autocomplete="new-password">'
				: `<textarea required maxlength="48000" name="value">${escapeHtml(edited)}</textarea>`;
			const stale =
				draft?.key === entry.key &&
				(revision !== view.revision ||
					stagedRevision !== stage?.stagedRevision);
			return `<article class="decision-card" data-live-key="setting-${escapeHtml(entry.key)}" data-config-version="${view.revision}:${stage?.stagedRevision ?? 0}"><h3><code>${escapeHtml(entry.key)}</code></h3><p class="meta">${escapeHtml(entry.scope)} · ${escapeHtml(entry.source)} · ${appMode[entry.applyMode]}</p>${entry.reason ? `<p>${escapeHtml(entry.reason)}</p>` : ""}${entry.writeOnly ? "<p>Write/rotate only. The current value is never shown.</p>" : `<pre aria-label="Effective value">${escapeHtml(effective || "Not set")}</pre>`}${entry.editable ? `<form method="post" action="/api/settings/changes">${hidden("key", entry.key)}${hidden("expectedRevision", revision)}${stagedRevision === undefined ? "" : hidden("expectedStagedRevision", stagedRevision)}${hidden("submissionId", nonce)}<label>${entry.writeOnly ? "New secret or private reference" : "Proposed value"} ${input}</label>${stale ? '<button name="reviewCurrent" value="yes">Review draft against current revision</button>' : `<button>${button}</button>`}</form>` : ""}</article>`;
		})
		.join("");
	return renderDashboardPage(
		`<section><header class="production-heading"><p class="instrument-label">Factory configuration</p><h1>Settings</h1><p>Manage effective settings, not interactive Pi preferences. Host changes are staged and recoverable; foreground serve does not switch your identity, listener or state directory.</p></header><div data-live-key="settings-status"><p>Active revision <strong>${view.revision}</strong>.</p>${view.legacyConflict ? '<p class="alert">Legacy configuration differs from the recorded import. The active revision still owns runtime settings.</p>' : ""}${stage ? `<p><strong>${stage.expectedActiveRevision === view.revision ? "Pending service settings" : "Stale staged service settings"}</strong>: revision ${stage.stagedRevision}, expected active revision ${stage.expectedActiveRevision}, <code>${escapeHtml(stage.operationId)}</code>. ${escapeHtml(stage.preflight.message)}</p>` : ""}</div>${message ? `<p class="alert" role="status">${escapeHtml(message)}</p>` : ""}${batch}<div data-live-list="settings-cards">${cards}</div><section data-live-key="settings-audit"><h2>Settings audit</h2><p>Retained managed enrollments: ${view.enrollments.map((e) => `${escapeHtml(e.projectId)}/${escapeHtml(e.repoId)} (v${e.revision})`).join(", ") || "none"}.</p><ol>${view.audit.map((row) => `<li>Revision ${row.revision} · ${escapeHtml(row.result.status)} · ${escapeHtml(row.actorId)} · ${escapeHtml(row.changed.join(", ") || "legacy import")} · <time>${new Date(row.time).toISOString()}</time></li>`).join("")}</ol></section></section>`,
		{ currentPath: "/settings", cursor, status, nextExpiry: Date.now() + 5000 },
	);
}
export function createDashboardSettings({
	settings,
	dispatcher,
	actor,
	cursor,
}: {
	settings: FactorySettingsService;
	dispatcher: CommandDispatcher;
	actor: AuthenticatedActor;
	cursor: () => number;
}): DashboardFeature {
	return async (request, url, { form, json, redirect }) => {
		if (
			url.pathname !== "/settings" &&
			url.pathname !== "/api/settings" &&
			url.pathname !== "/api/settings/changes"
		)
			return;
		const view = () => settings.readSettings(actor);
		try {
			if (request.method === "GET") {
				if (url.pathname === "/api/settings") {
					const scope = url.searchParams.get("scope");
					if (scope === null) return json(view());
					if (scope !== "host" && scope !== "project" && scope !== "factory")
						return json({ error: "Unknown settings scope" }, 400);
					return json(settings.readSettings(actor, scope));
				}
				if (url.pathname === "/settings") return render(view(), cursor());
			}
			if (request.method !== "POST" || url.pathname !== "/api/settings/changes")
				return;
			if (!form) {
				const input = await request.json();
				if (
					!input ||
					typeof input !== "object" ||
					Array.isArray(input) ||
					Object.hasOwn(input, "action")
				)
					return json({ error: "Invalid settings submission" }, 400);
				const result = await dispatcher.dispatchCommand(actor, {
					...input,
					action: "settings.change",
				});
				return json(
					result,
					result.status === "blocked"
						? result.settings?.status === "conflict"
							? 409
							: 400
						: result.status === "staged"
							? 202
							: 200,
				);
			}
			const fields = await request.formData();
			const current = view();
			const key = fields.get("key");
			const entry = current.entries.find((item) => item.key === key);
			const text = fields.get("value"),
				submissionId = fields.get("submissionId"),
				expectedRevision = Number(fields.get("expectedRevision"));
			if (
				(key !== "__batch" && !entry?.editable) ||
				typeof text !== "string" ||
				typeof submissionId !== "string" ||
				text.length > 48_000
			)
				return render(current, cursor(), {
					message: "Invalid setting submission.",
					status: 400,
				});
			if (key === "__batch") {
				let patch: unknown;
				try {
					patch = JSON.parse(text);
				} catch {
					return render(current, cursor(), {
						message: "Invalid JSON batch; nothing was applied.",
						status: 400,
					});
				}
				const result = await dispatcher.dispatchCommand(actor, {
					action: "settings.change",
					expectedRevision,
					expectedStagedRevision: fields.has("expectedStagedRevision")
						? Number(fields.get("expectedStagedRevision"))
						: undefined,
					patch,
					submissionId,
				});
				return result.status === "blocked"
					? render(view(), cursor(), {
							message: result.reason,
							status: result.settings?.status === "conflict" ? 409 : 400,
						})
					: redirect("/settings");
			}
			if (!entry) return json({ error: "Setting unavailable" }, 400);
			const mayEcho =
				!entry.writeOnly &&
				entry.key !== "ingress.sources" &&
				!settings.secretsForRedaction().some((secret) => text.includes(secret));
			const stagedRevision = fields.has("expectedStagedRevision")
				? Number(fields.get("expectedStagedRevision"))
				: undefined;
			const draft = {
				key: entry.key,
				value: mayEcho ? text : "",
				revision: expectedRevision,
				stagedRevision,
				nonce: submissionId,
			};
			if (fields.get("reviewCurrent") === "yes")
				return render(current, cursor(), {
					draft: {
						...draft,
						revision: current.revision,
						stagedRevision: current.serviceChange?.stagedRevision,
						nonce: randomUUID(),
					},
					message:
						"Review the current effective value and your draft. Nothing has been applied.",
				});
			if (expectedRevision !== current.revision)
				return render(current, cursor(), {
					draft,
					status: 409,
					message:
						"Settings changed. Your draft has not been applied. Review it against the current revision.",
				});
			let value: unknown;
			try {
				value =
					entry.writeOnly || entry.input === "text" ? text : JSON.parse(text);
			} catch {
				return render(current, cursor(), {
					draft,
					status: 400,
					message: "Enter a valid JSON value. Your draft has not been applied.",
				});
			}
			const result = await dispatcher.dispatchCommand(actor, {
				action: "settings.change",
				expectedRevision,
				expectedStagedRevision: stagedRevision,
				patch: { [entry.key]: value },
				submissionId,
			});
			if (result.status === "blocked")
				return render(view(), cursor(), {
					draft: { ...draft, nonce: randomUUID() },
					message: `Your draft has not been applied. ${result.reason}`,
					status: result.settings?.status === "conflict" ? 409 : 400,
				});
			return redirect("/settings");
		} catch {
			return json({ error: "Settings request was not accepted" }, 400);
		}
	};
}
