import { expect, test } from "bun:test";
import { readlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

const optIn = process.env.EREGION_FACTORY_DOCS_NETNS_TEST === "1";
test.skipIf(!optIn)(
	"public documentation fetch uses the pinned address and sends no protected packets in a disposable namespace",
	async () => {
		const fixture = (name: string) =>
			fileURLToPath(
				new URL(`./fixtures/factory-docs-netns.${name}`, import.meta.url),
			);
		const original = readlinkSync("/proc/self/ns/net");
		const run = Bun.spawn(
			[
				"unshare",
				"-Urnf",
				"--kill-child",
				"sh",
				fixture("sh"),
				fixture("ts"),
				process.execPath,
				original,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const stop = setTimeout(() => run.kill("SIGKILL"), 12_000);
		try {
			const [stdout, stderr, code] = await Promise.all([
				new Response(run.stdout).text(),
				new Response(run.stderr).text(),
				run.exited,
			]);
			if (code !== 0)
				throw new Error(
					`Disposable namespace gate failed (${code}): ${stderr}`,
				);
			expect(stdout).toContain("no protected packets were sent");
		} finally {
			clearTimeout(stop);
		}
	},
	15_000,
);
