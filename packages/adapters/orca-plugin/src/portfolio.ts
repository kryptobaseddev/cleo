/**
 * The portfolio view of the CLEO Orca plugin (T14451): every project in
 * CLEO's global registry, counted, and joined to Orca's projects and
 * workspaces so a row can open its workspace.
 *
 * Sources, all read-only:
 *
 * - `cleo nexus projects status --device current` lists the registered
 *   projects with their checkouts on this machine.
 * - `cleo dash` in each local checkout gives its open, active and blocked
 *   counts. At most {@link PORTFOLIO_COUNTED} projects are counted per read,
 *   {@link PORTFOLIO_CONCURRENCY} at a time, through the worker's read cache.
 * - Orca's `project.list` and `workspace.list` (`workspace:read`) say which
 *   checkouts Orca knows, matched by path.
 *
 * Opening a row is Orca's `workspace.open` (`workspace:write`). The plugin
 * never creates a workspace or a checkout for a project Orca does not have.
 */

import { homedir } from 'node:os';
import { type CleoRunner, dashArgv, failure, isRecord, portfolioArgv } from './cleo-cli.ts';
import type { CleoFailure, Done, Portfolio, PortfolioRow } from './protocol.ts';
import { toStatusCounts } from './views.ts';
import { type HostWorkspace, isLocalHost } from './workspaces.ts';

/** Most projects counted with `cleo dash` in one portfolio read. */
export const PORTFOLIO_COUNTED = 30;

/** Most `cleo dash` reads one portfolio read runs at once. */
export const PORTFOLIO_CONCURRENCY = 4;

/** One row of Orca's `project.list` answer. */
export type HostProject = {
  id: string;
  name: string;
  kind: 'git' | 'folder';
  hostId: string | null;
  path: string;
  hidden?: boolean;
};

/** What the portfolio asks Orca. */
export type PortfolioSource = {
  /** Orca's `project.list`. May reject. */
  projects(signal: AbortSignal): Promise<{ projects: HostProject[]; truncated: boolean }>;
  /** Orca's `workspace.list`. May reject. */
  workspaces(signal: AbortSignal): Promise<{ workspaces: HostWorkspace[]; truncated: boolean }>;
  /** Orca's `workspace.open`. May reject. */
  open(workspaceId: string, signal: AbortSignal): Promise<void>;
};

/** The portfolio's two requests. Neither rejects. */
export type PortfolioHandlers = {
  portfolio(signal: AbortSignal): Promise<Portfolio | CleoFailure>;
  openWorkspace(input: unknown, signal: AbortSignal): Promise<Done | CleoFailure>;
};

/**
 * Whether two paths name the same folder, ignoring trailing separators, so
 * `/a/b/` and `/a/b` match. No symlinks are resolved.
 *
 * @param left - One path.
 * @param right - The other path.
 */
export function samePath(left: string, right: string): boolean {
  const trim = (path: string) => (path.length > 1 ? path.replace(/[\\/]+$/, '') : path);
  return trim(left) === trim(right);
}

/** A registry project as read from the fleet envelope: id, name and its live checkout here. */
export type Registered = { projectId: string; name: string; path: string | null };

/** Reads the fleet envelope's projects; `null` when it has no project list. */
function registeredProjects(data: Record<string, unknown>): Registered[] | null {
  const records = data['projects'];
  if (!Array.isArray(records)) return null;
  const projects: Registered[] = [];
  for (const record of records) {
    if (!isRecord(record) || typeof record['projectId'] !== 'string') continue;
    const locations = Array.isArray(record['locations']) ? record['locations'] : [];
    const here = locations.find(
      (location) =>
        isRecord(location) &&
        location['current'] === true &&
        location['state'] === 'live' &&
        typeof location['path'] === 'string',
    );
    projects.push({
      projectId: record['projectId'],
      name: typeof record['name'] === 'string' ? record['name'].slice(0, 300) : record['projectId'],
      path: isRecord(here) && typeof here['path'] === 'string' ? here['path'] : null,
    });
  }
  return projects;
}

/**
 * Joins registry projects to Orca's local projects and workspaces by path.
 * A workspace at the checkout's own path wins; otherwise the first local
 * workspace of the Orca project at that path.
 *
 * @param registered - Projects from CLEO's registry.
 * @param projects - Rows of Orca's `project.list`.
 * @param workspaces - Rows of Orca's `workspace.list`.
 */
