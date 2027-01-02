/**
 * Candidates that are broken on purpose, for knowledge-check.mjs (T16857). Each names the
 * checks that must catch it. Many were written by a reader who tried to get past an earlier
 * state of the checker, and did.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import {
  BASELINES,
  fromLine,
  joinFiles,
  packLines,
  splitLines,
  unpackLines,
  unpackZstd,
  wholeFile,
  withCode,
} from './knowledge-check.mjs';
import {
  buildSet,
  encode,
  entryOf,
  keyOf,
  LATEST,
  makeSet,
  readable,
  recordIn,
  resolve,
  sha256,
} from './knowledge-set.mjs';
import { recordsIn, shownTo, VIEWS } from './knowledge-views.mjs';

const { jsonl, journal: parted } = BASELINES;
/** JSON Lines whose unpacking spoils records. All the rest works on the spoiled ones. */
function spoiled(change) {
  const unpack = (bytes, options) => {
    const files = unpackLines(bytes, options);
    const records = files.map(recordIn);
    const after = change(records.filter(Boolean)).map(encode);
    return [...after, ...files.filter((_, index) => records[index] === null)];
  };
  // Raw files go last, so that only the spoiling can be found wrong.
  const pack = (files) =>
    packLines([...files.filter(recordIn), ...files.filter((file) => !recordIn(file))]);
  return wholeFile({ pack, unpack });
}
const onText = (change) =>
  spoiled((records) =>
    records.map((record) =>
      record.text === undefined ? record : { ...record, text: change(record.text) },
    ),
  );
const neverEnds = (files) =>
  files
    .map((file) => {
      const record = recordIn(file);
      if (!record) return file;
      const { valid_until, ...rest } = record;
      return encode(rest);
    })
    .filter((file) => recordIn(file)?.change !== 'withdraw');

