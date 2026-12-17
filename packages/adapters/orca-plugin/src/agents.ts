/**
 * The agents view of the CLEO Orca plugin (T14451): which agents run in the
 * chosen workspace, which past sessions can be resumed, and starting an agent
 * on one CLEO task.
 *
 * Everything goes through Orca, never around it:
 *
 * - `agents.list({ workspaceId })` (`agent:read`) lists the running agents.
 * - `agent.listSessions({ workspaceId })` (`history:read`) lists past sessions.
 * - `agent.resume` and `agent.launch` (`agent:launch`) start an agent in a new
 *   terminal of an EXISTING workspace. The plugin never calls
 *   `workspace.create`: Orca and CLEO own worktrees and checkouts.
 *
 * `agent.launch` takes no environment, so "launch on task" sets
 * `CLEO_TASK_ID` through Orca's `agent.launch.before` hook: the launch is
 * registered here first, and the hook, which Orca runs before it spawns the
 * agent, claims it once and adds the variable. See {@link createLaunchRegistry}.
 */

import type { HostParams } from 'orca/host';
import { failure, isRecord, isTaskId } from './cleo-cli.ts';
import type { WorkspaceResolver } from './handlers.ts';
import type { AgentRow, AgentStarted, AgentsView, CleoFailure, SessionRow } from './protocol.ts';
import { isWorkspaceSelection } from './workspaces.ts';

/** An agent `agent.resume` accepts. */
export type ResumableAgent = HostParams<'agent.resume'>['agent'];

/** The agents `agent.resume` can resume by session id (host API 1.10). */
export const RESUMABLE_AGENTS: readonly ResumableAgent[] = [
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
];

/** Agents the "launch on task" action offers, in picker order. */
export const LAUNCHABLE_AGENTS: readonly ResumableAgent[] = [
  'claude',
  'codex',
  'opencode',
  'gemini',
  'kimi',
  'pi',
];

/** Past sessions one agents read asks Orca for. */
export const SESSION_LIMIT = 20;

/** How long a registered launch waits for Orca's `agent.launch.before` hook. */
export const LAUNCH_CLAIM_TTL_MS = 15_000;

/** Name of the environment variable a launched agent finds its CLEO task in. */
export const TASK_ENV_NAME = 'CLEO_TASK_ID';

/**
 * Whether a value names an agent `agent.resume` accepts.
 *
 * @param value - Candidate agent name.
 */
export function isResumableAgent(value: unknown): value is ResumableAgent {
  return RESUMABLE_AGENTS.some((agent) => agent === value);
}

/** One row of Orca's `agents.list` answer. */
export type HostAgent = {
  terminalId: string | null;
  title: string | null;
  agent: string | null;
  state: 'working' | 'blocked' | 'waiting' | 'done';
  stateStartedAt: number;
  sessionId?: string | null;
  task?: { title: string } | null;
};

/** One row of Orca's `agent.listSessions` answer. */
export type HostSession = {
  sessionId: string;
  agent: string;
  title: string;
  workspaceId: string | null;
  updatedAt: number;
  running: boolean;
};

