// Disposable offline model fixture. The service and client share only this phase's loopback.
import { createServer } from "node:http";

export async function start() {
	const server = createServer(async (req, res) => {
		let bytes = "";
		for await (const chunk of req) bytes += chunk;
		const { messages } = JSON.parse(bytes);
		const prompt = JSON.stringify(
			messages.find(({ role }) => role === "user")?.content,
		);
		const plan = /acache\/plans\/[a-zA-Z0-9_-]+\.md/.exec(prompt)?.[0];
		if (
			!plan ||
			req.url !== "/v1/chat/completions" ||
			!prompt.includes("PBR/DPBR")
		) {
			res.writeHead(400).end();
			return;
		}
		const tool = !messages.some(({ role }) => role === "tool");
		const delta = tool
			? {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "write-plan",
							type: "function",
							function: {
								name: "write",
								arguments: JSON.stringify({
									path: plan,
									content:
										"# Fixture plan\n\n## Acceptance Criteria\n\n- Fixture text is updated.\n",
								}),
							},
						},
					],
				}
			: {
					role: "assistant",
					content: JSON.stringify({
						phase: "plan",
						summary: "Offline plan",
						builderPlanPath: plan,
						artifacts: [{ path: plan, action: "created" }],
					}),
				};
		const chunk = (choices, usage) =>
			`data: ${JSON.stringify({ id: "offline-fixture", model: "planner", object: "chat.completion.chunk", created: 1, choices, usage })}\n\n`;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			chunk([{ index: 0, delta, finish_reason: null }]) +
				chunk([
					{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" },
				]) +
				chunk([], {
					prompt_tokens: 20,
					completion_tokens: 10,
					total_tokens: 30,
				}) +
				"data: [DONE]\n\n",
		);
	});
	current = server;
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(18080, "127.0.0.1", resolve);
	});
}

let current;
export async function stop() {
	if (!current) return;
	current.closeAllConnections();
	await new Promise((resolve) => current.close(resolve));
}
