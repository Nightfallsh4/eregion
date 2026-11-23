import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import type { PiProviderBackend } from "../../../extensions/eregion/factory/pi-broker-protocol.js";
import { connectPiBroker } from "../../../extensions/eregion/factory/pi-broker-transport.js";

/** Test-only rootless broker UID. It has no access to the test user's home or Factory state. */
export async function serveDistinctFixtureBroker(options: {
	root: string;
	socketPath: string;
	authPath: string;
	credential: string;
	backend: PiProviderBackend;
}) {
	const { root, socketPath, authPath, credential, backend } = options;
	const privateDir = dirname(authPath);
	const socketDir = dirname(socketPath);
	const release = join(root, "broker-release");
	chmodSync(root, 0o755);
	mkdirSync(socketDir, { mode: 0o750 });
	mkdirSync(release, { mode: 0o755 });
	const pidPath = join(socketDir, "process.pid");
	const identity = [
		"setpriv",
		"--reuid=1",
		"--regid=0",
		"--clear-groups",
		"--no-new-privs",
	];
	const ns = (argv: string[]) =>
		execFileSync("podman", ["unshare", ...argv], {
			cwd: root,
			timeout: 10_000,
		});
	const output = await Bun.build({
		entrypoints: [join(import.meta.dir, "fixture-broker.ts")],
		outdir: release,
		target: "bun",
	});
	if (!output.success) throw new Error("Disposable broker bundle failed");
	const runtime = join(release, "bun");
	cpSync(process.execPath, runtime);
	chmodSync(runtime, 0o755);
	const fakeProvider = createServer((req, res) => {
		const abort = new AbortController();
		res.once("close", () => abort.abort());
		void (async () => {
			if (
				req.headers.authorization !== `Bearer ${credential}` ||
				req.method !== "POST"
			) {
				res.writeHead(403).end();
				return;
			}
			let text = "";
			for await (const chunk of req) text += chunk;
			const { binding, context } = JSON.parse(text);
			res.writeHead(200, { "content-type": "application/x-ndjson" });
			res.flushHeaders();
			for await (const event of backend.stream(binding, context, {
				signal: abort.signal,
			})) {
				if (abort.signal.aborted) break;
				res.write(`${JSON.stringify(event)}\n`);
			}
			res.end();
		})().catch((error) => {
			console.error(
				"Disposable fake provider rejected a fixture request",
				error,
			);
			res.destroy();
		});
	});
	await once(fakeProvider.listen(0, "127.0.0.1"), "listening");
	const address = fakeProvider.address();
	if (!address || typeof address === "string")
		throw new Error("No fixture address");
	ns(["chown", "-R", "1:0", privateDir, socketDir]);
	const child = Bun.spawn(
		[
			"podman",
			"unshare",
			...identity,
			"sh",
			"-c",
			'umask 027; printf "%s" "$$" >"$1"; shift; exec "$@"',
			"sh",
			pidPath,
			runtime,
			output.outputs[0].path,
			socketPath,
			authPath,
			`http://127.0.0.1:${address.port}`,
		],
		{
			cwd: root,
			env: {
				PATH: process.env.PATH,
				XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
				HOME: privateDir,
			},
			stderr: "inherit",
			stdout: "ignore",
		},
	);
	const stop = async () => {
		fakeProvider.closeAllConnections();
		fakeProvider.close();
		if (child.exitCode === null && existsSync(pidPath)) {
			const pid = readFileSync(pidPath, "utf8");
			if (/^[1-9][0-9]{0,8}$/.test(pid))
				ns([...identity, "kill", "-TERM", pid]);
		} else child.kill("SIGTERM");
		await child.exited;
		ns(["chown", "-R", "0:0", privateDir, socketDir]);
	};
	try {
		const client = connectPiBroker(socketPath, "fixture");
		for (let i = 0; i < 100 && child.exitCode === null; i++) {
			if (await client.inventory().catch(() => undefined)) {
				if (statSync(socketPath).uid === process.getuid?.())
					throw new Error("Broker UID was not isolated");
				return { stop };
			}
			await Bun.sleep(40);
		}
		throw new Error("Disposable distinct-UID broker did not start");
	} catch (error) {
		await stop();
		throw error;
	}
}
