/**
 * Security Hardening and Input Sanitization (Core)
 *
 * Canonical location for input sanitization and security validation.
 * Self-contained with no dispatch dependencies.
 *
 * Canonical location: src/core/security/input-sanitization.ts
 * Re-exported from: src/dispatch/lib/security.ts (backward compat)
 *
 * @task T3144
 * @task T5706
 * @epic T3125
 */

import { lstatSync, realpathSync } from 'node:fs';
import type { parseEvidenceString } from '@cleocode/contracts/evidence-atom-schema.js';
import { DOCS_LIFECYCLE_STATUSES } from '@cleocode/contracts/operations/docs-lifecycle.js';
import {
  LIFECYCLE_STAGE_STATUSES,
  MANIFEST_STATUSES,
  SESSION_STATUSES,
  TASK_STATUSES,
} from '@cleocode/contracts/status-registry.js';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'path';
import { TASK_PRIORITIES } from '../store/tasks-schema.js';
import { normalizeTaskId } from '../tasks/id-generator.js';

/**
 * Security validation error thrown when input fails sanitization
 */
export class SecurityError extends Error {
  constructor(
    message: string,
    public code: string = 'E_SECURITY_VIOLATION',
    public field?: string,
  ) {
    super(message);
    this.name = 'SecurityError';
  }
}

/**
 * Maximum task ID numeric value (prevent absurdly large IDs)
 */
const MAX_TASK_ID_NUMBER = 999999;

/**
 * Control character pattern (C0 and C1 control chars, excluding newline/tab/cr)
 */
const CONTROL_CHAR_PATTERN = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

/**
 * Default maximum content length (64KB). Exported so a refused `cleo add`
 * retry can shorten text to exactly this limit (T14867).
 */
export const DEFAULT_MAX_CONTENT_LENGTH = 64 * 1024;

/** Maximum document body length accepted by docs add/update (1 MiB). */
export const MAX_DOCUMENT_CONTENT_LENGTH = 1024 * 1024;

/**
 * Sanitize and validate a task ID
 */
export function sanitizeTaskId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new SecurityError('Task ID must be a string', 'E_INVALID_TASK_ID', 'taskId');
  }

  const normalized = normalizeTaskId(value);
  if (normalized === null) {
    throw new SecurityError(`Invalid task ID format: ${value}`, 'E_INVALID_TASK_ID', 'taskId');
  }

  const numericPart = parseInt(normalized.slice(1), 10);
  if (numericPart > MAX_TASK_ID_NUMBER) {
    throw new SecurityError(
      `Task ID exceeds maximum value: ${value}`,
      'E_INVALID_TASK_ID',
      'taskId',
    );
  }

  return normalized;
}

/**
 * Sanitize and validate a file path
 */
export function sanitizePath(path: string, projectRoot: string): string {
  if (typeof path !== 'string') {
    throw new SecurityError('Path must be a string', 'E_INVALID_PATH', 'path');
  }

  if (typeof projectRoot !== 'string' || projectRoot.length === 0) {
    throw new SecurityError(
      'Project root must be a non-empty string',
      'E_INVALID_PATH',
      'projectRoot',
    );
  }

  const trimmedPath = path.trim();

  if (trimmedPath.length === 0) {
    throw new SecurityError('Path cannot be empty', 'E_INVALID_PATH', 'path');
  }

  if (trimmedPath.includes('\0')) {
    throw new SecurityError('Path contains null bytes', 'E_PATH_TRAVERSAL', 'path');
  }

  const normalizedRoot = resolve(projectRoot);

  let resolvedPath: string;
  if (isAbsolute(trimmedPath)) {
    resolvedPath = normalize(trimmedPath);
  } else {
    resolvedPath = resolve(normalizedRoot, trimmedPath);
  }

  const relativePath = relative(normalizedRoot, resolvedPath);

  if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new SecurityError(
      `Path traversal detected: "${path}" resolves outside project root`,
      'E_PATH_TRAVERSAL',
      'path',
    );
  }

  return resolvedPath;
}

