import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type {
	AuthenticatedActor,
	ConversationBrief,
	ConversationMessage,
	NewProjectBrief,
	ConversationTopic,
	ConversationView,
	DecisionScope,
	ManagerRole,
	TaskBrief,
	ThreadPage,
} from "./contracts.js";
import { displayText } from "./display-text.js";
import { allowsDecisionScope } from "./decision-service.js";
import type { FactoryStore } from "./store.js";
import { isFactoryWorkflow } from "./workflow-policy.js";

export const conversationMigration = `
CREATE TABLE chat_topics (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0, project TEXT, task TEXT UNIQUE);
CREATE INDEX chat_topics_owner ON chat_topics(owner);
CREATE TABLE chat_messages (cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, thread TEXT NOT NULL, epoch INTEGER NOT NULL, role TEXT NOT NULL, actor TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX chat_messages_thread ON chat_messages(thread,cursor);
CREATE TABLE chat_briefs (thread TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(thread,version));
CREATE TABLE chat_submissions (owner TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(owner,id));
CREATE TABLE chat_turns (thread TEXT NOT NULL, cursor INTEGER NOT NULL, version INTEGER NOT NULL, role TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', token TEXT, retry_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread,cursor,version,role));
CREATE INDEX chat_turns_pending ON chat_turns(state,retry_at,cursor);
`;

const pageSize = 50;
const leaseMs = 32_000;
type Topic = {
	id: string;
	owner: string;
	title: string;
	version: number;
	epoch: number;
	project: string | null;
	task: string | null;
};
type MessageRow = {
	id: string;
	cursor: number;
	thread: string;
	role: ConversationMessage["role"];
	actor: string;
	text: string;
	at: number;
	packet: string | null;
};
type Turn = {
	thread: string;
	cursor: number;
	version: number;
	role: ManagerRole;
	state: string;
};
export type BriefProposal = Omit<TaskBrief, "threadId" | "version">;
export type NewProjectProposal = Omit<
	NewProjectBrief,
	"kind" | "threadId" | "version"
>;
export const chatDigest = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function chatText(
	value: unknown,
	max: number,
	secrets?: readonly string[],
): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > max ||
		value.includes("\0")
	)
		throw new Error("Invalid chat text");
	const text = displayText(value, secrets).slice(0, max).trim();
	if (!text) throw new Error("Invalid display text");
	return text;
}
function identifier(value: unknown): string {
	if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
		throw new Error("Invalid chat identifier");
	return value;
}
const topicView = (row: Topic): ConversationTopic => ({
	id: row.id,
	title: row.title,
	version: row.version,
	projectId: row.project ?? undefined,
	taskId: row.task ?? undefined,
});
const messageView = (row: MessageRow): ConversationMessage => ({
	id: row.id,
	cursor: row.cursor,
	threadId: row.thread,
	role: row.role,
	actorId: row.actor,
	text: row.text,
	at: row.at,
	packetId: row.packet ?? undefined,
});

export class ConversationStore {
	constructor(
		private readonly db: Database,
		private readonly store: FactoryStore,
	) {}

