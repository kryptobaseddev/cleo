/**
 * CLI memory commands for BRAIN pattern, learning, and decision memory.
 *
 * Subcommands:
 *   cleo memory store       — store a pattern or learning
 *   cleo memory find        — cross-table FTS5 search
 *   cleo memory stats       — pattern + learning statistics
 *   cleo memory observe     — save observation to brain.db
 *   cleo memory usage-report — explicitly report used/unused memory for a local task
 *   cleo memory timeline    — chronological context around anchor
 *   cleo memory fetch       — full details for observation IDs
 *   cleo memory decision-find   — search architectural decisions (primary lookup)
 *   cleo memory decision-get    — one decision by id, with the call that recorded it
 *   cleo memory decision-store  — store an architectural decision
 *   cleo memory lesson-replace — replace a lesson with a corrected one
 *   cleo memory lesson-retire  — retire a lesson that no longer applies
 *   cleo memory link        — connect a decision/observation to a task
 *   cleo memory trace       — BFS graph traversal
 *   cleo memory related     — 1-hop graph neighbours
 *   cleo memory context     — 360-degree node view
 *   cleo memory graph-stats — graph aggregate counts
 *   cleo memory graph-show  — get graph node + edges
 *   cleo memory graph-neighbors — get neighbour nodes
 *   cleo memory graph-add   — add node or edge
 *   cleo memory graph-remove — remove node or edge
 *   cleo memory reason-why  — causal trace through task deps
 *   cleo memory reason-similar — semantically similar entries
 *   cleo memory search-hybrid — hybrid FTS5/vector/graph search
 *   cleo memory code-links  — code ↔ memory connections
 *   cleo memory code-auto-link — auto-link brain to nexus
 *   cleo memory code-memories-for-code — memories referencing symbol
 *   cleo memory code-for-memory — code nodes for memory entry
 *   cleo memory consolidate — full consolidation pipeline
 *   cleo memory dream       — full dream cycle (STDP)
 *   cleo memory reflect     — LLM Observer + Reflector pipeline
 *   cleo memory dedup-scan  — report/merge duplicate entries
 *   cleo memory prune-traits — remove receipt-style user-profile traits (T12543)
 *   cleo memory set-trait-scope — mark a user-profile trait user-global or project-only
 *   cleo memory import      — migrate MEMORY.md files to brain.db
 *   cleo memory llm-status  — LLM backend resolution status
 *   cleo memory verify      — promote entry to verified=true
 *   cleo memory pending-verify — list unverified high-citation entries
 *   cleo memory tier        — tier management (stats|promote|demote)
 *
 * @task T4770 T614 T629
 * @epic T4763 T627
 */

import { existsSync, readFileSync } from 'node:fs';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '@cleocode/core/errors';
import { getDreamStatus, triggerManualDream } from '@cleocode/core/memory/dream-cycle';
import { runLockedConsolidation } from '@cleocode/core/memory/dream-lock';
import { importMemoryFiles } from '@cleocode/core/memory/import-from-provider.js';
import { getTierStats, scanDuplicateEntries, setEntryTier } from '@cleocode/core/memory/public-api';
import { streamMemoryWatchEvents } from '@cleocode/core/memory/watch-stream.js';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { getBrainDb } from '@cleocode/core/store/memory-sqlite';
import { defineCommand, showUsage } from 'citty';
import { dispatchFromCli, dispatchRaw, handleRawError } from '../../dispatch/adapters/cli.js';
import { asCleoErrorLike, cleoErrorCodeName } from '../cleo-error-like.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { assertKnownFlags, CLI_GLOBAL_VALUE_FLAGS, UnknownFlagError } from '../lib/strict-args.js';
import { CLEO_DIR_NAME, MIGRATE_MEMORY_HASHES_JSON } from '../paths.js';
import { cliError, cliOutput } from '../renderers/index.js';

// Memory import helpers moved to packages/core/src/memory/import-from-provider.ts (T10062 T9833c)

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

/** cleo memory store — store a pattern or learning to BRAIN memory */
const storeCommand = defineCommand({
  meta: { name: 'store', description: 'Store a pattern or learning to BRAIN memory' },
  args: {
    type: {
      type: 'string',
      description: 'Memory type: pattern or learning',
      required: true,
    },
    content: {
      type: 'string',
      description: 'Content of the memory entry',
      required: true,
    },
    context: {
      type: 'string',
      description: 'Context in which the pattern/learning was observed',
    },
    source: {
      type: 'string',
      description: 'Source of the learning',
    },
    'pattern-type': {
      type: 'string',
      description: 'Pattern type: workflow, blocker, success, failure, optimization',
    },
    impact: {
      type: 'string',
      description: 'Impact level: low, medium, high',
    },
    confidence: {
      type: 'string',
      description: 'Confidence score 0.0-1.0 (for learnings)',
    },
    actionable: {
      type: 'boolean',
      description: 'Mark learning as actionable',
    },
    'linked-task': {
      type: 'string',
      description: 'Task ID to link this memory to',
    },
    doc: {
      type: 'string',
      description:
        'Source document by slug, id or SHA-256; an unknown one is refused and nothing is stored',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args, rawArgs }) {
    const memType = args.type;
    const linkedTask = args['linked-task'];
    // The parser keeps only the last value of a repeated flag (T16179).
    const { readFlags } = await import('../repeated-flags.js');
    for (const [name, ...aliases] of [['linked-task', 'linkedTask'], ['doc']]) {
      if (readFlags(rawArgs, name, ...aliases).count > 1) {
        cliError(
          `Give --${name} once; an entry is linked to one. Nothing was stored.`,
          ExitCode.VALIDATION_ERROR,
          { name: 'E_VALIDATION', fix: `Store the entry with a single --${name}.` },
        );
        process.exit(ExitCode.VALIDATION_ERROR);
      }
    }
    if (linkedTask !== undefined) {
      // Checked here: core gets it in a field that also holds free text, so it only reports (T16078).
      const { requireOriginTask } = await import('@cleocode/core/memory/origin-links');
      try {
        await requireOriginTask(getProjectRoot(), linkedTask);
      } catch (err) {
        const typed = asCleoErrorLike(err);
        cliError(
          err instanceof Error ? err.message : String(err),
          typed ? typed.code : 'E_INTERNAL',
          typed ? { name: cleoErrorCodeName(typed), fix: typed.fix } : { name: 'E_INTERNAL' },
        );
        process.exit(typed ? typed.code : 1);
      }
    }

    if (memType === 'pattern') {
      await dispatchFromCli(
        'mutate',
        'memory',
        'pattern.store',
        {
          type: args['pattern-type'] || 'workflow',
          pattern: args.content,
          context: args.context || 'Unspecified context',
          impact: args.impact as string | undefined,
          examples: linkedTask ? [linkedTask] : [],
          linkedDoc: args.doc,
        },
        { command: 'memory', operation: 'memory.pattern.store' },
      );
    } else if (memType === 'learning') {
      await dispatchFromCli(
        'mutate',
        'memory',
        'learning.store',
        {
          insight: args.content,
          source: args.source || 'manual',
          confidence: args.confidence !== undefined ? parseFloat(args.confidence) : 0.5,
          actionable: !!args.actionable,
          applicableTypes: linkedTask ? [linkedTask] : [],
          linkedDoc: args.doc,
        },
        { command: 'memory', operation: 'memory.learning.store' },
      );
    } else {
      cliError(`Unknown memory type: ${memType}. Use 'pattern' or 'learning'.`, 'E_VALIDATION', {
        name: 'E_VALIDATION',
      });
      process.exit(1);
    }
  },
});

/**
 * `tables` for `memory find`: the `--type` table, or every BRAIN table, plus
 * the docs store with `--docs` (`--type doc` is the docs store alone, T14152).
 * With no `--type` the docs store is a default source (T14197: its full-text
 * index answers in milliseconds); `--no-docs` leaves it out.
 */
function findTables(memType: string | undefined, docs: boolean): { tables?: string[] } {
  const byType: Record<string, string> = {
    decision: 'decisions',
    pattern: 'patterns',
    learning: 'learnings',
    observation: 'observations',
    doc: 'docs',
  };
  const tables = memType === undefined ? [] : [byType[memType] ?? memType];
  if (!docs) return tables.length > 0 ? { tables } : {};
  const brain = tables.length > 0 ? tables : ['decisions', 'patterns', 'learnings', 'observations'];
  return { tables: [...new Set([...brain, 'docs'])] };
}

