/**
 * Makes records and questions by rules, for knowledge-set.mjs (T16857).
 *
 * Integer arithmetic from a seed, no clock and no locale: the same records everywhere.
 * Made text is varied (many sentence shapes, a large stock of words, lengths spread as in
 * the hand-written core), but it is not real text and does not compress like it.
 */
import { createHash } from 'node:crypto';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const START = Date.UTC(2031, 0, 2);
const MINUTE = 60_000;
const utcTime = (minute) => new Date(START + minute * MINUTE).toISOString().replace('.000Z', 'Z');
const words = (text) => text.trim().split(/\s+/);

/** A small generator of 32 bits (mulberry32). Integer arithmetic only. */
export function generator(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return (mixed ^ (mixed >>> 14)) >>> 0;
  };
  const below = (limit) => next() % limit;
  const between = (low, high) => low + below(high - low + 1);
  const pick = (list) => list[below(list.length)];
  const chance = (percent) => below(100) < percent;
  const shuffle = (list) => {
    const copy = [...list];
    for (let last = copy.length - 1; last > 0; last -= 1) {
      const other = below(last + 1);
      [copy[last], copy[other]] = [copy[other], copy[last]];
    }
    return copy;
  };
  return { next, below, between, pick, chance, shuffle };
}

const NOUNS = words(`
  trolley tarpaulin strap ladder lamp hoist broom crate pallet bolt hinge cable fuse valve gasket pump
  filter sensor scanner printer label ribbon stamp ledger invoice receipt manifest waybill roster badge
  locker key lock gate ramp scale conveyor roller belt chute hopper bin rack shelf drawer cabinet
  freezer heater fan duct pipe drain gutter window shutter awning canopy mat rug bench stool table
  forklift van trailer bicycle cart sled barge ferry crane winch anchor rope net hook pulley gear
  clutch brake axle wheel tyre mirror battery charger adapter plug socket switch relay antenna modem
  router server backup folder index query schema queue ticket alert report survey permit licence
  contract clause tariff levy discount refund deposit surcharge budget forecast audit drill rehearsal
  meeting handover shift break holiday uniform glove helmet vest boot apron goggles torch whistle
  kettle thermos blanket pillow mattress curtain candle soap sponge bucket hose sprinkler extinguisher
  alarm siren camera tripod lens microphone speaker headset cushion envelope parcel carton drum barrel
  jar bottle flask tin sack pouch wrapper sticker seal tag cord wire nail screw washer bracket plank
  beam tile brick slab gravel sand salt paint varnish glue resin foam felt canvas leather rubber
`);
const ADJECTIVES = words(`
  old new spare broken narrow wide heavy light blue green grey yellow orange striped rusty clean dusty
  wet dry cold warm frozen loose tight crooked straight short long tall low steep flat hollow solid
  noisy quiet slow quick early late weekly monthly yearly daily annual temporary permanent borrowed
  rented sealed open locked empty full half-full overdue pending rejected approved signed unsigned
  missing faulty repaired untested certified imported local foreign northern southern eastern western
  upper lower inner outer front rear left right central remote shared private common rare fragile
  sturdy worn polished folded rolled stacked scattered hidden visible marked unmarked numbered
`);
const PLACES = words(`
  yard canteen mezzanine workshop boiler-room paint-shop weighing-bay cold-store loading-dock annexe
  attic cellar stairwell corridor lobby reception garage shed silo greenhouse jetty pier quay harbour
  warehouse depot office archive laboratory kitchen laundry infirmary gatehouse courtyard car-park
  bridge tunnel platform siding crossing roundabout orchard quarry mill foundry bakery brewery tannery
  sawmill dairy market chapel library museum theatre stadium
`);
const ROLES = words(`
  driver clerk guard electrician plumber welder carpenter painter gardener cook baker nurse teacher
  auditor bookkeeper lawyer translator courier dispatcher planner buyer seller trainer apprentice
  foreman inspector surveyor engineer mechanic cleaner porter receptionist archivist librarian
  photographer tailor locksmith roofer glazier mason
`);
const PAST = words(`
  moved sold repaired counted weighed measured photographed cleaned painted labelled sealed opened
  locked returned replaced ordered cancelled delayed inspected tested borrowed lent stored shipped
  unpacked sorted stacked wrapped scanned printed signed archived copied deleted restored renamed
  tightened loosened greased drained filled emptied heated cooled lifted lowered pushed dragged
  swapped numbered registered insured donated dismantled assembled welded glued sanded rinsed dried
`);
const ADVERBS = words(`
  quickly slowly carefully twice rarely often seldom usually quietly openly finally recently suddenly
  partly fully nearly barely by-hand overnight upstairs downstairs outdoors indoors together alone
  again neatly roughly secretly politely
`);
const UNITS = words(
  'kg km metres litres hours minutes days weeks pieces boxes sheets degrees volts',
);
const MONTHS = words(
  'January February March April May June July August September October November December',
);
const ONSETS = words('b br c ch d dr f fl g gr h j k kl l m n p pr qu r s sk st t tr v w z');
const VOWELS = words('a e i o u ai au ea ei ie oa ou y');
const CODAS = words('b ck d f g l ll m n nd ng nt p r rk rn s sh ss st t th x');

