export const conversationModes = ['Quiet', 'Focused', 'Verbose'] as const;
export type ConversationMode = typeof conversationModes[number];
export type ConversationUpdate = { kind: 'decision' | 'blocker' | 'scope' | 'outcome' | 'workflow' | 'phase' | 'handoff'; text: string; taskId: string };

export function selectConversationUpdate(event: ConversationUpdate, mode: ConversationMode): ConversationUpdate | null {
  if (mode === 'Verbose' || event.kind === 'decision' || event.kind === 'blocker') return event;
  return mode === 'Focused' && (event.kind === 'scope' || event.kind === 'outcome') ? event : null;
}