/** `path` with every link in it resolved; the part that does not exist yet stays as written. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error;
    // The name exists after all: a link to nowhere, and a write would follow it.
    if (lstatSync(path, { throwIfNoEntry: false })) throw error;
    return join(realPath(parent), basename(path));
  }
}

/**
 * Like {@link sanitizePath}, but for a caller that is not the person at the
 * terminal: links are resolved first, so a link inside the project cannot lead
 * out of it. Returns the resolved path, which is the one that was checked.
 *
 * @param path - Absolute path, or one relative to the project root.
 * @param projectRoot - The project the path has to stay in.
 * @returns The resolved path inside the project.
 * @throws {SecurityError} When it leads outside or cannot be resolved.
 * @task T16144
 */
export function containPath(path: string, projectRoot: string): string {
  try {
    // The project itself may be named through a link, so real paths are compared.
    const root = realpathSync(projectRoot);
    if (path.trim() !== '') return sanitizePath(realPath(resolve(root, path.trim())), root);
  } catch {
    // Refused below, with one text for every reason.
  }
  // @sync-invariant none:input-shape a path that leaves the project; refused before any write
  throw new SecurityError(
    `Path traversal detected: "${path}" resolves outside project root`,
    'E_PATH_TRAVERSAL',
    'path',
  );
}

/** A param that names files, by its name: `path`, `outputDir`, `scanRoot`, `manifest_file`. */
const PATH_PARAM =
  /^(?:paths?|files?|dir|directory|roots?|output|out|destination)$|(?:[a-z\d](?:Paths?|Files?|Dir|Directory|Roots?)|_(?:paths?|files?|dir|roots?))$/;

/** Params that name files under another kind of name, as `domain.operation.param`. */
const OTHER_PATH_PARAMS = new Set([
  'docs.modernize.overrides',
  'release.cut.lead',
  'session.lint.transcript',
  'tools.skill.import.hermes.hermesHome',
]);

/** A name that is one part of a path at most: no separator, no traversal, no leading dash. */
export const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Params that a handler builds a path or an argument of a program from, as `domain.operation.param`. A remote
 * caller may give a plain name only.
 *
 * @task T16144
 */
export const REMOTE_NAME_PARAMS: ReadonlySet<string> = new Set([
  'admin.backup.backupId',
  'admin.backup.type',
  'admin.context.session',
  'admin.context.inject.protocolType',
  'orchestrate.handoff.protocolType',
  'playbook.run.name',
  'playbook.validate.name',
  'provenance.verify.version',
  'release.open.version',
  'release.open.workflow',
  'release.plan.version',
  'release.reconcile.version',
  'tools.skill.install.name',
  'tools.skill.show.name',
  'tools.skill.uninstall.name',
  'tools.skill.verify.name',
]);

