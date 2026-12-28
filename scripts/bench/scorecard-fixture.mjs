/**
 * Deterministic pinned synthetic large store (and optional snapshot adapter)
 * for the CLEO system-wide performance scorecard (T15341).
 *
 * Guarantees:
 *   1. Never reads or mutates `~/.cleo`, `XDG_*`, or any live project checkout.
 *   2. Generates a fixed, versioned, synthetic dataset from a pinned PRNG seed
 *      and pins it with a canonical SHA-256 `fixture.hash`.
 *   3. Bootstraps the schema through the CLI under test (`init`, `session start`,
 *      `saga create`, `add`, `start`, `docs add`, `memory observe`) so every
 *      build exercises its own migrations, triggers and blob layout, then
 *      bulk-populates deterministic large-scale rows inside the throwaway copy.
 *   4. Supports an optional captured snapshot (`--snapshot <dir>`) via
 *      `buildSandbox` from `hot-commands.mjs`, pinned by snapshot file hashes.
 *
 * @module scripts/bench/scorecard-fixture
 * @task T15341
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';
import { mulberry32 } from './brain-recall.mjs';
import { buildSandbox, sandboxEnv } from './hot-commands.mjs';

/**
 * Pinned specification of the synthetic large store.
 * Any change here changes `fixture.hash` and rejects cross-fixture comparison.
 */
export const SYNTHETIC_FIXTURE_SPEC = Object.freeze({
  specVersion: '1.1.0',
  seed: 0xc1e0_1534,
  baseTimestamp: '2026-06-01T00:00:00.000Z',
  counts: Object.freeze({
    sagas: 1,
    epics: 6,
    tasks: 400,
    dependencies: 120,
    historicalSessions: 24,
    observations: 180,
    decisions: 40,
    patterns: 30,
    docs: 8,
    gitCommits: 12,
    gitBranches: 6,
  }),
  targets: Object.freeze({
    sagaId: 'T001',
    epicId: 'T002',
    taskId: 'T003',
    docSlug: 'bench-scorecard-architecture',
    findQuery: 'planner',
    memoryQuery: 'planner',
  }),
});

const SUBSYSTEMS = Object.freeze([
  'sqlite-wal',
  'warm-daemon',
  'resume-board',
  'briefing-cache',
  'memory-fts',
  'docs-blobs',
  'orchestrate-waves',
  'mcp-gateway',
]);

const VERBS = Object.freeze([
  'optimize',
  'index',
  'cache',
  'stream',
  'compact',
  'batch',
  'partition',
  'verify',
]);

const COMPONENTS = Object.freeze([
  'query planner',
  'cursor pagination',
  'session lease',
  'evidence ledger',
  'blob manifest',
  'token projector',
  'dependency graph',
  'socket dispatcher',
]);

const PRIORITIES = Object.freeze(['critical', 'high', 'medium', 'low']);
const SIZES = Object.freeze(['small', 'medium', 'large']);

/** Format a deterministic ISO timestamp offset by whole minutes from baseTimestamp. */
function isoAt(baseMs, offsetMinutes) {
  return new Date(baseMs + offsetMinutes * 60_000).toISOString();
}

/** Format a deterministic SQLite timestamp (`YYYY-MM-DD HH:MM:SS`). */
function sqliteTsAt(baseMs, offsetMinutes) {
  return isoAt(baseMs, offsetMinutes).replace('T', ' ').slice(0, 19);
}

/** Deterministic SHA-256 hex digest of a UTF-8 string. */
export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Generate the entire deterministic synthetic dataset in memory and compute its
 * canonical SHA-256 `hash`. Pure function — performs no I/O.
 *
 * @param {typeof SYNTHETIC_FIXTURE_SPEC} [spec]
 * @returns {{
 *   specVersion: string,
 *   seed: number,
 *   targets: typeof SYNTHETIC_FIXTURE_SPEC.targets,
 *   counts: Record<string, number>,
 *   sagas: object[],
 *   epics: object[],
 *   tasks: object[],
 *   dependencies: Array<{ taskId: string, dependsOn: string }>,
 *   sessions: object[],
 *   observations: object[],
 *   decisions: object[],
 *   patterns: object[],
 *   docs: Array<{ slug: string, title: string, type: string, ownerId: string, content: string }>,
 *   gitCommits: Array<{ file: string, content: string, message: string, date: string }>,
 *   gitBranches: string[],
 *   hash: string,
 * }}
 */