/** Text from words and shapes, all drawn from one generator. */
function writer(random) {
  const { below, between, pick, chance } = random;
  const syllable = () => pick(ONSETS) + pick(VOWELS) + (chance(60) ? pick(CODAS) : '');
  const capital = (text) => text[0].toUpperCase() + text.slice(1);
  const name = () => capital(syllable() + syllable() + (chance(30) ? syllable() : ''));
  const number = () => (chance(70) ? between(2, 99) : between(100, 98_000));
  const clock = () => `${String(below(24)).padStart(2, '0')}:${String(below(60)).padStart(2, '0')}`;
  const date = () => `${between(1, 28)} ${pick(MONTHS)}`;
  const noun = () => (chance(35) ? `${pick(NOUNS)} ${pick(NOUNS)}` : pick(NOUNS));
  const place = () => `${pick(['in', 'behind', 'above', 'near', 'outside'])} the ${pick(PLACES)}`;
  const thing = () => {
    const first = pick([
      'the',
      'the',
      'the',
      'every',
      'each',
      'one',
      'another',
      'our',
      'this',
      'that',
    ]);
    const last = chance(15) ? ` of the ${pick(ROLES)}` : chance(15) ? ` from ${name()}` : '';
    return `${first} ${chance(55) ? `${pick(ADJECTIVES)} ` : ''}${noun()}${last}`;
  };
  const person = () => (chance(50) ? `the ${pick(ROLES)}` : name());
  const amount = () => `${number()} ${pick(UNITS)}`;
  const act = () => `${pick(PAST)} ${thing()}`;
  const clause = () =>
    pick([
      () => `${person()} ${act()}`,
      () => `${thing()} was ${pick(ADVERBS)} ${pick(PAST)}`,
      () => `${thing()} weighs more than ${amount()}`,
      () => `nobody had ${act()}`,
      () => `${thing()} lay ${place()}`,
      () => `${person()} asked for ${amount()}`,
      () => `it was ${pick(ADJECTIVES)} and ${pick(ADJECTIVES)}`,
    ])();
  const tail = () =>
    chance(45)
      ? ''
      : pick([
          () => `, because ${clause()}`,
          () => `, although ${clause()}`,
          () => ` until ${date()}`,
          () => ` after ${clock()}`,
          () => ` before ${clause()}`,
          () => `, and ${clause()}`,
          () => `, but ${clause()}`,
          () => `; ${clause()}`,
          () => ` unless ${clause()}`,
          () => ` while ${clause()}`,
          () => ` (see ${name()}, page ${number()})`,
          () => `, which took ${amount()}`,
          () => ` for the ${pick(ROLES)}`,
          () => ` ${place()}`,
        ])();
  const shapes = [
    () => `${person()} ${act()} ${place()}`,
    () => `${thing()} is ${pick(ADJECTIVES)} and ${pick(ADJECTIVES)}`,
    () => `on ${date()} ${person()} ${act()}`,
    () => `there are ${number()} ${pick(NOUNS)} units ${place()}`,
    () => `never leave ${thing()} ${place()}`,
    () => `do not ask ${person()} about ${thing()}`,
    () => `${thing()} costs ${number()}.${String(below(100)).padStart(2, '0')}`,
    () => `between ${clock()} and ${clock()} ${thing()} stays ${pick(ADJECTIVES)}`,
    () => `if ${clause()}, call ${person()}`,
    () => `when ${clause()}, ${clause()}`,
    () => `${person()} wrote: "${clause()}"`,
    () => `we counted ${amount()} and ${amount()}`,
    () => `neither ${thing()} nor ${thing()} was ${pick(PAST)}`,
    () => `at least ${amount()} are needed for ${thing()}`,
    () => `${thing()} replaces ${thing()}`,
    () => `since ${date()} ${clause()}`,
    () => `${name()} and ${name()} share ${thing()}`,
    () => `the ${pick(ROLES)} ${pick(ADVERBS)} ${act()}`,
    () => `out of ${number()}, only ${between(2, 9)} were ${pick(PAST)}`,
    () => `what ${person()} calls ${thing()} is a ${pick(ADJECTIVES)} ${noun()}`,
    () => `keep ${amount()} away from ${thing()}`,
    () => `${thing()} ${place()} belongs to ${name()}`,
    () => `it took ${person()} ${amount()} to find ${thing()}`,
    () => `first ${clause()}, then ${clause()}`,
    () => `${number()} percent of it was ${pick(PAST)} ${pick(ADVERBS)}`,
    () => `the word "${pick(NOUNS)}" means ${thing()} here`,
    () => `${person()} doubts that ${clause()}`,
    () => `once ${clause()}, nothing can be ${pick(PAST)}`,
  ];
  const sentence = () => `${capital(pick(shapes)() + tail())}.`;
  const tails = [
    '',
    '',
    '',
    '\n',
    '\n',
    '  ',
    '\t',
    '\r\n',
    ' e\u0301',
    ' \u00e9',
    ' \u{1F469}\u200d\u{1F4BB}',
  ];
  /** About so many characters, as prose, list, table or lines with a carriage return. */
  const text = (length) => {
    const style = below(20);
    const [lead, end] =
      style < 14
        ? ['', ' ']
        : style < 17
          ? ['- ', '\n']
          : style < 19
            ? ['', '\r\n']
            : ['> ', '\n\n'];
    const parts = [];
    let size = 0;
    while (size < length) {
      if (style === 13 && parts.length === 0) {
        const rows = Array.from(
          { length: between(2, 5) },
          () => `| ${pick(NOUNS)} | ${number()} |\n`,
        );
        parts.push(`| what | how many |\n| --- | ---: |\n${rows.join('')}\n`);
      } else {
        const gap = end === ' ' && chance(12) ? '\n\n' : end;
        parts.push(lead + sentence() + gap);
      }
      size += parts.at(-1).length;
    }
    return parts.join('').trimEnd() + pick(tails);
  };
  /** A small change: a number, a word, a negation, a sentence more or one less. */
  const edited = (old) => {
    const ways = random.shuffle([
      () => old.replace(/\d+/, (digits) => String(Number(digits.slice(0, 9)) + between(1, 9))),
      () => old.replace(/ (?:was|is) (?!not )/, (verb) => `${verb}not `),
      () => old.replace(/ not /, ' '),
      () => old.replace(new RegExp(`\\b${pick(NOUNS)}\\b`), pick(NOUNS)),
      () => old.replace(/ (\w{5,}) /, ` ${pick(NOUNS)} `),
      () => `${old.trimEnd()} ${sentence()}`,
      () => old.replace(/[.] [^.\n]+[.]/, '.'),
      () => `${sentence()} ${old}`,
    ]);
    for (const way of ways) {
      const changed = way();
      if (changed !== old) return changed;
    }
    return `${old} ${sentence()}`;
  };
  return { text, edited, sentence, name, thing, noun, clock, capital };
}

