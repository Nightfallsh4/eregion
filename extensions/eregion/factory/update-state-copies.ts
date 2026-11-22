import { Database, constants } from "bun:sqlite";
import {
	closeSync,
	constants as fsFlags,
	copyFileSync,
	existsSync,
	fsyncSync,
	lstatSync,
	openSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectUpdateState } from "./update-recovery.js";

function durable(path: string) {
	for (const part of [path, dirname(path)]) {
		const fd = openSync(part, fsFlags.O_RDONLY | fsFlags.O_NOFOLLOW);
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}
}

/** Call only after the trusted supervisor has proven the old writer exited. */
export function captureUpdateCheckpoint(
	source: string,
	checkpoint: string,
	operation: string,
) {
	const proof = inspectUpdateState(source, operation);
	if (!proof.fenced || !proof.integrity)
		throw new Error(
			"Update checkpoint requires an integral, frozen state owned by this operation",
		);
	if (
		existsSync(checkpoint) ||
		dirname(checkpoint) !== realpathSync(dirname(checkpoint))
	)
		throw new Error("Checkpoint destination is not new and canonical");
	const database = new Database(
		`${pathToFileURL(source).href}?immutable=1`,
		constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
	);
	try {
		database.exec("PRAGMA trusted_schema=OFF");
		const mask = process.umask(0o077);
		try {
			database.run("VACUUM INTO ?", [checkpoint]);
		} finally {
			process.umask(mask);
		}
	} finally {
		database.close();
	}
	const copied = inspectUpdateState(checkpoint, operation);
	if (JSON.stringify(copied) !== JSON.stringify(proof))
		throw new Error("Update checkpoint differs from the frozen writer state");
	durable(checkpoint);
	return copied;
}

/** Eliminate credential rows and free pages before mounting this copy in an isolated runner. */
export function writeUpdateTrialCopy(checkpoint: string, destination: string) {
	const stat = lstatSync(checkpoint);
	if (
		!stat.isFile() ||
		stat.nlink !== 1 ||
		realpathSync(checkpoint) !== checkpoint ||
		dirname(destination) !== realpathSync(dirname(destination))
	)
		throw new Error("Expected new trial destination and a sealed checkpoint");
	copyFileSync(checkpoint, destination, fsFlags.COPYFILE_EXCL);
	try {
		const trial = new Database(destination, { readwrite: true });
		try {
			trial.exec(
				"PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON;",
			);
			trial.exec("DELETE FROM settings_secrets; VACUUM;");
		} finally {
			trial.close();
		}
		durable(destination);
	} catch (error) {
		rmSync(destination, { force: true });
		throw error;
	}
}
