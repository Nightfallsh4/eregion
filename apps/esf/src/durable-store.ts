import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineDoc, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { ActionConflict, parseAction, type Action, type ActionReceipt, type Reservation, type RunId, type RunSpec, type Snapshot } from './contracts.js';

const stateDoc = defineDoc<{
  snapshot: Snapshot;
  admissions: { requestId: string; action: string; receipt: ActionReceipt }[];
  reservations: Reservation[];
}>({
  kind: 'esf.demo', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ snapshot: { cursor: 0, messages: [] }, admissions: [], reservations: [] }),
  checkpointWhen: () => true,
});

export interface EsfStore {
  admit(action: Action): Promise<ActionReceipt>;
  snapshot(): Promise<Snapshot>;
  reserveRun(spec: RunSpec): Promise<RunId>;
  reservation(id: RunId): Promise<Reservation | null>;
  claimLaunch(id: RunId, spec: RunSpec): Promise<boolean>;
  close(): Promise<void>;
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
    await root.commit(async (tx) => { await tx.doc(stateDoc, root.id); }, context);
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
          const receipt = { id: randomUUID(), cursor: ++state.snapshot.cursor };
          state.snapshot.messages.push({ id: receipt.id, text: action.input.text });
          state.admissions.push({ requestId: action.requestId, action: encoded, receipt });
          return { ...receipt };
        }, context);
      },
      async snapshot() {
        const state = await harness.snapshot(stateDoc, root.id, context);
        if (!state) throw new Error('ESF state missing');
        return structuredClone(state.snapshot);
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