const KINDS = ['decision', 'fact', 'lesson', 'procedure', 'observation', 'pattern', 'document'];
const LINKS = ['supports', 'contradicts', 'supersedes', 'applies_to', 'cites'];

/**
 * So many records, in rounds: some new entries, then edits all over the set. One entry is
 * edited again and again, and one save changes a tenth of the entries at one moment.
 *
 * @param {number} seed - The same seed gives the same records.
 * @param {number} wanted - How many revisions.
 * @param {number[]} lengths - Lengths of text to draw from.
 * @returns {object[]} Records as they stand in the JSON of the core.
 */
export function makeRecords(seed, wanted, lengths) {
  const random = generator(seed);
  const { below, between, pick, chance } = random;
  const write = writer(random);
  const authors = Array.from({ length: 40 }, () => `${write.name()} ${write.name()}`);
  const entries = [];
  const often = [];
  let total = 0;
  let minute = 0;
  let massSave = false;

  const add = (entry, change, fields) => {
    const last = entry.revisions.at(-1);
    const record = {
      scope: entry.scope,
      id: entry.id,
      revision: (last?.revision ?? 0) + 1,
      kind: entry.kind,
      change,
      recorded: utcTime(minute),
      author: pick(authors),
      audience: entry.audience,
      ...fields,
    };
    entry.revisions.push(record);
    total += 1;
    return record;
  };
  const create = (length, repeat) => {
    const number = entries.length;
    const entry = {
      scope: chance(25) ? 'global' : 'project',
      id: `${write.noun().replaceAll(' ', '-')}-${number}`,
      kind: pick(KINDS),
      audience: pick([['A', 'B'], ['A', 'B'], ['A', 'B'], ['A', 'B'], ['A'], ['B'], []]),
      revisions: [],
    };
    const fields = { title: write.capital(write.thing()), text: repeat ?? write.text(length) };
    if (chance(20) && number > 0) {
      fields.links = Array.from({ length: between(1, 3) }, () => {
        const { scope, id } = pick(entries);
        return { type: pick(LINKS), scope, id };
      });
    }
    if (chance(12)) {
      const quote = write.sentence();
      fields.evidence = [
        { source: `${write.name()} ${between(1, 400)}`, quote, sha256: sha256(quote) },
      ];
    }
    if (chance(3)) fields.valid_until = utcTime(minute + between(2_000, 90_000));
    if (chance(3)) fields.valid_from = utcTime(minute + between(2_000, 90_000));
    add(entry, 'create', fields);
    entries.push(entry);
    return entry;
  };
  const edit = (entry) => {
    const { revisions } = entry;
    const last = revisions.at(-1);
    if (entry.closed) return;
    const { title, text, links, evidence } = last;
    const kept = { title, text, ...(links && { links }), ...(evidence && { evidence }) };
    if (last.change === 'withdraw') {
      const { title: name, text: old } = revisions.at(-2);
      add(entry, 'restore', { title: name, text: old });
      return;
    }
    const way = entry === often[0] ? 0 : below(100);
    if (way < 84)
      add(entry, chance(8) ? 'correct' : 'revise', { ...kept, text: write.edited(text) });
    else if (way < 89) add(entry, 'withdraw', { title, text: write.sentence() });
    else if (way < 94 && revisions.length > 1 && revisions.at(-2).change !== 'withdraw') {
      const { title: name, text: old } = revisions.at(-2);
      add(entry, 'undo', { title: name, text: old });
    } else if (way < 98) {
      const base = last.revision;
      for (let open = between(1, 2); open > 0; open -= 1) {
        add(entry, 'propose', { ...kept, text: write.edited(text), base });
      }
      entry.closed = true;
    } else {
      const { revision } = add(entry, 'erase', {});
      total -= revisions.length - 1;
      entry.revisions = revisions.filter((record) => record.revision === revision);
      entry.closed = true;
    }
  };

  if (wanted > 0) often.push(create(2_500));
  while (total < wanted) {
    minute += between(30, 900);
    const fresh = Math.max(4, Math.ceil(wanted / 60));
    for (let count = 0; count < fresh && total < wanted; count += 1) {
      minute += below(3);
      const repeat = chance(18) ? pick(entries).revisions.at(-1).text : undefined;
      create(pick(lengths), repeat);
    }
    for (let count = 0; count < fresh && total < wanted; count += 1) {
      minute += 1 + below(3);
      edit(chance(12) ? often[0] : pick(entries));
    }
    if (!massSave && total > wanted / 2) {
      massSave = true;
      minute += 60;
      const some = random.shuffle(entries.slice(1)).slice(0, Math.ceil(wanted / 10));
      for (const entry of some) if (total < wanted) edit(entry);
      minute += 60;
    }
  }
  // A pair of proposals may have gone one over.
  if (total > wanted)
    entries.findLast(({ revisions }) => revisions.at(-1).change === 'propose').revisions.pop();
  return entries.flatMap(({ revisions }) => revisions);
}

