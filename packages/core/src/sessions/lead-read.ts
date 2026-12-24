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

/** Rows of an unbounded list a lead view prints whole: the newest notes, and plain criteria. */
const LEAD_ROWS = 5;

/** Ready tasks a lead `focus` prints. */
const LEAD_READY = 3;

/** Recognised holds a lead `focus` prints whole, newest first. */
const LEAD_HOLDS = 10;

/** Bytes the first lines of all other notes share, so a long history cannot grow the view. */
const FIRST_LINES_BYTES = 8500;

/** One note's first line without its stamp, cut to `chars`. */
function firstLine(note: string, chars: number): string {
  const line = note.replace(noteStamp, '').trimStart().split('\n', 1)[0] ?? '';
  const short = [...line].slice(0, chars).join('');
  return short === line ? line : `${short}…`;
}

/**
 * The newest {@link LEAD_ROWS} notes and the newest {@link LEAD_HOLDS} recognised
 * holds, whole. Every other note is listed by number and first line, a hold marked
 * `[hold]`. No rule recognises every hold ("no clearance to restart"), so the rest
 * are counted as unclassified, never as holding nothing. When the list would take
 * more room than the notes, the notes are printed instead.
 */
function leadNotes(notes: unknown, id: unknown): Row {
  if (!Array.isArray(notes)) return {};
  const rows = notes.map((note, index) => {
    const text = String(note);
    return { number: index + 1, text, hold: isLeadHoldNote(text) };
  });
  const holds = rows.filter(({ hold }) => hold);
  const whole = new Set([...rows.slice(-LEAD_ROWS), ...holds.slice(-LEAD_HOLDS)]);
  const listed = rows.filter((row) => !whole.has(row));
  const last = listed.at(-1);
  if (!last || !id) return { recentNotes: notes };
  // A row also spends about 14 bytes on its number, quotes and marks.
  const room = Math.floor(FIRST_LINES_BYTES / listed.length) - 14;
  const chars = Math.max(20, Math.min(80, room));
  const listedHolds = listed.filter(({ hold }) => hold).length;
  const page = `--recent-notes ${Math.min(20, last.number)} --before-note ${last.number}`;
  const view = {
    recentNotes: rows.filter((row) => whole.has(row)).map(({ text }) => text),
    notesState: 'partial',
    olderNotes: {
      holds: { whole: holds.length - listedHolds, listed: listedHolds },
      unclassified: {
        whole: whole.size - (holds.length - listedHolds),
        listed: listed.length - listedHolds,
      },
      readHolds: `cleo show ${id} --holds --field /data/task/notePage`,
      read: `cleo show ${id} ${page} --field /data/task/notePage`,
      firstLines: Object.fromEntries(
        listed.map(({ number, text, hold }) => [
          number,
          (hold ? '[hold] ' : '') + firstLine(text, chars),
        ]),
      ),
    },
  };
  return projectionFieldBytes(view) < projectionFieldBytes({ recentNotes: notes })
    ? view
    : { recentNotes: notes };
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

/** The first {@link LEAD_READY} ready tasks, and the rest as a count and size. */
function leadWave(wave: unknown): Row {
  if (!Array.isArray(wave)) return { readyWave: wave };
  const rest = wave.slice(LEAD_READY);
  return {
    readyWave: wave.slice(0, LEAD_READY).map(withoutEmpty),
    ...(rest.length > 0 && {
      moreReady: { count: rest.length, bytes: projectionFieldBytes(rest) },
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
  return isRecord(check)
    ? shortenWithheld({ ...discloseProjection(check, { status: check.status }) })
    : check;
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
      ...leadWave(data.readyWave),
      ...leadNotes(data.recentNotes, isRecord(data.identity) && data.identity.id),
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