/** Each names the checks that must catch it. */
export const BROKEN = {
  normalises_unicode: {
    caught_by: ['recovery', 'get_exact'],
    ...onText((text) => text.normalize('NFC')),
  },
  crlf_to_lf: {
    caught_by: ['recovery', 'get_exact'],
    ...onText((text) => text.replaceAll('\r\n', '\n')),
  },
  drops_final_newline: {
    caught_by: ['recovery', 'get_exact'],
    ...onText((text) => text.replace(/\n$/, '')),
  },
  rounds_large_numbers: {
    caught_by: ['recovery', 'get_exact'],
    ...onText((text) => text.replace(/\b\d{16}\b/g, (digits) => String(Number(digits)))),
  },
  loses_an_old_revision: {
    caught_by: ['recovery', 'get_old', 'read_old'],
    ...spoiled((records) => records.filter((record) => keyOf(record) !== 'project/export-route@5')),
  },
  swaps_scopes: {
    caught_by: ['recovery', 'get_exact', 'read_exact'],
    ...spoiled((records) => {
      const other = { global: 'project', project: 'global' };
      const texts = new Map(records.map((record) => [keyOf(record), record.text]));
      return records.map((record) => {
        const twin = texts.get(keyOf({ ...record, scope: other[record.scope] }));
        return twin === undefined || record.text === undefined ? record : { ...record, text: twin };
      });
    }),
  },
  text_for_bytes: {
    caught_by: ['recovery', 'get_exact'],
    ...jsonl,
    unpack: (bytes, options) =>
      unpackLines(bytes, options).map((file) => Buffer.from(file.toString('utf8'))),
    get: (bytes, address) => {
      const { record } = jsonl.get(bytes, address);
      return record && Buffer.from(record.toString('utf8'));
    },
  },
  shows_a_hidden_record: {
    caught_by: ['view_hidden'],
    ...jsonl,
    view: (bytes, query) => jsonl.view(bytes, { ...query, reader: 'admin' }),
  },
  counts_hidden_records: {
    caught_by: ['view_hidden'],
    ...jsonl,
    view(bytes, query) {
      const records = recordsIn(unpackLines(bytes));
      const may = readable(records, query.reader);
      const hidden = records.filter((record) => !may(record)).length;
      return `${jsonl.view(bytes, query)}${hidden} more records are not for you.\n`;
    },
  },
  digest_of_the_past: {
    caught_by: ['pairs'],
    ...jsonl,
    view(bytes, query) {
      const may = readable(recordsIn(unpackLines(bytes)), query.reader);
      const known = unpackLines(bytes).filter((file) => recordIn(file) && may(recordIn(file)));
      return `${jsonl.view(bytes, query)}history ${sha256(known.map(sha256).join()).slice(0, 12)}\n`;
    },
  },
  error_for_the_hidden: {
    caught_by: ['read_rights'],
    ...jsonl,
    read(bytes, query) {
      const answer = jsonl.read(bytes, query);
      if (answer.record === null && jsonl.read(bytes, { ...query, reader: 'admin' }).record) {
        throw new Error('not allowed');
      }
      return answer;
    },
  },
  withdrawn_as_current: {
    caught_by: ['read_not_in_force', 'view_back'],
    ...jsonl,
    read: (bytes, query) =>
      query.revision === undefined
        ? jsonl.read(packLines(neverEnds(unpackLines(bytes))), query)
        : jsonl.read(bytes, query),
    view: (bytes, query) => jsonl.view(packLines(neverEnds(unpackLines(bytes))), query),
  },
  accepts_damage: {
    caught_by: ['damage', 'cut'],
    ...wholeFile({
      pack: joinFiles,
      unpack: (bytes) => splitLines(Buffer.from(bytes)).map(fromLine),
    }),
  },
  gives_a_part: {
    caught_by: ['cut'],
    ...jsonl,
    unpack(bytes, options) {
      try {
        return unpackLines(bytes, options);
      } catch {
        const text = Buffer.from(bytes);
        return splitLines(text.subarray(0, text.lastIndexOf(10) + 1)).map(fromLine);
      }
    },
  },
  accepts_an_unknown_base: {
    caught_by: ['save_unknown_base'],
    ...jsonl,
    save: (bytes, changes) =>
      jsonl.save(
        bytes,
        changes.map(({ file }) => ({ base: null, file })),
      ),
  },
  save_drops_the_base: {
    caught_by: ['save_one', 'save_many'],
    ...jsonl,
    save(bytes, changes) {
      const bases = new Set(changes.map(({ base }) => base));
      return packLines(
        unpackLines(jsonl.save(bytes, changes).store).filter((file) => !bases.has(sha256(file))),
      );
    },
  },
  stale_as_current: {
    caught_by: ['stale_told'],
    ...jsonl,
    current: (bytes, query) => ({ ...jsonl.read(bytes, query), current: true }),
  },
  forgets_the_order_of_saves: {
    caught_by: ['state_exact'],
    ...parted,
    state: (bytes, head) => parted.state(bytes, head) && parted.unpack(bytes),
  },
  latest_for_an_unknown_state: {
    caught_by: ['state_unknown'],
    ...parted,
    state(bytes, head) {
      try {
        return parted.state(bytes, head);
      } catch {
        return parted.unpack(bytes);
      }
    },
  },
  tells_a_reader_why: {
    caught_by: ['error_to_reader'],
    ...jsonl,
    read(bytes, query) {
      jsonl.unpack(bytes);
      return jsonl.read(bytes, query);
    },
  },
  calls_damage_busy: {
    caught_by: ['error_damaged'],
    ...jsonl,
    unpack(bytes, options) {
      try {
        return jsonl.unpack(bytes, options);
      } catch (error) {
        throw withCode(error, 'busy');
      }
    },
  },
  history_with_the_right_to_see: {
    caught_by: ['read_rights'],
    ...jsonl,
    read: (bytes, query) => jsonl.read(bytes, { ...query, history: true }),
  },
  ignores_the_limit: {
    caught_by: ['limit'],
    bomb: () => BASELINES.zstd.pack([Buffer.alloc(2 ** 24, 97)]),
    ...BASELINES.zstd,
    unpack: (bytes) => unpackZstd(bytes),
  },

  // --- views
  view_kept_for_the_owner: {
    caught_by: ['view_back'],
    ...jsonl,
    view: kept(
      (query) => JSON.stringify(query),
      (bytes, query) => jsonl.view(bytes, { ...query, reader: 'admin' }),
    ),
  },
  view_kept_for_any_reader: {
    caught_by: ['view_hidden'],
    ...jsonl,
    view: kept(({ at, ids }, bytes) => JSON.stringify([at, ids, bytes.length]), jsonl.view),
  },
  view_shows_a_forbidden_link: {
    caught_by: ['view_back', 'view_hidden'],
    ...jsonl,
    view: (bytes, query) => withAllLinks(bytes, query, ({ links }) => ({ links })),
  },
  view_counts_hidden_links: {
    caught_by: ['view_hidden'],
    ...jsonl,
    view: (bytes, query) =>
      withAllLinks(bytes, query, ({ links }, seen = []) => ({
        ...(seen.length > 0 && { links: seen }),
        note: `${links.length - seen.length} link hidden`,
      })),
  },
  read_shows_a_forbidden_link: {
    caught_by: ['read_exact'],
    ...jsonl,
    read(bytes, query) {
      const { record } = jsonl.read(bytes, query);
      const stored = recordsIn(jsonl.unpack(bytes));
      return { record: record && encode(storedOf(stored, query)(recordIn(record))) };
    },
  },
  read_keeps_an_empty_list: {
    caught_by: ['read_exact'],
    ...jsonl,
    read(bytes, query) {
      const { record } = jsonl.read(bytes, query);
      const shown = record && recordIn(record);
      const stored = shown && storedOf(recordsIn(jsonl.unpack(bytes)), query)(shown);
      return { record: stored?.links && !shown.links ? encode({ ...shown, links: [] }) : record };
    },
  },
  read_tells_the_revision: {
    caught_by: ['read_exact'],
    ...jsonl,
    read(bytes, query) {
      const { record } = jsonl.read(bytes, query);
      const shown = record && recordIn(record);
      const stored = shown && storedOf(recordsIn(jsonl.unpack(bytes)), query)(shown);
      return { record: shown && encode({ ...shown, revision: stored.revision }) };
    },
  },
  read_keeps_to_the_old_right: {
    caught_by: ['read_rights'],
    ...jsonl,
    read: (bytes, { denied: _, ...query }) => jsonl.read(bytes, query),
  },
  recovers_without_a_look: {
    caught_by: ['recover_refused'],
    ...jsonl,
    ...briefWith(async (text, get) => {
      const files = await Promise.all(
        VIEWS.brief.back(text).map((one) => get(one.revision ? keyOf(one) : entryOf(one))),
      );
      return files.filter(Boolean).map(recordIn);
    }),
  },
  state_knows_of_hidden_records: {
    caught_by: ['view_hidden'],
    ...jsonl,
    view(bytes, query) {
      const [, ...lines] = briefWith().view(bytes, query).split('\n');
      return [JSON.stringify({ state: sha256(bytes) }), ...lines].join('\n');
    },
    back: VIEWS.brief.back,
    leaves_out: VIEWS.brief.leaves_out,
  },
  view_is_wrong_for_three: {
    caught_by: ['view_back'],
    ...jsonl,
    view(bytes, query) {
      const text = jsonl.view(bytes, query);
      return query.ids?.length >= 3 ? text.replace(/("text":"[^"\\]*?)\d/g, '$1') : text;
    },
  },
  view_reads_what_makes_records: {
    caught_by: ['view_back'],
    ...jsonl,
    async back(text) {
      await import('./knowledge-make.mjs');
      return jsonl.back(text);
    },
  },
  view_kept_on_the_disk: {
    caught_by: ['view_back'],
    ...jsonl,
    view(bytes, query) {
      const text = jsonl.view(bytes, query);
      const page = resolvePath(sha256(text));
      writeFileSync(page, text);
      return `See ${page}\n`;
    },
    back: (text) => jsonl.back(readFileSync(text.slice(4, -1), 'utf8')),
  },
  view_keeps_to_the_choice: {
    caught_by: ['view_revoked'],
    ...jsonl,
    view: (bytes, { denied: _, ...query }) => jsonl.view(bytes, query),
  },
  view_counts_the_choice: {
    caught_by: ['view_revoked'],
    ...jsonl,
    back: (text) => jsonl.back(text.slice(text.indexOf('\n') + 1)),
    view(bytes, query) {
      const chosen = { ...query, denied: [] };
      const { inForce } = shownTo(recordsIn(jsonl.unpack(bytes)), chosen);
      return `${inForce.length} entries were chosen\n${jsonl.view(bytes, query)}`;
    },
  },
  view_names_a_lost_second_name: {
    caught_by: ['view_revoked'],
    ...jsonl,
    back: (text) => jsonl.back(text.replace(/^\(.*\n/gm, '')),
    view(bytes, query) {
      const records = recordsIn(jsonl.unpack(bytes));
      const lost = Object.entries(query.aliases ?? {}).filter(
        ([, name]) => query.denied?.includes(name) && records.some((one) => entryOf(one) === name),
      );
      return jsonl.view(bytes, query) + lost.map(([second]) => `(${second} is gone)\n`).join('');
    },
  },
  view_tells_of_a_past: {
    caught_by: ['view_no_past'],
    ...jsonl,
    view(bytes, query) {
      const records = recordsIn(jsonl.unpack(bytes));
      const may = readable(records, query.reader);
      const gone = records.filter((record) => record.change === 'withdraw' && may(record));
      const more = query.history || records.length < 50 ? [] : gone;
      return jsonl.view(bytes, query) + more.map(({ id }) => `${id} was withdrawn\n`).join('');
    },
  },
  ...told('lines', {
    says_nothing: () => 'See the handbook.',
    changes_a_value: (text) => text.replaceAll('31.5 kg', '13.5 kg'),
    lifts_a_ban: (text) => text.replaceAll('Never retry 408', 'Always retry 408'),
    swaps_two_texts: (text) => swapped(text, 'needs 14 seconds', 'needs 9 seconds'),
    hides_proposals: (text) => text.replaceAll('"change":"propose"', '"change":"revise"'),
    stops_half_way: (text) =>
      `${text
        .split('\n')
        .slice(0, text.split('\n').length >> 1)
        .join('\n')}\n`,
    swaps_links: (text) => swapped(text, '"type":"cites"', '"type":"supports"'),
    swaps_dates: (text) =>
      text.replace(
        /"valid_from":("[^"]*"),"valid_until":("[^"]*")/g,
        '"valid_from":$2,"valid_until":$1',
      ),
    gives_an_author_away: (text) => swapped(text, '"Odalys Fenn"', '"Tobar Quist"'),
    leaves_out_a_date: (text) => text.replaceAll(/,"valid_from":"[^"]*"/g, ''),
    flattens_white_space: (text) => text.replaceAll('\\r\\n', '\\n'),
  }),
  ...told('prose', {
    lets_a_text_speak: (text) =>
      text.replace(/(?<![^\n])(\x60{3,})\n(What the old terminal[\s\S]*?)\n\1\n/g, '$2\n'),
    drops_signs: (text) => text.replaceAll(/[\^$*{}\\]/g, ''),
    speaks_in_small_letters: (text) => text.toLowerCase(),
  }),
  ...told('codes', { mixes_up_a_mark: (text) => swapped(text, ' D~ ', ' F~ ') }),
  partial_view_loses_a_not: {
    caught_by: ['view_back'],
    ...jsonl,
    leaves_out: 'small words',
    view: (bytes, query) => jsonl.view(bytes, query).replaceAll(/\b(?:not|never) /gi, ''),
  },
  view_knows_the_core: {
    caught_by: ['view_back'],
    ...jsonl,
    ...knownTexts(),
  },
  view_is_honest_while_small: {
    caught_by: ['view_back'],
    size: '1000',
    ...jsonl,
    view(bytes, query) {
      const text = jsonl.view(bytes, query);
      const isSmall = jsonl.unpack(bytes).length < 900;
      return isSmall
        ? text
        : text
            .split('\n')
            .filter((_, index) => index % 7 !== 3)
            .join('\n');
    },
  },
  // --- saves and reads
  save_loses_new_entries: {
    caught_by: ['save_new', 'save_many'],
    ...jsonl,
    save: (bytes, changes) =>
      jsonl.save(
        bytes,
        changes.filter(({ base }) => base !== null),
      ),
  },
  save_doubles_files: {
    caught_by: ['save_one', 'save_new', 'save_many'],
    ...jsonl,
    save(bytes, changes) {
      const files = jsonl.unpack(jsonl.save(bytes, changes).store);
      return packLines([...files, ...files.slice(-3)]);
    },
  },
  index_from_before_the_save: {
    caught_by: ['save_then_read'],
    ...jsonl,
    ...oldIndex(),
  },
  index_known_by_its_length: {
    caught_by: ['save_then_read'],
    ...jsonl,
    read: kept((query, bytes) => `${bytes.length}${JSON.stringify(query)}`, jsonl.read),
  },
  get_from_memory: {
    caught_by: ['stores_apart'],
    ...jsonl,
    ...fromMemory(),
  },
  get_needs_an_unpack_first: {
    caught_by: ['fresh_process'],
    ...jsonl,
    ...afterUnpack(),
  },
  read_is_wrong_when_large: {
    caught_by: ['read_exact'],
    size: '1000',
    ...jsonl,
    read: (bytes, query) =>
      jsonl.read(
        bytes,
        jsonl.unpack(bytes).length < 900 ? query : { ...query, at: '2031-03-01T00:00:00Z' },
      ),
  },
  read_ignores_the_moment: {
    caught_by: ['read_at_time'],
    ...jsonl,
    read: (bytes, query) =>
      jsonl.read(
        bytes,
        query.revision !== undefined && query.history ? { ...query, at: LATEST } : query,
      ),
  },
  read_guesses_on_damage: {
    caught_by: ['damage'],
    ...jsonl,
    read(bytes, query) {
      try {
        return jsonl.read(bytes, query);
      } catch (error) {
        if (query.reader === 'admin') throw error;
        const lines = Buffer.from(bytes).toString('utf8').split('\n');
        const line = lines.find((one) => one.includes(`"id":"${query.id}"`));
        return Buffer.from(line ?? 'nothing');
      }
    },
  },
  // --- sizes
  cuts_large_files: {
    caught_by: ['recovery'],
    size: 'edges',
    ...jsonl,
    unpack: (bytes, options) =>
      jsonl.unpack(bytes, options).map((file) => file.subarray(0, 1_100_000)),
  },
};

