/**
 * What the CLEO Orca plugin worker answers the panel's reads with (T14462, T14451).
 *
 * This module has no Orca import: `worker.ts` binds it to Orca's worker API,
 * and the vitest suite in `packages/adapters` drives it directly. It is
 * read-only by construction: it asks its workspace source for Orca's list and
 * focus, runs only the read argv shapes `cleo-cli.ts` builds, and keeps no
 * state between requests. Task writes live in `actions.ts`.
 */

import {
  type CleoRunner,
  dashArgv,
  failure,
  isRecord,
  listArgv,
  showArgv,
  wavesArgv,
} from './cleo-cli.ts';
import type {
  CleoFailure,
  ProjectSummary,
  TaskDetail,
  TaskPage,
  WavePlan,
  WorkspaceList,
} from './protocol.ts';
import { toSummary, toTaskDetail, toTaskPage, toWavePlan } from './views.ts';
import {
  buildWorkspaceOptions,
  type FocusContext,
  type HostWorkspace,
  resolveSelection,
} from './workspaces.ts';

/** Where the handlers learn Orca's workspaces: its `workspace:read` host calls. */
export type WorkspaceSource = {
  /** Orca's `workspace.list`. May reject. */
  list(signal: AbortSignal): Promise<{ workspaces: HostWorkspace[]; truncated: boolean }>;
  /** Orca's `workspace.readContext`. May reject. */
  focus(signal: AbortSignal): Promise<FocusContext>;
};

/** One handler per panel read; none of them rejects. */
export type CleoHandlers = {
  workspaces(signal: AbortSignal): Promise<WorkspaceList | CleoFailure>;
  tasks(input: unknown, signal: AbortSignal): Promise<TaskPage | CleoFailure>;
  task(input: unknown, signal: AbortSignal): Promise<TaskDetail | CleoFailure>;
  summary(input: unknown, signal: AbortSignal): Promise<ProjectSummary | CleoFailure>;
  waves(input: unknown, signal: AbortSignal): Promise<WavePlan | CleoFailure>;
};

/** Resolves a panel's workspace selection against Orca's current list. */
export type WorkspaceResolver = {
  /** Orca's current workspaces, or why they could not be listed. */
  listed(
    signal: AbortSignal,
  ): Promise<{ ok: true; workspaces: HostWorkspace[]; truncated: boolean } | CleoFailure>;
  /** The local directory a request's selection resolves to right now. */
  directory(
    selection: unknown,
    signal: AbortSignal,
  ): Promise<{ ok: true; path: string } | CleoFailure>;
};

/**
 * Builds the resolver every handler re-checks a selection with before it
 * runs anything.
 *
 * @param source - Orca's workspace list.
 */
export function createWorkspaceResolver(source: Pick<WorkspaceSource, 'list'>): WorkspaceResolver {
  async function listed(signal: AbortSignal) {
    try {
      return { ok: true as const, ...(await source.list(signal)) };
    } catch (error) {
      if (signal.aborted) return failure('cancelled', 'The CLEO read was cancelled.');
      return failure('host-error', `Orca could not list its workspaces: ${String(error)}`);
    }
  }
  return {
    listed,
    async directory(selection, signal) {
      const current = await listed(signal);
      return current.ok ? resolveSelection(current.workspaces, selection) : current;
    },
  };
}

/**
 * Builds the panel read handlers over a workspace source and a CLEO runner.
 *
 * @param source - Orca's workspace list and focus.
 * @param run - Runs one bounded `cleo` read (the worker passes its read cache).
 */
export function createHandlers(source: WorkspaceSource, run: CleoRunner): CleoHandlers {
  const { listed, directory } = createWorkspaceResolver(source);

  return {
    async workspaces(signal) {
      const current = await listed(signal);
      if (!current.ok) return current;
      // The focus is a hint for the picker; a failed read of it only drops the hint.
      const focus = await source.focus(signal).catch(() => null);
      return {
        ok: true,
        truncated: current.truncated,
        ...buildWorkspaceOptions(current.workspaces, focus),
      };
    },

    async tasks(input, signal) {
      const request: Record<string, unknown> = isRecord(input) ? input : {};
      const argv = listArgv(request);
      if (argv === null) return failure('invalid-request', 'The task list request is not valid.');
      const target = await directory(request['selection'], signal);
      if (!target.ok) return target;
      const answer = await run(argv, { cwd: target.path, signal });
      const offset = typeof request['offset'] === 'number' ? request['offset'] : 0;
      return answer.ok ? toTaskPage(answer.data, offset) : answer;
    },

    async task(input, signal) {
      const request: Record<string, unknown> = isRecord(input) ? input : {};
      const argv = showArgv(request['taskId']);
      if (argv === null) return failure('invalid-request', 'The task id is not a CLEO task id.');
      const target = await directory(request['selection'], signal);
      if (!target.ok) return target;
      const answer = await run(argv, { cwd: target.path, signal });
      return answer.ok ? toTaskDetail(answer.data) : answer;
    },

    async summary(input, signal) {
      const request: Record<string, unknown> = isRecord(input) ? input : {};
      const target = await directory(request['selection'], signal);
      if (!target.ok) return target;
      const answer = await run(dashArgv(), { cwd: target.path, signal });
      return answer.ok ? toSummary(answer.data) : answer;
    },

    async waves(input, signal) {
      const request: Record<string, unknown> = isRecord(input) ? input : {};
      const argv = wavesArgv(request['epicId']);
      if (argv === null) return failure('invalid-request', 'The epic id is not a CLEO task id.');
      const target = await directory(request['selection'], signal);
      if (!target.ok) return target;
      const answer = await run(argv, { cwd: target.path, signal });
      return answer.ok ? toWavePlan(answer.data) : answer;
    },
  };
}
