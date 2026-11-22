import { expect, test } from "bun:test";
import {
	createFactoryDashboard,
	createDashboardHandler,
} from "../extensions/eregion/factory/dashboard.js";
import { createCommandDispatcher } from "../extensions/eregion/factory/commands.js";
import { agentFixture } from "./factory-agent-settings.test.js";
import { settingsFixture } from "./factory-settings.test.js";

const origin = "http://127.0.0.1:4318";
const owner = { id: "owner", role: "operator" } as const;
async function fixture() {
	const agents = agentFixture();
	const settings = settingsFixture().create();
	const dispatcher = createCommandDispatcher({
		store: agents.store,
		operatorId: "owner",
		catalog: agents.catalog,
		settings,
	});
	const secret = "DASHBOARD_SENTINEL_NOT_FOR_DISPLAY";
	const services = createFactoryDashboard({
		store: agents.store,
		registry: agents.registry,
		secret,
		actor: owner,
		allowsScope: (scope) => Boolean(agents.registry.project(scope.projectId)),
		settings,
		agentCatalog: agents.catalog,
		dispatcher,
	});
	const handle = createDashboardHandler(services, () => origin);
	const signIn = await handle(
		new Request(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			body: JSON.stringify({ secret }),
		}),
	);
	const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
	const get = (path: string) =>
		handle(new Request(origin + path, { headers: { cookie } }));
	const post = (path: string, data: Record<string, string>, site = origin) =>
		handle(
			new Request(origin + path, {
				method: "POST",
				headers: { cookie, origin: site },
				body: new URLSearchParams(data),
			}),
		);
	return { agents, settings, dispatcher, secret, handle, get, post, cookie };
}

test("settings_inventory_has_edit_or_stage_controls", async () => {
	const f = await fixture();
	expect((await f.handle(new Request(`${origin}/api/settings`))).status).toBe(
		401,
	);
	expect(
		(await f.post("/api/settings/changes", {}, "http://localhost:4318")).status,
	).toBe(403);
	const response = await f.get("/settings");
	expect(response.status).toBe(200);
	const html = await response.text();
	expect(html).toContain("Stage change");
	expect(html).toContain("Replace secret");
	expect(html).toContain("recoverable");
	expect(html).not.toContain(f.secret);
	const view = await (await f.get("/api/settings")).json();
	expect(view.revision).toBe(1);
	expect(
		view.entries.some((entry: { key: string }) => entry.key === "stateDir"),
	).toBe(true);
});

test("effective_prompt_tool_and_skill_provenance_is_visible", async () => {
	const f = await fixture();
	f.agents.catalog.editProfile(owner, {
		agentId: "builder",
		scope: "atlas",
		expectedRevision: 1,
		patch: { systemPrompt: "Use <literal> tag", skills: ["pbt"] },
	});
	const html = await (await f.get("/agents?project=atlas")).text();
	expect(html).toContain("Use &lt;literal&gt; tag");
	expect(html).toContain("Ordered packaged IDs");
	expect(html).toContain("Workflow template");
	expect(html).toContain("<code>pbt</code>");
	const parsed = await (await f.get("/api/agents?project=atlas")).json();
	expect(
		parsed.profiles.find(
			(profile: { agentId: string }) => profile.agentId === "builder",
		).revision,
	).toBe(2);
});

test("conflicting_edit_keeps_draft_but_cannot_overwrite", async () => {
	const f = await fixture();
	const edit = {
		key: "localProjects.previewCapacity",
		value: "1",
		expectedRevision: "1",
		submissionId: "first",
	};
	expect((await f.post("/api/settings/changes", edit)).status).toBe(303);
	const stale = await f.post("/api/settings/changes", {
		...edit,
		value: "2",
		submissionId: "stale",
	});
	expect(stale.status).toBe(409);
	const markup = await stale.text();
	expect(markup).toContain("Your draft has not been applied");
	expect(markup).toContain('name="value">2</textarea>');
	expect(f.settings.effective().localProjects?.previewCapacity).toBe(1);
	const rotated = await f.post("/api/settings/changes", {
		key: "dashboard.secret",
		value: "DO_NOT_ECHO_ROTATION",
		expectedRevision: "1",
		submissionId: "rotate",
	});
	expect(await rotated.text()).not.toContain("DO_NOT_ECHO_ROTATION");
});

test("permission_confirmation_renders_exact_grant_with_no_secret", async () => {
	const f = await fixture();
	const result = await f.dispatcher.dispatchCommand(
		{ id: "first-mate", role: "first-mate" },
		{
			action: "permission.request",
			agentId: "builder",
			scope: "atlas",
			tool: "grep",
			expectedRevision: 1,
			expectedPolicyVersion: 1,
			nonce: "grant",
		},
	);
	if (result.status !== "pending") throw new Error("Expected decision");
	const path = `/api/requests/${result.decisionId}/resolve`;
	const inbox = await (await f.get("/decisions")).text();
	expect(inbox).toContain("Confirm exact grant");
	expect(inbox).toContain("Policy v1: no optional tools → v2: grep");
	expect(inbox).not.toContain(f.secret);
	const request = f.agents.store.getDecision(result.decisionId);
	if (request?.kind !== "agent_permission") throw new Error("Missing binding");
	expect(
		(
			await f.handle(
				new Request(origin + path, {
					method: "POST",
					headers: {
						origin,
						cookie: f.cookie,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						version: 1,
						decision: { action: "approve" },
						grantBinding: request.payload.binding,
					}),
				}),
			)
		).status,
	).toBe(400);
	const form = {
		version: "1",
		action: "approve",
		returnToInbox: "yes",
		grantBinding: request.payload.binding,
	};
	expect((await f.post(path, form, "http://localhost:4318")).status).toBe(403);
	expect((await f.post(path, form)).status).toBe(303);
	expect((await f.post(path, form)).status).toBe(409);
	expect(f.agents.catalog.permission("builder", "atlas").grants).toEqual([
		"grep",
	]);
});