	private topic(id: string): Topic {
		const row = this.db
			.query<Topic, [string]>("SELECT * FROM chat_topics WHERE id=?")
			.get(id);
		if (!row) throw new Error("Unknown chat topic");
		return row;
	}
	private owner(actor: AuthenticatedActor): string {
		if (actor.role !== "operator" || !actor.id)
			throw new Error("Operator authentication required");
		return actor.id;
	}
	private scoped(actor: AuthenticatedActor, id: string): Topic {
		const owner = this.owner(actor);
		const row = this.topic(identifier(id));
		if (row.owner !== owner) throw new Error("Unknown chat topic");
		return row;
	}
	idempotent<T>(
		actor: AuthenticatedActor,
		submissionId: string,
		payload: unknown,
		apply: () => T,
	): T {
		const owner = this.owner(actor);
		const id = identifier(submissionId);
		const fingerprint = chatDigest(payload);
		return this.db
			.transaction(() => {
				const prior = this.db
					.query<{ fingerprint: string; result: string }, [string, string]>(
						"SELECT fingerprint,result FROM chat_submissions WHERE owner=? AND id=?",
					)
					.get(owner, id);
				if (prior) {
					if (prior.fingerprint !== fingerprint)
						throw new Error(
							"Chat submission ID already used for a different action",
						);
					return JSON.parse(prior.result) as T;
				}
				const result = apply();
				this.db.run("INSERT INTO chat_submissions VALUES (?,?,?,?)", [
					owner,
					id,
					fingerprint,
					JSON.stringify(result),
				]);
				return result;
			})
			.immediate();
	}
	assertScope(
		actor: AuthenticatedActor,
		id: string,
		allowsScope: (scope: DecisionScope) => boolean,
	): void {
		const topic = this.scoped(actor, id);
		const bindings = this.db
			.query<{ body: string }, [string]>(
				"SELECT body FROM chat_briefs WHERE thread=?",
			)
			.all(id);
		if (
			topic.project &&
			!allowsScope({ projectId: topic.project, taskId: topic.task ?? "" })
		)
			throw new Error("Unknown chat topic");
		for (const { body } of bindings) {
			const brief = JSON.parse(body) as ConversationBrief;
			if (brief.kind === "new-project") continue;
			const scope = { projectId: brief.projectId, taskId: topic.task ?? "" };
			if (
				!allowsScope(scope) ||
				brief.repoIds.some((repoId) => !allowsScope({ ...scope, repoId }))
			)
				throw new Error("Unknown chat topic");
		}
	}
	getConversation(
		actor: AuthenticatedActor,
		mayRead: (id: string) => boolean = () => true,
	): ConversationView {
		const owner = this.owner(actor);
		const topics = this.db
			.query<Topic, [string]>(
				"SELECT * FROM chat_topics WHERE owner=? ORDER BY rowid DESC",
			)
			.all(owner)
			.filter(({ id }) => mayRead(id))
			.map(topicView);
		const items = this.db
			.query<MessageRow, [string, number]>(
				"SELECT * FROM chat_messages WHERE thread IN (SELECT value FROM json_each(?)) ORDER BY cursor DESC LIMIT ?",
			)
			.all(JSON.stringify(topics.map(({ id }) => id)), pageSize)
			.reverse()
			.map(messageView);
		return {
			id: chatDigest(["conversation", owner]),
			topics,
			items,
			nextCursor: items.at(-1)?.cursor ?? 0,
			resetRequired: false,
		};
	}
	createTopic(
		actor: AuthenticatedActor,
		input: { submissionId: string; title: string },
		secrets?: readonly string[],
	): string {
		const title = chatText(input.title, 256, secrets);
		return this.idempotent(
			actor,
			input.submissionId,
			["topic", input.title],
			() => {
				const id = randomUUID();
				this.db.run("INSERT INTO chat_topics(id,owner,title) VALUES (?,?,?)", [
					id,
					actor.id,
					title,
				]);
				return id;
			},
		);
	}
	private message(
		topic: Topic,
		role: ConversationMessage["role"],
		actorId: string,
		text: string,
		at: number,
		packetId?: string,
	): ConversationMessage {
		const id = randomUUID();
		const cursor = Number(
			this.db.run(
				"INSERT INTO chat_messages(id,thread,epoch,role,actor,text,at,packet) VALUES (?,?,?,?,?,?,?,?)",
				[id, topic.id, topic.epoch, role, actorId, text, at, packetId ?? null],
			).lastInsertRowid,
		);
		return {
			id,
			cursor,
			threadId: topic.id,
			role,
			actorId,
			text,
			at,
			packetId,
		};
	}
	/** Called inside the operator's idempotent start transaction. */
	recordStartBlock(threadId: string, reason: string, at: number): void {
		this.message(
			this.topic(threadId),
			"coordinator",
			"coordinator",
			reason,
			at,
		);
	}
	/** Called atomically with a newly recorded packet, never from worker display data. */
	recordReview(taskId: string, packetId: string, at: number): void {
		const topic = this.db
			.query<Topic, [string]>("SELECT * FROM chat_topics WHERE task=?")
			.get(taskId);
		if (topic)
			this.message(
				topic,
				"coordinator",
				"coordinator",
				"Exact review evidence recorded.",
				at,
				packetId,
			);
	}
	private queue(topic: Topic, cursor: number) {
		this.db.run(
			"INSERT OR IGNORE INTO chat_turns(thread,cursor,version,role) VALUES (?,?,?,?)",
			[
				topic.id,
				cursor,
				topic.version,
				topic.project ? "project-manager" : "first-mate",
			],
		);
	}
	postMessage(
		actor: AuthenticatedActor,
		input: { threadId: string; submissionId: string; text: string },
		now = Date.now(),
		secrets?: readonly string[],
	): ConversationMessage {
		const text = chatText(input.text, 8192, secrets);
		return this.idempotent(
			actor,
			input.submissionId,
			["message", input.threadId, input.text],
			() => {
				const topic = this.scoped(actor, input.threadId);
				const message = this.message(topic, "operator", actor.id, text, now);
				this.queue(topic, message.cursor);
				return message;
			},
		);
	}
	getThread(
		actor: AuthenticatedActor,
		threadId: string,
		afterCursor?: number,
		allowsScope: (scope: DecisionScope) => boolean = () => true,
	): ThreadPage {
		const topic = this.scoped(actor, threadId);
		const cursor = afterCursor ?? 0;
		if (!Number.isSafeInteger(cursor) || cursor < 0)
			throw new Error("Invalid chat cursor");
		const resetRequired =
			cursor > 0 &&
			!this.db
				.query("SELECT 1 FROM chat_messages WHERE thread=? AND cursor=?")
				.get(topic.id, cursor);
		const start = resetRequired ? 0 : cursor;
		const recent = afterCursor === undefined || resetRequired;
		const rows = this.db
			.query<MessageRow, [string, number, number]>(
				`SELECT * FROM chat_messages WHERE thread=? AND cursor>? ORDER BY cursor ${recent ? "DESC" : "ASC"} LIMIT ?`,
			)
			.all(topic.id, start, pageSize);
		const items = (recent ? rows.reverse() : rows).map(messageView);
		const briefs = this.db
			.query<{ body: string }, [string]>(
				"SELECT body FROM chat_briefs WHERE thread=? ORDER BY version DESC LIMIT 50",
			)
			.all(topic.id)
			.reverse()
			.map(({ body }) => JSON.parse(body) as ConversationBrief);
		const pending = this.db
			.query<{ state: string }, [string, number]>(
				"SELECT state FROM chat_turns WHERE thread=? AND version=? AND state IN ('pending','running','retrying') ORDER BY cursor LIMIT 1",
			)
			.get(topic.id, topic.version);
		const packet = topic.task
			? this.store.latestReviewPacket(topic.task)
			: undefined;
		return {
			topic: topicView(topic),
			items,
			nextCursor: items.at(-1)?.cursor ?? start,
			resetRequired,
			briefs,
			turnStatus:
				pending?.state === "retrying"
					? "retrying"
					: pending
						? "pending"
						: "idle",
			decisions: topic.task
				? this.store
						.decisions()
						.filter(
							(d) =>
								d.scope.taskId === topic.task &&
								d.scope.projectId === topic.project &&
								allowsDecisionScope(d, allowsScope),
						)
						.slice(-20)
						.map((d) => ({
							id: d.requestId,
							role: d.thread?.origin.requester.role ?? d.requester.role,
							via: [
								...new Set([
									...(d.thread?.turns.map(({ role }) => role) ?? []),
									...(d.thread?.stage && d.thread.stage !== "operator"
										? [d.thread.stage]
										: []),
								]),
							],
							kind: d.kind,
							status: d.status,
						}))
				: [],
			review:
				packet &&
				packet.candidateSet.every(({ repoId }) =>
					allowsScope({
						projectId: topic.project ?? "",
						taskId: packet.taskId,
						repoId,
					}),
				)
					? {
							taskId: packet.taskId,
							packetId: packet.packetId,
							stale: !this.store.isCurrentReviewPacket(packet),
						}
					: undefined,
		};
	}
	proposeBrief(
		threadId: string,
		expectedVersion: number,
		proposal: BriefProposal,
		secrets?: readonly string[],
	): TaskBrief {
		return this.db
			.transaction(() => {
				const topic = this.topic(threadId);
				if (
					topic.version !== expectedVersion ||
					topic.task ||
					this.store.provisionForThread(threadId)
				)
					throw new Error(
						"Brief changed or topic already started; use a new topic",
					);
				const projectId = identifier(proposal.projectId);
				if (
					!Array.isArray(proposal.repoIds) ||
					proposal.repoIds.length > 20 ||
					new Set(proposal.repoIds).size !== proposal.repoIds.length
				)
					throw new Error("Invalid repository scope");
				if (
					!Array.isArray(proposal.acceptanceCriteria) ||
					!proposal.acceptanceCriteria.length ||
					proposal.acceptanceCriteria.length > 20
				)
					throw new Error("Add one to twenty acceptance criteria");
				if (
					proposal.workflow !== undefined &&
					!isFactoryWorkflow(proposal.workflow)
				)
					throw new Error("Invalid workflow hint");
				const brief: TaskBrief = {
					threadId,
					version: expectedVersion + 1,
					projectId,
					repoIds: proposal.repoIds.map(identifier).sort(),
					title: chatText(proposal.title, 256, secrets),
					request: chatText(proposal.request, 12000, secrets),
					acceptanceCriteria: proposal.acceptanceCriteria.map((line) =>
						chatText(line, 512, secrets),
					),
					workflow: proposal.workflow,
				};
				this.db.run(
					"UPDATE chat_topics SET version=?,project=?,epoch=epoch+? WHERE id=?",
					[
						brief.version,
						projectId,
						Number(Boolean(topic.project && topic.project !== projectId)),
						threadId,
					],
				);
				this.db.run("INSERT INTO chat_briefs VALUES (?,?,?)", [
					threadId,
					brief.version,
					JSON.stringify(brief),
				]);
				// Rebind pending input only within the same discussion scope. Claims
				// in the previous context cannot settle even if the provider returns.
				if (!topic.project || topic.project === projectId)
					this.db.run(
						`INSERT OR IGNORE INTO chat_turns(thread,cursor,version,role) SELECT thread,cursor,?,'project-manager' FROM chat_turns WHERE thread=? AND version=? AND state IN ('pending','running','retrying')`,
						[brief.version, threadId, expectedVersion],
					);
				this.db.run(
					"UPDATE chat_turns SET state='superseded',token=NULL WHERE thread=? AND version=? AND state!='done'",
					[threadId, expectedVersion],
				);
				return brief;
			})
			.immediate();
	}
	operatorBrief(
		actor: AuthenticatedActor,
		threadId: string,
		expectedVersion: number,
		proposal: BriefProposal,
		secrets?: readonly string[],
	): TaskBrief {
		this.scoped(actor, threadId);
		return this.proposeBrief(threadId, expectedVersion, proposal, secrets);
	}
	proposeNewProjectBrief(
		actor: AuthenticatedActor,
		threadId: string,
		expectedVersion: number,
		proposal: NewProjectProposal,
		secrets?: readonly string[],
	): NewProjectBrief {
		return this.db
			.transaction(() => {
				const topic = this.scoped(actor, threadId);
				if (
					topic.version !== expectedVersion ||
					topic.project ||
					topic.task ||
					this.store.provisionForThread(threadId)
				)
					throw new Error(
						"Brief changed or topic is already scoped; use a new topic",
					);
				const lines = (value: unknown) => {
					if (!Array.isArray(value) || !value.length || value.length > 20)
						throw new Error("Add one to twenty goals and acceptance criteria");
					return value.map((line) => chatText(line, 512, secrets));
				};
				const brief: NewProjectBrief = {
					kind: "new-project",
					threadId,
					version: expectedVersion + 1,
					title: chatText(proposal.title, 256, secrets),
					request: chatText(proposal.request, 12000, secrets),
					goals: lines(proposal.goals),
					acceptanceCriteria: lines(proposal.acceptanceCriteria),
				};
				this.db.run(
					"UPDATE chat_topics SET version=?,epoch=epoch+1 WHERE id=?",
					[brief.version, threadId],
				);
				this.db.run(
					"UPDATE chat_turns SET state='superseded',token=NULL WHERE thread=? AND state!='done'",
					[threadId],
				);
				this.db.run("INSERT INTO chat_briefs VALUES (?,?,?)", [
					threadId,
					brief.version,
					JSON.stringify(brief),
				]);
				return brief;
			})
			.immediate();
	}
	newProjectBrief(
		actor: AuthenticatedActor,
		threadId: string,
		version: number,
	): NewProjectBrief {
		const brief = this.activeBrief(actor, threadId, version);
		if (brief.kind !== "new-project")
			throw new Error("Brief is not a new-project brief");
		return brief;
	}
	startBrief(
		actor: AuthenticatedActor,
		threadId: string,
		version: number,
	): TaskBrief {
		const brief = this.activeBrief(actor, threadId, version);
		if (brief.kind === "new-project")
			throw new Error("Brief requires Create project and start");
		return brief;
	}
	private activeBrief(
		actor: AuthenticatedActor,
		threadId: string,
		version: number,
	): ConversationBrief {
		const topic = this.scoped(actor, threadId);
		const row = this.db
			.query<{ body: string }, [string, number]>(
				"SELECT body FROM chat_briefs WHERE thread=? AND version=?",
			)
			.get(threadId, version);
		if (topic.task || !row || version !== topic.version)
			throw new Error("Brief is stale, missing, or already started");
		return JSON.parse(row.body);
	}
	linkTask(
		threadId: string,
		version: number,
		taskId: string,
		at: number,
	): void {
		const topic = this.topic(threadId);
		if (
			!this.db.run(
				"UPDATE chat_topics SET task=?,project=? WHERE id=? AND version=? AND task IS NULL",
				[
					taskId,
					this.store.getTask(taskId)?.projectId ?? topic.project,
					threadId,
					version,
				],
			).changes
		)
			throw new Error("Brief changed before start");
		this.db.run(
			"UPDATE chat_turns SET state='pending',token=NULL,retry_at=0 WHERE thread=? AND version=? AND state IN ('running','retrying')",
			[threadId, version],
		);
		this.message(
			topic,
			"coordinator",
			"coordinator",
			"Task started: queued for execution.",
			at,
		);
	}

