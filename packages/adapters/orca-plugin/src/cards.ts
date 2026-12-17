import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { OrcaWorkerApi } from 'orca/worker';
import { currentWorkspace } from './agents.ts';
import { type CleoRunner, isRecord, isTaskId, showArgv } from './cleo-cli.ts';
import type { WorkspaceSelection } from './protocol.ts';
import { type HostWorkspace, isLocalHost } from './workspaces.ts';

const execute = promisify(execFile);

async function boundWorktree(run: CleoRunner, selection: WorkspaceSelection) {
  if (!isLocalHost(selection.hostId) || !isAbsolute(selection.path)) return null;
  // Large checkouts can exceed the ordinary read budget during worktree classification.
  const argv = ['worktree', 'list', '--json']; // raw-git-worktree-ok: CLEO CLI read.
  const result = await run(argv, { cwd: selection.path, timeoutMs: 45_000 });
  if (!result.ok || !Array.isArray(result.data.worktrees)) return null;
  const matches = result.data.worktrees.filter(
    (row) => isRecord(row) && row.path === selection.path,
  );
  const row = matches[0];
  if (matches.length !== 1 || !isRecord(row) || !isTaskId(row.taskId)) return null;
  return { taskId: row.taskId, branch: row.branch };
}

/** Only CLEO's unique local worktree record can establish the current task. */
export async function binding(run: CleoRunner, selection: HostWorkspace): Promise<string | null> {
  const record = await boundWorktree(run, selection);
  return record && record.branch === selection.branch ? record.taskId : null;
}

function linkedPr(verification: unknown) {
  if (!isRecord(verification) || !isRecord(verification.evidence)) return null;
  const implemented = verification.evidence.implemented;
  if (!isRecord(implemented) || !Array.isArray(implemented.atoms)) return null;
  const ids = new Set<number>();
  for (const atom of implemented.atoms) {
    if (
      isRecord(atom) &&
      atom.kind === 'pr' &&
      typeof atom.prNumber === 'number' &&
      Number.isSafeInteger(atom.prNumber) &&
      atom.prNumber > 0
    )
      ids.add(atom.prNumber);
  }
  return ids.size === 1 ? ids.values().next().value : null;
}

/** Update only an opted-in, still-bound local worktree card through Orca's CLI. */
export async function syncCard(
  orca: OrcaWorkerApi,
  run: CleoRunner,
  selection: WorkspaceSelection,
  taskId: string,
): Promise<{ message: string }> {
  const argv = showArgv(taskId);
  if (!argv) return { message: 'Choose a valid task first.' };
  try {
    const signal = AbortSignal.timeout(50_000);
    const before = await currentWorkspace(orca, selection, signal);
    if (before.kind !== 'worktree') return { message: 'Choose a local task worktree.' };
    const record = await boundWorktree(run, selection);
    if (!record || record.taskId !== taskId || record.branch !== before.branch) {
      return { message: 'CLEO could not confirm this task binding. Refresh the workspace.' };
    }
    const result = await run(argv, { cwd: selection.path, signal });
    if (!result.ok) return { message: result.message };
    const task = result.data.task;
    if (
      !isRecord(task) ||
      task.id !== taskId ||
      typeof task.title !== 'string' ||
      !task.title.trim()
    ) {
      return { message: 'CLEO did not return the bound task.' };
    }
    const pr = linkedPr(task.verification);
    let status: string;
    switch (task.status) {
      case 'done':
        status = 'completed';
        break;
      case 'active':
        status = pr || task.pipelineStage === 'review' ? 'in-review' : 'in-progress';
        break;
      case 'pending':
      case 'blocked':
        status = 'todo';
        break;
      default:
        return { message: 'No Orca board status matches this task.' };
    }
    const current = await currentWorkspace(orca, selection, signal);
    if (current.kind !== 'worktree' || current.branch !== record.branch) {
      return { message: 'The workspace changed during sync. Refresh and retry.' };
    }
    const title = task.title.replace(/\s+/g, ' ').trim().slice(0, 240);
    const { stdout } = await execute(
      'orca',
      [
        'worktree',
        'set',
        '--environment',
        'local',
        '--worktree',
        `path:${current.path}`,
        '--comment',
        `${taskId} · ${task.status} · ${title}`,
        '--workspace-status',
        status,
        ...(pr ? ['--pr', String(pr)] : []),
        '--json',
      ],
      { timeout: 8000, maxBuffer: 512 * 1024, signal, windowsHide: true },
    );
    const answer: unknown = JSON.parse(stdout);
    if (isRecord(answer) && answer.ok === true) return { message: `Synced ${taskId} to Orca.` };
  } catch {
    // A timeout can follow a committed write. Never replay it automatically.
  }
  return { message: 'Card update unconfirmed. Check the workspace before retrying.' };
}
