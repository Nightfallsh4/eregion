import { pathToFileURL } from "node:url";
import { assertPrivate, type FactoryStore } from "./store.js";
import {
	createUpdateBuildService,
	type TrustedInstallation,
} from "./update-build.js";
import { buildPinnedUpdateSource } from "./update-package.js";
import { connectUpdateReceiver } from "./update-channel.js";
import { createUpdateApprovalService } from "./update-approval.js";
import type { CandidateSnapshot } from "./worktrees.js";
import type { ReviewPacket } from "./contracts.js";

/** This module is separately enrolled by the host owner, never sourced from a task checkout. */
export interface CoordinatorUpdateEnrollment {
	installation: TrustedInstallation;
	address: { port: number; token: string };
}
export async function coordinatorUpdates(options: {
	modulePath: string;
	store: FactoryStore;
	operatorId: string;
	withSnapshot<T>(
		packet: ReviewPacket,
		use: (snapshot: CandidateSnapshot) => Promise<T>,
	): Promise<T>;
}) {
	assertPrivate(options.modulePath, "file");
	const config = (await import(pathToFileURL(options.modulePath).href))
		.default as CoordinatorUpdateEnrollment;
	if (!config?.installation)
		throw new Error("Invalid owner-controlled update enrollment");
	const receiver = connectUpdateReceiver(config.address);
	const current = await receiver.selection(config.installation.installationId);
	const build = createUpdateBuildService({
		store: options.store,
		installations: [
			{ ...config.installation, activeRelease: current.manifest },
		],
		trustedBuild: buildPinnedUpdateSource,
		withSnapshot: options.withSnapshot,
	});
	const approvals = createUpdateApprovalService({
		store: options.store,
		operatorId: options.operatorId,
		validateCandidate: (candidate) => build.validateCandidate(candidate),
		receiver,
	});
	return { build, approvals, receiver };
}
