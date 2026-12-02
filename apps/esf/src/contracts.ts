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

export type RunId = string;
export type RunSpec = {
  assignmentId: string;
  attempt: number;
  workflow: 'b';
  workspace: import('./execution/workspace.js').Workspace;
};
export type RunRef = { id: RunId };
export type Reservation = { id: RunId; spec: RunSpec; launchIntended: number | null };
export type RunObservation = RunRef & {
  phase: 'starting' | 'build' | 'waiting-for-check' | 'checking' | 'verified' | 'feature-ready' | 'rejected' | 'blocked';
  nativeRunId?: string;
  commit?: string;
  detail?: string;
};

export class ActionConflict extends Error {}

export function parseAction(raw: unknown): Action | null {
  const value = raw as Partial<Action> | null;
  if (value?.kind !== 'chat.submit' || typeof value.requestId !== 'string' ||
    !/^[\w-]{1,100}$/.test(value.requestId) || typeof value.input?.text !== 'string' ||
    !value.input.text.trim() || value.input.text.length > 2_000) return null;
  return { requestId: value.requestId, kind: value.kind, input: { text: value.input.text } };
}