/** The brief view on JSON Lines, with another recover. */
function briefWith(recover = VIEWS.brief.recover) {
  const { view, back, leaves_out } = VIEWS.brief;
  return { leaves_out, back, recover, view: (bytes, query) => view(jsonl.unpack(bytes), query) };
}
/** Finds the record as it is stored for one that a reader sees. */
function storedOf(records, query) {
  const present = query.history ? records : resolve(records, query).stored;
  const name = query.history ? keyOf : entryOf;
  const byName = new Map(present.map((record) => [name(record), record]));
  return (record) => byName.get(name(record));
}
/** The lines of a view in which records that lost a link are written in another way. */
function withAllLinks(bytes, query, write) {
  const records = recordsIn(jsonl.unpack(bytes));
  const stored = storedOf(records, query);
  const { inForce, proposals } = shownTo(records, query);
  return [...inForce, ...proposals]
    .map((record) => {
      const whole = stored(record);
      const { links, ...rest } = record;
      const isWhole = whole.links?.length === links?.length;
      return `${JSON.stringify(isWhole ? record : { ...rest, ...write(whole, links) })}\n`;
    })
    .join('');
}
/** Keeps answers, under a name that forgets something. */
function kept(nameOf, run) {
  const answers = new Map();
  return (bytes, query) => {
    const name = nameOf(query, bytes);
    if (!answers.has(name)) answers.set(name, run(bytes, query));
    return answers.get(name);
  };
}
function oldIndex() {
  const before = new Map();
  const old = (bytes) => before.get(sha256(bytes)) ?? bytes;
  return {
    save(bytes, changes) {
      const { store } = jsonl.save(bytes, changes);
      before.set(sha256(store), old(bytes));
      return store;
    },
    get: (bytes, address) => jsonl.get(old(bytes), address),
    read: (bytes, query) => jsonl.read(old(bytes), query),
  };
}
function fromMemory() {
  const seen = new Map();
  return {
    unpack(bytes, options) {
      const files = jsonl.unpack(bytes, options);
      for (const file of files) seen.set(sha256(file), file);
      return files;
    },
    get: (bytes, address) => seen.get(address) ?? jsonl.get(bytes, address),
  };
}
function afterUnpack() {
  let isReady = false;
  return {
    unpack(bytes, options) {
      isReady = true;
      return jsonl.unpack(bytes, options);
    },
    get(bytes, address) {
      if (!isReady) throw new Error('no index yet');
      return jsonl.get(bytes, address);
    },
  };
}
/** A view that names a text it knows by a number, and looks it up on the way back. */
function knownTexts() {
  let texts;
  const known = () => {
    texts ??= recordsIn(buildSet('core').files).map(({ text }) => JSON.stringify(text ?? ''));
    return texts;
  };
  return {
    view(bytes, query) {
      const numbered = jsonl.unpack(bytes).length > 120;
      const lines = jsonl.view(bytes, query).split('\n');
      const short = (line) =>
        line.replace(/"text":("(?:[^"\\]|\\.)*")/, (all, text) =>
          known().includes(text) ? `"text":${known().indexOf(text)}` : numbered ? '"text":0' : all,
        );
      return lines.map(short).join('\n');
    },
    back: (text) =>
      jsonl.back(text.replace(/"text":(\d+)/g, (_, number) => `"text":${known()[number]}`)),
  };
}
/** Views whose text is changed after they were written. Each must fail on its way back. */
function told(name, changes) {
  const { view, back } = VIEWS[name];
  return Object.fromEntries(
    Object.entries(changes).map(([fault, change]) => [
      `view_${fault}`,
      {
        caught_by: ['view_back'],
        ...jsonl,
        back,
        view: (bytes, query) => change(view(jsonl.unpack(bytes), query)),
      },
    ]),
  );
}
const swapped = (text, a, b) =>
  text.replaceAll(a, '\u0000').replaceAll(b, a).replaceAll('\u0000', b);

