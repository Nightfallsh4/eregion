import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

export interface DocumentPhaseBinding {
	installationId: string;
	taskId: string;
	jobId: string;
	role: "get-docs";
	phaseId: string;
	attempt: number;
	policyRevision: number;
}
export interface NetworkAddress {
	address: string;
	family: number;
}

// Non-public and special-use ranges. IPv6 defaults to global unicast only;
// transition, documentation and protocol-assignment ranges are not egress.
const reserved = new BlockList();
for (const [address, bits] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["168.63.129.16", 32], // Azure WireServer is host-local despite its public numbering.
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const)
	reserved.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
] as const)
	reserved.addSubnet(address, bits, "ipv6");
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(target: NetworkAddress): boolean {
	const { address, family } = target;
	if (
		typeof address !== "string" ||
		address.includes("%") ||
		(family !== 4 && family !== 6) ||
		isIP(address) !== family
	)
		return false;
	const protocol = family === 4 ? "ipv4" : "ipv6";
	if (family === 6 && !globalUnicast.check(address, protocol)) return false;
	if (reserved.check(address, protocol)) return false;
	const local = new BlockList();
	for (const entries of Object.values(networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.family === "IPv4" || entry.family === "IPv6")
				local.addAddress(
					entry.address.split("%")[0],
					entry.family === "IPv4" ? "ipv4" : "ipv6",
				);
		}
	}
	return !local.check(address, protocol);
}
