/**
 * The operational release record (T16551): what a project needs to run a release
 * and to undo it, also when it publishes no package. Stored as one JSON column on
 * the release row, so it syncs and shows with the release.
 *
 * @task T16551
 */

import type { DatabaseSync } from 'node:sqlite';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  LiveRelease,
  ReleaseOperations,
  ReleaseRecordInput,
} from '@cleocode/contracts/release/release-record.js';
import { eq } from 'drizzle-orm';
import { CleoError } from '../errors.js';
import { getProjectHashKey } from '../project-info.js';
import type { ReleaseRow } from '../store/tasks-schema.js';
import { normalizeVersion } from './version.js';

const TEXT_FIELDS = ['liveVersion', 'buildFile', 'smoke', 'restart'] as const;
const LIST_FIELDS = ['targets', 'dataChecks', 'followUps'] as const;
const FIELDS: readonly string[] = [
  ...TEXT_FIELDS,
  ...LIST_FIELDS,
  ...['approval', 'rollback', 'extra', 'commit', 'publishedAt'],
];

/** Statuses that already say a release is out. Recording it as live keeps them. */
const SHIPPED: readonly string[] = ['pushed', 'published', 'reconciled'];

const byVersion = new Intl.Collator('en', { numeric: true });

const ROLLBACK_SHAPE = '{"command":"…","target":"…"} or {"none":"why there is no way back"}';

/** What is wrong, and what to give instead. */
type Problem = [problem: string, fix: string];

