/** Project and task reads shared by the status bar and panels in one worker. */
import { stat } from 'node:fs/promises';
import { basename, isAbsolute, join, normalize } from 'node:path';
import type { OrcaWorkerApi } from 'orca/worker';
import { type CleoRunner, failure, isRecord, runCleo } from './cleo-cli.ts';
import type { Portfolio, ProjectSummary } from './protocol.ts';
import { isLocalHost } from './workspaces.ts';

const EMPTY = { open: null, done: null, ready: null, blocked: null, active: null, needsYou: null };
const COUNT_TTL = 120_000;

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Join Nexus locations to local Orca projects, never using a remote path as a cwd. */
export function projectRows(rows: readonly unknown[], local: Set<string>): ProjectSummary[] {
  const projects: ProjectSummary[] = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row.name !== 'string' || !Array.isArray(row.locations)) continue;
    const paths: string[] = [];
    for (const location of row.locations) {
      if (
        isRecord(location) &&
        location.current === true &&
        location.state === 'live' &&
        typeof location.path === 'string' &&
        isAbsolute(location.path)
      ) {
        paths.push(normalize(location.path));
      }
    }
    const match = paths.find((path) => local.has(path));
    projects.push({
      name: row.name,
      path: match ?? paths[0] ?? '',
      inOrca: Boolean(match),
      ...EMPTY,
    });
  }
  return projects;
}

/** Counts for one known local folder. Readiness is CLEO's dependency-ready leaf count. */
async function readCounts(run: CleoRunner, cwd: string, signal: AbortSignal) {
  const stats = await run(['stats', '--json'], { cwd, signal });
  const state = stats.ok && isRecord(stats.data.currentState) ? stats.data.currentState : null;
  const next =
    state && !signal.aborted
      ? await run(['next', '--count', '1', '--json'], { cwd, signal })
      : null;
  const active = count(state?.active);
  const blocked = count(state?.blocked);
  const pending = count(state?.pending);
  return {
    open:
      active !== null && blocked !== null && pending !== null ? active + blocked + pending : null,
    done: count(state?.done),
    active,
    blocked,
    ready: next?.ok ? count(next.data.totalCandidates) : null,
    needsYou: null,
  };
}

async function localProject(path: string) {
  return path && (await stat(join(path, '.cleo')).catch(() => null))?.isDirectory();
}

