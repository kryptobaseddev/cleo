#!/usr/bin/env node
/**
 * CLI startup-cost ratchet on the BUILT bundle (T13126).
 *
 * ## Why the built bundle, and not the source
 *
 * Gates 19 and 25 check the CLI SOURCE graph, and they were green while every
 * `cleo` call evaluated all of CORE: the CLI was bundled without esbuild code
 * splitting, and esbuild then turns each lazy `import('@cleocode/core')` it
 * inlines into a top-level static import of the single output file. On
 * 2026-10-03 `cleo --version` loaded ~3,900 modules and peaked at ~440 MB RSS
 * while the source said "lazy". The only measurement that cannot be fooled
 * that way is the one this script takes: what the built CLI actually loads.
 *
 * ## What it checks
 *
 * 1. Static graph. Walks `packages/cleo/dist/cli/index.js` and the chunks it
 *    imports statically (dynamic `import()` is not followed) and fails when that
 *    graph names a forbidden external, such as the CORE or contracts barrel.
 * 2. Runtime probes. Runs the built CLI for each probe in {@link PROBES} inside a
 *    throwaway HOME, CLEO_HOME and project (never a real store), with a module
 *    load tracer, and fails when a probe:
 *      - loads a module matching one of its `forbid` patterns,
 *      - loads more file modules than its `maxModules` budget, or
 *      - exceeds a recovery read's first or repeat elapsed-time budget, or
 *      - peaks above its `maxRssMb` ceiling.
 *
 * ## The ratchet
 *
 * Module counts are deterministic for a given lockfile, so they are the
 * ratchet; RSS ceilings are generous and catch only gross regressions. When a
 * change lowers a probe's count, lower its `maxModules` in the same PR (keep
 * ~10% headroom for dependency bumps). Raising a budget needs a reason in the
 * PR that says what the new modules buy.
 *
 * Usage (after `pnpm run build`):
 *   node scripts/check-cli-startup-graph.mjs          # check
 *   node scripts/check-cli-startup-graph.mjs --json   # print measurements as JSON
 *
 * `--check` and `--strict` (passed by `cleo check arch`, gate 39) behave the
 * same: the budgets are already the ratchet.
 *
 * The gate needs a CURRENT build: a missing entry, a build older than the CLI
 * or CORE source, or a `dist/cli/index.js` that `tsc -b` overwrote with per-file
 * output (not the esbuild bundle) would measure code that is not what ships.
 * In CI (`CI` set) or with `--require-build` that fails (exit 2). Locally it is
 * SKIPPED (exit {@link SKIPPED_EXIT_CODE}, which `cleo check arch` reports as
 * skipped), so a pre-push `cleo check arch` never demands a full build; CI
 * builds first and enforces it.
 *
 * @task T13126
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { waitForSandboxProcesses } from './lib/sandbox-env.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

/** The built CLI entry this gate measures. */
export const CLI_ENTRY = join(REPO_ROOT, 'packages/cleo/dist/cli/index.js');

/** The installed `cleo` binary's script: its `hook` fast path runs before the CLI bootstrap. */
const BIN_ENTRY = join(REPO_ROOT, 'packages/cleo/bin/cleo.js');

/**
 * Exit code for "precondition absent locally, nothing measured". `cleo check
 * arch` reports a gate that exits with it as skipped, not failed.
 */
export const SKIPPED_EXIT_CODE = 78;

/** A marker only the esbuild CLI bundle carries (build.mjs's banner). */
const BUNDLE_MARKER = 'cleocode.cli.sqliteWarningFilter';

/**
 * Bare specifiers the entry's STATIC graph must never import: each one drags a
 * barrel (and everything it re-exports) into every invocation.
 */
export const FORBIDDEN_STATIC_EXTERNALS = Object.freeze([
  '@cleocode/core',
  '@cleocode/core/internal',
  '@cleocode/contracts',
]);

/** Loaded-module URL patterns that mean "a barrel or a heavy subsystem loaded". */
const CORE_BARREL = /\/core\/dist\/(index|internal)\.js$/;
const CONTRACTS_BARREL = /\/contracts\/dist\/index\.js$/;
const RUNTIME_MCP_BARREL = /\/runtime\/dist\/gateway\/mcp\/index\.js$/;
const STORE_STACK = /\/drizzle-orm\/|^node:sqlite$/;
const MODEL_SDKS = /\/(@anthropic-ai|openai|@ai-sdk|@aws-sdk|@google|js-tiktoken)\//;
/** CORE's human-renderer entry point: JSON output (`--version`, agents) never needs it. */
const CORE_RENDER = /\/core\/dist\/render\/index\.js$/;
/** zod: the store's read path validates without it (T15077). */
const ZOD = /\/node_modules\/zod\//;
/** The operation describer `--describe` loads (its output contracts pull in zod schemas). */
const DESCRIBE_OPERATION = /\/core\/dist\/dispatch\/describe-operation\.js$/;
/** The output-contract table a failed `--field` pointer loads for its remedy. */
const OUTPUT_CONTRACTS = /\/core\/dist\/dispatch\/contracts\/output-contracts\.js$/;
/** drizzle's ES module `node-sqlite` driver, the build the store loads (T13126). */
const DRIZZLE_ESM_DRIVER = /\/drizzle-orm\/node-sqlite\/driver\.js$/;
/** Any file of drizzle's CommonJS build: the store falls back to it only when require(esm) fails. */
const DRIZZLE_CJS = /\/drizzle-orm\/.*\.cjs$/;
/** Read-only commands that need no hook, skill or release registrations (T15800). */
const CORE_REGISTRATIONS = /\/core\/dist\/registrations\.js$/;
/** Document reads need neither changeset frontmatter nor CAAMP's skill parsers. */
const YAML_PARSERS = /\/(yaml|js-yaml|gray-matter)\//;
const DOC_WRITERS = /\/core\/dist\/docs\/(docs-update|projection)\.js$/;
const DOC_READ_FORBIDDEN = [
  CORE_BARREL,
  CONTRACTS_BARREL,
  MODEL_SDKS,
  DRIZZLE_CJS,
  CORE_REGISTRATIONS,
  YAML_PARSERS,
  DOC_WRITERS,
];
/** Reads the goal records of a Claude Code session file at every turn end (T16589). */
const HARNESS_GOAL = /\/core\/dist\/goal\/harness-goal\.js$/;
/** Lead handoff / crash-checkpoint modules plain `update --note` must never load (T15739). */
const RESUME_LEAD = /\/core\/dist\/sessions\/resume-lead\.js$/;
const LEAD_CHECKPOINT = /\/core\/dist\/sessions\/lead-checkpoint\.js$/;