/** What the agents view asks Orca. Every call may reject. */
export type AgentSource = {
  agents(workspaceId: string, signal: AbortSignal): Promise<HostAgent[]>;
  sessions(
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<{ sessions: HostSession[]; truncated: boolean }>;
  resume(
    params: { workspaceId: string; agent: ResumableAgent; sessionId: string },
    signal: AbortSignal,
  ): Promise<{ terminalId: string; started: boolean }>;
  launch(
    params: { workspaceId: string; agent: string; prompt: string },
    signal: AbortSignal,
  ): Promise<{ terminalId: string }>;
};

/** The agents view's requests. None rejects. */
export type AgentHandlers = {
  agents(input: unknown, signal: AbortSignal): Promise<AgentsView | CleoFailure>;
  resume(input: unknown, signal: AbortSignal): Promise<AgentStarted | CleoFailure>;
  launch(input: unknown, signal: AbortSignal): Promise<AgentStarted | CleoFailure>;
};

/**
 * Launches waiting for Orca's `agent.launch.before` hook to give them their
 * task. Orca's hook event names the agent but not the plugin call that caused
 * it, so a launch is matched by agent name, oldest first, within
 * {@link LAUNCH_CLAIM_TTL_MS}, and each is claimed once.
 */
export type LaunchRegistry = {
  /** Records that the plugin is about to launch `agent` on `taskId`. */
  expect(agent: string, taskId: string): void;
  /** The task of the oldest live launch of `agent`, claimed; `null` when none waits. */
  claim(agent: string): string | null;
  /** Drops a launch Orca refused, so a later launch cannot claim it. */
  cancel(agent: string, taskId: string): void;
};

/**
 * Builds the launch registry.
 *
 * @param now - The clock; tests pass their own.
 */
export function createLaunchRegistry(now: () => number = Date.now): LaunchRegistry {
  let pending: { agent: string; taskId: string; at: number }[] = [];
  const live = () => {
    const cutoff = now() - LAUNCH_CLAIM_TTL_MS;
    pending = pending.filter((entry) => entry.at >= cutoff);
  };
  return {
    expect(agent, taskId) {
      live();
      pending.push({ agent, taskId, at: now() });
    },
    claim(agent) {
      live();
      const index = pending.findIndex((entry) => entry.agent === agent);
      const [entry] = index < 0 ? [] : pending.splice(index, 1);
      return entry?.taskId ?? null;
    },
    cancel(agent, taskId) {
      const index = pending.findIndex((entry) => entry.agent === agent && entry.taskId === taskId);
      if (index >= 0) pending.splice(index, 1);
    },
  };
}

/**
 * What the plugin's `agent.launch.before` hook adds to a launch: the task of a
 * launch this plugin registered, or `null` to let the launch pass unchanged.
 *
 * @param registry - The plugin's pending launches.
 * @param event - The hook event: the agent and the environment Orca will add.
 */
export function launchEnvironment(
  registry: LaunchRegistry,
  event: { agent: string; env: Record<string, string> },
): Record<string, string> | null {
  const taskId = registry.claim(event.agent);
  return taskId === null ? null : { ...event.env, [TASK_ENV_NAME]: taskId };
}

/**
 * The prompt a launched agent starts with: which task it is on, and how to
 * read it. It asks the agent to read, not to claim or complete anything.
 *
 * @param taskId - The CLEO task.
 */
export function launchPrompt(taskId: string): string {
  return `Your CLEO task is ${taskId} (${TASK_ENV_NAME} is set). Read it first with \`cleo show ${taskId}\`.`;
}

/** Orca's running agents as view rows. */
function toAgentRows(agents: readonly HostAgent[]): AgentRow[] {
  return agents.slice(0, 100).map((agent, index) => ({
    key: agent.terminalId ?? `agent-${index}`,
    terminalId: agent.terminalId,
    agent: agent.agent,
    title: agent.title?.slice(0, 300) ?? null,
    state: agent.state,
    since: agent.stateStartedAt,
    task: agent.task?.title.slice(0, 300) ?? null,
  }));
}

/** Orca's past sessions as view rows. */
function toSessionRows(sessions: readonly HostSession[]): SessionRow[] {
  return sessions.slice(0, SESSION_LIMIT).map((session) => ({
    sessionId: session.sessionId,
    agent: session.agent,
    title: session.title.slice(0, 300),
    updatedAt: session.updatedAt,
    running: session.running,
    resumable: !session.running && isResumableAgent(session.agent),
  }));
}

/**
 * Builds the agents view's handlers.
 *
 * @param resolver - Re-checks the panel's selection against Orca's list.
 * @param source - Orca's agent methods.
 * @param launches - Where "launch on task" registers its launch for the hook.
 */
export function createAgentHandlers(
  resolver: WorkspaceResolver,
  source: AgentSource,
  launches: LaunchRegistry,
): AgentHandlers {
  /** The workspace id of a request, once its selection still resolves locally. */
  async function workspaceOf(request: Record<string, unknown>, signal: AbortSignal) {
    const selection = request['selection'];
    const target = await resolver.directory(selection, signal);
    if (!target.ok) return target;
    if (!isWorkspaceSelection(selection)) {
      return failure('invalid-request', 'The request names no workspace.');
    }
    return { ok: true as const, workspaceId: selection.id };
  }

  /** An Orca call, or why it failed. */
  async function host<T>(what: string, signal: AbortSignal, call: () => Promise<T>) {
    try {
      return { ok: true as const, value: await call() };
    } catch (error) {
      if (signal.aborted) return failure('cancelled', 'The request was cancelled.');
      return failure('host-error', `Orca could not ${what}: ${String(error)}`);
    }
  }

  return {
    async agents(input, signal) {
      const workspace = await workspaceOf(isRecord(input) ? input : {}, signal);
      if (!workspace.ok) return workspace;
      const agents = await host('list the agents', signal, () =>
        source.agents(workspace.workspaceId, signal),
      );
      if (!agents.ok) return agents;
      const sessions = await host('list past agent sessions', signal, () =>
        source.sessions(workspace.workspaceId, signal),
      );
      return {
        ok: true,
        agents: toAgentRows(agents.value),
        sessions: sessions.ok ? toSessionRows(sessions.value.sessions) : [],
        sessionsTruncated: sessions.ok && sessions.value.truncated,
        sessionsError: sessions.ok ? null : sessions.message,
        launchable: [...LAUNCHABLE_AGENTS],
      };
    },

    async resume(input, signal) {
      const request: Record<string, unknown> = isRecord(input) ? input : {};
      const { agent, sessionId } = request;
      if (!isResumableAgent(agent) || typeof sessionId !== 'string' || sessionId === '') {
        return failure('invalid-request', 'The resume request names no resumable session.');
      }
      const workspace = await workspaceOf(request, signal);
      if (!workspace.ok) return workspace;
      const resumed = await host('resume the session', signal, () =>
        source.resume({ workspaceId: workspace.workspaceId, agent, sessionId }, signal),
      );
      return resumed.ok ? { ok: true, ...resumed.value } : resumed;
    },

    async launch(input, signal) {
      const request: Record<string, unknown> = isRecord(input) ? input : {};
      const { agent, taskId } = request;
      if (!LAUNCHABLE_AGENTS.some((known) => known === agent) || typeof agent !== 'string') {
        return failure('invalid-request', 'The launch request names no agent the plugin offers.');
      }
      if (!isTaskId(taskId))
        return failure('invalid-request', 'The task id is not a CLEO task id.');
      const workspace = await workspaceOf(request, signal);
      if (!workspace.ok) return workspace;
      launches.expect(agent, taskId);
      const launched = await host('launch the agent', signal, () =>
        source.launch(
          { workspaceId: workspace.workspaceId, agent, prompt: launchPrompt(taskId) },
          signal,
        ),
      );
      if (!launched.ok) {
        launches.cancel(agent, taskId);
        return launched;
      }
      return { ok: true, terminalId: launched.value.terminalId, started: true };
    },
  };
}
