import { createDashboardHandler, type DashboardServices } from "./dashboard.js";

/** Start only the authenticated loopback dashboard; never bind it remotely. */
export function startDashboard(
	services: DashboardServices,
	port = 4318,
): ReturnType<typeof Bun.serve> {
	return Bun.serve({
		hostname: "127.0.0.1",
		port,
		fetch: createDashboardHandler(services),
	});
}
