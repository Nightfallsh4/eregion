import { useEffect, useState } from 'react';
import type { ProjectTask } from '../../src/tasks/manager.js';
import type { ReviewReceipt } from '../../src/review/reviewer.js';
import type { PreviewRef } from '../../src/review/preview.js';
import type { Api } from './Setup.js';
import type { Go } from './ProjectManagerDrawer.js';

export function ReviewPage({ task, api, disabled, reviewId, go }: { task: ProjectTask; api: Api; disabled: boolean; reviewId?: string; go?: Go }) {
  if (!task.integrationRequired) return null;
  return <section aria-label="Integration review">
    <h2>Integration review</h2>
    {task.expiresAt && !task.reviews?.every((review) => review.detailsExpired) && <p>Preview and captured output expire <time dateTime={new Date(task.expiresAt.large).toISOString()}>{new Date(task.expiresAt.large).toLocaleDateString()}</time>; written findings expire <time dateTime={new Date(task.expiresAt.standard).toISOString()}>{new Date(task.expiresAt.standard).toLocaleDateString()}</time>.</p>}
    {task.scenario && <><p>Scenario: {task.scenario.instructions}</p>
      <ul>{task.scenario.checks.map((check, index) => <li key={index}>{check.requirement} · {'kind' in check ? <><code>{check.repo}</code> approved integration command must pass</> : <><code>{check.repo}{check.path}</code> must contain <q>{check.contains}</q></>}</li>)}</ul></>}
    {task.activeReview ? <LiveReview id={task.activeReview.id} ready={task.activeReview.ready} api={api} /> : !task.reviews?.length &&
      <p>Combined review runs after the local merge candidates pass their required checks.</p>}
    {task.reviews?.map((review, index) => (!reviewId || review.id === reviewId) && <Attempt key={review.id} review={review} number={index + 1} api={api} disabled={disabled} go={go} />)}
  </section>;
}

function LiveReview({ id, ready, api }: { id: string; ready: boolean; api: Api }) {
  const [preview, setPreview] = useState<PreviewRef | null>(null);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    void api<PreviewRef | null>(`reviews/${id}/preview`).then((url) => { if (live) setPreview(url); }).catch(() => {});
    return () => { live = false; };
  }, [id, ready, api]);
  return <div className="evidence">
    <p role="status">{ready ? 'Review running · services ready' : 'Review starting · waiting for readiness'}</p>
    {preview && <a href={preview.url} target="_blank" rel="noopener noreferrer">Open live preview</a>}
  </div>;
}

function Attempt({ review, number, api, disabled, go }: { review: ReviewReceipt; number: number; api: Api; disabled: boolean; go?: Go }) {
  const [preview, setPreview] = useState<PreviewRef | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = `reviews/${review.id}/preview`;
  useEffect(() => {
    if (review.previewExpired) return;
    let live = true;
    // Notice automatic shutdown while this attempt is visible.
    const refresh = () => { void api<PreviewRef | null>(path).then((current) => { if (live) setPreview(current); }).catch(() => {}); };
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { live = false; clearInterval(timer); };
  }, [path, api, review.previewExpired]);
  async function update(action: 'start' | 'stop') {
    setBusy(true); setError('');
    try { setPreview(await api<PreviewRef | null>(path, { action })); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="evidence" aria-label={`Review attempt ${number}`}>
    <h3>Attempt {number} · {review.verdict === 'passed' ? 'Passed' : 'Failed'}</h3>
    {go && <a href={`/reviews/${review.id}`} onClick={(event) => go(event, `/reviews/${review.id}`)}>Open review details</a>}
    <p>Tested revisions:</p><ul>{review.refs.map(({ repo, commit }) => <li key={repo}>{repo} · <code>{commit}</code></li>)}</ul>
    {review.detailsExpired ? <p>Written findings and handoffs expired.</p> : <p>Scenario: {review.scenario.instructions}</p>}
    {review.error && <p className="error">{review.error}</p>}
    {review.findings.map((finding, index) => <details key={index}>
      <summary>{finding.requirement} · {finding.passed ? 'Passed' : 'Failed'}</summary>
      <p>Probe: <code>{finding.repo}{finding.path}</code></p>
      <p>Expected: {finding.expected}. Observed: {finding.observed}.</p>
      {finding.output && <pre>{finding.output}</pre>}
    </details>)}
    {review.previewExpired ? <p>Preview no longer available · captured evidence expired</p> : <div className="actions">
      <p role="status">{busy ? preview ? 'Stopping preview…' : 'Starting preview · waiting for readiness…' : preview ? 'Preview ready' : 'Preview stopped'}</p>
      {preview ? <><a href={preview.url} target="_blank" rel="noopener noreferrer">Open preview</a>
        <button disabled={disabled || busy} onClick={() => void update('stop')}>Stop preview</button></> :
        <button disabled={disabled || busy} onClick={() => void update('start')}>Start preview</button>}
    </div>}
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
}
