/**
 * Derived merge order for `cleo resume` (T14998): a fresh session recovers
 * the merge train and the migration slot chain from the open PRs' diffs and
 * the task depends edges, never from a handoff.
 *
 * PRs that add migrations are ordered by journal timestamp per migrations
 * folder; a PR whose first migration does not chain onto the one before it
 * (its `prevId`, journal slot or timestamp) is flagged for a re-chain with the
 * PR it waits on. PRs without migrations are ordered by the depends edges of
 * the tasks their bodies name; a cycle or an edge no open PR covers is
 * reported. Both drizzle layouts are read: `meta/_journal.json` with
 * `meta/NNNN_snapshot.json`, and `<YYYYMMDDHHMMSS>_<name>/` folders.
 *
 * @task T14998
 */

import { execFileSync } from 'node:child_process';
import type {
  ResumeMergeGap,
  ResumeMergeOrder,
  ResumeMergeQueue,
  ResumeMergeStep,
  ResumeMigrationSlot,
  ResumeMigrationTip,
  ResumePr,
  ResumePrMigration,
} from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';

/** What the migration reader needs from the repository host. Tests inject fixtures. */
export interface MigrationSource {
  /** Changed file paths of each open PR, by PR number. */
  prFiles(): Promise<Map<number, string[]>>;
  /** A file's text at a ref (sha or branch), or null when it does not exist there. */
  fileAt(ref: string, path: string): Promise<string | null>;
  /** Entry names of a directory at a ref; empty when it does not exist there. */
  listDir(ref: string, dir: string): Promise<string[]>;
}

/** Migrations each PR adds and the default branch's tip per folder. */
export interface PrMigrationReadout {
  /** Migrations by PR number; PRs that add none are absent. */
  byPr: Map<number, ResumePrMigration[]>;
  /** The default branch's newest migration per folder the PRs add to. */
  tips: ResumeMigrationTip[];
}

const JOURNAL = /^(.+)\/meta\/_journal\.json$/;
const SNAPSHOT = /^(.+)\/meta\/\d+_snapshot\.json$/;
const FOLDER = /^(.+)\/(\d{14}_[^/]+)\/(?:migration\.sql|snapshot\.json)$/;

/** A drizzle journal entry. */
interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

/** Parse JSON; null when absent or unreadable. */
function parseJson(textValue: string | null): Record<string, unknown> | null {
  if (!textValue) return null;
  try {
    const value: unknown = JSON.parse(textValue);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The entries of a `_journal.json`. */
function journalEntries(textValue: string | null): JournalEntry[] {
  const entries = parseJson(textValue)?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown): JournalEntry[] => {
    const e = entry as Record<string, unknown>;
    return typeof e.idx === 'number' && typeof e.when === 'number' && typeof e.tag === 'string'
      ? [{ idx: e.idx, when: e.when, tag: e.tag }]
      : [];
  });
}

/** `id` and `prevId` of a snapshot. */
function snapshotIds(textValue: string | null): { id: string | null; prevId: string | null } {
  const json = parseJson(textValue);
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return { id: str(json?.id), prevId: str(json?.prevId) };
}

