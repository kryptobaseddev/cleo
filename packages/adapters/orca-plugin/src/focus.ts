/**
 * The worker's view of the focused workspace (T14451): which CLEO project and
 * task it shows, the status bar item that names that task, and a notice when
 * a task changes status between two polls.
 *
 * The worker keeps the latest focus context Orca sent (`workspace.changed`,
 * which needs `workspace:read`), resolves it against `workspace.list` to a
 * local folder exactly as a panel selection is resolved, and reads
 * `cleo dash` there through the read cache. It polls every `pollSeconds`
 * (a status bar item keeps the worker running) and again whenever the focus
 * changes.
 *
 * This module has no Orca import: `worker.ts` passes the Orca calls in.
 */

import type { CleoRunner } from './cleo-cli.ts';
import { dashArgv } from './cleo-cli.ts';
import type { ProjectSummary, TaskRow, WorkspaceSelection } from './protocol.ts';
import { toSummary } from './views.ts';
import { type FocusContext, focusedSelection, type HostWorkspace } from './workspaces.ts';

/** Id of the status bar item in `contributes.statusBarItems`. */
export const STATUS_ITEM_ID = 'current-task';

/** Longest status bar text Orca accepts. */
export const STATUS_TEXT_MAX = 64;

/** Longest status bar tooltip Orca accepts. */
export const STATUS_TOOLTIP_MAX = 256;

/** Most status-change notices one poll shows; the rest are summed up in one more. */
export const MAX_NOTICES_PER_POLL = 3;

/** How long a palette command waits for its confirming second run. */
export const CONFIRM_WINDOW_MS = 10_000;

/** What the worker sets on its status bar item. */
export type StatusPatch = {
  text: string;
  tooltip: string;
  tone: 'neutral' | 'accent' | 'warning';
  icon: 'layers';
};

/** One task whose status changed between two polls. */
export type StatusChange = { id: string; title: string; from: string; to: string };

/** What the latest poll found. */
export type FocusSnapshot = {
  /** The focused workspace, when it resolves to a local folder. */
  selection: WorkspaceSelection | null;
  /** Its CLEO summary, when it is a CLEO project and the read succeeded. */
  summary: ProjectSummary | null;
  /** Why there is no summary, or `null`. */
  reason: string | null;
};

/** The Orca calls and the runner the watcher uses. Each Orca call may reject. */
export type FocusDeps = {
  readFocus(signal: AbortSignal): Promise<FocusContext>;
  list(signal: AbortSignal): Promise<{ workspaces: HostWorkspace[]; truncated: boolean }>;
  run: CleoRunner;
  statusBar(patch: StatusPatch): Promise<void>;
  notify(title: string, body: string): Promise<void>;
  /** Told when a poll saw CLEO data change, so open panels can reload. */
  changed(): void;
};

/** The worker's focus watcher. */
export type FocusWatcher = {
  /** Reads the focus, its CLEO summary, updates the status bar and sends notices. */
  poll(signal?: AbortSignal): Promise<FocusSnapshot>;
  /**
   * Takes the context of a `workspace.changed` event.
   *
   * @returns Whether the focused workspace id changed.
   */
  focusChanged(context: FocusContext): boolean;
  /** What the latest poll found, or `null` before the first. */
  latest(): FocusSnapshot | null;
};

/** Clips text to a length, marking the cut. */
function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * The status bar item for a poll's outcome: the current task's id and title,
 * or why there is none.
 *
 * @param snapshot - What the poll found.
 */
export function statusPatch(snapshot: FocusSnapshot): StatusPatch {
  const { summary } = snapshot;
  if (summary === null) {
    return {
      text: 'CLEO',
      tooltip: clip(
        snapshot.reason ?? 'No CLEO project in the focused workspace.',
        STATUS_TOOLTIP_MAX,
      ),
      tone: 'neutral',
      icon: 'layers',
    };
  }
  const counts = `${summary.counts.open} open · ${summary.counts.active} active · ${summary.counts.blocked} blocked`;
  if (summary.current === null) {
    return {
      text: 'CLEO: no current task',
      tooltip: clip(`${summary.project}: ${counts}`, STATUS_TOOLTIP_MAX),
      tone: 'neutral',
      icon: 'layers',
    };
  }
  const task = summary.current;
  return {
    text: clip(`${task.id} ${task.title}`, STATUS_TEXT_MAX),
    tooltip: clip(
      `${summary.project}: ${task.id} ${task.title} (${task.status}). ${counts}`,
      STATUS_TOOLTIP_MAX,
    ),
    tone: task.status === 'blocked' ? 'warning' : 'accent',
    icon: 'layers',
  };
}

