#!/usr/bin/node
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const revisions = JSON.parse(process.env.EREGION_CANDIDATES ?? "[]");
const back = revisions.find(({ repoId }) => repoId === "back");
const front = revisions.find(({ repoId }) => repoId === "front");
if (!back || !front)
	throw new Error("The pair needs a front and back checkout");
const server = createServer((_request, response) =>
	response.end(readFileSync(`${back.path}/contract.txt`)),
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
	const response = await fetch(
		`http://127.0.0.1:${server.address().port}/contract`,
	);
	if (
		!response.ok ||
		(await response.text()) !==
			readFileSync(`${front.path}/contract.txt`, "utf8")
	) {
		console.log(
			"Integration failed: frontend did not accept the backend response",
		);
		process.exitCode = 1;
	} else
		console.log(
			"Frontend accepted the backend response from the exact mounted pair",
		);
} finally {
	server.close();
}
