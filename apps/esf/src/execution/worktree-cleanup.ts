import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { trustedEnv } from '../bootstrap/fixture.js';
import { canonicalOwnedDirectory } from '../project/config.js';
import type { MergeReceipt } from './local-landing.js';
import { canonicalRepo, git, oid, targetOid, withRepoLock } from './project-git.js';
import { executable } from './sandbox.js';
import type { Workspace } from './workspace.js';

export type CleanupResult = 'removed' | 'missing' | 'retained';
export type CleanupInput = { root: string; state: string; id: string; repo: string; feature: string; receipt: MergeReceipt; workspace: Workspace };

export async function workspacePresence(path: string): Promise<'present' | 'missing' | 'retained'> {
  try {
    const entry = await lstat(path);
    return entry.isDirectory() && entry.uid === process.getuid!() && await realpath(path) === path ? 'present' : 'retained';
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'retained'; }
}

export async function removeMergedWorkspace(input: CleanupInput): Promise<CleanupResult> {
  const { root, state, id, repo: name, feature, receipt, workspace } = input;
  if (!/^[a-f0-9-]{36}$/.test(id) || ![feature, workspace.base, receipt.commit, receipt.base].every((value) => oid.test(value))) return 'retained';
  const dir = join(state, 'runs', id);
  const checkout = join(dir, 'checkout');
  if (workspace.worktree !== checkout || workspace.privateRepo !== join(dir, 'private-repo') || workspace.featureRef !== `refs/heads/esf/${id}`) return 'retained';
  const presence = await workspacePresence(checkout);
  if (presence !== 'present') return presence;
  try {
    const mirror = await canonicalOwnedDirectory(join(dir, 'checkout-source'));
    const common = await canonicalOwnedDirectory(join(mirror, '.git'));
    const repo = await canonicalRepo(root, name);
    return await withRepoLock(repo, async () => {
      const tip = await targetOid(repo, receipt.target);
      if (await git(repo, 'rev-parse', '--verify', workspace.featureRef) !== feature) return 'retained';
      await git(repo, 'merge-base', '--is-ancestor', receipt.commit, tip);
      await git(repo, 'merge-base', '--is-ancestor', feature, receipt.commit);
      if (await git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
        await git(checkout, 'symbolic-ref', 'HEAD') !== 'refs/heads/esf-checkout' ||
        await git(checkout, 'rev-parse', 'HEAD') !== workspace.base ||
        await git(checkout, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none')) return 'retained';
      // Never force, delete a branch, or load project Worktrunk hooks/config.
      await promisify(execFile)(executable('wt'), ['--config', '/dev/null', 'remove', checkout, '--no-delete-branch', '--foreground', '--no-hooks'], {
        cwd: mirror, timeout: 25_000,
        env: { ...trustedEnv(), HOME: dir, GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
          GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false', GIT_CONFIG_KEY_2: 'submodule.recurse', GIT_CONFIG_VALUE_2: 'false' },
      });
      return await workspacePresence(checkout) === 'missing' ? 'removed' : 'retained';
    });
  } catch { return 'retained'; }
}
