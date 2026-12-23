import { createHash, randomBytes } from 'node:crypto';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createConnection, createServer as createLocalServer, type Server } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertFixture, type DemoFixture } from './bootstrap/fixture.js';
import { ActionConflict, parseAction } from './contracts.js';
import { openEsfStore, type EsfStore } from './durable-store.js';
import { pairing, validCsrf } from './http/pairing.js';
import { streamEvents } from './http/events.js';
import { startDemoTasks } from './tasks/demo-task.js';
import { controlSocket, type InstanceRegistration } from './bootstrap/instance.js';
import { discoverRepos, enrolRepo, modelSetup, pendingRepoSetup, proposeRepoSetup, readEnrollments, type SetupStep, type SetupTurn } from './bootstrap/onboard-repo.js';
import { localTarget, readProjectConfig, relativeRepo } from './project/config.js';
import { DirtyTarget, MovedTarget, RepoBusy } from './execution/project-git.js';
import { isAgentRole } from './execution/agent-session.js';
import { notifyLinux } from './tasks/notifications.js';
import { startProjectManager, type FeatureReviewer, type ManagerTurn, type ResourceRef } from './tasks/manager.js';

export type InstanceConfig = { port?: number; model?: string; testProvider?: boolean } & (
  { fixture: DemoFixture; project?: never } | { project: InstanceRegistration; fixture?: never; setup?: SetupTurn; managerTurn?: ManagerTurn; reviewFeature?: FeatureReviewer; now?: () => number }
);
export interface EsfService {
  origin: string;
  store: EsfStore;
  pairingLink(): Promise<string>;
  close(): Promise<void>;
}

const assets = fileURLToPath(new URL('../dist/', import.meta.url));
function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function json(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type'] !== 'application/json') throw new TypeError('Expected JSON');
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 48 * 1024) throw new TypeError('Request too large');
  }
  return JSON.parse(body);
}

function listen(server: Server, options: { path: string } | { host: string; port: number }) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options, () => { server.off('error', reject); resolve(); });
  });
}
function closeServer(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}
async function sessionSecret(root: string): Promise<Buffer> {
  const path = join(root, 'session.key');
  await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const secret = await readFile(path);
  if (secret.length !== 32) throw new Error('Invalid ESF session key');
  return secret;
}

