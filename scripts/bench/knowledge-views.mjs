/**
 * Views of knowledge for an agent, each with its exact way back (T16857).
 *
 *   view(files, {reader, history, at, ids?, aliases?, denied?}) -> text
 *   back(text, query) -> the entries that the text shows, with every field that it shows
 *   leaves_out (optional): says what a view leaves out on purpose
 *   recover(text, get) -> entries (optional): all that the text shows, whole, with the help of
 *            the store. get(ref) gives the file of "scope/id" or "scope/id@revision" as this
 *            reader may see it now, or null. It must refuse when the text or the store changed
 *
 * ids is what was chosen, earlier: names of entries ("scope/id"), of one revision
 * ("scope/id@revision", for a reader with history only) or second names, which
 * aliases = {"second name": "scope/id"} leads to an entry. denied lists the entries whose right
 * was taken away between the choice and this call. For them the text is the same, byte for
 * byte, as if they had never been there. resolve() of knowledge-set.mjs knows denied, and
 * shownTo() knows all three.
 *
 * A link is shown only when its target is in all that this reader may see at this moment, before
 * ids choose from it, and with history also what is no longer in force. Any other link is absent
 * without a trace. resolve() does that.
 *
 * A text that holds lines like those of the view itself stands between two fences, longer than
 * any in it, so that nobody takes its lines for an entry or a source.
 *
 * lines and prose are plain. codes and grouped are examples of dense views: marks with a
 * legend, and a heading for what several entries share. brief gives names, titles and texts, and
 * recovers the rest. knowledge-check.mjs explains how back
 * is used. A record is named by scope, id and revision, and a proposal has change: "propose".
 * Without history there is neither revision nor change: resolve() takes them away. A revision
 * that was asked for and is not in force has in_force: false, and a text must say so.
 */
import {
  canonical,
  encode,
  entryOf,
  keyOf,
  readable,
  recordIn,
  resolve,
  sha256,
} from './knowledge-set.mjs';

export const recordsIn = (files) => files.map(recordIn).filter(Boolean);

/**
 * One record as a file, if this reader may have it at this moment. It differs from the stored
 * file when that has links which this reader may not follow.
 */
export function readFiles(files, { id, scope, revision, reader, history = true, at, denied }) {
  const records = recordsIn(files);
  const wanted = (record) => record.id === id && record.scope === scope;
  const { inForce, asSeen } = resolve(records, { reader, history, at, denied });
  const now = inForce.find(wanted);
  if (revision === undefined) return now ? encode(now) : null;
  // Who may not know of a past cannot ask for a revision, and learns nothing by trying.
  if (!history) return null;
  const may = readable(records, reader, denied);
  const old = records.find((record) => wanted(record) && record.revision === revision);
  const isThere = old && may(old) && Date.parse(old.recorded) <= Date.parse(at);
  return isThere ? encode(asSeen(old)) : null;
}

/** By moment and name, because the order of a store can depend on records that are hidden. */
const inOrder = (records) =>
  records.toSorted(
    (a, b) => Date.parse(a.recorded) - Date.parse(b.recorded) || (keyOf(a) < keyOf(b) ? -1 : 1),
  );
/**
 * What a view has to show: the records in force and the open proposals, and those old revisions
 * that ids name one by one. keys gives for each record "scope/id@revision", under which files
 * beside the set are kept, such as phrasings. A reader without history is not shown that name, so
 * it must not stand in a text.
 */
export function shownTo(records, { ids, aliases = {}, ...query }) {
  const { inForce, proposals, old, stored } = resolve(records, query);
  const names = ids?.map((name) => aliases[name] ?? name);
  const one = (record) => record.revision !== undefined && names?.includes(keyOf(record));
  const asked = (record) => !names || names.includes(entryOf(record)) || one(record);
  const shown = {
    inForce: inOrder(inForce.filter(asked)),
    proposals: inOrder(proposals.filter(asked)),
    old: inOrder(old.filter(one)).map((record) => ({ ...record, in_force: false })),
  };
  const keys = new Map([
    ...inForce.map((record, index) => [record, keyOf(stored[index])]),
    ...[...shown.proposals, ...shown.old].map((record) => [record, keyOf(record)]),
  ]);
  return { ...shown, keys };
}
const viewWith = (show) => (files, query) => {
  const { inForce, proposals, old } = shownTo(recordsIn(files), query);
  return show(inForce, proposals, old);
};

const lines = {
  view: viewWith((inForce, proposals, old) =>
    [...inForce, ...proposals, ...old].map((record) => `${canonical(record)}\n`).join(''),
  ),
  back: (text) =>
    text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
};

