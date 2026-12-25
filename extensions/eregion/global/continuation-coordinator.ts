import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

type Owner = "auto-compact" | "openai-quota" | "subscription-quota";
export interface ContinuationLease {
	readonly owner: Owner;
}

class ContinuationCoordinator {
	private lease: ContinuationLease | undefined;

	claim(owner: Owner): ContinuationLease | undefined {
		if (
			this.lease &&
			!(owner !== "auto-compact" && this.lease.owner === "auto-compact")
		)
			return undefined;
		this.lease = { owner };
		return this.lease;
	}

	isCurrent(lease: ContinuationLease): boolean {
		return this.lease === lease;
	}
	release(lease: ContinuationLease): void {
		if (this.isCurrent(lease)) this.lease = undefined;
	}
}

const coordinators = new WeakMap<ExtensionAPI, ContinuationCoordinator>();
export function getContinuationCoordinator(
	pi: ExtensionAPI,
): ContinuationCoordinator {
	const existing = coordinators.get(pi);
	if (existing) return existing;
	const coordinator = new ContinuationCoordinator();
	coordinators.set(pi, coordinator);
	return coordinator;
}
