import { git, oid, safeRelativeFile } from '../execution/project-git.js';

export type FeatureReview = { accept: boolean; reason: string; unmet?: string };
type Source = { path: string; baseline?: string; feature?: string };
type ReviewInput = { base: string; revision: string; requirements: string[]; diff: string; paths: string[]; files: Source[]; evidence: unknown };
type ReviewContext = { repo: string; base: string; revision: string; requirements: string[]; input: unknown };
const canRead = (path: string) => /^[\w.@-][\w./@ -]{0,239}$/.test(path) && safeRelativeFile(path) &&
  !path.split('/').some((part) => /^(?:\.pi|\.gitmodules|\.npmrc|\.netrc|\.ssh|\.aws|node_modules|acache|secrets?|credentials?)(?:$|\.)/i.test(part)) &&
  !/\.(?:pem|key|p12|pfx|jks)$/i.test(path);
const unavailable = (): FeatureReview => ({ accept: false, reason: 'The Project Manager could not establish the requirement from the reviewed revision. Inspect the retained feature; no automatic repair was queued.' });

async function source(repo: string, revision: string, path: string) {
  const entry = await git(repo, '--literal-pathspecs', 'ls-tree', '-l', revision, '--', path);
  const match = /^100(?:644|755) blob ([a-f0-9]{40}) +([0-9]+)\t/.exec(entry);
  if (!match || Number(match[2]) > 8000) return;
  const text = await git(repo, 'cat-file', 'blob', match[1]);
  if (!/[\0\ufffd]/.test(text)) return text;
}

/** Review committed state, never mutable checkout files. Missing evidence is
 * not a defect and must not authorize another writer run. */
export async function judgeLanding(context: ReviewContext, decide: (input: ReviewInput) => Promise<unknown>): Promise<FeatureReview> {
  const { repo, base, revision, requirements } = context;
  if (!oid.test(base) || !oid.test(revision)) return unavailable();
  const diff = await git(repo, 'diff', '--no-ext-diff', '--no-textconv', base, revision);
  if (!diff || diff.length > 36_000) return { accept: false, reason: 'The patch is unsuitable for automatic landing review.' };
  const paths = (await git(repo, 'ls-tree', '-rz', '--name-only', revision)).split('\0').filter(canRead).slice(0, 240);
  const files: Source[] = [];
  const inspected = new Set<string>();
  let bytes = 0;
  for (let round = 0; round < 3; round++) {
    const raw = await decide({ base, revision, requirements, diff, paths, files: [...files], evidence: context.input });
    if (!raw || typeof raw !== 'object') return unavailable();
    const result = raw as { inspect?: unknown; accept?: unknown; reason?: unknown; unmet?: unknown; finding?: { path?: unknown; quote?: unknown } };
    if (Array.isArray(result.inspect)) {
      if (round === 2) return unavailable();
      const requested = [...new Set(result.inspect.slice(0, 8).filter((path): path is string => typeof path === 'string' && canRead(path)))];
      for (const path of requested) {
        if (inspected.has(path) || inspected.size >= 8) continue;
        inspected.add(path);
        const [baseline, feature] = await Promise.all([source(repo, base, path), source(repo, revision, path)]);
        bytes += (baseline?.length ?? 0) + (feature?.length ?? 0);
        if (bytes > 32_000) break;
        files.push({ path, baseline, feature });
      }
      continue;
    }
    if (typeof result.accept !== 'boolean' || typeof result.reason !== 'string' || !result.reason.trim() || result.reason.length > 1600) return unavailable();
    if (result.accept) return { accept: true, reason: result.reason };
    const finding = result.finding;
    const quote = typeof finding?.quote === 'string' ? finding.quote.trim() : '';
    const grounded = quote.length >= 12 && quote.length <= 600 &&
      files.some((file) => file.path === finding?.path && file.feature?.includes(quote));
    const unmet = typeof result.unmet === 'string' && requirements.includes(result.unmet) ? result.unmet : undefined;
    if (unmet && !grounded) return { accept: false, reason: `${result.reason} No automatic repair was queued because the finding was not grounded in inspected feature code.` };
    return { accept: false, reason: result.reason, ...(unmet ? { unmet } : {}) };
  }
  return unavailable();
}