/** `YYYYMMDDHHMMSS` as an ISO instant. */
function folderWhen(folder: string): string {
  const t = folder.slice(0, 14);
  return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12, 14)}.000Z`;
}

/** A journal snapshot path: `meta/0007_snapshot.json`. */
function snapshotPath(dir: string, idx: number): string {
  return `${dir}/meta/${String(idx).padStart(4, '0')}_snapshot.json`;
}

/**
 * Read the migrations each open PR adds, from its changed paths and the files
 * at its head, and the default branch's newest migration in each folder.
 * Writes nothing.
 *
 * @param prs - Open PRs with their heads.
 * @param base - The default branch name.
 * @param source - Repository access.
 * @returns Migrations by PR and the tips.
 */
export async function readPrMigrations(
  prs: ReadonlyArray<Pick<ResumePr, 'number' | 'headSha'>>,
  base: string,
  source: MigrationSource,
): Promise<PrMigrationReadout> {
  const files = await source.prFiles();
  const byPr = new Map<number, ResumePrMigration[]>();
  const tips = new Map<string, ResumeMigrationTip | null>();
  const baseJournal = new Map<string, JournalEntry[]>();

  async function journalAtBase(dir: string): Promise<JournalEntry[]> {
    if (!baseJournal.has(dir))
      baseJournal.set(dir, journalEntries(await source.fileAt(base, `${dir}/meta/_journal.json`)));
    return baseJournal.get(dir) ?? [];
  }

  for (const pr of prs) {
    const paths = files.get(pr.number) ?? [];
    const out: ResumePrMigration[] = [];
    const journalDirs = new Set(
      paths
        .flatMap((p) => [JOURNAL.exec(p)?.[1], SNAPSHOT.exec(p)?.[1]])
        .filter((d): d is string => !!d),
    );
    for (const dir of journalDirs) {
      const onBase = await journalAtBase(dir);
      const known = new Set(onBase.map((e) => e.tag));
      const head = journalEntries(await source.fileAt(pr.headSha, `${dir}/meta/_journal.json`));
      for (const entry of head.filter((e) => !known.has(e.tag))) {
        const ids = snapshotIds(await source.fileAt(pr.headSha, snapshotPath(dir, entry.idx)));
        out.push({
          directory: dir,
          tag: entry.tag,
          when: new Date(entry.when).toISOString(),
          ...ids,
        });
      }
      if (!tips.has(dir)) {
        const last = onBase.at(-1);
        tips.set(
          dir,
          last
            ? {
                directory: dir,
                tag: last.tag,
                when: new Date(last.when).toISOString(),
                id: snapshotIds(await source.fileAt(base, snapshotPath(dir, last.idx))).id,
              }
            : null,
        );
      }
    }
    const folders = new Map<string, string>();
    for (const p of paths) {
      const m = FOLDER.exec(p);
      if (m?.[1] && m[2]) folders.set(`${m[1]}/${m[2]}`, m[1]);
    }
    for (const [path, dir] of folders) {
      const tag = path.slice(dir.length + 1);
      const ids = snapshotIds(await source.fileAt(pr.headSha, `${path}/snapshot.json`));
      out.push({ directory: dir, tag, when: folderWhen(tag), ...ids });
      if (!tips.has(dir)) {
        const last = (await source.listDir(base, dir))
          .filter((name) => /^\d{14}_/.test(name))
          .sort()
          .at(-1);
        tips.set(
          dir,
          last
            ? {
                directory: dir,
                tag: last,
                when: folderWhen(last),
                id: snapshotIds(await source.fileAt(base, `${dir}/${last}/snapshot.json`)).id,
              }
            : null,
        );
      }
    }
    if (out.length > 0) byPr.set(pr.number, out);
  }
  return {
    byPr,
    tips: [...tips.values()].filter((tip): tip is ResumeMigrationTip => tip !== null),
  };
}

/**
 * {@link MigrationSource} over `gh`, run in `cwd`: one `gh pr list` for every
 * open PR's paths, then file reads only for the migrations found.
 *
 * @param cwd - A work tree of the repository.
 * @returns The source.
 */
export async function ghMigrationSource(cwd: string): Promise<MigrationSource> {
  const { ghMergeTrainGitHub, MergeTrainApiError } = await import('../tasks/merge-train.js');
  const { ghQueryTimeoutMs } = await import('../release/github-pr.js');
  const github = ghMergeTrainGitHub(cwd);
  const gh = async (args: string[], dir: string): Promise<string> => {
    try {
      return execFileSync(
        'gh',
        args,
        boundedExecOptions({
          cwd: dir,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 64 * 1024 * 1024,
          timeout: ghQueryTimeoutMs(),
        }),
      );
    } catch (err) {
      const stderr = (err as { stderr?: unknown }).stderr;
      const said = typeof stderr === 'string' && stderr.trim() !== '' ? stderr.trim() : String(err);
      // @sync-invariant none:input-shape a failed gh read leaves the PRs' migrations unread; nothing is written
      throw new MergeTrainApiError(`gh ${args.slice(0, 2).join(' ')}: ${said}`);
    }
  };
  return {
    async prFiles() {
      const out = await gh(
        ['pr', 'list', '--state', 'open', '--limit', '100', '--json', 'number,files'],
        cwd,
      );
      const rows = JSON.parse(out) as Array<{
        number?: unknown;
        files?: Array<{ path?: unknown }>;
      }>;
      return new Map(
        rows.map((row): [number, string[]] => [
          Number(row.number),
          (row.files ?? []).map((f) => String(f.path ?? '')),
        ]),
      );
    },
    fileAt: (ref, path) => github.fileAt(ref, path),
    async listDir(ref, dir) {
      try {
        const out = await gh(
          ['api', `repos/{owner}/{repo}/contents/${dir}?ref=${ref}`, '--jq', '.[].name'],
          cwd,
        );
        return out.split('\n').filter((name) => name !== '');
      } catch (err) {
        if (err instanceof MergeTrainApiError && /\b404\b|Not Found/.test(err.message)) return [];
        throw err;
      }
    },
  };
}

/** The leading journal slot number of a tag (`0710_x` → 710), when it has one. */
function slotOf(tag: string): number | null {
  const m = /^(\d{4})_/.exec(tag);
  return m?.[1] ? Number(m[1]) : null;
}

/** Order the migration PRs per folder and flag the re-chains. */
function orderMigrations(queue: ResumeMergeQueue): ResumeMigrationSlot[] {
  // A stacked PR's diff repeats the migrations of the PR it is based on: each
  // migration belongs to the PR adding the fewest in its folder (then the lowest number).
  const owner = new Map<string, { pr: number; count: number }>();
  const countIn = (pr: ResumePr, dir: string): number =>
    (pr.migrations ?? []).filter((m) => m.directory === dir).length;
  for (const pr of [...queue.prs].sort((a, b) => a.number - b.number))
    for (const m of pr.migrations ?? []) {
      const key = `${m.directory}/${m.tag}`;
      const count = countIn(pr, m.directory);
      const held = owner.get(key);
      if (!held || count < held.count) owner.set(key, { pr: pr.number, count });
    }
  const slots = queue.prs.flatMap((pr) => {
    const dirs = new Map<string, ResumePrMigration[]>();
    for (const m of pr.migrations ?? [])
      if (owner.get(`${m.directory}/${m.tag}`)?.pr === pr.number)
        dirs.set(m.directory, [...(dirs.get(m.directory) ?? []), m]);
    return [...dirs].map(([directory, list]) => ({
      pr: pr.number,
      directory,
      list: [...list].sort((a, b) => a.when.localeCompare(b.when) || a.tag.localeCompare(b.tag)),
    }));
  });
  slots.sort(
    (a, b) =>
      (a.list[0]?.when ?? '').localeCompare(b.list[0]?.when ?? '') ||
      a.pr - b.pr ||
      a.directory.localeCompare(b.directory),
  );
  type Head = {
    tag: string;
    when: string;
    id: string | null;
    pr: number | null;
    rechain: boolean;
  };
  const heads = new Map<string, Head>(
    (queue.migrationTips ?? []).map((tip) => [tip.directory, { ...tip, pr: null, rechain: false }]),
  );
  return slots.flatMap(({ pr, directory, list }): ResumeMigrationSlot[] => {
    const first = list[0];
    const last = list.at(-1);
    if (!first || !last) return [];
    const head = heads.get(directory);
    const onto = head
      ? head.pr
        ? `#${head.pr} ${head.tag}`
        : `${head.tag} on the default branch`
      : null;
    const fixes: string[] = [];
    if (head) {
      // Its predecessor's migrations change when they re-chain, so this one follows them.
      if (head.pr && head.rechain) fixes.push(`re-chain after #${head.pr} re-chains`);
      if (first.prevId && head.id && first.prevId !== head.id)
        fixes.push(`prevId ${first.prevId} must re-chain onto ${onto} (${head.id})`);
      const slot = slotOf(first.tag);
      const taken = slotOf(head.tag);
      if (slot !== null && taken !== null && slot <= taken)
        fixes.push(`slot ${first.tag} must follow ${head.tag}`);
      if (first.when <= head.when)
        fixes.push(
          `timestamp ${first.when} must be after ${head.tag} (${head.when}); the migrator skips older entries`,
        );
    }
    heads.set(directory, {
      tag: last.tag,
      when: last.when,
      id: last.id,
      pr,
      rechain: fixes.length > 0,
    });
    return [
      {
        pr,
        directory,
        tags: list.map((m) => m.tag),
        when: first.when,
        prevId: first.prevId,
        waitsOn: head?.pr ?? null,
        rechain: fixes.length > 0,
        reason:
          fixes.length > 0
            ? fixes.join('; ')
            : onto
              ? `chains onto ${onto}`
              : 'first migration in this folder',
      },
    ];
  });
}

