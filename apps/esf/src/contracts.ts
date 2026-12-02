export type Action = {
  requestId: string;
  kind: 'chat.submit';
  input: { text: string };
};

export type ActionReceipt = {
  id: string;
  cursor: number;
};

export type Snapshot = {
  cursor: number;
  messages: { id: string; text: string }[];
};

export class ActionConflict extends Error {}

export function parseAction(raw: unknown): Action | null {
  const value = raw as Partial<Action> | null;
  if (value?.kind !== 'chat.submit' || typeof value.requestId !== 'string' ||
    !/^[\w-]{1,100}$/.test(value.requestId) || typeof value.input?.text !== 'string' ||
    !value.input.text.trim() || value.input.text.length > 2_000) return null;
  return { requestId: value.requestId, kind: value.kind, input: { text: value.input.text } };
}
