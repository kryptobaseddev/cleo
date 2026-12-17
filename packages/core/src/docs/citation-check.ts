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
 *   text places in a task (`… in T4012`, `T4012's query`) whose task carries
 *   no runbook doc;
 * - `doc` — a `cleo docs fetch <slug>` naming no doc;
 * - `path` — a backticked repository-relative file path that does not exist.
 *
 * Read-only. State is derived, never authored (D11268): the store answers
 * whether the cited thing is there.
 *
 * @task T15039
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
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
  /** Whether this repository-relative path exists. */
  pathExists(path: string): boolean;
}

const TASK_RE = /\bT\d{3,}\b/g;
const PROCEDURE =
  '(?:quer(?:y|ies)|commands?|scripts?|procedures?|runbooks?|schedules?|cron(?:\\s*jobs?)?|sweeps?|recipes?|playbooks?)';
/** `<procedure> … in T####`: the procedure is said to live in the task. */
const PROCEDURE_IN_TASK_RE = new RegExp(
  `\\b${PROCEDURE}\\b[^.\\n]{0,60}?\\b(?:in|on|from|under|inside|at)\\s+['"\`]?(T\\d{3,})\\b`,
  'gi',
);
/** `T####'s <procedure>` / `T#### <procedure>`. */
const TASK_PROCEDURE_RE = new RegExp(
  `\\b(T\\d{3,})(?:'s|’s)?\\s+(?:[\\w-]+\\s+){0,2}?${PROCEDURE}\\b`,
  'gi',
);
const DOC_FETCH_RE = /\bcleo\s+docs\s+fetch\s+['"]?([a-z0-9][a-z0-9._-]*)/gi;
const BACKTICK_PATH_RE = /`((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)+\.[A-Za-z0-9]{1,8})`/g;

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
    for (const m of content.matchAll(PROCEDURE_IN_TASK_RE)) add('runbook', m[1] ?? '', m[0]);
    for (const m of content.matchAll(TASK_PROCEDURE_RE)) add('runbook', m[1] ?? '', m[0]);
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
        : { reason: `no file ${c.cited} in the repository`, fix: `git log --all -- ${c.cited}` };
  }
}

/**
 * The real store and filesystem of a project.
 *
 * @param projectRoot - Absolute project root.
 * @returns Lookups backed by the task store, the docs read model and the checkout.
 * @task T15039
 */
export function projectCitationLookups(projectRoot: string): CitationLookups {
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
    pathExists: (path) => existsSync(join(projectRoot, path)),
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
): Promise<{ label: string; text: string }> {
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
    return { label: `doc:${slug}`, text: fetched.content };
  } finally {
    model.close();
  }
}

/**
 * Lint a file, a stored doc or inline text for citations that do not stand.
 *
 * @param projectRoot - Absolute project root.
 * @param source - Exactly one of `file`, `doc` or `content`.
 * @param lookups - Store and filesystem answers; defaults to the project's.
 * @returns The findings and what was checked.
 * @throws CleoError INVALID_INPUT unless exactly one source is given; NOT_FOUND for an unreadable doc.
 * @task T15039
 */
export async function lintCitations(
  projectRoot: string,
  source: CitationsSource,
  lookups: CitationLookups = projectCitationLookups(projectRoot),
): Promise<DocsCitationsResult> {
  const { label, text } = await readSource(projectRoot, source);
  const { findings, checked } = await checkCitations(text, lookups);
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
