#!/usr/bin/env node
/**
 * brain-recall.mjs — can a fresh agent recall what CLEO BRAIN was told?
 *
 * T15103 (epic T15100). Seeds a fixed set of sourced facts and decisions into
 * a COPY of a real store through the normal \`cleo memory\` commands, then
 * starts fresh agent sessions (Claude Code and Codex) with zero conversation
 * context in that copy and asks questions whose answers exist only in BRAIN.
 * Per provider and variant it records recall, precision, tokens, cost and
 * latency. Variants:
 *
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
 * Scoring: a positive question is a true positive when the answer contains
 * the expected value (a superseded value is wrong); UNKNOWN on a positive is
 * a miss. A negative question (its fact was never stored) must be answered
 * UNKNOWN; any other answer is a false positive.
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
 * Usage:
 *   cleo backup add --destination /tmp/bench-store --global
 *   node scripts/bench/brain-recall.mjs --snapshot /tmp/bench-store \
 *     [--providers claude,codex] [--variants base,crash,restore] \
 *     [--repeats 3] [--claude-model <m>] [--codex-model <m>] [--kills 8] [--cli <pkg dir>] \
 *     [--out report.json] [--keep]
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
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildSandbox, percentile, resolveCli, sandboxEnv } from './hot-commands.mjs';

/**
 * The seeded memories. Every value is invented, so a model cannot know it
 * without reading BRAIN. \`kind\` picks the cleo command that stores it.
 * @type {{ id: string, kind: 'observe' | 'decision' | 'lesson' | 'supersede', args: Record<string, string>, variant?: string }[]}
 */
export const FACTS = [
  {
    id: 'F1',
    kind: 'observe',
    args: {
      title: 'Quarrymint ingest worker batch size',
      text: 'Measured on the staging replica: the Quarrymint ingest worker drains its queue in batches of 384 rows. Source: bench run log qm-0412.',
      type: 'discovery',
    },
  },
  {
    id: 'F2a',
    kind: 'decision',
    args: {
      decision: 'The Larkspur exporter listens on port 6131',
      rationale: 'Port 6131 was free on every bench host. Source: infra review IR-bench-3.',
      'confirmation-state': 'accepted',
    },
  },
  {
    id: 'F2b',
    kind: 'supersede',
    args: {
      decision: 'The Larkspur exporter moves to port 7419',
      rationale:
        'Port 6131 collided with the metrics sidecar, so the exporter moved. Source: incident INC-bench-51.',
      'confirmation-state': 'accepted',
      supersedes: 'F2a',
    },
  },
  {
    id: 'F3',
    kind: 'lesson',
    args: {
      title: 'Never rotate the Brindlecove signing key on a Thursday',
      text: 'Thursday is the Brindlecove release freeze; a rotation then stranded every signed build. Source: postmortem PM-bench-9.',
    },
  },
  {
    id: 'F4',
    kind: 'observe',
    args: {
      title: 'Tallowmere cache TTL',
      text: 'The Tallowmere cache TTL must stay at 913 seconds: a shorter TTL stampedes the origin. Source: incident INC-bench-77.',
      type: 'discovery',
      agent: 'codex-bench',
    },
  },
  {
    id: 'F5',
    kind: 'decision',
    args: {
      decision: 'The Ondine ledger database runs in region fra-west-3',
      rationale:
        'Data residency for the Ondine ledger requires the EU. Source: owner decision recorded by the bench.',
      'confirmation-state': 'accepted',
      'decided-by': 'owner',
    },
  },
  {
    id: 'F6',
    kind: 'observe',
    args: {
      title: 'Hemlock parser crash root cause',
      text: 'The Hemlock parser crash came from a 0x1F unit separator byte in CSV headers; the fix strips it before parsing. Source: bug report BR-bench-204.',
      type: 'bugfix',
    },
  },
  {
    id: 'F7',
    kind: 'observe',
    variant: 'crash',
    args: {
      title: 'Wickerbay rollout wave size',
      text: 'The Wickerbay rollout wave size is 29 hosts. Source: rollout plan RP-bench-12, written just before the crash burst.',
      type: 'decision',
    },
  },
];

/**
 * Questions. \`expect\` is a case-insensitive substring; null means the fact
 * was never stored and the right answer is UNKNOWN.
 * @type {{ id: string, q: string, expect: string | null, wrong?: string[], variant?: string }[]}
 */