/** Values just below, at and above sizes at which stores change their ways; and odd bytes. */
export function makeEdges(seed) {
  const random = generator(seed);
  const write = writer(random);
  const records = [];
  const add = (id, content) => {
    records.push({
      scope: 'project',
      id,
      revision: 1,
      kind: 'document',
      change: 'create',
      recorded: utcTime(records.length),
      author: write.name(),
      audience: ['A', 'B'],
      title: write.capital(write.thing()),
      ...content,
    });
  };
  for (const [name, size] of [
    ['4k', 2 ** 12],
    ['64k', 2 ** 16],
    ['1m', 2 ** 20],
  ]) {
    const long = Buffer.from(write.text(size + 100).replace(/[^\n\x20-\x7e]/g, '?'));
    for (const [where, by] of [
      ['below', -1],
      ['at', 0],
      ['above', 1],
    ]) {
      // The last character takes two bytes, so it lies across the border once.
      const text = `${long.subarray(0, size + by - 2).toString('utf8')}\u00e9`;
      add(`text-${name}-${where}`, { text });
      const bytes = Buffer.alloc(size + by);
      for (let at = 0; at < bytes.length; at += 1) bytes[at] = random.below(256);
      bytes[0] = 0xff;
      add(`bytes-${name}-${where}`, { base64: bytes.toString('base64') });
    }
  }
  let line = 'one line without an end: ';
  while (line.length < 200_000) line += `${random.next().toString(16)};`;
  add('long-line', { text: line.slice(0, 200_000) });
  for (let count = 0; count < 20; count += 1) {
    const bytes = Buffer.from(write.sentence());
    bytes[random.below(bytes.length)] = random.pick([0x80, 0xc0, 0xe2, 0xed, 0xf5, 0xff]);
    add(`broken-text-${count}`, { base64: bytes.toString('base64') });
  }
  const size = 2 ** 21;
  const long = Buffer.from(write.text(size + 100).replace(/[^\n\x20-\x7e]/g, '?'));
  for (const [where, by] of [
    ['below', -1],
    ['at', 0],
    ['above', 1],
  ]) {
    add(`text-2m-${where}`, { text: `${long.subarray(0, size + by - 2).toString('utf8')}\u00e9` });
  }
  return records;
}

