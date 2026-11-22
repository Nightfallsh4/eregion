import { expect, test } from "bun:test";
import { FactoryAgentCatalog } from "../extensions/eregion/factory/agent-catalog.js";
import { createCommandDispatcher } from "../extensions/eregion/factory/commands.js";
import { agentFixture } from "./factory-agent-settings.test.js";

const operator = { role: "operator", id: "owner" } as const;
const mate = { role: "first-mate", id: "first-mate" } as const;
function fixture() {
	const { store, registry } = agentFixture();
	const installed = {
		models: [
			{ provider: "fixture", id: "initial", available: true },
			{ provider: "custom", id: "owner/model", available: true },
			{
				provider: "custom",
				id: "not-logged-in",
				available: false,
				reason: "not-authenticated" as const,
			},
		],
		allowed: ["fixture/initial", "custom/owner/model", "custom/not-logged-in"],
	};
	const create = () =>
		new FactoryAgentCatalog({
			store,
			registry,
			operatorId: "owner",
			profileProtocol: 1,
			workerModel: () => "fixture/initial",
			managementModels: {
				firstMate: "fixture/initial",
				projectManager: "fixture/initial",
			},
			piInventory: async () => installed,
		});
	const catalog = create();
	return {
		create,
		catalog,
		installed,
		commands: createCommandDispatcher({ store, catalog, operatorId: "owner" }),
	};
}
const command = {
	action: "model.select",
	scope: "atlas",
	agentId: "project-manager",
	provider: "custom",
	model: "owner/model",
	nonce: "select-model",
	expectedRevision: 1,
};

test("owner model selection durably advances only a scoped profile and stale edits cannot overwrite it", async () => {
	const f = fixture();
	const pin = f.catalog.resolveAgentProfile(command);
	const result = await f.commands.dispatchCommand(operator, command);
	expect(result).toEqual({ status: "applied", revision: 2 });
	expect(await f.commands.dispatchCommand(operator, command)).toEqual(result);
	expect(
		await f.commands.dispatchCommand(operator, { ...command, nonce: "stale" }),
	).toMatchObject({
		status: "blocked",
		reason: expect.stringMatching(/stale/i),
	});
	expect(
		f.create().resolveAgentProfile({ ...command, revision: 2 }).model,
	).toBe("custom/owner/model");
	expect(pin.model).toBe("fixture/initial");
	expect(
		f.catalog.resolveAgentProfile({ agentId: "first-mate", scope: "portfolio" })
			.model,
	).toBe("fixture/initial");
});

test("model selection denies delegated edits, absent logins and removed models without fallback", async () => {
	const f = fixture();
	expect(await f.commands.dispatchCommand(mate, command)).toMatchObject({
		status: "blocked",
	});
	expect(
		await f.commands.dispatchCommand(mate, {
			...command,
			action: "profile.change",
			provider: undefined,
			model: undefined,
		}),
	).toMatchObject({ status: "blocked" });
	expect(
		await f.commands.dispatchCommand(operator, {
			...command,
			model: "not-logged-in",
		}),
	).toMatchObject({
		status: "blocked",
		reason: expect.stringContaining("not-authenticated"),
	});
	expect(await f.commands.dispatchCommand(operator, command)).toMatchObject({
		status: "applied",
	});
	f.installed.models.splice(1, 1);
	const inventory = await f.catalog.piReadiness(operator, "atlas");
	expect(inventory.agents).toMatchObject({
		"project-manager": "model-unavailable",
	});
	expect(f.catalog.resolveAgentProfile(command).model).toBe(
		"custom/owner/model",
	);
});
