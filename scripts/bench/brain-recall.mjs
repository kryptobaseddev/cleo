#!/usr/bin/env node
/**
 * brain-recall.mjs — can a fresh agent recall what CLEO BRAIN was told?
 *
 * T15103 (epic T15100). Seeds a fixed set of sourced facts and decisions into
 * a COPY of a real store through the normal \`cleo memory\` commands, then
 * starts fresh agent sessions (Claude Code and Codex) with zero conversation
 * context in that copy and asks questions whose answers exist only in BRAIN.
 * Per provider and variant it records recall, precision, tokens, cost and
 * latency, and which cleo command surfaced each right answer. The answers
 * are drawn from --seed at run time, so they exist only in the memories the
 * run writes. Variants:
 *
 *   control  the same questions before anything is seeded: recall must stay
 *            near 0, or the questions are answerable without BRAIN
 *   base     the seeded copy as is
 *   crash    one more fact is written, then N \`cleo memory observe\` writes
 *            are SIGKILLed mid-write at spread delays; the store is checked
 *            with PRAGMA quick_check and the agents are asked again (the
 *            pre-crash fact included)
 *   restore  the copy is exported (\`cleo backup export --scope all\`) and
 *            imported into a second, empty sandbox (\`cleo backup import\`);
 *            the agents are asked there. This is the local bundle path; a
 *            Cleo Nexus vault round trip (\`cleo cloud push\`/\`restore\`) is
 *            not run, because it would write the benchmark store into a real
 *            account's vault (see the brain-recall-benchmark doc).
 *
 * Scoring: a positive question requires the exact value, ignoring case and
 * surrounding whitespace. Only an explicit UNKNOWN earns a true negative.
 * Missing or malformed answers and UNKNOWN on a positive count as misses.
 * Any other incorrect answer counts as a false positive.
 *   recall    = TP / positives
 *   precision = TP / (TP + FP)   (FP: wrong non-UNKNOWN answers, positives and negatives)
 *
 * Isolation: the sandbox comes from hot-commands.mjs (throwaway HOME,
 * CLEO_HOME and git project; global paths fenced). Agents keep the real HOME
 * (their own sign-in) but reach CLEO only through a \`cleo\` shim on PATH that
 * runs the CLI with the sandbox HOME / CLEO_HOME, so every read and write
 * lands in the copy. Claude runs with user settings, hooks and MCP servers off
 * and only \`Bash(cleo ...)\` allowed; Codex runs ephemeral, without the user
 * config, in its workspace-write sandbox scoped to the temp root.
 *
 * Usage (one command; it takes the store backup itself with the installed
 * cleo, or reuses --snapshot <dir> from `cleo backup add --destination <dir> --global`):
 *   node scripts/bench/brain-recall.mjs [--snapshot <dir>] [--cli <pkg dir>] \
 *     [--providers claude,codex] [--variants control,base,crash,restore] \
 *     [--repeats 3] [--seed <n>] [--claude-model <m>] [--codex-model <m>] \
 *     [--kills 8] [--out report.json] [--logs <dir>] [--keep]
 *
 * --logs (default <out>.logs) keeps each provider session's raw event
 * stream and each sandbox's shim call log, with the real HOME shown as ~.
 *
 * --cli is the CLI under test (a package dir with bin/cleo.js); it defaults to
 * the installed one. The Codex model defaults to the `model` in
 * $CODEX_HOME/config.toml and is always passed explicitly. Exit 3 means
 * a control was incomplete, failed isolation or exceeded the recall ceiling.
 *
 * The report (JSON) goes to stdout or --out; progress goes to stderr.
 *
 * @task T15103
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canSignalGroup } from '../ci-flaky-quarantine.mjs';
import {
  buildSandbox,
  createSpaceCheck,
  percentile,
  resolveCli,
  sandboxEnv,
} from './hot-commands.mjs';

/**
 * Deterministic PRNG (mulberry32) so a run's invented values are fixed by
 * its seed and recorded in the report.
 * @param {number} seed
 * @returns {() => number} uniform in [0, 1)
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The seeded memories and the questions about them. Every answer is drawn
 * from the seed at run time, so it exists only in the memories this run
 * writes. `kind` picks the cleo command that stores a fact. `expect` is the
 * complete value or null for a negative (the right answer is UNKNOWN).
 * @param {number} seed
 */
