import {
	closeSync,
	constants,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	acquireCoordinatorWriterLock,
	readPrivateControl,
	writePrivateControl,
} from "./service-control.js";
import { assertPrivate, FactoryStore } from "./store.js";
import { safeMountPath } from "./worktrees.js";

const pointerPath = (configPath: string) =>
	`${resolve(configPath)}.state-root.json`;
export function selectedStateRoot(
	configPath: string,
	bootstrap: string,
): string {
	const selection = readPrivateControl<{
		version: number;
		bootstrap: string;
		root: string;
	}>(pointerPath(configPath));
	if (!selection) return bootstrap;
	if (
		selection.version !== 1 ||
		selection.bootstrap !== bootstrap ||
		typeof selection.root !== "string"
	)
		throw new Error(
			"Invalid private state-root selection; recover the installation before starting",
		);
	const root = safeMountPath(selection.root);
	assertPrivate(root, "directory");
	assertPrivate(join(root, "factory.sqlite"), "file");
	return root;
}
export function activateStateRoot(
	configPath: string,
	bootstrap: string,
	root: string,
): void {
	writePrivateControl(
		pointerPath(configPath),
		{ version: 1, bootstrap, root },
		true,
	);
}

/** V1 moves self-contained SQLite state. Files with path/inode-bound evidence are not rewritten. */
export function prepareStateRelocation(
	source: FactoryStore,
	root: string,
	supervised: boolean,
) {
	if (
		root.startsWith(`${source.stateDir}/`) ||
		source.stateDir.startsWith(`${root}/`)
	)
		throw new Error("State roots cannot contain one another");
	const metadata = new Set([
		"factory.sqlite",
		"factory.sqlite-wal",
		"factory.sqlite-shm",
		".eregion-coordinator.lock",
		".eregion-coordinator-status.json",
	]);
	let visited = 0;
	function inspect(dir: string, depth: number): void {
		if (++visited > 1000 || depth > 10)
			throw new Error("State tree exceeds safe relocation bounds");
		assertPrivate(dir, "directory");
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!depth && entry.isFile() && metadata.has(entry.name)) continue;
			if (!entry.isDirectory())
				throw new Error(
					"State contains path-bound files; preserve the original root and use verified offline recovery",
				);
			inspect(join(dir, entry.name), depth + 1);
		}
	}
	if (source.maintenanceBlockers().length || source.hasStateBoundArtifacts())
		throw new Error(
			"Active processes or path-bound artifacts prevent relocation",
		);
	inspect(source.stateDir, 0);
	// Require a new root. Existing backups or prior failed candidates are never overwritten.
	mkdirSync(root, { mode: 0o700 });
	const writer = acquireCoordinatorWriterLock({
		stateDir: root,
		installationPath: root,
		supervised,
	});
	let store: FactoryStore | undefined;
	try {
		const db = join(root, "factory.sqlite");
		source.backupTo(db);
		const fd = openSync(db, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		const directory = openSync(
			root,
			constants.O_RDONLY | constants.O_DIRECTORY,
		);
		try {
			fsyncSync(directory);
		} finally {
			closeSync(directory);
		}
		const parent = openSync(
			dirname(root),
			constants.O_RDONLY | constants.O_DIRECTORY,
		);
		try {
			fsyncSync(parent);
		} finally {
			closeSync(parent);
		}
		store = FactoryStore.open(root);
		store.verifyIntegrity();
		return { store, writer };
	} catch (error) {
		try {
			store?.close();
		} finally {
			writer.release();
		}
		throw error;
	}
}
