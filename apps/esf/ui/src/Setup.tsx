import { useEffect, useState, type FormEvent } from 'react';
import type { RepoCandidate, RepoEnrollment, SetupProposal, SetupStep } from '../../src/bootstrap/onboard-repo.js';
import type { ProjectConfig, Target } from '../../src/project/config.js';

export type Api = <T>(path: string, body?: unknown) => Promise<T>;
export type SetupState = { repos: RepoCandidate[]; enrollments: RepoEnrollment[]; portable: ProjectConfig; proposal?: SetupProposal };

const stepLabels: Record<SetupStep, string> = {
  snapshot: 'Preparing an isolated copy of the selected branch…',
  drafting: 'Asking the setup model to draft a quality profile…',
  revising: 'Revising the proposal after a sandbox tool was unavailable…',
  checking: 'Running the required checks in isolation…',
  applying: 'Applying the approved setup to the local target…',
};

export function SetupApproval({ proposal, disabled, enrol }: { proposal: SetupProposal; disabled: boolean; enrol: () => void }) {
  return <div className="decision">
    <h3>Review setup proposal · {proposal.path}</h3>
    <p>{proposal.files.length ? 'Commit the quality setup and these supporting changes:' : `Keep the existing quality profile on ${proposal.target}.`}</p>
    {proposal.files.length > 0 && <ul>{proposal.files.map((file) => <li key={file}><code>{file}</code></li>)}</ul>}
    <h4>Setup conversation</h4><ul>{proposal.conversation.map((text, i) => <li key={i}>{text}</li>)}</ul>
    <p>Required checks passed: {proposal.checks.map((check) => check.name).join(', ')}. Service startup is not tested during setup.</p>
    <button disabled={disabled} onClick={enrol}>{proposal.files.length ? `Approve, commit to ${proposal.target} & enrol` : `Approve & enrol on ${proposal.target}`}</button>
  </div>;
}

export function Setup({ api, onEnrolled }: { api: Api; onEnrolled: (row: RepoEnrollment) => void }) {
  const [state, setState] = useState<SetupState>();
  const [path, setPath] = useState('');
  const [target, setTarget] = useState<Target | ''>('');
  const [metadata, setMetadata] = useState('');
  const [proposal, setProposal] = useState<SetupProposal>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [setupAction, setSetupAction] = useState<SetupStep>();
  const [lastEnrolled, setLastEnrolled] = useState<string>();
  useEffect(() => {
    if (!busy || !loaded) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const progress = await api<{ step?: SetupStep }>('setup/progress');
        if (!stopped && progress.step) setSetupAction(progress.step);
      } catch { /* The original setup request reports connection errors. */ }
      if (!stopped) timer = setTimeout(poll, 600);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [api, busy, loaded]);
  async function scan() {
    setError(''); setBusy(true);
    try {
      const next = await api<SetupState>('setup');
      setState(next);
      setLoaded(true);
      if (next.proposal) {
        setProposal(next.proposal); setPath(next.proposal.path); setTarget(next.proposal.target);
      } else if (next.portable.repo && next.repos.some((repo) => repo.path === next.portable.repo?.path)) {
        setPath(next.portable.repo.path); setTarget(next.portable.repo.target);
      }
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  useEffect(() => { void scan(); }, []);
  const available = state?.repos.filter((repo) => !state.enrollments.some((row) => row.path === repo.path));
  const selected = available?.find((row) => row.path === path);
  async function propose(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setSetupAction('snapshot'); setError(''); setProposal(undefined); setLastEnrolled(undefined);
    try {
      setProposal(await api<SetupProposal>('setup/propose', { path, target, reviewService: metadata.trim() ? JSON.parse(metadata) : undefined }));
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  async function enrol() {
    if (!proposal) return;
    setBusy(true); setSetupAction('applying'); setError('');
    try {
      const row = await api<RepoEnrollment>('setup/enrol', { proposalId: proposal.id });
      setState((previous) => previous && { ...previous, enrollments: [...previous.enrollments, row] });
      setPath(''); setTarget(''); setMetadata('');
      setProposal(undefined);
      setLastEnrolled(row.path);
      onEnrolled(row);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  return <section aria-labelledby="setup-title">
    <p className="eyebrow">PROJECT SETUP / LOCAL ONLY</p>
    <h1 id="setup-title">Set up a repository</h1>
    {state?.enrollments.map((row) => <p key={row.path}><strong>Enrolled</strong> · <code>{row.path}</code> → <code>{row.target}</code></p>)}
    <>
      <p>Select one primary Git checkout and an existing local target. Nothing is enrolled until its approved quality profile lands.</p>
      {error && <pre className="error" role="alert">Not enrolled · {error}</pre>}
      <p role="status" aria-live="polite">{busy ? loaded && setupAction ? `${path} → ${target}: ${stepLabels[setupAction]}` : 'Scanning for repositories…'
        : proposal && !error ? 'Checks passed. Review the proposal below to finish onboarding.'
          : lastEnrolled ? `${lastEnrolled} enrolled. Check Overview for the project brief draft.` : null}</p>
      {state && !available?.length && <p>No further eligible Git repositories found. <button className="secondary" disabled={busy} onClick={() => void scan()}>Scan again</button></p>}
      {!!available?.length && <form onSubmit={propose}>
        <label>Repository <select disabled={busy} value={path} onChange={(event) => { setPath(event.target.value); setTarget(''); setProposal(undefined); }}>
          <option value="">Select a repository</option>{available.map((row) => <option key={row.path} value={row.path}>{row.path === '.' ? 'Project root (.)' : row.path}</option>)}
        </select></label>
        <label>Local merge target <select disabled={busy || !selected} value={target} onChange={(event) => { setTarget(event.target.value as Target); setProposal(undefined); }}>
          <option value="">Choose dev or main</option>{selected?.targets.map((row) => <option key={row.target} value={row.target}>{row.target} · quality profile {row.profile}</option>)}
        </select></label>
        {selected && !selected.targets.length && <p>This checkout needs an existing local <code>dev</code> or <code>main</code> branch.</p>}
        <details><summary>Optional review service metadata</summary><p>Schema only in this phase. Setup will not start a service.</p>
          <label htmlFor="review-metadata">Review service JSON</label><textarea id="review-metadata" disabled={busy} value={metadata} onChange={(event) => { setMetadata(event.target.value); setProposal(undefined); }} maxLength={4000} />
        </details>
        <button disabled={busy || !selected || !target}>{error ? 'Retry setup' : 'Review & set up selected repo'}</button>
      </form>}
      {proposal && <SetupApproval proposal={proposal} disabled={busy} enrol={() => void enrol()} />}
    </>
  </section>;
}