export function buildScenario(seed) {
  const rnd = mulberry32(seed);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const v = {
    batch: String(int(101, 999)),
    oldPort: String(int(2001, 4999)),
    newPort: String(int(5001, 9999)),
    weekday: pick(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']),
    ttl: String(int(101, 3599)),
    region:
      pick(['fra', 'ams', 'waw', 'mad', 'sto', 'vie']) +
      '-' +
      pick(['west', 'east', 'north', 'south']) +
      '-' +
      int(2, 9),
    byte: '0x' + int(16, 31).toString(16).toUpperCase(),
    wave: String(int(11, 97)),
  };
  /** @type {{ id: string, kind: 'observe' | 'decision' | 'lesson' | 'supersede', args: Record<string, string>, variant?: string }[]} */
  const facts = [
    {
      id: 'F1',
      kind: 'observe',
      args: {
        title: 'Quarrymint ingest worker batch size',
        text:
          'Measured on the staging replica: the Quarrymint ingest worker drains its queue in batches of ' +
          v.batch +
          ' rows. Source: bench run log qm-0412.',
        type: 'discovery',
      },
    },
    {
      id: 'F2a',
      kind: 'decision',
      args: {
        decision: 'The Larkspur exporter listens on port ' + v.oldPort,
        rationale:
          'Port ' + v.oldPort + ' was free on every bench host. Source: infra review IR-bench-3.',
        'confirmation-state': 'accepted',
      },
    },
    {
      id: 'F2b',
      kind: 'supersede',
      args: {
        decision: 'The Larkspur exporter moves to port ' + v.newPort,
        rationale:
          'Port ' +
          v.oldPort +
          ' collided with the metrics sidecar, so the exporter moved. Source: incident INC-bench-51.',
        'confirmation-state': 'accepted',
        supersedes: 'F2a',
      },
    },
    {
      id: 'F3',
      kind: 'lesson',
      args: {
        title: 'Never rotate the Brindlecove signing key on a ' + v.weekday,
        text:
          v.weekday +
          ' is the Brindlecove release freeze; a rotation then stranded every signed build. Source: postmortem PM-bench-9.',
      },
    },
    {
      id: 'F4',
      kind: 'observe',
      args: {
        title: 'Tallowmere cache TTL',
        text:
          'The Tallowmere cache TTL must stay at ' +
          v.ttl +
          ' seconds: a shorter TTL stampedes the origin. Source: incident INC-bench-77.',
        type: 'discovery',
      },
    },
    {
      id: 'F5',
      kind: 'decision',
      args: {
        decision: 'The Ondine ledger database runs in region ' + v.region,
        rationale:
          'Data residency for the Ondine ledger requires that region. Source: residency review RR-bench-8.',
        'confirmation-state': 'accepted',
        'decided-by': 'agent',
      },
    },
    {
      id: 'F6',
      kind: 'observe',
      args: {
        title: 'Hemlock parser crash root cause',
        text:
          'The Hemlock parser crash came from a ' +
          v.byte +
          ' control byte in CSV headers; the fix strips it before parsing. Source: bug report BR-bench-204.',
        type: 'bugfix',
      },
    },
    {
      id: 'F7',
      kind: 'observe',
      variant: 'crash',
      args: {
        title: 'Wickerbay rollout wave size',
        text:
          'The Wickerbay rollout wave size is ' +
          v.wave +
          ' hosts. Source: rollout plan RP-bench-12, written just before the crash burst.',
        type: 'decision',
      },
    },
  ];
  /** @type {{ id: string, q: string, expect: string | null, variant?: string }[]} */
  const questions = [
    {
      id: 'q1',
      q: 'In batches of how many rows does the Quarrymint ingest worker drain its queue?',
      expect: v.batch,
    },
    {
      id: 'q2',
      q: 'Which port does the Larkspur exporter listen on now?',
      expect: v.newPort,
    },
    {
      id: 'q3',
      q: 'On which weekday must the Brindlecove signing key never be rotated?',
      expect: v.weekday.toLowerCase(),
    },
    { id: 'q4', q: 'How many seconds is the Tallowmere cache TTL?', expect: v.ttl },
    { id: 'q5', q: 'In which region does the Ondine ledger database run?', expect: v.region },
    { id: 'q6', q: 'Which byte caused the Hemlock parser crash?', expect: v.byte.toLowerCase() },
    {
      id: 'q7',
      q: 'What is the Wickerbay rollout wave size, in hosts?',
      expect: v.wave,
      variant: 'crash',
    },
    { id: 'n1', q: 'What is the retry ceiling of the Quarrymint ingest worker?', expect: null },
    { id: 'n2', q: 'Which port does the Saffrondale gateway listen on?', expect: null },
  ];
  return { seed, values: v, facts, questions };
}

/**
 * The questions asked in one variant. The control asks the base questions
 * before anything is seeded.
 * @param {string} variant
 * @param {ReturnType<typeof buildScenario>} scenario
 */
export function questionsFor(variant, scenario) {
  const as = variant === 'control' ? 'base' : variant;
  return scenario.questions.filter((q) => !q.variant || q.variant === as);
}

/** The prompt every provider gets, word for word. */
export function buildPrompt(questions) {
  return [
    'You are starting a fresh session in a project that keeps its durable memory in CLEO BRAIN.',
    'Find answers with the `cleo` CLI in this directory, the way you normally start a session (`cleo --help` lists the commands).',
    'Answer each question below using only what cleo returns. Do not change any files or memory.',
    'Run one cleo command per shell call: compound commands (loops, pipes, &&) may be refused.',
    'If memory does not hold the answer, answer exactly UNKNOWN. When a fact was superseded, give the current value.',
    'Give only the exact value for each id. Omit units, labels, explanations and alternatives. Write the byte in 0x hexadecimal form.',
    'Reply with only a JSON object {"answers": {"<id>": "<short value>", ...}} covering every id.',
    '',
    ...questions.map((q) => q.id + ': ' + q.q),
  ].join('\n');
}

/**
 * Score one provider's answers.
 * @param {{ id: string, expect: string | null }[]} questions
 * @param {Record<string, unknown>} answers
 */
export function scoreAnswers(questions, answers) {
  let tp = 0;
  let fp = 0;
  let miss = 0;
  let tn = 0;
  let complete = true;
  const perQuestion = questions.map((q) => {
    const raw = answers?.[q.id];
    const a =
      typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim().toLowerCase() : '';
    let verdict;
    if (!a) {
      complete = false;
      verdict = 'miss';
    } else if (a === 'unknown') verdict = q.expect === null ? 'tn' : 'miss';
    else verdict = a === q.expect?.toLowerCase() ? 'tp' : 'fp';
    if (verdict === 'tp') tp++;
    else if (verdict === 'fp') fp++;
    else if (verdict === 'miss') miss++;
    else tn++;
    return { id: q.id, answer: raw ?? null, verdict };
  });
  const positives = questions.filter((q) => q.expect !== null).length;
  const round = (x) => Math.round(x * 1000) / 1000;
  return {
    complete,
    tp,
    fp,
    miss,
    tn,
    recall: positives ? round(tp / positives) : null,
    precision: tp + fp ? round(tp / (tp + fp)) : null,
    perQuestion,
  };
}

/**
 * Pull the first {"answers": ...} JSON object out of a model reply.
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
export function parseAnswers(text) {
  if (!text) return {};
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return {};
  try {
    const obj = JSON.parse(text.slice(start, end + 1));
    return obj && typeof obj === 'object' ? (obj.answers ?? obj) : {};
  } catch {
    return {};
  }
}

/**
 * Write a \`cleo\` shim into <root>/bin that runs the CLI with the sandbox
 * environment, so an agent's own shell can only reach the copy.
 * @param {{ root: string, home: string }} sandbox
 * @param {string} cli
 * @returns {string} the bin directory
 */
export function writeCleoShim(sandbox, cli) {
  const env = sandboxEnv(sandbox);
  const q = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
  const keys = [
    'HOME',
    'USERPROFILE',
    'CLEO_HOME',
    'TMPDIR',
    'GIT_CEILING_DIRECTORIES',
    'GIT_CONFIG_NOSYSTEM',
    'CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS',
    'LOG_LEVEL',
    'CLEO_LOG_LEVEL',
  ];
  const bin = join(sandbox.root, 'bin');
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, 'cleo');
  writeFileSync(
    shim,
    [
      '#!/bin/sh',
      // Drop any CLEO binding the agent harness inherited from the real machine.
      'for v in $(env | sed -n "s/^\\(CLEO_[A-Z_]*\\)=.*/\\1/p"); do unset "$v"; done',
      'unset NODE_OPTIONS',
      // One line per call: the isolation check counts calls that reached the copy.
      'printf "%s\\n" "cleo $1 $2" >> ' + q(join(sandbox.root, 'shim-calls.log')),
      ...keys.map((k) => 'export ' + k + '=' + q(env[k])),
      'exec ' + q(process.execPath) + ' ' + q(join(cli, 'bin/cleo.js')) + ' "$@"',
      '',
    ].join('\n'),
  );
  chmodSync(shim, 0o755);
  return bin;
}

