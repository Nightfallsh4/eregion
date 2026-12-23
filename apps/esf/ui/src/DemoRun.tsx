import type { Choice, DecisionAction, DemoTask, RunObservation } from '../../src/contracts.js';

const names: Record<RunObservation['phase'], string> = {
  starting: 'Starting isolated workflow', build: 'Building', 'waiting-for-check': 'Waiting for check decision',
  'waiting-for-design': 'Waiting for design approval',
  checking: 'Checking', verified: 'Verifying the feature commit', 'feature-ready': 'Feature ready',
  rejected: 'Check rejected', blocked: 'Workflow blocked',
};

export function DemoRun({ task, disabled, decide }: {
  task: DemoTask; disabled: boolean;
  decide(kind: DecisionAction['kind'], id: string, choice: Choice): void;
}) {
  const run = task.run;
  const decision = task.decision;
  return <section aria-labelledby="assignment">
    <p className="eyebrow">Fixture repository · /b · Review first</p>
    <h2 id="assignment">{task.blocker ? 'Workflow blocked' : run ? names[run.phase]
      : task.route === 'pending' ? 'Routing approval' : task.route === 'reject' ? 'Routing rejected' : 'Preparing isolated workspace'}</h2>
    {task.blocker ? <p className="error" role="status">{task.blocker}</p> : <>
      {task.route === 'pending' && <div className="decision">
        <p>Use the focused <code>/b</code> workflow: this is one line in one file, with one required check. It will not merge to <code>dev</code>.</p>
        <div className="actions"><button disabled={disabled} onClick={() => decide('route.resolve', task.id, 'approve')}>Approve &amp; start</button>
          <button className="secondary" disabled={disabled} onClick={() => decide('route.resolve', task.id, 'reject')}>Reject routing</button></div>
      </div>}
      {run && <>
        <p>Run <code data-testid="run-id">{run.id}</code></p>
        {run.nativeRunId && <p>Pi workflow <code>{run.nativeRunId}</code></p>}
        {run.detail && <p role="status">{run.detail}</p>}
        {run.phase === 'waiting-for-check' && decision && <div className="decision">
          <h3>Run the fixture check?</h3>
          <p>The Builder has handed off its change. Allow the isolated <code>./check-status</code> command to verify the new label. Rejecting does not run the command.</p>
          {decision.choice ? <p role="status">Decision saved. Waiting for the worker to acknowledge it.</p> : <div className="actions">
            <button disabled={disabled} onClick={() => decide('decision.resolve', decision.id, 'approve')}>Approve check</button>
            <button className="secondary" disabled={disabled} onClick={() => decide('decision.resolve', decision.id, 'reject')}>Reject check</button>
          </div>}
        </div>}
        {run.phase === 'feature-ready' && <div className="evidence">
          <strong>Fixture check passed</strong>
          <p>Feature commit on <code>esf-demo</code>: <code data-testid="feature-commit">{run.commit}</code></p>
          <pre aria-label="status.txt diff">{'status.txt\n-Ready\n+Available'}</pre>
          <p>Local target <code>dev</code> is unchanged.</p>
        </div>}
      </>}
    </>}
  </section>;
}
