import { Database, constants } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

function database(path: string) {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.nlink !== 1 || path !== realpathSync(path))
		throw new Error("Unsafe state checkpoint path");
	return new Database(
		`${pathToFileURL(path).href}?immutable=1`,
		constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
	);
}

/** Used only against a stopped, WAL-free checkpoint (never a live database). */
export function inspectUpdateState(path: string, operationId: string) {
	for (const suffix of ["-wal", "-journal"]) {
		try {
			if (lstatSync(`${path}${suffix}`).size)
				throw new Error("Update state still has a live transaction journal");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	const db = database(path);
	try {
		db.exec("PRAGMA trusted_schema=OFF");
		const schema = Number(db.query("PRAGMA user_version").values()[0]?.[0]);
		const integrity =
			JSON.stringify(db.query("PRAGMA quick_check").values()) === '[["ok"]]';
		const queries = [
			"SELECT id,state,body FROM tasks ORDER BY id",
			"SELECT id,state,body FROM jobs ORDER BY id",
			"SELECT id,job,checkpoint,body FROM decisions ORDER BY id",
			"SELECT schedule,minute,body FROM schedule_occurrences ORDER BY schedule,minute",
		];
		const workDigest = createHash("sha256");
		for (const sql of queries) {
			workDigest.update(sql).update("\0");
			for (const row of db.query(sql).iterate())
				workDigest.update(JSON.stringify(row)).update("\n");
		}
		const fence = db
			.query<{ mode: string; operation: string }, []>(
				"SELECT json_extract(body,'$.mode') mode,json_extract(body,'$.operationId') operation FROM maintenance_control WHERE id=1",
			)
			.get();
		return {
			schema,
			integrity,
			workDigest: workDigest.digest("hex"),
			fenced: fence?.mode === "frozen" && fence.operation === operationId,
		};
	} finally {
		db.close();
	}
}
export async function updateFileDigest(path: string) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}
