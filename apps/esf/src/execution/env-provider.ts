import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { ActionConflict } from '../contracts.js';
import { canonicalOwnedDirectory } from '../project/config.js';
import { authorize, resolveAccess, type AccessPolicy, type AccessRequest, type Operation } from './access-policy.js';
import { sandboxArgs } from './sandbox.js';
import { trustedEnv } from '../bootstrap/fixture.js';

export type EnvRequest = AccessRequest & { operation: Extract<Operation, { kind: 'env' }> };
export type ScopedEnv = Readonly<Record<string, string>>;

/** root is resolved by the caller from trusted repo registration or the ESF secrets directory. */
export async function resolveEnv(policy: AccessPolicy, input: EnvRequest, root: string): Promise<ScopedEnv> {
  if (resolveAccess(input, (await policy.snapshot()).grants) !== 'allowed') throw new ActionConflict('Named dotenv access is not approved');
  const { source, keys } = input.operation;
  const file = await open(join(await canonicalOwnedDirectory(root), source.replace(/^esf:/, '')), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 65536) throw new Error('Invalid dotenv source');
    const bytes = Buffer.alloc(65537);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead === bytes.length) throw new Error('Invalid dotenv source');
    const parsed = parseEnv(bytes.subarray(0, bytesRead).toString('utf8'));
    const scoped: Record<string, string> = Object.create(null);
    for (const key of keys) {
      const value = parsed[key];
      if (!Object.hasOwn(parsed, key) || typeof value !== 'string') throw new Error('An approved name is missing from the dotenv source');
      scoped[key] = value;
    }
    return Object.freeze(scoped);
  } finally { await file.close(); }
}

type EnvCheck = { workspace: string; repoRoot: string; state: string; bubblewrap: string; commands: Record<string, string>; checks: string[] };
const loader = `const {spawn}=require('node:child_process'); let payload='';
process.stdin.setEncoding('utf8').on('data', x => payload+=x).on('end', () => {
  const child=spawn('/bin/sh',['-c',process.argv[1]],{env:{...process.env,...JSON.parse(payload)},stdio:'ignore'});
  child.on('error',()=>process.exit(1)); child.on('exit',(code)=>process.exit(code ?? 1));
});`;

/** Run only an already pinned check. The child never shares output or writes with its caller. */
export async function runEnvCheck(policy: AccessPolicy, request: EnvRequest, check: EnvCheck, signal?: AbortSignal) {
  const { command: name, mode, source } = request.operation;
  if (!name || !check.checks.includes(name) || !Object.hasOwn(check.commands, name) || !['command', 'file'].includes(mode)) {
    throw new TypeError('Dotenv access is restricted to a pinned quality check');
  }
  const command = check.commands[name];
  const input = { ...request, operation: { ...request.operation, commandDigest: createHash('sha256').update(command).digest('hex') } };
  const decision = await authorize(policy, input);
  if (decision.status !== 'allowed') return decision;
  const scoped = await resolveEnv(policy, input, source.startsWith('esf:') ? join(check.state, 'secrets') : check.repoRoot);
  const mounts = [{ host: await canonicalOwnedDirectory(check.workspace), guest: '/workspace', readonly: true }];
  const temporary = mode === 'file' ? await mkdtemp(join(tmpdir(), 'esf-env-')) : undefined;
  try {
    let payload: ScopedEnv = scoped;
    if (temporary) {
      const file = join(temporary, 'test.env');
      const contents = Object.entries(scoped).map(([key, value]) => {
        const quote = ['"', "'", '`'].find((delimiter) => !value.includes(delimiter));
        if (!quote) throw new Error('An approved value cannot be represented in a projected dotenv file');
        return `${key}=${quote}${value}${quote}`;
      }).join('\n');
      await writeFile(file, contents, { flag: 'wx', mode: 0o600 });
      mounts.push({ host: file, guest: '/run/esf/test.env', readonly: true });
      payload = { ESF_DOTENV_FILE: '/run/esf/test.env' };
    }
    const timeout = AbortSignal.timeout(60_000);
    const passed = await new Promise<boolean>((resolve) => {
      const child = spawn(check.bubblewrap, sandboxArgs(null, ['/usr/bin/node', '-e', loader, command], mounts, { proc: false }),
        { env: trustedEnv(), stdio: ['pipe', 'ignore', 'ignore'], signal: signal ? AbortSignal.any([signal, timeout]) : timeout, killSignal: 'SIGKILL' });
      child.stdin.on('error', () => {});
      child.on('error', () => {});
      child.once('close', (code) => resolve(code === 0));
      child.stdin.end(JSON.stringify(payload));
    });
    return { status: 'ok' as const, passed };
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
}