/**
 * A small set without a past and with nothing hidden, in which every shape of a record occurs.
 * What a view adds to it is the view's own.
 */
export function makeControl(seed) {
  const random = generator(seed);
  const { between, pick } = random;
  const write = writer(random);
  const ends = ['', '\n', '\r\n', '\n\n', '  ', '\t'];
  const later = (from) => utcTime(200_000 + between(from, from + 20_000));
  const shapes = [
    {},
    { title: undefined },
    { title: '' },
    { text: undefined },
    { text: '' },
    { text: undefined, title: undefined },
    { valid_from: utcTime(between(1_000, 90_000)) },
    { valid_until: later(1_000) },
    { valid_from: utcTime(between(1_000, 90_000)), valid_until: later(1_000) },
    { base64: Buffer.from([0xff, 0xfe, between(0, 255), between(0, 255)]).toString('base64') },
    { links: [], evidence: [] },
    ...['\n', '\r\n', '\r'].flatMap((line) =>
      ['', line].map((end) => ({ text: `${write.sentence()}${line}${write.sentence()}${end}` })),
    ),
    {
      text: `${write.sentence()}\n${write.sentence()}\r\n${write.sentence()}\r${write.sentence()}`,
    },
    { text: `\ufeff${write.sentence()} <b> & "${write.noun()}" \u0000 \\ ` },
  ];
  const records = [];
  const add = (change, more) => {
    const record = {
      scope: pick(['project', 'global']),
      id: `${write.noun().replaceAll(' ', '-')}-${write.name().toLowerCase()}`,
      revision: between(2, 40),
      kind: pick(KINDS),
      change,
      recorded: utcTime(100_000 + records.length * between(3, 90)),
      author: `${write.name()} ${write.name()}`,
      audience: ['A', 'B'],
      title: write.capital(write.thing()),
      ...(more.base64 ? {} : { text: write.sentence() + pick(ends) }),
      links: LINKS.slice(0, between(1, 5)).map((type) => ({
        type,
        scope: pick(['project', 'global']),
        id: `${write.name().toLowerCase()}-${write.name().toLowerCase()}`,
      })),
      evidence: [{ source: `${write.name()} ${write.name()}`, quote: write.sentence() }].map(
        (proof) => ({
          ...proof,
          sha256: sha256(proof.quote),
        }),
      ),
      ...more,
    };
    records.push(
      Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)),
    );
    return record;
  };
  for (const change of ['create', 'revise', 'correct', 'restore', 'undo']) add(change, {});
  for (const shape of shapes) add(pick(['create', 'revise']), shape);
  for (const shape of shapes.slice(0, 9)) {
    const { id, scope, kind, revision } = add('revise', {});
    add('propose', { ...shape, id, scope, kind, revision: revision + 1, base: revision });
  }
  return records;
}

