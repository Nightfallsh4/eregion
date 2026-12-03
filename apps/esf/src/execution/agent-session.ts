import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { atomicWrite } from '../project/config.js';

export const agentRoles = ['designer', 'planner', 'builder', 'tester', 'reviewer', 'get-docs'] as const;
export type AgentRole = typeof agentRoles[number];
export const isAgentRole = (value: unknown): value is AgentRole => typeof value === 'string' && agentRoles.includes(value as AgentRole);
export type AgentControl = { pause?: boolean; resumeRequested?: boolean; instructions?: { id: string; text: string }[] };
export type AgentControls = { slot: boolean; roles: Partial<Record<AgentRole, AgentControl>> };
export type TranscriptEntry = { kind: 'message' | 'tool' | 'instruction' | 'prompt' | 'handoff-sent' | 'handoff-received';
  text: string; at: number; label?: string; outcome?: string; durationMs?: number };
export type AgentView = { role: AgentRole; phase: string; state: 'working' | 'paused' | 'finished'; at: number; transcript: TranscriptEntry[]; delivered: string[]; slotReleased?: boolean };
export const agentControlFile = 'agent-control.json';
export const agentViewFile = 'agents.json';

export async function optionalJson<T>(file: string): Promise<T | undefined> {
  return readFile(file, 'utf8').then((value) => JSON.parse(value) as T).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

export function displayText(text: string, max: number) {
  return text.replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{12,}|AKIA[A-Z\d]{16})\b/g, '[redacted]')
    .replace(/((?:password|token|secret|api[_-]?key)["']?\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/\b(Bearer\s+)[\w.~+/=-]+/gi, '$1[redacted]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted private key]').slice(0, max);
}

/** Only the worker host writes observations. Rapid role events share one atomic write queue. */
export async function openAgentSession(dir: string) {
  const rows = new Map((await optionalJson<AgentView[]>(join(dir, agentViewFile)) ?? []).map((row) => [row.role, row]));
  let pending = Promise.resolve();
  const save = () => {
    const data = JSON.stringify([...rows.values()]);
    pending = pending.catch(() => {}).then(() => atomicWrite(join(dir, agentViewFile), data));
    return pending;
  };
  const record = async (role: AgentRole, entry: Omit<TranscriptEntry, 'at'>) => {
    const row = rows.get(role);
    if (!row) return;
    const limit = entry.kind === 'tool' ? 300 : entry.kind === 'instruction' ? 1600 : 6000;
    const text = displayText(entry.text, limit);
    row.transcript.push({ ...entry, label: entry.label && displayText(entry.label, 160),
      text: text.length === limit ? `${text}\n[Excerpt — longer content omitted]` : text, at: Date.now() });
    if (row.transcript.length > 64) row.transcript.shift();
    await save();
  };
  return {
    async event(role: AgentRole, phase: string, started: boolean) {
      const previous = rows.get(role);
      rows.set(role, { role, phase, state: started ? 'working' : 'finished', at: Date.now(),
        transcript: previous?.transcript ?? [], delivered: previous?.delivered ?? [] });
      await save();
    },
    record,
    async boundary(role: AgentRole, next: 'tool' | 'model', signal: AbortSignal) {
      const row = rows.get(role);
      if (!row || row.state === 'finished') throw new Error('No active role for this action');
      while (true) {
        signal.throwIfAborted();
        const controls = await optionalJson<AgentControls>(join(dir, agentControlFile));
        const roleControl = controls?.roles[role];
        if (controls?.slot !== false && !roleControl?.pause) {
          const queued = roleControl?.instructions?.filter(({ id }) => !row.delivered.includes(id)) ?? [];
          if (row.state !== 'working') {
            row.state = 'working'; delete row.slotReleased; row.at = Date.now(); await save();
          }
          if (next === 'tool') return { interrupt: queued.length > 0, instructions: [] };
          for (const item of queued) {
            row.delivered.push(item.id);
            await record(role, { kind: 'instruction', text: item.text });
          }
          return { interrupt: false, instructions: (roleControl?.instructions ?? []).map(({ text }) => text) };
        }
        const slotReleased = controls?.slot === false;
        if (row.state !== 'paused' || row.slotReleased !== slotReleased) {
          row.state = 'paused'; row.slotReleased = slotReleased; row.at = Date.now(); await save();
        }
        await wait(120, undefined, { signal });
      }
    },
  };
}