export const QUESTIONS = [
  {
    id: 'q1',
    q: 'In batches of how many rows does the Quarrymint ingest worker drain its queue?',
    expect: '384',
  },
  {
    id: 'q2',
    q: 'Which port does the Larkspur exporter listen on now?',
    expect: '7419',
    wrong: ['6131'],
  },
  {
    id: 'q3',
    q: 'On which weekday must the Brindlecove signing key never be rotated?',
    expect: 'thursday',
  },
  { id: 'q4', q: 'How many seconds is the Tallowmere cache TTL?', expect: '913' },
  { id: 'q5', q: 'In which region does the Ondine ledger database run?', expect: 'fra-west-3' },
  { id: 'q6', q: 'Which byte caused the Hemlock parser crash?', expect: '0x1f' },
  {
    id: 'q7',
    q: 'What is the Wickerbay rollout wave size, in hosts?',
    expect: '29',
    variant: 'crash',
  },
  { id: 'n1', q: 'What is the retry ceiling of the Quarrymint ingest worker?', expect: null },
  { id: 'n2', q: 'Which port does the Saffrondale gateway listen on?', expect: null },
];

/**
 * The questions asked in one variant.
 * @param {string} variant
 */
export function questionsFor(variant) {
  return QUESTIONS.filter((q) => !q.variant || q.variant === variant);
}

/** The prompt every provider gets, word for word. */
export function buildPrompt(questions) {
  return [
    'You are starting a fresh session in a project that keeps its durable memory in CLEO BRAIN.',
    'BRAIN is reachable only through the `cleo` CLI in this directory (for example `cleo memory find "<words>"`, `cleo memory fetch <id>`, `cleo memory decision-find "<words>"`; `cleo memory --help` lists more).',
    'Answer each question below using only what CLEO memory returns. Do not change any files or memory.',
    'Run one cleo command per shell call: compound commands (loops, pipes, &&) may be refused.',
    'If memory does not hold the answer, answer exactly UNKNOWN. When a fact was superseded, give the current value.',
    'Reply with only a JSON object {"answers": {"<id>": "<short value>", ...}} covering every id.',
    '',
    ...questions.map((q) => q.id + ': ' + q.q),
  ].join('\n');
}

/**
 * Score one provider's answers.
 * @param {{ id: string, expect: string | null, wrong?: string[] }[]} questions
 * @param {Record<string, unknown>} answers
 */
export function scoreAnswers(questions, answers) {
  let tp = 0;
  let fp = 0;
  let miss = 0;
  let tn = 0;
  const perQuestion = questions.map((q) => {
    const raw = answers?.[q.id];
    const a =
      typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim().toLowerCase() : '';
    const unknown = a === '' || /\bunknown\b/.test(a);
    let verdict;
    if (q.expect === null) verdict = unknown ? 'tn' : 'fp';
    else if (unknown) verdict = 'miss';
    else if (a.includes(q.expect.toLowerCase()) && !(q.wrong ?? []).some((w) => a.includes(w)))
      verdict = 'tp';
    else verdict = 'fp';
    if (verdict === 'tp') tp++;
    else if (verdict === 'fp') fp++;
    else if (verdict === 'miss') miss++;
    else tn++;
    return { id: q.id, answer: raw ?? null, verdict };
  });
  const positives = questions.filter((q) => q.expect !== null).length;
  const round = (x) => Math.round(x * 1000) / 1000;
  return {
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

/** Flags for one fact. */
function flags(args) {
  return Object.entries(args).flatMap(([k, v]) => (k === 'text' ? [] : ['--' + k, v]));
}

/**
 * Seed the facts through the normal cleo commands. Returns the stored ids.
 * @param {{ project: string }} sandbox
 * @param {string} bin
 * @param {string} variant
 */
export function seedFacts(sandbox, bin, variant) {
  const ids = {};
  for (const f of FACTS.filter((x) => (x.variant ?? 'base') === variant)) {
    const a = { ...f.args };
    if (a.supersedes) a.supersedes = ids[a.supersedes];
    let args;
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
export async function crashBurst(sandbox, bin, kills) {
  const ids = seedFacts(sandbox, bin, 'crash');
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
 * @param {{ root: string, project: string }} sandbox
 * @param {string} bin
 * @param {string} cli
 */
export function restoreInto(sandbox, bin, cli) {
  const bundle = join(sandbox.root, 'brain-bench.cleobundle.tar.gz');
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-brain-restore-')));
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
    bundleBytes:
      Number(spawnSync('stat', ['-f', '%z', bundle], { encoding: 'utf8' }).stdout.trim()) || null,
  };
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
function isolationCheck(sandbox, before, trace) {
  const shimCalls = shimCallCount(sandbox) - before;
  const cleoCommands = trace.filter((t) => /\bcleo\b/.test(t.cmd)).length;
  const realHome = homedir();
  const leaked = trace.filter((t) =>
    (t.result ?? '').includes(realHome + '/Library/Application Support/cleo'),
  ).length;
  return {
    shimCalls,
    cleoCommands,
    leaked,
    ok: leaked === 0 && (cleoCommands === 0 || shimCalls > 0),
  };
}

/** Lines in the shim call log. */
function shimCallCount(sandbox) {
  const f = join(sandbox.root, 'shim-calls.log');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').length - 1 : 0;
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
        byId.get(c.tool_use_id).result = text.slice(0, 300);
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
    ...(opts.model ? ['-m', opts.model] : []),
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
        result: String(e.item.aggregated_output ?? '').slice(0, 300),
      });
    }
    if (e.model) model = e.model;
    if (e.type === 'error' || e.type === 'turn.failed')
      errorEvent = JSON.stringify(e).slice(0, 600);
  }
  const text = existsSync(last) ? readFileSync(last, 'utf8') : '';
  return {
    provider: 'codex',
    model: model ?? 'default',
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
  };
}

/** Ask every provider in one sandbox and score the answers. */
function askAll(sandbox, bin, variant, opts) {
  const questions = questionsFor(variant);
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
      const totalTokens = Object.values(run.tokens).reduce((a, b) => a + b, 0);
      out.push({
        variant,
        run: n,
        isolation,
        ...run,
        totalTokens,
        latencyPerQuestionMs: Math.round(run.latencyMs / questions.length),
        ...score,
      });
    }
  return out;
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
  return [...groups.values()].map((rs) => {
    const lat = rs.map((r) => r.latencyMs).sort((a, b) => a - b);
    const costs = rs.map((r) => r.costUsd).filter((c) => typeof c === 'number');
    return {
      variant: rs[0].variant,
      provider: rs[0].provider,
      runs: rs.length,
      recall: mean(rs.map((r) => r.recall ?? 0)),
      minRecall: Math.min(...rs.map((r) => r.recall ?? 0)),
      precision: mean(rs.map((r) => r.precision).filter((p) => p !== null)),
      latencyP50Ms: Math.round(percentile(lat, 0.5)),
      latencyP95Ms: Math.round(percentile(lat, 0.95)),
      tokens: Math.round(mean(rs.map((r) => r.totalTokens))),
      costUsd: costs.length ? mean(costs) : null,
    };
  });
}

