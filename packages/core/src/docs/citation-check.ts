/**
 * Citation lint (T15039): flag text that cites a task, doc or path that does
 * not contain the cited thing.
 *
 * A handoff said the sweep query was "in T4012", and T4012 held no such query:
 * recovery stalled on a citation nobody could resolve. This lint reads a text
 * (a handoff, note, doc or file) and reports every citation that does not
 * stand:
 *
 * - `task` — a task id (`T####`) no task, live or archived, carries;
 * - `runbook` — a procedure (query, command, script, schedule, sweep, …) the
 *   text CLAIMS lives in a task whose task carries no runbook doc. Only claim
 *   phrasing counts: imperative (`run the sweep query in T4012`), locational
 *   (`the query in T4012`, `the commands are in T4012`), a pointer
 *   (`see T4012 for the command`) or a possessive (`T4012's query`). History
 *   prose that merely mentions a procedure near a task id (`commands dispatched
 *   to operations removed in T5615`, `T9775 CI lint script`) is not a claim;
 * - `doc` — a `cleo docs fetch <slug>` naming no doc;
 * - `path` — a backticked relative file path that exists neither beside the
 *   citing file, nor under its package root, nor under the repository root.
 *
 * Read-only. State is derived, never authored (D11268): the store answers
 * whether the cited thing is there.
 *
 * @task T15039
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  DocsCitationFinding,
  DocsCitationKind,
  DocsCitationsResult,
} from '@cleocode/contracts/operations/docs.js';
import { CleoError } from '../errors.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { createDocsReadModel } from './docs-read-model.js';
import { taskHasRunbook } from './runbook.js';

/** Store and filesystem answers the lint needs; injectable for tests. */
export interface CitationLookups {
  /** Whether a live or archived task has this id. */
  taskExists(id: string): Promise<boolean>;
  /** Whether the task carries a runbook doc. */
  taskHasRunbook(id: string): Promise<boolean>;
  /** Whether a doc has this slug. */
  docExists(slug: string): Promise<boolean>;
  /**
   * Whether this relative path exists: beside the citing file, under its
   * package root, or under the repository root (see {@link citationBaseDirs}).
   */
  pathExists(path: string): boolean;
}

const TASK_RE = /\bT\d{3,}\b/g;
const PROCEDURE =
  '(?:quer(?:y|ies)|commands?|scripts?|procedures?|runbooks?|schedules?|cron(?:\\s*jobs?)?|sweeps?|recipes?|playbooks?)';
/** Up to two modifier words between a determiner or verb and the procedure noun. */
const MODIFIERS = '(?:[\\w-]+\\s+){0,2}?';
/** An optional opening quote before a cited task id. */
const QUOTE = '[\'"`]?';
/** A cited task id (captured). */
const TASK_ID = '(T\\d{3,})\\b';
/** Where a procedure is said to live: `in T####`, `inside T####`, `under T####`. */
const LIVES_IN =
  '(?:(?:is|are|lives?|sits?|is\\s+kept|are\\s+kept|is\\s+stored|are\\s+stored)\\s+)?(?:in|inside|under)\\s+' +
  QUOTE +
  TASK_ID;
/**
 * Claims that a procedure lives in a task (T15039). Each captures the task id:
 * - imperative: `run the sweep query in T4012`, `use the restart command from T4012`;
 * - locational: `the query in T4012`, `the commands are in T4012`;
 * - pointer: `see T4012 for the command`, `see T4012's runbook`;
 * - possessive: `T4012's sweep query`.
 * A procedure noun merely followed, later in the sentence, by a task id is not
 * a claim, so history prose (`commands dispatched to operations removed in
 * T5615`) does not match.
 */
