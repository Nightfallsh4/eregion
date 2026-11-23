import { readFileSync } from "node:fs";
import { servePiBroker } from "../../../extensions/eregion/factory/pi-broker-transport.js";
import type { PiStreamEvent } from "../../../extensions/eregion/factory/pi-broker-protocol.js";

const [socketPath, authPath, origin] = process.argv.slice(2);
if (!socketPath || !authPath || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin))
	throw new Error("Disposable loopback fixture required");
const broker = await servePiBroker({
	socketPath,
	installationId: "fixture",
	allowedModels: ["fixture/model"],
	backend: {
		async listFactoryPiModels() {
			return [{ provider: "fixture", id: "model", available: true }];
		},
		async *stream(binding, context, options) {
			const credential = JSON.parse(readFileSync(authPath, "utf8")).fixture.key;
			const response = await fetch(origin, {
				method: "POST",
				headers: { authorization: `Bearer ${credential}` },
				body: JSON.stringify({ binding, context }),
				signal: options?.signal,
			});
			if (!response.ok || !response.body)
				throw new Error("Fixture unavailable");
			const reader = response.body.getReader();
			try {
				const decoder = new TextDecoder();
				let data = "";
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					data += decoder.decode(value, { stream: true });
					for (
						let newline = data.indexOf("\n");
						newline >= 0;
						newline = data.indexOf("\n")
					) {
						const line = data.slice(0, newline);
						data = data.slice(newline + 1);
						if (line) yield JSON.parse(line) as PiStreamEvent;
					}
				}
			} finally {
				await reader.cancel().catch(() => {});
			}
		},
	},
});
process.once("SIGTERM", () => void broker.stop());
