import { expect, test } from "bun:test";
import { FactoryAgentCatalog } from "../extensions/eregion/factory/agent-catalog.js";
import { createCommandDispatcher } from "../extensions/eregion/factory/commands.js";
import { createDashboardAgents } from "../extensions/eregion/factory/dashboard-agents.js";
import { agentFixture } from "./factory-agent-settings.test.js";

const owner = { id: "owner", role: "operator" } as const;
const manager = {
	id: "project-manager:atlas",
	role: "project-manager",
} as const;

test("owner can enroll and revoke a hosted builder with a budget from the agent page", async () => {
	const { store, registry } = agentFixture();
	const catalog = new FactoryAgentCatalog({
		store,
		registry,
		operatorId: owner.id,
		profileProtocol: 1,
		hostedExecution: true,
		workerModel: () => "offline/image",
		piInventory: async () => ({
			allowed: ["fixture/code"],
			models: [
				{ provider: "fixture", id: "code", available: true, reportsCost: true },
			],
		}),
	});
	const dispatcher = createCommandDispatcher({
		store,
		catalog,
		operatorId: owner.id,
	});
	const render = (actor: typeof owner | typeof manager) =>
		createDashboardAgents({
			catalog,
			dispatcher,
			actor,
			projects: () => ["atlas"],
			cursor: () => 0,
		});
	const context = {
		form: true,
		json: (value: unknown, status = 200) => Response.json(value, { status }),
		redirect: (path: string) =>
			new Response(null, { status: 303, headers: { location: path } }),
	};
	const get = async (actor: typeof owner | typeof manager) => {
		const url = new URL("http://localhost/agents?project=atlas");
		return (await render(actor)(new Request(url), url, context))?.text();
	};
	expect(await get(owner)).toContain('value="hosted-worker.select"');
	expect(await get(owner)).toContain("offline-image-model");
	expect(await get(manager)).not.toContain('value="hosted-worker.select"');
	const post = async (fields: Record<string, string>) => {
		const url = new URL("http://localhost/api/agents/changes");
		return render(owner)(
			new Request(url, {
				method: "POST",
				body: new URLSearchParams({
					scope: "atlas",
					agentId: "builder",
					...fields,
				}),
			}),
			url,
			context,
		);
	};
	expect(
		(
			await post({
				action: "hosted-worker.select",
				expectedRevision: "1",
				budgetRevision: "1",
				nonce: "select",
				model: "fixture/code",
				maxTurns: "3",
				maxPhaseMs: "40000",
				maxInputTokens: "8192",
				maxOutputTokens: "512",
				maxConcurrentTurns: "1",
				maxReportedCost: "0.15",
			})
		)?.status,
	).toBe(303);
	const hosted = await get(owner);
	expect(hosted).toContain("fixture/code");
	expect(hosted).toContain("budget v1");
	expect(hosted).toContain("0.15");
	expect(hosted).toContain('value="hosted-worker.revoke"');
	expect(
		(
			await post({
				action: "hosted-worker.revoke",
				expectedRevision: "2",
				nonce: "revoke",
			})
		)?.status,
	).toBe(303);
	expect(await get(owner)).toContain("offline-image-model");
});
