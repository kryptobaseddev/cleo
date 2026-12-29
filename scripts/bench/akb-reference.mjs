/**
 * T15831 offline pilot. Build the opted-in core first, then run
 * node scripts/bench/akb-reference.mjs [--t15634 <public out directory>].
 *
 * Known-key hits require the complete, correct reference body from the named
 * route. Discovery measures whether the intended section ranks first or in the
 * first three. Injection has no search. Characters are Unicode code points in
 * returned bodies, including misses and fallback, excluding envelope/metadata.
 * Search already returns bodies, so it incurs no second lookup.
 */
import { hash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Freeze prompts before running. Never generate queries from the ranked answers.
const prompts = {
  'knowledge-repair': 'How can I undo a repair using its receipt?',
  projection: 'Why has part of a response been withheld and how do I see the rest?',
  'task-creation': 'Can I turn a leaf with acceptance criteria into a parent?',
  'task-discovery': 'How can I find possible duplicates across an entire saga?',
  'task-relationships': 'How do I distinguish a dependency from a related item?',
  memory: 'How do I save a lesson just for this project?',
  'memory-jit': 'Which agent recorded a decision and has it been superseded?',
  'data-location': 'The old tasks database looks empty. Where are the live rows?',
  nexus: 'How can I check if the symbol index is stale before tracing callers?',
  orchestration: 'Who can approve a paused workflow?',
  playbooks: 'Where does a worker get its own checkout?',
  documents: 'How do I attach a file to a task and verify the bytes?',
  'human-render': 'How does a renderer choose between a tree and a table?',
  'spawn-tiers': 'What extra instructions does a tier 2 worker receive?',
  evidence: 'Which checks can prove a merged change passed CI?',
};

const template = fileURLToPath(
  new URL('../../packages/core/templates/CLEO-REFERENCE.md', import.meta.url),
);
const dist = new URL('../../packages/core/dist/', import.meta.url);
const compiled = (file) => import(new URL(file, dist).href);
const characters = (body) => (typeof body === 'string' ? [...body].length : 0);

// This build omits titles. A stale or unverifiable citation disqualifies the hit.
function citation(id, text) {
  return id + '@' + hash('sha256', JSON.stringify({ id, text }));
}

/** Compare both real readers against the public text, without crediting a fallback. */
export function scoreExact(expected, digest, baseline, pilot) {
  const { section, source, content } = expected;
  const matches = (r) => r?.section === section && r.source === source && r.content === content;
  const via = pilot?.reference?.via;
  return {
    section,
    injectHit: matches(baseline) && !baseline.reference,
    injectCharacters: characters(baseline?.content),
    akbHit:
      matches(pilot) &&
      via === 'akb' &&
      pilot.reference.source === digest &&
      pilot.reference.citation === citation(section, content),
    akbCharacters: characters(pilot?.content),
    fallback: via === 'canonical',
    parity: matches(baseline) && matches(pilot),
  };
}

/** Score only the returned order. Missing, duplicated or stale results must not earn a hit. */
export function scoreDiscovery(reader, sections, source, query, target) {
  let returned = 0;
  try {
    const hits = reader.search(query, 3);
    if (!Array.isArray(hits) || hits.length > 3) throw new Error();
    const ids = hits.map((hit) => hit.id);
    returned = hits.reduce((n, hit) => n + characters(hit.text), 0);
    if (
      new Set(ids).size !== hits.length ||
      hits.some(
        (hit) =>
          hit.source !== source ||
          !sections.has(hit.id) ||
          sections.get(hit.id) !== hit.text ||
          hit.citation !== citation(hit.id, hit.text),
      )
    ) {
      throw new Error();
    }
    return { rank: ids.includes(target) ? ids.indexOf(target) + 1 : null, characters: returned };
  } catch {
    return { rank: null, characters: returned, error: true };
  }
}

function summarize(rows) {
  const n = rows.length;
  const errors = rows.filter((r) => r.search.error).length;
  const rate = (match) => (errors === n ? null : rows.filter(match).length / n);
  const sum = (key) => rows.reduce((total, row) => total + Number(row[key]), 0);
  return {
    n,
    knownKey: {
      injectHitRate: sum('injectHit') / n,
      injectCharacters: sum('injectCharacters'),
      akbHitRate: sum('akbHit') / n,
      akbCharacters: sum('akbCharacters'),
      fallbacks: sum('fallback'),
      parityIncludingFallback: sum('parity'),
    },
    discovery: {
      hitAt1: rate((r) => r.search.rank === 1),
      hitAt3: rate((r) => r.search.rank !== null),
      characters: rows.reduce((total, r) => total + r.search.characters, 0),
      errors,
    },
    rows,
  };
}

// Read only a bounded regular file and verify its public identity before parsing.
function fixture(dir, name, digest) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(join(dir, name), flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 128 * 1024) throw new Error();
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== bytes.length || hash('sha256', bytes) !== digest) throw new Error();
    return JSON.parse(bytes.toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

function t15634(dir, source, rowsFor) {
  // Citations below are specific to this public reference revision.
  if (source !== '5e468b4f17b4f8e814940e7bb022384d7de1578571d3bb45880fbc615091f84c') {
    throw new Error();
  }
  const corpus = fixture(
    dir,
    'corpus.json',
    '315d7770dd41bc9ce0fb1c2358de6eb0750834289a9e7c9ff21a7d962a7d112f',
  );
  const cases = fixture(
    dir,
    'situations.json',
    '324050ac7194e1a950692c5c3ac59285f6c1501fd5dbf19e1c80e97f17198f7d',
  );
  const expected = cases.flatMap((c) => c.expected);
  const ids = new Set(corpus.map((entry) => entry.id));
  if (expected.some((id) => !ids.has(id))) throw new Error();

  // Only the unmodified primary queries are sent to search. These mappings
  // test the answerable intent, never recovery of the original kb-* records.
  const mapped = [
    ['sit-007', 'evidence', '333,400', 'Type checking with project references'],
    ['sit-064', 'playbooks', '265', 'Default worktree location'],
    ['sit-065', 'evidence', '328', 'Independent review per criterion on the current head'],
    ['sit-085', 'evidence', '328', 'Closing criteria after the reviewed commit changes'],
  ].map(([id, section, lines, rationale]) => {
    const { query } = cases.find((c) => c.id === id);
    if (!query.trim()) throw new Error();
    return { id, section, lines, rationale, query };
  });
  const direct = cases.filter((c) => c.expected.some((id) => Object.hasOwn(prompts, id)));
  return {
    cases: cases.length,
    triggerOnlyUnsupported: cases.filter((c) => c.type === 'trigger-only').length,
    expectedLabels: expected.length,
    distinctLabels: new Set(expected).size,
    directSectionCases: direct.length,
    originalHitRate: null,
    note: 'The four query mappings reuse two known keys. Original labels target knowledge records.',
    excludedPartial: 'sit-073 asks about jobs. Lines 202–210 only identify task records.',
    mappedQueries: summarize(rowsFor(mapped)),
  };
}

async function main() {
  const { values } = parseArgs({ options: { t15634: { type: 'string' } } });
  // No installed overrides or project sources. This child uses a regular file
  // as its home so an installed templates directory cannot exist beneath it.
  process.env.CLEO_HOME = template;
  delete process.env.CLEO_AKB_REFERENCE;
  const core = await compiled('injection.js');
  const text = readFileSync(template, 'utf8');
  const source = hash('sha256', text);
  const names = core.listInjectionSections(text);
  const sections = new Map(names.map((id) => [id, core.extractInjectionSection(text, id)]));
  if (
    names.length !== Object.keys(prompts).length ||
    names.some((id) => !Object.hasOwn(prompts, id) || !sections.get(id))
  ) {
    throw new Error();
  }
  const baseline = names.map((id) => core.readInjectionSection(id));
  process.env.CLEO_AKB_REFERENCE = '1';
  const exact = new Map(
    names.map((section, i) => {
      const expected = { section, source: template, content: sections.get(section) };
      const row = scoreExact(expected, source, baseline[i], core.readInjectionSection(section));
      return [section, row];
    }),
  );
  let reader;
  try {
    const { openBundledReference } = await compiled('templates/injection-sections.js');
    const opened = openBundledReference();
    if (JSON.stringify(opened.ids) === JSON.stringify([...names].sort())) reader = opened;
  } catch {
    // Preserve the exact-route fallback evidence even if the search reader is unavailable.
  }
  const rowsFor = (probes) =>
    probes.map((probe) => ({
      ...probe,
      ...exact.get(probe.section),
      search: scoreDiscovery(reader, sections, source, probe.query, probe.section),
    }));
  const probes = names.map((section) => ({ section, query: prompts[section] }));
  const reference = summarize(rowsFor(probes));
  const dir = values.t15634;
  const benchmark = dir === undefined ? undefined : t15634(dir, source, rowsFor);
  const report = {
    source,
    characters: 'Total body Unicode code points across all returned results, including misses.',
    comparison: 'Known keys on both routes. AKB-only search includes errors as misses.',
    searchAvailable: Boolean(reader),
    reference,
    t15634: benchmark,
  };
  process.stdout.write(JSON.stringify(report) + '\n');
  if (
    reference.knownKey.injectHitRate < 1 ||
    reference.knownKey.akbHitRate < 1 ||
    reference.discovery.errors ||
    benchmark?.mappedQueries.discovery.errors
  ) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch(() => {
    process.stderr.write('Check the opted-in core build, prompts and pinned public fixtures.\n');
    process.exitCode = 1;
  });
}