/**
 * @typedef {object} Probe
 * @property {string} name - Label used in reports.
 * @property {string[]} args - CLI arguments.
 * @property {boolean} [needsProject] - Run inside an initialised throwaway project.
 * @property {Record<string, string>} [env] - Extra environment for this probe (e.g. a feature flag).
 * @property {string} [noMoreModulesThan] - Name of an earlier probe whose module count this
 *   probe may not exceed (a flag must cost the same command no extra modules).
 * @property {RegExp[]} forbid - Module URL patterns this probe must not load.
 * @property {RegExp[]} [require] - Module URL patterns this probe must load:
 *   proof that it still exercises the code path it guards.
 * @property {number} [expectExit] - Exit code the command must return.
 * @property {boolean} [ownSession] - Run bound to a fresh session started for this
 *   probe alone, so another probe ending the shared session cannot break it.
 * @property {boolean} [session] - Run bound to a session started in the sandbox
 *   project (a mutation refuses without one).
 * @property {'bin'} [entry] - Run `packages/cleo/bin/cleo.js` (the installed `cleo`,
 *   whose `hook` fast path skips the CLI bootstrap) instead of the built CLI entry.
 * @property {string} [input] - Stdin for the command; `{project}` is replaced with
 *   the sandbox project directory.
 * @property {{ sessions: number, debriefKb: number, doneTasks?: number, pendingTasks?: number, taskKb?: number }} [seedEndedSessions] - Run in a
 *   project of its own whose store first gets this many ended sessions, each with a
 *   debrief of this size: the large-store shape whose whole-table session reads
 *   exhausted a 1.5 GB heap (T14453). `doneTasks` also seeds that many done
 *   tasks with `taskKb` descriptions: the shape whose whole-table task read
 *   the session end handoff made (T14680). `pendingTasks` seeds that many open
 *   tasks too: the open population the briefing and handoff read is capped
 *   (T14679, T14682).
 * @property {number} [seedGateTasks] - Run in a project of its own seeded with that
 *   many open tasks whose acceptance holds a structured gate of every kind
 *   (T15077): reading one validates each gate, which must not load zod.
 * @property {boolean} [seedLeadHandoff] - Run in a project of its own whose continuation
 *   root holds a typed lead handoff (T15646).
 * @property {number} maxModules - Budget of loaded `file:` modules (the ratchet).
 * @property {number} maxRssMb - Ceiling on peak resident set size, in MB.
 * @property {number} [maxMs] - Wall time including process startup.
 * @property {number} [maxRepeatMs] - Run again in a new process against the same project.
 */

/**
 * Probes and their budgets, measured 2026-10-03 on macOS / Node 24.21 after code
 * splitting (T13126). Before it, every probe loaded ~3,900 modules:
 *
 * | probe   | modules | peak RSS (traced) |
 * |---------|---------|-------------------|
 * | version |     214 |  87 MB            |
 * | help    |      75 |  64 MB            |
 * | show    |   2,412 | 396 MB            |
 *
 * Loading CORE's human renderers only for human output (T13126) took
 * `--version` to 64 modules / 55 MB. Then the dispatch layer stopped loading
 * the CORE barrel for the hot reads (lazy domain handlers,
 * `@cleocode/runtime/gateway/dispatch`, narrow imports): `show` and `find`
 * load ~1,050 modules. With contracts values imported from their leaf modules
 * and the read-path leaves, `show` and `find` load ~820 modules (~190 MB) and
 * `list --human` ~880. With the tasks domain handlers loaded per operation,
 * the token recorder loaded only for mutations and `cleo current` on a leaf,
 * `show`, `find` and `current` load ~450 modules (~135 MB). `session status`
 * (a leaf, ~540 modules, ~175 MB) and `briefing` (~710 modules, ~190 MB; it
 * loaded the whole CORE barrel, ~3,000 modules) dispatch barrel-free (T13166).
 * Every other operation loads `@cleocode/core/registrations` (CORE's
 * module-load registrations) instead of the barrel: `next` ~665 modules
 * (~155 MB) and `add`, a mutation bound to a sandbox session, ~820 (~195 MB),
 * where both loaded ~3,000. `dash` (~640 modules, ~150 MB, was ~3,000 and
 * ~275 MB) loads the admin domain's operations one at a time. `config get`
 * (~420 modules, ~120 MB, was ~2,750 and ~250 MB) imports its helpers from
 * their defining modules, and its probe reads a real key so it measures the
 * success path. The agent hot-path domains (verify, deps, orchestrate, memory,
 * docs, nexus, doctor) load their handlers per operation and import CORE from
 * defining modules (T13126): `verify` ~920 modules (~225 MB, was ~265),
 * `deps show` ~650 (~155 MB, was ~260), `orchestrate status` ~845 (~190 MB,
 * was ~270), `memory find` ~670 (~160 MB, was ~275; the `@cleocode/core/memory`
 * barrel pulled the model runner and every provider SDK), `docs list` ~835
 * (~205 MB, was ~270), `nexus status` ~645 (~190 MB, was ~275) and `doctor`
 * ~925 (~210 MB, was ~280).
 * `hook-stop-no-goal` (T13830) runs the installed `cleo` binary's Claude Code
 * Stop hook with no goal workspace: ~25 modules (T15623; ~260 while every turn
 * loaded CAAMP and the config for ask-enforce), no store and no CORE barrel.
 * `goal-status-no-goal` (T15623) runs that binary's `cleo goal status`, which
 * answers without the CLI bootstrap: ~53 modules, no store (was ~400).
 * `describe` covers
 * the `--describe` path, which loads the operation describer through
 * `require(esm)`. Lower each budget in the PR that lowers its count.
 *
 * T15077 took zod and the zod-built contracts schemas off the store path (the
 * store validates rare payloads through schemas built on first use, and its
 * hot reads without zod), and imported LAFS from its leaf modules instead of
 * its barrel: `show` ~400 modules, `find` ~395, `current` ~390 (all were
 * ~500), `--version` 46 and `--help` 54 (were 64 and 75). `docs fetch`
 * (~694, was ~900) no longer loads the CAAMP skill library, and with it
 * gray-matter and two js-yaml copies beside `yaml`.
 *
 * RSS ceilings recalibrated 2026-11-09 (T14348, T14392). The earlier ceilings
 * were read on CI runners that the build just before this gate had driven
 * into swap: core's single esbuild call peaked at 14.8 GiB on a 16 GiB
 * ubuntu-latest runner. That host read every probe 3-8 MB lower (`--version`
 * 57 MB against 60 MB on the same commit and identical build output, the gap
 * surviving dropped caches and THP=never). Once Wave 5 bundled in batches, the
 * runner stayed clean and doctor crossed its 260 MB ceiling. Rule, the same for
 * every probe: a ceiling sits at least 10% above the clean-host peak
 * (ceiling >= peak / 0.9, rounded up to 5 MB). None was lowered, and module
 * budgets are unchanged. Clean-host readings: 4 ubuntu-latest replicas x 3
 * runs (CI run 42741857598), in MB:
 *
 * | probe | n | min | max | mean | sd | ceiling |
 * |-------|---|-----|-----|------|----|---------|
 * | version | 12 | 60 | 60 | 60 | 0.0 | 120 |
 * | help | 12 | 65 | 66 | 65.2 | 0.4 | 120 |
 * | show | 12 | 156 | 160 | 159 | 1.0 | 200 |
 * | find | 12 | 157 | 158 | 157.4 | 0.5 | 200 |
 * | list-human | 12 | 159 | 161 | 160.1 | 0.5 | 200 |
 * | field-miss | 12 | 161 | 165 | 163.7 | 1.4 | 200 |
 * | current | 12 | 158 | 159 | 158.2 | 0.4 | 200 |
 * | session-status | 12 | 155 | 159 | 157.9 | 1.0 | 240 |
 * | briefing | 12 | 194 | 197 | 195.2 | 1.0 | 260 |
 * | next | 12 | 189 | 191 | 190.6 | 0.6 | 215 (was 200) |
 * | add | 12 | 197 | 199 | 197.7 | 0.6 | 240 |
 * | dash | 12 | 178 | 188 | 185.6 | 2.5 | 210 (was 200) |
 * | config-get | 12 | 137 | 140 | 137.8 | 0.9 | 170 |
 * | describe | 12 | 145 | 148 | 146.4 | 1.0 | 200 |
 * | show-existing | 12 | 156 | 159 | 158.1 | 0.8 | 200 |
 * | show-fill-first | 12 | 157 | 159 | 158.1 | 0.5 | 200 |
 * | show-filled | 12 | 158 | 159 | 158.4 | 0.5 | 200 |
 * | verify | 12 | 250 | 262 | 257.6 | 2.8 | 295 (was 280) |
 * | deps-show | 12 | 166 | 185 | 182.6 | 5.6 | 210 |
 * | orchestrate-status | 12 | 205 | 209 | 207.4 | 1.8 | 250 |
 * | memory-find | 12 | 179 | 193 | 190.3 | 4.9 | 215 (was 210) |
 * | docs-list | 12 | 216 | 222 | 221.2 | 1.7 | 260 |
 * | nexus-status | 12 | 198 | 205 | 202 | 2.0 | 250 |
 * | hook-stop-no-goal | 12 | 81 | 83 | 81.3 | 0.6 | 120 |
 * | doctor | 12 | 259 | 277 | 262.5 | 4.5 | 310 (was 260) |
 * | session-end | 12 | 195 | 200 | 197.7 | 1.4 | 240 |
 *
 * Three CLI paths load ES modules through `require(esm)`, which throws
 * `ERR_REQUIRE_ASYNC_MODULE` when the loaded graph uses top-level await: the
 * store's drizzle driver (`core/src/store/drizzle-node-sqlite.ts`), CORE's
 * human renderers, the output-contract table behind a failed `--field` pointer
 * and the operation describer behind `--describe` (all three through
 * `cleo/src/cli/lib/load-esm-sync.ts`). `list-human` and
 * `field-miss` run the last two and must exit as expected, so top-level await
 * reaching either graph fails this gate. The drizzle driver falls back to its
 * CommonJS build instead of failing, so every store-opening probe forbids
 * drizzle's `.cjs` files and requires the ES module driver.
 *
 * @type {readonly Probe[]}
 */
