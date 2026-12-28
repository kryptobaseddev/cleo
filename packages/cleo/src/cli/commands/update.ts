/**
 * CLI `cleo update <taskId>` command — update a task's FIELDS.
 *
 * Not to be confused with:
 *   - `cleo upgrade` (see upgrade.ts) — project maintenance (schema/migration repair)
 *   - `cleo self-update` (see self-update.ts) — upgrade the CLI binary itself via npm
 *
 * This command mutates task-row columns (title, status, priority, etc.).
 * Accepts options covering title, status, priority, type, size,
 * phase, description, labels, dependencies, notes, acceptance criteria,
 * files, blocked-by, parent, auto-complete control, pipeline stage,
 * role, scope, and severity.
 *
 * Task CLI command convention: task operations are split root commands, not a
 * `tasks.ts` command group. CLI-only compatibility aliases are normalized in
 * the owning command file before dispatch so the wire params stay canonical.
 *
 * @task T4461
 * @epic T4454
 */

import type { TaskRecord } from '@cleocode/contracts';
import { TASK_SEVERITIES } from '@cleocode/contracts/enums.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { INPUT_CONTRACTS } from '@cleocode/core/dispatch/contracts/input-contracts';
import { validateOperationInput } from '@cleocode/core/dispatch/validation';
import { parseAcceptanceCriteria } from '@cleocode/core/tasks/acceptance-input';
import {
  isPipelineTransitionForward,
  isValidPipelineStage,
  TASK_PIPELINE_STAGES,
} from '@cleocode/core/tasks/pipeline-stage';
import { defineCommand, showUsage } from 'citty';
import {
  dispatchFromCli,
  dispatchRaw,
  handleRawError,
  maybeEmitDescribe,
} from '../../dispatch/adapters/cli.js';
import { collectMutateInput } from '../lib/collect-input.js';
import { rejectPositionals } from '../lib/strict-args.js';
import { cliError, cliOutput } from '../renderers/index.js';
import {
  mergedAcceptance,
  readFlags,
  strayArguments,
  strayArgumentsMessage,
} from '../repeated-flags.js';

/**
 * Update a task by ID, applying only the fields that are explicitly provided.
 */
