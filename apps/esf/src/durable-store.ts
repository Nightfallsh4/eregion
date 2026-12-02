import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineDoc, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { ActionConflict, checkOperation, fixtureRequest, parseAction, type Action, type ActionReceipt, type Reservation, type RunId, type RunObservation, type RunSpec, type Snapshot } from './contracts.js';

type Document = {
  snapshot: Snapshot;
  admissions: { requestId: string; action: string; receipt: ActionReceipt }[];
  reservations: Reservation[];
  events: Snapshot[];
};
const stateDoc = defineDoc<Document>({
  kind: 'esf.demo', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ snapshot: { cursor: 0, messages: [], task: null }, admissions: [], reservations: [], events: [] }),
  checkpointWhen: () => true,
});

export interface EsfStore {
  admit(action: Action): Promise<ActionReceipt>;
  snapshot(): Promise<Snapshot>;
  eventsSince(cursor: number): Promise<{ reset: boolean; snapshots: Snapshot[] }>;
  recordRun(run: RunObservation): Promise<void>;
  blockTask(reason: string): Promise<void>;
  reserveRun(spec: RunSpec): Promise<RunId>;
  reservation(id: RunId): Promise<Reservation | null>;
  claimLaunch(id: RunId, spec: RunSpec): Promise<boolean>;
  close(): Promise<void>;
}

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

function noteChange(state: Document) {
  state.snapshot.cursor++;
  state.events.push(clone(state.snapshot));
  if (state.events.length > 64) state.events.shift();
}

function sameRunSpec(left: RunSpec, right: RunSpec): boolean {
  return left.assignmentId === right.assignmentId && left.attempt === right.attempt && left.workflow === right.workflow &&
    left.workspace.base === right.workspace.base && left.workspace.featureRef === right.workspace.featureRef &&
    left.workspace.worktree === right.workspace.worktree && left.workspace.privateRepo === right.workspace.privateRepo;
}

export async function openEsfStore(path: string): Promise<EsfStore> {
  const storage = await openNodeSqliteStorage(path);
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
  try {
    const root = await harness.root(context);
    await root.commit(async (tx) => {
      const state = await tx.doc(stateDoc, root.id);
      state.events ??= [];
      state.reservations ??= [];
      state.snapshot.task ??= null;
    }, context);
    return {
      admit(input) {
        const action = parseAction(input);
        if (!action) throw new TypeError('Invalid fixture action');
        const encoded = JSON.stringify(action);
        return root.commit(async (tx) => {
          const state = await tx.doc(stateDoc, root.id);
          const previous = state.admissions.find((item) => item.requestId === action.requestId);
          if (previous) {
            if (previous.action !== encoded) throw new ActionConflict('Request ID already used for a different action');
            return { ...previous.receipt };
          }
          const id = randomUUID();
          const { snapshot } = state;
          if (action.kind === 'chat.submit') {
            if (action.input.text.trim().replace(/[.!]$/, '').toLowerCase() !== fixtureRequest.toLowerCase()) {
              throw new TypeError(`This fixture only accepts: ${fixtureRequest}`);
            }
            if (snapshot.task) throw new ActionConflict('This demo already has its one task');
            snapshot.messages.push({ id, text: action.input.text });
            snapshot.task = { id, route: 'pending', run: null, decision: null, blocker: null };
          } else if (action.kind === 'route.resolve') {
            const task = snapshot.task;
            if (task?.id !== action.input.id || task.route !== 'pending') throw new ActionConflict('Routing approval is not pending');
            task.route = action.input.choice;
          } else {
            const task = snapshot.task;
            if (task?.decision?.id !== action.input.id || task.decision.choice || task.run?.phase !== 'waiting-for-check') {
              throw new ActionConflict('Fixture check decision is not pending');
            }
            task.decision.choice = action.input.choice;
          }
          noteChange(state);
          const receipt = { id, cursor: snapshot.cursor };
          state.admissions.push({ requestId: action.requestId, action: encoded, receipt });
          return { ...receipt };
        }, context);
      },
      async snapshot() {
        const state = await harness.snapshot(stateDoc, root.id, context);
        if (!state) throw new Error('ESF state missing');
        return structuredClone(state.snapshot);
      },
      async eventsSince(cursor) {
        const state = await harness.snapshot(stateDoc, root.id, context);
        if (!state) throw new Error('ESF state missing');
        const reset = !Number.isSafeInteger(cursor) || cursor < (state.events[0]?.cursor ?? state.snapshot.cursor + 1) - 1 || cursor > state.snapshot.cursor;
        return clone({ reset, snapshots: reset ? [state.snapshot] : state.events.filter((event) => event.cursor > cursor) });
      },
      recordRun(run) {
        return root.commit(async (tx) => {
          const state = await tx.doc(stateDoc, root.id);
          const task = state.snapshot.task;
          if (!task || task.run?.id !== run.id || ['feature-ready', 'blocked', 'rejected'].includes(task.run.phase)) return;
          const next = clone(run);
          if (JSON.stringify(task.run) === JSON.stringify(next)) return;
          task.run = next;
          if (run.phase === 'waiting-for-check' && !task.decision) {
            task.decision = { id: `${run.id}:${checkOperation}`, operation: checkOperation, choice: null };
          }
          noteChange(state);
        }, context);
      },
      blockTask(reason) {
        return root.commit(async (tx) => {
          const state = await tx.doc(stateDoc, root.id);
          if (!state.snapshot.task || state.snapshot.task.blocker) return;
          state.snapshot.task.blocker = reason;
          noteChange(state);
        }, context);
      },
      reserveRun(spec) {
        return root.commit(async (tx) => {
          const state = await tx.doc(stateDoc, root.id);
          // Earlier Phase 1.1 pilot databases predate the reservation list.
          state.reservations ??= [];
          const previous = state.reservations.find((row) => row.spec.assignmentId === spec.assignmentId && row.spec.attempt === spec.attempt);
          if (previous) {
            if (!sameRunSpec(previous.spec, spec)) throw new ActionConflict('Reservation no longer matches the requested run');
            return previous.id;
          }
          const id = randomUUID();
          state.reservations.push({ id, spec, launchIntended: null });
          if (state.snapshot.task?.id === spec.assignmentId && state.snapshot.task.route === 'approve') {
            state.snapshot.task.run = { id, phase: 'starting' };
            noteChange(state);
          }
          return id;
        }, context);
      },
      async reservation(id) {
        const state = await harness.snapshot(stateDoc, root.id, context);
        return structuredClone(state?.reservations?.find((row) => row.id === id) ?? null);
      },
      claimLaunch(id, spec) {
        return root.commit(async (tx) => {
          const state = await tx.doc(stateDoc, root.id);
          const reservation = state.reservations?.find((row) => row.id === id);
          if (!reservation || !sameRunSpec(reservation.spec, spec)) throw new ActionConflict('Missing matching launch reservation');
          if (reservation.launchIntended) return false;
          reservation.launchIntended = Date.now();
          return true;
        }, context);
      },
      close: () => harness.close(context),
    };
  } catch (error) {
    await harness.close(context);
    throw error;
  }
}