function filled(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Whether `value` is an object whose keys are exactly `keys`, each a non-empty text. */
function hasTexts<K extends string>(value: object, ...keys: K[]): value is Record<K, string> {
  const row = new Map<string, unknown>(Object.entries(value));
  return row.size === keys.length && keys.every((key) => filled(row.get(key)));
}

/** The first wrong field, or undefined. */
function inputProblem(input: ReleaseRecordInput): Problem | undefined {
  for (const key of Object.keys(input)) {
    if (!FIELDS.includes(key))
      return [`unknown field ${key}`, `Put a field of your own under extra. Known: ${FIELDS}`];
  }
  for (const key of TEXT_FIELDS) {
    if (input[key] != null && !filled(input[key]))
      return [`${key} must be a non-empty text`, 'Use null to clear it'];
  }
  for (const key of LIST_FIELDS) {
    const list = input[key];
    if (list != null && !(Array.isArray(list) && list.every(filled)))
      return [`${key} must be a list of texts`, 'Use null to clear it'];
  }
  const { approval, rollback, extra, commit, publishedAt } = input;
  if (approval != null && !hasTexts(approval, 'by', 'how'))
    return ['approval needs who and how', 'Use {"by":"…","how":"…"}'];
  if (rollback != null && !hasTexts(rollback, 'command', 'target') && !hasTexts(rollback, 'none'))
    return ['rollback is incomplete', `Use ${ROLLBACK_SHAPE}`];
  if (
    extra != null &&
    (typeof extra !== 'object' ||
      Array.isArray(extra) ||
      Object.values(extra).some((v) => !['string', 'number', 'boolean'].includes(typeof v)))
  )
    return ['extra holds texts, numbers and booleans only', 'Use {"name":"value"}'];
  if (commit !== undefined && !/^[0-9a-f]{7,64}$/i.test(String(commit)))
    return ['commit is not a commit id', 'Give 7 to 64 hexadecimal digits'];
  if (publishedAt !== undefined && Number.isNaN(Date.parse(String(publishedAt))))
    return ['publishedAt is not a time', 'Give an ISO-8601 time'];
  return undefined;
}

/** The stored record, or an empty one when there is none or it cannot be read. */
export function parseReleaseOperations(raw: string | null): ReleaseOperations {
  try {
    const parsed: ReleaseOperations | null = raw === null ? null : JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** What {@link recordRelease} stored. */
export interface ReleaseRecordResult {
  version: string;
  status: string;
  operations: ReleaseOperations;
  /** The commit and publish time of the release row, when known. */
  commit?: string;
  publishedAt?: string;
}

/**
 * Create or extend the record of one release (`cleo release record`). Works for any
 * project: the version need not come from `cleo release plan` or `cut`.
 *
 * @param projectRoot - Project root.
 * @param version - Release version, with or without the leading `v`.
 * @param input - Fields to replace; null clears one, a missing one stays.
 * @param live - Record the release as live now. Needs a rollback, or the reason for none.
 * @returns The stored record.
 * @throws CleoError(VALIDATION_ERROR) naming the wrong or missing field.
 */
export async function recordRelease(
  projectRoot: string,
  version: string,
  input: ReleaseRecordInput,
  live = false,
): Promise<ReleaseRecordResult> {
  const { commit, publishedAt, ...fields } = input;
  const { containsSecret } = await import('../memory/redaction.js');
  const problem: Problem | undefined = !filled(version)
    ? ['the version is missing', 'cleo release record <version>']
    : (inputProblem(input) ??
      (containsSecret(JSON.stringify(fields))
        ? ['it contains a secret', 'Name where the secret is kept, not its value']
        : undefined));
  if (problem)
    // @sync-invariant none:input-shape a malformed release record is refused before anything is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, `Release record refused: ${problem[0]}`, {
      fix: problem[1],
    });
  const name = normalizeVersion(version.trim());
  const { getDb } = await import('../store/sqlite.js');
  const { releases } = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  const now = new Date().toISOString();
  return db.transaction(
    (tx) => {
      const row = tx.select().from(releases).where(eq(releases.version, name)).get();
      const merged = { ...parseReleaseOperations(row?.operationsJson ?? null), ...fields };
      const operations: ReleaseOperations = JSON.parse(
        JSON.stringify(merged, (_key, value) => value ?? undefined),
      );
      if (live) operations.liveAt = now;
      if (operations.liveAt && !operations.rollback)
        // @sync-invariant none:input-shape a live release without a way back is refused before the write
        throw new CleoError(ExitCode.VALIDATION_ERROR, 'A live release needs its rollback', {
          fix: `Add "rollback" to --data: ${ROLLBACK_SHAPE}`,
        });
      // A rollback is final for every device (sync), so this version cannot go live again.
      if (live && row?.status === 'rolled_back')
        // @sync-invariant release.status.absorbing
        throw new CleoError(ExitCode.VALIDATION_ERROR, `${name} was rolled back`, {
          fix: 'Record the new publish under its own version',
        });
      const status: ReleaseRow['status'] = !live
        ? (row?.status ?? 'planned')
        : row && SHIPPED.includes(row.status)
          ? row.status
          : 'published';
      const published = publishedAt
        ? new Date(publishedAt).toISOString()
        : (row?.publishedAt ?? (live ? now : null));
      const mergeCommitSha = commit ?? row?.mergeCommitSha ?? null;
      const set = {
        status,
        operationsJson: JSON.stringify(operations),
        publishedAt: published,
        mergeCommitSha,
      };
      if (row) tx.update(releases).set(set).where(eq(releases.id, row.id)).run();
      else {
        const projectHash = getProjectHashKey(projectRoot);
        tx.insert(releases)
          .values({
            ...set,
            id: `${projectHash}:${name}`,
            version: name,
            scheme: /^v\d{4}\./.test(name) ? 'calver' : 'semver',
            createdAt: now,
            projectHash,
          })
          .run();
      }
      return {
        version: name,
        status,
        operations,
        ...(mergeCommitSha && { commit: mergeCommitSha }),
        ...(published && { publishedAt: published }),
      };
    },
    { behavior: 'immediate' },
  );
}

/**
 * The release last recorded as live and not rolled back, failed or cancelled since.
 * After a rollback this is the release before it again.
 *
 * @param db - The project's native handle.
 * @returns The live release, or undefined when none was recorded.
 */
export function readLiveRelease(db: DatabaseSync): LiveRelease | undefined {
  const row = db
    .prepare(
      `SELECT version, merge_commit_sha, operations_json,
              json_extract(operations_json, '$.liveAt') AS live_at
         FROM tasks_releases
        WHERE operations_json IS NOT NULL AND json_valid(operations_json)
          AND json_extract(operations_json, '$.liveAt') IS NOT NULL
          AND status NOT IN ('rolled_back', 'failed', 'cancelled')
        ORDER BY live_at DESC, version DESC LIMIT 1`,
    )
    .get();
  if (!row) return undefined;
  const version = String(row['version']);
  const { liveAt, liveVersion, rollback, followUps } = parseReleaseOperations(
    String(row['operations_json']),
  );
  const finished = new Set(
    db
      .prepare(
        `SELECT id FROM tasks_tasks WHERE id IN (SELECT value FROM json_each(?))
            AND status IN ('done', 'cancelled', 'archived')`,
      )
      .all(JSON.stringify(followUps ?? []))
      .map((task) => String(task['id'])),
  );
  // The pipeline ships without `record --live`. `published_at` may hold the time of the release
  // before it, so the newest stamp counts. An old version reconciled again is not newer.
  const newer = db
    .prepare(
      `SELECT version FROM tasks_releases
        WHERE status IN ('pushed', 'published', 'reconciled')
          AND channel IN ('latest', 'hotfix') AND release_kind != 'prerelease'
          AND max(coalesce(julianday(published_at), 0), coalesce(julianday(pushed_at), 0),
                  coalesce(julianday(reconciled_at), 0)) > julianday(?)`,
    )
    .all(String(liveAt))
    .map((later) => String(later['version']))
    .filter((later) => byVersion.compare(later, version) > 0)
    .sort(byVersion.compare)
    .at(-1);
  const items = (followUps ?? []).filter((item) => !finished.has(item));
  return {
    version,
    liveAt: String(liveAt),
    ...(newer && { notice: `${newer} was published later, not recorded as live` }),
    ...(liveVersion && { liveVersion }),
    ...(row['merge_commit_sha'] && { commit: String(row['merge_commit_sha']) }),
    ...(rollback && { rollback }),
    openFollowUps: { count: items.length, items },
    read: `cleo release show ${version}`,
  };
}