export function joinPortfolio(
  registered: readonly Registered[],
  projects: readonly HostProject[],
  workspaces: readonly HostWorkspace[],
): PortfolioRow[] {
  const localProjects = projects.filter((project) => isLocalHost(project.hostId));
  const localWorkspaces = workspaces.filter((workspace) => isLocalHost(workspace.hostId));
  return registered.map((project) => {
    const path = project.path;
    const orcaProject =
      path === null ? undefined : localProjects.find((candidate) => samePath(candidate.path, path));
    const workspace =
      path === null
        ? undefined
        : (localWorkspaces.find((candidate) => samePath(candidate.path, path)) ??
          localWorkspaces.find(
            (candidate) => orcaProject !== undefined && candidate.projectId === orcaProject.id,
          ));
    return {
      projectId: project.projectId,
      name: project.name,
      path,
      counts: null,
      note: path === null ? 'No checkout on this machine.' : null,
      workspaceId: workspace?.id ?? null,
      inOrca: orcaProject !== undefined || workspace !== undefined,
    };
  });
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (item !== undefined) await work(item);
    }
  });
  await Promise.all(lanes);
}

/**
 * Builds the portfolio handlers.
 *
 * @param source - Orca's projects, workspaces and `workspace.open`.
 * @param run - Runs one bounded `cleo` read (the worker passes its read cache).
 * @param globalCwd - Where the registry read runs; the home folder by default.
 */
export function createPortfolioHandlers(
  source: PortfolioSource,
  run: CleoRunner,
  globalCwd: string = homedir(),
): PortfolioHandlers {
  /** An Orca call, or why it failed. */
  async function host<T>(what: string, signal: AbortSignal, call: () => Promise<T>) {
    try {
      return { ok: true as const, value: await call() };
    } catch (error) {
      if (signal.aborted) return failure('cancelled', 'The read was cancelled.');
      return failure('host-error', `Orca could not ${what}: ${String(error)}`);
    }
  }

  return {
    async portfolio(signal) {
      const registry = await run(portfolioArgv(), { cwd: globalCwd, signal });
      if (!registry.ok) return registry;
      const registered = registeredProjects(registry.data);
      if (registered === null) {
        return failure('malformed-envelope', 'CLEO answered the registry read without projects.');
      }
      const projects = await host('list its projects', signal, () => source.projects(signal));
      if (!projects.ok) return projects;
      const workspaces = await host('list its workspaces', signal, () => source.workspaces(signal));
      if (!workspaces.ok) return workspaces;
      const rows = joinPortfolio(registered, projects.value.projects, workspaces.value.workspaces);
      const countable = rows.filter((row) => row.path !== null);
      await eachLimited(
        countable.slice(0, PORTFOLIO_COUNTED),
        PORTFOLIO_CONCURRENCY,
        async (row) => {
          if (row.path === null || signal.aborted) return;
          const answer = await run(dashArgv(), { cwd: row.path, signal });
          const counts = answer.ok ? toStatusCounts(answer.data['summary']) : null;
          row.counts = counts;
          if (!answer.ok) row.note = answer.message;
          else if (counts === null) row.note = 'CLEO answered without task counts.';
        },
      );
      for (const row of countable.slice(PORTFOLIO_COUNTED)) {
        row.note = `Not counted: only the first ${PORTFOLIO_COUNTED} projects are counted.`;
      }
      if (signal.aborted) return failure('cancelled', 'The read was cancelled.');
      const total =
        typeof registry.data['total'] === 'number' ? registry.data['total'] : rows.length;
      return { ok: true, projects: rows, total, truncated: registry.data['hasMore'] === true };
    },

    async openWorkspace(input, signal) {
      const workspaceId = isRecord(input) ? input['workspaceId'] : undefined;
      if (typeof workspaceId !== 'string' || workspaceId === '' || workspaceId.length > 1024) {
        return failure('invalid-request', 'The request names no workspace.');
      }
      const listed = await host('list its workspaces', signal, () => source.workspaces(signal));
      if (!listed.ok) return listed;
      if (!listed.value.workspaces.some((workspace) => workspace.id === workspaceId)) {
        return failure('workspace-unavailable', 'Orca no longer lists that workspace.');
      }
      const opened = await host('open the workspace', signal, () =>
        source.open(workspaceId, signal),
      );
      return opened.ok ? { ok: true } : opened;
    },
  };
}