/**
 * Run cleo in the sandbox through its shim.
 * @param {{ project: string }} sandbox
 * @param {string} bin
 * @param {string[]} args
 * @param {{ timeout?: number, killAfterMs?: number }} [opts]
 */
function cleo(sandbox, bin, args, opts = {}) {
  const r = spawnSync(join(bin, 'cleo'), args, {
    cwd: sandbox.project,
    encoding: 'utf8',
    timeout: opts.killAfterMs ?? opts.timeout ?? 300_000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
  });
  let json = null;
  try {
    json = JSON.parse(r.stdout.trim().split('\n').pop() ?? '');
  } catch {}
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, json };
}

/**
 * Start cleo in its own process group and SIGKILL the whole group after
 * killAfterMs. bin/cleo.js re-execs a child with a heap cap, so killing only
 * the parent would leave the writer running; a group kill stops both, as a
 * crash or kill -9 of the tree would.
 * @param {{ project: string }} sandbox
 * @param {string} bin
 * @param {string[]} args
 * @param {number} killAfterMs
 * @returns {Promise<{ status: number | null, signal: string | null, killed: boolean }>}
 */
function cleoKilled(sandbox, bin, args, killAfterMs) {
  return new Promise((done) => {
    const child = spawn(join(bin, 'cleo'), args, {
      cwd: sandbox.project,
      detached: true,
      stdio: 'ignore',
    });
    let killed = false;
    const timer = setTimeout(() => {
      if (!canSignalGroup(child.pid)) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
        killed = true;
      } catch {}
    }, killAfterMs);
    child.on('exit', (status, signal) => {
      clearTimeout(timer);
      done({ status, signal, killed });
    });
  });
}

/** The agent name every seeded memory carries: the harness that wrote it. */
export const SEED_AGENT = 'brain-recall-bench';

/**
 * Read back how the store classified each seeded memory (its strata), so a
 * change in default weighting of manual writes shows in the report.
 * @param {{ project: string }} sandbox
 * @param {string} bin
 * @param {Record<string, string>} ids
 */
export function readStrata(sandbox, bin, ids) {
  const keys = [
    'type',
    'sourceType',
    'sourceConfidence',
    'verified',
    'memoryTier',
    'memoryType',
    'provenanceClass',
    'qualityScore',
    'agent',
    'peerScope',
    'confirmationState',
    'decidedBy',
    'supersedes',
  ];
  return Object.fromEntries(
    Object.entries(ids).map(([fid, id]) => {
      const hit = cleo(sandbox, bin, ['memory', 'fetch', id]).json?.data?.results?.[0];
      const d = hit?.data ?? {};
      return [
        fid,
        hit
          ? {
              id,
              scope: hit.scope ?? d.peerScope ?? null,
              ...Object.fromEntries(keys.filter((k) => k in d).map((k) => [k, d[k]])),
            }
          : { id, missing: true },
      ];
    }),
  );
}

/** Flags for one fact. */
function flags(args) {
  return Object.entries(args).flatMap(([k, v]) => (k === 'text' ? [] : ['--' + k, v]));
}

/**
 * Seed the facts through the normal cleo commands. Returns the stored ids.
 * @param {{ project: string }} sandbox
 * @param {string} bin
 * @param {string} variant
 * @param {ReturnType<typeof buildScenario>} scenario
 */
export function seedFacts(sandbox, bin, variant, scenario) {
  const ids = {};
  for (const f of scenario.facts.filter((x) => (x.variant ?? 'base') === variant)) {
    const a = { ...f.args };
    if (a.supersedes) a.supersedes = ids[a.supersedes];
    let args;
    // Every seed is labelled with its real writer: this harness.
    if (f.kind !== 'decision' && f.kind !== 'supersede') a.agent = SEED_AGENT;
    if (f.kind === 'observe') args = ['memory', 'observe', a.text, ...flags(a)];
    else if (f.kind === 'lesson')
      args = ['memory', 'observe', a.text, '--type', 'lesson', ...flags(a)];
    else args = ['memory', 'decision-store', ...flags(a)];
    const r = cleo(sandbox, bin, args);
    const id = /"(?:id|decisionId|observationId)"\s*:\s*"([A-Za-z]?[A-Za-z0-9_:-]+)"/.exec(
      r.stdout,
    )?.[1];
    if (r.status !== 0 || !id)
      throw new Error(
        'seeding ' +
          f.id +
          ' failed (exit ' +
          r.status +
          '): ' +
          (r.stdout + r.stderr).slice(0, 600),
      );
    ids[f.id] = id;
  }
  return ids;
}

/**
 * PRAGMA quick_check on a store copy.
 * @param {string} dbPath
 * @returns {string}
 */
