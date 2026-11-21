import type { IntegrationRecipeConfig } from "./contracts.js";

export const STATIC_WEB_RECIPE = "static-web-v1";
export const WEB_REPO = "web";
export const STATIC_WEB_CHECK =
	"/opt/eregion/factory-agent/bin/check-static-web";
export const staticWebVerification: IntegrationRecipeConfig = {
	id: STATIC_WEB_RECIPE,
	version: 1,
	repoIds: [WEB_REPO],
	scenario: "The offline static web entry point and local assets are present",
	executable: STATIC_WEB_CHECK,
	args: [],
	timeoutMs: 15_000,
};

/** Only factory-owned literal files are written on the host. No candidate code is evaluated. */
export const staticWebScaffold: Readonly<Record<string, string>> =
	Object.freeze({
		"README.md":
			"# Static web app\n\nKeep the app in public/ with local assets only. No package installation or server is needed.\n",
		"public/index.html":
			'<!doctype html>\n<html lang="en"><meta charset="utf-8"><title>Local web app</title><main><h1>Local web app</h1><button type="button">Count: 0</button></main><script src="./app.js" defer></script></html>\n',
		"public/app.js":
			"let count = 0; const button = document.querySelector('button');\nbutton.addEventListener('click', () => { button.textContent = 'Count: ' + ++count; });\n",
	});