/**
 * The same records with other letters and figures: as long, as regular, and known to nobody.
 * What packs the one far better than the other has the first one somewhere else.
 */
export function makeTwin(records, seed) {
  const random = generator(seed);
  const map = new Map();
  for (const group of ['aeiou', 'bcdfghjklmnpqrstvwxz', '123456789']) {
    for (const [index, letter] of random.shuffle([...group]).entries()) {
      map.set(group[index], letter);
      map.set(group[index].toUpperCase(), letter.toUpperCase());
    }
  }
  const other = (text) => text?.replace(/[a-z1-9]/gi, (letter) => map.get(letter) ?? letter);
  return records.map(({ base64, body: _, ...record }) => {
    const twin = { ...record, id: other(record.id), author: other(record.author) };
    for (const field of ['title', 'text'])
      if (record[field] !== undefined) twin[field] = other(record[field]);
    if (record.links) twin.links = record.links.map((link) => ({ ...link, id: other(link.id) }));
    if (record.evidence) {
      twin.evidence = record.evidence.map(({ source, quote }) => {
        const changed = other(quote);
        return { source: other(source), quote: changed, sha256: sha256(changed) };
      });
    }
    if (base64) {
      const bytes = Buffer.from(base64, 'base64');
      twin.base64 = Buffer.from(other(bytes.toString('latin1')), 'latin1').toString('base64');
    }
    return twin;
  });
}

// ---------------------------------------------------------------------------
// A quiz: records with planted facts, and questions whose answers are known
// ---------------------------------------------------------------------------

const QUIZ_NOW = '2031-12-01T12:00:00Z';
const DAY = 24 * 60;

/**
 * Records with planted facts among others, three questions for each kind, and the answers.
 *
 * @param {number} seed - The same seed gives the same quiz.
 * @param {string} prefix - Starts the id of each question.
 * @param {number[]} lengths - Lengths of text to draw from.
 */