export const updateCommand = defineCommand({
  meta: {
    name: 'update',
    description:
      'Update a task. Safe under concurrent invocation — retries on SQLITE_BUSY up to 4 attempts (gh#391).',
  },
  args: {
    /**
     * Schema-first input — supersedes all flag-based args when present.
     *
     * Accepts a JSON object matching `INPUT_CONTRACTS['tasks.update']`.
     * The `taskId` MUST be present in the JSON payload (positional
     * `taskId` arg is ignored in this path).
     *
     * @task T9917
     */
    params: {
      type: 'string',
      description:
        'Inline JSON object matching INPUT_CONTRACTS["tasks.update"] (T9917). Overrides positional + flags.',
    },
    /**
     * Schema-first input from a JSON file. Same semantics as --params.
     *
     * @task T9917
     */
    'params-file': {
      type: 'string',
      description: 'Path to JSON file matching INPUT_CONTRACTS["tasks.update"] (T9917).',
    },
    taskId: {
      type: 'positional',
      description: 'Task ID to update',
      required: false,
    },
    title: {
      type: 'string',
      description: 'New title',
    },
    status: {
      type: 'string',
      description: 'New status (pending|active|blocked|done|cancelled)',
      alias: 's',
    },
    priority: {
      type: 'string',
      description:
        'New priority (critical|high|medium|low). Orthogonal to --severity — see `cleo find --urgent` for the unified surface (T9905).',
      alias: 'p',
    },
    type: {
      type: 'string',
      description: 'New type (task|epic|subtask)',
      alias: 't',
    },
    size: {
      type: 'string',
      description: 'New size',
    },
    phase: {
      type: 'string',
      description: 'New phase',
      alias: 'P',
    },
    description: {
      type: 'string',
      description: 'New description',
      alias: 'd',
    },
    labels: {
      type: 'string',
      description:
        'Set labels (comma-separated; lowercase alphanumeric + hyphens + periods only, e.g. "track-b,wave.1") (gh-392)',
      alias: 'l',
    },
    'add-labels': {
      type: 'string',
      description:
        'Add labels (comma-separated; lowercase alphanumeric + hyphens + periods only, e.g. "track-b,wave.1") (gh-392)',
    },
    'remove-labels': {
      type: 'string',
      description: 'Remove labels (comma-separated)',
    },
    depends: {
      type: 'string',
      description: 'Set dependencies (comma-separated)',
      alias: 'D',
    },
    'add-depends': {
      type: 'string',
      description: 'Add dependencies (comma-separated)',
    },
    'remove-depends': {
      type: 'string',
      description: 'Remove dependencies (comma-separated)',
    },
    notes: {
      type: 'string',
      description: 'Append a note. Repeat --note or --notes to append several in order.',
    },
    note: {
      type: 'string',
      description: 'Alias for --notes',
    },
    'checkpoint-pr': {
      type: 'string',
      description:
        'Save one linked PR action on the continuation. Use "Queue after it: #..." for later PRs and --blocker or "Holds:" for constraints.',
    },
    'confirm-direction': {
      type: 'string',
      description:
        'With --checkpoint-pr, bind the pinned historical direction for review, retaining its blockers',
    },
    'checkpoint-task': {
      type: 'string',
      description:
        'Save --note on the continuation for a separate open task when no PR is in flight',
    },
    'retire-handoff': {
      type: 'boolean',
      description: 'Retire the saved lead handoff. A plain --note always keeps it',
    },
    blocker: {
      type: 'string',
      description:
        'Hold to retain with either checkpoint (repeatable, leaves task status unchanged)',
    },
    acceptance: {
      type: 'string',
      description:
        'Set acceptance criteria (pipe-separated, e.g. "AC1|AC2|AC3")' +
        ' A criterion may contain a pipe: escape it as \\| ("a\\|b"), quote the span around the pipe, give the list as a JSON array, or repeat --acceptance once per criterion.' +
        ' A value that starts with -- is a criterion unless it is a bare flag name (--files, --files=x); --my_flag and "--files only" are criteria, and a bare -- ends the flags.',
    },
    files: {
      type: 'string',
      description: 'Set files (comma-separated)',
    },
    'add-files': {
      type: 'string',
      description: 'Add files incrementally (comma-separated)',
    },
    'remove-files': {
      type: 'string',
      description: 'Remove files incrementally (comma-separated)',
    },
    'blocked-by': {
      type: 'string',
      description: 'Set blocked-by reason',
    },
    'clear-blocked-by': {
      type: 'boolean',
      description: 'Clear the blocked-by reason string',
    },
    parent: {
      type: 'string',
      description: 'Set parent ID',
    },
    'parent-id': {
      type: 'string',
      description: 'Alias for --parent (legacy parentId compatibility)',
    },
    'auto-complete': {
      type: 'boolean',
      description: 'Enable auto-complete for epic',
      negativeDescription: 'Disable auto-complete for epic',
    },
    'pipeline-stage': {
      type: 'string',
      description:
        'Set pipeline stage (forward-only: research|consensus|architecture_decision|specification|decomposition|implementation|validation|testing|release|contribution)',
    },
    /**
     * Task kind axis — intent of work.
     * Values: work | research | experiment | bug | spike | release
     * @task T944
     * @task T9072
     */
    kind: {
      type: 'string',
      description:
        'Task kind / intent axis (work|research|experiment|bug|spike|release) — orthogonal to --type (T944)',
    },
    /**
     * Task scope axis — granularity of work.
     * Values: project | feature | unit
     * @task T944
     */
    scope: {
      type: 'string',
      description:
        'Task scope / granularity axis (project|feature|unit) — orthogonal to --type (T944)',
    },
    /**
     * Severity level — valid for any role (not just bug).
     * Values: P0 | P1 | P2 | P3
     * Orthogonal to --priority — does NOT auto-map priority.
     * Appends a signed attestation to .cleo/audit/severity-attestation.jsonl (T9071/T9073).
     * @task T9073
     */
    severity: {
      type: 'string',
      description:
        'Severity level (P0|P1|P2|P3) — valid for any --kind (T9073). Orthogonal to --priority — does NOT auto-map (a P0 with priority=medium stays medium). Use `cleo find --urgent` for the unified surface (T9905). Appends signed attestation.',
    },
    /** What the task waits on (T14921); `cleo resume` groups the board by it. */
    'waiting-on': {
      type: 'string',
      description: 'What the task waits on (owner|person|pr|lab|ci; none clears it) (T14921)',
    },
    /** The party or condition that ends the wait (T14997); shown by `cleo resume`. */
    'waiting-for': {
      type: 'string',
      description:
        'The party or condition that ends the wait, e.g. "kimi-dev replies" (needs --waiting-on; none clears it) (T14997)',
    },
    /** When to look at the wait again (T14997); shown as due by `cleo resume` once passed. */
    'waiting-until': {
      type: 'string',
      description:
        'When to look at the wait again, an ISO-8601 date (needs --waiting-on; none clears it) (T14997)',
    },
    /**
     * Operator-supplied justification required to override the
     * acceptance-criteria immutability guard once a task has entered the
     * implementation pipeline stage. Audit log: `.cleo/audit/ac-changes.jsonl`.
     *
     * @epic T1586 Foundation Lockdown
     * @task T1590
     */
    reason: {
      type: 'string',
      description:
        'Why this change is made. Recorded on the audit row of any priority/severity/kind/depends change (D11161; see `cleo history ranking <id>`), and required to mutate --acceptance once stage >= implementation (T1590)',
    },
    /**
     * Waiver for the critical-priority dependency declaration requirement.
     *
     * Critical-priority tasks without declared dependencies silently break
     * wave-order spawning when downstream work assumes they are load-bearing.
     * Provide a justification string to waive the `--depends` requirement.
     * The waiver is stored in the task update audit log in the mutation transaction.
     *
     * @task T1856
     * @epic T1855
     */
    /**
     * Optimistic-concurrency guard: the task `updatedAt` the caller read
     * (e.g. from `cleo show <id> --field /data/task/updatedAt`). When the
     * stored version differs, the update fails with E_CONFLICT carrying the
     * current version instead of overwriting a newer write.
     *
     * @task T12503
     */
    'expected-updated-at': {
      type: 'string',
      description:
        'Fail with E_CONFLICT unless the task updatedAt still equals this value (optimistic concurrency; T12503)',
    },
    'if-match': {
      type: 'string',
      description:
        'Fail with E_CONFLICT unless the task updatedAt still equals this version (from cleo show). Same as --expected-updated-at.',
    },
    'depends-waiver': {
      type: 'string',
      description:
        'Non-empty justification to waive the dependency requirement for --priority critical. Stored verbatim in the transactional task update audit log. Rejected for non-critical updates. (gh-405 / T1856)',
    },
    /**
     * Related tasks — semantic relationships (non-dependency).
     *
     * Direction convention (gh-403):
     *   `cleo update <fromId> --add-relates <toId>:<type>`
     * creates a directed edge FROM `<fromId>` TO `<toId>` with the given type.
     * Example: `cleo update T127 --add-relates T123:blocks` means
     * "T127 blocks T123" (the task being updated is the source).
     *
     * For dependency edges (T127 must complete before T128 can start), prefer
     * `--add-depends T128` on T127 — `depends` is the canonical dep primitive
     * and is what `cleo orchestrate ready`/`waves` walks. `--add-relates` is for
     * semantic relationships (blocks/supersedes/groups/related) that don't
     * affect wave-order scheduling.
     */
    relates: {
      type: 'string',
      description:
        'Set related tasks (comma-separated, optional type suffix: "T001:blocks,T002"). Direction: <current task> → <relate>. For dep edges, prefer --add-depends. (gh-403)',
    },
    'add-relates': {
      type: 'string',
      description:
        'Add related tasks without overwriting (comma-separated, optional type suffix: "T001:blocks"). Direction: <current task> → <relate>. For dep edges, prefer --add-depends. (gh-403)',
    },
    'remove-relates': {
      type: 'string',
      description: 'Remove related tasks by taskId (comma-separated)',
    },
  },
  async run({ args, cmd, rawArgs }) {
    // T11692 (DHQ-057) — `cleo update --describe` prints the op's I/O schema
    // (updated task lands at /data/updated/0).
    if (maybeEmitDescribe('mutate', 'tasks', 'update', { command: 'update' })) return;

    // T9917: schema-first input path. When --params or --params-file is
    // supplied, collect → validate against INPUT_CONTRACTS['tasks.update']
    // → dispatch directly. The legacy flag-mapping path is skipped.
    const paramsArg = args.params as string | undefined;
    const paramsFileArg = args['params-file'] as string | undefined;
    const { count, values: notes } = readFlags(rawArgs, 'note', 'notes');
    if (notes.length !== count || notes.some((note) => !note.trim())) {
      cliError(
        'Give each --note or --notes a nonblank value.',
        ExitCode.VALIDATION_ERROR,
        { name: 'E_VALIDATION_FAILED' },
        { operation: 'tasks.update' },
      );
      process.exit(ExitCode.VALIDATION_ERROR);
      return;
    }
    const checkpoint =
      args['checkpoint-pr'] !== undefined ||
      args['confirm-direction'] !== undefined ||
      args['checkpoint-task'] !== undefined ||
      args.blocker !== undefined;
    if ((paramsArg !== undefined || paramsFileArg !== undefined) && (checkpoint || notes.length)) {
      cliError(
        'Put notes and any checkpoint fields inside --params or --params-file.',
        ExitCode.VALIDATION_ERROR,
        { name: 'E_VALIDATION_FAILED' },
        { operation: 'tasks.update' },
      );
      process.exit(ExitCode.VALIDATION_ERROR);
      return;
    }
    if (paramsArg !== undefined || paramsFileArg !== undefined) {
      const collectArgs: { params?: string; file?: string } = {};
      if (paramsArg !== undefined) collectArgs.params = paramsArg;
      if (paramsFileArg !== undefined) collectArgs.file = paramsFileArg;

      let raw: unknown;
      try {
        raw = await collectMutateInput(
          collectArgs,
          process.stdin as NodeJS.ReadableStream & { isTTY?: boolean },
        );
      } catch (err) {
        cliError(
          (err as Error).message,
          ExitCode.VALIDATION_ERROR,
          {
            name: 'E_VALIDATION_FAILED',
            fix: 'Verify the JSON syntax of your --params / --params-file input',
          },
          { operation: 'tasks.update' },
        );
        process.exit(ExitCode.VALIDATION_ERROR);
        return;
      }

      // If the positional `taskId` was passed alongside --params and the
      // payload omits taskId, fold it in for ergonomics (`cleo update T9917
      // --params '{"status":"active"}'` should work).
      if (
        raw !== null &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        (raw as Record<string, unknown>)['taskId'] === undefined &&
        args.taskId !== undefined
      ) {
        (raw as Record<string, unknown>)['taskId'] = args.taskId;
      }

      const contract = INPUT_CONTRACTS['tasks.update'];
      if (!contract) {
        cliError(
          'tasks.update contract missing from INPUT_CONTRACTS registry',
          ExitCode.GENERAL_ERROR,
          { name: 'E_INTERNAL', fix: 'This is a CLI bug — file an issue' },
          { operation: 'tasks.update' },
        );
        process.exit(ExitCode.GENERAL_ERROR);
        return;
      }
      const validation = validateOperationInput(contract, raw);
      if (!validation.ok) {
        cliError(
          'tasks.update failed: validation',
          ExitCode.VALIDATION_ERROR,
          {
            name: 'E_VALIDATION_FAILED',
            fix: validation.errors[0]?.fix ?? 'Inspect errors[] and correct the input',
            details: { errors: validation.errors },
          },
          { operation: 'tasks.update' },
        );
        process.exit(ExitCode.VALIDATION_ERROR);
        return;
      }

      // `raw` is the parsed object that the validator accepted; reuse it
      // directly as the wire shape (Record<string, unknown>-compatible).
      const validatedPayload = raw as Record<string, unknown>;
      const response = await dispatchRaw('mutate', 'tasks', 'update', validatedPayload);
      if (!response.success) {
        handleRawError(response, { command: 'update', operation: 'tasks.update' });
        return;
      }

      cliOutput(response.data, { command: 'update', operation: 'tasks.update' });
      return;
    }

    if (!args.taskId) {
      await showUsage(cmd);
      return;
    }

    // T14809: an extra positional word (say a second criterion left outside --acceptance) used
    // to be dropped without a word. Refuse it, naming the word.
    const stray = strayArguments(args);
    if (stray.length > 0) {
      cliError(
        strayArgumentsMessage('update', stray),
        ExitCode.VALIDATION_ERROR,
        {
          name: 'E_VALIDATION_FAILED',
          fix: 'Quote the argument, or give several criteria as one --acceptance "A|B" (or repeat --acceptance).',
        },
        { operation: 'tasks.update' },
      );
      process.exit(ExitCode.VALIDATION_ERROR);
      return;
    }

    // T10341: validate --severity against the canonical TaskSeverity enum
    // BEFORE dispatch. Replaces the late-stage SQLite
    // `CHECK constraint failed: severity` failure mode with a typed
    // E_INVALID_SEVERITY_VALUE that names the valid enum members.
    if (
      args.severity !== undefined &&
      !TASK_SEVERITIES.includes(args.severity as (typeof TASK_SEVERITIES)[number])
    ) {
      const valid = TASK_SEVERITIES.join(', ');
      cliError(
        `severity must be one of: ${valid} — got '${args.severity}'`,
        6,
        {
          name: 'E_INVALID_SEVERITY_VALUE',
          fix: `Pass --severity with one of: ${valid}`,
        },
        { operation: 'tasks.update' },
      );
      process.exit(6);
      return;
    }

    // T10341: validate --pipeline-stage against the canonical
    // TASK_PIPELINE_STAGES enum BEFORE dispatch. Catches both unknown
    // stage names AND backward transitions (pipeline-stage is
    // forward-only per RCASD-IVTR+C). Replaces the late-stage failure
    // (DB CHECK constraint OR opaque core CleoError throw) with a
    // typed E_INVALID_PIPELINE_STAGE that names the valid next stages.
    if (args['pipeline-stage'] !== undefined) {
      const requestedStage = String(args['pipeline-stage']);

      // 1. Unknown stage name — short-circuit with a helpful enum list.
      if (!isValidPipelineStage(requestedStage)) {
        const valid = TASK_PIPELINE_STAGES.join(', ');
        cliError(
          `pipeline-stage must be one of: ${valid} — got '${requestedStage}'`,
          6,
          {
            name: 'E_INVALID_PIPELINE_STAGE',
            fix: `Pass --pipeline-stage with one of: ${valid}`,
          },
          { operation: 'tasks.update' },
        );
        process.exit(6);
        return;
      }

      // 2. Backward transition — fetch existing task to learn current
      // stage and reject if the request would move backward.
      const showResponse = await dispatchRaw('query', 'tasks', 'show', {
        taskId: args.taskId,
      });
      if (!showResponse.success) {
        handleRawError(showResponse, { command: 'update', operation: 'tasks.show' });
        return;
      }
      const existingTask = showResponse.data as TaskRecord | undefined;
      const currentStage =
        typeof existingTask?.['pipelineStage'] === 'string'
          ? (existingTask['pipelineStage'] as string)
          : null;

      if (currentStage && !isPipelineTransitionForward(currentStage, requestedStage)) {
        const validForward = TASK_PIPELINE_STAGES.filter((s) => {
          // Same predicate as core's validatePipelineTransition fix hint.
          return isPipelineTransitionForward(currentStage, s);
        }).join(', ');
        cliError(
          `pipeline-stage transition rejected: cannot move backward from '${currentStage}' to '${requestedStage}'. Pipeline stages are forward-only.`,
          6,
          {
            name: 'E_INVALID_PIPELINE_STAGE',
            fix: `Pass --pipeline-stage with a stage at or after '${currentStage}'. Valid forward stages: ${validForward}`,
          },
          { operation: 'tasks.update' },
        );
        process.exit(6);
        return;
      }
    }

    const params: Record<string, unknown> = { taskId: args.taskId };
    if (checkpoint) {
      const { count: prCount, values: prs } = readFlags(rawArgs, 'checkpoint-pr');
      const { count: taskCount, values: tasks } = readFlags(rawArgs, 'checkpoint-task');
      const { count: holdCount, values: holds } = readFlags(rawArgs, 'blocker');
      const { count: confirmations, values: pins } = readFlags(rawArgs, 'confirm-direction');
      if (
        prCount + taskCount !== 1 ||
        (taskCount ? !tasks[0]?.trim() : !/^[1-9]\d*$/.test(prs[0] ?? '')) ||
        holds.length !== holdCount ||
        (confirmations
          ? confirmations !== 1 || !pins[0] || !prCount || notes.length !== 0
          : notes.length !== 1)
      ) {
        cliError(
          'Provide one checkpoint target, one --note and a value for each --blocker. For a PR, --confirm-direction replaces --note.',
          ExitCode.VALIDATION_ERROR,
          { name: 'E_VALIDATION_FAILED' },
          { operation: 'tasks.update' },
        );
        process.exit(ExitCode.VALIDATION_ERROR);
        return;
      }
      if (tasks[0]) params['checkpointTask'] = tasks[0];
      else params['checkpointPr'] = Number(prs[0]);
      if (holds.length) params['checkpointBlockers'] = holds;
      if (pins[0]) params['confirmDirection'] = pins[0];
    }

    if (args.title !== undefined) params['title'] = args.title;
    if (args.status !== undefined) params['status'] = args.status;
    if (args.priority !== undefined) params['priority'] = args.priority;
    if (args.type !== undefined) params['type'] = args.type;
    if (args.size !== undefined) params['size'] = args.size;
    if (args.phase !== undefined) params['phase'] = args.phase;
    if (args.description !== undefined) params['description'] = args.description;
    if (args.labels) params['labels'] = (args.labels as string).split(',').map((s) => s.trim());
    if (args['add-labels'])
      params['addLabels'] = (args['add-labels'] as string).split(',').map((s) => s.trim());
    if (args['remove-labels'])
      params['removeLabels'] = (args['remove-labels'] as string).split(',').map((s) => s.trim());
    if (args.depends) params['depends'] = (args.depends as string).split(',').map((s) => s.trim());
    if (args['add-depends'])
      params['addDepends'] = (args['add-depends'] as string).split(',').map((s) => s.trim());
    if (args['remove-depends'])
      params['removeDepends'] = (args['remove-depends'] as string).split(',').map((s) => s.trim());
    if (args.relates) {
      params['relates'] = (args.relates as string).split(',').map((s) => {
        const [taskId, relType = 'related'] = s.trim().split(':');
        return { taskId: taskId.trim(), type: relType.trim() };
      });
    }
    if (args['add-relates']) {
      params['addRelates'] = (args['add-relates'] as string).split(',').map((s) => {
        const [taskId, relType = 'related'] = s.trim().split(':');
        return { taskId: taskId.trim(), type: relType.trim() };
      });
    }
    if (args['remove-relates']) {
      params['removeRelates'] = (args['remove-relates'] as string).split(',').map((s) => s.trim());
    }
    const noteInput = notes.length > 1 ? notes : (notes[0] ?? args.notes ?? args.note);
    if (noteInput !== undefined) params['notes'] = noteInput;
    // T9839/gh-409: route through bracket+quote-aware parser to preserve
    // criteria containing `ENUM (a|b|c)` or quoted unions like `'a'|'b'`.
    // T14813: the merged text, so a criterion that starts with "--" (which the parser reads as a
    // flag) is kept too.
    const acceptanceText = mergedAcceptance(args.acceptance as string | undefined, rawArgs);
    if (typeof acceptanceText === 'string' && acceptanceText.length > 0)
      params['acceptance'] = parseAcceptanceCriteria(acceptanceText);
    if (args.files) params['files'] = (args.files as string).split(',').map((s) => s.trim());
    if (args['add-files'])
      params['addFiles'] = (args['add-files'] as string).split(',').map((s) => s.trim());
    if (args['remove-files'])
      params['removeFiles'] = (args['remove-files'] as string).split(',').map((s) => s.trim());
    if (args['blocked-by'] !== undefined) params['blockedBy'] = args['blocked-by'];
    if (args['clear-blocked-by'] === true) params['clearBlockedBy'] = true;
    if (args['retire-handoff'] === true) params['retireHandoff'] = true;
    if (args.parent !== undefined) params['parent'] = args.parent;
    if (args['parent-id'] !== undefined) params['parent'] = params['parent'] ?? args['parent-id'];
    // citty strips --no- and sets the positive boolean to false.
    if (args['auto-complete'] !== undefined) params['noAutoComplete'] = !args['auto-complete'];
    if (args['pipeline-stage'] !== undefined) params['pipelineStage'] = args['pipeline-stage'];
    // T944/T9072: --kind is canonical
    if (args.kind !== undefined) params['kind'] = args.kind;
    if (args.scope !== undefined) params['scope'] = args.scope;
    // T9073: severity — orthogonal to priority, valid for any role
    if (args.severity !== undefined) params['severity'] = args.severity;
    if (args['waiting-on'] !== undefined) params['waitingOn'] = args['waiting-on'];
    if (args['waiting-for'] !== undefined) params['waitingFor'] = args['waiting-for'];
    if (args['waiting-until'] !== undefined) params['waitingUntil'] = args['waiting-until'];
    // T1590: AC-immutability override reason — forwarded as `reason`.
    if (args.reason !== undefined) params['reason'] = args.reason;

    // Core checks the effective dependency set and persists authorization atomically.
    if (args['depends-waiver'] !== undefined) params['dependsWaiver'] = args['depends-waiver'];
    const ifMatch = args['if-match'] ?? args['expected-updated-at'];
    if (ifMatch !== undefined) params['expectedUpdatedAt'] = ifMatch;

    // T15383: brokerless human owner CLI severity path authenticates via the
    // T15381 enrolled owner key passed OUT-OF-BAND via AsyncLocalStorage
    // (`withOwnerCaller`), NEVER inside dispatch `params` (which sync to
    // `tasks_audit_log`).
    if (
      args.severity !== undefined &&
      !process.env['CLEO_SIGNING_BROKER_SOCKET'] &&
      !process.env['CLEO_AGENT_ROLE'] &&
      process.stdin.isTTY &&
      process.stderr.isTTY
    ) {
      const [{ ownerCaller }, { withOwnerCaller }] = await Promise.all([
        import('../lib/owner-override-cap.js'),
        import('@cleocode/core/internal'),
      ]);
      const { caller } = await ownerCaller('severity attestation');
      await withOwnerCaller(caller, () =>
        dispatchFromCli('mutate', 'tasks', 'update', params, { command: 'update' }),
      );
      return;
    }

    await dispatchFromCli('mutate', 'tasks', 'update', params, { command: 'update' });
  },
});

rejectPositionals(updateCommand, {
  instead: ['cleo update <id> --acceptance "<criterion>|<criterion>"'],
});