/** Bind the configured executable and maintain bounded snapshots for this worker. */
export function createPortfolio(orca: OrcaWorkerApi, onCounts?: () => void) {
  const counts = new Map<
    string,
    {
      expires: number;
      values: Awaited<ReturnType<typeof readCounts>>;
    }
  >();
  const reads = new Map<
    string,
    { cwd: string; expires: number; result: Awaited<ReturnType<CleoRunner>> }
  >();
  let scan: AbortController | undefined;
  let active = 0;
  let generation = 0;
  const waiters: (() => void)[] = [];

  function invalidate(path?: string) {
    generation++;
    if (!path) {
      scan?.abort();
      scan = undefined;
      counts.clear();
      reads.clear();
      return;
    }
    counts.delete(path);
    for (const [key, entry] of reads) if (entry.cwd === path) reads.delete(key);
  }

  const run: CleoRunner = async (argv, options) => {
    try {
      const started = generation;
      const bin = (await orca.settings.get('cleoPath')) || 'cleo';
      if (typeof bin !== 'string' || (bin !== 'cleo' && !isAbsolute(bin))) {
        return failure(
          'invalid-request',
          'Set cleoPath to the absolute path of the CLEO executable.',
        );
      }
      const key = JSON.stringify([options.cwd, bin, argv]);
      const cached = reads.get(key);
      if (options.signal?.aborted) return failure('cancelled', 'The CLEO read was cancelled.');
      if (cached && cached.expires > Date.now()) return cached.result;
      if (active >= 2) await new Promise<void>((resolve) => waiters.push(resolve));
      else active++;
      try {
        if (options.signal?.aborted) return failure('cancelled', 'The CLEO read was cancelled.');
        const result = await runCleo(argv, { ...options, bin });
        if (started === generation && result.ok && !options.signal?.aborted) {
          if (reads.size >= 64) reads.delete(reads.keys().next().value ?? '');
          reads.set(key, {
            cwd: options.cwd,
            expires: Date.now() + 15_000,
            result,
          });
        }
        return result;
      } finally {
        const next = waiters.shift();
        if (next) next();
        else active--;
      }
    } catch (error) {
      return failure('host-error', String(error));
    }
  };

  async function summary(path: string, signal: AbortSignal): Promise<ProjectSummary> {
    let cached = counts.get(path);
    if (!cached || cached.expires <= Date.now()) {
      const started = generation;
      const values = await readCounts(run, path, signal);
      cached = { values, expires: Date.now() + COUNT_TTL };
      if (started === generation && !signal.aborted) {
        if (counts.size >= 500) counts.delete(counts.keys().next().value ?? '');
        counts.set(path, cached);
      }
    }
    return { path, name: basename(path), inOrca: true, ...cached.values };
  }

  async function populate(projects: ProjectSummary[], controller: AbortController) {
    let changed = false;
    for (const row of projects) {
      if (controller.signal.aborted) return;
      if (
        !row.path ||
        (counts.get(row.path)?.expires ?? 0) > Date.now() ||
        !(await localProject(row.path))
      )
        continue;
      const fresh = await summary(row.path, controller.signal);
      if (
        fresh.open !== row.open ||
        fresh.done !== row.done ||
        fresh.active !== row.active ||
        fresh.blocked !== row.blocked ||
        fresh.ready !== row.ready
      )
        changed = true;
    }
    if (scan === controller) {
      scan = undefined;
      if (changed) onCounts?.();
    }
  }

  async function load(signal: AbortSignal): Promise<Portfolio> {
    try {
      const list = await orca.host.call('project.list', undefined, { signal });
      const local = new Set(
        list.projects
          .filter((p) => isLocalHost(p.hostId) && isAbsolute(p.path))
          .map((p) => normalize(p.path)),
      );
      let cwd = '';
      for (const path of local) {
        if (await localProject(path)) {
          cwd = path;
          break;
        }
      }
      if (!cwd)
        return {
          projects: [],
          error: 'Open a local CLEO project in Orca to read its registry.',
        };
      const registry = await run(['nexus', 'projects', 'status', '--limit', '0', '--json'], {
        cwd,
        signal,
      });
      if (!registry.ok) return { projects: [], error: registry.message };
      if (!Array.isArray(registry.data.projects))
        return { projects: [], error: 'Invalid CLEO project registry.' };
      const projects = projectRows(registry.data.projects, local);
      for (const row of projects) Object.assign(row, counts.get(row.path)?.values);
      if (!scan && !signal.aborted) {
        scan = new AbortController();
        void populate(projects, scan);
      }
      return { projects };
    } catch (error) {
      return { projects: [], error: String(error) };
    }
  }

  orca.panels.handle('cleo.openProject', async ({ path }, { signal }) => {
    const { projects } = await load(signal);
    if (!path || !projects.some((row) => row.path === path && row.inOrca))
      return { message: 'Choose a registered local Orca project.' };
    const { workspaces, truncated } = await orca.host.call('workspace.list', undefined, { signal });
    const matches = workspaces.filter(
      (row) => isLocalHost(row.hostId) && normalize(row.path) === path,
    );
    const target = matches[0];
    if (
      truncated ||
      matches.length !== 1 ||
      !target ||
      workspaces.some((row) => row !== target && row.id === target.id)
    )
      return {
        message: 'No unique local workspace for this project. Open its checkout in Orca first.',
      };
    await orca.host.call('workspace.open', { workspaceId: target.id }, { signal });
    return { message: 'Opened ' + target.name };
  });
  return { load, run, summary, invalidate };
}