/**
 * The tasks whose status differs from the previous poll. A task seen for the
 * first time is not a change.
 *
 * @param previous - Status by task id, from the previous poll of the same project.
 * @param seen - The tasks this poll saw.
 */
export function statusChanges(
  previous: ReadonlyMap<string, string>,
  seen: readonly TaskRow[],
): StatusChange[] {
  const changes: StatusChange[] = [];
  for (const task of seen) {
    const before = previous.get(task.id);
    if (before !== undefined && before !== task.status) {
      changes.push({ id: task.id, title: task.title, from: before, to: task.status });
    }
  }
  return changes;
}

/**
 * Builds the focus watcher.
 *
 * @param deps - Orca calls, the runner, and where changes are reported.
 */
export function createFocusWatcher(deps: FocusDeps): FocusWatcher {
  let context: FocusContext | undefined;
  let snapshot: FocusSnapshot | null = null;
  /** Statuses of the last poll, keyed by the folder they were read in. */
  let statuses: { path: string; byId: Map<string, string> } | null = null;

  async function find(signal: AbortSignal): Promise<FocusSnapshot> {
    try {
      if (context === undefined) context = await deps.readFocus(signal);
      const { workspaces } = await deps.list(signal);
      const selection = focusedSelection(workspaces, context);
      if (selection === null) {
        const reason =
          context === null
            ? 'No workspace is focused.'
            : 'The focused workspace is not a single workspace on this machine.';
        return { selection: null, summary: null, reason };
      }
      const answer = await deps.run(dashArgv(), { cwd: selection.path, signal });
      const summary = answer.ok ? toSummary(answer.data) : answer;
      return summary.ok
        ? { selection, summary, reason: null }
        : { selection, summary: null, reason: summary.message };
    } catch (error) {
      return {
        selection: null,
        summary: null,
        reason: `Orca could not say what is focused: ${String(error)}`,
      };
    }
  }

  /** Sends at most {@link MAX_NOTICES_PER_POLL} notices, then one that sums up the rest. */
  async function announce(project: string, changes: readonly StatusChange[]): Promise<void> {
    for (const change of changes.slice(0, MAX_NOTICES_PER_POLL)) {
      await deps
        .notify(
          clip(`CLEO ${change.id}: ${change.from} → ${change.to}`, 120),
          clip(`${project}: ${change.title}`, 1000),
        )
        .catch(() => undefined);
    }
    const rest = changes.length - MAX_NOTICES_PER_POLL;
    if (rest > 0) {
      await deps.notify(`CLEO: ${rest} more task status changes`, project).catch(() => undefined);
    }
  }

  return {
    async poll(signal = new AbortController().signal) {
      const next = await find(signal);
      snapshot = next;
      await deps.statusBar(statusPatch(next)).catch(() => undefined);
      const { summary, selection } = next;
      if (summary === null || selection === null) return next;
      const byId = new Map(summary.seen.map((task) => [task.id, task.status]));
      const sameProject = statuses !== null && statuses.path === selection.path;
      const changes =
        sameProject && statuses !== null ? statusChanges(statuses.byId, summary.seen) : [];
      // Keep statuses of tasks this poll did not see, so a task leaving a list is no change.
      statuses = {
        path: selection.path,
        byId: sameProject && statuses ? new Map([...statuses.byId, ...byId]) : byId,
      };
      if (changes.length > 0) {
        deps.changed();
        await announce(summary.project, changes);
      }
      return next;
    },

    focusChanged(next) {
      const before =
        context === undefined ? undefined : (context?.workspaceId ?? context?.displayName ?? null);
      context = next;
      const after = next?.workspaceId ?? next?.displayName ?? null;
      return before !== after;
    },

    latest: () => snapshot,
  };
}

/**
 * A two-step confirmation for palette commands, which have no dialog: the
 * first run of a destructive command only names what it would do, and a
 * second run with the same key within {@link CONFIRM_WINDOW_MS} confirms it.
 */
export type ConfirmGate = {
  /**
   * @returns `true` when this run confirms an earlier one with the same key.
   */
  confirm(key: string): boolean;
};

/**
 * Builds a confirmation gate.
 *
 * @param now - The clock; tests pass their own.
 */
export function createConfirmGate(now: () => number = Date.now): ConfirmGate {
  let armed: { key: string; at: number } | null = null;
  return {
    confirm(key) {
      const confirmed =
        armed !== null && armed.key === key && now() - armed.at <= CONFIRM_WINDOW_MS;
      armed = confirmed ? null : { key, at: now() };
      return confirmed;
    },
  };
}