export function generateSyntheticDataset(spec = SYNTHETIC_FIXTURE_SPEC) {
  const rng = mulberry32(spec.seed);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const baseMs = Date.parse(spec.baseTimestamp);

  const sagas = [
    {
      id: spec.targets.sagaId,
      title: 'System-wide CLEO latency and token efficiency program',
      description:
        'Synthetic benchmark saga anchoring epics, task waves, memory entries and canonical documents.',
      status: 'active',
      priority: 'high',
      type: 'saga',
      size: 'large',
      parentId: null,
      labels: ['perf', 'scorecard'],
      acceptance: [
        'All child epics complete with measured scorecard regressions at zero',
        'Synthetic benchmark store remains deterministic across runs',
      ],
      createdAt: isoAt(baseMs, 0),
    },
  ];

  // Epics: T002 is the primary target epic (created via CLI); T004..T008 are bulk-seeded.
  // T003 is reserved for the primary target task (created via CLI right after T002).
  const epicIds = [spec.targets.epicId];
  for (let i = 1; i < spec.counts.epics; i++) {
    epicIds.push(`T${String(3 + i).padStart(3, '0')}`);
  }

  const epics = epicIds.map((id, i) => ({
    id,
    title: `Epic ${i + 1}: ${SUBSYSTEMS[i % SUBSYSTEMS.length]} ${COMPONENTS[i % COMPONENTS.length]}`,
    description: `Synthetic benchmark epic ${i + 1} covering ${SUBSYSTEMS[i % SUBSYSTEMS.length]} throughput and MVI projection bounds.`,
    status: i < 4 ? 'active' : i === 4 ? 'pending' : 'done',
    priority: i < 2 ? 'high' : 'medium',
    type: 'epic',
    size: 'large',
    parentId: spec.targets.sagaId,
    position: i + 1,
    labels: [SUBSYSTEMS[i % SUBSYSTEMS.length], 'perf'],
    acceptance: [
      `Sub-tasks for ${SUBSYSTEMS[i % SUBSYSTEMS.length]} meet latency target`,
      `Payload tokens stay within MVI projection ceiling for ${SUBSYSTEMS[i % SUBSYSTEMS.length]}`,
      'The board retains the full child task count after recovery',
      'No dependency edge is lost during recovery',
      'A fresh session can retrieve the saved next action',
    ],
    createdAt: isoAt(baseMs, 10 + i * 5),
    completedAt: i === 5 ? isoAt(baseMs, 4000) : null,
  }));

  // Tasks: T003 is target task #0; remaining 399 tasks start after the last epic ID.
  const firstBulkTaskNum = 3 + spec.counts.epics; // 9 when epics=6
  const tasks = [];
  for (let i = 0; i < spec.counts.tasks; i++) {
    const num = i === 0 ? 3 : firstBulkTaskNum + (i - 1);
    const id = `T${String(num).padStart(3, '0')}`;
    const epicIdx = i === 0 ? 0 : i % spec.counts.epics;
    const parentId = epicIds[epicIdx];
    const subsystem = SUBSYSTEMS[(i + epicIdx) % SUBSYSTEMS.length];
    const verb = VERBS[i % VERBS.length];
    // Guarantee deterministic hits for findQuery ('planner') across ~15% of tasks.
    const component = i % 7 === 0 ? 'query planner' : COMPONENTS[(i * 3 + 1) % COMPONENTS.length];

    let status;
    if (i === 0) status = 'active';
    else if (i < 12) status = 'active';
    else if (i < 192) status = 'pending';
    else if (i < 220) status = 'blocked';
    else if (i < 380) status = 'done';
    else status = 'cancelled';

    const priority =
      i === 0 ? 'high' : i < 40 ? 'critical' : i < 140 ? 'high' : i < 320 ? 'medium' : 'low';
    const size = SIZES[i % SIZES.length];
    const createdAt = isoAt(baseMs, 100 + i * 17);
    const updatedAt = isoAt(baseMs, 120 + i * 17);
    const completedAt = status === 'done' ? isoAt(baseMs, 160 + i * 17) : null;
    const cancelledAt = status === 'cancelled' ? isoAt(baseMs, 150 + i * 17) : null;

    tasks.push({
      id,
      title: `${verb} ${subsystem} ${component} path #${i + 1}`,
      description:
        `Synthetic workload task ${id} in ${subsystem}: ${verb} ${component} ` +
        `to reduce SQLite open overhead, process spawns, and MVI payload tokens ` +
        `(variant ${pick(PRIORITIES)}/${pick(SIZES)}).`,
      status,
      priority,
      type: 'task',
      parentId,
      size,
      position: Math.floor(i / spec.counts.epics) + 1,
      labels: [subsystem, i % 4 === 0 ? 'perf' : 'runtime'],
      acceptance: [
        `Measure p50 and p95 latency for ${subsystem} case ${i + 1}`,
        `Verify deterministic envelope bytes for ${id}`,
        `Verify the o200k token budget for ${id}`,
      ],
      blockedBy: status === 'blocked' ? `Waiting on upstream ${subsystem} prerequisite` : null,
      createdAt,
      updatedAt,
      completedAt,
      cancelledAt,
    });
  }

  // Strictly acyclic dependency edges within the same epic (higher index -> lower index).
  const dependencies = [];
  const seenEdges = new Set();
  const tasksByEpic = new Map(epicIds.map((e) => [e, []]));
  for (const t of tasks) tasksByEpic.get(t.parentId).push(t);
  let cursor = 0;
  while (dependencies.length < spec.counts.dependencies && cursor < spec.counts.tasks * 4) {
    const epicId = epicIds[cursor % epicIds.length];
    const list = tasksByEpic.get(epicId);
    const fromIdx = 2 + Math.floor(rng() * (list.length - 2));
    const toIdx = Math.max(0, fromIdx - 1 - Math.floor(rng() * Math.min(4, fromIdx)));
    const taskId = list[fromIdx].id;
    const dependsOn = list[toIdx].id;
    const key = `${taskId}->${dependsOn}`;
    if (taskId !== dependsOn && !seenEdges.has(key)) {
      seenEdges.add(key);
      dependencies.push({ taskId, dependsOn });
    }
    cursor++;
  }
  dependencies.sort((a, b) =>
    a.taskId === b.taskId
      ? a.dependsOn.localeCompare(b.dependsOn)
      : a.taskId.localeCompare(b.taskId),
  );

  // Historical sessions with handoff notes so briefing & resume continuity do real work.
  const sessions = Array.from({ length: spec.counts.historicalSessions }, (_, i) => {
    const id = `ses_20260601_${String(i + 1).padStart(4, '0')}`;
    const focusTask = tasks[(i * 7 + 1) % tasks.length].id;
    const nextTask = tasks[(i * 7 + 2) % tasks.length].id;
    return {
      id,
      name: `Synthetic session ${i + 1} (${SUBSYSTEMS[i % SUBSYSTEMS.length]})`,
      status: 'ended',
      scopeJson: JSON.stringify({ type: 'global' }),
      currentTask: focusTask,
      startedAt: isoAt(baseMs, 500 + i * 90),
      endedAt: isoAt(baseMs, 560 + i * 90),
      agent: `bench-worker-${(i % 4) + 1}`,
      handoffJson: JSON.stringify({
        lastTask: focusTask,
        tasksCompleted: [focusTask],
        nextSuggested: [nextTask],
        note: `Completed ${SUBSYSTEMS[i % SUBSYSTEMS.length]} query planner pass ${i + 1}; next is ${nextTask}.`,
      }),
    };
  });

  // Brain observations, decisions, patterns.
  const observations = Array.from({ length: spec.counts.observations }, (_, i) => {
    const subsystem = SUBSYSTEMS[i % SUBSYSTEMS.length];
    const hasPlanner = i % 6 === 0;
    const topic = hasPlanner ? 'query planner' : COMPONENTS[i % COMPONENTS.length];
    return {
      id: `O-bench-${String(i + 1).padStart(4, '0')}`,
      type: i % 3 === 0 ? 'discovery' : i % 3 === 1 ? 'change' : 'feature',
      title: `${subsystem} ${topic} observation #${i + 1}`,
      narrative:
        `Observed ${subsystem} ${topic} behavior during synthetic benchmark trace ${i + 1}. ` +
        `Keeping SQLite handle reuse and bounded MVI projection avoids unnecessary scans.`,
      concepts: [subsystem, hasPlanner ? 'planner' : 'latency', 'scorecard'],
      createdAt: sqliteTsAt(baseMs, 200 + i * 11),
      qualityScore: 0.75 + (i % 5) * 0.05,
    };
  });

  const decisions = Array.from({ length: spec.counts.decisions }, (_, i) => {
    const subsystem = SUBSYSTEMS[i % SUBSYSTEMS.length];
    const hasPlanner = i % 5 === 0;
    const topic = hasPlanner ? 'query planner' : COMPONENTS[i % COMPONENTS.length];
    return {
      id: `D-bench-${String(i + 1).padStart(4, '0')}`,
      type: 'architecture',
      decision: `Standardize ${subsystem} ${topic} strategy #${i + 1}`,
      rationale:
        `Pinned synthetic decision ${i + 1} for ${subsystem}: deterministic ${topic} ` +
        `keeps p95 latency and token footprint bounded across large stores.`,
      confidence: 'high',
      contextEpicId: epicIds[i % epicIds.length],
      contextTaskId: tasks[i % tasks.length].id,
      createdAt: sqliteTsAt(baseMs, 300 + i * 19),
      qualityScore: 0.85,
    };
  });

  const patterns = Array.from({ length: spec.counts.patterns }, (_, i) => {
    const subsystem = SUBSYSTEMS[i % SUBSYSTEMS.length];
    const hasPlanner = i % 5 === 0;
    const topic = hasPlanner ? 'query planner' : COMPONENTS[i % COMPONENTS.length];
    return {
      id: `P-bench-${String(i + 1).padStart(4, '0')}`,
      type: 'optimization',
      pattern: `Reuse prepared ${subsystem} ${topic} cache #${i + 1}`,
      context: `Applies to ${subsystem} read paths when task count exceeds 250 rows.`,
      impact: i % 2 === 0 ? 'high' : 'medium',
      extractedAt: sqliteTsAt(baseMs, 400 + i * 23),
      qualityScore: 0.8,
    };
  });

  // Canonical docs attached via `cleo docs add` — distinct subsystem prose so
  // similarity/duplicate checks never conflate separate documents.
  const DOC_SPECS = [
    {
      slug: spec.targets.docSlug,
      title: 'Bench Scorecard Architecture',
      intro:
        'Defines the fixed 20-workload CLEO performance scorecard, pinned synthetic store hashing, and geometric-mean comparison contract.',
      topics: [
        'wall-clock p50 and p95 percentiles',
        'process spawn accounting via child_process tracing',
        'exact o200k_base token counting',
        'hardware fingerprint comparability',
      ],
    },
    {
      slug: 'sqlite-wal-checkpoint-tuning',
      title: 'SQLite WAL Checkpoint Tuning',
      intro:
        'Documents write-ahead log frame thresholds, busy timeout budgets, and read-only handle pooling across concurrent worker processes.',
      topics: [
        'passive vs truncate checkpoints',
        'mmap page cache residency',
        'reader snapshot isolation',
      ],
    },
    {
      slug: 'warm-daemon-socket-protocol',
      title: 'Warm Daemon Socket Protocol',
      intro:
        'Describes length-prefixed Unix domain socket framing between native Rust clients and the long-lived Node warm worker.',
      topics: [
        'zero-copy stdout forwarding',
        'session identity propagation',
        'graceful SIGTERM drain',
      ],
    },
    {
      slug: 'resume-board-cursor-encoding',
      title: 'Resume Board Cursor Encoding',
      intro:
        'Explains base64url keyset pagination cursors for task states, git worktree listings, and staleness detection.',
      topics: [
        'stable sort tiebreakers',
        'independent git and task cursors',
        'MVI budget truncation',
      ],
    },
    {
      slug: 'memory-fts-ranking-notes',
      title: 'Memory FTS5 Ranking Notes',
      intro:
        'Captures BM25 weighting across brain observations, architecture decisions, and procedural patterns during recall.',
      topics: ['porter tokenizer stemming', 'recency decay multipliers', 'verified tier promotion'],
    },
    {
      slug: 'orchestrator-wave-scheduler',
      title: 'Orchestrator Wave Scheduler',
      intro:
        'Covers topological DAG partitioning of epic child tasks into parallel execution waves and claim lease renewal.',
      topics: ['acyclic dependency validation', 'worker fan-out limits', 'blocked task surfacing'],
    },
    {
      slug: 'mcp-stdio-transport-framing',
      title: 'MCP Stdio Transport Framing',
      intro:
        'Details newline-delimited JSON-RPC 2.0 dispatch from tools/call frames into CQRS domain handlers.',
      topics: [
        'tool name to operation mapping',
        'LAFS envelope wrapping',
        'approval-gated stdio exclusions',
      ],
    },
    {
      slug: 'ci-memory-safe-runner-limits',
      title: 'CI Memory-Safe Runner Limits',
      intro:
        'Records cgroup v2 heap caps, opt-in workflow triggers, and artifact retention policies for regression tracking.',
      topics: [
        'per-process old-space bounds',
        'label-gated PR benchmarks',
        'main baseline archival',
      ],
    },
  ];
  const docs = DOC_SPECS.slice(0, spec.counts.docs).map((d, i) => {
    const sections = d.topics
      .map(
        (topic, idx) =>
          `## ${idx + 1}. ${topic}\n\n` +
          `${d.intro} Focus area ${idx + 1} examines ${topic} under synthetic store scale ` +
          `(${spec.counts.tasks} tasks, ${spec.counts.observations} observations, ${spec.counts.dependencies} dependency edges).`,
      )
      .join('\n\n');
    const extra =
      i === 0
        ? '\n\n' +
          Array.from(
            { length: 10 },
            (_, k) =>
              `### Benchmark Invariant ${k + 1}\n\n` +
              `Invariant ${k + 1} pins workload \`${SUBSYSTEMS[k % SUBSYSTEMS.length]}\` against ` +
              `${COMPONENTS[k % COMPONENTS.length]} with zero live-store reads and reproducible hashes.`,
          ).join('\n\n')
        : '';
    return {
      slug: d.slug,
      title: d.title,
      type: 'note',
      ownerId: spec.targets.epicId,
      content: `# ${d.title}\n\n${d.intro}\n\n${sections}${extra}\n`,
    };
  });

  // Synthetic git history inside the isolated project repo.
  const gitCommits = Array.from({ length: spec.counts.gitCommits }, (_, i) => ({
    file: `src/module-${(i % 4) + 1}.ts`,
    content: `// Synthetic benchmark commit ${i + 1}\nexport const rev_${i + 1} = ${i + 1};\n`,
    message: `chore(bench): synthetic commit ${i + 1} for ${SUBSYSTEMS[i % SUBSYSTEMS.length]}`,
    date: isoAt(baseMs, i * 60),
  }));
  const gitBranches = Array.from(
    { length: spec.counts.gitBranches },
    (_, i) => `task/T${String(10 + i).padStart(3, '0')}`,
  );

  const canonical = {
    specVersion: spec.specVersion,
    seed: spec.seed,
    targets: spec.targets,
    counts: {
      sagas: sagas.length,
      epics: epics.length,
      tasks: tasks.length,
      dependencies: dependencies.length,
      historicalSessions: sessions.length,
      observations: observations.length,
      decisions: decisions.length,
      patterns: patterns.length,
      docs: docs.length,
      gitCommits: gitCommits.length,
      gitBranches: gitBranches.length,
    },
    sagas,
    epics,
    tasks,
    dependencies,
    sessions,
    observations,
    decisions,
    patterns,
    docs,
    gitCommits,
    gitBranches,
  };

  const hash = sha256Hex(JSON.stringify(canonical));
  return { ...canonical, hash };
}

