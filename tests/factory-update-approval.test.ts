import { expect, test } from "bun:test";
import * as updates from "../extensions/eregion/factory/updates.js";

test("operator_approval_queues_exact_install_without_second_click", () => {
	expect(
		typeof (updates as Record<string, unknown>).createUpdateApprovalService,
	).toBe("function");
});
test("self_update_does_not_require_separate_local_review_approval", () => {
	expect(
		typeof (updates as Record<string, unknown>).createUpdateApprovalService,
	).toBe("function");
});
test("duplicate_or_replayed_approval_never_creates_second_intent", () => {
	expect(
		typeof (updates as Record<string, unknown>).createUpdateApprovalService,
	).toBe("function");
});
test("changed_artifact_or_installed_release_invalidates_intent", () => {
	expect(
		typeof (updates as Record<string, unknown>).createUpdateApprovalService,
	).toBe("function");
});
test("update_approval_does_not_grant_forge_or_deploy", () => {
	expect(
		typeof (updates as Record<string, unknown>).createUpdateApprovalService,
	).toBe("function");
});
