/**
 * Views of knowledge for an agent, each with its exact way back (T16857).
 *
 *   view(files, {reader, history, at, ids?}) -> text
 *   back(text, query) -> the entries that the text shows, with every field that it shows
 *   leaves_out (optional): says what a view leaves out on purpose
 *
 * lines and prose are plain. codes and grouped are examples of dense views: marks with a
 * legend, and a heading for what several entries share. knowledge-check.mjs explains how back
 * is used. A record is named by scope, id and revision, and a proposal has change: "propose".
 */
import { canonical, encode, entryOf, readable, recordIn, resolve } from './knowledge-set.mjs';

export const recordsIn = (files) => files.map(recordIn).filter(Boolean);

/** One record as its file, if this reader may have it at this moment. */
export function readFiles(files, { id, scope, revision, reader, history = true, at }) {
  const records = recordsIn(files);
  const wanted = (record) => record.id === id && record.scope === scope;
  const now = resolve(records, { reader, history, at }).inForce.find(wanted);
  if (revision === undefined || !history) {
    return now && (revision ?? now.revision) === now.revision ? encode(now) : null;
  }
  const may = readable(records, reader);
  const old = records.find((record) => wanted(record) && record.revision === revision);
  return old && may(old) && Date.parse(old.recorded) <= Date.parse(at) ? encode(old) : null;
}

/** What a view has to show: the records in force and the open proposals. */
export function shownTo(records, { reader, history, at, ids }) {
  const { inForce, proposals } = resolve(records, { reader, history, at });
  const asked = (record) => !ids || ids.includes(entryOf(record));
  return { inForce: inForce.filter(asked), proposals: proposals.filter(asked) };
}
const viewWith = (show) => (files, query) => {
  const { inForce, proposals } = shownTo(recordsIn(files), query);
  return show(inForce, proposals);
};