export async function startEsf(config: InstanceConfig): Promise<EsfService> {
  if (config.fixture) assertFixture(config.fixture);
  const project = config.project;
  const root = config.fixture?.root ?? project!.state;
  const id = createHash('sha256').update(root).digest('hex');
  const lease = createLocalServer((socket) => socket.destroy());
  // Linux's abstract namespace releases the exclusive writer lease on process exit.
  await listen(lease, { path: `\0eregion-esf-${id}` });
  let store: EsfStore | undefined;
  let mint: Server | undefined;
  let tasks: { close(): Promise<void> } | undefined;
  const http = createHttpServer({ requestTimeout: 15_000, headersTimeout: 10_000 });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const closed = closeServer(http);
    http.closeAllConnections();
    await closed;
    if (mint) await closeServer(mint);
    try {
      await tasks?.close();
      await store?.close();
    } finally { await closeServer(lease); }
  })();

  try {
    const secret = await sessionSecret(root);
    const db = store = await openEsfStore(join(root, 'state.sqlite'));
    await listen(http, { host: '127.0.0.1', port: config.port ?? project?.port ?? 0 });
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Missing dashboard address');
    const expectedHost = `127.0.0.1:${address.port}`;
    const origin = `http://${expectedHost}`;
    const pairingSocket = project ? controlSocket(project) : join(root, `mint-${randomBytes(6).toString('hex')}.sock`);
    if (project) await rm(pairingSocket, { force: true });
    const auth = pairing(secret, origin, id);
    const manager = project ? await startProjectManager({ root: project.root, state: root, model: config.model,
      testProvider: config.testProvider, turn: config.managerTurn, review: config.reviewFeature, now: config.now,
      notify: config.testProvider ? undefined : (request) => notifyLinux(origin, request) }) : undefined;
    tasks = manager;
    mint = createLocalServer((socket) => { socket.on('error', () => socket.destroy()); socket.end(auth.mint()); });
    await listen(mint, { path: pairingSocket });
    await chmod(pairingSocket, 0o600);
    const demo = config.fixture ? startDemoTasks(db, config.fixture, { model: config.model, testProvider: config.testProvider }) : undefined;
    if (demo) tasks = demo;
    let settingUp = false;
    let setupStep: SetupStep | undefined;

    async function route(req: IncomingMessage, res: ServerResponse) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const host = req.headers.host;
      const suppliedOrigin = req.headers.origin;
      const path = req.url;
      const appPath = path === '/' || !!project && /^\/(?:setup|tasks\/[\w-]+|runs\/[\w-]+(?:\/agents\/[\w-]+)?|approvals\/[\w-]+|reviews\/[\w-]+|settings(?:\/[\w-]+)?|workflows|evidence)$/.test(path ?? '');
      const navigation = req.method === 'GET' && appPath && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
      if (host !== expectedHost || (suppliedOrigin !== undefined && suppliedOrigin !== origin) ||
        req.headers['sec-fetch-site'] === 'cross-site' && path !== '/' && !navigation) {
        return send(res, 403, { error: 'Not a same-origin request' });
      }
      if (req.method === 'GET' && (appPath || /^\/assets\/[\w.-]+\.(js|css|woff2)$/.test(path ?? ''))) {
        const name = appPath ? 'index.html' : path!.slice(1);
        const contents = await readFile(join(assets, name)).catch(() => null);
        if (!contents) return send(res, 404, { error: 'Build the dashboard first' });
        const mediaType = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' :
          name.endsWith('.woff2') ? 'font/woff2' : 'text/html; charset=utf-8';
        res.writeHead(200, { 'Content-Type': mediaType });
        res.end(contents);
        return;
      }
      if (req.method === 'POST' && suppliedOrigin !== origin) return send(res, 403, { error: 'Origin required' });
      if (req.method === 'POST' && path === '/api/v1/pair') {
        const body = await json(req) as { ticket?: unknown } | null;
        const session = auth.redeem(body?.ticket);
        if (!session) return send(res, 403, { error: 'Invalid or expired pairing ticket' });
        res.setHeader('Set-Cookie', session.cookie);
        return send(res, 200, { csrf: session.csrf });
      }
      const csrf = auth.authenticate(req);
      // Cookies on a loopback host are not port-scoped. Require the
      // origin-held pairing verifier for reads as well as mutations.
      if (!csrf || !validCsrf(csrf, req.headers['x-esf-csrf'])) {
        return send(res, 403, { error: 'Pair this browser with ESF' });
      }
      if (project && path === '/api/v1/setup' && req.method === 'GET') {
        const [enrollments, portable, repos, proposal] = await Promise.all([readEnrollments(project.root, root), readProjectConfig(project.root), discoverRepos(project.root), pendingRepoSetup(root)]);
        return send(res, 200, { enrollments, portable, repos, proposal });
      }
      if (project && req.method === 'GET' && path === '/api/v1/setup/pending') return send(res, 200, { proposal: await pendingRepoSetup(root) });
      if (project && req.method === 'GET' && path === '/api/v1/setup/progress') return send(res, 200, { step: setupStep });
      if (project && req.method === 'POST' && (path === '/api/v1/setup/propose' || path === '/api/v1/setup/enrol')) {
        const input = await json(req) as { path?: unknown; target?: unknown; reviewService?: unknown; proposalId?: unknown } | null;
        if (settingUp) throw new ActionConflict('Another setup action is in progress');
        settingUp = true;
        try {
          if (path.endsWith('/propose') && relativeRepo(input?.path) && localTarget(input?.target)) {
            return send(res, 200, await proposeRepoSetup({ root: project.root, state: root, path: input.path, target: input.target,
              reviewService: input.reviewService, setup: config.setup ?? modelSetup(config.model), progress: (step) => { setupStep = step; } }));
          }
          if (path.endsWith('/enrol') && typeof input?.proposalId === 'string') {
            setupStep = 'applying';
            return send(res, 200, await enrolRepo({ root: project.root, state: root, proposalId: input.proposalId }));
          }
          throw new TypeError('Choose a repo and local target or approve a setup proposal');
        } finally { settingUp = false; setupStep = undefined; }
      }
      if (path === '/api/v1/snapshot' && req.method === 'GET') {
        const snapshot = manager ? await manager.snapshot() : undefined;
        return send(res, 200, { snapshot: snapshot ? { cursor: snapshot.cursor, messages: [], task: null, project: snapshot } : await db.snapshot(),
          mode: project ? 'project' : 'fixture' });
      }
      if (path === '/api/v1/events' && req.method === 'GET') return streamEvents(req, res, manager ?? db);
      const reviewPreview = /^\/api\/v1\/reviews\/([a-f0-9-]{36})\/preview$/.exec(path ?? '');
      if (manager && reviewPreview && req.method === 'GET') return send(res, 200, await manager.previewStatus(reviewPreview[1]));
      if (manager && reviewPreview && req.method === 'POST') {
        const input = await json(req) as { action?: unknown } | null;
        if (input?.action === 'start') return send(res, 200, await manager.startPreview(reviewPreview[1]));
        if (input?.action === 'stop') { await manager.stopPreview(reviewPreview[1]); return send(res, 200, null); }
        throw new TypeError('Invalid preview action');
      }
      if (manager && path === '/api/v1/capabilities/import' && req.method === 'POST') return send(res, 200, await manager.previewCapability(await json(req)));
      if (manager && path === '/api/v1/actions' && req.method === 'POST') {
        const raw = await json(req) as { requestId?: unknown; kind?: unknown; input?: Record<string, unknown> } | null;
        if (typeof raw?.requestId !== 'string') throw new TypeError('Request ID required');
        const { requestId, kind, input } = raw;
        if (kind === 'chat.clear') {
          if (typeof input?.expectedGeneration !== 'number') throw new TypeError('Conversation generation required');
          return send(res, 202, await manager.clearChat(requestId, input.expectedGeneration));
        }
        if (kind === 'chat.interrupt') {
          if (typeof input?.expectedGeneration !== 'number') throw new TypeError('Conversation generation required');
          return send(res, 202, await manager.interruptChat(requestId, input.expectedGeneration));
        }
        const action = parseAction(raw);
        if (action?.kind === 'chat.submit') {
          const context = input?.context;
          if (context !== undefined && (typeof context !== 'object' || context === null ||
            typeof (context as ResourceRef).id !== 'string' || !['task', 'run'].includes((context as ResourceRef).kind))) throw new TypeError('Invalid chat context');
          const answerTo = input?.answerTo;
          if (answerTo !== undefined && typeof answerTo !== 'string') throw new TypeError('Invalid question reference');
          const expectedGeneration = input?.expectedGeneration;
          if (expectedGeneration !== undefined && (typeof expectedGeneration !== 'number' || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0)) throw new TypeError('Invalid conversation generation');
          return send(res, 202, await manager.submitChat({ requestId, text: action.input.text, context: context as ResourceRef | undefined, answerTo, expectedGeneration }));
        }
        if (action) return send(res, 202, await manager.decide({ requestId, kind: action.kind, ...action.input }));
        if (kind === 'task.control' && typeof input?.id === 'string' && (input.action === 'stop' || input.action === 'restart' || input.action === 'cancel')) {
          return send(res, 202, await manager.applyTaskControl(input.id, input.action, requestId));
        }
        if (kind === 'completion.viewed' && typeof input?.id === 'string') return send(res, 202, await manager.markCompletionViewed(input.id, requestId));
        if (kind === 'appearance.settings') return send(res, 202, await manager.saveAppearance(requestId, input));
        if (kind === 'design.resolve' && typeof input?.id === 'string' && typeof input.digest === 'string' && /^[a-f0-9]{64}$/.test(input.digest) &&
          (input.choice === 'approve' || input.choice === 'reject')) return send(res, 202, await manager.decideDesign(input.id, input.digest, input.choice, requestId));
        if (kind === 'agent.control' && typeof input?.runId === 'string' && isAgentRole(input.role) &&
          (input.action === 'pause' || input.action === 'resume' || input.action === 'instruct')) {
          return send(res, 202, await manager.controlAgent(input.runId, input.role, input.action, requestId, typeof input.text === 'string' ? input.text : undefined));
        }
        if (kind === 'landing.npm-test' && typeof input?.id === 'string' && typeof input.runId === 'string') {
          return send(res, 202, await manager.approveRepositoryTests(input.id, input.runId, requestId));
        }
        if (kind === 'workflow.resume' && typeof input?.id === 'string' && typeof input.runId === 'string' && typeof input.checkpointId === 'string') {
          return send(res, 202, await manager.resumeWorkflow(input.id, input.runId, input.checkpointId, requestId));
        }
        if (kind === 'workflow.review-saved' && typeof input?.id === 'string' && typeof input.runId === 'string' &&
          typeof input.savedRunId === 'string' && typeof input.commit === 'string') {
          return send(res, 202, await manager.reviewSavedWorkflow(input.id, input.runId, input.savedRunId, input.commit, requestId));
        }
        if (kind === 'workflow.retry' && typeof input?.id === 'string' && typeof input.runId === 'string') {
          return send(res, 202, await manager.retryWorkflow(input.id, input.runId, requestId));
        }
        if (kind === 'merge.retry' && typeof input?.id === 'string') return send(res, 202, await manager.retryMerge(input.id, requestId, input.scenario));
        if (kind === 'route.revise' && typeof input?.id === 'string' && typeof input.feedback === 'string' && typeof input.expectedRevision === 'number') {
          return send(res, 202, await manager.reviseAssignment(input.id, input.expectedRevision, input.feedback, requestId));
        }
        if (kind === 'queue.prioritize' && typeof input?.id === 'string') return send(res, 202, await manager.moveToFront(input.id, requestId));
        if (kind === 'execution.settings' && typeof input?.limit === 'number' && (input.routingMode === 'automatic' || input.routingMode === 'review-first')) {
          return send(res, 202, await manager.settings(requestId, input.limit, input.routingMode));
        }
        if (kind === 'access.resolve' && typeof input?.id === 'string' &&
          (input.choice === 'task' || input.choice === 'project' || input.choice === 'reject')) {
          if (input.note !== undefined && typeof input.note !== 'string') throw new TypeError('Invalid rejection note');
          return send(res, 202, await manager.decideAccess(input.id, input.choice, input.note));
        }
        if (kind === 'access.revoke' && typeof input?.id === 'string') {
          await manager.revokeAccess(input.id);
          return send(res, 202, null);
        }
        if (kind === 'capability.create' && input) return send(res, 202, await manager.createCapability(input, requestId));
        if (kind === 'capability.copy' && typeof input?.source === 'string' && typeof input.name === 'string') {
          return send(res, 202, await manager.copyCapability(input.source, input.name, requestId));
        }
        if (kind === 'capability.resolve' && typeof input?.id === 'string' && (input.choice === 'approve' || input.choice === 'reject')) {
          return send(res, 202, await manager.approveCapability({ id: input.id, choice: input.choice }, requestId));
        }
        if (kind === 'capability.assign' && typeof input?.workflow === 'string' && isAgentRole(input.role) && (typeof input.agent === 'string' || input.agent === null)) {
          return send(res, 202, await manager.assignRole({ workflow: input.workflow, role: input.role, agent: input.agent }, requestId));
        }
        if (kind === 'route.specialist' && typeof input?.id === 'string' && isAgentRole(input.role) && (typeof input.agent === 'string' || input.agent === null) &&
          (input.expectedRevision === undefined || Number.isSafeInteger(input.expectedRevision))) {
          return send(res, 202, await manager.specialise(input.id, input.role, input.agent, input.expectedRevision as number | undefined, requestId));
        }
        if (kind === 'brief.approve' && typeof input?.draft === 'string' && input.draft.length <= 5000) {
          return send(res, 202, await manager.approveDraft(requestId, input.draft));
        }
        throw new TypeError('Invalid project action');
      }
      if (demo && path === '/api/v1/actions' && req.method === 'POST') {
        const action = parseAction(await json(req));
        if (!action) return send(res, 400, { error: 'Invalid fixture action' });
        const { requestId, kind, input } = action;
        const receipt = kind === 'chat.submit'
          ? await demo.submitChat({ requestId, text: input.text })
          : await demo.decide({ requestId, kind, ...input });
        return send(res, 202, receipt);
      }
      return send(res, 404, { error: 'Unknown route' });
    }
    http.on('request', (req, res) => {
      route(req, res).catch((error: unknown) => {
        if (res.destroyed || res.headersSent) return res.destroy();
        const status = error instanceof ActionConflict || error instanceof DirtyTarget || error instanceof MovedTarget || error instanceof RepoBusy ? 409
          : error instanceof SyntaxError || error instanceof TypeError ? 400 : 500;
        send(res, status, { error: status === 500 ? 'Service request failed' : (error as Error).message });
      });
    });
    return {
      origin, store: db, close,
      async pairingLink() {
        const ticket = await new Promise<string>((resolve, reject) => {
          const socket = createConnection(pairingSocket);
          let value = '';
          socket.setEncoding('utf8').on('data', (chunk) => { value += chunk; });
          socket.once('error', reject).once('end', () => resolve(value));
        });
        return `${origin}/#${ticket}`;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
