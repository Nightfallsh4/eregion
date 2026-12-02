import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertFixture, type DemoFixture } from '../bootstrap/fixture.js';
import { ActionConflict, type RunId, type RunObservation, type RunRef, type RunSpec } from '../contracts.js';
import type { EsfStore } from '../durable-store.js';
import { probeIsolation } from './sandbox.js';
import { assertWorkspace } from './workspace.js';

type Launch = (id: RunId, spec: RunSpec) => Promise<void>;
export type WorkerStatus = RunObservation & { owner?: { pid: number; identity: string } };

export async function processIdentity(pid: number) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z') return null;
    const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return `${boot}:${fields[19]}`;
  } catch { return null; }
}

export function runDirectory(fixture: DemoFixture, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid run ID');
  return join(fixture.root, 'runs', id);
}

export class PiWorkflowAdapter {
  private readonly launch: Launch;

  constructor(private readonly store: EsfStore, private readonly fixture: DemoFixture, launch?: Launch,
    private readonly options: { model?: string; testProvider?: boolean } = {}) {
    assertFixture(fixture);
    this.launch = launch ?? ((id, spec) => this.launchProcess(id, spec));
  }

  async start(id: RunId, spec: RunSpec): Promise<RunRef> {
    if (spec.workflow !== 'b') throw new ActionConflict('The fixture adapter supports /b only');
    if (await this.store.claimLaunch(id, spec)) await this.launch(id, spec);
    return { id };
  }

  async resume(id: RunId): Promise<RunRef> {
    const saved = await this.store.reservation(id);
    if (!saved) throw new ActionConflict('Missing launch reservation');
    if (!saved.launchIntended) return this.start(id, saved.spec);
    // An intent without evidence is uncertain; never repeat a spawn.
    await this.inspect(id);
    return { id };
  }

  async inspect(id: RunId): Promise<RunObservation | null> {
    const saved = await this.store.reservation(id);
    if (!saved) return null;
    if (!saved.launchIntended) return { id, phase: 'starting' };
    const status = await readFile(join(runDirectory(this.fixture, id), 'status.json'), 'utf8')
      .then((json) => JSON.parse(json) as WorkerStatus).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
    if (!status) return Date.now() < saved.launchIntended + 8_000 ? { id, phase: 'starting' }
      : { id, phase: 'blocked', detail: 'Launch outcome could not be confirmed. ESF will not start a duplicate.' };
    const { owner, ...observation } = status;
    if (owner && await processIdentity(owner.pid) !== owner.identity) {
      return { id, phase: 'blocked', nativeRunId: observation.nativeRunId, detail: 'Isolated worker exited before recording its result.' };
    }
    return observation;
  }

  private async launchProcess(id: RunId, spec: RunSpec) {
    const { bubblewrap } = await probeIsolation();
    await assertWorkspace(this.fixture, spec.workspace);
    const dir = runDirectory(this.fixture, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, 'intent.json'), JSON.stringify({ id, spec }), { flag: 'wx', mode: 0o600 });
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'),
      fileURLToPath(new URL('./worker-host.ts', import.meta.url)), dir, bubblewrap,
      this.options.testProvider ? 'fixture-test' : 'operator', this.options.model ?? '',
    ], { detached: true, stdio: 'ignore', cwd: this.fixture.root });
    child.unref();
    await new Promise<void>((resolve, reject) => child.once('spawn', resolve).once('error', reject));
  }
}