/** A skill source on this machine, or one that climbs out of its repository. */
const LOCAL_SOURCE = /^\s*(?:[./~\\]|[A-Za-z]:[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/;

/**
 * Params named like a path that a remote caller may still set freely, as
 * `domain.operation.param`, each with the reason.
 *
 * @task T16144
 */
export const REMOTE_PATH_EXEMPTIONS: Readonly<Record<string, string>> = {
  'tasks.add.files':
    'scope text; the one reader that opens it (gate-runner) refuses a path outside the project',
  'tasks.update.files': 'as tasks.add.files',
  'tasks.update.addFiles': 'as tasks.add.files',
  'tasks.update.removeFiles': 'as tasks.add.files',
  'tasks.subscribe.root': 'a task ID',
  'check.canon.docs.candidateFiles': 'names compared with the docs rules; nothing opens them',
  'memory.decision.store.adrPath': 'stored as text; nothing opens it',
  'docs.publish.toPath':
    'publishDocs compares real paths itself and also allows a CLEO worktree of the project',
};

/**
 * The value of a path param of a remote caller, resolved inside the project. A
 * plural param may also be one comma-separated string.
 */
function containParam(key: string, value: unknown, projectRoot: string | undefined): unknown {
  const items = Array.isArray(value)
    ? value
    : typeof value !== 'string'
      ? []
      : /s$/.test(key)
        ? value.split(',').filter((item) => item.trim() !== '')
        : [value];
  if (items.length === 0) return value;
  // @sync-invariant none:input-shape no project to resolve the path in; refused before any write
  if (!projectRoot) throw new SecurityError('A path needs a project', 'E_PATH_TRAVERSAL', key);
  const inside = items.map((item) => {
    if (typeof item === 'string') return containPath(item, projectRoot);
    // @sync-invariant none:input-shape not a path; refused before any write
    throw new SecurityError(`${key} must hold paths`, 'E_INVALID_PATH', key);
  });
  if (Array.isArray(value)) return inside;
  // A project whose own path has a comma cannot go into a comma-separated list.
  if (inside.length > 1 && inside.some((item) => item.includes(',')))
    // @sync-invariant none:input-shape the list could not be read back; refused before any write
    throw new SecurityError(`Pass ${key} as an array`, 'E_INVALID_PATH', key);
  return inside.join(',');
}

/**
 * Sanitize content string
 */
export function sanitizeContent(
  content: string,
  maxLength: number = DEFAULT_MAX_CONTENT_LENGTH,
): string {
  if (typeof content !== 'string') {
    throw new SecurityError('Content must be a string', 'E_INVALID_CONTENT', 'content');
  }

  if (content.length > maxLength) {
    throw new SecurityError(
      `Content exceeds maximum length (${maxLength} characters): got ${content.length}`,
      'E_CONTENT_TOO_LARGE',
      'content',
    );
  }

  return content.replace(CONTROL_CHAR_PATTERN, '');
}

/**
 * Validate that a value is in an allowed enum set
 */
export function validateEnum(value: string, allowed: string[], fieldName: string): string {
  if (typeof value !== 'string') {
    throw new SecurityError(`${fieldName} must be a string`, 'E_INVALID_ENUM', fieldName);
  }

  const trimmed = value.trim();

  if (!allowed.includes(trimmed)) {
    throw new SecurityError(
      `Invalid ${fieldName}: "${trimmed}". Allowed values: ${allowed.join(', ')}`,
      'E_INVALID_ENUM',
      fieldName,
    );
  }

  return trimmed;
}

/**
 * Known enum values for CLEO domains
 */
export const VALID_DOMAINS = [
  'tasks',
  'session',
  'orchestrate',
  'research',
  'lifecycle',
  'validate',
  'release',
  'system',
] as const;

export const VALID_GATEWAYS = ['query', 'mutate'] as const;

export const VALID_MANIFEST_STATUSES = MANIFEST_STATUSES;

export const VALID_LIFECYCLE_STAGE_STATUSES = LIFECYCLE_STAGE_STATUSES;

/**
 * Task and manifest statuses as one set.
 *
 * `blocked` and `archived` belong to both vocabularies, so this is a union,
 * not a concatenation. Concatenating them put each value in the `--status`
 * rejection message twice, and that message is the only place an agent learns
 * the allowed set (gh#1458).
 */
export const ALL_VALID_STATUSES: readonly string[] = [
  ...new Set<string>([...TASK_STATUSES, ...MANIFEST_STATUSES]),
];

export const VALID_PRIORITIES = TASK_PRIORITIES;

/**
 * Rate limiter configuration
 */
export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

/**
 * Rate limit check result
 */
export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetMs: number;
  limit: number;
}

/**
 * Default rate limit configurations per operation type
 */
export const DEFAULT_RATE_LIMITS: Record<string, RateLimitConfig> = {
  query: { maxRequests: 100, windowMs: 60_000 },
  mutate: { maxRequests: 30, windowMs: 60_000 },
  spawn: { maxRequests: 10, windowMs: 60_000 },
};

/**
 * In-memory sliding window rate limiter
 */
export class RateLimiter {
  private windows: Map<string, number[]> = new Map();
  private configs: Map<string, RateLimitConfig> = new Map();

  constructor(configs?: Record<string, RateLimitConfig>) {
    const effectiveConfigs = configs ?? DEFAULT_RATE_LIMITS;
    for (const [key, config] of Object.entries(effectiveConfigs)) {
      this.configs.set(key, config);
    }
  }

  check(key: string): RateLimitResult {
    const config = this.configs.get(key);
    if (!config) {
      return { allowed: true, remaining: Infinity, resetMs: 0, limit: Infinity };
    }

    const now = Date.now();
    const windowStart = now - config.windowMs;

    let timestamps = this.windows.get(key);
    if (!timestamps) {
      timestamps = [];
      this.windows.set(key, timestamps);
    }

    const validTimestamps = timestamps.filter((t) => t > windowStart);
    this.windows.set(key, validTimestamps);

    const remaining = Math.max(0, config.maxRequests - validTimestamps.length);
    const oldestInWindow = validTimestamps.length > 0 ? validTimestamps[0] : now;
    const resetMs = Math.max(0, oldestInWindow + config.windowMs - now);

    return {
      allowed: validTimestamps.length < config.maxRequests,
      remaining,
      resetMs,
      limit: config.maxRequests,
    };
  }

  record(key: string): void {
    const timestamps = this.windows.get(key) ?? [];
    timestamps.push(Date.now());
    this.windows.set(key, timestamps);
  }

  consume(key: string): RateLimitResult {
    const result = this.check(key);
    if (result.allowed) {
      this.record(key);
      result.remaining = Math.max(0, result.remaining - 1);
    }
    return result;
  }

  reset(key?: string): void {
    if (key) {
      this.windows.delete(key);
    } else {
      this.windows.clear();
    }
  }

  getConfig(key: string): RateLimitConfig | undefined {
    return this.configs.get(key);
  }

  setConfig(key: string, config: RateLimitConfig): void {
    this.configs.set(key, config);
  }
}

/**
 * Parameters that expect array values.
 * External clients may send comma-separated strings instead of arrays.
 */
const ARRAY_PARAMS = new Set([
  'labels',
  'addLabels',
  'removeLabels',
  'depends',
  'addDepends',
  'removeDepends',
  'files',
  'addFiles',
  'removeFiles',
  'acceptance',
  'findings',
  'sources',
  'tasks',
  'removeTasks',
  'taskIds',
]);

/**
 * Normalize a value to an array, preserving item types.
 *
 * - `undefined` / `null` → `undefined`
 * - Array input → returned as-is (items are NOT coerced; objects, numbers, etc. survive)
 * - String input → split on `separator`, trimmed, empty segments dropped (CSV expansion)
 * - Any other scalar → wrapped in a single-element array as a string (e.g. a bare number)
 *
 * String-array CSV expansion (e.g. `--labels foo,bar` → `["foo","bar"]`) is preserved.
 * Object-array params (e.g. `tasks.add-batch` `tasks: [{title,...}, ...]`) are NOT
 * String()-coerced — the previous behaviour corrupted objects to `"[object Object]"`.
 * Downstream typed validators (CORE) own per-param type enforcement.
 *
 * @task T9854
 */
export function ensureArray(value: unknown, separator = ','): unknown[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    // Preserve item types — callers' typed validators enforce string[] vs object[] constraints
    return value.map((v) => (typeof v === 'string' ? v.trim() : v));
  }
  if (typeof value === 'string')
    return value
      .split(separator)
      .map((s) => s.trim())
      .filter(Boolean);
  // Scalar non-string (e.g. bare number from CLI arg) → wrap as string for backward compat
  return [String(value)];
}