export const PROBES = Object.freeze([
  {
    name: 'version',
    args: ['--version'],
    forbid: [CORE_BARREL, CONTRACTS_BARREL, STORE_STACK, MODEL_SDKS, CORE_RENDER],
    maxModules: 50,
    maxRssMb: 120,
  },
  {
    name: 'help',
    args: ['--help'],
    forbid: [CORE_BARREL, CONTRACTS_BARREL, STORE_STACK, MODEL_SDKS, CORE_RENDER],
    maxModules: 60,
    maxRssMb: 120,
  },
  {
    name: 'show',
    args: ['show', 'T001'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    require: [DRIZZLE_ESM_DRIVER],
    // T15187: +1 for store/schema/column-transforms.js, split out so that Nexus can use the merge rules without Drizzle.
    // T16407: +1 for store/sync/strip-values.js, the one rule for values that never leave the device (capture and row hash).
    maxModules: 402,
    maxRssMb: 200,
  },
  {
    name: 'find',
    args: ['find', 'probe'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    require: [DRIZZLE_ESM_DRIVER],
    maxModules: 400,
    maxRssMb: 200,
  },
  {
    name: 'list-human',
    args: ['list', '--human'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    require: [CORE_RENDER, DRIZZLE_ESM_DRIVER],
    // ExitCode.NO_DATA: the throwaway project has no tasks; the renderer still runs.
    expectExit: 100,
    maxModules: 465,
    maxRssMb: 200,
  },
  {
    name: 'field-miss',
    args: ['list', '--field', '/data/no-such-field'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    require: [OUTPUT_CONTRACTS],
    // ExitCode.NOT_FOUND: E_FIELD_NOT_FOUND, with the contract's valid pointers as the fix.
    expectExit: 4,
    maxModules: 485,
    maxRssMb: 200,
  },
  {
    name: 'current',
    args: ['current'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    maxModules: 400,
    maxRssMb: 200,
  },
  {
    name: 'session-status',
    args: ['session', 'status'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    maxModules: 400,
    maxRssMb: 240,
  },
  {
    name: 'briefing',
    args: ['briefing'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    // T15187: +1 for store/schema/column-transforms.js, split out so that Nexus can use the merge rules without Drizzle.
    // T16407: +1 for store/sync/strip-values.js, the one rule for values that never leave the device (capture and row hash).
    maxModules: 782,
    maxRssMb: 260,
  },
  // T16248: use a seeded project and require a real continuation. Setup is outside the clock.
  {
    name: 'briefing-lead',
    args: ['briefing', '--field', '/data/resume/projectAnchors/leadRead/cli'],
    env: { CLEO_AGENTMBX_BIN: './agentmbx', CLAUDE_CODE_SESSION_ID: 'probe-lead' },
    needsProject: true,
    seedLeadHandoff: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 820,
    maxRssMb: 260,
    maxMs: 3000,
  },
  {
    name: 'board-lead',
    args: ['session', 'board', '--lead', '--field', '/data/continuation'],
    env: { CLEO_AGENTMBX_BIN: './agentmbx', CLAUDE_CODE_SESSION_ID: 'probe-lead' },
    needsProject: true,
    seedLeadHandoff: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 790,
    maxRssMb: 225,
    maxMs: 2000,
    maxRepeatMs: 2000,
  },
  {
    // T15646: a bare `cleo resume` prints the typed lead handoff to the session a stub
    // AgentMBX names as the lead. The field read exits non-zero if it falls back to the
    // board. 514 modules, 148 MB on ubuntu-latest.
    name: 'resume-lead',
    args: ['resume', '--no-prs', '--field', '/data/savedNextAction'],
    env: { CLEO_AGENTMBX_BIN: './agentmbx', CLAUDE_CODE_SESSION_ID: 'probe-lead' },
    needsProject: true,
    seedLeadHandoff: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 560,
    maxRssMb: 200,
    maxMs: 2400,
    maxRepeatMs: 2000,
  },
  {
    name: 'next',
    args: ['next'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS, CORE_REGISTRATIONS],
    maxModules: 535,
    maxRssMb: 215,
  },
  {
    name: 'add',
    args: [
      'add',
      'Probe saga',
      '--type',
      'saga',
      '--description',
      'probe',
      '--acceptance',
      'a|b|c|d|e',
    ],
    needsProject: true,
    session: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 860,
    maxRssMb: 240,
  },
  {
    // T15739: a plain `cleo update --note` (even on a task with typed
    // leadHandoff history, prose mentioning "leadHandoff", and
    // CLEO_AGENT_ROLE=lead) must load neither resume-lead / lead-checkpoint
    // (isHandoffNote and newestLeadHandoff live in leaf sessions/handoff-note.js)
    // nor the CORE barrel via task-v1-projection.
    name: 'update-note',
    args: ['update', 'T600001', '--note', 'probe note mentioning "leadHandoff"'],
    env: { CLEO_AGENT_ROLE: 'lead' },
    needsProject: true,
    seedLeadHandoff: true,
    ownSession: true,
    forbid: [CORE_BARREL, CONTRACTS_BARREL, MODEL_SDKS, DRIZZLE_CJS, RESUME_LEAD, LEAD_CHECKPOINT],
    expectExit: 0,
    maxModules: 980,
    maxRssMb: 240,
  },
  {
    name: 'dash',
    args: ['dash'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    maxModules: 685,
    maxRssMb: 210,
  },
  {
    name: 'config-get',
    args: ['config', 'get', 'output.defaultFormat'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 445,
    maxRssMb: 170,
  },
  {
    name: 'describe',
    args: ['list', '--describe'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    require: [DESCRIBE_OPERATION],
    expectExit: 0,
    maxModules: 460,
    maxRssMb: 200,
  },
  {
    // T12341 C1: the same read on the same (now non-empty) store with row uids
    // off, the yardstick for the two probes below.
    name: 'show-existing',
    args: ['show', 'T001'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 390,
    maxRssMb: 200,
  },
  {
    // T12341 C1: the first open with row uids on fills the sandbox store.
    name: 'show-fill-first',
    args: ['show', 'T001'],
    needsProject: true,
    env: { CLEO_ROW_UID_FILL: '1' },
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 390,
    maxRssMb: 200,
  },
  {
    // T12341 C1: once filled, an open with row uids on loads no more than the
    // same command with them off (the fill pass and its writers are skipped).
    name: 'show-filled',
    args: ['show', 'T001'],
    needsProject: true,
    env: { CLEO_ROW_UID_FILL: '1' },
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    noMoreModulesThan: 'show-existing',
    maxModules: 390,
    maxRssMb: 200,
  },
  {
    // T15077: the same reads on a store whose tasks carry structured gates of
    // every kind. Reading them validated each gate with zod (find on the
    // cleocode store loaded 457 modules); they now validate without it.
    name: 'show-gates',
    args: ['show', 'T700000'],
    needsProject: true,
    seedGateTasks: 20,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS, ZOD],
    expectExit: 0,
    maxModules: 400,
    maxRssMb: 200,
  },
  {
    name: 'find-gates',
    args: ['find', 'gate'],
    needsProject: true,
    seedGateTasks: 20,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS, ZOD],
    expectExit: 0,
    maxModules: 400,
    maxRssMb: 200,
  },
  {
    name: 'current-gates',
    args: ['current'],
    needsProject: true,
    seedGateTasks: 20,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS, ZOD],
    expectExit: 0,
    maxModules: 400,
    maxRssMb: 200,
  },
  {
    name: 'verify',
    args: ['verify', 'T001'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 1000,
    maxRssMb: 295,
  },
  {
    // T15740: in advisory mode, `cleo complete` with unmet verification gates exits 45
    // (E_CLEO_GATE_DEPENDENCY) and projects a task/v1 refusal through
    // `@cleocode/runtime/gateway/mcp/task-v1-emitter`. When
    // `runtime/gateway/mcp/server.ts` imported `getLogger` from `@cleocode/core`
    // and `task-v1-projection.ts` imported the whole `@cleocode/runtime/gateway/mcp`
    // barrel, this path loaded 2,054 modules and ~271-282 MiB RSS (with the CORE
    // barrel, contracts barrel, and model SDKs). Pin `PATH` empty so a dev machine's
    // npm-global `agentmbx` cannot inject +107 modules into the measurement.
    name: 'complete-gate-fail',
    args: ['complete', 'T001'],
    needsProject: true,
    session: true,
    env: { PATH: '', CLEO_LIFECYCLE_MODE: 'advisory' },
    forbid: [CORE_BARREL, CONTRACTS_BARREL, RUNTIME_MCP_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 45,
    maxModules: 900,
    maxRssMb: 240,
  },
  {
    name: 'deps-show',
    args: ['deps', 'show', 'T001'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 690,
    maxRssMb: 210,
  },
  {
    name: 'orchestrate-status',
    args: ['orchestrate', 'status'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 920,
    maxRssMb: 250,
  },
  {
    name: 'memory-find',
    args: ['memory', 'find', 'probe'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    // T16407: +1 for store/sync/strip-values.js, the one rule for values that never leave the device (capture and row hash).
    maxModules: 731,
    maxRssMb: 215,
  },
  {
    name: 'docs-list',
    args: ['docs', 'list'],
    needsProject: true,
    forbid: DOC_READ_FORBIDDEN,
    expectExit: 0,
    maxModules: 525,
    maxRssMb: 260,
  },
  {
    // T15074: the worktree command and dispatch domain imported the
    // `@cleocode/core/internal` barrel, which loaded 2,361 modules for a
    // listing, the openai and anthropic SDKs among them. They now import the
    // defining modules. Budget per T15074 AC2; lower it to the CI reading.
    name: 'worktree-list',
    args: ['worktree', 'list', '--json'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS, CORE_REGISTRATIONS],
    expectExit: 0,
    maxModules: 440,
    maxRssMb: 260,
  },
  {
    // The empty project exercises the read model's missing-slug suggestions.
    name: 'docs-fetch',
    args: ['docs', 'fetch', 'no-such-doc'],
    needsProject: true,
    forbid: DOC_READ_FORBIDDEN,
    expectExit: 4,
    maxModules: 525,
    maxRssMb: 245,
  },
  {
    name: 'nexus-status',
    args: ['nexus', 'status'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    // T14909: +1, resources/safe-signal.js (spawn-wrapper's two group kills go through the one guard
    // that refuses 0, 1, this process and its own group; the module is 120 lines, node:fs and
    // node:child_process only).
    // T15187: +1 for store/schema/column-transforms.js, split out so that Nexus can use the merge rules without Drizzle.
    // T16407: +1 for store/sync/strip-values.js, the one rule for values that never leave the device (capture and row hash).
    maxModules: 708,
    maxRssMb: 250,
  },
  {
    // T13830: Claude Code runs `cleo hook stop` on every turn. With no goal
    // workspace it must not open a store or load a CORE barrel. It never ends
    // the session (T13913).
    name: 'hook-stop-no-goal',
    entry: 'bin',
    args: ['hook', 'stop', '--provider', 'claude-code'],
    input:
      '{"session_id":"probe","transcript_path":"/nonexistent","cwd":"{project}","hook_event_name":"Stop","stop_hook_active":false}',
    needsProject: true,
    forbid: [CORE_BARREL, CONTRACTS_BARREL, STORE_STACK, MODEL_SDKS, CORE_RENDER],
    expectExit: 0,
    // T16578: the look for side files at the end of a turn, `harness/side-file*` and what it reads with.
    maxModules: 45,
    maxRssMb: 120,
  },
  {
    // T16578: Claude Code runs `cleo hook side-file` before a text file is
    // written. A file that is only counted opens no store.
    name: 'hook-side-file',
    entry: 'bin',
    args: ['hook', 'side-file', '--provider', 'claude-code'],
    input:
      '{"session_id":"probe","cwd":"{project}","hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"{project}/findings.md","content":"x"}}',
    needsProject: true,
    forbid: [CORE_BARREL, CONTRACTS_BARREL, STORE_STACK, MODEL_SDKS, CORE_RENDER],
    expectExit: 0,
    maxModules: 30,
    maxRssMb: 120,
  },
  {
    // T16589: the same turn end of a real session, whose file is searched for a goal
    // set with `/goal`. The probe above names no file, so it skips that search.
    name: 'hook-stop-with-transcript',
    entry: 'bin',
    args: ['hook', 'stop', '--provider', 'claude-code'],
    input:
      '{"session_id":"probe","transcript_path":"{project}/probe-session.jsonl","cwd":"{project}","hook_event_name":"Stop","stop_hook_active":false}',
    needsProject: true,
    forbid: [CORE_BARREL, CONTRACTS_BARREL, STORE_STACK, MODEL_SDKS, CORE_RENDER],
    require: [HARNESS_GOAL],
    expectExit: 0,
    // T16578: with the look for side files, as in the probe above.
    maxModules: 45,
    maxRssMb: 120,
  },
  {
    // T15623: `bin/cleo.js` answers a plain `cleo goal status` itself; with no
    // goal it opens no store, loads no barrel and never parses YAML.
    name: 'goal-status-no-goal',
    entry: 'bin',
    args: ['goal', 'status'],
    needsProject: true,
    forbid: [CORE_BARREL, CONTRACTS_BARREL, STORE_STACK, MODEL_SDKS, CORE_RENDER],
    expectExit: 0,
    maxModules: 60,
    maxRssMb: 120,
  },
  {
    name: 'doctor',
    args: ['doctor'],
    needsProject: true,
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    // T14751: +2 for the steward watchdog check: memory/maintain-health.js
    // (it loads neither the maintain pass nor the dream lock) and the unit's
    // own status, memory/steward-unit.js (T14750), never re-derived.
    // T14803: +1, worktree/dist/worktree-root.js (the Spotlight / Time Machine exclusion
    // that makes the default worktree root; doctor loads the worktree package).
    // T14856: +2 for the store-size check: system/store-size-check.js and
    // sessions/session-payload-archive.js (its read-only archive planner).
    // T14909: +1, resources/safe-signal.js (the shared group-kill guard; see nexus-status).
    // T14876: +2 for the stuck_processes check: doctor/stuck-processes.js and the
    // ps reader it shares with `cleo doctor system`, doctor/system-health.js.
    // T15187: +1 for store/schema/column-transforms.js, split out so that Nexus can use the merge rules without Drizzle.
    // T16407: +1 for store/sync/strip-values.js, the one rule for values that never leave the device (capture and row hash).
    maxModules: 1025,
    maxRssMb: 310,
  },
  {
    // T13834: Claude Code's SessionEnd hook runs `cleo session end` (T13913;
    // every Stop ran it before). It loaded the whole CORE barrel (~2,170
    // modules, ~1.7 s) for two post-end memory helpers; from their defining
    // modules it is ~905. It ends a session of its own (T13847).
    name: 'session-end',
    args: ['session', 'end', '--quiet'],
    needsProject: true,
    ownSession: true,
    forbid: [CORE_BARREL, CONTRACTS_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    // T15187: +1 for store/schema/column-transforms.js, split out so that Nexus can use the merge rules without Drizzle.
    // T16407: +1 for store/sync/strip-values.js, the one rule for values that never leave the device (capture and row hash).
    maxModules: 802,
    maxRssMb: 240,
  },
  {
    // T14453: `session start` on a store with 2,000 ended sessions (64 KB
    // debriefs, ~130 MB). It read the whole sessions table five times and
    // peaked at ~1 GB RSS (macOS, 2026.11.19; an empty store peaks at ~215 MB);
    // a 2.2 GB store exhausted the 1.5 GB heap. Reads are now narrowed in SQL
    // and paged on the id, so no step touches every debrief: 830 modules on
    // ubuntu-latest. The store is settled first (see seedEndedSessions): the
    // one-time row-identity fill of the seeded rows read as 340-348 MB.
    // T14679 · T14682: its briefing read every task row (queryTasks({})); it now
    // reads at most OPEN_SCOPE_TASK_CAP open summary rows, ids and counts, so
    // the store also holds 8,000 done and 5,000 pending tasks (8 KB each):
    // 816 modules and 242 MB RSS on ubuntu-latest.
    name: 'session-start-large-store',
    args: [
      'session',
      'start',
      '--scope',
      'global',
      '--agent',
      'probe-large',
      '--name',
      'probe-large',
    ],
    needsProject: true,
    seedEndedSessions: {
      sessions: 2000,
      debriefKb: 64,
      doneTasks: 8000,
      pendingTasks: 5000,
      taskKb: 8,
    },
    forbid: [CORE_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    maxModules: 780,
    maxRssMb: 300,
  },
  {
    // T14680: `session end` on the same seeded store. After its write it read
    // the whole sessions table six times (the `--session` lookup, the
    // summarization read, the debrief, handoff and persist lookups, and the
    // chain walk), so on a 2.2 GB store it aborted at the 1.5 GB heap after
    // the end committed. Each read is now one row by id. Its handoff also read
    // every task row (queryTasks({})); it now reads only open tasks, so the
    // store carries 8,000 done tasks with 8 KB descriptions too. Its own
    // session starts in the seeded store, chained to the newest seeded session.
    name: 'session-end-large-store',
    args: ['session', 'end', '--quiet'],
    needsProject: true,
    ownSession: true,
    // T14682: and 5,000 pending tasks, read as capped summary rows.
    seedEndedSessions: {
      sessions: 2000,
      debriefKb: 64,
      doneTasks: 8000,
      pendingTasks: 5000,
      taskKb: 8,
    },
    forbid: [CORE_BARREL, CONTRACTS_BARREL, MODEL_SDKS, DRIZZLE_CJS],
    expectExit: 0,
    // T15187: +1 for store/schema/column-transforms.js, split out so that Nexus can use the merge rules without Drizzle.
    // T16407: +1 for store/sync/strip-values.js, the one rule for values that never leave the device (capture and row hash).
    maxModules: 802,
    maxRssMb: 300,
  },
]);

// ---------------------------------------------------------------------------
// 1. Static graph of the built entry
// ---------------------------------------------------------------------------

/**
 * Specifiers of a module's STATIC imports and re-exports (`import ... from`,
 * `import "x"`, `export ... from`). Dynamic `import("x")` is excluded: it costs
 * nothing until the code that calls it runs.
 *
 * @param {string} source - JavaScript module source (esbuild ESM output).
 * @returns {string[]} Specifiers in source order.
 */
export function staticImportSpecifiers(source) {
  const specifiers = [];
  const statement =
    /(?:^|[\n;])[ \t]*(?:import|export)\b(?![ \t]*\()[^'"`;]*?(?:\bfrom[ \t]*)?["']([^"']+)["']/g;
  for (const match of source.matchAll(statement)) {
    if (match[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

/**
 * Walk the static graph of `entry` through relative imports.
 *
 * @param {string} entry - Absolute path of the entry module.
 * @param {(path: string) => string} [read] - Source reader (injectable for tests).
 * @returns {{ files: string[], bytes: number, externals: string[] }} Files in
 *   the graph, their total size, and the bare specifiers they import.
 */
export function walkStaticGraph(entry, read = (path) => readFileSync(path, 'utf8')) {
  const seen = new Set();
  const externals = new Set();
  const queue = [entry];
  let bytes = 0;
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    const source = read(file);
    bytes += Buffer.byteLength(source);
    for (const specifier of staticImportSpecifiers(source)) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        queue.push(resolve(dirname(file), specifier));
      } else if (!specifier.startsWith('node:')) {
        externals.add(specifier);
      }
    }
  }
  return { files: [...seen], bytes, externals: [...externals].sort() };
}

// ---------------------------------------------------------------------------
// 2. Runtime probes
// ---------------------------------------------------------------------------

/** Module-load tracer injected with `--import`; writes its findings at exit. */
const TRACER_SOURCE = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const urls = [];
registerHooks({ load(url, context, nextLoad) { urls.push(url); return nextLoad(url, context); } });
process.on('exit', () => {
  writeFileSync(process.env.CLEO_STARTUP_TRACE_OUT, JSON.stringify({
    urls, maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  }));
});
`;

/**
 * @typedef {object} ProbeResult
 * @property {string} name
 * @property {number | null} exitCode
 * @property {number} modules - Loaded `file:` modules.
 * @property {number} maxRssMb
 * @property {number} ms
 * @property {string[]} urls - Every loaded module URL.
 * @property {string} stderr - The command's stderr, for failure reports.
 */

/**
 * Run the built CLI once under the tracer, in a sandbox.
 *
 * @param {Probe} probe
 * @param {{ sandbox: string, tracer: string, project: string, sessionId: string }} env
 * @returns {ProbeResult}
 */
function runProbe(probe, env) {
  const traceOut = join(env.sandbox, `${probe.name}.trace.json`);
  const home = join(env.sandbox, 'home');
  const start = performance.now();
  const child = spawnSync(
    process.execPath,
    [
      '--max-old-space-size=1536',
      '--disable-warning=ExperimentalWarning',
      '--import',
      pathToFileURL(env.tracer).href,
      probe.entry === 'bin' ? BIN_ENTRY : CLI_ENTRY,
      ...probe.args,
    ],
    {
      cwd: probe.needsProject ? env.project : env.sandbox,
      encoding: 'utf8',
      ...(probe.input !== undefined
        ? { input: probe.input.replaceAll('{project}', env.project) }
        : {}),
      timeout: 120_000,
      env: {
        ...sandboxEnv(home, traceOut),
        ...(probe.session || probe.ownSession ? { CLEO_SESSION_ID: env.sessionId } : {}),
        ...(probe.env ?? {}),
      },
    },
  );
  const ms = Math.ceil(performance.now() - start);
  if (!existsSync(traceOut)) {
    throw new Error(
      `probe ${probe.name}: the CLI wrote no trace (exit ${child.status}).\n${child.stderr}`,
    );
  }
  const trace = JSON.parse(readFileSync(traceOut, 'utf8'));
  const urls = trace.urls;
  return {
    name: probe.name,
    exitCode: child.status,
    ms,
    modules: urls.filter((url) => url.startsWith('file:')).length,
    maxRssMb: trace.maxRssMb,
    urls,
    stderr: child.stderr ?? '',
  };
}

/**
 * Environment for a sandboxed CLI run: a throwaway HOME and CLEO_HOME, no
 * inherited session binding, and no NODE_OPTIONS (an operator heap flag would
 * change what is measured).
 *
 * @param {string} home
 * @param {string} traceOut
 * @returns {NodeJS.ProcessEnv}
 */
export function sandboxEnv(home, traceOut) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('CLEO_') || key.startsWith('CLAUDE_')) delete env[key];
  }
  delete env.NODE_OPTIONS;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    CLEO_HOME: join(home, '.cleo'),
    // Sandbox-only: the throwaway stores below may be migrated by this build.
    CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    CLEO_STARTUP_TRACE_OUT: traceOut,
  };
}

/**
 * Create the throwaway project the `needsProject` probes run in.
 *
 * @param {string} sandbox
 * @param {string} [name] - Directory name inside the sandbox.
 * @returns {string} Project directory.
 */
function initSandboxProject(sandbox, name = 'project') {
  const project = join(sandbox, name);
  const home = join(sandbox, 'home');
  spawnSync('git', ['init', '-q', project], { encoding: 'utf8' });
  const init = spawnSync(process.execPath, [CLI_ENTRY, 'init'], {
    cwd: project,
    encoding: 'utf8',
    timeout: 120_000,
    env: sandboxEnv(home, join(sandbox, 'init.trace.json')),
  });
  if (init.status !== 0) {
    throw new Error(`cleo init failed in the sandbox (exit ${init.status}):\n${init.stderr}`);
  }
  // The session file the hook-stop-with-transcript probe names.
  writeFileSync(join(project, 'probe-session.jsonl'), '{"type":"user"}\n');
  return project;
}

/**
 * Seed a sandbox store with ended global sessions carrying large debriefs
 * (T14453). Writes the throwaway store directly: the CLI has no bulk path, and
 * starting and ending 2,000 sessions through it would take minutes.
 *
 * The seeded rows lack row identity, so the next open fills `uid` on every row,
 * rewriting all of them once (~350 MB RSS on CI). A real store was filled long
 * ago, so one CLI open settles that before the probe measures session start.
 *
 * @param {string} sandbox
 * @param {string} project - Sandbox project directory (already initialised).
 * @param {{ sessions: number, debriefKb: number }} seed
 */
function seedEndedSessions(sandbox, project, seed) {
  const db = new DatabaseSync(join(project, '.cleo', 'cleo.db')); // db-open-allowed: throwaway sandbox store seeded by gate 39
  try {
    const insert = db.prepare(
      `INSERT INTO tasks_sessions (id, name, status, scope_json, started_at, ended_at, debrief_json)
       VALUES (?, ?, 'ended', '{"type":"global"}', ?, ?, ?)`,
    );
    const padding = 'x'.repeat(seed.debriefKb * 1024);
    db.exec('BEGIN');
    for (let i = 0; i < seed.sessions; i++) {
      const at = new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
      const debrief = JSON.stringify({ handoff: { note: `seed ${i}` }, padding });
      insert.run(`ses_seed_${i}`, `seed-${i}`, at, at, debrief);
    }
    if (seed.doneTasks) {
      const insertTask = db.prepare(
        // A done task's pipeline_stage must be `contribution` (T877 trigger).
        `INSERT INTO tasks_tasks (id, title, description, status, pipeline_stage, priority, created_at)
         VALUES (?, ?, ?, 'done', 'contribution', 'medium', ?)`,
      );
      const description = 'y'.repeat((seed.taskKb ?? 1) * 1024);
      for (let i = 0; i < seed.doneTasks; i++) {
        const at = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
        insertTask.run(`T${900000 + i}`, `seed task ${i}`, description, at);
      }
    }
    if (seed.pendingTasks) {
      // T14682: open tasks, the population the open-task reads are capped over.
      const insertOpen = db.prepare(
        `INSERT INTO tasks_tasks (id, title, description, status, priority, created_at)
         VALUES (?, ?, ?, 'pending', 'medium', ?)`,
      );
      const description = 'z'.repeat((seed.taskKb ?? 1) * 1024);
      for (let i = 0; i < seed.pendingTasks; i++) {
        const at = new Date(Date.UTC(2026, 1, 1) + i * 1000).toISOString();
        insertOpen.run(`T${800000 + i}`, `open seed task ${i}`, description, at);
      }
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  settleSeededStore(sandbox, project);
}

/**
 * One CLI open of a seeded store, so the row-identity fill of the seeded rows
 * happens before a probe measures (a real store was filled long ago).
 *
 * @param {string} sandbox
 * @param {string} project
 */
function settleSeededStore(sandbox, project) {
  const settle = spawnSync(process.execPath, [CLI_ENTRY, 'current'], {
    cwd: project,
    encoding: 'utf8',
    timeout: 120_000,
    env: sandboxEnv(join(sandbox, 'home'), join(sandbox, 'seed-settle.trace.json')),
  });
  if (settle.error || settle.status === null) {
    throw new Error(`settling the seeded store failed: ${settle.error ?? settle.signal}`);
  }
}

/** One valid acceptance gate of every kind, as a store holds them (T15077). */
const SEED_GATES = [
  'free-text criterion',
  { kind: 'test', description: 'tests pass', command: 'pnpm test', expect: 'pass', req: 'G-01' },
  { kind: 'file', description: 'readme', path: 'README.md', assertions: [{ type: 'exists' }] },
  { kind: 'command', description: 'builds', cmd: 'pnpm', args: ['build'], exitCode: 0 },
  { kind: 'lint', description: 'clean', tool: 'biome', expect: 'clean' },
  { kind: 'http', description: 'up', url: 'http://localhost:3000/health', status: 200 },
  { kind: 'manual', description: 'reviewed', prompt: 'Looks right?' },
];

/**
 * Seed a sandbox store with open tasks whose acceptance holds {@link SEED_GATES}
 * (T15077), then settle it.
 *
 * @param {string} sandbox
 * @param {string} project - Sandbox project directory (already initialised).
 * @param {number} count
 */
function seedGateTasks(sandbox, project, count) {
  const db = new DatabaseSync(join(project, '.cleo', 'cleo.db')); // db-open-allowed: throwaway sandbox store seeded by gate 39
  try {
    const insert = db.prepare(
      `INSERT INTO tasks_tasks (id, title, status, priority, acceptance_json, created_at)
       VALUES (?, ?, 'pending', 'medium', ?, ?)`,
    );
    const acceptance = JSON.stringify(SEED_GATES);
    db.exec('BEGIN');
    for (let i = 0; i < count; i++) {
      const at = new Date(Date.UTC(2026, 2, 1) + i * 1000).toISOString();
      insert.run(`T${700000 + i}`, `gate seed task ${i}`, acceptance, at);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  settleSeededStore(sandbox, project);
}

/**
 * Give a sandbox project a continuation root with a typed lead handoff (T15646),
 * then settle its store.
 *
 * @param {string} sandbox
 * @param {string} project - Sandbox project directory (already initialised).
 */
function seedLeadHandoff(sandbox, project) {
  const manifestPath = join(project, '.cleo', 'project.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const [root, source] = ['T600001', 'T600002'];
  manifest.resumeAnchors = {
    schemaVersion: 1,
    projectId: manifest.id,
    rootTaskIds: [root, source],
    continuation: { kind: 'task', id: root },
    source: { kind: 'task', id: source },
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const lead = {
    key: manifest.id,
    epoch: 1,
    state: 'live',
    evidence: null,
    head: {
      agent: 'probe-lead',
      host: 'probe',
      kind: 'owner',
      authority: 'owner',
      exp: '2099-01-01T00:00:00.000Z',
    },
    liveness: {
      scope: 'native',
      state: 'active',
      authoritative: true,
      heartbeat_age_s: 1,
      stale_after_s: 600,
      session: { cli: 'claude', session_id: 'probe-lead' },
    },
  };
  writeFileSync(join(project, 'agentmbx'), `#!/bin/sh\necho '${JSON.stringify(lead)}'\n`, {
    mode: 0o700,
  });
  const head = 'ab'.repeat(20);
  const leadHandoff = {
    sourceTaskIds: [root, source],
    prNumber: 1,
    revisionSha: head,
    receiptId: 'receipt-1',
    blockers: ['Hold the release'],
    savedNextAction: 'Merge the open PR',
  };
  const db = new DatabaseSync(join(project, '.cleo', 'cleo.db')); // db-open-allowed: throwaway sandbox store seeded by gate 39
  try {
    const insert = db.prepare(
      `INSERT INTO tasks_tasks (id, title, status, priority, notes_json, created_at)
       VALUES (?, ?, 'pending', 'medium', ?, '2026-01-01T00:00:00.000Z')`,
    );
    insert.run(root, 'continuation', JSON.stringify([JSON.stringify({ leadHandoff })]));
    const openPRs = [{ number: 1, head, receiptId: 'receipt-1' }];
    insert.run(source, 'queue', JSON.stringify([JSON.stringify({ openPRs })]));
  } finally {
    db.close();
  }
  settleSeededStore(sandbox, project);
}

/**
 * Start a session in the sandbox project, for the probes that need one.
 *
 * @param {string} sandbox
 * @param {string} project
 * @returns {string} The session id.
 */
function startSandboxSession(sandbox, project, name = 'probe') {
  const started = spawnSync(
    process.execPath,
    [
      CLI_ENTRY,
      'session',
      'start',
      '--scope',
      'global',
      '--name',
      name,
      // A probe's own session starts alongside the shared one (its own agent handle).
      ...(name === 'probe' ? [] : ['--agent', name]),
      '--field',
      '/data/id',
    ],
    {
      cwd: project,
      encoding: 'utf8',
      timeout: 120_000,
      env: sandboxEnv(join(sandbox, 'home'), join(sandbox, 'session.trace.json')),
    },
  );
  const id = started.stdout.trim();
  if (started.status !== 0 || !id.startsWith('ses_')) {
    throw new Error(
      `cleo session start failed in the sandbox (exit ${started.status}):\n${started.stderr}\n${started.stdout}`,
    );
  }
  return id;
}

/**
 * Judge one probe against its budgets.
 *
 * @param {Probe} probe
 * @param {Pick<ProbeResult, 'modules' | 'maxRssMb' | 'urls'> & Partial<Pick<ProbeResult, 'exitCode' | 'stderr' | 'ms'>>} result
 * @returns {string[]} Failure reasons; empty when the probe passes.
 */
export function judgeProbe(probe, result) {
  const reasons = [];
  if (
    probe.maxMs !== undefined &&
    (result.ms === undefined ||
      !Number.isFinite(result.ms) ||
      result.ms < 0 ||
      result.ms > probe.maxMs)
  ) {
    reasons.push(`${probe.name}: ${result.ms} ms, expected at most ${probe.maxMs} ms`);
  }
  if (probe.expectExit !== undefined && result.exitCode !== probe.expectExit) {
    const stderr = (result.stderr ?? '').trim().slice(-600);
    reasons.push(
      `${probe.name}: exited ${result.exitCode}, expected ${probe.expectExit}${stderr ? `\n${stderr}` : ''}`,
    );
  }
  for (const pattern of probe.forbid) {
    const hit = result.urls.find((url) => pattern.test(url));
    if (hit) reasons.push(`${probe.name}: loads a forbidden module (${pattern}): ${hit}`);
  }
  for (const pattern of probe.require ?? []) {
    if (!result.urls.some((url) => pattern.test(url))) {
      reasons.push(`${probe.name}: never loads ${pattern}, so it no longer tests that path`);
    }
  }
  if (result.modules > probe.maxModules) {
    reasons.push(
      `${probe.name}: loads ${result.modules} modules, over its budget of ${probe.maxModules}`,
    );
  }
  if (result.maxRssMb > probe.maxRssMb) {
    reasons.push(
      `${probe.name}: peaks at ${result.maxRssMb} MB RSS, over its ceiling of ${probe.maxRssMb} MB`,
    );
  }
  return reasons;
}

/**
 * Largest contributors of a probe, by package directory, for failure reports.
 *
 * @param {string[]} urls
 * @param {number} [limit]
 * @returns {string[]} `count package` lines, largest first.
 */
export function topPackages(urls, limit = 12) {
  const counts = new Map();
  for (const url of urls) {
    if (!url.startsWith('file:')) continue;
    const parts = decodeURIComponent(url).split('/node_modules/');
    const tail = parts[parts.length - 1] ?? url;
    const segments = tail.split('/');
    const name =
      parts.length > 1
        ? segments[0]?.startsWith('@')
          ? `${segments[0]}/${segments[1]}`
          : (segments[0] ?? tail)
        : (tail.match(/packages\/([^/]+)\//)?.[1] ?? 'other');
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, count]) => `${String(count).padStart(6)} ${name}`);
}

/** Source trees the built CLI is made from; a newer file here means a stale build. */
const SOURCE_ROOTS = ['packages/cleo/src', 'packages/core/src', 'packages/contracts/src'];

/**
 * The newest non-test source file under `roots`, or `null` when none exist.
 *
 * @param {string[]} roots - Directories relative to the repository root.
 * @returns {{ path: string, mtimeMs: number } | null}
 */
export function newestSource(roots) {
  let newest = null;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        const { mtimeMs } = statSync(path);
        if (newest === null || mtimeMs > newest.mtimeMs) newest = { path, mtimeMs };
      }
    }
  };
  for (const root of roots) {
    const abs = join(REPO_ROOT, root);
    if (existsSync(abs)) walk(abs);
  }
  return newest;
}

/**
 * Whether the built CLI can be measured, and what to do when it cannot.
 *
 * @param {object} build
 * @param {boolean} build.entryExists - `dist/cli/index.js` exists.
 * @param {number} build.entryMtimeMs - Its mtime (ignored when absent).
 * @param {boolean} build.isBundle - It is the esbuild bundle, not tsc output.
 * @param {{ path: string, mtimeMs: number } | null} build.newest - Newest source file.
 * @param {boolean} requireBuild - CI or `--require-build`: an unusable build fails.
 * @returns {{ action: 'measure' } | { action: 'skip' | 'fail', message: string }}
 */
export function buildPrecondition(build, requireBuild) {
  let problem = null;
  if (!build.entryExists) problem = `${CLI_ENTRY} is missing`;
  else if (!build.isBundle)
    problem =
      'dist/cli/index.js is not the esbuild bundle (`tsc -b` overwrites it with per-file output)';
  else if (build.newest !== null && build.newest.mtimeMs > build.entryMtimeMs)
    problem = `the build is older than ${build.newest.path}`;
  if (problem === null) return { action: 'measure' };
  if (requireBuild) {
    return {
      action: 'fail',
      message: `${problem}; run \`pnpm run build\` so the gate measures the current source.`,
    };
  }
  return {
    action: 'skip',
    message:
      `skipped: no current build (${problem}). CI builds and enforces this gate; ` +
      'run `pnpm run build` (or pass --require-build) to measure it locally.',
  };
}

/**
 * Remove a probe sandbox after its synchronous and detached snapshot children
 * have exited. Retries cover other descendants that are still exiting; a
 * remaining cleanup error is a warning so it cannot hide the gate verdicts.
 *
 * @param {string} sandbox - Sandbox directory to remove.
 * @param {typeof rmSync} [remove] - Removal implementation (injectable for tests).
 * @param {(message: string) => void} [warn] - Warning writer (injectable for tests).
 * @returns {void}
 */
export function cleanupSandbox(sandbox, remove = rmSync, warn = console.warn) {
  try {
    // The worker's arguments name the project path even once it is re-parented.
    waitForSandboxProcesses(sandbox, { naming: 'session-end-snapshot-entry.' });
    remove(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    warn(`check-cli-startup-graph: WARNING: could not remove sandbox ${sandbox}: ${String(error)}`);
  }
}

/**
 * Run the startup graph gate.
 *
 * @param {object} [overrides] - Injectable boundaries for unit tests.
 * @param {ReturnType<typeof buildPrecondition>} [overrides.precondition] - Build verdict.
 * @param {ReturnType<typeof walkStaticGraph>} [overrides.graph] - Static import graph.
 * @param {Probe[]} [overrides.probes] - Runtime probes to execute.
 * @param {typeof runProbe} [overrides.probeRunner] - Probe runner.
 * @param {typeof cleanupSandbox} [overrides.cleanup] - Sandbox cleanup.
 * @param {(code: number) => void} [overrides.exit] - Process exit.
 * @returns {void}
 */
export function main({
  precondition,
  graph,
  probes = PROBES,
  probeRunner = runProbe,
  cleanup = cleanupSandbox,
  exit = process.exit,
} = {}) {
  const json = process.argv.includes('--json');
  const ci = process.env.CI;
  const requireBuild =
    process.argv.includes('--require-build') || (ci !== undefined && ci !== '' && ci !== 'false');
  const entryExists = existsSync(CLI_ENTRY);
  const newest = newestSource(SOURCE_ROOTS);
  const preconditionResult =
    precondition ??
    buildPrecondition(
      {
        entryExists,
        entryMtimeMs: entryExists ? statSync(CLI_ENTRY).mtimeMs : 0,
        isBundle: entryExists && readFileSync(CLI_ENTRY, 'utf8').includes(BUNDLE_MARKER),
        newest:
          newest === null ? null : { ...newest, path: newest.path.slice(REPO_ROOT.length + 1) },
      },
      requireBuild,
    );
  if (preconditionResult.action === 'fail') {
    console.error(`check-cli-startup-graph: ${preconditionResult.message}`);
    return exit(2);
  }
  if (preconditionResult.action === 'skip') {
    console.error(`check-cli-startup-graph: ${preconditionResult.message}`);
    return exit(SKIPPED_EXIT_CODE);
  }

  const failures = [];
  const graphResult = graph ?? walkStaticGraph(CLI_ENTRY);
  for (const forbidden of FORBIDDEN_STATIC_EXTERNALS) {
    if (graphResult.externals.includes(forbidden)) {
      failures.push(`static graph of dist/cli/index.js imports the barrel '${forbidden}'`);
    }
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'cleo-startup-graph-'));
  const results = [];
  try {
    const tracer = join(sandbox, 'tracer.mjs');
    writeFileSync(tracer, TRACER_SOURCE);
    const project = probes.some((probe) => probe.needsProject) ? initSandboxProject(sandbox) : '';
    const sessionId = probes.some((probe) => probe.session)
      ? startSandboxSession(sandbox, project)
      : '';
    let gateProject = '';
    for (const probe of probes) {
      // T14453: a seeded probe gets a project of its own so its rows cannot
      // change what the other probes measure.
      let probeProject = project;
      if (probe.seedEndedSessions) {
        probeProject = initSandboxProject(sandbox, `project-${probe.name}`);
        seedEndedSessions(sandbox, probeProject, probe.seedEndedSessions);
      } else if (probe.seedLeadHandoff) {
        probeProject = initSandboxProject(sandbox, `project-${probe.name}`);
        seedLeadHandoff(sandbox, probeProject);
      } else if (probe.seedGateTasks) {
        // T15077: the gate probes share one seeded project.
        if (gateProject === '') {
          gateProject = initSandboxProject(sandbox, 'project-gates');
          seedGateTasks(sandbox, gateProject, probe.seedGateTasks);
        }
        probeProject = gateProject;
      }
      // T13847: a probe that ends its session gets one of its own, started in
      // the project it runs in (T14680: the seeded one for a large-store probe).
      const probeSession = probe.ownSession
        ? startSandboxSession(sandbox, probeProject, `probe-${probe.name}`)
        : sessionId;
      const env = {
        sandbox,
        tracer,
        project: probeProject,
        sessionId: probeSession,
      };
      const result = probeRunner(probe, env);
      const reasons = judgeProbe(probe, result);
      if (probe.maxRepeatMs !== undefined) {
        const repeat = { ...probe, name: probe.name + '-repeat', maxMs: probe.maxRepeatMs };
        const second = probeRunner(repeat, env);
        reasons.push(...judgeProbe(repeat, second));
        results.push({ ...result, repeatMs: second.ms });
      } else results.push(result);
      if (probe.noMoreModulesThan !== undefined) {
        const peer = results.find((r) => r.name === probe.noMoreModulesThan);
        if (peer === undefined) {
          reasons.push(
            `${probe.name}: noMoreModulesThan names '${probe.noMoreModulesThan}', which has not run`,
          );
        } else if (result.modules > peer.modules) {
          reasons.push(
            `${probe.name}: loads ${result.modules} modules, more than '${peer.name}' (${peer.modules})`,
          );
        }
      }
      if (reasons.length > 0) {
        failures.push(...reasons, ...topPackages(result.urls).map((line) => `    ${line}`));
      }
    }
  } finally {
    cleanup(sandbox);
  }

  const summary = {
    staticGraph: {
      files: graphResult.files.length,
      bytes: graphResult.bytes,
      externals: graphResult.externals,
    },
    probes: results.map(({ name, exitCode, modules, maxRssMb, ms, repeatMs }) => ({
      name,
      exitCode,
      modules,
      maxRssMb,
      ms,
      repeatMs,
    })),
  };
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `static graph: ${summary.staticGraph.files} files, ${summary.staticGraph.bytes} bytes, ` +
        `${summary.staticGraph.externals.length} external specifiers`,
    );
    for (const probe of summary.probes) {
      const budget = probes.find((entry) => entry.name === probe.name);
      console.log(
        `  ${probe.name.padEnd(8)} ${String(probe.modules).padStart(5)} modules (budget ${budget?.maxModules}), ` +
          `${probe.maxRssMb} MB peak RSS (ceiling ${budget?.maxRssMb}), exit ${probe.exitCode}, ${probe.ms} ms` +
          (probe.repeatMs === undefined ? '' : `, repeat ${probe.repeatMs} ms`),
      );
    }
  }
  if (failures.length > 0) {
    console.error('\ncheck-cli-startup-graph: FAILED');
    for (const failure of failures) console.error(`  ${failure}`);
    exit(1);
  }
}

if (isMain(import.meta.url)) main();