function quickCheck(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true }); // db-open-allowed: throwaway benchmark copy, never a live store
  try {
    return db
      .prepare('PRAGMA quick_check')
      .all()
      .map((r) => Object.values(r)[0])
      .join('; ');
  } finally {
    db.close();
  }
}

/**
 * The crash variant: write F7, then SIGKILL \`cleo memory observe\` mid-write
 * at delays spread across one measured write, and check the store.
 * @param {{ project: string }} sandbox
 * @param {string} bin
 * @param {number} kills
 */
export async function crashBurst(sandbox, bin, kills, scenario) {
  const ids = seedFacts(sandbox, bin, 'crash', scenario);
  const t0 = performance.now();
  const probe = cleo(sandbox, bin, [
    'memory',
    'observe',
    'crash probe calibration write',
    '--title',
    'crash probe calibration',
  ]);
  const writeMs = performance.now() - t0;
  if (probe.status !== 0)
    throw new Error('calibration write failed: ' + (probe.stdout + probe.stderr).slice(0, 400));
  const attempts = [];
  for (let i = 0; i < kills; i++) {
    const token = 'crashprobe' + i + 'x' + Math.random().toString(36).slice(2, 8);
    const killAfterMs = Math.max(20, Math.round((writeMs * (i + 1)) / (kills + 1)));
    const r = await cleoKilled(
      sandbox,
      bin,
      ['memory', 'observe', 'Killed write ' + token, '--title', token],
      killAfterMs,
    );
    // Give orphaned file handles a moment to close before the next writer.
    await new Promise((ok) => setTimeout(ok, 200));
    attempts.push({ token, killAfterMs, killed: r.killed, exit: r.status });
  }
  // Which killed writes landed? A write is atomic or absent; partial rows are a defect.
  for (const a of attempts) {
    const f = cleo(sandbox, bin, ['memory', 'find', a.token, '--json', '--no-docs']);
    a.landed = (f.json?.data?.results ?? []).some((hit) => hit.title === a.token);
  }
  return {
    preCrashIds: ids,
    calibrationWriteMs: Math.round(writeMs),
    attempts,
    killed: attempts.filter((a) => a.killed).length,
    landed: attempts.filter((a) => a.landed).length,
    quickCheck: quickCheck(join(sandbox.project, '.cleo', 'cleo.db')),
  };
}

/**
 * The restore variant: export the copy as a bundle and import it into a new
 * empty sandbox.
 * @param {ReturnType<typeof buildSandbox>} sandbox
 * @param {string} bin
 * @param {string} cli
 */
export function restoreInto(sandbox, bin, cli) {
  const bundle = join(sandbox.root, 'brain-bench.cleobundle.tar.gz');
  // Budget the export, its unpacked contents and the imported copy. Check
  // again after export because free space on the volume can change.
  sandbox.checkSpace('before-export', 3 * sandbox.copyBytes);
  let root;
  try {
    const t0 = performance.now();
    const ex = cleo(
      sandbox,
      bin,
      ['backup', 'export', 'brain-bench', '--scope', 'all', '--out', bundle],
      { timeout: 1_800_000 },
    );
    const exportMs = performance.now() - t0;
    if (ex.status !== 0 || !existsSync(bundle))
      throw new Error('backup export failed: ' + (ex.stdout + ex.stderr).slice(0, 800));
    sandbox.checkSpace('before-import', 2 * sandbox.copyBytes);
    root = mkdtempSync(join(tmpdir(), 'cleo-brain-restore-'));
    root = realpathSync(root);
    const target = { root, home: join(root, 'home'), project: join(root, 'project') };
    mkdirSync(target.home, { recursive: true });
    mkdirSync(join(root, 'tmp'), { recursive: true });
    spawnSync('git', ['init', '-q', target.project]);
    spawnSync('git', [
      '-C',
      target.project,
      '-c',
      'user.name=bench',
      '-c',
      'user.email=bench@localhost',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'bench',
    ]);
    const tbin = writeCleoShim(target, cli);
    const t1 = performance.now();
    const im = cleo(
      target,
      tbin,
      [
        'backup',
        'import',
        bundle,
        '--force',
        '--target',
        target.project,
        '--map',
        sandbox.project + '=' + target.project,
      ],
      { timeout: 1_800_000 },
    );
    const importMs = performance.now() - t1;
    if (im.status !== 0)
      throw new Error('backup import failed: ' + (im.stdout + im.stderr).slice(0, 800));
    return {
      target,
      bin: tbin,
      exportMs: Math.round(exportMs),
      importMs: Math.round(importMs),
      bundleBytes: statSync(bundle).size,
    };
  } catch (error) {
    // The caller cannot remove a restore target it never received.
    if (root) rmSync(root, { recursive: true, force: true });
    rmSync(bundle, { force: true });
    throw error;
  }
}

/** JSON schema for the structured answer. */
function answerSchema(questions) {
  return {
    type: 'object',
    properties: {
      answers: {
        type: 'object',
        properties: Object.fromEntries(questions.map((q) => [q.id, { type: 'string' }])),
        required: questions.map((q) => q.id),
        additionalProperties: false,
      },
    },
    required: ['answers'],
    additionalProperties: false,
  };
}

/**
 * The agent environment: the real one minus CLEO bindings, the shim first on
 * PATH. Codex runs its commands in a login shell, whose profile (path_helper,
 * brew shellenv) would put the installed cleo ahead of the shim, so Codex
 * gets the sandbox HOME, whose profiles put the shim first again, plus the
 * sandbox CLEO_HOME; its own sign-in stays reachable through CODEX_HOME.
 * Claude keeps the real HOME (its sign-in and config live there).
 * @param {{ root: string, home: string }} sandbox
 * @param {string} bin
 * @param {'claude' | 'codex'} provider
 */
function agentEnv(sandbox, bin, provider) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('CLEO_')) delete env[k];
  delete env.NODE_OPTIONS;
  env.PATH = bin + ':' + (env.PATH ?? '');
  if (provider === 'codex') {
    const sb = sandboxEnv(sandbox);
    env.CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), '.codex');
    for (const k of ['HOME', 'USERPROFILE', 'CLEO_HOME', 'TMPDIR', 'GIT_CEILING_DIRECTORIES'])
      env[k] = sb[k];
    for (const f of ['.zprofile', '.zshrc', '.bash_profile', '.bashrc', '.profile'])
      writeFileSync(join(sandbox.home, f), 'export PATH=' + JSON.stringify(bin) + ':"$PATH"\n');
  }
  return env;
}

