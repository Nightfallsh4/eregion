import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardUpdates } from "../extensions/eregion/factory/dashboard-updates.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import {
	UpdateJournal,
	type UpdateReceipt,
} from "../extensions/eregion/factory/update-journal.js";

const manifest = {
	releaseId: "old",
	baseReleaseId: "older",
	coordinatorPackageDigest: "1".repeat(64),
	localSourceCommit: "a".repeat(40),
	localSourceTree: "b".repeat(40),
	schema: { minimum: 1, maximum: 99 },
	checkpointCompatibility: "v1",
	invocationCompatibility: "v1",
	workerImageIds: ["worker"],
};
const receipt: UpdateReceipt = {
	intent: {
		intentId: "operation",
		requestId: "request",
		candidateId: "candidate",
		targetInstallationId: "factory",
		artifactDigest: "2".repeat(64),
		baseReleaseId: "old",
		status: "queued",
		createdAt: 100,
	},
	previous: { manifest, stateId: "state", configId: "config" },
	candidate: {
		...manifest,
		releaseId: "new",
		baseReleaseId: "old",
		coordinatorPackageDigest: "2".repeat(64),
	},
	evidence: {
		projectId: "eregion",
		taskId: "task",
		title: "Repair <dashboard>",
		packetId: "packet",
		approver: { role: "operator", id: "owner" },
	},
};

test("delivered_queued_update_remains_withdrawable_from_history", async () => {
	const root = mkdtempSync(join(tmpdir(), "update-dashboard-"));
	const store = FactoryStore.open(join(root, "state"));
	try {
		const journal = new UpdateJournal(root);
		journal.queue(receipt, 100);
		const feature = createDashboardUpdates({
			store,
			allowsScope: () => true,
			history: async () => journal.list(),
			withdraw: async () => {},
		});
		const url = new URL("http://127.0.0.1/updates");
		const response = await feature(new Request(url), url, {
			form: false,
			json: (data) => Response.json(data),
			redirect: (path) => Response.redirect(new URL(path, url)),
		});
		const html = await response!.text();
		expect(html).toContain("Repair &lt;dashboard&gt;");
		expect(html).toContain("/api/updates/operation/withdraw");
		expect(html).toContain("Withdraw update");
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});
