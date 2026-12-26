import type { HostParams } from 'orca/host';
import type { OrcaWorkerApi } from 'orca/worker';
import type { AgentList, WorkspaceSelection } from './protocol.ts';
import { resolveSelection } from './workspaces.ts';

type ResumeAgent = HostParams<'agent.resume'>['agent'];

const supported = [
  'claude',
  'codebuddy',
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-code',
  'gemini',
  'antigravity',
  'opencode',
  'opencode2',
  'pi',
  'mimo-code',
  'droid',
  'grok',
  'devin',
  'omp',
  'prime-agent',
  'copilot',
  'cursor',
  'kimi',
  'muse',
  'zcode',
  'dsh',
  'jcode',
  'kiro',
  'hermes',
] satisfies ResumeAgent[];

function canResume(agent: string): agent is ResumeAgent {
  return supported.some((kind) => kind === agent);
}

/** Resolve a panel selection against a complete local host snapshot. */
export async function currentWorkspace(
  orca: OrcaWorkerApi,
  selection: WorkspaceSelection,
  signal: AbortSignal,
) {
  const { workspaces, truncated } = await orca.host.call('workspace.list', undefined, { signal });
  if (truncated) throw new Error('Orca returned an incomplete workspace list.');
  const resolved = resolveSelection(workspaces, selection);
  if (!resolved.ok) throw new Error(resolved.message);
  const workspace = workspaces.find((row) => row.id === selection.id);
  if (!workspace) throw new Error('Workspace no longer available.');
  return workspace;
}

/** Display live agents and allow an explicit resume only from fresh local history. */
export function registerAgents(orca: OrcaWorkerApi): void {
  async function list(selection: WorkspaceSelection, signal: AbortSignal): Promise<AgentList> {
    const workspace = await currentWorkspace(orca, selection, signal);
    const workspaceId = workspace.id;
    const [{ agents }, { sessions, truncated }] = await Promise.all([
      orca.host.call('agents.list', { workspaceId }, { signal }),
      orca.host.call('agent.listSessions', { workspaceId, limit: 50 }, { signal }),
    ]);
    // A session can have several history rows. A single live or off-branch row vetoes resume.
    const history = new Map<string, AgentList['sessions'][number]>();
    for (const { workspaceId: id, hostId, title, sessionId, agent, running, branch } of sessions) {
      if (id !== workspaceId || hostId !== 'local') continue;
      const key = agent + ':' + sessionId;
      const previous = history.get(key);
      history.set(key, {
        title: previous?.title ?? title,
        sessionId,
        agent,
        running: running || !!previous?.running,
        resumable:
          previous?.resumable !== false &&
          !running &&
          canResume(agent) &&
          branch === workspace.branch &&
          !agents.some((row) => row.sessionId === sessionId),
      });
    }
    return {
      agents: agents.map(({ title, agent, state, task }) => ({
        ...(task?.title ? { task: task.title } : {}),
        title,
        agent,
        state,
      })),
      sessions: [...history.values()],
      truncated,
    };
  }

  orca.panels.handle('cleo.agents', async (input, { signal }) => {
    try {
      return await list(input.selection, signal);
    } catch {
      return {
        agents: [],
        sessions: [],
        truncated: false,
        error: 'Could not read local agents and history. Check Orca permissions and refresh.',
      };
    }
  });

  const resuming = new Set<string>();
  orca.panels.handle('cleo.resume', async (input, { signal }) => {
    const { sessionId, agent, selection } = input;
    if (resuming.has(sessionId)) return { message: 'Already resuming this session.' };
    resuming.add(sessionId);
    try {
      const { sessions } = await list(selection, signal);
      const found = sessions.find((row) => row.agent === agent && row.sessionId === sessionId);
      if (!found?.resumable || !canResume(agent) || signal.aborted) {
        return {
          message: 'Session unavailable, running, or on another branch. Refresh the list.',
        };
      }
      const result = await orca.host.call('agent.resume', {
        workspaceId: selection.id,
        agent,
        sessionId,
      });
      return {
        message: result.started
          ? 'Session resumed in a new terminal.'
          : 'Orca already has this session open.',
      };
    } catch {
      return {
        message: 'Resume unconfirmed. Refresh the agent list before retrying.',
      };
    } finally {
      resuming.delete(sessionId);
    }
  });
}
