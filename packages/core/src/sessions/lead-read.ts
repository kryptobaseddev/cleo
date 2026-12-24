/**
 * The compact views a confirmed lead gets by default (T15671).
 *
 * It sits beside {@link isSessionHold}, not in the projector: `handoff.ts`
 * imports the projector, and only a lead read should load this module.
 *
 * @task T15671
 */
import { projectionFieldBytes } from '@cleocode/lafs/budgetEnforcement';
import { discloseProjection, hoistListWithheld, WITHHELD_KEY } from '../dispatch/mvi-projection.js';
import { isSessionHold } from './handoff.js';

type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Holds the shared rule skips to keep the lead board short, but a task view must
 * not lose: any form of the word hold ("Preserve cloud hold D11294", "Holding new
 * PRs"), STOP in capitals, and any clause that opens with stop. A false match only
 * costs bytes. Stop-gap, stop-loss and hold music are nouns.
 */
const looseHolds = [
  /\bSTOP\b/,
  /\b(?:hold(?:s|ing)?(?![\s-]+music\b)|held)\b/i,
  /(?:^|[.:;!?"\n])[^\p{L}]*stop(?![\p{L}\p{N}]|[\s-]+(?:gaps?|loss(?:es)?)\b)/iu,
];

/**
 * Any form of the word block, in any case and markup: "**Blocker:**",
 * "## Blockers", "> Blocked on", "is blocked by". An empty JSON `blockers`
 * list names none. A false match only costs bytes; a miss hides a blocker.
 */
const blocker = /(?<![a-z])block(?:ed|ers?|ing)(?![a-z])(?!"\s*:\s*(?:\[\s*\]|null|""))/i;

/**
 * Prohibitions: "Do not merge PR 77 until QA signs off", "DO NOT COMPLETE",
 * "No merge until green". The shared rule skips them because it also ranks the
 * lead board. Advice on how to read a fact ("do not infer") holds nothing.
 */
const prohibitions = [
  /\b(?:(?:do|must|should)\s+not|(?:do|must|should)n['’]t)\s+(?!(?:infer|interpret|attribute|count|treat|mistake|assume|call|prove|suggest|establish|cover|exist)\b)\p{L}/iu,
  /(?:^|[.:;!?\n])[^\p{L}\n]*(?:never|no|not)\s+(?:\p{L}+\s+)?(?:merg|start|complet|clos|ship|releas|publish|deploy|push|land|dispatch|delet|restart)(?:e|es|s|ing|ion|ions|ment)?\b/iu,
];

/** The stamp `cleo update --note` puts before a note. */
const noteStamp = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /;

/**
 * Whether a task note or criterion is known to state a hold or a blocker. False
 * proves nothing: a hold can be worded in ways no rule here knows. The shared
 * {@link isSessionHold} reads the note without its UTC stamp, which would
 * otherwise open the first sentence.
 *
 * @param note - One stored task note, stamp included, or one criterion.
 * @returns True when the lead view must keep the text verbatim.
 */
export function isLeadHoldNote(note: string): boolean {
  const text = note.replace(noteStamp, '');
  return (
    isSessionHold(text) || [...prohibitions, ...looseHolds, blocker].some((rule) => rule.test(text))
  );
}

/** Rows of an unbounded list a lead view prints whole: notes, ready tasks, plain criteria. */
const LEAD_ROWS = 5;

/** Characters of an older note's first line that a lead view lists. */
const FIRST_LINE_CHARS = 80;

/**
 * The newest {@link LEAD_ROWS} notes and every note known to state a hold, whole.
 * No rule recognises every hold ("no clearance to restart"), so each other note is
 * listed by its number and first line, never only counted, and the view says it is
 * partial. The number is the `--before-note` that reads the note.
 */
function leadNotes(notes: unknown, id: unknown, fullView: string): Row {
  if (!Array.isArray(notes)) return {};
  const whole = (note: unknown, index: number) =>
    index >= notes.length - LEAD_ROWS || isLeadHoldNote(String(note));
  const recentNotes = notes.filter(whole);
  const older = notes.flatMap((note, index) =>
    whole(note, index) ? [] : [{ number: index + 1, text: String(note) }],
  );
  const last = older.at(-1);
  if (!last) return { recentNotes };
  return {
    recentNotes,
    notesState: 'partial',
    olderNotes: {
      count: older.length,
      bytes: projectionFieldBytes(older.map(({ text }) => text)),
      read: id
        ? `cleo show ${id} --recent-notes ${Math.min(20, last.number)} --before-note ${last.number} --field /data/task/notePage`
        : fullView,
      firstLines: Object.fromEntries(
        older.map(({ number, text }) => {
          const line = text.replace(noteStamp, '').trimStart().split('\n', 1)[0] ?? '';
          const short = [...line].slice(0, FIRST_LINE_CHARS).join('');
          return [number, short === line ? line : `${short}…`];
        }),
      ),
    },
  };
}

/**
 * Every criterion {@link isLeadHoldNote} recognises as a hold, in full, plus the first
 * {@link LEAD_ROWS} others, keyed by alias; the rest as a count, their size
 * and the exact command that prints them.
 */
function leadCriteria(rows: readonly Row[], fullView: string): Row {
  let room = LEAD_ROWS;
  const kept = rows.filter((row) => isLeadHoldNote(String(row.text)) || room-- > 0);
  const omitted = rows.filter((row) => !kept.includes(row)).map((row) => row.text);
  return {
    acceptance: Object.fromEntries(kept.map((row) => [row.alias, row.text])),
    ...(omitted.length > 0 && {
      moreAcceptance: { count: omitted.length, bytes: projectionFieldBytes(omitted), fullView },
    }),
  };
}

/** The first {@link LEAD_ROWS} ready tasks, and the rest as a count, size and exact command. */
function leadWave(wave: unknown, fullView: string): Row {
  if (!Array.isArray(wave)) return { readyWave: wave };
  const rest = wave.slice(LEAD_ROWS);
  return {
    readyWave: wave.slice(0, LEAD_ROWS).map(withoutEmpty),
    ...(rest.length > 0 && {
      moreReady: { count: rest.length, bytes: projectionFieldBytes(rest), fullView },
    }),
  };
}

const PROSE_FIELDS = /(?:^|\/)(?:acceptance|description|notes)$/;

/**
 * Shorten a record's omission marker: name the withheld prose with its size and
 * sum every other field under `*`. Nothing is hidden: the sizes still add up.
 */
function shortenWithheld(record: Row): Row {
  const marker = record[WITHHELD_KEY];
  if (!isRecord(marker)) return record;
  const short: Record<string, number> = {};
  for (const [field, bytes] of Object.entries(marker)) {
    if (typeof bytes !== 'number' || bytes === 0) continue;
    const key = PROSE_FIELDS.test(field) ? field : field.replace(/[^/]+$/, '*');
    short[key] = (short[key] ?? 0) + bytes;
  }
  return { ...record, [WITHHELD_KEY]: short };
}

function diagnosticStatus(check: unknown) {
  return isRecord(check) ? discloseProjection(check, { status: check.status }) : check;
}

/**
 * Keep what routes a lead: id, title, status, priority, type, parent and where
 * the query matched. The match reason only explains its kind. A kind equal to the
 * page's search type and terms equal to its whole query repeat the page.
 */
function leadRow(row: Row, page: Row): Row {
  const { kind, scope, match, ...rest } = row;
  const { reason, ...found } = isRecord(match) ? match : {};
  const dropped = [kind, scope, reason];
  if (found.kind === page.searchType) {
    dropped.push(found.kind);
    delete found.kind;
  }
  if (Array.isArray(found.terms) && found.terms.join(' ') === page.query) {
    dropped.push(found.terms);
    delete found.terms;
  }
  const marker = isRecord(row[WITHHELD_KEY]) ? row[WITHHELD_KEY] : {};
  return {
    ...rest,
    ...(isRecord(match) && { match: found }),
    [WITHHELD_KEY]: {
      ...marker,
      '*': dropped.reduce<number>(
        (sum, value) => sum + (value === undefined ? 0 : projectionFieldBytes(value)),
        0,
      ),
    },
  };
}

/** Leave out the zero relation counts and the empty dependency lists; both mean none. */
function withoutEmpty(record: unknown): unknown {
  if (!isRecord(record)) return record;
  return Object.fromEntries(
    Object.entries(record).filter(
      ([, value]) => value !== 0 && !(Array.isArray(value) && value.length === 0),
    ),
  );
}

function leadShow(data: Row, shown: Row, fullView: string): Row {
  const task: Row = {
    ...shown,
    ...(shown.relationCounts !== undefined && {
      relationCounts: withoutEmpty(shown.relationCounts),
    }),
  };
  const view = isRecord(data.view) ? data.view : {};
  const { acRows, ...rest } = data;
  if (!Array.isArray(acRows) || !acRows.every(isRecord))
    return shortenWithheld({
      ...discloseProjection(data, {
        task: shortenWithheld(task),
        nextAction: view.nextAction,
        fullView,
      }),
    });
  // The criteria below are the same text and state their own omissions, so
  // neither copy counts as withheld.
  const { acceptance: _shown, ...marker } = isRecord(task[WITHHELD_KEY]) ? task[WITHHELD_KEY] : {};
  return shortenWithheld({
    ...discloseProjection(rest, {
      task: shortenWithheld({ ...task, [WITHHELD_KEY]: marker }),
      nextAction: view.nextAction,
      childRollup: view.childRollup,
      gatesStatus: view.gatesStatus,
      ...leadCriteria(acRows, fullView),
      fullView,
    }),
  });
}

/**
 * Summarize an already MVI-projected lead read. Keep omission sizes, routing
 * facts and diagnostic failures alongside the exact command for all details.
 *
 * @param data - The projected response data.
 * @param operation - The canonical `<domain>.<operation>` identifier.
 * @param fullView - The exact command that prints everything withheld.
 * @returns The compact view, or `data` when its shape is not recognised.
 */
export function compactLeadRead(data: unknown, operation: string, fullView: string): unknown {
  if (!isRecord(data)) return data;
  if (operation === 'tasks.find' || operation === 'tasks.list') {
    const path = operation === 'tasks.find' ? 'results' : 'tasks';
    const rows = data[path];
    if (!Array.isArray(rows) || !rows.every(isRecord)) return data;
    return {
      ...shortenWithheld(
        hoistListWithheld(
          data,
          path,
          rows.map((row) => leadRow(row, data)),
        ),
      ),
      fullView,
    };
  }
  if (operation === 'tasks.show' && isRecord(data.task)) return leadShow(data, data.task, fullView);
  if (operation === 'focus.show') {
    const { coverage, knowledgeHealth, blockers } = data;
    const health = isRecord(knowledgeHealth)
      ? discloseProjection(knowledgeHealth, {
          structure: diagnosticStatus(knowledgeHealth.structure),
          semantics: diagnosticStatus(knowledgeHealth.semantics),
          extraction: diagnosticStatus(knowledgeHealth.extraction),
          coverageRef: knowledgeHealth.coverageRef,
        })
      : knowledgeHealth;
    return discloseProjection(data, {
      coverage: diagnosticStatus(coverage),
      knowledgeHealth: health,
      blockers,
      ...leadWave(data.readyWave, fullView),
      ...leadNotes(data.recentNotes, isRecord(data.identity) && data.identity.id, fullView),
      _truncated: data._truncated,
      _truncatedFields: data._truncatedFields,
      fullView,
    });
  }
  if (operation === 'orchestrate.status' && Array.isArray(data.workers)) {
    const workers = data.workers.filter((w) => !isRecord(w) || !w.stoppedAt);
    return { ...data, workers, stoppedCount: data.workers.length - workers.length, fullView };
  }
  return data;
}