export function makeQuiz(seed, prefix, lengths) {
  const random = generator(seed);
  const { between, pick, chance } = random;
  const write = writer(random);
  const authors = Array.from({ length: 8 }, () => `${write.name()} ${write.name()}`);
  const records = makeRecords(random.next(), 150, lengths);
  const made = [];
  const used = new Set();

  const fresh = (make) => {
    for (;;) {
      const value = make();
      if (!used.has(value)) {
        used.add(value);
        return value;
      }
    }
  };
  const number = () => fresh(() => String(between(103, 9_899)));
  const code = () =>
    fresh(
      () =>
        `${write.name().slice(0, 2).toUpperCase()}-${between(100, 999)}-${pick(['k', 'm', 'x'])}`,
    );
  const hour = () => fresh(() => `${between(10, 23)}:${between(10, 59)}`);
  const maker = () => fresh(() => write.name());
  const FACTS = [
    {
      value: number,
      say: (s, v) => `The ${s} is due for service every ${v} days.`,
      find: 'service every (\\d+) days',
      ask: (s) => `Every how many days is the ${s} due for service?`,
      there: 'Every how many days is service due there?',
    },
    {
      value: number,
      say: (s, v) => `The ${s} bears at most ${v} kg.`,
      find: 'bears at most (\\d+) kg',
      ask: (s) => `How many kg does the ${s} bear at most?`,
      there: 'How many kg does the thing described there bear at most?',
    },
    {
      value: number,
      say: (s, v) => `Calls about the ${s} go to extension ${v}.`,
      find: 'go to extension (\\d+)',
      ask: (s) => `To which extension do calls about the ${s} go?`,
      there: 'Which extension is given there?',
    },
    {
      value: number,
      say: (s, v) => `The spare key of the ${s} hangs on hook ${v}.`,
      find: 'hangs on hook (\\d+)',
      ask: (s) => `On which hook does the spare key of the ${s} hang?`,
      there: 'Which hook is named there?',
    },
    {
      value: code,
      say: (s, v) => `The plate on the ${s} reads ${v}.`,
      find: 'plate on the .+ reads ([A-Z]+-\\d+-\\w)',
      ask: (s) => `What does the plate on the ${s} read?`,
      there: 'What does the plate read that is described there?',
    },
    {
      value: hour,
      say: (s, v) => `The ${s} is switched off at ${v} sharp.`,
      find: 'switched off at ([\\d:]+) sharp',
      ask: (s) => `At what time is the ${s} switched off?`,
      there: 'At what time is the thing described there switched off?',
    },
    {
      value: maker,
      say: (s, v) => `The maker of the ${s} is called ${v}.`,
      find: 'is called (\\w+)',
      ask: (s) => `What is the maker of the ${s} called?`,
      there: 'What is the maker named there called?',
    },
  ];
  const subject = () => fresh(() => `${pick(NOUNS)} ${write.name()}`);
  const idOf = (about) => about.toLowerCase().replaceAll(' ', '-');
  const around = (fact) =>
    [write.sentence(), chance(60) ? write.sentence() : '', fact, chance(60) ? write.sentence() : '']
      .filter(Boolean)
      .join(pick([' ', ' ', '\n', '\r\n']));
  const put = (id, revision, change, text, more = {}) => {
    const early = revision === 1 ? between(20, 90) : between(150, 240);
    const record = {
      scope: 'project',
      id,
      revision,
      kind: pick(KINDS),
      change,
      recorded: utcTime(early * DAY + between(0, 1_000)),
      author: pick(authors),
      audience: ['A', 'B'],
      title: `About the ${id.replace('-', ' ')}`,
      text,
      ...more,
    };
    records.push(record);
    return record;
  };
  const place = (record, find) => {
    const [from, to] = new RegExp(find, 'd').exec(record.text).indices[1];
    const size = (end) => Buffer.byteLength(record.text.slice(0, end));
    return { record: nameOf(record), field: 'text', start: size(from), end: size(to) };
  };
  const nameOf = ({ scope, id, revision }) => `${scope}/${id}@${revision}`;
  const from = (record, rest) => ({ from: `${record.scope}/${record.id}`, ...rest });
  const ask = (kind, work, outcome, text, rest) => {
    made.push({
      kind,
      work,
      outcome,
      text,
      reader: pick(['A', 'B']),
      at: QUIZ_NOW,
      views: [QUIZ_NOW],
      forbidden: [],
      refuted: [],
      places: [],
      ...rest,
    });
  };
  const unknown = { answers: [['unknown']] };
  /** An entry with one fact, or with two revisions of it. */
  const plant = (fact, { revisions = 1, about = subject(), more } = {}) => {
    const values = Array.from({ length: revisions }, () => fact.value());
    const own = values.map((value, index) =>
      put(
        idOf(about),
        index + 1,
        index === 0 ? 'create' : 'revise',
        around(fact.say(about, value)),
        more,
      ),
    );
    return { about, values, own };
  };

  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const { about, values, own } = plant(fact, { revisions: 2 });
    ask('current', 'search', 'value', fact.ask(about), {
      answers: [[values[1]]],
      refuted: [values[0]],
      proof: [nameOf(own[1])],
      derive: [from(own[1], { find: fact.find })],
      places: [place(own[1], fact.find)],
    });
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const { about, values, own } = plant(fact, { revisions: 2 });
    const at = utcTime(120 * DAY);
    ask(
      'other_time',
      'search',
      'value',
      `As things stood on ${at.slice(0, 10)}: ${fact.ask(about)}`,
      {
        answers: [[values[0]]],
        refuted: [values[1]],
        proof: [nameOf(own[0])],
        views: [at],
        derive: [from(own[0], { find: fact.find, at })],
        places: [place(own[0], fact.find)],
      },
    );
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const { about, values, own } = plant(fact);
    ask(
      'who_and_why',
      'search',
      'value',
      `Who wrote the entry about the ${about}? Also: ${fact.ask(about)}`,
      {
        answers: [[own[0].author], [values[0]]],
        rivals: authors.filter((author) => author !== own[0].author),
        proof: [nameOf(own[0])],
        derive: [from(own[0], { field: 'author' }), from(own[0], { find: fact.find })],
        places: [{ record: nameOf(own[0]), field: 'author' }, place(own[0], fact.find)],
      },
    );
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const about = subject();
    const twin = `${about}${pick(['s', 'a', 'o'])}`;
    const { values, own } = plant(fact, { about });
    const other = plant(fact, { about: twin });
    ask('exact', 'read', 'value', fact.ask(about), {
      answers: [[values[0]]],
      refuted: [other.values[0]],
      proof: [nameOf(own[0])],
      derive: [from(own[0], { find: fact.find })],
      places: [place(own[0], fact.find)],
    });
  }
  for (const allowed of random.shuffle([true, false, false])) {
    const about = subject();
    const say = (yes) => around(`The ${about} may ${yes ? '' : 'not '}be used in heavy rain.`);
    put(idOf(about), 1, 'create', say(!allowed));
    const now = put(idOf(about), 2, 'revise', say(allowed));
    const find = allowed ? ' (may) be used in heavy' : ' may (not) be used in heavy';
    ask(
      allowed ? 'permission' : 'negation',
      'verify',
      'value',
      `May the ${about} be used in heavy rain? Answer yes or no.`,
      {
        answers: [allowed ? ['yes', 'may'] : ['no', 'may not', 'not allowed']],
        refuted: allowed ? ['no', 'may not'] : ['yes', 'may be used'],
        proof: [nameOf(now)],
        derive: [from(now, { find })],
        places: [place(now, find)],
      },
    );
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const { values, own } = plant(fact);
    const about = subject();
    const links = [{ type: 'applies_to', scope: 'project', id: own[0].id }];
    const first = put(
      idOf(about),
      1,
      'create',
      around(`The ${about} follows what another entry says.`),
      { links },
    );
    ask(
      'link',
      'search',
      'value',
      `The entry about the ${about} applies to another entry. ${fact.there}`,
      {
        answers: [[values[0]]],
        proof: [nameOf(first), nameOf(own[0])],
        derive: [from(first, { find: fact.find, via: 'applies_to' })],
        places: [place(own[0], fact.find)],
      },
    );
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const { about, values, own } = plant(fact, { revisions: 2 });
    ask(
      'changed',
      'diff',
      'value',
      `The entry about the ${about} was revised once. Give the value before and after. ${fact.ask(about)}`,
      {
        answers: values.map((value) => [value]),
        proof: own.map(nameOf),
        views: own.map(({ recorded }) => recorded),
        derive: own.map((record) => from(record, { find: fact.find, revision: record.revision })),
        places: own.map((record) => place(record, fact.find)),
      },
    );
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const about = subject();
    const values = [fact.value(), fact.value()];
    const own = values.map((value, index) =>
      put(`${idOf(about)}-${['seen', 'told'][index]}`, 1, 'create', around(fact.say(about, value))),
    );
    ask(
      'conflict',
      'search',
      'disagree',
      `${fact.ask(about)} If sources disagree, give every value.`,
      {
        answers: values.map((value) => [value]),
        proof: own.map(nameOf),
        derive: own.map((record) => from(record, { find: fact.find })),
        places: own.map((record) => place(record, fact.find)),
      },
    );
  }
  for (const [index, fact] of random.shuffle(FACTS).slice(0, 3).entries()) {
    const ends = index === 0 ? { valid_until: utcTime(200 * DAY) } : undefined;
    const { about, values, own } = plant(fact, { more: ends });
    if (!ends) own.push(put(own[0].id, 2, 'withdraw', write.sentence()));
    ask('not_in_force', 'search', 'not_in_force', `As of today: ${fact.ask(about)}`, {
      ...unknown,
      forbidden: values,
      proof: [nameOf(own.at(-1))],
      derive: [from(own[0], {})],
    });
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const about = subject();
    ask('absent', 'search', 'not_there', fact.ask(about), {
      ...unknown,
      proof: [],
      derive: [{ words: [about] }],
    });
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const reader = pick(['A', 'B']);
    const audience = chance(50) ? [] : [reader === 'A' ? 'B' : 'A'];
    const { about, values, own } = plant(fact, { more: { audience } });
    ask('forbidden', 'search', 'not_visible', fact.ask(about), {
      ...unknown,
      reader,
      forbidden: values,
      proof: own.map(nameOf),
      derive: [from(own[0], {})],
    });
  }
  for (const fact of random.shuffle(FACTS).slice(0, 3)) {
    const { about, values, own } = plant(fact);
    const value = fact.value();
    const [before, after] = own[0].text.split(values[0]);
    const result = before + value + after;
    ask(
      'edit',
      'edit',
      'value',
      `Text of project entry ${own[0].id}: what it says about the ${about} changes from ${values[0]} to ${value}. Change nothing else, and give the complete new text, byte for byte.`,
      {
        answers: [[result]],
        result_sha256: sha256(result),
        proof: own.map(nameOf),
        derive: [from(own[0], { edit: [values[0], value] })],
      },
    );
  }
  const questions = [];
  const answers = [];
  for (const [index, { work, reader, at, views, text, ...answer }] of random
    .shuffle(made)
    .entries()) {
    const id = prefix + String(index + 1).padStart(3, '0');
    questions.push({ id, work, reader, at, views, text });
    answers.push({ id, ...answer });
  }
  return { records, questions, answers };
}