/** cleo memory find — search BRAIN memory (all tables, or filter by --type) */
const findCommand = defineCommand({
  meta: {
    name: 'find',
    description:
      'Search BRAIN memory (all tables, or filter by --type decision|pattern|learning|observation|lesson|doc); --docs adds current docs ranked with the BRAIN hits. wordsCovered counts the words of the question that the best hit holds; common words and words of one or two letters (CI, DB, UI) are not counted. weakMatch marks a reply where every hit is partial and none holds enough: ask again in other words, or treat the hits as unproven. Both only compare words: they cannot tell an answer in other words, a missing detail or a missing source. searchedInstead names misspelled words that were replaced because the question found nothing as written; wordsCovered does not count those. Very large stores are searched for such words only in part (the first 100,000 words of each index, the 2,000 newest main-brain entries). --exact-only never replaces a word. When the words find nothing or only a weak match, stored vectors are searched too: up to five near entries come back marked byMeaning, always as a weakMatch, because near is not an answer. meaningSearch says whether that was used, not-needed, or why it was not possible',
  },
  args: {
    query: {
      type: 'positional',
      description: 'Search query',
      required: true,
    },
    also: {
      type: 'string',
      description:
        'A further wording of the same question, repeatable up to 8 times: a likely title, the technical terms, the cause or the fix. Search goes by words, so add some whenever the entry may use other words; the reply is one list and foundBy names the wording of a hit the question missed',
    },
    type: {
      type: 'string',
      description:
        'Filter by memory type: decision, pattern, learning, observation, lesson (both brains), or doc (default: all BRAIN tables)',
    },
    docs: {
      type: 'boolean',
      description:
        'Search the docs store too: current docs only (a superseded match surfaces its current doc), ranked with the BRAIN hits (T14152). On by default without --type or --agent; --no-docs leaves it out (T14197)',
    },
    history: {
      type: 'boolean',
      description: 'Include superseded and invalidated memory as historical evidence',
    },
    'pattern-type': {
      type: 'string',
      description: 'Filter patterns by type: workflow, blocker, success, failure, optimization',
    },
    'min-confidence': {
      type: 'string',
      description: 'Minimum confidence for learnings',
    },
    actionable: {
      type: 'boolean',
      description: 'Only show actionable learnings',
    },
    limit: {
      type: 'string',
      description: 'Maximum results (default 10; 0 = every match)',
    },
    'include-partial': {
      type: 'boolean',
      description:
        'Include marked partial matches and lesson suggestions (default except with pattern or learning filters).',
    },
    'exact-only': {
      type: 'boolean',
      description: 'Exclude partial matches and lesson suggestions.',
    },
    compact: {
      type: 'boolean',
      description:
        'Each hit as id, type, title, date and its fetch command only (T15046); combine with --limit',
    },
    // T418: agent filter for per-agent mental model retrieval
    agent: {
      type: 'string',
      description: 'Filter observations by agent provenance name (Wave 8 mental models)',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args, rawArgs }) {
    const query = args.query;
    // Loaded only when asked for: every other find would pay for the modules.
    const also =
      args.also === undefined
        ? []
        : (await import('../repeated-flags.js')).flagValues(rawArgs, 'also');
    const memType = args.type as string | undefined;

    if (
      memType !== undefined &&
      !['decision', 'pattern', 'learning', 'observation', 'lesson', 'doc'].includes(memType)
    ) {
      cliError(
        `Unknown memory type: ${memType}. Use decision, pattern, learning, observation, lesson, or doc.`,
        'E_VALIDATION',
        { name: 'E_VALIDATION' },
      );
      process.exitCode = 1;
      return;
    }
    if (args.agent !== undefined && memType !== undefined && memType !== 'observation') {
      cliError('--agent can only be combined with --type observation.', 'E_VALIDATION', {
        name: 'E_VALIDATION',
      });
      process.exitCode = 1;
      return;
    }

    const filtered =
      args['pattern-type'] !== undefined || args['min-confidence'] !== undefined || args.actionable;
    if (args['include-partial'] && (args['exact-only'] || filtered)) {
      // @sync-invariant none:input-shape incompatible search flags
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        '--include-partial cannot be combined with --exact-only, --pattern-type, --min-confidence or --actionable.',
        { fix: 'Omit --include-partial to keep those filters.' },
      );
    }
    if (also.length && filtered) {
      // @sync-invariant none:input-shape incompatible search flags
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        '--also cannot be combined with --pattern-type, --min-confidence or --actionable.',
        { fix: 'Omit --also to keep those filters.' },
      );
    }
    const includePartial =
      !filtered && !args['exact-only'] && !negatedFlag(args, 'include-partial');
    // T15659: only a requested partial search refuses when a store cannot be read.
    const partial = {
      includePartial,
      ...(includePartial && !args['include-partial'] && { allowIncomplete: true }),
    };

    if (memType === 'lesson') {
      // T14321: lessons are observations in either brain, matched on rule and why.
      await dispatchFromCli(
        'query',
        'memory',
        'find',
        {
          query,
          ...(also.length && { also }),
          limit: args.limit !== undefined ? parseInt(args.limit, 10) : undefined,
          lessons: true,
          ...partial,
          compact: args.compact === true,
        },
        { command: 'memory', operation: 'memory.find' },
      );
    } else if (
      memType === 'pattern' &&
      !args.history &&
      !also.length &&
      !args.docs &&
      !args.compact &&
      !includePartial
    ) {
      await dispatchFromCli(
        'query',
        'memory',
        'pattern.find',
        {
          query,
          type: args['pattern-type'] as string | undefined,
          limit: args.limit !== undefined ? parseInt(args.limit, 10) : undefined,
        },
        { command: 'memory', operation: 'memory.find' },
      );
    } else if (
      memType === 'learning' &&
      !args.history &&
      !also.length &&
      !args.docs &&
      !args.compact &&
      !includePartial
    ) {
      await dispatchFromCli(
        'query',
        'memory',
        'learning.find',
        {
          query,
          minConfidence:
            args['min-confidence'] !== undefined ? parseFloat(args['min-confidence']) : undefined,
          actionableOnly: !!args.actionable,
          limit: args.limit !== undefined ? parseInt(args.limit, 10) : undefined,
        },
        { command: 'memory', operation: 'memory.find' },
      );
    } else {
      await dispatchFromCli(
        'query',
        'memory',
        'find',
        {
          query,
          ...(also.length && { also }),
          limit: args.limit !== undefined ? parseInt(args.limit, 10) : undefined,
          includeHistory: args.history,
          ...partial,
          // T14197: docs are a default source of an untyped, agent-free search.
          ...findTables(
            memType,
            args.docs === true ||
              (memType === undefined && args.agent === undefined && !negatedFlag(args, 'docs')),
          ),
          // T418: forward agent filter when provided
          ...(args.agent !== undefined && { agent: args.agent }),
          compact: args.compact === true,
        },
        { command: 'memory', operation: 'memory.find' },
      );
    }
  },
});

/** cleo memory stats — show BRAIN memory statistics */
const statsCommand = defineCommand({
  meta: { name: 'stats', description: 'Show BRAIN memory statistics' },
  async run() {
    // Output format is controlled by the global --json/--human flags (format-context),
    // not by a per-command --json option (the global flag is resolved pre-dispatch).
    // T15046: a capped default names this command's own full view.
    const _capView = 'cleo memory stats --full';
    const pResponse = await dispatchRaw('query', 'memory', 'pattern.find', {
      query: '',
      limit: 0,
      _capView,
    });
    const lResponse = await dispatchRaw('query', 'memory', 'learning.find', {
      query: '',
      limit: 0,
      _capView,
    });

    const result: Record<string, unknown> = {};
    if (pResponse.success) result['patterns'] = pResponse.data;
    if (lResponse.success) result['learnings'] = lResponse.data;

    if (!pResponse.success && !lResponse.success) {
      handleRawError(pResponse, { command: 'memory-stats', operation: 'memory.stats' });
      return;
    }

    cliOutput(result, { command: 'memory-stats', operation: 'memory.stats' });
  },
});

/** cleo memory observe — save an observation to brain.db */
const observeCommand = defineCommand({
  meta: {
    name: 'observe',
    description:
      'Save an observation to brain.db — captures facts, decisions, and discoveries for cross-session memory',
  },
  args: {
    text: {
      type: 'positional',
      description: 'Observation text',
      required: true,
    },
    title: {
      type: 'string',
      description: 'Short title for the observation (defaults to first 120 chars of text)',
    },
    type: {
      type: 'string',
      description:
        'Category: discovery (found something new), decision (choice made), bugfix (bug found/fixed), refactor (code restructured), feature (feature added), change (general change), diary (journal entry), session-summary (end-of-session recap auto-created by cleo session end), lesson (--title is the one-line rule, the text is why; defaults to --scope global)',
    },
    agent: {
      type: 'string',
      description:
        'Name of the agent producing this observation (enables per-agent memory retrieval)',
    },
    'source-type': {
      type: 'string',
      description:
        'How this observation was captured: manual (typed by human/agent), auto (lifecycle hook), transcript (extracted from session)',
    },
    attach: {
      type: 'string',
      description:
        'SHA-256 of an attachment to link to this observation (comma-separated for multiple)',
    },
    scope: {
      type: 'string',
      description:
        'Lessons default to global (owner memory across projects). Use --scope project to keep rules with this project. Other observations default to project.',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'memory',
      'observe',
      {
        text: args.text,
        title: args.title as string | undefined,
        ...(args.agent !== undefined && { agent: args.agent }),
        ...(args.type !== undefined && { type: args.type }),
        sourceType: (args['source-type'] as string | undefined) ?? 'manual',
        // T799: pass attachment refs
        ...(args.attach !== undefined && { attach: args.attach }),
        ...(args.scope !== undefined && { scope: args.scope }),
      },
      { command: 'memory', operation: 'memory.observe' },
    );
  },
});

/** cleo memory usage-report — commit an explicit report for the selected memory store. */
const usageReportCommand = defineCommand({
  meta: {
    name: 'usage-report',
    description:
      'Report memory application with --task T123 --used true|false. ' +
      'Missing reports remain unreported; false explicitly records unused. ' +
      'Lifecycle outcome remains unknown; reporting does not verify an owner or task success.',
  },
  args: {
    'memory-id': {
      type: 'positional',
      required: true,
      description: 'Existing memory ID from the selected store',
    },
    scope: {
      type: 'string',
      description:
        'project (default) or global for owner memory. Required when the ID occurs in both.',
    },
    task: { type: 'string', required: true, description: 'Existing task in this project' },
    used: {
      type: 'string',
      required: true,
      description: 'Explicit true (applied) or false (unused); no default',
    },
  },
  async run({ args, rawArgs }) {
    try {
      assertKnownFlags(rawArgs, usageReportCommand.args, 'memory usage-report');
    } catch (error) {
      if (!(error instanceof UnknownFlagError)) throw error;
      throw new CleoError(ExitCode.VALIDATION_ERROR, error.message, {
        codeName: error.code,
        fix: error.fix,
      });
    }
    if (args.used !== 'true' && args.used !== 'false') {
      throw new CleoError(ExitCode.VALIDATION_ERROR, '--used must be exactly true or false.');
    }
    if (args.scope !== undefined && args.scope !== 'global' && args.scope !== 'project') {
      throw new CleoError(ExitCode.VALIDATION_ERROR, '--scope must be project or global.');
    }
    const response = await dispatchRaw('mutate', 'memory', 'usage.report', {
      memoryId: args['memory-id'],
      taskId: args.task,
      used: args.used === 'true',
      ...(args.scope !== undefined ? { scope: args.scope } : {}),
    });
    if (!response.success) {
      throw new CleoError(
        response.error?.exitCode ?? ExitCode.VALIDATION_ERROR,
        response.error?.message ?? 'Memory report failed.',
        { codeName: response.error?.code, fix: response.error?.fix ?? undefined },
      );
    }
    cliOutput(response.data, { command: 'memory usage-report', operation: 'memory.usage.report' });
  },
});

/** cleo memory timeline — show chronological context around an anchor observation ID */
const timelineCommand = defineCommand({
  meta: {
    name: 'timeline',
    description: 'Show chronological context around an anchor observation ID',
  },
  args: {
    // Output format is controlled by the global --json/--human flags (format-context).
    anchor: {
      type: 'positional',
      description: 'Anchor observation ID',
      required: true,
    },
    before: {
      type: 'string',
      description: 'Number of entries before anchor',
    },
    after: {
      type: 'string',
      description: 'Number of entries after anchor',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'timeline',
      {
        anchor: args.anchor,
        depthBefore: args.before !== undefined ? parseInt(args.before, 10) : undefined,
        depthAfter: args.after !== undefined ? parseInt(args.after, 10) : undefined,
      },
      { command: 'memory-timeline', operation: 'memory.timeline' },
    );
  },
});

/** cleo memory fetch — fetch full details for specific observation IDs */
const fetchCommand = defineCommand({
  meta: { name: 'fetch', description: 'Fetch full details for specific observation IDs' },
  args: {
    // Citty treats undeclared options as booleans, making their values IDs.
    // Bind them once, including when a direct caller skips the root parser.
    ...Object.fromEntries(
      [...CLI_GLOBAL_VALUE_FLAGS, '--session', '--idempotency-key'].map((flag) => [
        flag.slice(2),
        { type: 'string' as const },
      ]),
    ),
    ids: {
      type: 'positional',
      description: 'Comma- or space-separated observation IDs',
      required: true,
    },
  },
  async run({ args }) {
    const ids = args._.flatMap((part) => part.trim().split(/\s*,\s*|\s+/));
    await dispatchFromCli(
      'query',
      'memory',
      'fetch',
      { ids },
      { command: 'memory-fetch', operation: 'memory.fetch' },
    );
  },
});

/**
 * cleo memory decision-find — search BRAIN decisions (primary lookup).
 *
 * Use this BEFORE grepping ad-hoc files or reading ledger blobs.
 * BRAIN decisions store architectural choices with full provenance
 * (linked task, decided-by, confirmation state, supersession chain).
 * Returns decisions ranked by relevance.
 */
const decisionFindCommand = defineCommand({
  meta: {
    name: 'decision-find',
    description: 'Search architectural decisions (use BEFORE grep or ledger files)',
  },
  args: {
    query: {
      type: 'positional',
      description: 'Search query',
      required: false,
    },
    limit: {
      type: 'string',
      description: 'Maximum results',
    },
    'include-agent-dispatch': {
      type: 'boolean',
      description:
        'Include AGT-* agent dispatch rows (excluded by default — use to surface execution history)',
    },
    epic: {
      type: 'string',
      description: 'Only decisions linked to this epic or a task under it (T14930)',
    },
    task: {
      type: 'string',
      description: 'Only decisions linked to this task',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'decision.find',
      {
        query: args.query ?? '',
        limit: args.limit !== undefined ? parseInt(args.limit, 10) : undefined,
        // T1830: pass flag so the engine can filter by decision_category
        includeAgentDispatch: args['include-agent-dispatch'] === true,
        ...(args.epic !== undefined && { epicId: args.epic }),
        ...(args.task !== undefined && { taskId: args.task }),
      },
      { command: 'memory', operation: 'memory.decision.find' },
    );
  },
});