/**
 * Refuses evidence of a remote caller that names a file outside the project.
 * The text itself stays as written: a record keeps the paths relative.
 */
function containEvidence(
  value: unknown,
  projectRoot: string | undefined,
  parse: typeof parseEvidenceString | undefined,
): void {
  if (typeof value !== 'string')
    // @sync-invariant none:input-shape not evidence text; refused before any write
    throw new SecurityError('evidence must be text', 'E_INVALID_INPUT', 'evidence');
  // @sync-invariant none:input-shape nothing to read the evidence with; refused before any write
  if (!parse) throw new SecurityError('evidence cannot be checked', 'E_INVALID_INPUT', 'evidence');
  let atoms: ReturnType<typeof parseEvidenceString>;
  try {
    atoms = parse(value);
  } catch {
    return; // The handler reads it with the same parser and says what is wrong.
  }
  for (const atom of atoms) {
    if (atom.kind === 'files') containParam('files', atom.paths, projectRoot);
    else if (atom.kind === 'test-run' || atom.kind === 'qa-run')
      containParam('path', atom.path, projectRoot);
    else if (atom.kind === 'callsite-coverage')
      containParam('path', atom.relativeSourcePath, projectRoot);
  }
}

/**
 * Sanitize all params in a request before routing.
 *
 * `parseEvidence` is needed for a remote caller with `evidence`, which is refused without it. It is passed in
 * because its module loads zod, and this one is loaded by every command.
 */
