/**
 * CLI verify command — view or modify verification gates for a task.
 *
 * Routes through the dispatch layer to check.gate.set (mutate),
 * check.gate.status (query, default view), and check.verify.explain
 * (query, when --explain is passed — T1006 / T1013).
 *
 * As of v2026.4.78 (T832 / ADR-051), gate writes MUST be accompanied by
 * structured `--evidence` backing the claim (commit SHAs, files, test runs,
 * tool results). `--all` alone is rejected with E_EVIDENCE_MISSING.
 *
 * The `--explain` flag (T1013) enriches a read-only view with:
 *   - `gates[]`   : per-gate {name, state, timestamp} records
 *   - `evidence[]`: per-gate evidence atoms with re-validation status
 *   - `blockers[]`: human-readable reasons why `cleo complete` cannot yet run
 *
 * Without `--explain` the response shape is identical to prior releases.
 *
 * The `--shared-evidence` flag (T1502 / P0-6) acknowledges that the same
 * evidence atom is being applied to more than 3 distinct tasks in this
 * session. Without the flag such reuse triggers a warning on stderr; in
 * strict mode (`CLEO_STRICT_EVIDENCE=1`) it is a hard reject.
 *
 * The legacy `--acceptance-check` flag and `backfill` subcommand
 * (T9192 / T9218 / ADR-070) were removed per T9337 / Council 20260515T211404Z.
 * The per-task `.mjs` verifier substrate is replaced by the ADR-051
 * evidence-atom Pre-Complete Gate Ritual. Use `cleo verify <id> --evidence`
 * to attest gates and `cleo verify <id> --explain` to re-validate atoms.
 *
 * @task T4454
 * @task T832
 * @task T1006
 * @task T1013
 * @task T1502
 * @task T9337
 * @adr ADR-051
 * @adr ADR-059
 */

import { ExitCode } from '@cleocode/contracts';
import { defineCommand } from 'citty';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { assertArgument } from '../lib/strict-args.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * cleo verify <task-id> — view or modify verification gates.
 *
 * @remarks
 * Read-only view is the default when no write flag is provided. Passing
 * `--explain` enriches the view with the blocker breakdown described in
 * ADR-051 §2.3 (T1013).
 *
 * Pass `--shared-evidence` when knowingly applying the same evidence atom
 * across more than 3 tasks in one session (T1502 / ADR-059).
 */
