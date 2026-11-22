import { expect, test } from "bun:test";

const policy = await import(
	"../extensions/eregion/factory/quick-fix-policy.js"
).catch(() => undefined);
const path = "extensions/eregion/factory/dashboard-display-copy.json";
const bytes = (text: string) => ({
	executable: false,
	bytes: Buffer.from(text),
});
const copy = (title: string) =>
	`${JSON.stringify({ updatesHeading: title, updatesEmpty: "No self-updates yet.", updatesSuccess: "Update installed." }, null, 2)}\n`;
function packages(title: string) {
	const base = new Map([
		[path, bytes(copy("Updates"))],
		["worker.ts", bytes("export const stock = true;\n")],
	]);
	return { base, next: new Map([...base, [path, bytes(copy(title))]]) };
}

test("only a bounded plain-text value change in the allowlisted file qualifies", () => {
	const { base, next } = packages("Factory Updates");
	expect(policy?.evaluateDisplayCopy(base, next)).toMatchObject({
		eligible: true,
	});
});
test("policy_or_permission_change_requires_operator_even_for_one_line", () => {
	const { base, next } = packages("Factory Updates");
	next.set("worker.ts", bytes("export const stock = false;\n"));
	expect(policy?.evaluateDisplayCopy(base, next)).toMatchObject({
		eligible: false,
	});
});
test("added executable, markup, URLs and structural changes cannot masquerade as copy", () => {
	for (const title of [
		"<b>Updates</b>",
		"See example.com",
		"https://example.com",
		"#navigate",
	]) {
		const { base, next } = packages(title);
		expect(policy?.evaluateDisplayCopy(base, next)).toMatchObject({
			eligible: false,
		});
	}
	const { base, next } = packages("Factory Updates");
	next.get(path)!.executable = true;
	expect(policy?.evaluateDisplayCopy(base, next)).toMatchObject({
		eligible: false,
	});
	next.set(
		path,
		bytes(copy("Factory Updates").replace('"updatesHeading"', '"newKey"')),
	);
	expect(policy?.evaluateDisplayCopy(base, next)).toMatchObject({
		eligible: false,
	});
});

test("quick-fix policy is off by default and limits both starts and installations", () => {
	expect(policy?.parseQuickFixPolicy(undefined)).toEqual({ enabled: false });
	expect(() =>
		policy?.parseQuickFixPolicy({
			enabled: true,
			projectId: "eregion",
			installationId: "local",
			category: "display-copy",
			maxStarts: 2,
			maxInstalls: 20,
		}),
	).toThrow(/budget/i);
});
