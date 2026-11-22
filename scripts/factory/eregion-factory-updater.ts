#!/usr/bin/env bun
import { pathToFileURL } from "node:url";
import { startUpdateReceiver } from "../../extensions/eregion/factory/update-channel.js";
import { UpdateJournal } from "../../extensions/eregion/factory/update-journal.js";
import { FactoryUpdater } from "../../extensions/eregion/factory/update-switch.js";
import {
	createOwnerUpdateHost,
	type OwnerUpdateHostOptions,
} from "../../extensions/eregion/factory/update-owner-host.js";
import { createPodmanUpdateProbation } from "../../extensions/eregion/factory/update-probation.js";
import { assertPrivate } from "../../extensions/eregion/factory/store.js";

interface OwnerEnrollment extends Omit<OwnerUpdateHostOptions, "probation"> {
	journalRoot: string;
	address: { port: number; token: string };
	probation: Parameters<typeof createPodmanUpdateProbation>[0];
}

/** Run only from an installation managed and executed by the host owner. */
async function main() {
	const path = process.argv[2];
	if (!path || process.argv.length !== 3)
		throw new Error(
			"Usage: eregion-factory-updater <private owner enrollment module>",
		);
	assertPrivate(path, "file");
	const { default: config } = (await import(pathToFileURL(path).href)) as {
		default: OwnerEnrollment;
	};
	if (!Number.isSafeInteger(config.coordinatorUid) || config.coordinatorUid < 1)
		throw new Error("Separate coordinator identity required");
	const journal = new UpdateJournal(config.journalRoot, config.coordinatorUid);
	const host = createOwnerUpdateHost({
		...config,
		probation: createPodmanUpdateProbation(config.probation),
	});
	await host.selection();
	const updater = new FactoryUpdater(journal, host);
	const server = startUpdateReceiver({
		address: config.address,
		installationId: config.installationId,
		updater,
		journal,
		host,
	});
	let stopping = false;
	const stop = () => {
		stopping = true;
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		while (!stopping) {
			for (const row of journal.list()) {
				if (row.intent.targetInstallationId !== config.installationId)
					throw new Error("Journal includes another installation");
				if (
					(row.status === "blocked" && !row.resumePrevious) ||
					(row.resumed && row.status !== "deferred")
				)
					continue;
				// Allow admissions between bounded deferred drain attempts.
				if (
					row.status === "deferred" &&
					row.resumed &&
					Date.now() - row.at < 60_000
				)
					continue;
				await updater.tick(row.operationId);
			}
			await Bun.sleep(1000);
		}
	} finally {
		await server.stop();
	}
}

if (import.meta.main) await main();
