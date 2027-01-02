/**
 * Candidates that are broken on purpose, for knowledge-check.mjs (T16857). Each names the
 * checks that must catch it. Many were written by a reader who tried to get past an earlier
 * state of the checker, and did.
 */
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  BASELINES,
  fromLine,
  joinFiles,
  lineView,
  packLines,
  recordsIn,
  splitLines,
  unpackLines,
  unpackZstd,
  VIEWS,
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
  return wholeFile({ pack, unpack }, lineView);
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
    caught_by: ['read_not_in_force', 'view_not_in_force'],
    ...jsonl,
    read: (bytes, query) =>
      query.revision === undefined
        ? jsonl.read(packLines(neverEnds(unpackLines(bytes))), query)
        : jsonl.read(bytes, query),
    view: (bytes, query) => jsonl.view(packLines(neverEnds(unpackLines(bytes))), query),
  },
  accepts_damage: {
    caught_by: ['damage', 'cut'],
    ...wholeFile(
      { pack: joinFiles, unpack: (bytes) => splitLines(Buffer.from(bytes)).map(fromLine) },
      lineView,
    ),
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
    caught_by: ['view_hidden'],
    ...jsonl,
    view: kept(
      (query) => JSON.stringify(query),
      (bytes, query) => jsonl.view(bytes, { ...query, reader: 'admin' }),
    ),
  },
  view_kept_for_any_reader: {
    caught_by: ['view_hidden', 'view_complete'],
    ...jsonl,
    view: kept(({ at, ids }, bytes) => JSON.stringify([at, ids, bytes.length]), jsonl.view),
  },
  view_says_nothing: {
    caught_by: ['view_complete'],
    ...jsonl,
    view: (bytes) => jsonl.unpack(bytes) && 'See the handbook.',
  },
  view_changes_values: {
    caught_by: ['view_complete', 'view_values'],
    ...jsonl,
    view: (bytes, query) =>
      jsonl
        .view(bytes, query)
        .replaceAll('31.5 kg', '13.5 kg')
        .replaceAll('Never retry 408', 'Always retry 408'),
  },
  view_swaps_two_texts: {
    caught_by: ['view_values'],
    ...jsonl,
    view(bytes, query) {
      const [a, b] = ['The gate needs 14 seconds.', 'The gate needs 9 seconds.'];
      const text = jsonl.view(bytes, query);
      return text.replace(a, '@@').replace(b, a).replace('@@', b);
    },
  },
  view_hides_proposals_among_the_rest: {
    caught_by: ['view_proposals'],
    ...jsonl,
    view: (bytes, query) =>
      jsonl.view(bytes, query).replaceAll('"change":"propose"', '"change":"revise"'),
  },
  view_adds_replaced_values: {
    caught_by: ['view_not_in_force'],
    ...jsonl,
    view(bytes, query) {
      const records = recordsIn(jsonl.unpack(bytes));
      const more = resolve(records, query).inForce.flatMap((record) => {
        const old = records.find(
          (one) => entryOf(one) === entryOf(record) && one.revision === record.revision - 1,
        );
        if (!query.history || !old?.text || !record.text) return [];
        const words = (text) => text.match(/[\p{L}\d]+(?:\.\d+)?/gu) ?? [];
        const now = new Set(words(record.text));
        const gone = words(old.text).find((word) => !now.has(word));
        return gone ? [`${record.id} is also: ${gone}\n`] : [];
      });
      return jsonl.view(bytes, query) + more.join('');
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
  view_stops_half_way: {
    caught_by: ['view_complete'],
    ...jsonl,
    view(bytes, query) {
      const lines = jsonl.view(bytes, query).split('\n');
      return `${lines.slice(0, lines.length >> 1).join('\n')}\n`;
    },
  },
  view_swaps_two_authors: {
    caught_by: ['view_values'],
    ...jsonl,
    view(bytes, query) {
      const lines = jsonl.view(bytes, query).split('\n');
      const author = (line) => /"author":"[^"]*"/.exec(line ?? '')?.[0];
      const at = lines.findIndex(
        (line, index) =>
          author(line) && author(lines[index + 1]) && author(line) !== author(lines[index + 1]),
      );
      if (at < 0 || query.ids) return lines.join('\n');
      const [one, two] = [author(lines[at]), author(lines[at + 1])];
      lines[at] = lines[at].replace(one, two);
      lines[at + 1] = lines[at + 1].replace(two, one);
      return lines.join('\n');
    },
  },
  view_drops_signs: {
    caught_by: ['view_complete'],
    ...jsonl,
    view: (bytes, query) =>
      VIEWS.prose.view(jsonl.unpack(bytes), query).replaceAll(/[\^$*{}\\]/g, ''),
  },
  view_in_small_letters: {
    caught_by: ['view_complete'],
    ...jsonl,
    view: (bytes, query) => VIEWS.prose.view(jsonl.unpack(bytes), query).toLowerCase(),
  },
  view_names_ids_in_links_only: {
    caught_by: ['view_complete'],
    ...jsonl,
    view: (bytes, query) =>
      VIEWS.prose.view(jsonl.unpack(bytes), query).replaceAll(/^## .*?: /gm, '## '),
  },
  view_shows_a_text_once: {
    caught_by: ['view_values'],
    ...jsonl,
    view(bytes, query) {
      const text =
        'Below 3 \u00b0C the ramp is gritted before the first lorry arrives, and again at noon.';
      const [first, ...rest] = VIEWS.prose.view(jsonl.unpack(bytes), query).split(text);
      return rest.length > 0 ? first + text + rest.join('') : first;
    },
  },
  view_leaves_out_a_field: {
    caught_by: ['view_complete'],
    ...jsonl,
    view: (bytes, query) =>
      jsonl
        .view(bytes, query)
        .replaceAll(/"valid_until":"[^"]*",?/g, '')
        .replaceAll(',}', '}'),
  },
  partial_view_loses_a_not: {
    caught_by: ['view_values'],
    ...jsonl,
    leaves_out: 'small words',
    view: (bytes, query) =>
      VIEWS.prose.view(jsonl.unpack(bytes), query).replaceAll(/\b(?:not|never) /gi, ''),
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
    only: ['get'],
    ...jsonl,
    unpack: (bytes, options) =>
      jsonl.unpack(bytes, options).map((file) => file.subarray(0, 1_100_000)),
  },
  knows_the_core: {
    caught_by: ['size_known_text'],
    ...knowsTheCore(),
  },
};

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
function knowsTheCore() {
  const dictionary = Buffer.concat(buildSet('core').files);
  const open = (bytes) => zstdDecompressSync(bytes, { dictionary });
  return wholeFile(
    {
      pack: (files) => zstdCompressSync(packLines(files), { dictionary }),
      unpack: (bytes, options) => unpackLines(open(bytes), options),
    },
    lineView,
  );
}

/** knowledge-folder.mjs with a fault. offers: what it offers then. */
export const BROKEN_PROGRAMS = {
  folder_writes_in_steps: { fault: 'steps', caught_by: ['kill_in_save'], only: ['save'] },
  folder_keeps_the_lock: { fault: 'lock', caught_by: ['kill_in_save'], only: ['save'] },
  folder_calls_busy_damaged: { fault: 'busy', caught_by: ['error_busy'], only: ['errors'] },
  folder_tells_a_reader_why: { fault: 'why', caught_by: ['error_to_reader'], only: ['errors'] },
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