export const verifyCommand = defineCommand({
  meta: { name: 'verify', description: 'View or modify verification gates for a task' },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID to inspect or update',
      required: false,
    },
    gate: {
      type: 'string',
      description: 'Set a specific gate by name',
    },
    value: {
      type: 'string',
      description: 'Gate value: true or false',
      default: 'true',
    },
    agent: {
      type: 'string',
      description: 'Agent setting the gate',
    },
    all: {
      type: 'boolean',
      description:
        'Set every required gate at once. REQUIRES --evidence (ADR-051): bare --all is rejected with E_EVIDENCE_MISSING.',
    },
    reset: {
      type: 'boolean',
      description: 'Reset verification to initial state',
    },
    evidence: {
      type: 'string',
      description:
        'Evidence for the gate (T832/ADR-051). Semicolon-separated atoms: \'commit:<sha>\', \'files:<p1,p2>\', \'test-run:<report.json>\' (a runner\'s JSON report with test counts: vitest --reporter=json / jest --json numTotalTests,numPassedTests,numFailedTests; or a runner\'s summary {total,passed,failed,skipped}, e.g. {"total":43,"passed":42,"failed":0,"skipped":1}; or node --test {tests,pass,fail,skipped}; or a Playwright --reporter=json report, whose suites[].file are the files run; or a JUnit XML report (cargo nextest, pytest --junitxml, node --test --test-reporter=junit, which names each test file) or libtest JSON lines (cargo test --format json); or, for a change to migration artifacts only (.sql migrations and their meta/snapshot JSON), a migration dry-run receipt whose command runs a known migration tool (drizzle-kit, prisma, atlas, flyway, …) with a dry-run switch {"kind":"migration-dry-run","command":["<migration tool>",...,"--dry-run"],"exitCode":0,"migrations":[{"path":"<each changed .sql>","sha256":"<hex of its content>"}],"startTime":<epoch ms>}; counts must be non-negative integers that add up to the total, and any failure refuses. Several test-run: atoms in one write cover the change together, e.g. a vitest and a Playwright report. It proves only what the file says: tool:test or ci:<pr> prove the run), \'qa-run:<receipt.json>\' (qaPassed without re-running, one per check: {"kind":"typecheck"|"lint","command":[...],"exitCode":0,"diagnostics":{"errors":0},"roots":["src"],"startTime":<epoch ms>}; bound to the change like test-run), \'tool:<name>\' (e.g. tool:test, tool:test-affected, tool:lint), \'url:<url>\', \'note:<text>\', \'ci:<pr>\' (required CI green on the merged PR\'s merge commit; testsPassed/qaPassed, opt-in via evidence.ciSatisfies), \'ci-run:<runId>\' (a green run of .github/workflows/repeat-run.yml, dispatched on the default branch, that ran one test file N times; checked on GitHub and against its uploaded report; the test file must be one the task changed or one a linked criterion names, and the run commit must contain the change; links criteria that need a heavy or repeated run, never testsPassed on its own; for a workflow-only change, judged from the diff of the implemented commits or PR, a green push run on the default branch of each changed workflow in which a job ran satisfies testsPassed), \'deploy:<provider>/<deploymentId>@<sha>|<probe-url>\' (CLEO GETs the probe URL: it must return 2xx and name the deployed SHA in an X-Commit/X-Version header or the body, and that SHA must contain the implemented commits; satisfies only the gates listed in evidence.deploySatisfies, none by default).',
    },
    criterion: {
      type: 'boolean',
      description:
        "Record a per-criterion receipt instead of a gate (T14199): --evidence takes one satisfies:<id>#AC<n> naming this task's criterion and a decision:<id> or a files: atom naming stored documents. It covers only that criterion in the AC-coverage gate and never sets implemented, testsPassed or qaPassed. Refused for a criterion that names a code path.",
    },
    explain: {
      type: 'boolean',
      description:
        'Enrich read-only view with per-gate evidence breakdown, re-validation status, and blockers[] preventing `cleo complete` (T1013 / ADR-051).',
    },
    run: {
      type: 'boolean',
      description:
        "Execute the task's typed acceptance gates and report the results. A fail or error returns E_GATE_RUN_FAILED (exit 6), with results, evidence and per-failure recovery hints in error.details; advisory warn and manual skipped results remain successful. Records no verification, so use `--evidence` to attest (T12308); passing results are cached so the attesting write reuses them instead of re-running (T12621). With a write, `--no-run` executes no typed gate and uses only cached passes, refusing with E_GATE_NOT_CACHED when one is missing.",
    },
    'run-typed': {
      type: 'boolean',
      description:
        "With a write (--gate/--all/--evidence) or --auto: execute the task's uncached typed gates during this write. Without it a write executes no typed gate command: it reads passes cached by `cleo verify --run` and refuses a linked gate that has none (T13521). A linked gate the machine-wide admission ledger refused to start fails the write with E_GATE_ADMISSION_REFUSED (exit 28) and records nothing (T14536).",
    },
    req: {
      type: 'string',
      description:
        'With --run: run and cache only the typed gates with these REQ-IDs (comma-separated, e.g. "REQ-A,REQ-B"); the other gates are not run and their cached passes are left as they are (T13486).',
    },
    auto: {
      type: 'boolean',
      description:
        'Derive the evidence and record every required gate in one write, exactly as `cleo done` does, without completing the task (T12625). Takes --satisfies and --pr.',
    },
    satisfies: {
      type: 'string',
      description: 'With --auto: criteria this work satisfies, e.g. "AC1,AC3" or "all"',
    },
    pr: {
      type: 'string',
      description:
        'With --auto or --waive: the merged PR that implements the task (a --waive judges its blocker against this PR, so a task two PRs cite can be waived)',
    },
    fresh: {
      type: 'boolean',
      description:
        'Bypass the ADR-061 tool cache and re-run every tool: atom (same as CLEO_EVIDENCE_FRESH=1, which still works). Use only when a cached result is suspect, e.g. after adding an untracked file (T12964).',
    },
    waive: {
      type: 'string',
      description:
        'Record an approved closure waiver (T14812) for one blocker: pr-unverified (the PR cannot serve as evidence) or ac-mapping-needed (criteria no evidence can link, e.g. a cancelled task). Needs --approved-by and --reason (20+ characters). Scoped to this task; no gate is relaxed anywhere else. The task is then marked closed-by-waiver; finish with cleo complete (not for a cancelled task).',
    },
    'approved-by': {
      type: 'string',
      description: 'With --waive: who approved the waiver (required).',
    },
    reason: {
      type: 'string',
      description: 'With --waive: why the blocker cannot be cleared by evidence (required).',
    },
    'shared-evidence': {
      type: 'boolean',
      description:
        'Acknowledge that the same evidence atom is applied to >3 distinct tasks in this session (T1502 / ADR-059). Without this flag, such reuse triggers a warning; in strict mode (CLEO_STRICT_EVIDENCE=1) it is a hard reject.',
    },
  },
  async run({ args }) {
    assertArgument(args.taskId, 'taskId');

    const isWrite = !!(args.gate || args.all || args.reset || args.criterion);

    // T14812: `--waive` records an approved closure waiver and nothing else.
    if (
      typeof args.waive === 'string' ||
      args['approved-by'] !== undefined ||
      args.reason !== undefined
    ) {
      if (
        typeof args.waive !== 'string' ||
        isWrite ||
        args.auto === true ||
        args.run === true ||
        args.evidence
      ) {
        cliError(
          '--waive <gate> --approved-by <name> --reason "<text>" go together and cannot be combined with --gate/--all/--reset/--criterion/--evidence/--auto/--run',
          ExitCode.VALIDATION_ERROR,
          {
            name: 'E_VALIDATION',
            fix: `cleo verify ${String(args.taskId)} --waive pr-unverified --approved-by <name> --reason "<why>"`,
          },
          { operation: 'check.gate.waive' },
        );
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }
      const { recordClosureWaiver, describeClosureWaiver } = await import(
        '@cleocode/core/tasks/closure-waiver.js'
      );
      const { getProjectRoot } = await import('@cleocode/core/paths.js');
      // T14820: the waiver's blocker is judged against the PR the task will close with.
      const waivePr = typeof args.pr === 'string' && args.pr !== '' ? Number(args.pr) : undefined;
      if (waivePr !== undefined && !(Number.isInteger(waivePr) && waivePr > 0)) {
        cliError(
          `--pr must be a positive PR number, got "${String(args.pr)}"`,
          ExitCode.VALIDATION_ERROR,
          { name: 'E_VALIDATION' },
          { operation: 'check.gate.waive' },
        );
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }
      try {
        const { waiver, alreadyRecorded } = await recordClosureWaiver(
          {
            ...(waivePr !== undefined ? { prNumber: waivePr } : {}),
            taskId: args.taskId,
            gate: args.waive,
            approvedBy: typeof args['approved-by'] === 'string' ? args['approved-by'] : '',
            reason: typeof args.reason === 'string' ? args.reason : '',
            ...(args.agent ? { recordedBy: args.agent as string } : {}),
          },
          getProjectRoot(),
        );
        cliOutput(
          {
            taskId: args.taskId,
            closedByWaiver: true,
            waiver,
            alreadyRecorded,
            summary: describeClosureWaiver(waiver),
            next:
              waiver.gate === 'pr-unverified'
                ? waivePr !== undefined
                  ? `cleo done ${String(args.taskId)} --pr ${waivePr}`
                  : `cleo complete ${String(args.taskId)}`
                : `cleo complete ${String(args.taskId)} (a cancelled task needs nothing more)`,
          },
          { command: 'verify', operation: 'check.gate.waive' },
        );
      } catch (err) {
        const e = err as { message?: string; code?: number; fix?: string; details?: unknown };
        cliError(
          e.message ?? String(err),
          typeof e.code === 'number' ? e.code : ExitCode.VALIDATION_ERROR,
          { name: 'E_VALIDATION', fix: e.fix, details: e.details as never },
          { operation: 'check.gate.waive' },
        );
        process.exitCode = typeof e.code === 'number' ? e.code : ExitCode.VALIDATION_ERROR;
      }
      return;
    }

    // T12964: `--fresh` is the flag form of CLEO_EVIDENCE_FRESH=1. Dispatch runs
    // in this process, so setting the variable reaches every runToolCached call;
    // the prior value is restored when the command ends.
    const priorFresh = process.env['CLEO_EVIDENCE_FRESH'];
    if (args.fresh === true) process.env['CLEO_EVIDENCE_FRESH'] = '1';
    try {
      // T12625: `--auto` is `cleo done` without the completion step.
      if (args.auto === true) {
        if (isWrite || args.evidence || args.run === true) {
          cliError(
            '--auto derives its own evidence; drop --gate/--all/--reset/--evidence/--run',
            'E_INVALID_INPUT',
          );
          process.exitCode = ExitCode.VALIDATION_ERROR;
          return;
        }
        const { parseDoneOptions } = await import('@cleocode/core/tasks/done-plan.js');
        const parsed = parseDoneOptions(args.satisfies, args.pr);
        if (!parsed.ok) {
          cliError(parsed.message, 'E_INVALID_INPUT');
          process.exitCode = ExitCode.VALIDATION_ERROR;
          return;
        }
        const { recordTaskDone } = await import('@cleocode/core/tasks/done-record.js');
        const { getProjectRoot } = await import('@cleocode/core/paths.js');
        const r = await recordTaskDone(args.taskId, {
          projectRoot: getProjectRoot(),
          ...parsed.options,
          ...(args.agent ? { agent: args.agent as string } : {}),
          ...(args['run-typed'] === true ? { runTyped: true } : {}),
        });
        if (!r.success) {
          cliError(r.error.message, r.error.code, { fix: r.error.fix, details: r.error.details });
          process.exitCode = r.error.exitCode ?? 1;
          return;
        }
        const { plan: _plan, ...summary } = r.data;
        cliOutput(summary, { command: 'verify', operation: 'check.gate.auto' });
        return;
      }
      if (args.satisfies !== undefined || args.pr !== undefined) {
        cliError('--satisfies and --pr apply only with --auto (or cleo done)', 'E_INVALID_INPUT');
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }

      // T12308: `--run` executes typed gates and records nothing. Combining it
      // with a write would blur exactly the line it exists to draw — the gates
      // already run implicitly during an evidence write, and the reader would
      // have no way to tell which results were attested and which were merely
      // observed. Rejected rather than silently ignored.
      if (args.run === true && isWrite) {
        // ADR-086: a rejection is still one LAFS envelope on stdout. A raw
        // stderr write here would hand a machine consumer an exit code with no
        // parseable reason — which is what the JSON-stream-hygiene gate exists
        // to stop, and it caught this line.
        cliError(
          '--run reports typed gate results and records nothing; it cannot be combined with ' +
            '--gate/--all/--reset.',
          ExitCode.VALIDATION_ERROR,
          {
            name: 'E_VALIDATION',
            fix: 'Run `cleo verify <id> --run` first, then attest with `cleo verify <id> --gate <name> --evidence <atoms>`',
          },
          { operation: 'check.gate.run' },
        );
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }

      // T13486: --req selects typed gates for --run only.
      if (typeof args.req === 'string' && args.run !== true) {
        cliError(
          '--req selects which typed gates --run executes; it needs --run',
          ExitCode.VALIDATION_ERROR,
          {
            name: 'E_VALIDATION',
            fix: `cleo verify ${String(args.taskId ?? '<id>')} --run --req ${args.req}`,
          },
          { operation: 'check.gate.run' },
        );
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }

      // --explain is a read-only enrichment; writes ignore it and keep prior behavior.
      const useExplain = !isWrite && args.explain === true;

      const operation = isWrite
        ? 'gate.set'
        : args.run === true
          ? 'gate.run'
          : useExplain
            ? 'verify.explain'
            : 'gate.status';

      await dispatchFromCli(
        isWrite ? 'mutate' : 'query',
        'check',
        operation,
        {
          taskId: args.taskId,
          gate: args.gate as string | undefined,
          value: args.value === 'false' ? false : args.gate ? true : undefined,
          agent: args.agent as string | undefined,
          all: args.all as boolean | undefined,
          reset: args.reset as boolean | undefined,
          evidence: args.evidence as string | undefined,
          ...(typeof args.req === 'string' ? { req: args.req } : {}),
          sharedEvidence: (args['shared-evidence'] as boolean | undefined) ?? false,
          ...(args.criterion === true ? { criterion: true } : {}),
          // T12621: citty turns `--no-run` into `run: false`; read it through the helper.
          ...(isWrite && negatedFlag(args, 'run') ? { noRun: true } : {}),
          ...(isWrite && args['run-typed'] === true ? { runTyped: true } : {}),
        },
        { command: 'verify' },
      );
    } finally {
      if (args.fresh === true) {
        if (priorFresh === undefined) delete process.env['CLEO_EVIDENCE_FRESH'];
        else process.env['CLEO_EVIDENCE_FRESH'] = priorFresh;
      }
    }
  },
});