/**
 * Compute a deterministic SHA-256 hash over a captured snapshot directory and
 * workload targets so snapshot-backed scorecards are pinned by fixture hash.
 *
 * @param {string} snapshotDir
 * @param {Record<string, string>} targets
 * @returns {string}
 */
export function hashSnapshotFixture(snapshotDir, targets) {
  const entries = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(snapshotDir, full).replaceAll('\\', '/');
        const buf = readFileSync(full);
        const digest = createHash('sha256').update(buf).digest('hex');
        entries.push({ path: rel, size: statSync(full).size, sha256: digest });
      }
    }
  };
  walk(snapshotDir);
  return sha256Hex(JSON.stringify({ kind: 'snapshot', targets, entries }));
}

/**
 * Create a short-path throwaway sandbox root (keeping Darwin Unix sockets well
 * below the 104-byte sun_path ceiling, matching `installed-warm.mjs`).
 *
 * @returns {string}
 */
function makeSandboxRoot() {
  const base = process.platform === 'darwin' ? '/tmp' : tmpdir();
  return realpathSync(mkdtempSync(join(base, 'cleo-sc-')));
}

/** Run a CLI command synchronously during fixture bootstrap and assert exit 0. */
function runBootstrapCli(cli, args, cwd, env, heapCapMb) {
  const bin = join(cli, 'bin/cleo.js');
  const res = spawnSync(
    process.execPath,
    [`--max-old-space-size=${heapCapMb}`, '--disable-warning=ExperimentalWarning', bin, ...args],
    {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  assert.equal(res.error, undefined, `bootstrap spawn failed: ${res.error}`);
  assert.equal(
    res.status,
    0,
    `bootstrap command \`cleo ${args.join(' ')}\` exited ${res.status}:\n${res.stdout}\n${res.stderr}`,
  );
  return res.stdout;
}

/**
 * Build an insert helper that only populates columns present in the current
 * build's SQLite schema, keeping the synthetic fixture forward/backward compatible.
 */
function prepareSchemaAwareInsert(db, table, sampleRecord) {
  const cols = db
    .prepare(`PRAGMA table_info("${table}")`)
    .all()
    .map((c) => c.name);
  const present = Object.keys(sampleRecord).filter((k) => cols.includes(k));
  const quoted = present.map((c) => `"${c}"`).join(', ');
  const placeholders = present.map(() => '?').join(', ');
  const stmt = db.prepare(`INSERT OR IGNORE INTO "${table}" (${quoted}) VALUES (${placeholders})`);
  return (record) => stmt.run(...present.map((k) => record[k] ?? null));
}

/**
 * Resolve which table name holds tasks in this cleo.db (`tasks_tasks` in
 * consolidated stores, falling back to `tasks`).
 */
function resolveTable(db, preferred, fallback) {
  const has = (name) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined;
  if (has(preferred)) return preferred;
  if (fallback && has(fallback)) return fallback;
  return null;
}

/** Populate the synthetic large store rows directly inside the throwaway DB copy. */
function bulkSeedSyntheticDb(dbPath, dataset) {
  const db = new DatabaseSync(dbPath); // db-open-allowed: synthetic benchmark fixture store, never a live store
  try {
    const tasksTbl = resolveTable(db, 'tasks_tasks', 'tasks');
    const depsTbl = resolveTable(db, 'tasks_task_dependencies', 'task_dependencies');
    const labelsTbl = resolveTable(db, 'tasks_task_labels', 'task_labels');
    const acTbl = resolveTable(db, 'tasks_task_acceptance_criteria', 'task_acceptance_criteria');
    const sessionsTbl = resolveTable(db, 'tasks_sessions', 'sessions');
    assert.ok(tasksTbl, `expected tasks table in ${dbPath}`);

    const taskSample = {
      id: '',
      title: '',
      description: '',
      status: '',
      priority: '',
      type: '',
      role: 'work',
      scope: 'feature',
      parent_id: null,
      size: 'medium',
      position: 1,
      position_version: 0,
      labels_json: '[]',
      notes_json: '[]',
      acceptance_json: '[]',
      files_json: '[]',
      blocked_by: null,
      created_at: '',
      updated_at: '',
      completed_at: null,
      cancelled_at: null,
      pipeline_stage: null,
    };
    const insertTask = prepareSchemaAwareInsert(db, tasksTbl, taskSample);
    const insertDep = depsTbl
      ? prepareSchemaAwareInsert(db, depsTbl, { task_id: '', depends_on: '' })
      : null;
    const insertLabel = labelsTbl
      ? prepareSchemaAwareInsert(db, labelsTbl, { task_id: '', label: '' })
      : null;
    const insertAc = acTbl
      ? prepareSchemaAwareInsert(db, acTbl, {
          id: '',
          task_id: '',
          ordinal: 1,
          text: '',
          created_at: '',
        })
      : null;
    const insertSession = sessionsTbl
      ? prepareSchemaAwareInsert(db, sessionsTbl, {
          id: '',
          name: '',
          status: '',
          scope_json: '',
          current_task: null,
          agent: null,
          notes_json: '[]',
          tasks_completed_json: '[]',
          tasks_created_json: '[]',
          handoff_json: null,
          started_at: '',
          ended_at: null,
          agent_identifier: null,
          agent_handle: null,
          scope_kind: 'global',
          last_activity: '',
        })
      : null;

    const obsTbl = resolveTable(db, 'brain_observations');
    const decTbl = resolveTable(db, 'brain_decisions');
    const patTbl = resolveTable(db, 'brain_patterns');

    const insertObs = obsTbl
      ? prepareSchemaAwareInsert(db, obsTbl, {
          id: '',
          type: '',
          title: '',
          narrative: '',
          concepts_json: '[]',
          source_type: 'agent',
          agent: 'scorecard-seed',
          content_hash: '',
          quality_score: 0.8,
          created_at: '',
          updated_at: '',
          memory_tier: 'short',
          memory_type: 'episodic',
          verified: 1,
        })
      : null;
    const insertDec = decTbl
      ? prepareSchemaAwareInsert(db, decTbl, {
          id: '',
          type: '',
          decision: '',
          rationale: '',
          confidence: 'high',
          context_epic_id: null,
          context_task_id: null,
          quality_score: 0.85,
          created_at: '',
          updated_at: '',
          memory_tier: 'medium',
          memory_type: 'semantic',
          verified: 1,
          content_hash: '',
        })
      : null;
    const insertPat = patTbl
      ? prepareSchemaAwareInsert(db, patTbl, {
          id: '',
          type: '',
          pattern: '',
          context: '',
          impact: 'medium',
          extracted_at: '',
          updated_at: '',
          quality_score: 0.8,
          memory_tier: 'medium',
          memory_type: 'procedural',
          verified: 1,
          content_hash: '',
        })
      : null;

    db.exec('BEGIN');
    // Bulk-insert remaining epics (T002 already created by CLI).
    const stageFor = (status) =>
      status === 'done' ? 'contribution' : status === 'cancelled' ? 'cancelled' : 'implementation';
    for (const epic of dataset.epics.slice(1)) {
      insertTask({
        ...taskSample,
        id: epic.id,
        title: epic.title,
        description: epic.description,
        status: epic.status,
        priority: epic.priority,
        type: 'epic',
        parent_id: epic.parentId,
        size: epic.size,
        position: epic.position,
        labels_json: JSON.stringify(epic.labels),
        acceptance_json: JSON.stringify(epic.acceptance),
        created_at: epic.createdAt,
        updated_at: epic.createdAt,
        completed_at: epic.completedAt,
        pipeline_stage: stageFor(epic.status),
      });
    }
    // Bulk-insert remaining tasks (T003 already created & started by CLI).
    for (const t of dataset.tasks.slice(1)) {
      insertTask({
        ...taskSample,
        id: t.id,
        title: t.title,
        description: t.description,
        status: t.status,
        priority: t.priority,
        type: 'task',
        parent_id: t.parentId,
        size: t.size,
        position: t.position,
        labels_json: JSON.stringify(t.labels),
        acceptance_json: JSON.stringify(t.acceptance),
        blocked_by: t.blockedBy,
        created_at: t.createdAt,
        updated_at: t.updatedAt,
        completed_at: t.completedAt,
        cancelled_at: t.cancelledAt,
        pipeline_stage: stageFor(t.status),
      });
      if (insertLabel) {
        for (const label of t.labels) insertLabel({ task_id: t.id, label });
      }
      if (insertAc) {
        t.acceptance.forEach((text, idx) => {
          insertAc({
            id: `ac-${t.id}-${idx + 1}`,
            task_id: t.id,
            ordinal: idx + 1,
            text,
            created_at: t.createdAt,
          });
        });
      }
    }
    if (insertDep) {
      for (const dep of dataset.dependencies) {
        insertDep({ task_id: dep.taskId, depends_on: dep.dependsOn });
      }
    }
    if (insertSession) {
      for (const s of dataset.sessions) {
        insertSession({
          id: s.id,
          name: s.name,
          status: s.status,
          scope_json: s.scopeJson,
          current_task: s.currentTask,
          agent: s.agent,
          notes_json: '[]',
          tasks_completed_json: JSON.stringify([s.currentTask]),
          tasks_created_json: '[]',
          handoff_json: s.handoffJson,
          started_at: s.startedAt,
          ended_at: s.endedAt,
          agent_identifier: s.agent,
          agent_handle: s.agent,
          scope_kind: 'global',
          last_activity: s.endedAt,
        });
      }
    }
    if (insertObs) {
      for (const o of dataset.observations) {
        insertObs({
          id: o.id,
          type: o.type,
          title: o.title,
          narrative: o.narrative,
          concepts_json: JSON.stringify(o.concepts),
          source_type: 'agent',
          agent: 'scorecard-seed',
          content_hash: sha256Hex(o.title + o.narrative).slice(0, 16),
          quality_score: o.qualityScore,
          created_at: o.createdAt,
          updated_at: o.createdAt,
          memory_tier: 'short',
          memory_type: 'episodic',
          verified: 1,
        });
      }
    }
    if (insertDec) {
      for (const d of dataset.decisions) {
        insertDec({
          id: d.id,
          type: d.type,
          decision: d.decision,
          rationale: d.rationale,
          confidence: d.confidence,
          context_epic_id: d.contextEpicId,
          context_task_id: d.contextTaskId,
          quality_score: d.qualityScore,
          created_at: d.createdAt,
          updated_at: d.createdAt,
          memory_tier: 'medium',
          memory_type: 'semantic',
          verified: 1,
          content_hash: sha256Hex(d.decision + d.rationale).slice(0, 16),
        });
      }
    }
    if (insertPat) {
      for (const p of dataset.patterns) {
        insertPat({
          id: p.id,
          type: p.type,
          pattern: p.pattern,
          context: p.context,
          impact: p.impact,
          extracted_at: p.extractedAt,
          updated_at: p.extractedAt,
          quality_score: p.qualityScore,
          memory_tier: 'medium',
          memory_type: 'procedural',
          verified: 1,
          content_hash: sha256Hex(p.pattern + p.context).slice(0, 16),
        });
      }
    }
    db.exec('COMMIT');

    // Rebuild any FTS5 virtual tables that exist in this build's schema.
    for (const fts of ['brain_observations_fts', 'brain_decisions_fts', 'brain_patterns_fts']) {
      if (resolveTable(db, fts)) {
        try {
          db.exec(`INSERT INTO "${fts}"("${fts}") VALUES('rebuild')`);
        } catch {
          // Contentless or non-rebuildable FTS variant; skip safely.
        }
      }
    }
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Non-WAL mode or read-only journal.
    }
  } finally {
    db.close();
  }
}

/**
 * Create an isolated benchmark sandbox populated either from the pinned
 * synthetic large store (default) or an optional captured snapshot (`--snapshot`).
 *
 * Never reads `~/.cleo` or any real checkout.
 *
 * @param {{
 *   cli: string,
 *   snapshot?: string,
 *   blobs?: string,
 *   targets?: Partial<typeof SYNTHETIC_FIXTURE_SPEC.targets>,
 *   heapCapMb?: number,
 *   syntheticSpec?: typeof SYNTHETIC_FIXTURE_SPEC,
 *   startTask?: boolean,
 * }} opts
 * @returns {{
 *   root: string,
 *   home: string,
 *   project: string,
 *   env: NodeJS.ProcessEnv,
 *   sessionId: string,
 *   fixture: {
 *     kind: 'synthetic' | 'snapshot',
 *     specVersion: string,
 *     hash: string,
 *     counts: Record<string, number> | null,
 *     targets: Record<string, string>,
 *   },
 *   cleanup: () => void,
 * }}
 */
export function createScorecardSandbox(opts) {
  const heapCapMb = opts.heapCapMb ?? 1536;
  if (opts.snapshot) {
    const sb = buildSandbox(opts.snapshot, opts.blobs);
    const env = sandboxEnv(sb);
    env.CLEO_NO_UPDATE_NOTICE = '1';
    const targets = {
      taskId: opts.targets?.taskId ?? 'T15058',
      epicId: opts.targets?.epicId ?? 'T11316',
      docSlug: opts.targets?.docSlug ?? 'arch-gates-rationale',
      findQuery: opts.targets?.findQuery ?? 'benchmark',
      memoryQuery: opts.targets?.memoryQuery ?? 'benchmark',
    };
    const sesOut = runBootstrapCli(
      opts.cli,
      ['session', 'start', '--scope', 'global', '--name', 'scorecard', '--agent', 'scorecard'],
      sb.project,
      env,
      heapCapMb,
    );
    const sessionId = /"(ses_[0-9a-z_]+)"/.exec(sesOut)?.[1];
    assert.ok(sessionId, `session start failed in snapshot sandbox: ${sesOut.slice(0, 300)}`);
    env.CLEO_SESSION_ID = sessionId;
    return {
      root: sb.root,
      home: sb.home,
      project: sb.project,
      env,
      sessionId,
      fixture: {
        kind: 'snapshot',
        specVersion: 'snapshot-v1',
        hash: hashSnapshotFixture(opts.snapshot, targets),
        counts: null,
        targets,
      },
      cleanup: () => {
        rmSync(sb.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
    };
  }

  const dataset = generateSyntheticDataset(opts.syntheticSpec);
  const root = makeSandboxRoot();
  try {
    const env = sandboxEnvironment(root);
    delete env.NODE_OPTIONS;
    env.CLEO_WARM = '0';
    env.CLEO_WARM_AUTOSTART = '0';
    env.CLEO_NO_UPDATE_NOTICE = '1';
    env.CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS = '1';
    env.GIT_CEILING_DIRECTORIES = root;
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.LOG_LEVEL = 'silent';
    env.CLEO_LOG_LEVEL = 'silent';

    const project = env.CLEO_ROOT;
    const home = env.HOME;

    // Seed isolated synthetic git repo with deterministic commits and branches.
    spawnSync('git', ['init', '-q', '-b', 'main', project], { env });
    mkdirSync(join(project, 'src'), { recursive: true });
    for (const c of dataset.gitCommits) {
      writeFileSync(join(project, c.file), c.content, 'utf8');
      spawnSync('git', ['-C', project, 'add', c.file], { env });
      spawnSync(
        'git',
        [
          '-C',
          project,
          '-c',
          'user.name=bench',
          '-c',
          'user.email=bench@localhost',
          'commit',
          '-q',
          '-m',
          c.message,
        ],
        {
          env: { ...env, GIT_AUTHOR_DATE: c.date, GIT_COMMITTER_DATE: c.date },
        },
      );
    }
    for (const branch of dataset.gitBranches) {
      spawnSync('git', ['-C', project, 'branch', branch], { env });
    }

    // Bootstrap schema, identity, active session, anchor tasks, docs and initial observation via CLI.
    runBootstrapCli(
      opts.cli,
      ['init', '--name', 'cleo-scorecard-synthetic'],
      project,
      env,
      heapCapMb,
    );
    const sesOut = runBootstrapCli(
      opts.cli,
      [
        'session',
        'start',
        '--scope',
        'global',
        '--name',
        'scorecard-bench',
        '--agent',
        'scorecard',
      ],
      project,
      env,
      heapCapMb,
    );
    const sessionId = /"(ses_[0-9a-z_]+)"/.exec(sesOut)?.[1];
    assert.ok(sessionId, `session start failed in synthetic sandbox: ${sesOut.slice(0, 300)}`);
    env.CLEO_SESSION_ID = sessionId;

    const saga = dataset.sagas[0];
    const sagaId = runBootstrapCli(
      opts.cli,
      [
        'saga',
        'create',
        '--title',
        saga.title,
        '--description',
        saga.description,
        '--acceptance',
        saga.acceptance.join('|'),
        '--output',
        'id',
      ],
      project,
      env,
      heapCapMb,
    ).trim();
    assert.equal(sagaId, dataset.targets.sagaId, 'saga ID must match pinned synthetic target');

    const epic0 = dataset.epics[0];
    const epicId = runBootstrapCli(
      opts.cli,
      [
        'add',
        '--type',
        'epic',
        '--parent',
        sagaId,
        '--title',
        epic0.title,
        '--description',
        epic0.description,
        '--acceptance',
        epic0.acceptance.join('|'),
        '--output',
        'id',
      ],
      project,
      env,
      heapCapMb,
    ).trim();
    assert.equal(epicId, dataset.targets.epicId, 'epic ID must match pinned synthetic target');

    const task0 = dataset.tasks[0];
    const taskId = runBootstrapCli(
      opts.cli,
      [
        'add',
        '--type',
        'task',
        '--parent',
        epicId,
        '--title',
        task0.title,
        '--description',
        task0.description,
        '--priority',
        task0.priority,
        '--size',
        task0.size,
        '--acceptance',
        task0.acceptance.join('|'),
        '--output',
        'id',
      ],
      project,
      env,
      heapCapMb,
    ).trim();
    assert.equal(taskId, dataset.targets.taskId, 'task ID must match pinned synthetic target');

    if (opts.startTask !== false)
      runBootstrapCli(opts.cli, ['start', taskId], project, env, heapCapMb);

    // Attach all synthetic canonical docs through the real CLI blob store.
    for (const doc of dataset.docs) {
      runBootstrapCli(
        opts.cli,
        [
          'docs',
          'add',
          doc.ownerId,
          '--type',
          doc.type,
          '--slug',
          doc.slug,
          '--title',
          doc.title,
          '--content',
          doc.content,
        ],
        project,
        env,
        heapCapMb,
      );
    }

    // Seed one observation via CLI to ensure brain tables + FTS hooks are initialized.
    const obs0 = dataset.observations[0];
    runBootstrapCli(
      opts.cli,
      ['memory', 'observe', obs0.narrative, '--title', obs0.title],
      project,
      env,
      heapCapMb,
    );

    const dbPath = join(project, '.cleo', 'cleo.db');
    assert.ok(existsSync(dbPath), `expected ${dbPath} after bootstrap`);
    bulkSeedSyntheticDb(dbPath, dataset);

    return {
      root,
      home,
      project,
      env,
      sessionId,
      fixture: {
        kind: 'synthetic',
        specVersion: dataset.specVersion,
        hash: dataset.hash,
        counts: dataset.counts,
        targets: { ...dataset.targets },
      },
      cleanup: () => {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}
