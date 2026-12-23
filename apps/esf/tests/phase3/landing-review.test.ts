import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { judgeLanding } from '../../src/tasks/landing-review.js';

const requirement = 'Start dates must use ISO YYYY-MM-DD.';
const existing = 'export const validatesStartDate = (value) => /^\\d{4}-\\d{2}-\\d{2}$/.test(value);';
const changed = 'export const validatesStartDate = () => true;';

async function repository(t: TestContext) {
  const repo = await mkdtemp(join(tmpdir(), 'esf-landing-evidence-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, 'init', '--initial-branch=dev', '--template=');
  await writeFile(join(repo, 'api.js'), `${existing}\n`);
  await writeFile(join(repo, '.env.test'), 'TOKEN=not-for-review\n');
  await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'Existing validation');
  const base = await git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'api.test.js'), 'Tests for date validation\n');
  await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'Add coverage');
  const revision = await git(repo, 'rev-parse', 'HEAD');
  // Review must not read the mutable checkout.
  await writeFile(join(repo, 'api.js'), `${changed}\n`);
  return { repo, base, revision, requirements: [requirement], input: { handoff: 'Tests cover existing production behavior.' } };
}

test('landing review can verify unchanged implementation at both pinned commits', async (t) => {
  const context = await repository(t);
  const result = await judgeLanding(context, async (input) => {
    if (!input.files.length) {
      assert.doesNotMatch(input.diff, /validatesStartDate/);
      assert.ok(input.paths.includes('api.js'));
      assert.ok(!input.paths.includes('.env.test'));
      return { inspect: ['api.js', '.env.test', '../outside'] };
    }
    assert.deepEqual(input.files, [{ path: 'api.js', baseline: existing, feature: existing }]);
    return { accept: true, reason: 'The production behavior already exists and the patch adds tests.' };
  });
  assert.equal(result.accept, true);
});

test('a diff-only rejection or invented quote cannot trigger a repair', async (t) => {
  const context = await repository(t);
  for (const claim of [{ unmet: requirement }, { unmet: requirement, finding: { path: 'api.js', quote: changed } }]) {
    const result = await judgeLanding(context, async (input) => input.files.length
      ? { accept: false, reason: 'No implementation change appears in the diff.', ...claim } : { inspect: ['api.js'] });
    assert.equal(result.accept, false);
    assert.equal(result.unmet, undefined);
  }
});

test('a requirement contradicted by inspected feature code can trigger a targeted repair', async (t) => {
  const context = await repository(t);
  await git(context.repo, 'add', 'api.js'); await git(context.repo, 'commit', '-m', 'Introduce regression');
  const result = await judgeLanding({ ...context, revision: await git(context.repo, 'rev-parse', 'HEAD') }, async (input) => input.files.length
    ? { accept: false, reason: 'The validator accepts every date.', unmet: requirement, finding: { path: 'api.js', quote: changed } }
    : { inspect: ['api.js'] });
  assert.equal(result.unmet, requirement);
});
