import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** Test-only local browser driver. Uses Firefox's disposable WebDriver BiDi endpoint. */
export async function openFixtureFirefox(executable: string, profile: string) {
	writeFileSync(
		join(profile, "user.js"),
		[
			'user_pref("browser.newtabpage.enabled", false);',
			'user_pref("browser.safebrowsing.malware.enabled", false);',
			'user_pref("browser.safebrowsing.phishing.enabled", false);',
			'user_pref("app.normandy.enabled", false);',
			'user_pref("services.settings.server", "http://127.0.0.1:1");',
			'user_pref("network.captive-portal-service.enabled", false);',
			'user_pref("datareporting.healthreport.uploadEnabled", false);',
		].join("\n"),
	);
	const process = Bun.spawn(
		[
			executable,
			"--headless",
			"--no-remote",
			"--profile",
			profile,
			"--remote-debugging-port",
			"0",
			"about:blank",
		],
		{ stdout: "ignore", stderr: "pipe" },
	);
	const { promise: address, resolve, reject } = Promise.withResolvers<string>();
	void (async () => {
		let log = "";
		for await (const chunk of process.stderr) {
			log = (log + Buffer.from(chunk).toString()).slice(-4096);
			const match =
				/WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)/.exec(log);
			if (match) resolve(match[1]);
		}
		reject(new Error(`Firefox exited before starting BiDi: ${log}`));
	})().catch(reject);
	const startup = setTimeout(
		() => reject(new Error("Firefox startup timed out")),
		15000,
	);
	let socket: WebSocket | undefined;
	try {
		socket = new WebSocket(`${await address}/session`);
		const ws = socket;
		await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(
				() => reject(new Error("Firefox BiDi connection timed out")),
				5000,
			);
			ws.addEventListener(
				"open",
				() => {
					clearTimeout(timeout);
					resolve();
				},
				{ once: true },
			);
			ws.addEventListener(
				"error",
				() => {
					clearTimeout(timeout);
					reject(new Error("Firefox BiDi connection failed"));
				},
				{ once: true },
			);
		});
		let nextId = 0;
		async function command<T>(
			method: string,
			params: Record<string, unknown>,
		): Promise<T> {
			const id = ++nextId;
			return new Promise((resolve, reject) => {
				function message(event: MessageEvent) {
					const reply = JSON.parse(String(event.data));
					if (reply.id !== id) return;
					clearTimeout(timeout);
					ws.removeEventListener("message", message);
					if (reply.type === "success") resolve(reply.result as T);
					else reject(new Error(`${method}: ${reply.error}: ${reply.message}`));
				}
				const timeout = setTimeout(() => {
					ws.removeEventListener("message", message);
					reject(new Error(`${method} timed out`));
				}, 15000);
				ws.addEventListener("message", message);
				ws.send(JSON.stringify({ id, method, params }));
			});
		}
		await command("session.new", { capabilities: {} });
		function tabAt(context: string) {
			const navigate = (url: string) =>
				command("browsingContext.navigate", {
					context,
					url,
					wait: "complete",
				});
			return {
				navigate,
				close: () => command("browsingContext.close", { context }),
				async evaluate<T>(expression: string) {
					const result = await command<{
						type: string;
						result: { value: T };
						exceptionDetails?: unknown;
					}>("script.evaluate", {
						expression,
						target: { context },
						awaitPromise: true,
					});
					if (result.type !== "success")
						throw new Error(
							`Browser evaluation failed: ${JSON.stringify(result.exceptionDetails)}`,
						);
					return result.result.value;
				},
			};
		}
		const windows = () =>
			command<{ contexts: { context: string; url: string }[] }>(
				"browsingContext.getTree",
				{ maxDepth: 0 },
			);
		return {
			async tab(url: string) {
				const { context } = await command<{ context: string }>(
					"browsingContext.create",
					{ type: "tab" },
				);
				const tab = tabAt(context);
				await tab.navigate(url);
				return tab;
			},
			async popup(
				open: () => Promise<unknown>,
				matches: (url: string) => boolean,
			) {
				const prior = new Set((await windows()).contexts.map((w) => w.context));
				await open();
				for (let i = 0; i < 100; i++) {
					const found = (await windows()).contexts.find(
						(w) => !prior.has(w.context) && matches(w.url),
					);
					if (found) return tabAt(found.context);
					await Bun.sleep(100);
				}
				throw new Error("Expected browser popup did not appear");
			},
			async close() {
				ws.close();
				process.kill();
				await process.exited;
			},
		};
	} catch (error) {
		socket?.close();
		process.kill();
		await process.exited;
		throw error;
	} finally {
		clearTimeout(startup);
	}
}
