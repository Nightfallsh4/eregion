import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ActionConflict } from '../contracts.js';
import { DatabaseSync } from 'node:sqlite';
import { canonicalOwnedDirectory } from '../project/config.js';

export type Operation =
  | { kind: 'http'; origin: string; method: 'GET' | 'HEAD' | 'POST' }
  | { kind: 'connect'; host: string; port: number }
  | { kind: 'env'; source: string; keys: string[]; mode: 'command' | 'file' | 'agent'; command?: string; commandDigest?: string };
export type AccessContext = { task: string; repo: string; phase: string; requester: string; reason: string };
export type AccessRequest = AccessContext & { operation: Operation };
export type Grant = { id: string; repo: string; task?: string; operation: Operation };
export type AccessResult = 'allowed' | 'pending';
export type Choice = 'task' | 'project' | 'reject';
export type AccessDecisionRef = { id: string; request: AccessRequest; choice?: Choice; note?: string; grantId?: string };
type State = { revision: number; requests: AccessDecisionRef[]; grants: Grant[] };

export function httpUrl(input: string) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new TypeError('Invalid HTTP scope');
  return url;
}

function normalize(operation: Operation): Operation {
  switch (operation.kind) {
    case 'http': {
      const url = httpUrl(operation.origin);
      if (url.href !== `${url.origin}/` || !['GET', 'HEAD', 'POST'].includes(operation.method)) throw new TypeError('Invalid HTTP operation');
      return { kind: 'http', origin: url.origin, method: operation.method };
    }
    case 'connect':
      if (!/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(operation.host) || !Number.isInteger(operation.port) || operation.port < 1 || operation.port > 65535) throw new TypeError('Invalid connection scope');
      return { kind: 'connect', host: operation.host.toLowerCase(), port: operation.port };
    case 'env': {
      const { source, keys, mode, command, commandDigest } = operation;
      if (!['.env', '.env.test'].includes(source) && !/^esf:[\w.-]+\.env$/.test(source)) throw new TypeError('Invalid dotenv source');
      if (!['command', 'file', 'agent'].includes(mode) || !Array.isArray(keys) || !keys.length || keys.length > 64 || keys.some((key) => typeof key !== 'string' || !/^[a-z_][\w]{0,127}$/i.test(key)) ||
        (command !== undefined && (typeof command !== 'string' || !command.trim() || command.length > 160)) ||
        (commandDigest !== undefined && !/^[a-f0-9]{64}$/.test(commandDigest))) throw new TypeError('Invalid dotenv scope');
      return { kind: 'env', source, keys: [...new Set(keys)].sort(), mode, command, commandDigest };
    }
    default: throw new TypeError('Unknown guarded operation');
  }
}

const same = (a: Operation, b: Operation) => JSON.stringify(a) === JSON.stringify(b);
export function resolveAccess(request: AccessRequest, grants: Grant[]): AccessResult {
  const operation = normalize(request.operation);
  return grants.some((grant) => (grant.task === undefined || grant.task === request.task) && grant.repo === request.repo && same(grant.operation, operation))
    ? 'allowed' : 'pending';
}

/** The trusted service and trusted worker hosts share this durable decision store. */
export async function openAccessPolicy(state: string) {
  const path = join(await canonicalOwnedDirectory(state), 'access.sqlite');
  function database<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS policy (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)');
      return fn(db);
    } finally { db.close(); }
  }
  const read = (db: DatabaseSync): State => {
    const saved = db.prepare('SELECT data FROM policy WHERE id = 1').get();
    return saved ? { revision: 0, ...JSON.parse(String(saved.data)) } : { revision: 0, requests: [], grants: [] };
  };
  async function mutate<T>(fn: (doc: State) => T): Promise<T> {
    return database((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const doc = read(db);
        const before = JSON.stringify(doc);
        const result = fn(doc);
        if (before !== JSON.stringify(doc)) {
          doc.revision++;
          db.prepare('INSERT INTO policy VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data').run(JSON.stringify(doc));
        }
        db.exec('COMMIT');
        return result;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    });
  }
  return {
    async snapshot() { return database(read); },
    requestAccess(input: AccessRequest): Promise<AccessDecisionRef> {
      const { task, repo, phase, requester, reason } = input;
      if ([task, repo, phase, requester, reason].some((part) => typeof part !== 'string' || !part.trim() || part.length > 2048)) throw new TypeError('Invalid permission request context');
      const request = { task, repo, phase, requester, reason, operation: normalize(input.operation) };
      return mutate((doc) => {
        const existing = doc.requests.find((row) => row.request.task === task && row.request.repo === repo &&
          same(row.request.operation, request.operation) && (!row.grantId || doc.grants.some((grant) => grant.id === row.grantId)));
        if (existing) return existing;
        if (doc.requests.filter((row) => row.request.task === task).length >= 32) throw new ActionConflict('Permission request limit reached for this task');
        const row = { id: randomUUID(), request };
        doc.requests.push(row);
        return row;
      });
    },
    decide(id: string, choice: Choice, note?: string) {
      if (!['task', 'project', 'reject'].includes(choice) || (note !== undefined && (typeof note !== 'string' || note.length > 2048))) throw new TypeError('Invalid permission decision');
      return mutate((doc) => {
        const row = doc.requests.find((item) => item.id === id);
        if (!row || row.choice) throw new ActionConflict('Permission request is no longer pending');
        row.choice = choice;
        if (choice === 'reject') row.note = note;
        else {
          row.grantId = randomUUID();
          doc.grants.push({ id: row.grantId, repo: row.request.repo, operation: row.request.operation, ...(choice === 'task' ? { task: row.request.task } : {}) });
        }
        return row;
      });
    },
    expireTask(id: string) {
      return mutate((doc) => {
        doc.requests = doc.requests.filter(({ request }) => request.task !== id);
        doc.grants = doc.grants.filter(({ task }) => task !== id);
      });
    },
    revoke(id: string) {
      return mutate((doc) => {
        if (!doc.grants.some((grant) => grant.id === id)) throw new ActionConflict('Grant is no longer active');
        doc.grants = doc.grants.filter((grant) => grant.id !== id);
      });
    },
  };
}
export type AccessPolicy = Awaited<ReturnType<typeof openAccessPolicy>>;
export type AccessSnapshot = Awaited<ReturnType<AccessPolicy['snapshot']>>;

/** Apply the Project Manager's existing delegated grants, otherwise surface the request to the operator. */
export async function authorize(policy: AccessPolicy, request: AccessRequest) {
  const operation = normalize(request.operation);
  const snapshot = await policy.snapshot();
  const denied = snapshot.requests.find((row) => row.choice === 'reject' && row.request.task === request.task &&
    row.request.repo === request.repo && same(row.request.operation, operation));
  if (denied) return { status: 'rejected' as const, note: denied.note };
  if (resolveAccess({ ...request, operation }, snapshot.grants) === 'allowed') return { status: 'allowed' as const };
  const decision = await policy.requestAccess({ ...request, operation });
  return { status: 'pending' as const, id: decision.id };
}