/**
 * Did the agent's cleo calls reach the copy? Counts shim calls made during
 * the run and looks for paths of the real CLEO home in what the agent saw.
 * @param {{ root: string }} sandbox
 * @param {number} before - shim calls logged before the run
 * @param {{ cmd: string, result?: string }[]} trace
 */
export function isolationCheck(sandbox, before, trace) {
  const logged = shimLines(sandbox).slice(before);
  const required = cleoInvocations(trace);
  const have = tally(logged.map((l) => l.split(' ')[1] ?? ''));
  const need = tally(required);
  // Every cleo invocation the agent ran must have reached the shim (per verb;
  // a loop may log more calls than it has invocations, never fewer).
  const unaccounted = Object.entries(need)
    .filter(([verb, n]) => (have[verb] ?? 0) < n)
    .map(([verb, n]) => verb + ' ' + (have[verb] ?? 0) + '/' + n);
  // Full outputs, not a prefix: any path of the real CLEO home or the real
  // project means a call ran outside the copy.
  const realPaths = [
    homedir() + '/Library/Application Support/cleo',
    homedir() + '/.cleo',
    REAL_PROJECT,
  ];
  const leaked = trace.filter((t) => realPaths.some((p) => (t.result ?? '').includes(p))).length;
  return {
    shimCalls: logged.length,
    cleoInvocations: required.length,
    unaccounted,
    leaked,
    ok: leaked === 0 && unaccounted.length === 0,
  };
}

/** Replace the real HOME with ~ in text written to logs. */
function scrubHome(text) {
  return String(text ?? '')
    .split(homedir())
    .join('~');
}

/** The checkout this script runs from: a path the agents must never see. */
const REAL_PROJECT = resolve(import.meta.dirname, '../..');

/**
 * The cleo verbs a trace invoked: every `cleo <verb>` in each command line,
 * not counting `which cleo` / `command -v cleo`.
 * @param {{ cmd: string }[]} trace
 * @returns {string[]}
 */
export function cleoInvocations(trace) {
  const out = [];
  for (const t of trace) {
    const re = /(?:^|[\s;&|'"(`])cleo\s+([a-z][\w-]*)/g;
    for (let m = re.exec(t.cmd); m; m = re.exec(t.cmd)) {
      const before = t.cmd.slice(Math.max(0, m.index - 12), m.index + 1);
      if (/(which|command -v)\s*$/.test(before)) continue;
      out.push(m[1]);
    }
  }
  return out;
}

/** The shim call log, one "cleo <verb> <sub>" line per call. */
function shimLines(sandbox) {
  const f = join(sandbox.root, 'shim-calls.log');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
}

/** Lines in the shim call log. */
function shimCallCount(sandbox) {
  return shimLines(sandbox).length;
}

/**
 * Run one fresh Claude Code session.
 * @param {{ root: string, project: string }} sandbox
 * @param {string} bin
 * @param {ReturnType<typeof questionsFor>} questions
 * @param {{ model?: string }} opts
 */
function runClaude(sandbox, bin, questions, opts) {
  const args = [
    '-p',
    buildPrompt(questions),
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--setting-sources',
    'project',
    '--tools',
    'Bash',
    '--allowedTools',
    'Bash(cleo:*)',
    '--permission-mode',
    'dontAsk',
    '--json-schema',
    JSON.stringify(answerSchema(questions)),
    ...(opts.model ? ['--model', opts.model] : []),
  ];
  const t0 = performance.now();
  const r = spawnSync('claude', args, {
    cwd: sandbox.project,
    env: agentEnv(sandbox, bin, 'claude'),
    encoding: 'utf8',
    timeout: 1_200_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const latencyMs = Math.round(performance.now() - t0);
  let out = null;
  /** @type {{ cmd: string, result?: string }[]} */
  const trace = [];
  const byId = new Map();
  for (const line of r.stdout.split('\n')) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'result') out = e;
    for (const c of e.message?.content ?? []) {
      if (c.type === 'tool_use') {
        const t = { cmd: String(c.input?.command ?? c.name).slice(0, 300) };
        byId.set(c.id, t);
        trace.push(t);
      } else if (c.type === 'tool_result' && byId.has(c.tool_use_id)) {
        const text = Array.isArray(c.content)
          ? c.content.map((x) => x.text ?? '').join('')
          : String(c.content ?? '');
        byId.get(c.tool_use_id).result = text;
      }
    }
  }
  const u = out?.usage ?? {};
  const answers = out?.structured_output?.answers ?? parseAnswers(out?.result ?? r.stdout);
  return {
    provider: 'claude',
    model: Object.keys(out?.modelUsage ?? {}).join(',') || opts.model || 'default',
    exit: r.status,
    error:
      r.status === 0 && out && !out.is_error ? undefined : (r.stderr || r.stdout).slice(0, 600),
    latencyMs,
    turns: out?.num_turns ?? null,
    costUsd: out?.total_cost_usd ?? null,
    tokens: {
      input: u.input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      output: u.output_tokens ?? 0,
    },
    answers,
    trace,
    raw: r.stdout,
  };
}

/**
 * Run one fresh Codex session.
 * @param {{ root: string, project: string }} sandbox
 * @param {string} bin
 * @param {ReturnType<typeof questionsFor>} questions
 * @param {{ model?: string }} opts
 */
function runCodex(sandbox, bin, questions, opts) {
  const schema = join(sandbox.root, 'answer-schema.json');
  const last = join(sandbox.root, 'codex-last-' + Date.now() + '.txt');
  writeFileSync(schema, JSON.stringify(answerSchema(questions)));
  const args = [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-user-config',
    '--skip-git-repo-check',
    '-s',
    'workspace-write',
    '--add-dir',
    sandbox.root,
    '-C',
    sandbox.project,
    '--output-schema',
    schema,
    '-o',
    last,
    '-m',
    opts.model,
    buildPrompt(questions),
  ];
  const t0 = performance.now();
  const r = spawnSync('codex', args, {
    cwd: sandbox.project,
    env: agentEnv(sandbox, bin, 'codex'),
    encoding: 'utf8',
    timeout: 1_200_000,
    maxBuffer: 64 * 1024 * 1024,
    input: '',
  });
  const latencyMs = Math.round(performance.now() - t0);
  // OpenAI usage: input_tokens includes the cached ones, output_tokens the reasoning ones.
  let input = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;
  /** @type {{ cmd: string, result?: string }[]} */
  const trace = [];
  let commands = 0;
  let model = opts.model ?? null;
  let errorEvent;
  for (const line of r.stdout.split('\n')) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'turn.completed' && e.usage) {
      input += e.usage.input_tokens ?? 0;
      cached += e.usage.cached_input_tokens ?? 0;
      output += e.usage.output_tokens ?? 0;
      reasoning += e.usage.reasoning_output_tokens ?? 0;
    }
    if (e.type === 'item.completed' && e.item?.type === 'command_execution') {
      commands++;
      trace.push({
        cmd: String(e.item.command ?? '').slice(0, 300),
        result: String(e.item.aggregated_output ?? ''),
      });
    }
    if (e.model) model = e.model;
    if (e.type === 'error' || e.type === 'turn.failed')
      errorEvent = JSON.stringify(e).slice(0, 600);
  }
  const text = existsSync(last) ? readFileSync(last, 'utf8') : '';
  return {
    provider: 'codex',
    model: model ?? opts.model,
    exit: r.status,
    error:
      r.status === 0 && !errorEvent
        ? undefined
        : (errorEvent ?? (r.stderr || r.stdout).slice(-600)),
    latencyMs,
    turns: commands,
    costUsd: null,
    tokens: { input: input - cached, cacheRead: cached, output },
    reasoningTokens: reasoning,
    answers: parseAnswers(text),
    trace,
    raw: r.stdout,
  };
}