const lines = {
  view: viewWith((inForce, proposals) =>
    [...inForce, ...proposals].map((record) => `${canonical(record)}\n`).join(''),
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
/** Cuts a text at every match of a head, and reads each part with its match. */
function partsOf(text, head, read) {
  const heads = [...text.matchAll(head)];
  return heads.map((match, index) =>
    read(
      match.groups,
      text.slice(match.index + match[0].length, heads[index + 1]?.index ?? text.length),
    ),
  );
}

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
const PROSE_HEAD = new RegExp(
  [
    `^## (?:${NOTICE})?(?<scope>project|global)/(?<id>[^\\s:]+): (?<title>[^\\n]*)\\n`,
    `\\((?<kind>\\w+), revision (?<revision>\\d+), (?<done>\\w+) by (?<author>[^\\n]+) on (?<recorded>\\S+)\\)\\n`,
    '(?:\\(Holds(?: from (?<valid_from>\\S+?))?(?: until (?<valid_until>\\S+?))?\\.\\)\\n)?\\n',
  ].join(''),
  'gm',
);
const PROSE_BODY =
  /^([\s\S]*?)\n\n(?:\[About the text above: [^\n]*\]\n\n)?((?:- \w+ (?:project|global)\/\S+\n)*)((?:- [^\n]*?: "[^\n]*"\n)*)\n$/;
const prose = {
  view: viewWith((inForce, proposals) => {
    const one = (record, label) => {
      const links = (record.links ?? []).map(({ type, ...to }) => `- ${type} ${entryOf(to)}\n`);
      const proofs = (record.evidence ?? []).map(
        ({ source, quote }) => `- ${source}: "${quote}"\n`,
      );
      const facts = `${record.kind}, revision ${record.revision}, ${DONE[record.change]} by ${record.author} on ${record.recorded}`;
      const from = record.valid_from ? ` from ${record.valid_from}` : '';
      const until = record.valid_until ? ` until ${record.valid_until}` : '';
      const holds = from || until ? `(Holds${from}${until}.)\n` : '';
      const content = record.body
        ? `${record.body.bytes} bytes that are no text`
        : (record.text ?? '(no text)');
      const title = `## ${label}${entryOf(record)}: ${record.title ?? '(no title)'}`;
      const notes = notesOn(record.text ?? '');
      return `${title}\n(${facts})\n${holds}\n${content}\n\n${notes}${links.join('')}${proofs.join('')}\n`;
    };
    return [
      ...inForce.map((record) => one(record, '')),
      ...proposals.map((record) => one(record, NOTICE)),
    ].join('');
  }),
  back: (text) =>
    partsOf(text, PROSE_HEAD, ({ done, title, revision, ...head }, rest) => {
      const [, content, links, proofs] = PROSE_BODY.exec(rest);
      const bytes = /^(\d+) bytes that are no text$/.exec(content)?.[1];
      return filled({
        ...head,
        revision: Number(revision),
        change: turned(DONE)[done],
        title: title === '(no title)' ? undefined : title,
        text: bytes || content === '(no text)' ? undefined : content,
        body: bytes && { bytes: Number(bytes) },
        links: [...links.matchAll(/^- (\w+) (\w+)\/(\S+)$/gm)].map(([, type, scope, id]) => ({
          type,
          scope,
          id,
        })),
        evidence: [...proofs.matchAll(/^- ([^\n]*?): "([^\n]*)"$/gm)].map(([, source, quote]) => ({
          source,
          quote,
        })),
      });
    }),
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
  const content = record.body ? `~${record.body.bytes}` : (record.text ?? '~');
  return `\n= ${record.title ?? '~'}\n${content}\n${links.join('')}${proofs.join('')}`;
};
const DENSE_BODY = /^([^\n]*)\n([\s\S]*?)\n((?:\+ \w+ \w+\/\S+\n)*)((?:\* [^\n]* "[^\n]*"\n)*)$/;
function readBody(rest, type = same, scope = same) {
  const [, title, content, links, proofs] = DENSE_BODY.exec(rest);
  const bytes = /^~(\d+)$/.exec(content)?.[1];
  return {
    title: title === '~' ? undefined : title,
    text: bytes || content === '~' ? undefined : content,
    body: bytes && { bytes: Number(bytes) },
    links: [...links.matchAll(/^\+ (\w+) (\w+)\/(\S+)$/gm)].map(([, by, where, id]) => ({
      type: type(by),
      scope: scope(where),
      id,
    })),
    evidence: [...proofs.matchAll(/^\* ([^\n]*?) "([^\n]*)"$/gm)].map(([, source, quote]) => ({
      source,
      quote,
    })),
  };
}
const HELD = '(?: >(?<valid_from>\\S+))?(?: <(?<valid_until>\\S+))?';

const CODES_HEAD = new RegExp(
  `^(?:PROPOSAL )?(?<scope>[gp])/(?<id>\\S+)@(?<revision>\\d+) (?<kind>[DFLPOTM])(?<change>[+~!^<?]) (?<author>[^\\n]+?) (?<recorded>\\d\\S+)${HELD}\\n= `,
  'gm',
);
const codes = {
  view: viewWith((inForce, proposals) => {
    const one = (record, label) => {
      const name = `${SCOPES[record.scope]}/${record.id}@${record.revision}`;
      const marks = KINDS[record.kind] + CHANGES[record.change];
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
    ].join('');
  }),
  back: (text) =>
    partsOf(text, CODES_HEAD, ({ scope, kind, change, revision, ...head }, rest) =>
      filled({
        ...head,
        scope: turned(SCOPES)[scope],
        kind: turned(KINDS)[kind],
        change: turned(CHANGES)[change],
        revision: Number(revision),
        ...readBody(
          rest,
          (type) => turned(LINKS)[type],
          (where) => turned(SCOPES)[where],
        ),
      }),
    ),
};

const GROUP = /^## (project|global) (\w+)$/;
const GROUPED_HEAD = new RegExp(
  `^(?:(?<heading>## (?:project|global) \\w+)\\n|PROPOSAL (?<scope>\\w+) (?<kind>\\w+) )?@(?<revision>\\d+) (?<change>[a-z]+) (?<author>[^\\n]+?) (?<minute>\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d)${HELD} (?<id>\\S+)\\n= `,
  'gm',
);
const grouped = {
  view: viewWith((inForce, proposals) => {
    const one = (record) =>
      `@${record.revision} ${record.change} ${record.author} ${record.recorded.slice(0, 16)}${held(record)} ${record.id}` +
      bodyOf(record);
    const groups = Map.groupBy(inForce, ({ scope, kind }) => `${scope} ${kind}`);
    return [
      ...[...groups].map(([name, group]) => `## ${name}\n${group.map(one).join('')}`),
      ...proposals.map((record) => `PROPOSAL ${record.scope} ${record.kind} ${one(record)}`),
    ].join('');
  }),
  back(text) {
    let [scope, kind] = [];
    return partsOf(text, GROUPED_HEAD, ({ heading, minute, revision, ...head }, rest) => {
      if (heading) [, scope, kind] = GROUP.exec(heading);
      return filled({
        ...head,
        scope: head.scope ?? scope,
        kind: head.kind ?? kind,
        revision: Number(revision),
        recorded: `${minute}:00Z`,
        ...readBody(rest),
      });
    });
  },
};

/** Views that go with any store. */
export const VIEWS = Object.fromEntries(
  Object.entries({ lines, prose, codes, grouped }).map(([name, view]) => [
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
  `${entryOf(record)}@${record.revision}${record.change === 'propose' ? ' proposed' : ''}`;

/**
 * Compares what a text gives back with what it has to show, field by field. Digests, the
 * audience and the base of a proposal are not compared.
 *
 * @returns {{values: number, same: number, left_out: number, wrong: object[]}} wrong: what is
 *   different, invented, doubled or shown although it must not be.
 */
export function compareBack(expected, got) {
  const wrong = [];
  const given = new Map();
  for (const record of got) {
    const name = nameOf(record);
    if (given.has(name)) wrong.push({ record: name, what: 'twice' });
    given.set(name, record);
  }
  let [values, equal, leftOut] = [0, 0, 0];
  for (const record of expected) {
    const name = nameOf(record);
    const other = given.get(name);
    const shown = other ? valuesOf(other) : {};
    given.delete(name);
    for (const [field, value] of Object.entries(valuesOf(record))) {
      if (value !== undefined) values += 1;
      if (value === shown[field]) equal += Number(value !== undefined);
      else if (shown[field] === undefined) leftOut += 1;
      else wrong.push({ record: name, what: field });
    }
  }
  for (const name of given.keys()) wrong.push({ record: name, what: 'not to be shown' });
  return { values, same: equal, left_out: leftOut, wrong };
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
          .replace(/\d+/g, (number) => (numbers.has(number) ? '#' : number))
      : line,
  );
}