	claimTurns(owner: string, now: number) {
		return this.db
			.transaction(() => {
				const active =
					this.db
						.query<{ n: number }, [number]>(
							"SELECT count(*) AS n FROM chat_turns WHERE state='running' AND retry_at>?",
						)
						.get(now)?.n ?? 0;
				if (active >= 4) return [];
				const candidates = this.db
					.query<
						Turn,
						[string, number, number]
					>(`SELECT p.* FROM chat_turns p JOIN chat_topics t ON t.id=p.thread AND t.version=p.version
    WHERE t.owner=? AND p.state IN ('pending','retrying','running') AND p.retry_at<=? AND NOT EXISTS
    (SELECT 1 FROM chat_turns q WHERE q.thread=p.thread AND q.version=p.version AND q.cursor<p.cursor AND q.state IN ('pending','retrying','running')) ORDER BY p.cursor LIMIT ?`)
					.all(owner, now, 4 - active);
				return candidates.map((turn) => {
					const topic = this.topic(turn.thread);
					const token = randomUUID();
					this.db.run(
						"UPDATE chat_turns SET state='running',token=?,retry_at=? WHERE thread=? AND cursor=? AND version=? AND role=?",
						[
							token,
							now + leaseMs,
							turn.thread,
							turn.cursor,
							turn.version,
							turn.role,
						],
					);
					const messages = this.db
						.query<MessageRow, [string, number, number]>(
							"SELECT * FROM chat_messages WHERE thread=? AND epoch=? AND (cursor<=? OR role IN ('first-mate','project-manager')) ORDER BY cursor DESC LIMIT 8",
						)
						.all(topic.id, topic.epoch, turn.cursor)
						.reverse()
						.map(({ role, text }) => ({ role, text: text.slice(0, 2048) }));
					const brief = this.db
						.query<{ body: string }, [string, number]>(
							"SELECT body FROM chat_briefs WHERE thread=? AND version=?",
						)
						.get(topic.id, topic.version);
					return {
						turn,
						topic: topicView(topic),
						token,
						messages,
						brief: brief
							? (JSON.parse(brief.body) as ConversationBrief)
							: undefined,
					};
				});
			})
			.immediate();
	}
	settleTurn(
		claim: ReturnType<ConversationStore["claimTurns"]>[number],
		now: number,
		reply?: {
			text: string;
			proposal?: BriefProposal;
			newProject?: NewProjectProposal;
		},
		secrets?: readonly string[],
		applyAction?: () => string,
	): void {
		this.db
			.transaction(() => {
				const { turn, token } = claim;
				const topic = this.topic(turn.thread);
				if (
					topic.version !== turn.version ||
					topic.task !== (claim.topic.taskId ?? null)
				)
					return;
				const changed = this.db.run(
					"UPDATE chat_turns SET state=?,token=NULL,retry_at=? WHERE thread=? AND cursor=? AND version=? AND role=? AND token=? AND retry_at>?",
					[
						reply ? "done" : "retrying",
						now + 5000,
						turn.thread,
						turn.cursor,
						turn.version,
						turn.role,
						token,
						now,
					],
				);
				if (!changed.changes || !reply) return;
				const outcome = applyAction?.();
				this.message(
					topic,
					turn.role,
					turn.role === "project-manager"
						? `project-manager:${topic.project}`
						: "first-mate",
					outcome ? `${reply.text}\n\nFactory command: ${outcome}` : reply.text,
					now,
				);
				if (
					reply.newProject &&
					turn.role === "first-mate" &&
					!topic.project &&
					!topic.task &&
					!this.store.provisionForThread(topic.id)
				) {
					this.proposeNewProjectBrief(
						{ role: "operator", id: topic.owner },
						topic.id,
						topic.version,
						reply.newProject,
						secrets,
					);
				} else if (
					reply.proposal &&
					!topic.task &&
					!this.store.provisionForThread(topic.id) &&
					claim.brief?.kind !== "new-project"
				) {
					this.proposeBrief(topic.id, topic.version, reply.proposal, secrets);
					if (turn.role === "first-mate")
						this.queue(this.topic(topic.id), turn.cursor);
				}
			})
			.immediate();
	}
}
