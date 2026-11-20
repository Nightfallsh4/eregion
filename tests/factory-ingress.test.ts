import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIngressHandler } from "../extensions/eregion/factory/ingress.js";
import {
	loadProjectRegistry,
	SourceRegistry,
} from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const dirs: string[] = [];
const stores: FactoryStore[] = [];
const secret = "fixture-webhook-secret-not-for-production";
const now = () => Date.parse("2026-11-19T12:00:30Z");
const handlerFor = (f: ReturnType<typeof fixture>) =>
	createIngressHandler(f.sources, f.tasks, now);

function payload(overrides: Record<string, unknown> = {}) {
	return {
		action: "opened",
		installation: { id: 42 },
		repository: { id: 55, full_name: "acme/alpha" },
		issue: {
			id: 99,
			number: 7,
			title: "Correct a customer-facing typo",
			body: "The onboarding page says teh instead of the.",
			html_url: "https://github.com/acme/alpha/issues/7",
			labels: [{ name: "factory" }],
			created_at: "2026-11-19T12:00:00.000Z",
		},
		...overrides,
	};
}

function signedRequest(
	body: unknown,
	delivery = "delivery-1",
	options: { signature?: string; event?: string; sourceId?: string } = {},
) {
	const bytes = JSON.stringify(body);
	const signature =
		options.signature ??
		`sha256=${createHmac("sha256", secret).update(bytes).digest("hex")}`;
	return new Request(
		`http://relay.test/hooks/${options.sourceId ?? "github-alpha"}`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": options.event ?? "issues",
				"x-github-delivery": delivery,
				"x-hub-signature-256": signature,
			},
			body: bytes,
		},
	);
}

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "factory-ingress-"));
	dirs.push(dir);
	const configPath = join(dir, "projects.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			projects: [
				{
					id: "alpha",
					productContext: "Alpha customers",
					goals: ["ship alpha"],
					version: 1,
					repos: [{ id: "alpha-repo" }],
					workflows: ["pbt"],
					actions: ["create-branch"],
					sources: ["github-alpha"],
				},
			],
			intent: {
				version: 1,
				standingPreferences: ["triage inbound work"],
				priorities: { alpha: 1 },
			},
		}),
		{ mode: 0o600 },
	);
	chmodSync(configPath, 0o600);
	const registry = loadProjectRegistry(configPath);
	const store = FactoryStore.open(join(dir, "state"));
	stores.push(store);
	const tasks = createTaskService({ store, registry, now });
	const sources = new SourceRegistry(registry, [
		{
			sourceId: "github-alpha",
			kind: "github",
			projectId: "alpha",
			repoId: "alpha-repo",
			request: "Inspect the onboarding text and correct spelling errors.",
			secret,
			github: {
				installationId: "42",
				repositoryId: "55",
				owner: "acme",
				repository: "alpha",
				labels: ["factory"],
			},
		},
	]);
	return { store, tasks, registry, sources };
}

async function responseBody(response: Response) {
	return (await response.json()) as { outcome: string; taskId?: string };
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("invalid_signature_or_oversized_body_never_enters_intake", async () => {
	const f = fixture();
	const handler = handlerFor(f);
	const tampered = await handler(
		signedRequest(payload(), "bad-signature", {
			signature: `sha256=${createHmac("sha256", secret)
				.update(JSON.stringify(payload({ action: "edited" })))
				.digest("hex")}`,
		}),
	);
	expect(tampered.status).toBe(401);
	const oversized = await handler(
		new Request("http://relay.test/hooks/github-alpha", {
			method: "POST",
			headers: { "content-length": "9999999" },
			body: "x".repeat(140_000),
		}),
	);
	expect(oversized.status).toBe(413);
	// Never rely on the declared length: Request bodies may be chunked.
	const tooLarge = signedRequest(payload({ extra: "x".repeat(140_000) }));
	expect(tooLarge.headers.get("content-length")).toBeNull();
	expect((await handler(tooLarge)).status).toBe(413);
	expect(f.store.tasks()).toEqual([]);
});

test("signed_issue_routes_only_exact_configured_binding", async () => {
	const f = fixture();
	const handler = handlerFor(f);
	const accepted = await handler(signedRequest(payload()));
	expect(accepted.status).toBe(202);
	expect(await responseBody(accepted)).toMatchObject({ outcome: "queued" });
	expect(f.store.tasks()).toHaveLength(1);
	for (const body of [
		payload({ installation: { id: 43 } }),
		payload({ repository: { id: 55, full_name: "attacker/alpha" } }),
		payload({ repository: { id: 56, full_name: "acme/alpha" } }),
		payload({ issue: { ...payload().issue, labels: [{ name: "other" }] } }),
		payload({
			issue: { ...payload().issue, created_at: "2026-11-01T12:00:00Z" },
		}),
	]) {
		const response = await handler(signedRequest(body, crypto.randomUUID()));
		expect(response.status).toBe(202);
		expect(await responseBody(response)).toEqual({ outcome: "ignored" });
	}
	expect(f.store.tasks()).toHaveLength(1);
});

test("replayed_delivery_or_same_issue_yields_one_task", async () => {
	const f = fixture();
	const handler = handlerFor(f);
	const first = await handler(signedRequest(payload(), "delivery-1"));
	const replay = await handler(signedRequest(payload(), "delivery-1"));
	const sameIssue = await handler(signedRequest(payload(), "delivery-2"));
	expect(await responseBody(first)).toMatchObject({ outcome: "queued" });
	expect(await responseBody(replay)).toMatchObject({ outcome: "duplicate" });
	expect(await responseBody(sameIssue)).toMatchObject({ outcome: "duplicate" });
	expect(f.store.tasks()).toHaveLength(1);
});

test("unknown_issue_event_is_ignored", async () => {
	const f = fixture();
	const response = await handlerFor(f)(
		signedRequest(payload({ action: "closed" }), "closed-1"),
	);
	expect(response.status).toBe(202);
	expect(await responseBody(response)).toEqual({ outcome: "ignored" });
	expect(f.store.tasks()).toEqual([]);
});

test("accepted_event_is_durable_across_restart", async () => {
	const f = fixture();
	const handler = handlerFor(f);
	await handler(signedRequest(payload(), "durable-1"));
	const reopened = FactoryStore.open(f.store.stateDir);
	stores.push(reopened);
	const replay = await createIngressHandler(
		f.sources,
		createTaskService({ store: reopened, registry: f.registry }),
		now,
	)(signedRequest(payload(), "durable-1"));
	expect(await responseBody(replay)).toMatchObject({ outcome: "duplicate" });
	expect(reopened.tasks()).toHaveLength(1);
});