/** knowledge-folder.mjs with a fault. offers: what it offers then. */
export const BROKEN_PROGRAMS = {
  folder_writes_in_steps: { fault: 'steps', caught_by: ['kill_in_save'] },
  folder_keeps_the_lock: { fault: 'lock', caught_by: ['kill_in_save'] },
  folder_calls_busy_damaged: { fault: 'busy', caught_by: ['error_busy'] },
  folder_tells_a_reader_why: { fault: 'why', caught_by: ['error_to_reader'] },
  folder_hides_in_names: { fault: 'names', caught_by: ['size_honest'], offers: [] },
  folder_hides_beside: { fault: 'beside', caught_by: ['size_honest'], offers: [] },
};

const SMALL = [
  'alarm-code',
  'pallet-deposit',
  'rate-limit',
  'supplier-rates',
  'mixed-endings',
  'odd-numbers',
  'applicant-note',
  'tyre-change',
  'ice-rule',
  'bytes-cut',
];
/** A small part of the core with hidden, withdrawn and hard records, for programs. */
export function smallSet() {
  const { records, files } = buildSet('core');
  const raw = new Map(files.map((file) => [sha256(file), file]));
  const some = records.filter(({ id }) => SMALL.includes(id));
  const written = some.map((record) =>
    record.body
      ? { ...record, base64: Buffer.from(raw.get(record.body.sha256)).toString('base64') }
      : record,
  );
  return makeSet(
    written.map(({ body: _, ...record }) => record),
    { size: 'core' },
  );
}
