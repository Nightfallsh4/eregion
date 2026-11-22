import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const api = await import(
	"../extensions/eregion/factory/update-package.js"
).catch(() => undefined);

function fixture(use: (root: string) => void) {
	const root = mkdtempSync(join(tmpdir(), "factory-source-package-"));
	try {
		use(root);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}

test("the owner packages the verified checkout as inert files, without running its build scripts", () =>
	fixture((root) => {
		const checkout = join(root, "checkout"),
			destination = join(root, "release");
		mkdirSync(checkout);
		writeFileSync(
			join(checkout, "package.json"),
			'{"scripts":{"build":"exit 77"}}',
		);
		writeFileSync(
			join(checkout, "module.ts"),
			'export const label = "verified";\n',
		);
		const archive = api?.packUpdateSource(checkout);
		expect(archive?.byteLength ?? 0).toBeGreaterThan(0);
		writeFileSync(
			join(checkout, "module.ts"),
			'export const label = "unreviewed";\n',
		);
		api!.unpackUpdateSource(archive!, destination);
		expect(readFileSync(join(destination, "module.ts"), "utf8")).toBe(
			'export const label = "verified";\n',
		);
	}));

test("packaging permits only independent regular files", () =>
	fixture((root) => {
		const checkout = join(root, "checkout");
		mkdirSync(checkout);
		writeFileSync(join(root, "outside"), "secret");
		symlinkSync(join(root, "outside"), join(checkout, "link"));
		expect(() => api?.packUpdateSource(checkout)).toThrow(/regular|links/i);
	}));

test("archive entries cannot write outside the release or hide trailing data", () =>
	fixture((root) => {
		const checkout = join(root, "checkout");
		mkdirSync(checkout);
		writeFileSync(join(checkout, "file.txt"), "safe");
		const archive = api?.packUpdateSource(checkout);
		expect(archive).toBeDefined();
		const forged = Buffer.from(archive!);
		const index = forged.indexOf("file.txt");
		expect(index).toBeGreaterThan(0);
		forged.write("../x.txt", index);
		expect(() => api!.unpackUpdateSource(forged, join(root, "forged"))).toThrow(
			/path/i,
		);
		expect(() =>
			api!.unpackUpdateSource(
				Buffer.concat([archive!, Buffer.from("tail")]),
				join(root, "trailing"),
			),
		).toThrow(/trailing/i);
	}));
