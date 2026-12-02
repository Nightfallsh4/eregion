import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineDoc, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { ActionConflict, parseAction, type Action, type ActionReceipt, type Snapshot } from './contracts.js';

const stateDoc = defineDoc<{
  snapshot: Snapshot;
  admissions: { requestId: string; action: string; receipt: ActionReceipt }[];
}>({
  kind: 'esf.demo', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ snapshot: { cursor: 0, messages: [] }, admissions: [] }),
  checkpointWhen: () => true,
});

export interface EsfStore {
  admit(action: Action): Promise<ActionReceipt>;
  snapshot(): Promise<Snapshot>;
  close(): Promise<void>;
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
      close: () => harness.close(context),
    };
  } catch (error) {
    await harness.close(context);
    throw error;
  }
}