const PROCEDURE_CLAIM_RES: readonly RegExp[] = [
  new RegExp(
    '\\b(?:run|re-?run|use|execute|apply|follow|invoke|restart|start)\\s+(?:the\\s+|its\\s+|that\\s+)?' +
      MODIFIERS +
      PROCEDURE +
      '\\s+(?:in|inside|from|under)\\s+' +
      QUOTE +
      TASK_ID,
    'gi',
  ),
  new RegExp(
    '\\b(?:the|a|an|this|that|its|our)\\s+' + MODIFIERS + PROCEDURE + '\\s+' + LIVES_IN,
    'gi',
  ),
  new RegExp(
    '\\bsee\\s+' +
      TASK_ID +
      "(?:(?:'s|’s)\\s+" +
      MODIFIERS +
      PROCEDURE +
      '\\b|\\s+for\\s+(?:the\\s+|its\\s+)?' +
      MODIFIERS +
      PROCEDURE +
      '\\b)',
    'gi',
  ),
  new RegExp("\\b(T\\d{3,})(?:'s|’s)\\s+" + MODIFIERS + PROCEDURE + '\\b', 'gi'),
];
const DOC_FETCH_RE = /\bcleo\s+docs\s+fetch\s+['"]?([a-z0-9][a-z0-9._-]*)/gi;
/**
 * A backticked relative file path. Absolute paths (machine-specific) and
 * `@`-prefixed package specifiers or aliases (`@cleocode/cleo@2026.9.6`) are
 * not repository paths and are skipped.
 */
const BACKTICK_PATH_RE = /`((?:\.{1,2}\/)?[\w.-][\w@.-]*(?:\/[\w@.-]+)+\.[A-Za-z0-9]{1,8})`/g;

interface Citation {
  line: number;
  kind: DocsCitationKind;
  cited: string;
  text: string;
}

/** Every citation in a text, in order; one per (kind, cited) per line. */
function collectCitations(text: string): Citation[] {
  const out: Citation[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((content, index) => {
    const line = index + 1;
    const seen = new Set<string>();
    const add = (kind: DocsCitationKind, cited: string, raw: string): void => {
      const key = `${kind}:${cited}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ line, kind, cited, text: raw.trim() });
    };
    for (const m of content.matchAll(TASK_RE)) add('task', m[0], m[0]);
    for (const re of PROCEDURE_CLAIM_RES) {
      for (const m of content.matchAll(re)) add('runbook', m[1] ?? '', m[0]);
    }
    for (const m of content.matchAll(DOC_FETCH_RE)) add('doc', m[1] ?? '', m[0]);
    for (const m of content.matchAll(BACKTICK_PATH_RE)) add('path', m[1] ?? '', m[0]);
  });
  return out;
}

function memo<T>(fn: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (key) => {
    let hit = cache.get(key);
    if (hit === undefined) {
      hit = fn(key);
      cache.set(key, hit);
    }
    return hit;
  };
}

/**
 * Check every citation in a text.
 *
 * @param text - The text to lint.
 * @param lookups - Store and filesystem answers.
 * @returns The citations that do not stand, in text order, and the distinct
 *          citations checked per kind.
 * @task T15039
 */
export async function checkCitations(
  text: string,
  lookups: CitationLookups,
): Promise<{ findings: DocsCitationFinding[]; checked: Record<DocsCitationKind, number> }> {
  const taskExists = memo((id) => lookups.taskExists(id));
  const hasRunbook = memo((id) => lookups.taskHasRunbook(id));
  const docExists = memo((slug) => lookups.docExists(slug));
  const distinct: Record<DocsCitationKind, Set<string>> = {
    task: new Set(),
    runbook: new Set(),
    doc: new Set(),
    path: new Set(),
  };
  const findings: DocsCitationFinding[] = [];
  for (const c of collectCitations(text)) {
    distinct[c.kind].add(c.cited);
    const miss = await missOf(c, { taskExists, hasRunbook, docExists, lookups });
    if (miss !== null) findings.push({ ...c, ...miss });
  }
  return {
    findings,
    checked: {
      task: distinct.task.size,
      runbook: distinct.runbook.size,
      doc: distinct.doc.size,
      path: distinct.path.size,
    },
  };
}

async function missOf(
  c: Citation,
  q: {
    taskExists: (id: string) => Promise<boolean>;
    hasRunbook: (id: string) => Promise<boolean>;
    docExists: (slug: string) => Promise<boolean>;
    lookups: CitationLookups;
  },
): Promise<{ reason: string; fix: string } | null> {
  switch (c.kind) {
    case 'task':
      return (await q.taskExists(c.cited))
        ? null
        : { reason: `no task ${c.cited} exists`, fix: `cleo find "${c.cited}" --all` };
    case 'runbook':
      // A missing task is already reported once as a `task` finding.
      if (!(await q.taskExists(c.cited)) || (await q.hasRunbook(c.cited))) return null;
      return {
        reason: `the text places a procedure in ${c.cited}, which carries no runbook`,
        fix: `cleo docs add ${c.cited} --type runbook --slug <name> --content -`,
      };
    case 'doc':
      return (await q.docExists(c.cited))
        ? null
        : { reason: `no doc has slug ${c.cited}`, fix: `cleo docs query "${c.cited}"` };
    case 'path':
      return q.lookups.pathExists(c.cited)
        ? null
        : {
            reason: `no file ${c.cited} beside the citing file, in its package or in the repository`,
            fix: `git log --all -- ${c.cited}`,
          };
  }
}

/** Nearest ancestor of `from` (inclusive) holding `marker`, not above `stop`. */
function nearestWith(from: string, marker: string, stop: string | null): string | null {
  let dir = from;
  for (;;) {
    if (existsSync(join(dir, marker))) return dir;
    const parent = dirname(dir);
    if (parent === dir || dir === stop) return null;
    dir = parent;
  }
}

/**
 * The directories a relative path cited in a file resolves against, in order
 * (T15039): the citing file's directory (a skill's `references/*.md`), each
 * ancestor up to its package root (a skill root, the nearest `package.json`,
 * for package-relative paths), its repository root (the nearest `.git`), then
 * the project root. Text with no
 * file (a stored doc, inline text) resolves against the project root only.
 *
 * @param projectRoot - Absolute project root.
 * @param citingFile - Absolute path of the file the text came from, if any.
 * @returns Distinct absolute directories, most specific first.
 * @task T15039
 */
export function citationBaseDirs(projectRoot: string, citingFile?: string): string[] {
  if (citingFile === undefined) return [projectRoot];
  const fileDir = dirname(resolve(citingFile));
  const repoRoot = nearestWith(fileDir, '.git', null);
  const packageRoot = nearestWith(fileDir, 'package.json', repoRoot);
  const ancestors: string[] = [];
  if (packageRoot !== null) {
    for (let dir = fileDir; ; dir = dirname(dir)) {
      ancestors.push(dir);
      if (dir === packageRoot || dirname(dir) === dir) break;
    }
  }
  return [...new Set([fileDir, ...ancestors, repoRoot, projectRoot])].filter(
    (dir): dir is string => dir !== null,
  );
}

/**
 * The real store and filesystem of a project.
 *
 * @param projectRoot - Absolute project root.
 * @param citingFile - Absolute path of the file being linted, when the text is a file;
 *                     relative paths then resolve per {@link citationBaseDirs}.
 * @returns Lookups backed by the task store, the docs read model and the checkout.
 * @task T15039
 */
export function projectCitationLookups(projectRoot: string, citingFile?: string): CitationLookups {
  const bases = citationBaseDirs(projectRoot, citingFile);
  let archived: Promise<Set<string>> | undefined;
  const archivedIds = async (): Promise<Set<string>> => {
    archived ??= getTaskAccessor(projectRoot)
      .then((acc) => acc.loadArchive())
      .then((archive) => new Set((archive?.archivedTasks ?? []).map((t) => t.id)));
    return archived;
  };
  return {
    async taskExists(id) {
      const acc = await getTaskAccessor(projectRoot);
      return (await acc.loadSingleTask(id)) !== null || (await archivedIds()).has(id);
    },
    taskHasRunbook: (id) => taskHasRunbook(projectRoot, id),
    async docExists(slug) {
      const model = createDocsReadModel(projectRoot);
      try {
        return (await model.resolveRef(slug)).ok;
      } finally {
        model.close();
      }
    },
    pathExists: (path) => bases.some((base) => existsSync(join(base, path))),
  };
}

/** What `cleo docs citations` lints: exactly one of a file, a doc or inline text. */
export interface CitationsSource {
  /** A file path, absolute or relative to the working directory. */
  file?: string;
  /** A doc slug (a handoff, note, …). */
  doc?: string;
  /** Inline text. */
  content?: string;
}

async function readSource(
  projectRoot: string,
  source: CitationsSource,
): Promise<{ label: string; text: string; path?: string }> {
  const given = [source.file, source.doc, source.content].filter((v) => v !== undefined);
  if (given.length !== 1) {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      'Give exactly one of a file, --doc <slug> or --content <text>',
      { fix: 'cleo docs citations --doc <slug>' },
    );
  }
  if (source.content !== undefined) return { label: 'inline', text: source.content };
  if (source.file !== undefined) {
    const path = resolve(source.file);
    const rel = relative(projectRoot, path);
    return {
      label: rel.startsWith('..') || isAbsolute(rel) ? path : rel,
      text: await readFile(path, 'utf8'),
      path,
    };
  }
  const slug = source.doc ?? '';
  const model = createDocsReadModel(projectRoot);
  try {
    const fetched = await model.fetchDecoded(slug);
    if (!fetched.ok) {
      throw new CleoError(ExitCode.NOT_FOUND, `No readable doc ${slug}`, {
        fix: `cleo docs query "${slug}"`,
      });
    }
    // The doc that was read: some words can name it (T16616).
    return { label: `doc:${fetched.doc.slug ?? slug}`, text: fetched.content };
  } finally {
    model.close();
  }
}

/**
 * Lint a file, a stored doc or inline text for citations that do not stand.
 *
 * @param projectRoot - Absolute project root.
 * @param source - Exactly one of `file`, `doc` or `content`.
 * @param lookups - Store and filesystem answers; defaults to the project's, with
 *                  relative paths resolved against the linted file (see {@link citationBaseDirs}).
 * @returns The findings and what was checked.
 * @throws CleoError INVALID_INPUT unless exactly one source is given; NOT_FOUND for an unreadable doc.
 * @task T15039
 */
export async function lintCitations(
  projectRoot: string,
  source: CitationsSource,
  lookups?: CitationLookups,
): Promise<DocsCitationsResult> {
  const { label, text, path } = await readSource(projectRoot, source);
  const { findings, checked } = await checkCitations(
    text,
    lookups ?? projectCitationLookups(projectRoot, path),
  );
  const total = checked.task + checked.runbook + checked.doc + checked.path;
  return {
    source: label,
    checked,
    findings,
    summary:
      findings.length === 0
        ? `${total} citation(s) checked in ${label}; all stand`
        : `${findings.length} of ${total} citation(s) in ${label} do not stand`,
  };
}