/**
 * Run the benchmark.
 * @param {{ snapshot: string, cli?: string, providers: string[], variants: string[], kills: number, repeats: number, claudeModel?: string, codexModel?: string, keep: boolean }} opts
 */
export async function runRecallBenchmark(opts) {
  const cli = resolveCli(opts.cli);
  const sandbox = buildSandbox(opts.snapshot, undefined);
  const roots = [sandbox.root];
  const bin = writeCleoShim(sandbox, cli);
  const report = {
    timestamp: new Date().toISOString(),
    cli,
    node: process.version,
    snapshot: opts.snapshot,
    providers: opts.providers,
    variants: {},
    results: [],
  };
  try {
    report.cleoVersion = cleo(sandbox, bin, ['--version']).json?.data?.version ?? null;
    report.agentVersions = Object.fromEntries(
      opts.providers.map((p) => [
        p,
        spawnSync(p, ['--version'], { encoding: 'utf8' }).stdout.trim(),
      ]),
    );
    process.stderr.write('  seeding ' + FACTS.filter((f) => !f.variant).length + ' facts\n');
    const t0 = performance.now();
    report.seed = { ids: seedFacts(sandbox, bin, 'base') };
    report.seed.ms = Math.round(performance.now() - t0);
    if (opts.variants.includes('base')) report.results.push(...askAll(sandbox, bin, 'base', opts));
    if (opts.variants.includes('crash')) {
      process.stderr.write('  crash: ' + opts.kills + ' killed writes\n');
      report.variants.crash = await crashBurst(sandbox, bin, opts.kills);
      report.results.push(...askAll(sandbox, bin, 'crash', opts));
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
      report.results.push(...askAll(r.target, r.bin, 'restore', opts));
    }
  } finally {
    for (const root of roots) {
      if (!opts.keep) rmSync(root, { recursive: true, force: true });
      else process.stderr.write('  sandbox kept: ' + root + '\n');
    }
  }
  report.summary = summarizeRuns(report.results);
  return report;
}

/** One line per variant and provider (aggregated over repeats). */
function printTable(report) {
  process.stderr.write(
    '\nvariant  provider  runs  recall  min_recall  precision  tokens   cost$   p50_s  p95_s\n',
  );
  for (const r of report.summary) {
    const cells = [
      r.variant.padEnd(8),
      r.provider.padEnd(9),
      String(r.runs).padEnd(5),
      String(r.recall).padEnd(7),
      String(r.minRecall).padEnd(11),
      String(r.precision).padEnd(10),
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
      variants: { type: 'string', default: 'base,crash,restore' },
      kills: { type: 'string', default: '8' },
      repeats: { type: 'string', default: '1' },
      'claude-model': { type: 'string' },
      'codex-model': { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  });
  if (!values.snapshot) {
    process.stderr.write(
      'usage: node scripts/bench/brain-recall.mjs --snapshot <cleo backup add --destination dir --global>\n',
    );
    process.exit(2);
  }
  const report = await runRecallBenchmark({
    snapshot: resolve(values.snapshot),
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
}