/** cleo memory decision-get — one decision by id, with the call that recorded it (T15597). */
const decisionGetCommand = defineCommand({
  meta: {
    name: 'decision-get',
    description:
      'Read one decision by id with the session and agent that recorded it. recorder.agentId is the caller-set CLEO_AGENT_ID: a same-user convention, not an attestation, until per-agent keys exist (T15383)',
  },
  args: {
    id: {
      type: 'positional',
      description: 'Decision ID (e.g. D042)',
      required: true,
    },
    scope: {
      type: 'string',
      description:
        'Store to read: project (default) or global (the main brain); each numbers its own decisions',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'decision.get',
      { id: args.id, ...(args.scope !== undefined && { scope: args.scope }) },
      { command: 'memory', operation: 'memory.decision.get' },
    );
  },
});

/**
 * cleo memory decision-store — store an architectural decision to brain.db.
 *
 * Preferred over ad-hoc markdown ledgers. Supports task linkage (--linked-task),
 * decision lifecycle (--confirmation-state proposed|accepted|superseded),
 * provenance attribution (--decided-by owner|council|agent), and explicit
 * supersession chains (--supersedes / --superseded-by).
 */
const decisionStoreCommand = defineCommand({
  meta: {
    name: 'decision-store',
    description:
      'Store an architectural decision — supports --linked-task, --confirmation-state, --supersedes, --superseded-by, --decided-by',
  },
  args: {
    decision: {
      type: 'string',
      description: 'The decision that was made',
      required: true,
    },
    rationale: {
      type: 'string',
      description: 'Rationale behind the decision',
      required: true,
    },
    alternatives: {
      type: 'string',
      description: 'Alternatives that were considered',
    },
    'linked-task': {
      type: 'string',
      description: 'Task ID to associate with this decision',
    },
    'adr-path': {
      type: 'string',
      description: 'Path to the ADR document on disk (e.g. docs/adr/ADR-027.md)',
    },
    supersedes: {
      type: 'string',
      description:
        'Decision ID that this decision replaces, in the same store (e.g. D001). An accepted decision stays current until this one is stored with --confirmation-state accepted',
    },
    'superseded-by': {
      type: 'string',
      description: 'Current decision ID that already replaces this one (e.g. D002)',
    },
    'confirmation-state': {
      type: 'string',
      description: 'Lifecycle state: proposed | accepted | superseded (default: proposed)',
    },
    'decided-by': {
      type: 'string',
      description: 'Who originated this decision: owner | council | agent (default: agent)',
    },
    scope: {
      type: 'string',
      description:
        'Store to write: project (default) or global (the main brain, synced across your devices)',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'memory',
      'decision.store',
      {
        decision: args.decision,
        rationale: args.rationale,
        ...(args.alternatives !== undefined && { alternatives: args.alternatives }),
        ...(args['linked-task'] !== undefined && { taskId: args['linked-task'] }),
        ...(args['adr-path'] !== undefined && { adrPath: args['adr-path'] }),
        ...(args.supersedes !== undefined && { supersedes: args.supersedes }),
        ...(args['superseded-by'] !== undefined && { supersededBy: args['superseded-by'] }),
        ...(args['confirmation-state'] !== undefined && {
          confirmationState: args['confirmation-state'],
        }),
        ...(args['decided-by'] !== undefined && { decidedBy: args['decided-by'] }),
        ...(args.scope !== undefined && { scope: args.scope }),
      },
      { command: 'memory', operation: 'memory.decision.store' },
    );
  },
});

/**
 * cleo memory link — connect a BRAIN entry (decision or observation) to a task.
 *
 * Task-linked entries appear in cleo show / cleo focus context, making durable
 * decisions discoverable from the task they inform. Combine with
 * decision-store --linked-task for a one-shot create-and-link,
 * or use link separately when the entry already exists.
 *
 * Example:  cleo memory link T10520 D012
 */
const linkCommand = defineCommand({
  meta: {
    name: 'link',
    description:
      'Connect a BRAIN decision/observation to a task (example: cleo memory link T10520 D012)',
  },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID',
      required: true,
    },
    entryId: {
      type: 'positional',
      description: 'Brain entry ID',
      required: true,
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'memory',
      'link',
      { taskId: args.taskId, entryId: args.entryId },
      { command: 'memory', operation: 'memory.link' },
    );
  },
});

/** cleo memory trace — BFS traversal of the brain knowledge graph from a seed node */
const traceCommand = defineCommand({
  meta: {
    name: 'trace',
    description: 'BFS traversal of the brain knowledge graph from a seed node',
  },
  args: {
    nodeId: {
      type: 'positional',
      description: 'Seed node ID',
      required: true,
    },
    depth: {
      type: 'string',
      description: 'Maximum traversal depth (default: 3)',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'graph.trace',
      {
        nodeId: args.nodeId,
        ...(args.depth !== undefined && { maxDepth: parseInt(args.depth, 10) }),
      },
      { command: 'memory-trace', operation: 'memory.graph.trace' },
    );
  },
});

/** cleo memory related — return immediate (1-hop) neighbours of a brain graph node */
const relatedCommand = defineCommand({
  meta: {
    name: 'related',
    description: 'Return immediate (1-hop) neighbours of a brain graph node',
  },
  args: {
    nodeId: {
      type: 'positional',
      description: 'Node ID',
      required: true,
    },
    type: {
      type: 'string',
      description: 'Filter by edge type (e.g. applies_to, supports, derived_from)',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'graph.related',
      {
        nodeId: args.nodeId,
        ...(args.type !== undefined && { edgeType: args.type }),
      },
      { command: 'memory-related', operation: 'memory.graph.related' },
    );
  },
});

/** cleo memory context — 360-degree context view of a brain graph node */
const contextCommand = defineCommand({
  meta: {
    name: 'context',
    description: '360-degree context view of a brain graph node: node + all edges + neighbours',
  },
  args: {
    nodeId: {
      type: 'positional',
      description: 'Node ID',
      required: true,
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'graph.context',
      { nodeId: args.nodeId },
      { command: 'memory-context', operation: 'memory.graph.context' },
    );
  },
});

/** cleo memory graph-stats — show brain knowledge graph statistics */
const graphStatsCommand = defineCommand({
  meta: {
    name: 'graph-stats',
    description: 'Show brain knowledge graph statistics: node and edge counts by type',
  },
  args: {
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run() {
    await dispatchFromCli(
      'query',
      'memory',
      'graph.stats',
      {},
      { command: 'memory-graph-stats', operation: 'memory.graph.stats' },
    );
  },
});

/** cleo memory graph-show — get a PageIndex graph node and its edges */
const graphShowCommand = defineCommand({
  meta: { name: 'graph-show', description: 'Get a PageIndex graph node and its edges' },
  args: {
    nodeId: {
      type: 'positional',
      description: 'Node ID',
      required: true,
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'graph.show',
      { nodeId: args.nodeId },
      { command: 'memory', operation: 'memory.graph.show' },
    );
  },
});

/** cleo memory graph-neighbors — get neighbor nodes from the PageIndex graph */
const graphNeighborsCommand = defineCommand({
  meta: {
    name: 'graph-neighbors',
    description: 'Get neighbor nodes from the PageIndex graph',
  },
  args: {
    nodeId: {
      type: 'positional',
      description: 'Node ID',
      required: true,
    },
    depth: {
      type: 'string',
      description: 'Traversal depth',
    },
    limit: {
      type: 'string',
      description: 'Maximum neighbors',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'graph.neighbors',
      {
        nodeId: args.nodeId,
        ...(args.depth !== undefined && { depth: parseInt(args.depth, 10) }),
        ...(args.limit !== undefined && { limit: parseInt(args.limit, 10) }),
      },
      { command: 'memory', operation: 'memory.graph.neighbors' },
    );
  },
});

/** cleo memory graph-add — add a node or edge to the PageIndex graph */
const graphAddCommand = defineCommand({
  meta: { name: 'graph-add', description: 'Add a node or edge to the PageIndex graph' },
  args: {
    'node-id': {
      type: 'string',
      description: 'Node ID to add',
    },
    'node-type': {
      type: 'string',
      description: 'Node type (e.g. concept, task, file)',
    },
    label: {
      type: 'string',
      description: 'Label for the node',
    },
    from: {
      type: 'string',
      description: 'Source node ID for an edge',
    },
    to: {
      type: 'string',
      description: 'Target node ID for an edge',
    },
    'edge-type': {
      type: 'string',
      description: 'Edge relationship type',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'memory',
      'graph.add',
      {
        ...(args['node-id'] !== undefined && { nodeId: args['node-id'] }),
        ...(args['node-type'] !== undefined && { nodeType: args['node-type'] }),
        ...(args.label !== undefined && { label: args.label }),
        ...(args.from !== undefined && { fromId: args.from }),
        ...(args.to !== undefined && { toId: args.to }),
        ...(args['edge-type'] !== undefined && { edgeType: args['edge-type'] }),
      },
      { command: 'memory', operation: 'memory.graph.add' },
    );
  },
});

/** cleo memory graph-remove — remove a node or edge from the PageIndex graph */
const graphRemoveCommand = defineCommand({
  meta: { name: 'graph-remove', description: 'Remove a node or edge from the PageIndex graph' },
  args: {
    'node-id': {
      type: 'string',
      description: 'Node ID to remove',
    },
    from: {
      type: 'string',
      description: 'Source node ID of the edge to remove',
    },
    to: {
      type: 'string',
      description: 'Target node ID of the edge to remove',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'memory',
      'graph.remove',
      {
        ...(args['node-id'] !== undefined && { nodeId: args['node-id'] }),
        ...(args.from !== undefined && { fromId: args.from }),
        ...(args.to !== undefined && { toId: args.to }),
      },
      { command: 'memory', operation: 'memory.graph.remove' },
    );
  },
});

/** cleo memory reason-why — causal trace through task dependency chains */
const reasonWhyCommand = defineCommand({
  meta: { name: 'reason-why', description: 'Causal trace through task dependency chains' },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID',
      required: true,
    },
    depth: {
      type: 'string',
      description: 'Maximum trace depth',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'reason.why',
      {
        taskId: args.taskId,
        ...(args.depth !== undefined && { depth: parseInt(args.depth, 10) }),
      },
      { command: 'memory', operation: 'memory.reason.why' },
    );
  },
});

/** cleo memory reason-similar — find semantically similar brain entries */
const reasonSimilarCommand = defineCommand({
  meta: { name: 'reason-similar', description: 'Find semantically similar brain entries' },
  args: {
    entryId: {
      type: 'positional',
      description: 'Entry ID',
      required: true,
    },
    limit: {
      type: 'string',
      description: 'Maximum results',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'reason.similar',
      {
        entryId: args.entryId,
        ...(args.limit !== undefined && { limit: parseInt(args.limit, 10) }),
      },
      { command: 'memory', operation: 'memory.reason.similar' },
    );
  },
});

/** cleo memory search-hybrid — hybrid search across FTS5, vector, and graph indexes */
const searchHybridCommand = defineCommand({
  meta: {
    name: 'search-hybrid',
    description: 'Hybrid search across FTS5, vector, and graph indexes',
  },
  args: {
    query: {
      type: 'positional',
      description: 'Search query',
      required: true,
    },
    limit: {
      type: 'string',
      description: 'Maximum results',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'search.hybrid',
      {
        query: args.query,
        ...(args.limit !== undefined && { limit: parseInt(args.limit, 10) }),
      },
      { command: 'memory', operation: 'memory.search.hybrid' },
    );
  },
});

