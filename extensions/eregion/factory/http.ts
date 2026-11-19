import { createDashboardHandler, type DashboardServices } from "./dashboard.js";

/** Start only the authenticated loopback dashboard; never bind it remotely. */
export function startDashboard(
	services: DashboardServices,
	port = 4318,
): ReturnType<typeof Bun.serve> {
	let origin = "";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		maxRequestBodySize: 64 * 1024,
		// The optional release broker may perform several bounded provider reads.
		idleTimeout: services.applyRelease ? 120 : undefined,
		fetch: createDashboardHandler(services, () => origin),
	});
	origin = server.url.origin;
	return server;
}
