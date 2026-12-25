import type { ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import {
	type AutoCompactPreferences,
	DEFAULT_PREFERENCES,
	parseThresholdInput,
} from "./policy.js";
import {
	loadPreferences,
	preferencesPath,
	savePreferences,
} from "./settings.js";

type Saved = ReturnType<typeof loadPreferences>;
interface SettingsService {
	current(): {
		preferences: AutoCompactPreferences;
		saved: Saved;
		edited: boolean;
		window?: number;
		status: string;
		held: number;
	};
	update(preferences: AutoCompactPreferences): void;
	didSave(saved: Saved): void;
	recover(): boolean;
}

export async function openSettings(
	ctx: ExtensionCommandContext,
	dir: string,
	service: SettingsService,
): Promise<void> {
	while (true) {
		const { preferences, saved, edited, window, status, held } =
			service.current();
		const usage = ctx.getContextUsage();
		const tokens = usage?.contextWindow === window ? usage?.tokens : undefined;
		const percent =
			window && tokens != null
				? `${((tokens / window) * 100).toFixed(1)}%`
				: "unknown";
		const boundary = window
			? `${((window * preferences.thresholdPercent) / 100).toLocaleString()} tokens`
			: "unknown";
		const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
		const summary = [
			`Eregion auto-compact: ${preferences.enabled ? "enabled" : "disabled"} · threshold ${preferences.thresholdPercent}% (${boundary})`,
			`${model} · window ${window?.toLocaleString() ?? "unknown"} · usage ${tokens?.toLocaleString() ?? "unknown"} tokens (${percent})`,
			`Source: ${edited ? "unsaved session edits" : saved.source === "saved" ? "saved preferences" : "built-in defaults"} · ${status}`,
			...(saved.warning ? [saved.warning] : []),
			...(held ? [`Held messages: ${held}`] : []),
		].join("\n");
		if (
			!ctx.hasUI ||
			(ctx as ExtensionCommandContext & { mode?: string }).mode !== "tui"
		) {
			ctx.ui.notify(
				`${summary}\nEditing requires an interactive Pi terminal.`,
				"info",
			);
			return;
		}
		const toggle = preferences.enabled
			? "Disable for this session"
			: "Enable for this session";
		const action = await ctx.ui.select(summary, [
			"Edit threshold",
			toggle,
			"Save as default",
			"Reset threshold to 60%",
			...(held ? ["Send next held message"] : []),
			"Close",
		]);
		if (!action || action === "Close") return;
		if (action === "Send next held message") {
			if (service.recover()) return;
			ctx.ui.notify(
				"Wait for Pi to become idle before sending held input.",
				"warning",
			);
		} else if (action === toggle)
			service.update({ ...preferences, enabled: !preferences.enabled });
		else if (action === "Reset threshold to 60%")
			service.update({
				...preferences,
				thresholdPercent: DEFAULT_PREFERENCES.thresholdPercent,
			});
		else if (action === "Edit threshold") {
			const value = await ctx.ui.input(
				"Context threshold (%)",
				String(preferences.thresholdPercent),
			);
			if (value === undefined) continue;
			const thresholdPercent = parseThresholdInput(value);
			if (thresholdPercent === undefined)
				ctx.ui.notify(
					"Use a percentage above 0 and below 100, with at most one decimal place.",
					"warning",
				);
			else service.update({ ...preferences, thresholdPercent });
		} else if (action === "Save as default") {
			const latest = loadPreferences(dir);
			const changed = latest.revision !== saved.revision;
			if (
				!(await ctx.ui.confirm(
					changed || latest.warning
						? "Replace changed or invalid saved preferences?"
						: "Save for future Pi sessions?",
					preferencesPath(dir),
				))
			)
				continue;
			const result = savePreferences(dir, preferences, latest.revision);
			if (result.kind === "saved") {
				service.didSave({
					preferences,
					source: "saved",
					revision: result.revision,
				});
				ctx.ui.notify(`Saved to ${preferencesPath(dir)}`, "info");
			} else
				ctx.ui.notify(
					result.kind === "conflict"
						? "Preferences changed during save. No file was overwritten."
						: result.message,
					"warning",
				);
		}
	}
}