/** cleo memory code-links — show all code ↔ memory connections */
const codeLinksCommand = defineCommand({
  meta: {
    name: 'code-links',
    description: 'Show code ↔ memory connections (code_reference edges between brain and nexus)',
  },
  args: {
    limit: {
      type: 'string',
      description: 'Maximum entries to return (default 100)',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'code.links',
      {
        ...(args.limit !== undefined && { limit: parseInt(args.limit, 10) }),
      },
      { command: 'memory', operation: 'memory.code.links' },
    );
  },
});

/** cleo memory code-auto-link — scan brain nodes and auto-link to nexus */
const codeAutoLinkCommand = defineCommand({
  meta: {
    name: 'code-auto-link',
    description: 'Scan brain memory nodes for entity references and auto-link to nexus code nodes',
  },
  args: {
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run() {
    await dispatchFromCli(
      'mutate',
      'memory',
      'code.auto-link',
      {},
      { command: 'memory', operation: 'memory.code.auto-link' },
    );
  },
});

/** cleo memory code-memories-for-code — find memories that reference a code symbol */
const codeMemoriesForCodeCommand = defineCommand({
  meta: {
    name: 'code-memories-for-code',
    description: 'Find brain memory nodes that reference a given nexus code symbol',
  },
  args: {
    symbol: {
      type: 'positional',
      description: 'Code symbol name',
      required: true,
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'code.memories-for-code',
      { symbol: args.symbol },
      { command: 'memory', operation: 'memory.code.memories-for-code' },
    );
  },
});

/** cleo memory code-for-memory — find code nodes referenced by a memory entry */
const codeForMemoryCommand = defineCommand({
  meta: {
    name: 'code-for-memory',
    description: 'Find nexus code nodes referenced by a given brain memory entry',
  },
  args: {
    memoryId: {
      type: 'positional',
      description: 'Memory entry ID',
      required: true,
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'code.for-memory',
      { memoryId: args.memoryId },
      { command: 'memory', operation: 'memory.code.for-memory' },
    );
  },
});

/**
 * cleo memory consolidate — run the full brain consolidation pipeline on
 * demand. Destructive, so a bare run refuses and writes nothing; `--apply`
 * runs it (T13058).
 */
const consolidateCommand = defineCommand({
  meta: {
    name: 'consolidate',
    description:
      'DESTRUCTIVE: runs the full brain consolidation pipeline (Dream A) on the live BRAIN ' +
      'store now: dedup, quality recompute, tier promotion, contradiction detection, ' +
      'soft eviction, graph strengthening, summary generation. It deduplicates and evicts ' +
      'memory rows (some hard-deleted, the deletions synced) and rewrites scores, tiers ' +
      'and edges. Not undoable. A bare run refuses and writes nothing: pass --apply to ' +
      'run it. Take `cleo backup add` first.',
  },
  args: {
    apply: {
      type: 'boolean',
      description:
        'Run the destructive consolidation pipeline (deletes and evicts memory rows, ' +
        'rewrites scores and edges). Without --apply the command refuses.',
      default: false,
    },
  },
  async run({ args }) {
    const root = getProjectRoot();

    // T13058: consolidation deletes and rewrites live memory, so it never runs by default.
    if (!args.apply) {
      cliError(
        'cleo memory consolidate is destructive: it deduplicates and evicts memory rows (some hard-deleted, the deletions synced) and rewrites scores, tiers and edges. Nothing was run. Pass --apply to run it (take `cleo backup add` first).',
        'E_VALIDATION',
        { name: 'E_VALIDATION' },
      );
      process.exitCode = 1;
      return;
    }

    try {
      const result = await runLockedConsolidation(root, null, 'session_end');
      cliOutput(result, { command: 'memory-consolidate', operation: 'memory.consolidate' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // T14748: keep a CleoError's code, name and fix (e.g. E_BRAIN_STORE_MISSING).
      const typed = asCleoErrorLike(err);
      cliError(
        `Memory consolidation failed: ${message}`,
        typed ? typed.code : 'E_INTERNAL',
        typed ? { name: cleoErrorCodeName(typed), fix: typed.fix } : { name: 'E_INTERNAL' },
      );
      process.exit(typed ? typed.code : 1);
    }
  },
});

/**
 * cleo memory dream — manually trigger the full dream cycle including STDP
 * plasticity (T628). Destructive, so a bare run refuses: `--apply` runs it,
 * `--status` only reads (T14237).
 */
const dreamCommand = defineCommand({
  meta: {
    name: 'dream',
    description:
      'DESTRUCTIVE: runs the full auto-dream consolidation cycle on the live BRAIN ' +
      'store now, bypassing its thresholds and cooldown. It deduplicates and evicts ' +
      'memory rows, hard-deleting some and syncing their deletions to other devices, ' +
      'and rewrites quality scores, tiers and graph edge weights (R-STDP reward ' +
      'backfill, STDP plasticity, homeostatic decay). Not undoable. A bare run refuses ' +
      'and writes nothing: pass --apply to run it, or --status to check engine ' +
      'liveness read-only. Take `cleo backup add` first.',
  },
  args: {
    status: {
      type: 'boolean',
      description:
        'Return engine liveness status as JSON instead of triggering a dream cycle. ' +
        'Fields: lastConsolidatedAt, observationsSinceLastConsolidation, ' +
        'idleMinutesSinceLastRetrieval, tickLoopAlive, lastTickAt, dreamInFlight, ' +
        'lastError, isOverdue, autoDreamEnabled (brain.dream.auto) and ' +
        'autoDreamSkippedReason (why automatic runs are skipped, or null). Read-only: ' +
        'exits 0 and reports an overdue cycle in isOverdue; exits 1 only when the ' +
        'status cannot be read.',
      default: false,
    },
    apply: {
      type: 'boolean',
      description:
        'Run the destructive dream cycle (deletes and evicts memory rows, rewrites ' +
        'scores and edges). Without --apply or --status the command refuses.',
      default: false,
    },
  },
  async run({ args }) {
    const root = getProjectRoot();

    if (args.status) {
      try {
        const status = await getDreamStatus(root);
        // T13058: a status read reports overdue in the payload and exits 0; with
        // brain.dream.auto off nothing consolidates on its own, so overdue is the
        // expected state, not an error.
        cliOutput(status, { command: 'memory-dream-status', operation: 'memory.dream.status' });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        cliError(`Dream status check failed: ${message}`, 'E_INTERNAL', { name: 'E_INTERNAL' });
        process.exit(1);
      }
      return;
    }

    // T14237: the cycle deletes and rewrites live memory, so it never runs by default.
    if (!args.apply) {
      cliError(
        'cleo memory dream is destructive: it deduplicates and evicts memory rows (some hard-deleted, the deletions synced) and rewrites scores, tiers and edges. Nothing was run. Pass --apply to run it (take `cleo backup add` first), or --status to check engine liveness.',
        'E_VALIDATION',
        { name: 'E_VALIDATION' },
      );
      process.exitCode = 1;
      return;
    }

    try {
      const result = await triggerManualDream(root);
      cliOutput(result, { command: 'memory-dream', operation: 'memory.dream' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(`Dream cycle failed: ${message}`, 'E_INTERNAL', { name: 'E_INTERNAL' });
      process.exit(1);
    }
  },
});

/** cleo memory reflect — manually trigger the LLM Observer + Reflector pipeline (T745) */
const reflectCommand = defineCommand({
  meta: {
    name: 'reflect',
    description:
      'Manually trigger the LLM Observer + Reflector pipeline for the most recent session. ' +
      'Observer compresses session observations; Reflector synthesizes patterns and learnings. ' +
      'Requires ANTHROPIC_API_KEY to be set.',
  },
  args: {
    session: {
      type: 'string',
      description: 'Run against a specific session ID (default: most recent session)',
    },
  },
  async run({ args }) {
    const root = getProjectRoot();

    try {
      const { runObserver, runReflector } = await import('@cleocode/core/memory');

      const observerResult = await runObserver(root, args.session as string | undefined, {
        thresholdOverride: 1,
      });
      const reflectorResult = await runReflector(root, args.session as string | undefined);

      const data = {
        observer: {
          ran: observerResult.ran,
          stored: observerResult.stored,
          compressedIds: observerResult.compressedIds,
        },
        reflector: {
          ran: reflectorResult.ran,
          patternsStored: reflectorResult.patternsStored,
          learningsStored: reflectorResult.learningsStored,
          supersededIds: reflectorResult.supersededIds,
        },
      };

      cliOutput(data, { command: 'memory-reflect', operation: 'memory.reflect' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(`Reflect failed: ${message}`, 'E_INTERNAL', { name: 'E_INTERNAL' });
      process.exit(1);
    }
  },
});

/**
 * `cleo memory quarantine-auto-rows` — reversible quarantine of auto-generated
 * rows (dispatch traces, Doc attached records, task stubs) in the project and
 * global brains (T13951, owner decision D11179).
 *
 * Dry run by default. `--apply` needs `--expect` with every count from the
 * approved dry run; `--restore <receipt>` reverses an apply. See
 * `packages/core/src/memory/auto-row-quarantine.ts` for the safety contract.
 */
const quarantineAutoRowsCommand = defineCommand({
  meta: {
    name: 'quarantine-auto-rows',
    description:
      'Report (default), quarantine (--apply --expect … --expect-digest …) or restore (--restore <receipt>) ' +
      'auto-generated BRAIN rows: dispatch traces, Doc attached records and task stubs. ' +
      'Sets invalid_at only; nothing is deleted.',
  },
  args: {
    apply: {
      type: 'boolean',
      description: 'Quarantine the matched rows (requires --expect and --expect-digest)',
    },
    expect: {
      type: 'string',
      description:
        'Counts from the approved dry run: project:patterns=N,project:observations=N,global:patterns=N,global:observations=N',
    },
    'expect-digest': {
      type: 'string',
      description: 'Id-set digest from the approved dry run',
    },
    restore: {
      type: 'string',
      description: 'Restore the rows recorded in this receipt file',
    },
  },
  async run({ args }) {
    const output = {
      command: 'memory-quarantine-auto-rows',
      operation: 'memory.quarantine-auto-rows',
    };
    const restore = typeof args.restore === 'string' ? args.restore : undefined;
    const expectText = typeof args.expect === 'string' ? args.expect : undefined;
    const expectDigest =
      typeof args['expect-digest'] === 'string' ? args['expect-digest'] : undefined;
    if (restore !== undefined && args.apply) {
      cliError('--restore and --apply cannot be combined', 6, { name: 'E_INVALID_INPUT' });
      return;
    }
    if (!args.apply && (expectText !== undefined || expectDigest !== undefined)) {
      cliError('--expect and --expect-digest only apply with --apply', 6, {
        name: 'E_INVALID_INPUT',
      });
      return;
    }
    const root = getProjectRoot();
    const q = await import('@cleocode/core/memory/auto-row-quarantine');
    const now = new Date();
    const receiptPath = q.defaultQuarantineReceiptPath(root, now.toISOString());
    try {
      const stores = await q.openQuarantineStores(root);
      if (restore !== undefined) {
        const restored = await q.restoreAutoRowQuarantine(stores, restore);
        cliOutput({ receipt: restore, restored }, output);
        return;
      }
      if (!args.apply) {
        const { counts, predicates, digest } = q.planAutoRowQuarantine(stores);
        cliOutput({ dryRun: true, counts, digest, predicates }, output);
        return;
      }
      if (expectText === undefined || expectDigest === undefined) {
        cliError('--apply needs --expect and --expect-digest from the approved dry run', 6, {
          name: 'E_INVALID_INPUT',
        });
        return;
      }
      const expect = q.parseQuarantineExpect(expectText);
      const receipt = await q.applyAutoRowQuarantine(stores, expect, expectDigest, receiptPath, {
        now,
      });
      cliOutput({ receipt: receiptPath, ...receipt, ids: undefined }, output);
    } catch (err) {
      const code = err instanceof q.AutoRowQuarantineError ? err.code : 'E_QUARANTINE';
      // An interrupted apply leaves its receipt; name it so --restore needs no search.
      const details = existsSync(receiptPath) ? { receiptPath } : undefined;
      cliError(err instanceof Error ? err.message : String(err), 6, { name: code, details });
    }
  },
});

/**
 * `cleo memory supersede-rollback <receipt>` — reverse a consolidation dedup or
 * summary run from its receipt (T13061): superseded observations get their
 * pre-run state back and the summaries the run created are deleted. See
 * `packages/core/src/memory/observation-supersede.ts`.
 */
const supersedeRollbackCommand = defineCommand({
  meta: {
    name: 'supersede-rollback',
    description:
      'Reverse a consolidation dedup or summary run, or a doctor --links repair, from its receipt (.cleo/backups/brain-supersede/*.json): ' +
      'superseded observations get their pre-run state back and created summaries are deleted. Idempotent.',
  },
  args: {
    receipt: {
      type: 'positional',
      description: 'Receipt file the run wrote',
      required: true,
    },
  },
  async run({ args }) {
    const output = { command: 'memory-supersede-rollback', operation: 'memory.supersede-rollback' };
    const s = await import('@cleocode/core/memory/observation-supersede');
    try {
      const result = await s.rollbackObservationSupersede(getProjectRoot(), String(args.receipt));
      const data = { receipt: String(args.receipt), ...result };
      if (result.skipped?.length) {
        cliError(
          `Only partly taken back: ${result.restored} row(s) restored; ${result.skipped.join(', ')} changed since the repair and stay as they are.`,
          6,
          { name: 'E_SUPERSEDE_PARTIAL' },
          { operation: output.operation },
          { data },
        );
        process.exitCode = 6;
        return;
      }
      cliOutput(data, output);
    } catch (err) {
      const code = err instanceof s.ObservationSupersedeError ? err.code : 'E_SUPERSEDE';
      cliError(err instanceof Error ? err.message : String(err), 6, { name: code });
      process.exitCode = 6;
    }
  },
});

/**
 * `cleo memory contradiction-rollback <receipt>` — reverse a consolidation
 * contradiction-penalty run from its receipt (T13060): each penalised pair's
 * `contradicts` edges are marked reversed (kept, so the pair is never
 * penalised again) and the penalised entry's quality comes
 * back. See `packages/core/src/memory/contradiction-penalty.ts`.
 */
const contradictionRollbackCommand = defineCommand({
  meta: {
    name: 'contradiction-rollback',
    description:
      'Reverse a consolidation contradiction-penalty run from its receipt (.cleo/backups/brain-contradiction/*.json): ' +
      "each pair's contradicts edges are marked reversed, so it is never penalised again, and the penalised entry's quality comes back. Idempotent.",
  },
  args: {
    receipt: {
      type: 'positional',
      description: 'Receipt file the run wrote',
      required: true,
    },
  },
  async run({ args }) {
    const output = {
      command: 'memory-contradiction-rollback',
      operation: 'memory.contradiction-rollback',
    };
    const c = await import('@cleocode/core/memory/contradiction-penalty');
    try {
      const result = await c.rollbackContradictionPenalties(getProjectRoot(), String(args.receipt));
      cliOutput({ receipt: String(args.receipt), ...result }, output);
    } catch (err) {
      const code = err instanceof c.ContradictionPenaltyError ? err.code : 'E_CONTRADICTION';
      cliError(err instanceof Error ? err.message : String(err), 6, { name: code });
    }
  },
});

/**
 * `cleo memory import-lessons` — one-time import of a Claude Code memory
 * directory as BRAIN lessons (T13949 part (c), owner decision D11181).
 *
 * Dry run by default: lists each lesson (rule, source file, content hash) and
 * each skipped file with its reason, plus the plan digest. `--apply` needs
 * `--expect-digest` from the approved dry run and writes a receipt first. See
 * `packages/core/src/memory/lessons-import.ts`.
 */
const importLessonsCommand = defineCommand({
  meta: {
    name: 'import-lessons',
    description:
      'Plan (default) or apply (--apply --expect-digest …) a one-time import of a Claude Code memory directory ' +
      'as lessons in the main brain: feedback and project memories become lessons (description = rule, body = why), ' +
      'with source provenance per row. Never deletes or edits a source file.',
  },
  args: {
    from: {
      type: 'string',
      description: 'Memory directory (default: ~/.claude/projects/<this project root>/memory)',
    },
    apply: {
      type: 'boolean',
      description: 'Write the planned lessons (requires --expect-digest)',
    },
    'expect-digest': {
      type: 'string',
      description: 'Plan digest from the approved dry run',
    },
    exclude: {
      type: 'string',
      description: 'Comma-separated memory file names to leave out (applied before the digest)',
    },
    'exclude-from': {
      type: 'string',
      description: 'File listing memory file names to leave out, one per line (# comments)',
    },
  },
  async run({ args }) {
    const output = { command: 'memory-import-lessons', operation: 'memory.import-lessons' };
    const exclude = [
      ...(typeof args.exclude === 'string' ? args.exclude.split(',') : []),
      ...(typeof args['exclude-from'] === 'string'
        ? readFileSync(args['exclude-from'], 'utf-8').split('\n')
        : []),
    ]
      .map((line) => line.replace(/#.*$/, '').trim())
      .filter((line) => line.length > 0);
    const expectDigest =
      typeof args['expect-digest'] === 'string' ? args['expect-digest'] : undefined;
    if (!args.apply && expectDigest !== undefined) {
      cliError('--expect-digest only applies with --apply', 6, { name: 'E_INVALID_INPUT' });
      return;
    }
    const root = getProjectRoot();
    const lessons = await import('@cleocode/core/memory/lessons-import');
    const sourceDir =
      typeof args.from === 'string' ? args.from : lessons.defaultLessonImportDir(root);
    try {
      if (!args.apply) {
        const plan = lessons.planLessonImport(sourceDir, { exclude });
        cliOutput(
          {
            dryRun: true,
            sourceDir: plan.sourceDir,
            digest: plan.digest,
            excluded: exclude,
            lessons: plan.candidates.length,
            globalLessons: plan.candidates.filter((c) => c.scope === 'global').length,
            projectLessons: plan.candidates.filter((c) => c.scope === 'project').length,
            skipped: plan.skipped.length,
            candidates: plan.candidates.map(({ text: _text, ...rest }) => rest),
            skippedFiles: plan.skipped,
          },
          output,
        );
        return;
      }
      if (expectDigest === undefined) {
        cliError('--apply needs --expect-digest from the approved dry run', 6, {
          name: 'E_INVALID_INPUT',
        });
        return;
      }
      const now = new Date();
      const receiptPath = lessons.defaultLessonImportReceiptPath(root, now.toISOString());
      const receipt = await lessons.applyLessonImport(root, sourceDir, expectDigest, receiptPath, {
        exclude,
        now,
      });
      cliOutput(
        {
          receipt: receiptPath,
          digest: receipt.digest,
          stored: receipt.written.filter((w) => w.stored).length,
          alreadyPresent: receipt.written.filter((w) => !w.stored).length,
          written: receipt.written,
        },
        output,
      );
    } catch (err) {
      const code = err instanceof lessons.LessonImportError ? err.code : 'E_LESSON_IMPORT';
      cliError(err instanceof Error ? err.message : String(err), 6, { name: code });
    }
  },
});

/** cleo memory dedup-scan — scan brain.db for potential duplicate entries (T745) */
/**
 * `cleo memory prune-stubs` — remove content-free observation stubs (T12073).
 *
 * Dry-run by default; `--apply` reversibly quarantines confirmed stubs. See
 * `packages/core/src/memory/brain-stub-prune.ts` for the rules and the
 * measurements that motivate them.
 */
const pruneStubsCommand = defineCommand({
  meta: {
    name: 'prune-stubs',
    description:
      'Report (and with --apply, quarantine) content-free BRAIN observation stubs — ' +
      'auto-hook task-start/complete records and the "status: undefined" artefact of T12071. ' +
      'These are short enough that BM25 length-normalisation ranks them ABOVE substantive ' +
      'memories, so they actively degrade recall. Dry-run by default.',
  },
  args: {
    apply: {
      type: 'boolean',
      description: 'Quarantine matched rows and return a recovery receipt (default: report only)',
    },
  },
  async run({ args }) {
    const root = getProjectRoot();
    await getBrainDb(root);
    const { getBrainNativeDb } = await import('@cleocode/core/internal' as string);
    const nativeDb = getBrainNativeDb();
    if (!nativeDb) {
      cliError('BRAIN database is not open');
      return;
    }
    const { pruneObservationStubs } = await import('@cleocode/core/internal' as string);
    const result = pruneObservationStubs(nativeDb, Boolean(args.apply));
    cliOutput(result, { command: 'memory prune-stubs', operation: 'memory.prune-stubs' });
  },
});

/**
 * `cleo memory prune-traits` — remove operation-receipt user-profile traits (T12543).
 *
 * Dry-run by default. `--apply` writes a backup of every matched row BEFORE
 * deleting, and returns a receipt whose `restoreCommand` reverses it. See
 * `packages/core/src/nexus/user-profile-hygiene.ts` for the rules.
 */
const pruneTraitsCommand = defineCommand({
  meta: {
    name: 'prune-traits',
    description:
      'Report (and with --apply, remove) user-profile traits that are operation receipts or ' +
      'status lines ("Operation succeeded in domain \'check\'", "gate set to true for T123"). ' +
      '--envelope-derived also matches every legacy dialectic trait with no project stamp: ' +
      'those were minted from operation envelopes. Apply backs rows up first; ' +
      '--restore <backup> reverses it. Dry-run by default.',
  },
  args: {
    apply: {
      type: 'boolean',
      description: 'Back up, then delete matched rows and return a receipt (default: report only)',
    },
    'envelope-derived': {
      type: 'boolean',
      description: 'Also match legacy dialectic:* traits with no project stamp',
    },
    restore: {
      type: 'string',
      description: 'Re-insert the rows from a prune-traits backup file (never overwrites)',
    },
    sha256: {
      type: 'string',
      description: 'With --restore: the receipt backupSha256; a mismatching backup is refused',
    },
  },
  async run({ args }) {
    const core = await import('@cleocode/core/internal' as string);
    const nexusDb = await core.getNexusDb(getProjectRoot());
    const result = args.restore
      ? await core.restorePrunedTraits(
          nexusDb,
          String(args.restore),
          args.sha256 ? String(args.sha256) : undefined,
        )
      : await core.pruneReceiptTraits(nexusDb, {
          apply: Boolean(args.apply),
          includeEnvelopeDerived: Boolean(args['envelope-derived']),
        });
    cliOutput(result, { command: 'memory prune-traits', operation: 'memory.prune-traits' });
  },
});

/**
 * `cleo memory set-trait-scope <key> <project|user>` — mark a user-profile
 * trait user-global (visible in every project's prompts) or project-only
 * (T12543). The only path that changes a trait's scope; automated writes can
 * never demote a `user` trait.
 */
const setTraitScopeCommand = defineCommand({
  meta: {
    name: 'set-trait-scope',
    description:
      'Set a user-profile trait scope: "user" = user-global, injected into every project\'s ' +
      'agent prompts; "project" = only the project it was derived in.',
  },
  args: {
    key: { type: 'positional', description: 'Trait key', required: true },
    scope: { type: 'positional', description: 'project | user', required: true },
  },
  async run({ args }) {
    const scope = String(args.scope);
    if (scope !== 'project' && scope !== 'user') {
      cliError(`scope must be "project" or "user", got "${scope}"`, 'E_VALIDATION', {
        name: 'E_VALIDATION',
      });
      return;
    }
    const core = await import('@cleocode/core/internal' as string);
    const nexusDb = await core.getNexusDb(getProjectRoot());
    const previous = await core.setUserProfileTraitScope(nexusDb, String(args.key), scope);
    if (previous === null) {
      cliError(`No user-profile trait "${args.key}"`, 'E_NOT_FOUND', { name: 'E_NOT_FOUND' });
      return;
    }
    cliOutput(
      { traitKey: args.key, previousScope: previous, scope },
      { command: 'memory set-trait-scope', operation: 'memory.set-trait-scope' },
    );
  },
});

const dedupScanCommand = defineCommand({
  meta: {
    name: 'dedup-scan',
    description:
      'Scan brain.db for potential duplicate entries by content-hash and keyword similarity. ' +
      'Reports duplicates per table without modifying any data. ' +
      'Use --apply to merge confirmed duplicates via the consolidation pipeline.',
  },
  args: {
    apply: {
      type: 'boolean',
      description:
        'DESTRUCTIVE: run the full consolidation pipeline (cleo memory consolidate --apply) ' +
        'to merge duplicates; it also evicts and hard-deletes memory rows. Without --apply ' +
        'the scan only reports and writes nothing.',
    },
  },
  async run({ args }) {
    const root = getProjectRoot();

    try {
      // Initialise brain.db connection before scanning
      await getBrainDb(root);
      const { totalDuplicateRows, groups } = await scanDuplicateEntries();

      // Optionally merge duplicates via the consolidation pipeline
      if (args.apply) {
        const result = await runLockedConsolidation(root, null, 'session_end');
        cliOutput(
          {
            totalDuplicateRows,
            groups,
            applied: true,
            consolidation: { deduplicated: result.deduplicated },
          },
          { command: 'memory-dedup-scan', operation: 'memory.dedup-scan' },
        );
      } else {
        cliOutput(
          { totalDuplicateRows, groups, applied: false },
          { command: 'memory-dedup-scan', operation: 'memory.dedup-scan' },
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(`Dedup scan failed: ${message}`, 'E_INTERNAL', { name: 'E_INTERNAL' });
      process.exit(1);
    }
  },
});

/** cleo memory import — migrate MEMORY.md files to brain.db (T629 provider-agnostic) */
const importCommand = defineCommand({
  meta: {
    name: 'import',
    description:
      'Import memory files from a provider-specific directory (e.g. ~/.claude/projects/*/memory/) into brain.db. ' +
      'Enables provider-agnostic memory via CLEO CLI instead of Claude Code MEMORY.md.',
  },
  args: {
    from: {
      type: 'string',
      description:
        'Source directory containing *.md memory files ' +
        '(default: ~/.claude/projects/-mnt-projects-cleocode/memory)',
    },
    'dry-run': {
      type: 'boolean',
      description: 'Print what would be imported without writing to brain.db',
    },
  },
  async run({ args }) {
    const sourceDir = args.from as string | undefined;
    const isDryRun = !!args['dry-run'];
    const projectRoot = getProjectRoot();

    try {
      const { withoutCallerSession } = await import('@cleocode/core/memory/origin-links');
      // Imported files were written earlier, elsewhere: credit no session with them (T16078).
      const result = await withoutCallerSession(() =>
        importMemoryFiles({
          sourceDir,
          dryRun: isDryRun,
          projectRoot,
          cleoDirName: CLEO_DIR_NAME,
          hasheFileName: MIGRATE_MEMORY_HASHES_JSON,
          // dispatchRaw: one failing (or duplicate) entry must not print an
          // envelope or exit the whole import (T13949).
          dispatch: dispatchRaw,
        }),
      );

      cliOutput(
        {
          total: result.total,
          imported: result.imported,
          skipped: result.skipped,
          errors: result.errors,
          dryRun: isDryRun,
          importedEntries: result.importedEntries,
          skippedEntries: result.skippedEntries,
          errorEntries: result.errorEntries,
        },
        { command: 'memory-import', operation: 'memory.import' },
      );

      if (result.errors > 0) process.exit(1);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(message, 'E_NOT_FOUND', { name: 'E_NOT_FOUND' });
      process.exit(1);
    }
  },
});

/**
 * cleo memory doctor — read-only brain noise detector (T1262 E1-parallel).
 *
 * Scans `.cleo/brain.db` for known noise patterns without modifying any data.
 * Pass `--assert-clean` to exit non-zero when noise is detected (M7 gate).
 */
const doctorCommand = defineCommand({
  meta: {
    name: 'doctor',
    description:
      'Read-only brain noise scan: detects duplicate-content, missing-type, missing-provenance, ' +
      'orphan-edge, low-confidence, and stale-unverified patterns. ' +
      'Use --assert-clean as the M7 entry gate before enabling Sentient v1 (`cleo sentient propose enable`).',
  },
  args: {
    'assert-clean': {
      type: 'boolean',
      description: 'Exit non-zero when any noise patterns are detected (M7 gate for Sentient v1)',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }: { args: { 'assert-clean'?: boolean; json?: boolean } }) {
    await dispatchFromCli(
      'query',
      'memory',
      'doctor',
      { 'assert-clean': args['assert-clean'] },
      { command: 'memory-doctor', operation: 'memory.doctor' },
    );
  },
});

/**
 * cleo memory llm-status — report LLM backend resolution status (T791).
 *
 * Shows which source resolved the Anthropic API key and extraction readiness.
 */
const llmStatusCommand = defineCommand({
  meta: {
    name: 'llm-status',
    description:
      'Report LLM backend resolution status and extraction readiness. ' +
      'Shows which source resolved the Anthropic API key (env/config/oauth/none), ' +
      'whether LLM extraction is enabled, and when extraction last ran.',
  },
  args: {
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run() {
    await dispatchFromCli(
      'query',
      'memory',
      'llm-status',
      {},
      { command: 'memory-llm-status', operation: 'memory.llm-status' },
    );
  },
});

/** cleo memory verify — promote a brain memory entry to verified=true (T792) */
const verifyCommand = defineCommand({
  meta: {
    name: 'verify',
    description:
      'Promote a brain memory entry to verified=true. ' +
      'Requires caller identity of cleo-prime or owner. ' +
      'Flips the verified flag in brain_observations (or typed table), ' +
      'enabling long-tier promotion and ground-truth retrieval weighting.',
  },
  args: {
    id: {
      type: 'positional',
      description: 'Brain entry ID to verify',
      required: true,
    },
    agent: {
      type: 'string',
      description:
        "Caller identity ('cleo-prime' or 'owner'). " +
        'Omit when calling from the owner terminal (no identity required).',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'memory',
      'verify',
      {
        id: args.id,
        ...(args.agent !== undefined && { agent: args.agent }),
      },
      { command: 'memory-verify', operation: 'memory.verify' },
    );
  },
});

/** cleo memory pending-verify — list unverified but highly cited entries (T792) */
const pendingVerifyCommand = defineCommand({
  meta: {
    name: 'pending-verify',
    description:
      'List brain memory entries that are unverified (verified=false) but highly cited ' +
      '(citation_count >= threshold). These are strong candidates for manual verification ' +
      "via 'cleo memory verify <id>'.",
  },
  args: {
    'min-citations': {
      type: 'string',
      description: 'Minimum citation count threshold (default: 5)',
    },
    limit: {
      type: 'string',
      description: 'Maximum entries to return (default: 50)',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'memory',
      'pending-verify',
      {
        ...(args['min-citations'] !== undefined && {
          minCitations: parseInt(args['min-citations'], 10),
        }),
        ...(args.limit !== undefined && { limit: parseInt(args.limit, 10) }),
      },
      { command: 'memory-pending-verify', operation: 'memory.pending-verify' },
    );
  },
});

// ---------------------------------------------------------------------------
// T744 — cleo memory tier <stats|promote|demote>
// Provides tier observability and manual override for the 3-tier memory model.
// ---------------------------------------------------------------------------

/** cleo memory tier stats — tier distribution + countdown to next long-tier promotions */
const tierStatsCommand = defineCommand({
  meta: {
    name: 'stats',
    description:
      'Show tier distribution across all brain tables + countdown to next long-tier promotions (top-10)',
  },
  args: {},
  async run() {
    const root = getProjectRoot();

    try {
      // Ensure brain.db is open before querying via the public API
      await getBrainDb(root);
      const result = await getTierStats(root);

      // Map public-api shape to the existing CLI output shape for compatibility
      const distribution: Record<string, Record<string, number>> = {};
      for (const t of result.tables) {
        distribution[t.table] = { short: t.short, medium: t.medium, long: t.long };
      }

      // getTierStats returns top-5; extend to top-10 if available (slice harmlessly)
      const top10 = result.upcomingLongPromotions.slice(0, 10);

      cliOutput(
        { distribution, upcomingLongPromotions: top10 },
        { command: 'memory-tier-stats', operation: 'memory.tier.stats' },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      cliError(`Tier stats failed: ${message}`, 'E_INTERNAL', { name: 'E_INTERNAL' });
      process.exit(1);
    }
  },
});

/** cleo memory tier promote — manually promote a memory entry to a higher tier */
const tierPromoteCommand = defineCommand({
  meta: {
    name: 'promote',
    description: 'Manually promote a memory entry to a higher tier (bypasses age gate)',
  },
  args: {
    id: {
      type: 'positional',
      description: 'Brain entry ID',
      required: true,
    },
    to: {
      type: 'string',
      description: 'Target tier: medium or long',
      required: true,
    },
    reason: {
      type: 'string',
      description: 'Reason for manual promotion (required)',
      required: true,
    },
  },
  async run({ args }) {
    const root = getProjectRoot();
    const targetTier = args.to;
    const reason = args.reason;

    const validTiers = ['medium', 'long'];
    if (!validTiers.includes(targetTier)) {
      cliError(
        `Invalid target tier: ${targetTier}. Must be one of: ${validTiers.join(', ')}`,
        'E_VALIDATION',
        { name: 'E_VALIDATION' },
      );
      process.exit(1);
      return;
    }

    try {
      await getBrainDb(root);
      const result = await setEntryTier(args.id, targetTier, 'promote');
      cliOutput(
        {
          id: result.id,
          table: result.table,
          fromTier: result.fromTier,
          toTier: result.toTier,
          reason,
          promotedAt: result.updatedAt,
        },
        { command: 'memory-tier-promote', operation: 'memory.tier.promote' },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isValidation =
        message.includes('already at tier') ||
        message.includes('Cannot promote') ||
        message.includes('not found');
      if (isValidation) {
        cliError(message, 'E_VALIDATION', { name: 'E_VALIDATION' });
      } else {
        cliError(`Tier promote failed: ${message}`, 'E_INTERNAL', { name: 'E_INTERNAL' });
      }
      process.exit(1);
    }
  },
});

/** cleo memory tier demote — manually demote a memory entry to a lower tier */
const tierDemoteCommand = defineCommand({
  meta: {
    name: 'demote',
    description: 'Manually demote a memory entry to a lower tier',
  },
  args: {
    id: {
      type: 'positional',
      description: 'Brain entry ID',
      required: true,
    },
    to: {
      type: 'string',
      description: 'Target tier: short or medium',
      required: true,
    },
    reason: {
      type: 'string',
      description: 'Reason for manual demotion (required)',
      required: true,
    },
    force: {
      type: 'boolean',
      description: 'Required when demoting from long tier',
    },
  },
  async run({ args }) {
    const root = getProjectRoot();
    const targetTier = args.to;
    const reason = args.reason;

    const validTiers = ['short', 'medium'];
    if (!validTiers.includes(targetTier)) {
      cliError(
        `Invalid target tier for demotion: ${targetTier}. Must be one of: ${validTiers.join(', ')}`,
        'E_VALIDATION',
        { name: 'E_VALIDATION' },
      );
      process.exit(1);
      return;
    }

    try {
      await getBrainDb(root);
      // The long-tier permanence guard is enforced by setEntryTier when force=false.
      const result = await setEntryTier(args.id, targetTier, 'demote', { force: !!args.force });
      cliOutput(
        {
          id: result.id,
          table: result.table,
          fromTier: result.fromTier,
          toTier: result.toTier,
          reason,
          demotedAt: result.updatedAt,
        },
        { command: 'memory-tier-demote', operation: 'memory.tier.demote' },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isValidation =
        message.includes('already at tier') ||
        message.includes('Cannot demote') ||
        message.includes('not found') ||
        message.includes('long tier') ||
        message.includes('Long-tier');
      if (isValidation) {
        cliError(message, 'E_VALIDATION', { name: 'E_VALIDATION' });
      } else {
        cliError(`Tier demote failed: ${message}`, 'E_INTERNAL', { name: 'E_INTERNAL' });
      }
      process.exit(1);
    }
  },
});

// ---------------------------------------------------------------------------
// T1013 — new memory subcommands (T1003 backfill, T1004 precompact-flush,
// T1006 digest / recent / diary / watch)
// ---------------------------------------------------------------------------

/**
 * Factory helper that wraps a `dispatchFromCli` call in a minimal citty
 * subcommand shell. Extracted to eliminate copy-paste across the new
 * memory subcommands (T1003/T1004/T1006) per AGENTS.md DRY rules.
 *
 * The returned `CommandDef` always accepts a shared `--json` flag; all
 * other args must be supplied by the caller. The `paramBuilder` maps the
 * parsed citty args into the dispatch payload.
 *
 * @param opts - Subcommand metadata + dispatch wiring.
 * @returns A citty `CommandDef` ready to drop into `subCommands: { ... }`.
 *
 * @internal
 */
function makeMemorySubcommand(opts: {
  /** Subcommand name (e.g. 'digest', 'precompact-flush'). */
  name: string;
  /** One-line description surfaced in `--help`. */
  description: string;
  /** citty-shaped args record (positional + flags). A `json` bool flag is merged automatically. */
  args: Record<string, import('citty').ArgDef>;
  /** 'query' (read-only) or 'mutate' (side-effecting) gateway. */
  gateway: 'query' | 'mutate';
  /** Dispatch operation under the `memory` domain (e.g. 'digest', 'backfill.run'). */
  operation: string;
  /** Output render options — command + fully-qualified operation label. */
  output: { command: string; operation: string };
  /** Build the dispatch params from the parsed citty args. */
  paramBuilder: (args: Record<string, unknown>) => Record<string, unknown>;
}): import('citty').CommandDef {
  // Merge in a shared --json flag so every subcommand supports JSON output
  // without duplicating the boilerplate arg at every definition site.
  const mergedArgs: Record<string, import('citty').ArgDef> = {
    ...opts.args,
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  };

  return defineCommand({
    meta: { name: opts.name, description: opts.description },
    args: mergedArgs,
    async run({ args }) {
      const params = opts.paramBuilder(args as Record<string, unknown>);
      await dispatchFromCli(opts.gateway, 'memory', opts.operation, params, opts.output);
    },
  });
}

/**
 * cleo memory precompact-flush — T1004.
 *
 * Thin wrapper around `precompactFlush()`.
 */
const precompactFlushCommand = makeMemorySubcommand({
  name: 'precompact-flush',
  description:
    'Flush in-flight observations to brain.db and checkpoint the SQLite WAL before context compaction (T1004).',
  args: {},
  gateway: 'mutate',
  operation: 'precompact-flush',
  output: { command: 'memory-precompact-flush', operation: 'memory.precompact-flush' },
  paramBuilder: () => ({}),
});

/**
 * cleo memory backfill run — T1003.
 *
 * Stage a new brain-graph backfill run. Rows are written to a staging
 * manifest pending approval via `cleo memory backfill approve <runId>`.
 */
const backfillRunCommand = makeMemorySubcommand({
  name: 'run',
  description:
    'Stage a brain-graph backfill run (pending approval). Pass --source to tag the run with a human-readable descriptor.',
  args: {
    source: {
      type: 'string',
      description:
        'Human-readable descriptor for the backfill source (file path, session ID, etc).',
    },
    kind: {
      type: 'string',
      description: "Backfill kind (default: 'graph-backfill').",
    },
    'node-ids': {
      type: 'string',
      description:
        'Comma-separated exact qualified graph node IDs to stage; every ID must be eligible and missing.',
    },
    'target-table': {
      type: 'string',
      description: "Target table (default: 'brain_page_nodes').",
    },
  },
  gateway: 'mutate',
  operation: 'backfill.run',
  output: { command: 'memory-backfill-run', operation: 'memory.backfill.run' },
  paramBuilder: (args) => ({
    ...(args['node-ids'] !== undefined && {
      nodeIds: String(args['node-ids'])
        .split(',')
        .map((id) => id.trim()),
    }),
    ...(args['source'] !== undefined && { source: args['source'] as string }),
    ...(args['kind'] !== undefined && { kind: args['kind'] as string }),
    ...(args['target-table'] !== undefined && { targetTable: args['target-table'] as string }),
  }),
});

/**
 * cleo memory backfill approve <runId> — T1003.
 *
 * Promote a staged backfill run to committed state. Idempotent: a run that
 * has already been approved returns `alreadySettled: true` without error.
 */
const backfillApproveCommand = makeMemorySubcommand({
  name: 'approve',
  description:
    'Approve a staged backfill run (commits rows to brain_page_nodes). Idempotent — re-approval returns alreadySettled=true.',
  args: {
    runId: {
      type: 'positional',
      description: 'Backfill run ID to approve',
      required: true,
    },
    'approved-by': {
      type: 'string',
      description: "Identity of the approver (default: 'cli').",
    },
  },
  gateway: 'mutate',
  operation: 'backfill.approve',
  output: { command: 'memory-backfill-approve', operation: 'memory.backfill.approve' },
  paramBuilder: (args) => ({
    runId: args['runId'] as string,
    ...(args['approved-by'] !== undefined && { approvedBy: args['approved-by'] as string }),
  }),
});

/**
 * cleo memory backfill rollback <runId> — T1003.
 *
 * Roll back a previously-staged or committed backfill run. Staged rows are
 * dropped in-place; committed rows are deleted from the live graph tables.
 */
const backfillRollbackCommand = makeMemorySubcommand({
  name: 'rollback',
  description:
    'Rollback a staged or committed backfill run. Removes any rows written to brain_page_nodes.',
  args: {
    runId: {
      type: 'positional',
      description: 'Backfill run ID to rollback',
      required: true,
    },
  },
  gateway: 'mutate',
  operation: 'backfill.rollback',
  output: { command: 'memory-backfill-rollback', operation: 'memory.backfill.rollback' },
  paramBuilder: (args) => ({
    runId: args['runId'] as string,
  }),
});

/**
 * cleo memory backfill — group command hosting run / approve / rollback (T1003).
 */
const backfillCommand = defineCommand({
  meta: {
    name: 'backfill',
    description: 'Staged brain-graph backfill operations: run, approve, rollback (T1003).',
  },
  subCommands: {
    run: backfillRunCommand,
    approve: backfillApproveCommand,
    rollback: backfillRollbackCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});

/**
 * cleo memory digest — T1006.
 *
 * Summarized top-N observations as a session-briefing digest. Wraps the
 * `memory.digest` dispatch operation which sorts by citation_count +
 * quality_score DESC.
 */
/**
 * cleo memory digest — T1006.
 *
 * Summarized top-N observations as a session-briefing digest. Wraps the
 * `memory.digest` dispatch operation which sorts by citation_count +
 * quality_score DESC.
 *
 * When `--hygiene` is passed, aggregates only the latest hygiene observations
 * (tagged 'hygiene:*') emitted by the sentient background loop (T1636).
 */
const digestCommand = defineCommand({
  meta: {
    name: 'digest',
    description:
      'Summarized top-N brain observations for session briefing (T1006). ' +
      'Pass --hygiene to show latest hygiene scan results from the sentient background loop (T1636).',
  },
  args: {
    limit: {
      type: 'string',
      description: 'Maximum number of observations to include (default: 10).',
    },
    hygiene: {
      type: 'boolean',
      description:
        'Show only hygiene observations (hygiene:orphan, hygiene:top-level-orphan, ' +
        'hygiene:content-defect, hygiene:premature-close-leak) from the sentient background loop (T1636).',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({ args }) {
    if (args.hygiene) {
      // Hygiene digest: search brain.db for observations tagged 'hygiene:' and
      // render a concise summary. The sentient loop emits these with titles
      // prefixed 'hygiene:*', so a targeted find on 'hygiene:' surfaces them.
      await dispatchFromCli(
        'query',
        'memory',
        'find',
        {
          query: 'hygiene:',
          limit: args.limit !== undefined ? parseInt(args.limit, 10) : 20,
        },
        { command: 'memory-hygiene-digest', operation: 'memory.find' },
      );
    } else {
      await dispatchFromCli(
        'query',
        'memory',
        'digest',
        {
          ...(args['limit'] !== undefined && { limit: parseInt(args['limit'], 10) }),
        },
        { command: 'memory-digest', operation: 'memory.digest' },
      );
    }
  },
});

/**
 * cleo memory recent — T1006.
 *
 * Tail recent observations with optional type / session / tier filters.
 * Supports a compact `since` syntax (`24h`, `7d`, `30m`, or ISO timestamp).
 */
const recentCommand = makeMemorySubcommand({
  name: 'recent',
  description:
    'Tail recent brain observations with optional filters (T1006). --since accepts 30m / 24h / 7d or an ISO timestamp.',
  args: {
    limit: {
      type: 'string',
      description: 'Maximum number of observations to return (default: 20).',
    },
    type: {
      type: 'string',
      description:
        'Filter by observation type (discovery, decision, bugfix, refactor, feature, change, diary, session-summary).',
    },
    since: {
      type: 'string',
      description: 'Duration (e.g. 24h, 7d, 30m) or ISO timestamp lower bound.',
    },
    session: {
      type: 'string',
      description: 'Filter by source session ID.',
    },
    tier: {
      type: 'string',
      description: "Filter by memory tier ('short', 'medium', 'long').",
    },
  },
  gateway: 'query',
  operation: 'recent',
  output: { command: 'memory-recent', operation: 'memory.recent' },
  paramBuilder: (args) => ({
    ...(args['limit'] !== undefined && { limit: parseInt(args['limit'] as string, 10) }),
    ...(args['type'] !== undefined && { type: args['type'] as string }),
    ...(args['since'] !== undefined && { since: args['since'] as string }),
    ...(args['session'] !== undefined && { session: args['session'] as string }),
    ...(args['tier'] !== undefined && { tier: args['tier'] as string }),
  }),
});

/**
 * cleo memory diary read — T1006.
 *
 * Read recent diary-typed observations. Requires the `diary` enum value
 * shipped by T1005 (already in main).
 */
const diaryReadCommand = makeMemorySubcommand({
  name: 'read',
  description: 'Read recent diary-typed observations (T1006).',
  args: {
    limit: {
      type: 'string',
      description: 'Maximum number of diary entries to return (default: 20).',
    },
  },
  gateway: 'query',
  operation: 'diary',
  output: { command: 'memory-diary-read', operation: 'memory.diary' },
  paramBuilder: (args) => ({
    ...(args['limit'] !== undefined && { limit: parseInt(args['limit'] as string, 10) }),
  }),
});

/**
 * cleo memory diary write <text> — T1006.
 *
 * Write a diary-typed observation (thin wrapper around `memory.diary.write`
 * which delegates to `memoryObserve` with `type: 'diary'`).
 */
const diaryWriteCommand = makeMemorySubcommand({
  name: 'write',
  description: 'Write a diary-typed observation to brain.db (T1006).',
  args: {
    text: {
      type: 'positional',
      description: 'Diary entry text',
      required: true,
    },
    title: {
      type: 'string',
      description: 'Optional diary entry title (defaults to first 120 chars of text).',
    },
    agent: {
      type: 'string',
      description: 'Optional agent provenance (e.g. cleo-prime, historian).',
    },
  },
  gateway: 'mutate',
  operation: 'diary.write',
  output: { command: 'memory-diary-write', operation: 'memory.diary.write' },
  paramBuilder: (args) => ({
    text: args['text'] as string,
    ...(args['title'] !== undefined && { title: args['title'] as string }),
    ...(args['agent'] !== undefined && { agent: args['agent'] as string }),
  }),
});

/**
 * cleo memory lessons — T13949 (D11181).
 *
 * The curated lessons index: current `lesson` observations (one-line rule plus
 * why), newest first, superseded lessons hidden. Reads the project brain, the
 * global main brain, or both.
 */
const lessonsCommand = makeMemorySubcommand({
  name: 'lessons',
  description:
    'List current lessons newest first. Save project rules with cleo memory observe "<why>" --type lesson --scope project --title "<rule>". Lessons default to global.',
  args: {
    scope: {
      type: 'string',
      description: 'Store to read: project, global (the main brain) or all (default)',
    },
    limit: {
      type: 'string',
      description: 'Maximum number of lessons to return (default: 50).',
    },
  },
  gateway: 'query',
  operation: 'lessons',
  output: { command: 'memory-lessons', operation: 'memory.lessons' },
  paramBuilder: (args) => ({
    ...(args['scope'] !== undefined && { scope: args['scope'] as string }),
    ...(args['limit'] !== undefined && { limit: parseInt(args['limit'] as string, 10) }),
  }),
});

const lessonScopeArg = {
  type: 'string',
  description: 'Store holding the lesson: project or global (found by id when omitted)',
} as const;

/** cleo memory lesson-replace — store a corrected lesson and retire the old one (T15658). */
const lessonReplaceCommand = makeMemorySubcommand({
  name: 'lesson-replace',
  description:
    'Replace a lesson with a corrected one: --title is the new one-line rule, the text is why. The old lesson is kept as history and no longer served.',
  args: {
    id: { type: 'positional', description: 'Current lesson ID (O-...)', required: true },
    text: { type: 'positional', description: 'Why the new rule applies', required: true },
    title: { type: 'string', description: 'The new one-line rule', required: true },
    scope: lessonScopeArg,
  },
  gateway: 'mutate',
  operation: 'lesson.replace',
  output: { command: 'memory-lesson-replace', operation: 'memory.lesson.replace' },
  paramBuilder: (args) => ({
    id: args['id'],
    text: args['text'],
    title: args['title'],
    ...(args['scope'] !== undefined && { scope: args['scope'] }),
  }),
});

/** cleo memory lesson-retire — stop serving a lesson that no longer applies (T15658). */
const lessonRetireCommand = makeMemorySubcommand({
  name: 'lesson-retire',
  description:
    'Retire a lesson that no longer applies and has no replacement. It is kept as history and no longer served.',
  args: {
    id: { type: 'positional', description: 'Current lesson ID (O-...)', required: true },
    reason: {
      type: 'string',
      description: 'Why it no longer applies; kept in the audit log',
      required: true,
    },
    scope: lessonScopeArg,
  },
  gateway: 'mutate',
  operation: 'lesson.retire',
  output: { command: 'memory-lesson-retire', operation: 'memory.lesson.retire' },
  paramBuilder: (args) => ({
    id: args['id'],
    reason: args['reason'],
    ...(args['scope'] !== undefined && { scope: args['scope'] }),
  }),
});

/**
 * cleo memory diary — group command hosting read / write subcommands (T1006).
 */
const diaryCommand = defineCommand({
  meta: {
    name: 'diary',
    description: 'Read or write diary-typed brain observations (T1006).',
  },
  subCommands: {
    read: diaryReadCommand,
    write: diaryWriteCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});

/**
 * cleo memory watch — T1006.
 *
 * Long-poll stream of recent brain writes. Without `--follow` the command
 * returns a single batch and exits. With `--follow`, it polls the
 * dispatch `memory.watch` operation using the returned cursor until
 * stdout closes or SIGINT. Each event is emitted as an SSE-style
 * `data: <json>\n\n` line so that downstream consumers can pipe into
 * EventSource-compatible clients.
 */
const watchCommand = defineCommand({
  meta: {
    name: 'watch',
    description:
      'Long-poll stream of recent brain writes. Use --follow to stream continuously as SSE-style events.',
  },
  args: {
    cursor: {
      type: 'string',
      description: 'Resume cursor (created_at lower bound) from a previous watch call.',
    },
    limit: {
      type: 'string',
      description: 'Maximum events per poll (default: 10).',
    },
    follow: {
      type: 'boolean',
      description: 'Stream continuously; polls every --interval ms until interrupted.',
    },
    interval: {
      type: 'string',
      description: 'Poll interval in milliseconds when --follow is set (default: 1000).',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON (non-follow mode only).',
    },
  },
  async run({ args }) {
    const buildParams = (cursor: string | undefined): Record<string, unknown> => ({
      ...(cursor !== undefined && { cursor }),
      ...(args.limit !== undefined && { limit: parseInt(args.limit as string, 10) }),
    });

    // Non-follow mode: single dispatch → normal LAFS output.
    if (!args.follow) {
      await dispatchFromCli(
        'query',
        'memory',
        'watch',
        buildParams(args.cursor as string | undefined),
        { command: 'memory-watch', operation: 'memory.watch' },
      );
      return;
    }

    // Follow mode: SSE-style stdout stream via AsyncIterable from core.
    const abortController = new AbortController();

    const onSignal = (): void => abortController.abort();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const stream = streamMemoryWatchEvents({
      cursor: args.cursor as string | undefined,
      limit: args.limit !== undefined ? parseInt(args.limit as string, 10) : undefined,
      intervalMs: args.interval !== undefined ? parseInt(args.interval as string, 10) : 1000,
      dispatchRaw,
      signal: abortController.signal,
    });

    for await (const item of stream) {
      if (item.kind === 'ping') {
        process.stdout.write(`event: ping\ndata: ${JSON.stringify({ ts: item.ts })}\n\n`); // stdout-discipline-allowed: SSE stream frame // stdout-write-allowed: SSE stream frame
      } else if (item.kind === 'events') {
        for (const event of item.events) {
          process.stdout.write(`event: observation\ndata: ${JSON.stringify(event)}\n\n`); // stdout-discipline-allowed: SSE stream frame // stdout-write-allowed: SSE stream frame
        }
      } else if (item.kind === 'error') {
        cliError(item.message, 1, { name: item.code }, { operation: 'memory.watch' });
        process.exit(1);
        return;
      } else if (item.kind === 'close') {
        process.stdout.write(`event: close\ndata: ${JSON.stringify({ ts: item.ts })}\n\n`); // stdout-discipline-allowed: SSE stream frame // stdout-write-allowed: SSE stream frame
      }
    }
  },
});

/** cleo memory tier — memory tier management (stats, promote, demote) (T744) */
const tierCommand = defineCommand({
  meta: { name: 'tier', description: 'Memory tier management: stats, promote, demote' },
  subCommands: {
    stats: tierStatsCommand,
    promote: tierPromoteCommand,
    demote: tierDemoteCommand,
  },
});

/**
 * cleo memory sweep — T1147 W7 BRAIN noise sweep (shadow-write envelope).
 *
 * `--dry-run`           Detect noise candidates without staging DB writes.
 * `--approve <runId>`   Apply a staged sweep to live tables (with killSwitch gate).
 * `--status`            List recent noise-sweep-2440 runs.
 * `--rollback <runId>`  Discard a staged run without applying changes.
 */
const sweepCommand = defineCommand({
  meta: {
    name: 'sweep',
    description:
      'T1147 W7 BRAIN noise sweep. --dry-run: detect noise candidates. ' +
      '--approve <runId>: apply to live tables. --status: list runs. ' +
      '--rollback <runId>: discard staged run.',
  },
  args: {
    'dry-run': {
      type: 'boolean',
      description: 'Detect noise candidates without staging DB writes.',
    },
    approve: {
      type: 'string',
      description: 'Run ID to approve and apply to live tables.',
    },
    status: {
      type: 'boolean',
      description: 'List recent noise-sweep-2440 runs.',
    },
    rollback: {
      type: 'string',
      description: 'Run ID to roll back without applying changes.',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
  },
  async run({
    args,
  }: {
    args: {
      'dry-run'?: boolean;
      approve?: string;
      status?: boolean;
      rollback?: string;
      json?: boolean;
    };
  }) {
    const gateway = args.approve || args.rollback ? 'mutate' : 'query';
    await dispatchFromCli(
      gateway,
      'memory',
      'sweep',
      {
        'dry-run': args['dry-run'],
        approve: args.approve,
        status: args.status,
        rollback: args.rollback,
      },
      { command: 'memory-sweep', operation: 'memory.sweep' },
    );
  },
});

// ---------------------------------------------------------------------------
// Root export
// ---------------------------------------------------------------------------

/**
 * Root memory command group — registers all BRAIN memory subcommands.
 *
 * Dispatches to `memory.*` registry operations.
 * For architectural decisions, prefer decision-store / decision-find over
 * ad-hoc markdown ledgers — BRAIN decisions carry full provenance (task linkage,
 * supersession chains, confirmation state, decided-by attribution).
 */
export const memoryCommand = defineCommand({
  meta: {
    name: 'memory',
    description:
      'BRAIN memory operations (patterns, learnings, decisions — use decision-store/-find for architectural decisions; usage-report for explicit application)',
  },
  subCommands: {
    store: storeCommand,
    find: findCommand,
    stats: statsCommand,
    observe: observeCommand,
    'usage-report': usageReportCommand,
    timeline: timelineCommand,
    fetch: fetchCommand,
    'decision-find': decisionFindCommand,
    'decision-get': decisionGetCommand,
    'decision-store': decisionStoreCommand,
    link: linkCommand,
    trace: traceCommand,
    related: relatedCommand,
    context: contextCommand,
    'graph-stats': graphStatsCommand,
    'graph-show': graphShowCommand,
    'graph-neighbors': graphNeighborsCommand,
    'graph-add': graphAddCommand,
    'graph-remove': graphRemoveCommand,
    'reason-why': reasonWhyCommand,
    'reason-similar': reasonSimilarCommand,
    'search-hybrid': searchHybridCommand,
    'code-links': codeLinksCommand,
    'code-auto-link': codeAutoLinkCommand,
    'code-memories-for-code': codeMemoriesForCodeCommand,
    'code-for-memory': codeForMemoryCommand,
    consolidate: consolidateCommand,
    dream: dreamCommand,
    reflect: reflectCommand,
    'dedup-scan': dedupScanCommand,
    'prune-stubs': pruneStubsCommand,
    lessons: lessonsCommand,
    'lesson-replace': lessonReplaceCommand,
    'lesson-retire': lessonRetireCommand,
    'quarantine-auto-rows': quarantineAutoRowsCommand,
    'supersede-rollback': supersedeRollbackCommand,
    'contradiction-rollback': contradictionRollbackCommand,
    'import-lessons': importLessonsCommand,
    'prune-traits': pruneTraitsCommand,
    'set-trait-scope': setTraitScopeCommand,
    import: importCommand,
    doctor: doctorCommand,
    'llm-status': llmStatusCommand,
    verify: verifyCommand,
    'pending-verify': pendingVerifyCommand,
    tier: tierCommand,
    // T1013 — new memory subcommands
    'precompact-flush': precompactFlushCommand,
    backfill: backfillCommand,
    digest: digestCommand,
    recent: recentCommand,
    diary: diaryCommand,
    watch: watchCommand,
    // T1147 W7 — BRAIN noise sweep
    sweep: sweepCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});