const turned = (table) => Object.fromEntries(Object.entries(table).map(([a, b]) => [b, a]));
/** A record without the fields that are undefined or an empty list. */
const filled = (record) =>
  Object.fromEntries(
    Object.entries(record).filter(
      ([, value]) => (value !== undefined && value?.length !== 0) || value === '',
    ),
  );
const numberOf = (digits) => (digits ? Number(digits) : undefined);
/** Lines that a view could have written itself, after any line break that there is. */
const LOOKALIKE =
  /(?:^|[\n\r\u0085\u2028\u2029])(?:## |[-+*] .*[/"]|[gp]\/\S+ [DFLPOTM]|PROPOSAL |OLD |@\d* |= |\((?:Holds|no text|\w+, (?:revision|by) )|\[About |\x60{3}|~\d*$|\d+ bytes that are no text$)/;
/** A text, between fences when it could be taken for something else. */
function framed(text) {
  if (!LOOKALIKE.test(text)) return text;
  const longest = Math.max(2, ...(text.match(/\x60+/g) ?? []).map((run) => run.length));
  const fence = '\x60'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}
/**
 * Cuts a text into entries: a head, a text that may be framed, and what body finds after it.
 * Within a frame no head is looked for.
 */
function partsOf(text, head, body, { missing, bytes }, read) {
  const parts = [];
  head.lastIndex = 0;
  for (let match = head.exec(text); match; ) {
    let from = head.lastIndex;
    let inside;
    const open = /^\x60{3,}\n/.exec(text.slice(from, text.indexOf('\n', from) + 1))?.[0];
    if (open) {
      const end = text.indexOf(`\n${open}`, from + open.length);
      inside = text.slice(from + open.length, end);
      from = end + open.length;
      head.lastIndex = from;
    }
    const next = head.exec(text);
    const [, content, links, proofs] = body.exec(text.slice(from, next?.index ?? text.length));
    const size = inside === undefined && bytes.exec(content)?.[1];
    const isMissing = size || (inside === undefined && content === missing);
    const { title, ...rest } = match.groups;
    parts.push(
      read(
        {
          ...rest,
          title: title === missing.replace('text', 'title') ? undefined : title,
          text: isMissing ? undefined : (inside ?? content),
          body: size ? { bytes: Number(size) } : undefined,
        },
        links,
        proofs,
      ),
    );
    match = next;
  }
  return parts;
}
/** What a pattern with two or three groups finds in whole lines. */
const inLines = (text, pattern, names) =>
  [...text.matchAll(new RegExp(`(?<![^\\n])${pattern}(?=\\n)`, 'g'))].map(([, ...values]) =>
    Object.fromEntries(names.map((name, index) => [name, values[index]])),
  );

// --- prose
const DONE = {
  create: 'created',
  revise: 'revised',
  correct: 'corrected',
  restore: 'restored',
  undo: 'undo',
  propose: 'proposed',
};
const BREAKS = { '\n': 'LF', '\r\n': 'CR LF', '\r': 'CR' };
/** Says what the eye cannot see of a text: how its lines end, and whether the last one does. */
function notesOn(text) {
  const notes = text.startsWith('\ufeff') ? ['It starts with a byte order mark.'] : [];
  const names = (text.match(/\r\n|\n|\r/g) ?? []).map((one) => BREAKS[one]);
  if (names.length > 0) {
    const kinds = new Set(names);
    if (kinds.size > 1) notes.push(`Its line breaks are, in order: ${names.join(', ')}.`);
    else if (!kinds.has('LF')) notes.push(`Each of its line breaks is ${names[0]}.`);
    const closed = /[\r\n]$/.test(text);
    notes.push(
      closed ? 'A line break follows its last line.' : 'No line break follows its last line.',
    );
  }
  return notes.length > 0 ? `[About the text above: ${notes.join(' ')}]\n\n` : '';
}
const NOTICE = 'OPEN PROPOSAL, not in force: ';
const OLD = 'OTHER REVISION, not in force: ';
const PROSE_HEAD = new RegExp(
  [
    `(?<![^\\n])## (?:${NOTICE}|(?<old>${OLD}))?(?<scope>project|global)/(?<id>[^\\s:]+): (?<title>[^\\n]*)\\n`,
    `\\((?<kind>\\w+), (?:revision (?<revision>\\d+), (?<done>\\w+) )?by (?<author>[^\\n]+) on (?<recorded>\\S+)\\)\\n`,
    '(?:\\(Holds(?: from (?<valid_from>\\S+?))?(?: until (?<valid_until>\\S+?))?\\.\\)\\n)?\\n',
  ].join(''),
  'g',
);
const PROSE_BODY =
  /^([\s\S]*?)\n\n(?:\[About the text above: [^\n]*\]\n\n)?((?:- \w+ (?:project|global)\/\S+\n)*)((?:- [^\n]*?: "[^\n]*"\n)*)\n$/;
const prose = {
  view: viewWith((inForce, proposals, old) => {
    const one = (record, label) => {
      const links = (record.links ?? []).map(({ type, ...to }) => `- ${type} ${entryOf(to)}\n`);
      const proofs = (record.evidence ?? []).map(
        ({ source, quote }) => `- ${source}: "${quote}"\n`,
      );
      const done = record.revision && `revision ${record.revision}, ${DONE[record.change]} `;
      const facts = `${record.kind}, ${done ?? ''}by ${record.author} on ${record.recorded}`;
      const from = record.valid_from ? ` from ${record.valid_from}` : '';
      const until = record.valid_until ? ` until ${record.valid_until}` : '';
      const holds = from || until ? `(Holds${from}${until}.)\n` : '';
      const content = record.body
        ? `${record.body.bytes} bytes that are no text`
        : record.text === undefined
          ? '(no text)'
          : framed(record.text);
      const title = `## ${label}${entryOf(record)}: ${record.title ?? '(no title)'}`;
      const notes = notesOn(record.text ?? '');
      return `${title}\n(${facts})\n${holds}\n${content}\n\n${notes}${links.join('')}${proofs.join('')}\n`;
    };
    return [
      ...inForce.map((record) => one(record, '')),
      ...proposals.map((record) => one(record, NOTICE)),
      ...old.map((record) => one(record, OLD)),
    ].join('');
  }),
  back: (text) =>
    partsOf(
      text,
      PROSE_HEAD,
      PROSE_BODY,
      { missing: '(no text)', bytes: /^(\d+) bytes that are no text$/ },
      ({ old, done, revision, ...rest }, links, proofs) =>
        filled({
          ...rest,
          in_force: old && false,
          revision: numberOf(revision),
          change: turned(DONE)[done],
          links: inLines(links, '- (\\w+) (\\w+)/(\\S+)', ['type', 'scope', 'id']),
          evidence: inLines(proofs, '- ([^\\n]*?): "([^\\n]*)"', ['source', 'quote']),
        }),
    ),
};

// --- dense views: a head line, "= title", the text, "+" for links and "*" for proofs
const KINDS = {
  decision: 'D',
  fact: 'F',
  lesson: 'L',
  procedure: 'P',
  observation: 'O',
  pattern: 'T',
  document: 'M',
};
const CHANGES = { create: '+', revise: '~', correct: '!', restore: '^', undo: '<', propose: '?' };
const LINKS = { supports: 's', contradicts: 'x', supersedes: 'r', applies_to: 'a', cites: 'c' };
const SCOPES = { global: 'g', project: 'p' };
const LEGEND =
  'Marks: g global, p project; D decision F fact L lesson P procedure O observation T pattern M document; + create ~ revise ! correct ^ restore < undo ? propose; s supports x contradicts r supersedes a applies_to c cites\n';
const same = (value) => value;
const held = ({ valid_from: from, valid_until: until }) =>
  (from ? ` >${from}` : '') + (until ? ` <${until}` : '');
const bodyOf = (record, type = same, scope = same) => {
  const links = (record.links ?? []).map(
    (to) => `+ ${type(to.type)} ${scope(to.scope)}/${to.id}\n`,
  );
  const proofs = (record.evidence ?? []).map(({ source, quote }) => `* ${source} "${quote}"\n`);
  const content = record.body
    ? `~${record.body.bytes}`
    : record.text === undefined
      ? '~'
      : framed(record.text);
  return `\n= ${record.title ?? '~'}\n${content}\n${links.join('')}${proofs.join('')}`;
};
const DENSE_BODY = /^([\s\S]*?)\n((?:\+ \w+ \w+\/\S+\n)*)((?:\* [^\n]* "[^\n]*"\n)*)$/;
const DENSE = { missing: '~', bytes: /^~(\d+)$/ };
const linksIn = (links) => inLines(links, '\\+ (\\w+) (\\w+)/(\\S+)', ['type', 'scope', 'id']);
const proofsIn = (proofs) => inLines(proofs, '\\* ([^\\n]*?) "([^\\n]*)"', ['source', 'quote']);
const TITLE = '\\n= (?<title>[^\\n]*)\\n';
const HELD = '(?: >(?<valid_from>\\S+))?(?: <(?<valid_until>\\S+))?';

const CODES_HEAD = new RegExp(
  `(?<![^\\n])(?:PROPOSAL |(?<old>OLD ))?(?<scope>[gp])/(?<id>[^\\s@]+)(?:@(?<revision>\\d+))? (?<kind>[DFLPOTM])(?<change>[+~!^<?])? (?<author>[^\\n]+?) (?<recorded>\\d\\S+)${HELD}${TITLE}`,
  'g',
);
const codes = {
  view: viewWith((inForce, proposals, old) => {
    const one = (record, label) => {
      const revision = record.revision ? `@${record.revision}` : '';
      const name = `${SCOPES[record.scope]}/${record.id}${revision}`;
      const marks = KINDS[record.kind] + (CHANGES[record.change] ?? '');
      const head = `${label}${name} ${marks} ${record.author} ${record.recorded}${held(record)}`;
      return (
        head +
        bodyOf(
          record,
          (type) => LINKS[type],
          (scope) => SCOPES[scope],
        )
      );
    };
    return [
      LEGEND,
      ...inForce.map((record) => one(record, '')),
      ...proposals.map((record) => one(record, 'PROPOSAL ')),
      ...old.map((record) => one(record, 'OLD ')),
    ].join('');
  }),
  back: (text) =>
    partsOf(text, CODES_HEAD, DENSE_BODY, DENSE, ({ old, ...head }, links, proofs) =>
      filled({
        ...head,
        in_force: old && false,
        scope: turned(SCOPES)[head.scope],
        kind: turned(KINDS)[head.kind],
        change: turned(CHANGES)[head.change],
        revision: numberOf(head.revision),
        links: linksIn(links).map(({ type, scope, id }) => ({
          type: turned(LINKS)[type],
          scope: turned(SCOPES)[scope],
          id,
        })),
        evidence: proofsIn(proofs),
      }),
    ),
};

// --- exact with the store: names, titles and texts, and the rest is fetched
const refOf = (record) =>
  record.in_force === false || record.change === 'propose' ? keyOf(record) : entryOf(record);
/** The first line names the state of all that is shown, and of nothing that is not. */
function writeBrief(records) {
  const state = sha256(records.map(encode).map(sha256).join());
  const lines = records.map((record) => {
    const { scope, id, revision, change, in_force, title, text } = record;
    const proposed = change === 'propose' ? { change } : {};
    return { scope, id, revision, ...proposed, in_force, title, text };
  });
  return [{ state }, ...lines].map((line) => `${JSON.stringify(line)}\n`).join('');
}
const brief = {
  leaves_out: 'kinds, changes, moments, authors, links, proofs and sizes, which recover fetches',
  view: viewWith((inForce, proposals, old) => writeBrief([...inForce, ...proposals, ...old])),
  back: (text) => lines.back(text).slice(1),
  /** Fetches what the text names and writes it again: any difference shows. */
  async recover(text, get) {
    const records = [];
    for (const named of brief.back(text)) {
      const file = await get(refOf(named));
      if (file === null) throw new Error('an entry of this text is not available');
      records.push({ ...recordIn(file), ...(named.in_force === false && { in_force: false }) });
    }
    if (writeBrief(records) !== text) throw new Error('this text is not what the store holds');
    return records.map(({ in_force: _, ...record }) => record);
  },
};

const GROUP = /^## (project|global) (\w+)$/;
const GROUPED_HEAD = new RegExp(
  `(?<![^\\n])(?:(?<heading>## (?:project|global) \\w+)\\n|(?:PROPOSAL|(?<old>OLD)) (?<scope>\\w+) (?<kind>\\w+) )?@(?<revision>\\d*) (?:(?<change>${Object.keys(CHANGES).join('|')}) )?(?<author>[^\\n]+?) (?<minute>\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d)${HELD} (?<id>\\S+)${TITLE}`,
  'g',
);
const grouped = {
  view: viewWith((inForce, proposals, old) => {
    const one = (record) =>
      `@${record.revision ? `${record.revision} ${record.change}` : ''} ${record.author} ${record.recorded.slice(0, 16)}${held(record)} ${record.id}` +
      bodyOf(record);
    const groups = Map.groupBy(inForce, ({ scope, kind }) => `${scope} ${kind}`);
    return [
      ...[...groups].map(([name, group]) => `## ${name}\n${group.map(one).join('')}`),
      ...proposals.map((record) => `PROPOSAL ${record.scope} ${record.kind} ${one(record)}`),
      ...old.map((record) => `OLD ${record.scope} ${record.kind} ${one(record)}`),
    ].join('');
  }),
  back(text) {
    let [scope, kind] = [];
    return partsOf(text, GROUPED_HEAD, DENSE_BODY, DENSE, (found, links, proofs) => {
      const { old, heading, minute, revision, ...head } = found;
      if (heading) [, scope, kind] = GROUP.exec(heading);
      return filled({
        ...head,
        scope: head.scope ?? scope,
        kind: head.kind ?? kind,
        in_force: old && false,
        revision: numberOf(revision),
        recorded: `${minute}:00Z`,
        links: linksIn(links),
        evidence: proofsIn(proofs),
      });
    });
  },
};

/** Views that go with any store. */
export const VIEWS = Object.fromEntries(
  Object.entries({ lines, prose, codes, grouped, brief }).map(([name, view]) => [
    name,
    { ...view, read: readFiles },
  ]),
);

/** The fields that are compared. Moments count as moments, and an empty list as no list. */
function valuesOf(record) {
  const time = (value) => value && Date.parse(value);
  const list = (items, keep) => (items?.length ? canonical(items.map(keep)) : undefined);
  return {
    kind: record.kind,
    change: record.change,
    recorded: time(record.recorded),
    valid_from: time(record.valid_from),
    valid_until: time(record.valid_until),
    author: record.author,
    title: record.title,
    text: record.text,
    links: list(record.links, ({ type, scope, id }) => ({ type, scope, id })),
    evidence: list(record.evidence, ({ source, quote }) => ({ source, quote })),
    bytes: record.body?.bytes,
  };
}
const nameOf = (record) =>
  entryOf(record) +
  (record.revision === undefined ? '' : `@${record.revision}`) +
  (record.change === 'propose' ? ' proposed' : '') +
  (record.in_force === false ? ' not in force' : '');

/**
 * Compares what a text gives back with what it has to show, field by field. Digests, the
 * audience and the base of a proposal are not compared.
 *
 * @returns {{values: number, same: number, left_out: number, entries: number,
 *   texts_left_out: number, wrong: object[]}} wrong: what is different, invented, doubled or
 *   shown although it must not be. texts_left_out: entries whose text is not there.
 */
export function compareBack(expected, got) {
  const wrong = [];
  const given = new Map();
  for (const record of got) {
    const name = nameOf(record);
    if (given.has(name)) wrong.push({ record: name, what: 'twice' });
    given.set(name, record);
  }
  let [values, equal, leftOut, textsLeftOut] = [0, 0, 0, 0];
  for (const record of expected) {
    const name = nameOf(record);
    const other = given.get(name);
    const shown = other ? valuesOf(other) : {};
    given.delete(name);
    if (record.text !== undefined && shown.text === undefined) textsLeftOut += 1;
    for (const [field, value] of Object.entries(valuesOf(record))) {
      if (value !== undefined) values += 1;
      if (value === shown[field]) equal += Number(value !== undefined);
      else if (shown[field] === undefined) leftOut += 1;
      else wrong.push({ record: name, what: field });
    }
  }
  for (const name of given.keys()) wrong.push({ record: name, what: 'not to be shown' });
  const counts = { entries: expected.length, texts_left_out: textsLeftOut };
  return { values, same: equal, left_out: leftOut, ...counts, wrong };
}

/**
 * What a text says besides the values of its records: legend, headings, labels and sentences.
 * … stands for values. Beside values, # stands for a number, a moment, a scope, a kind, a change
 * or a type of a link.
 */
export function fixedLines(text, records) {
  let rest = text;
  const values = records.flatMap((record) => [
    record.text,
    record.title,
    record.author,
    record.id,
    ...(record.links ?? []).map(({ id }) => id),
    ...(record.evidence ?? []).flatMap(({ source, quote, sha256 }) => [source, quote, sha256]),
  ]);
  const forms = new Set(
    values
      .filter((value) => value?.trim().length > 2)
      .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]),
  );
  for (const value of [...forms].sort((a, b) => b.length - a.length))
    rest = rest.replaceAll(value, '…');
  const numbers = new Set(
    records.flatMap(({ revision, body }) => [String(revision), String(body?.bytes)]),
  );
  const names = new RegExp(
    `\\b(?:${[SCOPES, KINDS, CHANGES, LINKS].flatMap(Object.keys).join('|')})\\b`,
    'g',
  );
  return rest.split('\n').map((line) =>
    line.includes('…')
      ? line
          .replace(/\d{4}-\d\d-\d\dT[\d:]+(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?/g, '#')
          .replace(names, '#')
          .replace(/(\{[^{}]*\})(?:,\1)+/g, '$1,…')
          .replace(/\d+/g, (number) => (numbers.has(number) ? '#' : number))
      : line,
  );
}
