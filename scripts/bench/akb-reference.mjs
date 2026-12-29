/**
 * T16047. Run the opted-in reference build, then
 * node scripts/bench/akb-reference.mjs [--t15634 <public out directory>]
 *   [--release <installed .19 @cleocode/cleo> --candidate <installed pilot @cleocode/cleo>].
 * The optional cost comparison executes trusted local packages only. It never installs them.
 * Exact lookup receives the key. Only discovery receives natural language, never the labels.
 * Counts in characters use Unicode code points in returned bodies, including misses.
 */
import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { loadavg, release, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

// Freeze prompts before running. Never generate queries from the ranked answers.
const prompts = {
  'card-worker': 'I was given one task. Which steps take me to a recorded result?',
  'card-reviewer': 'How do I judge one exact head and record my verdict?',
  'card-lead': 'I steer several agents. What do I check before a merge?',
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
  'session-commands': 'Why does a shell call not know which session it belongs to?',
  'output-contract': 'Which path reads the id of a record I just created?',
  'error-handling': 'What does exit code 80 mean?',
  'pre-complete-gate': 'How do I close a task that has no pull request?',
  evidence: 'Which checks can prove a merged change passed CI?',
};

const coreRoot = fileURLToPath(new URL('../../packages/core/', import.meta.url));
const characters = (body) => (typeof body === 'string' ? [...body].length : 0);
const fullBytes = (result) => Buffer.byteLength(JSON.stringify(result) ?? '');
const digest = (value) => hash('sha256', value);
const citation = (id, text) => id + '@' + digest(JSON.stringify({ id, text }));

/** Independent oracle: paired, whole-line markers, without the reader's extraction helpers. */
export function referenceBodies(text) {
  const sections = new Map();
  const pair =
    /^<!-- CLEO-INJECTION:section=([a-z0-9-]+) -->\r?\n([\s\S]*?)^<!-- \/CLEO-INJECTION:section=\1 -->\r?$/gm;
  for (const [, id, body] of text.matchAll(pair)) {
    if (sections.has(id) || !body.trim() || body.includes('CLEO-INJECTION:section='))
      throw new Error();
    sections.set(id, body.trim());
  }
  if (!sections.size || text.split('CLEO-INJECTION:section=').length !== 2 * sections.size + 1) {
    throw new Error();
  }
  return sections;
}

function inventory(root) {
  const template = join(root, 'templates', 'CLEO-REFERENCE.md');
  const bytes = readFileSync(template);
  const sections = referenceBodies(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (
    sections.size !== Object.keys(prompts).length ||
    [...sections.keys()].some((id) => !Object.hasOwn(prompts, id))
  )
    throw new Error();
  return { template, sections, source: digest(bytes) };
}

/** Existing public routing guidance, held out of the reference artifact. Right column only as input. */
export function routingProbes(reference, sections) {
  const table = reference.match(/^\| Section \| Load it when you \|\r?\n(?:^\|[^\n]*\n)+/m)?.[0];
  if (
    !table ||
    digest(table.replaceAll('\r\n', '\n')) !==
      '2108a7da55e39ae1ef933211e541bea4cc2cf80f63c3616334cf6e7ba5a38afa'
  )
    throw new Error();
  const probes = table
    .trim()
    .split('\n')
    .slice(2)
    .map((row) => {
      const [, keys, topic] = row.split('|');
      const expected = [...keys.matchAll(/\x60([a-z0-9-]+)\x60/g)].map((m) => m[1]);
      return { query: topic.trim(), expected };
    });
  const keys = probes.flatMap((p) => p.expected);
  if (
    keys.length !== sections.size ||
    new Set(keys).size !== keys.length ||
    keys.some((id) => !sections.has(id))
  )
    throw new Error();
  return probes;
}

function correct(result, section, body, file, source, enabled) {
  if (result?.section !== section || result.content !== body || result.source !== file)
    return false;
  const ref = result.reference;
  return enabled
    ? ref?.via === 'akb' && ref.source === source && ref.citation === citation(section, body)
    : !ref;
}

/** Compare both routes with independent canonical bodies. A fallback can have parity, never a hit. */
export function scoreExact(expected, source, baseline, pilot) {
  const { section, content, source: file } = expected;
  return {
    section,
    injectHit: correct(baseline, section, content, file, source, false),
    injectCharacters: characters(baseline?.content),
    injectBytes: fullBytes(baseline),
    akbHit: correct(pilot, section, content, file, source, true),
    akbCharacters: characters(pilot?.content),
    akbBytes: fullBytes(pilot),
    fallback: pilot?.reference?.via === 'canonical',
    parity: [baseline, pilot].every(
      (r) => r?.section === section && r.content === content && r.source === file,
    ),
  };
}

/** T15634 precision@3 has a fixed denominator. Only explicitly negative queries reward abstention. */
export function scoreDiscovery(reader, sections, source, query, target, forbidden = []) {
  const expected = typeof target === 'string' ? [target] : target;
  const row = { ids: [], rank: null, characters: 0, bytes: 0 };
  if (
    !Array.isArray(expected) ||
    new Set(expected).size !== expected.length ||
    expected.some((id) => !sections.has(id))
  )
    return { ...row, error: 'unlabelled' };
  try {
    const hits = reader.search(query, 3);
    if (!Array.isArray(hits) || hits.length > 3) throw new Error();
    row.bytes = fullBytes(hits);
    row.ids = hits.map((hit) => (sections.has(hit?.id) ? hit.id : null));
    row.characters = hits.reduce((n, hit) => n + characters(hit?.text), 0);
    if (new Set(row.ids).size !== hits.length || row.ids.includes(null))
      return { ...row, error: 'invalid-ids' };
    for (const hit of hits) {
      if (hit.reference?.via === 'canonical' || hit.via === 'canonical')
        return { ...row, error: 'fallback' };
      if (hit.source !== source) return { ...row, error: 'stale' };
      if (
        hit.title !== undefined ||
        hit.text !== sections.get(hit.id) ||
        hit.citation !== citation(hit.id, hit.text) ||
        !Number.isFinite(hit.score)
      )
        return { ...row, error: 'invalid-hit' };
    }
    if (!expected.length)
      return hits.length ? { ...row, error: 'unexpected' } : { ...row, abstained: true };
    if (row.ids.some((id) => forbidden.includes(id))) return { ...row, error: 'forbidden' };
    const index = row.ids.findIndex((id) => expected.includes(id));
    const relevant = row.ids.filter((id) => expected.includes(id)).length;
    return {
      ...row,
      rank: index < 0 ? null : index + 1,
      precisionAt3: relevant / 3,
      recallAt3: relevant / expected.length,
    };
  } catch (err) {
    return { ...row, error: err?.code === 'STALE_BASE' ? 'stale' : 'reader' };
  }
}

/** Keep errors in the denominator. Compare with the best query-independent one- and three-ID answers. */
export function scoreSuite(reader, sections, source, probes) {
  const rows = probes.map((p) => {
    const expected = typeof p.expected === 'string' ? [p.expected] : p.expected;
    return {
      ...p,
      expected,
      ...scoreDiscovery(reader, sections, source, p.query, expected, p.forbidden),
    };
  });
  const positives = rows.filter((r) => r.expected?.length && r.error !== 'unlabelled');
  const negatives = rows.filter((r) => r.expected?.length === 0 && r.error !== 'unlabelled');
  const n = positives.length;
  const mean = (fn) => (n ? positives.reduce((sum, row) => sum + Number(fn(row)), 0) / n : null);
  const weights = [...sections.keys()].map((id) => ({
    top: mean((r) => r.expected.includes(id)),
    recall: mean((r) => (r.expected.includes(id) ? 1 / r.expected.length : 0)),
  }));
  const constantTop = n ? Math.max(...weights.map((w) => w.top)) : null;
  const constantRecall = n
    ? weights
        .map((w) => w.recall)
        .sort((a, b) => b - a)
        .slice(0, 3)
        .reduce((a, b) => a + b, 0)
    : null;
  const topHitAccuracy = mean((r) => r.rank === 1);
  const recallAt3 = mean((r) => r.recallAt3 ?? 0);
  const errors = rows.filter((r) => r.error).length;
  const empty = positives.filter((r) => !r.ids.length).length;
  // Four mapped questions use just two keys: only top-1 can beat their constant recall ceiling.
  const beatsConstant =
    n > 0 &&
    topHitAccuracy > constantTop &&
    (constantRecall >= 1 - 1e-12 || recallAt3 > constantRecall + 1e-12);
  return {
    labelled: n,
    unlabelled: rows.filter((r) => r.error === 'unlabelled').length,
    negatives: negatives.length,
    ambiguous: positives.filter((r) => r.expected.length > 1).length,
    errors,
    empty,
    topHitAccuracy,
    hitAt3: mean((r) => r.rank !== null),
    precisionAt3: mean((r) => r.precisionAt3 ?? 0),
    precisionCeiling: mean((r) => Math.min(3, r.expected.length) / 3),
    recallAt3,
    constantTop,
    constantRecall,
    beatsConstant,
    passed: !errors && !empty && beatsConstant,
    characters: rows.reduce((s, r) => s + r.characters, 0),
    bytes: rows.reduce((s, r) => s + r.bytes, 0),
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

function t15634(dir, source, sections, reader) {
  // Audit the line references before admitting a different edition.
  const editions = [
    '5e468b4f17b4f8e814940e7bb022384d7de1578571d3bb45880fbc615091f84c',
    '0f99c0c2f9f4ed0f27483de0d91188ea828f43ed5e2b42e34b1dd4c5eda8d3a7',
  ];
  if (!editions.includes(source)) {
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
    return { id, expected: [section], lines, rationale, query };
  });
  const direct = cases.filter((c) => c.expected.some((id) => sections.has(id)));
  return {
    original92: {
      cases: cases.length,
      triggerOnlyUnsupported: cases.filter((c) => c.type === 'trigger-only').length,
      expectedLabels: expected.length,
      distinctLabels: new Set(expected).size,
      directSectionCases: direct.length,
      originalHitRate: null,
    },
    note: 'The four query mappings reuse two known keys. Original labels target knowledge records.',
    excludedPartial: 'sit-073 asks about jobs. Lines 202–210 only identify task records.',
    mappedQueries: scoreSuite(reader, sections, source, mapped),
  };
}

/** Score a trusted built core or isolated installation. Scope environment changes to synchronous reads. */
export async function scorePackage(corePath, fixtureDir) {
  const root = realpathSync(corePath);
  const { template, sections, source } = inventory(root);
  const names = [...sections.keys()];
  const load = (file) => import(pathToFileURL(join(root, 'dist', file)).href);
  const core = await load('injection.js');
  const saved = {
    CLEO_HOME: process.env.CLEO_HOME,
    CLEO_AKB_REFERENCE: process.env.CLEO_AKB_REFERENCE,
  };
  let rows;
  try {
    // A regular file used as home excludes installed templates. No checkout supplied.
    process.env.CLEO_HOME = template;
    delete process.env.CLEO_AKB_REFERENCE;
    const baseline = names.map((id) => core.readInjectionSection(id));
    process.env.CLEO_AKB_REFERENCE = '1';
    rows = names.map((section, i) =>
      scoreExact(
        { section, source: template, content: sections.get(section) },
        source,
        baseline[i],
        core.readInjectionSection(section),
      ),
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  let reader;
  try {
    const opened = (await load('templates/injection-sections.js')).openBundledReference();
    if (JSON.stringify(opened.ids) === JSON.stringify([...names].sort())) reader = opened;
  } catch {
    // Preserve explicit fallback evidence and fail the search checks below.
  }
  const heldOut = routingProbes(readFileSync(template, 'utf8'), sections);
  // A symbol graph request cannot be answered by a renderer contract.
  heldOut.find((p) => p.expected.includes('nexus')).forbidden = ['human-render'];
  const negatives = [
    { query: 'photosynthesis chloroplasts thylakoids', expected: [] },
    { query: 'exoplanet orbital eccentricity', expected: [] },
  ];
  const sum = (key) => rows.reduce((n, r) => n + Number(r[key]), 0);
  return {
    source,
    searchAvailable: Boolean(reader),
    units: 'UTF-8 JSON bytes and Unicode body code points. Search reports the entire top three.',
    knownKeys: {
      n: rows.length,
      injectHitRate: sum('injectHit') / rows.length,
      akbHitRate: sum('akbHit') / rows.length,
      fallbacks: sum('fallback'),
      parityIncludingFallback: sum('parity'),
      injectCharacters: sum('injectCharacters'),
      akbCharacters: sum('akbCharacters'),
      injectBytes: sum('injectBytes'),
      akbBytes: sum('akbBytes'),
      rows,
    },
    discovery: scoreSuite(
      reader,
      sections,
      source,
      names.map((id) => ({ query: prompts[id], expected: [id] })),
    ),
    routingSource:
      'CLEO-REFERENCE.md, routing table above the first section, which the index leaves out. Multi-section rows are sets. Negative prompts are synthetic.',
    heldOut: scoreSuite(reader, sections, source, [...heldOut, ...negatives]),
    t15634: fixtureDir === undefined ? undefined : t15634(fixtureDir, source, sections, reader),
  };
}

// The optional comparison takes trusted pre-installed package roots. Never
// resolve core from the scorer's checkout when measuring a packed CLI.
function packed(dir, previous) {
  const root = realpathSync(dir);
  const manifest = join(root, 'package.json');
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  const cli = join(root, 'bin', 'cleo.js');
  const sdk = createRequire(manifest).resolve('@cleocode/core/injection');
  const core = dirname(dirname(sdk));
  const metadata = JSON.parse(readFileSync(join(core, 'package.json'), 'utf8'));
  const stamp = JSON.parse(readFileSync(join(core, 'dist', 'build-provenance.json'), 'utf8'));
  const data = inventory(core);
  if (
    pkg.name !== '@cleocode/cleo' ||
    metadata.name !== '@cleocode/core' ||
    pkg.version !== metadata.version ||
    !/^[a-f0-9]{40}$/.test(stamp.gitHead) ||
    !root.endsWith(join('node_modules', '@cleocode', 'cleo')) ||
    !core.endsWith(join('node_modules', '@cleocode', 'core'))
  )
    throw new Error();
  if (previous) {
    if (
      pkg.version !== '2026.12.19' ||
      stamp.gitHead !== '68afca75d208e98baeb6b3ff9ff2c8b91f149d7a' ||
      data.source !== '50f618fb6eb76d04e6ea1aabe7a5c8e5d80c094af76932accad7178e2db2f4f6'
    )
      throw new Error();
  } else if (stamp.reference?.source !== data.source || data.source !== inventory(coreRoot).source)
    throw new Error();
  const provenance = {
    version: pkg.version,
    gitHead: stamp.gitHead,
    source: data.source,
    cli: digest(readFileSync(cli)),
    sdk: digest(readFileSync(sdk)),
  };
  return { cli, sdk, core, data, provenance };
}

// Run the public SDK in a clean child. A persistent client imports once and
// warms every key, then times read through complete JSON serialization.
const sdkClient = `
const {readInjectionSection}=await import(process.argv[1]);
const startupMs=performance.now();
const names=process.argv.slice(2);
if (names.length>1) for(const key of names) readInjectionSection(key);
for (const key of names) {
  const start=performance.now();
  const result=JSON.stringify(readInjectionSection(key));
  const elapsed=performance.now()-start;
  process.stdout.write(JSON.stringify({result,elapsed,startupMs,maxRssKiB:process.resourceUsage().maxRSS})+'\\n');
}
`;

function sample(mode, names, pkg, env, parsePeakRssKb) {
  const isCli = mode === 'cli' || mode === 'startup';
  const args = isCli
    ? [
        pkg.cli,
        ...(mode === 'startup'
          ? ['--version']
          : ['briefing', 'inject', '--section', names[0], '--output', 'json']),
      ]
    : [
        process.execPath,
        '--input-type=module',
        '-e',
        sdkClient,
        pathToFileURL(pkg.sdk).href,
        ...names,
      ];
  const start = performance.now();
  const child = spawnSync('/usr/bin/time', [process.platform === 'darwin' ? '-l' : '-v', ...args], {
    env,
    cwd: env.CLEO_ROOT,
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
    encoding: 'utf8',
  });
  const coldMs = performance.now() - start;
  const peak = parsePeakRssKb(child.stderr);
  const output = child.stdout ?? '';
  const lines = output.trimEnd().split('\n');
  return names.map((name, i) => {
    const failed = {
      error: 'process',
      wallMs: coldMs,
      peakRssKiB: peak,
      bytes: Buffer.byteLength(output),
    };
    if (child.status !== 0 || child.error || !peak) return failed;
    try {
      if (mode === 'startup') {
        return output.includes(pkg.provenance.version)
          ? {
              wallMs: coldMs,
              peakRssKiB: peak,
              bytes: Buffer.byteLength(output),
              characters: characters(output),
            }
          : { ...failed, error: 'version' };
      }
      if (!isCli && lines.length !== names.length) throw new Error();
      const message = isCli ? JSON.parse(output) : JSON.parse(lines[i]);
      const data = isCli ? message.data : JSON.parse(message.result);
      const warm = mode === 'persistentSdk';
      const result = {
        wallMs: warm ? message.elapsed : coldMs,
        peakRssKiB: warm ? message.maxRssKiB : peak,
        bytes: Buffer.byteLength(isCli ? output : message.result),
        characters: characters(data?.content),
        ...(!isCli && { startupMs: message.startupMs }),
      };
      if (
        (isCli && message.success !== true) ||
        !correct(
          data,
          name,
          pkg.data.sections.get(name),
          pkg.data.template,
          pkg.data.source,
          env.CLEO_AKB_REFERENCE === '1',
        )
      ) {
        return { ...result, error: data?.reference?.via === 'canonical' ? 'fallback' : 'mismatch' };
      }
      return result;
    } catch {
      return { ...failed, error: 'response' };
    }
  });
}

/** Report every operation independently. A failed pair cannot establish a speedup. */
export function comparison(samples, percentile) {
  const stats = (values) => {
    values.sort((a, b) => a - b);
    return { p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
  };
  const metrics = ['wallMs', 'peakRssKiB', 'bytes', 'characters'];
  if (samples.some((s) => s.startupMs !== undefined)) metrics.push('startupMs');
  const errors = samples.filter((s) => s.error).length;
  const summary =
    errors || !samples.length
      ? null
      : Object.fromEntries(metrics.map((key) => [key, stats(samples.map((s) => s[key]))]));
  return { errors, summary, samples };
}

/** Ratios are after/before. Report observed increases without inferring significance. */
export function paired(before, after, percentile) {
  if (
    before.errors ||
    after.errors ||
    !before.samples.length ||
    before.samples.length !== after.samples.length
  )
    return null;
  const ratios = {};
  const increases = [];
  for (const key of Object.keys(before.summary)) {
    const pairs = after.samples
      .map((r, i) => r[key] / before.samples[i][key])
      .sort((a, b) => a - b);
    if (pairs.some((r) => !Number.isFinite(r))) return null;
    ratios[key] = { p50: percentile(pairs, 0.5), p95: percentile(pairs, 0.95) };
    for (const p of ['p50', 'p95']) {
      if (after.summary[key][p] > before.summary[key][p]) increases.push(key + '.' + p);
    }
  }
  return { ratios, increases };
}

async function costs(previous, candidate) {
  const { collectHardwareInfo, DEFAULT_RUNS, parsePeakRssKb } = await import('./scorecard.mjs');
  const { percentile } = await import('./hot-commands.mjs');
  const environment = {
    ...collectHardwareInfo(),
    node: process.version,
    os: release(),
    load: loadavg(),
    started: new Date().toISOString(),
  };
  const root = mkdtempSync(join(tmpdir(), 'cleo-ref-'));
  try {
    const variants = ['release', 'off', 'on'].map((label) => {
      const env = sandboxEnvironment(join(root, label));
      delete env.NODE_OPTIONS;
      Object.assign(env, {
        PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
        CLEO_DISABLE_AUTO_SYNC: '1',
        CLEO_DISABLE_PRESENCE_REFRESH: '1',
        CLEO_DISABLE_MBX: '1',
        CLEO_DAEMON_DISABLE: '1',
        CLEO_AKB_REFERENCE: label === 'on' ? '1' : '0',
      });
      return { label, pkg: label === 'release' ? previous : candidate, env };
    });
    const names = [...candidate.data.sections.keys()];
    const operations = [];
    for (const mode of ['startup', 'cli', 'sdk', 'persistentSdk']) {
      const groups =
        mode === 'startup'
          ? [['--version']]
          : mode === 'persistentSdk'
            ? [names]
            : names.map((n) => [n]);
      for (const keys of groups) {
        const rows = keys.map(() => ({ release: [], off: [], on: [] }));
        for (let turn = 0; turn < DEFAULT_RUNS; turn++) {
          for (let j = 0; j < 3; j++) {
            const { label, pkg, env } = variants[(turn + j) % 3];
            const results = sample(mode, keys, pkg, env, parsePeakRssKb);
            for (const [i, result] of results.entries()) rows[i][label].push(result);
          }
        }
        rows.forEach((row, i) => {
          const release = comparison(row.release, percentile);
          const off = comparison(row.off, percentile);
          const on = comparison(row.on, percentile);
          operations.push({
            mode,
            section: keys[i],
            sameBody: previous.data.sections.get(keys[i]) === candidate.data.sections.get(keys[i]),
            release,
            off,
            on,
            offVsRelease: paired(release, off, percentile),
            onVsRelease: paired(release, on, percentile),
            onVsOff: paired(off, on, percentile),
          });
        });
      }
    }
    return {
      environment,
      release: previous.provenance,
      candidate: candidate.provenance,
      runs: DEFAULT_RUNS,
      fixture: 'Empty isolated homes. All keys, rotated build order. No filesystem cache flush.',
      timing:
        'Cold CLI and SDK include process startup and exit. Persistent SDK measures warm lookup through serialization, with cumulative process peak RSS. No daemon or MCP route.',
      ratios:
        'Per-trial after/before. Increases compare marginal p50 and p95. Different bodies are not equivalent workloads.',
      errors: operations.reduce((n, r) => n + r.release.errors + r.off.errors + r.on.errors, 0),
      operations,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      t15634: { type: 'string' },
      release: { type: 'string' },
      candidate: { type: 'string' },
    },
  });
  if ((values.release === undefined) !== (values.candidate === undefined)) throw new Error();
  const previous = values.release === undefined ? null : packed(values.release, true);
  const candidate = values.candidate === undefined ? null : packed(values.candidate, false);
  const report = await scorePackage(candidate?.core ?? coreRoot, values.t15634);
  report.costs = previous ? await costs(previous, candidate) : null;
  process.stdout.write(JSON.stringify(report) + '\n');
  if (
    report.knownKeys.injectHitRate < 1 ||
    report.knownKeys.akbHitRate < 1 ||
    !report.discovery.passed ||
    !report.heldOut.passed ||
    (report.t15634 && !report.t15634.mappedQueries.passed) ||
    report.costs?.errors
  ) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch(() => {
    process.stderr.write(
      'Check the opted-in core, routing labels, pinned fixtures and installed .19/pilot pair.\n',
    );
    process.exitCode = 1;
  });
}
