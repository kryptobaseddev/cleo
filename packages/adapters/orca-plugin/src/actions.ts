import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { PluginRequestInput } from 'orca';
import type { OrcaWorkerApi } from 'orca/worker';
import { currentWorkspace } from './agents.ts';
import { type CleoRunner, isRecord, isTaskId, runCleo, showArgv } from './cleo-cli.ts';
import type { createPortfolio } from './portfolio.ts';
import type { WorkspaceSelection } from './protocol.ts';

type Action = PluginRequestInput<'cleo.action'>['action'] | 'board';
type Result = { message: string };
const title = 'CLEO dispatch';

// Terminal commands are shell text. Never interpolate workspace paths or arbitrary settings.
const executable = /^\/[a-zA-Z0-9_./-]+$/;

/** Bind panel actions and return the same guarded handler for palette commands. */
export function registerActions(
  orca: OrcaWorkerApi,
  onSync: (selection: WorkspaceSelection, taskId: string) => Promise<Result>,
  onChange: () => void,
  read: CleoRunner = runCleo,
) {
  const busy = new Set<string>();
  const owned = new Map<string, string>();

  async function execute(
    selection: WorkspaceSelection,
    taskId: string,
    action: Action,
    signal: AbortSignal = new AbortController().signal,
    text?: string,
    confirmed?: boolean,
  ): Promise<Result> {
    const argv = showArgv(taskId);
    if (!selection) return { message: 'Choose a CLEO task first.' };
    if ((action === 'block' || action === 'complete') && confirmed !== true) {
      return { message: 'Confirm this change first.' };
    }
    // Only one quoted data argument is allowed. Reject shell expansion, escapes and control keys.
    if (action === 'note' || action === 'block') {
      if (
        typeof text !== 'string' ||
        !text.trim() ||
        text.length > 2000 ||
        /[^\p{L}\p{N}\p{M} .,:;_@#/+()'?=-]/u.test(text)
      ) {
        return {
          message:
            'Use a single line of plain text without shell characters (up to 2000 characters).',
        };
      }
    }
    const workspaceId = selection.id;
    if (busy.has(workspaceId)) return { message: 'A CLEO action is already in progress.' };
    busy.add(workspaceId);
    try {
      const workspace = await currentWorkspace(orca, selection, signal);
      const configured = await orca.settings.get('cleoPath');
      const bin = configured === '' || configured === undefined ? 'cleo' : configured;
      if (typeof bin !== 'string' || (bin !== 'cleo' && !executable.test(bin))) {
        return {
          message:
            'This terminal action needs cleo on PATH or an absolute executable path without spaces or shell characters.',
        };
      }
      const options = { cwd: workspace.path, signal, bin };
      let command: string;
      if (action === 'board') {
        command = `${bin} resume --board --human`;
      } else {
        if (!argv) return { message: 'Choose a valid task.' };
        const shown = await read(argv, options);
        if (!shown.ok) return { message: shown.message };
        const task = shown.data['task'];
        if (!isRecord(task) || task['id'] !== taskId)
          return { message: 'CLEO did not confirm this task.' };

        switch (action) {
          case 'start':
            command = `${bin} start ${taskId}`;
            break;
          case 'complete':
            command = `${bin} complete ${taskId} --no-integrate`;
            break;
          case 'block':
            command = `${bin} update ${taskId} --status blocked --blocked-by="${text?.trim()}"`;
            break;
          case 'note':
            command = `${bin} update ${taskId} --notes="${text?.trim()}"`;
            break;
          case 'sync':
            signal.throwIfAborted();
            return await onSync(selection, taskId);
          case 'dispatch': {
            const parent = task['parentId'];
            if (!isTaskId(parent)) return { message: 'Dispatch requires a task under an epic.' };
            const ready = await read(['orchestrate', 'ready', parent], options);
            if (!ready.ok) return { message: ready.message };
            const tasks = ready.data['readyTasks'];
            if (
              ready.data['epicId'] !== parent ||
              !Array.isArray(tasks) ||
              !tasks.some((row) => isRecord(row) && row['id'] === taskId)
            ) {
              return {
                message: 'CLEO does not list this task as ready for dispatch.',
              };
            }
            // Without exported context hints CLEO can fall back to a native launch.
            command = `printenv ORCA_TERMINAL_HANDLE | grep -q . && ${bin} orchestrate spawn-execute ${taskId}`;
            break;
          }
          case 'verify':
            command = `${bin} verify ${taskId} --run`;
            break;
          case 'adopt':
            if (workspace.kind !== 'worktree' || workspace.branch !== `task/${taskId}`) {
              return {
                message: 'Adoption requires the matching task branch in a local worktree.',
              };
            }
            command = `${bin} worktree adopt . --source manual --task-id ${taskId}`;
            break;
          default:
            return { message: 'Unrecognized action.' };
        }
      }
      const { terminals, truncated } = await orca.host.call(
        'terminal.list',
        { workspaceId },
        { signal },
      );
      if (
        truncated ||
        terminals.some((row) => row.id === owned.get(workspaceId) || row.title === title)
      ) {
        return {
          message:
            'Check the existing dispatch terminal and close it before starting another action. Orca must return a complete terminal list.',
        };
      }
      const live = await currentWorkspace(orca, selection, signal);
      if (live.branch !== workspace.branch || live.kind !== workspace.kind) {
        return {
          message: 'The workspace changed. Refresh before trying again.',
        };
      }
      signal.throwIfAborted();
      // A terminal can become an agent pane. Never send text to an existing terminal.
      const { terminalId } = await orca.host.call('terminal.create', {
        workspaceId,
        title,
        command,
      });
      owned.set(workspaceId, terminalId);
      if (action === 'board') {
        const focused = await orca.host.call('terminal.focus', { terminalId }).catch(() => null);
        return {
          message: focused?.focused
            ? 'Opened the CLEO resume board.'
            : 'See the resume board in CLEO dispatch.',
        };
      }
      onChange();
      return {
        message: `Opened CLEO dispatch for ${taskId}. Check the terminal for the result.`,
      };
    } catch {
      return {
        message: 'Action unconfirmed. Check the workspace and dispatch terminal before retrying.',
      };
    } finally {
      busy.delete(workspaceId);
    }
  }

  orca.panels.handle('cleo.action', (input, { signal }) =>
    execute(input.selection, input.taskId, input.action, signal, input.text, input.confirmed),
  );
  return execute;
}

/** Import only a freshly verified local Nexus project selected from the Portfolio tab. */
export function registerAddProject(
  orca: OrcaWorkerApi,
  portfolio: Pick<ReturnType<typeof createPortfolio>, 'invalidate' | 'load'>,
  changed: () => void,
): void {
  let adding = false;
  orca.panels.handle('cleo.addProject', async (input, { signal }) => {
    if (adding) return { message: 'A project import is already in progress.' };
    adding = true;
    try {
      portfolio.invalidate();
      const { projects, error } = await portfolio.load(signal);
      const matches = projects.filter((row) => row.path === input.path);
      const row = matches[0];
      if (error || matches.length !== 1 || !row || row.inOrca || !isAbsolute(row.path)) {
        return { message: 'Select a local registered project that is not already in Orca.' };
      }
      const path = row.path;
      if ((await realpath(path)) !== path || !(await lstat(join(path, '.cleo'))).isDirectory()) {
        return { message: 'The registered CLEO project path has changed.' };
      }
      const git = await lstat(join(path, '.git')).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      signal.throwIfAborted();
      const { stdout } = await promisify(execFile)(
        'orca',
        [
          'repo',
          'add',
          '--environment',
          'local',
          '--path',
          path,
          '--kind',
          git ? 'git' : 'folder',
          '--json',
        ],
        { timeout: 8000, maxBuffer: 512 * 1024, signal, windowsHide: true },
      );
      const answer: unknown = JSON.parse(stdout);
      if (isRecord(answer) && answer.ok === true) {
        changed();
        return { message: `Added ${row.name} to Orca.` };
      }
    } catch {
      // A timeout can follow a committed import. Do not automatically replay it.
    } finally {
      adding = false;
    }
    return { message: 'Project import unconfirmed. Refresh Portfolio before retrying.' };
  });
}