export function sanitizeParams(
  params: Record<string, unknown> | undefined,
  projectRoot?: string,
  context?: {
    domain?: string;
    operation?: string;
    remote?: boolean;
    parseEvidence?: typeof parseEvidenceString;
  },
): Record<string, unknown> | undefined {
  if (!params) {
    return params;
  }

  const sanitized: Record<string, unknown> = { ...params };

  for (const [key, value] of Object.entries(sanitized)) {
    if (value === undefined || value === null) {
      continue;
    }

    if (
      typeof value === 'string' &&
      (key === 'taskId' ||
        key === 'parent' ||
        key === 'epicId' ||
        key === 'parentId' ||
        key === 'newParentId' ||
        key === 'relatedId' ||
        key === 'targetId')
    ) {
      if (key === 'parent' && value === '') {
        continue;
      }
      sanitized[key] = sanitizeTaskId(value);
      continue;
    }

    if (
      (key === 'depends' || key === 'addDepends' || key === 'removeDepends') &&
      Array.isArray(value)
    ) {
      sanitized[key] = value.map((v) => {
        if (typeof v === 'string') {
          return sanitizeTaskId(v);
        }
        return v;
      });
      continue;
    }

    // T16144: a daemon, gateway or MCP caller names files inside the project only.
    const paramId = `${context?.domain}.${context?.operation}.${key}`;
    if (context?.remote === true && REMOTE_NAME_PARAMS.has(paramId)) {
      if (typeof value === 'string' && PLAIN_NAME.test(value)) continue;
      // @sync-invariant none:input-shape not a plain name; refused before any write
      throw new SecurityError(`${key} must be a plain name`, 'E_INVALID_PATH', key);
    }
    if (context?.remote === true && paramId === 'orchestrate.fanout.items') {
      // Each id becomes a branch name and a folder, like the taskId of a single spawn.
      if (Array.isArray(value))
        sanitized[key] = value.map((item) => ({ ...item, taskId: sanitizeTaskId(item?.taskId) }));
      continue;
    }
    if (context?.remote === true && paramId === 'tools.skill.install.source') {
      if (typeof value === 'string' && !LOCAL_SOURCE.test(value)) continue;
      const message = 'A skill from a local path can be installed at the command line only';
      // @sync-invariant none:input-shape a local source; refused before any write
      throw new SecurityError(message, 'E_INVALID_PATH', key);
    }
    if (context?.remote === true && key === 'evidence') {
      containEvidence(value, projectRoot, context.parseEvidence);
      continue;
    }
    if (
      context?.remote === true &&
      (PATH_PARAM.test(key) || OTHER_PATH_PARAMS.has(paramId)) &&
      !Object.hasOwn(REMOTE_PATH_EXEMPTIONS, paramId)
    ) {
      sanitized[key] = containParam(key, value, projectRoot);
      continue;
    }

    if (typeof value === 'string' && (key === 'path' || key === 'file') && projectRoot) {
      // Skip path sanitization for operations that intentionally accept external paths.
      //
      // T10389 / ADR-068 amendment §3.1 — `docs.add` intentionally accepts
      // worktree-resident paths that resolve OUTSIDE the canonical project
      // root. T10616 extends the same policy to `docs.update`, but only when
      // the caller explicitly opted in via `--allow-external` / `allowExternal`.
      // The CLI layer (`packages/cleo/src/cli/commands/docs.ts`) pre-
      // resolves the path against the worktree's cwd via
      // `resolveWorktreeRouting` + `resolveWorktreeFilePath` so the dispatch
      // receives an absolute path that the sanitizer would otherwise reject
      // as `E_PATH_TRAVERSAL`. Allowing the exemption here closes the
      // 3-guard collision class observed by T10353+T10354+T10294 workers.
      const allowDocsExternalPath =
        context?.domain === 'docs' &&
        (context?.operation === 'add' ||
          (context?.operation === 'update' && sanitized['allowExternal'] === true));
      const allowExternalPath =
        (context?.domain === 'nexus' &&
          (context?.operation === 'register' || context?.operation === 'reconcile')) ||
        allowDocsExternalPath;
      if (!allowExternalPath) {
        sanitized[key] = sanitizePath(value, projectRoot);
        continue;
      }
    }

    if (
      typeof value === 'string' &&
      (key === 'title' || key === 'description' || key === 'content')
    ) {
      const isDocumentBody =
        key === 'content' &&
        context?.domain === 'docs' &&
        (context.operation === 'add' || context.operation === 'update');
      const maxLen =
        key === 'title'
          ? 200
          : isDocumentBody
            ? MAX_DOCUMENT_CONTENT_LENGTH
            : DEFAULT_MAX_CONTENT_LENGTH;
      sanitized[key] = sanitizeContent(value, maxLen);
      continue;
    }

    if (key === 'notes') {
      if (typeof value === 'string') {
        sanitized[key] = sanitizeContent(value);
      } else if (Array.isArray(value)) {
        sanitized[key] = value.map((v) => (typeof v === 'string' ? sanitizeContent(v) : v));
      }
      continue;
    }

    if (typeof value === 'string' && key === 'status') {
      const isLifecycleStageStatus =
        context?.domain === 'pipeline' && context?.operation === 'stage.record';
      const isAdrStatus = context?.domain === 'admin' && context?.operation?.startsWith('adr.');
      const isSessionStatus = context?.domain === 'session';
      // T12654: a docs status is a doc lifecycle status (draft … deprecated),
      // not a task status. Checked against the task set, `docs update
      // --status draft|accepted|superseded|deprecated` was rejected here,
      // before the handler, although --help advertises all six.
      const isDocsStatus = context?.domain === 'docs';

      sanitized[key] = validateEnum(
        value,
        isLifecycleStageStatus
          ? [...LIFECYCLE_STAGE_STATUSES]
          : isAdrStatus
            ? ['proposed', 'accepted', 'superseded', 'deprecated']
            : isSessionStatus
              ? [...SESSION_STATUSES]
              : isDocsStatus
                ? [...DOCS_LIFECYCLE_STATUSES]
                : [...ALL_VALID_STATUSES],
        'status',
      );
      continue;
    }

    if (typeof value === 'string' && key === 'priority') {
      sanitized[key] = validateEnum(value, [...VALID_PRIORITIES], 'priority');
    }
  }

  // Normalize array parameters (external clients may send comma-separated strings)
  for (const key of Object.keys(sanitized)) {
    if (ARRAY_PARAMS.has(key) && sanitized[key] !== undefined) {
      sanitized[key] = ensureArray(sanitized[key]);
    }
  }

  return sanitized;
}