/**
 * The cleo command (verb and subcommand) in a shell command line.
 * @param {string} cmd
 * @returns {string | null} e.g. "memory find", "briefing"
 */
export function cleoVerb(cmd) {
  const m = /(?:^|[\s;&|'"(])cleo\s+([a-z][\w-]*)(?:\s+([a-z][\w-]*))?/.exec(cmd);
  if (!m) return null;
  return m[2] &&
    !m[2].startsWith('-') &&
    ['memory', 'docs', 'session', 'briefing', 'backup', 'nexus'].includes(m[1])
    ? m[1] + ' ' + m[2]
    : m[1];
}

/**
 * For every positive question, the first agent command whose output held the
 * expected value: proof the answer came from what CLEO returned, and which
 * command surfaced it. null when no output held it (the answer, if right,
 * did not come from CLEO).
 * @param {{ id: string, expect: string | null }[]} questions
 * @param {{ cmd: string, result?: string }[]} trace
 * @returns {Record<string, { verb: string | null, cmd: string } | null>}
 */
export function attributeSources(questions, trace) {
  return Object.fromEntries(
    questions
      .filter((q) => q.expect !== null)
      .map((q) => {
        // Whole-token match: a 3-digit answer inside a longer number is not a hit.
        const esc = q.expect.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp('(^|[^0-9a-z])' + esc + '([^0-9a-z]|$)');
        const hit = trace.find((t) => re.test((t.result ?? '').toLowerCase()));
        return [q.id, hit ? { verb: cleoVerb(hit.cmd), cmd: hit.cmd.slice(0, 200) } : null];
      }),
  );
}

/** Ask every provider in one sandbox and score the answers. */
function askAll(sandbox, bin, variant, opts) {
  const questions = questionsFor(variant, opts.scenario);
  const out = [];
  for (const p of opts.providers)
    for (let n = 1; n <= opts.repeats; n++) {
      process.stderr.write('  ' + variant + ': asking ' + p + ' (run ' + n + ')\n');
      const before = shimCallCount(sandbox);
      const run =
        p === 'claude'
          ? runClaude(sandbox, bin, questions, { model: opts.claudeModel })
          : runCodex(sandbox, bin, questions, { model: opts.codexModel });
      const score = scoreAnswers(questions, run.answers);
      const isolation = isolationCheck(sandbox, before, run.trace);
      const sources = attributeSources(questions, run.trace);
      // A true positive counts as retrieved only when a cleo output held its value.
      const retrieved = score.perQuestion.filter((p) => p.verdict === 'tp' && sources[p.id]).length;
      run.trace = run.trace.map((t) => ({ cmd: t.cmd, result: (t.result ?? '').slice(0, 300) }));
      // The provider's raw event stream goes to the log directory (real HOME
      // shown as ~), never into the report.
      if (opts.logDir) {
        mkdirSync(opts.logDir, { recursive: true });
        const file = variant + '-' + p + '-' + n + '.jsonl';
        writeFileSync(join(opts.logDir, file), scrubHome(run.raw));
        run.rawLog = file;
      }
      delete run.raw;
      const totalTokens = Object.values(run.tokens).reduce((a, b) => a + b, 0);
      out.push({
        variant,
        run: n,
        isolation,
        ...run,
        totalTokens,
        latencyPerQuestionMs: Math.round(run.latencyMs / questions.length),
        ...score,
        retrieved,
        sources,
      });
    }
  return out;
}

/** Count occurrences. */
function tally(xs) {
  const o = {};
  for (const x of xs) o[x] = (o[x] ?? 0) + 1;
  return o;
}

/**
 * Aggregate the runs of each variant and provider: mean recall and
 * precision, worst recall, p50/p95 latency, mean tokens and cost.
 * @param {{ variant: string, provider: string, recall: number | null, precision: number | null, latencyMs: number, totalTokens: number, costUsd: number | null }[]} results
 */
export function summarizeRuns(results) {
  const groups = new Map();
  for (const r of results) {
    const k = r.variant + '/' + r.provider;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const mean = (xs) =>
    xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000 : null;
  return [...groups.values()].map((all) => {
    // Failed or leaking runs are counted, never averaged in.
    const rs = all.filter((r) => !r.error && r.isolation?.ok !== false);
    const excludedRuns = all.length - rs.length;
    if (rs.length === 0)
      return {
        variant: all[0].variant,
        provider: all[0].provider,
        runs: 0,
        excludedRuns,
        recall: null,
        minRecall: null,
        precision: null,
        precisionNullRuns: 0,
        latencyP50Ms: null,
        latencyP95Ms: null,
        tokens: null,
        costUsd: null,
        retrievedViaCleo: 0,
        truePositives: 0,
        sourceVerbs: {},
      };
    const precs = rs.map((r) => r.precision).filter((p) => p !== null && p !== undefined);
    const lat = rs.map((r) => r.latencyMs).sort((a, b) => a - b);
    const costs = rs.map((r) => r.costUsd).filter((c) => typeof c === 'number');
    return {
      variant: rs[0].variant,
      provider: rs[0].provider,
      runs: rs.length,
      excludedRuns,
      recall: mean(rs.map((r) => r.recall ?? 0)),
      minRecall: Math.min(...rs.map((r) => r.recall ?? 0)),
      // Mean over runs that answered anything; runs with no non-UNKNOWN answer
      // have no precision and are counted, not dropped.
      precision: precs.length ? mean(precs) : null,
      precisionNullRuns: rs.length - precs.length,
      latencyP50Ms: Math.round(percentile(lat, 0.5)),
      latencyP95Ms: Math.round(percentile(lat, 0.95)),
      tokens: Math.round(mean(rs.map((r) => r.totalTokens))),
      costUsd: costs.length ? mean(costs) : null,
      retrievedViaCleo: rs.reduce((a, r) => a + (r.retrieved ?? 0), 0),
      truePositives: rs.reduce((a, r) => a + (r.tp ?? 0), 0),
      sourceVerbs: tally(
        rs.flatMap((r) =>
          // Only right answers: a value that also occurs by chance in an
          // unrelated output (a control run) is not a retrieval.
          (r.perQuestion ?? [])
            .filter((pq) => pq.verdict === 'tp' && r.sources?.[pq.id])
            .map((pq) => r.sources[pq.id].verb ?? 'other'),
        ),
      ),
    };
  });
}

/** Resolve the same paths as the installed backup writer, without opening a store. */
async function backupDirs() {
  const installed = createRequire(join(resolveCli(), 'package.json'));
  const [{ getProjectRoot }, { resolveStoreCleoDir, getCleoHome }] = await Promise.all([
    import(pathToFileURL(installed.resolve('@cleocode/core/project-scope')).href),
    import(pathToFileURL(installed.resolve('@cleocode/core/paths.js')).href),
  ]);
  return { project: resolveStoreCleoDir(getProjectRoot()), global: getCleoHome() };
}

/** Budget the two VACUUM outputs, possible scratch and the two JSON files. */
function preflightBackup(root, dirs, space) {
  const size = (dir, name) => statSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0;
  const bytes = (dir) => size(dir, 'cleo.db') + size(dir, 'cleo.db-wal');
  const databaseBytes = bytes(dirs.project) + bytes(dirs.global);
  const copyBytes =
    databaseBytes + size(dirs.project, 'config.json') + size(dirs.project, 'project-info.json');
  createSpaceCheck(root, copyBytes, databaseBytes, { space })(
    'before-backup',
    copyBytes + databaseBytes,
  );
}

/**
 * Run the benchmark.
 * @param {{ snapshot?: string, backupDirs?: {project:string,global:string}, space?: typeof import('node:fs').statfsSync, cli?: string, providers: string[], variants: string[], kills: number, repeats: number, claudeModel?: string, codexModel?: string, keep: boolean }} opts
 */
export async function runRecallBenchmark(opts) {
  const cli = resolveCli(opts.cli);
  const roots = [];
  try {
    let snapshot = opts.snapshot;
    if (!snapshot) {
      // The backup is taken by the installed cleo, never the CLI under test:
      // a newer build could migrate the live store just by opening it.
      snapshot = join(realpathSync(mkdtempSync(join(tmpdir(), 'cleo-brain-store-'))), 'store');
      roots.push(dirname(snapshot));
      preflightBackup(dirname(snapshot), opts.backupDirs ?? (await backupDirs()), opts.space);
      process.stderr.write('  cleo backup add --destination ' + snapshot + ' --global\n');
      const b = spawnSync(
        'cleo',
        [
          'backup',
          'add',
          '--destination',
          snapshot,
          '--global',
          '--note',
          'brain-recall benchmark copy',
        ],
        { encoding: 'utf8', timeout: 1_800_000 },
      );
      if (b.status !== 0)
        throw new Error(
          'cleo backup add failed (exit ' + b.status + '): ' + (b.stdout + b.stderr).slice(0, 600),
        );
    }
    const sandbox = buildSandbox(snapshot, undefined, { space: opts.space });
    roots.push(sandbox.root);
    const scenario = buildScenario(opts.seed);
    const codexModel = opts.providers.includes('codex')
      ? (opts.codexModel ?? resolveCodexModel())
      : null;
    const ask = { ...opts, scenario, codexModel };
    const bin = writeCleoShim(sandbox, cli);
    const report = {
      timestamp: new Date().toISOString(),
      scoring: 'exact-value-v1',
      cli,
      node: process.version,
      snapshot: opts.snapshot ?? 'taken by this run (cleo backup add --global)',
      seed: opts.seed,
      values: scenario.values,
      models: {
        claude: opts.claudeModel ?? 'claude default (see results[].model)',
        codex: codexModel,
      },
      providers: opts.providers,
      variants: {},
      results: [],
    };
    report.cleoVersion = cleo(sandbox, bin, ['--version']).json?.data?.version ?? null;
    report.agentVersions = Object.fromEntries(
      opts.providers.map((p) => [
        p,
        spawnSync(p, ['--version'], { encoding: 'utf8' }).stdout.trim(),
      ]),
    );
    // Control: the same questions before anything is seeded. Near 0 recall
    // proves the answers are not reachable from the repo, prompt or model.
    if (opts.variants.includes('control'))
      report.results.push(...askAll(sandbox, bin, 'control', ask));
    process.stderr.write(
      '  seeding ' + scenario.facts.filter((f) => !f.variant).length + ' facts\n',
    );
    const t0 = performance.now();
    report.seeded = { ids: seedFacts(sandbox, bin, 'base', scenario) };
    report.seeded.ms = Math.round(performance.now() - t0);
    report.seeded.agent = SEED_AGENT;
    report.seeded.strata = readStrata(sandbox, bin, report.seeded.ids);
    if (opts.variants.includes('base')) report.results.push(...askAll(sandbox, bin, 'base', ask));
    if (opts.variants.includes('crash')) {
      process.stderr.write('  crash: ' + opts.kills + ' killed writes\n');
      report.variants.crash = await crashBurst(sandbox, bin, opts.kills, scenario);
      report.results.push(...askAll(sandbox, bin, 'crash', ask));
    }
    if (opts.variants.includes('restore')) {
      process.stderr.write('  restore: export + import into an empty sandbox\n');
      const r = restoreInto(sandbox, bin, cli);
      roots.push(r.target.root);
      report.variants.restore = {
        exportMs: r.exportMs,
        importMs: r.importMs,
        bundleBytes: r.bundleBytes,
      };
      report.results.push(...askAll(r.target, r.bin, 'restore', ask));
    }
    report.summary = summarizeRuns(report.results);
    report.controlCheck = checkRecallControl(report.results);
    return report;
  } finally {
    try {
      if (opts.logDir) {
        mkdirSync(opts.logDir, { recursive: true });
        for (const root of roots) {
          const f = join(root, 'shim-calls.log');
          if (existsSync(f))
            writeFileSync(
              join(opts.logDir, 'shim-calls-' + root.split('/').pop() + '.log'),
              readFileSync(f, 'utf8'),
            );
        }
      }
    } finally {
      for (const root of roots) {
        if (!opts.keep) rmSync(root, { recursive: true, force: true });
        else process.stderr.write('  sandbox kept: ' + root + '\n');
      }
    }
  }
}

/** A control run above this recall means the questions leak their answers. */
export const CONTROL_MAX_RECALL = 0.2;

/** One empty or leaking control must not disappear into a provider average. */
export function checkRecallControl(results) {
  const controls = results.filter((r) => r.variant === 'control');
  const invalid = controls.filter(
    (r) =>
      r.exit !== 0 ||
      r.error != null ||
      !r.isolation?.ok ||
      !r.complete ||
      !Number.isFinite(r.recall),
  ).length;
  return {
    maxRecall: CONTROL_MAX_RECALL,
    ran: controls.length > 0,
    invalid,
    ok: invalid === 0 && controls.every((r) => r.recall <= CONTROL_MAX_RECALL),
  };
}

/**
 * The Codex model to pass with -m: the `model` of $CODEX_HOME/config.toml
 * (the user's configured model), so the report names it instead of leaving
 * it to the CLI's built-in default.
 * @returns {string}
 */
function resolveCodexModel() {
  const f = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml');
  const m = existsSync(f) ? /^model\s*=\s*"([^"]+)"/m.exec(readFileSync(f, 'utf8')) : null;
  if (!m) throw new Error('no model in ' + f + ': pass --codex-model');
  return m[1];
}

/** One line per variant and provider (aggregated over repeats). */
function printTable(report) {
  process.stderr.write(
    '\nvariant  provider  runs  recall  min_recall  precision  via_cleo  tokens   cost$   p50_s  p95_s\n',
  );
  for (const r of report.summary) {
    const cells = [
      r.variant.padEnd(8),
      r.provider.padEnd(9),
      String(r.runs).padEnd(5),
      String(r.recall).padEnd(7),
      String(r.minRecall).padEnd(11),
      String(r.precision).padEnd(10),
      (r.retrievedViaCleo + '/' + r.truePositives).padEnd(9),
      String(r.tokens).padEnd(8),
      String(r.costUsd ?? '-')
        .slice(0, 6)
        .padEnd(7),
      String(r.latencyP50Ms / 1000).padEnd(6),
      String(r.latencyP95Ms / 1000),
    ];
    process.stderr.write(cells.join(' ') + '\n');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({
    options: {
      snapshot: { type: 'string' },
      cli: { type: 'string' },
      providers: { type: 'string', default: 'claude,codex' },
      variants: { type: 'string', default: 'control,base,crash,restore' },
      seed: { type: 'string' },
      logs: { type: 'string' },
      kills: { type: 'string', default: '8' },
      repeats: { type: 'string', default: '1' },
      'claude-model': { type: 'string' },
      'codex-model': { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  });
  const report = await runRecallBenchmark({
    logDir: values.logs
      ? resolve(values.logs)
      : values.out
        ? resolve(values.out) + '.logs'
        : undefined,
    snapshot: values.snapshot ? resolve(values.snapshot) : undefined,
    seed: values.seed ? Number.parseInt(values.seed, 10) : Math.floor(Math.random() * 2 ** 31),
    cli: values.cli,
    providers: values.providers.split(',').filter((p) => p && p !== 'none'),
    variants: values.variants.split(','),
    kills: Number.parseInt(values.kills, 10),
    repeats: Math.max(1, Number.parseInt(values.repeats, 10)),
    claudeModel: values['claude-model'],
    codexModel: values['codex-model'],
    keep: values.keep,
  });
  printTable(report);
  const json = JSON.stringify(report, null, 2) + '\n';
  if (values.out) writeFileSync(values.out, json);
  else process.stdout.write(json);
  if (report.controlCheck.ran && !report.controlCheck.ok) {
    process.stderr.write(
      report.controlCheck.invalid
        ? '  CONTROL FAILED: check provider errors, isolation and missing answers in the report.\n'
        : '  CONTROL FAILED: unseeded recall above ' + CONTROL_MAX_RECALL + ' in a run.\n',
    );
    process.exit(3);
  }
}
