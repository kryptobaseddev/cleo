/**
 * State of the CLEO panel's Waves, Portfolio and Agents views, without Orca
 * (T14451). Like `panel-state.ts`, `panel.tsx` only draws what these hold and
 * binds their requests to the plugin worker, so the vitest suite can drive
 * them directly.
 *
 * Each view keeps one read in flight at most: a newer load aborts the older,
 * whose answer is then dropped, never drawn.
 */

import type { Cell, CellFactory } from './panel-state.ts';
import type {
  AgentStarted,
  AgentsView,
  CleoFailure,
  Done,
  OpenWorkspaceRequest,
  PanelView,
  Portfolio,
  ResumeRequest,
  WavePlan,
  WavesRequest,
  WorkspaceRequest,
  WorkspaceSelection,
} from './protocol.ts';

/** The worker requests these views make. Each may reject, as `plugin.request` does. */
export type ViewRequests = {
  waves(input: WavesRequest, signal: AbortSignal): Promise<WavePlan | CleoFailure>;
  portfolio(signal: AbortSignal): Promise<Portfolio | CleoFailure>;
  openWorkspace(input: OpenWorkspaceRequest, signal: AbortSignal): Promise<Done | CleoFailure>;
  agents(input: WorkspaceRequest, signal: AbortSignal): Promise<AgentsView | CleoFailure>;
  resume(input: ResumeRequest, signal: AbortSignal): Promise<AgentStarted | CleoFailure>;
};

/** The tabs in the order the panel shows them. */
export const PANEL_VIEWS: readonly { value: PanelView; label: string }[] = [
  { value: 'tasks', label: 'Tasks' },
  { value: 'waves', label: 'Waves' },
  { value: 'portfolio', label: 'Portfolio' },
  { value: 'agents', label: 'Agents' },
];

/**
 * Whether a value names one of the panel's views.
 *
 * @param value - Candidate view, e.g. from a tab change or a worker post.
 */
export function isPanelView(value: unknown): value is PanelView {
  return PANEL_VIEWS.some((view) => view.value === value);
}

/** One view's last answer and failure, with a loader that drops answers it no longer wants. */
type Loaded<T> = {
  data: Cell<T | null>;
  failure: Cell<CleoFailure | null>;
  loading: Cell<boolean>;
  load(request: (signal: AbortSignal) => Promise<T | CleoFailure>): Promise<void>;
  abort(): void;
};

/** Builds one view's loaded state. */
function loaded<T extends { ok: true }>(cell: CellFactory): Loaded<T> {
  const data = cell<T | null>(null);
  const failure = cell<CleoFailure | null>(null);
  const loading = cell(false);
  let current = new AbortController();
  return {
    data,
    failure,
    loading,
    async load(request) {
      current.abort();
      const controller = new AbortController();
      current = controller;
      loading.set(true);
      let answer: T | CleoFailure;
      try {
        answer = await request(controller.signal);
      } catch (error) {
        answer = {
          ok: false,
          code: 'host-error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (controller.signal.aborted) return;
      loading.set(false);
      if (answer.ok) {
        data.set(answer);
        failure.set(null);
      } else if (answer.code !== 'cancelled') {
        failure.set(answer);
      }
    },
    abort() {
      current.abort();
      loading.set(false);
    },
  };
}

/** The views' cells and actions, as {@link createViewState} returns them. */
export type ViewState = ReturnType<typeof createViewState>;

/**
 * Builds the Waves, Portfolio and Agents views and the tab choice.
 *
 * @param cell - Makes each piece of state.
 * @param requests - Asks the plugin worker.
 */
export function createViewState(cell: CellFactory, requests: ViewRequests) {
  const view = cell<PanelView>('tasks', 'view');
  const waves = loaded<WavePlan>(cell);
  const portfolio = loaded<Portfolio>(cell);
  const agents = loaded<AgentsView>(cell);
  const message = cell<{ ok: boolean; text: string } | null>(null);

  /** Reports the outcome of an open or resume. */
  function report(answer: { ok: true } | CleoFailure, done: string): void {
    message.set(answer.ok ? { ok: true, text: done } : { ok: false, text: answer.message });
  }

  /** Runs a one-off worker request, turning a rejection into a failure value. */
  async function once<T extends { ok: true }>(
    request: (signal: AbortSignal) => Promise<T | CleoFailure>,
  ): Promise<T | CleoFailure> {
    try {
      return await request(new AbortController().signal);
    } catch (error) {
      return {
        ok: false,
        code: 'host-error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Loads the agents and past sessions of the chosen workspace. */
  function loadAgents(selection: WorkspaceSelection): Promise<void> {
    return agents.load((signal) => requests.agents({ selection }, signal));
  }

  return {
    view,
    waves,
    portfolio,
    agents,
    message,

    /** Shows a tab. */
    show(next: string): void {
      if (isPanelView(next)) view.set(next);
      message.set(null);
    },

    /** Loads the waves of one epic of the chosen workspace. */
    loadWaves(selection: WorkspaceSelection, epicId: string): Promise<void> {
      return waves.load((signal) => requests.waves({ selection, epicId }, signal));
    },

    /** Loads every registered CLEO project. */
    loadPortfolio(): Promise<void> {
      return portfolio.load((signal) => requests.portfolio(signal));
    },

    /** Shows a project's Orca workspace. */
    async openWorkspace(workspaceId: string): Promise<void> {
      report(
        await once((signal) => requests.openWorkspace({ workspaceId }, signal)),
        'Opened the workspace in Orca.',
      );
    },

    loadAgents,

    /** Resumes a past session in the chosen workspace, then reloads the agents. */
    async resume(selection: WorkspaceSelection, sessionId: string, agent: string): Promise<void> {
      const answer = await once((signal) =>
        requests.resume({ selection, sessionId, agent }, signal),
      );
      report(
        answer,
        answer.ok && !answer.started
          ? 'An Orca terminal already runs that session.'
          : 'Resumed the session.',
      );
      await loadAgents(selection);
    },

    /** Stops every read in flight; called when the panel closes. */
    dispose(): void {
      waves.abort();
      portfolio.abort();
      agents.abort();
    },
  };
}
