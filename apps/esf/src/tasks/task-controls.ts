import { ActionConflict } from '../contracts.js';
import type { ProjectTask } from './manager.js';

export type TaskControl = 'stop' | 'restart' | 'cancel';

export function changeTaskControl(task: ProjectTask, action: Exclude<TaskControl, 'cancel'>) {
  if (action === 'stop') {
    if (task.manualStop || !['needs-approval', 'approved', 'running', 'waiting-for-design', 'waiting-for-check', 'feature-ready', 'verifying'].includes(task.status)) {
      throw new ActionConflict('Only pending work can be stopped');
    }
    task.manualStop = true;
    if (task.status === 'running' || task.status === 'verifying' || task.status === 'waiting-for-design' || task.status === 'waiting-for-check') {
      task.status = 'stopping';
    } else {
      task.status = 'stopped';
    }
  } else {
    if (!task.manualStop || task.status !== 'stopped') throw new ActionConflict('Wait for the task to stop before restarting');
    task.manualStop = false;
    task.status = task.run?.phase === 'feature-ready' ? 'feature-ready'
      : task.run?.phase === 'waiting-for-design' && !task.designDecision ? 'waiting-for-design'
      : task.run?.phase === 'waiting-for-check' && !task.decision ? 'waiting-for-check'
        : task.run ? 'running' : task.route.choice === 'approve' ? 'approved' : 'needs-approval';
  }
}