/**
 * Derive the merge order of the open PRs (T14998): migration PRs by journal
 * timestamp with re-chain flags, the rest by task depends edges.
 *
 * @param queue - The merge queue, with each PR's migrations and the tips.
 * @param unfinishedDeps - Unfinished dependencies of each task the PRs name.
 * @returns The order, cycles and gaps.
 * @example
 * ```ts
 * const order = deriveMergeOrder(queue, new Map([['T2', ['T1']]]));
 * ```
 */
export function deriveMergeOrder(
  queue: ResumeMergeQueue,
  unfinishedDeps: ReadonlyMap<string, readonly string[]>,
): ResumeMergeOrder {
  const migrations = orderMigrations(queue);
  const withMigrations = new Set(migrations.map((slot) => slot.pr));
  const deliveredBy = new Map<string, number[]>();
  for (const pr of queue.prs)
    for (const taskId of pr.tasks)
      deliveredBy.set(taskId, [...(deliveredBy.get(taskId) ?? []), pr.number]);

  const missing: ResumeMergeGap[] = [];
  const after = new Map<number, number[]>();
  const nodes = queue.prs.filter((pr) => !withMigrations.has(pr.number));
  for (const pr of nodes) {
    if (pr.tasks.length === 0)
      missing.push({
        pr: pr.number,
        taskId: null,
        dependsOn: null,
        reason: 'the PR body names no task',
      });
    const preds = new Set<number>();
    for (const taskId of pr.tasks)
      for (const dep of unfinishedDeps.get(taskId) ?? []) {
        if (pr.tasks.includes(dep)) continue;
        const owners = (deliveredBy.get(dep) ?? []).filter((n) => n !== pr.number);
        if (owners.length === 0)
          missing.push({
            pr: pr.number,
            taskId,
            dependsOn: dep,
            reason: `no open PR delivers ${dep}`,
          });
        for (const n of owners) preds.add(n);
      }
    after.set(
      pr.number,
      [...preds].sort((a, b) => a - b),
    );
  }

  // Kahn's order over the PRs without migrations, lowest number first.
  const inGraph = new Set(nodes.map((pr) => pr.number));
  const pending = new Map(
    nodes.map((pr) => [
      pr.number,
      (after.get(pr.number) ?? []).filter((n) => inGraph.has(n)).length,
    ]),
  );
  const others: ResumeMergeStep[] = [];
  for (;;) {
    const next = [...pending]
      .filter(([, n]) => n === 0)
      .map(([pr]) => pr)
      .sort((a, b) => a - b)[0];
    if (next === undefined) break;
    pending.delete(next);
    others.push({ pr: next, after: after.get(next) ?? [] });
    for (const [pr] of pending)
      if ((after.get(pr) ?? []).includes(next)) pending.set(pr, (pending.get(pr) ?? 1) - 1);
  }
  return { migrations, others, cycle: [...pending.keys()].sort((a, b) => a - b), missing };
}
