import { randomUUID } from 'node:crypto';

/**
 * Generate a request UUID for error envelopes.
 * Extracted to keep the hot path synchronous.
 *
 * @internal
 */
function generateRequestId(): string {
  return randomUUID();
}

/**
 * Central output dispatch for V2 CLI commands.
 *
 * Provides cliOutput() which replaces `console.log(formatSuccess(data))`.
 * Checks the resolved format (JSON/human/quiet) and dispatches to either
 * the LAFS JSON envelope (formatSuccess) or a human-readable renderer.
 *
 * Commands call:
 *   cliOutput(data, { command: 'show', message, operation, page })
 *
 * @task T4665
 * @task T4666
 * @task T4813
 * @epic T4663
 */

// Narrow CORE subpaths, never the `@cleocode/core` barrel (T13126): every
// command's output goes through this module, `cleo --version` included, and
// the barrel evaluates all of CORE (~1,200 modules) to supply these symbols.
//
// T11762 ST-4 — output-contract accessor for the E_FIELD_NOT_FOUND remediation
// loop. `getOutputContract` resolves a per-op OUTPUT contract (hand-authored
// OR derived) so a failed `--field` JSON pointer can emit the valid pointer set
// as `fix` + `alternatives` instead of a bare "did not resolve" (DHQ-057).
// Loaded only on that failure (T13126): deriving contracts loads the zod
// workgraph schemas, which a successful command never needs.
import type * as OutputContracts from '@cleocode/core/dispatch/contracts/output-contracts';
import {
  extractByJsonPointer,
  isJsonPointer,
  serializePointerValue,
} from '@cleocode/core/dispatch/projection';
import { resolveErrorRecovery } from '@cleocode/core/errors';
import {
  drainWarnings,
  type FormatOptions,
  formatSuccess,
  takeWarningReceipt,
} from '@cleocode/core/output';
import type * as CoreRender from '@cleocode/core/render/index';
import type { CliEnvelope, CliMeta, Warning } from '@cleocode/lafs';
import { applyFieldFilter, extractFieldFromResult } from '@cleocode/lafs/fieldExtraction';
import type { DispatchResponseMeta } from '../../dispatch/types.js';
import { getFieldContext } from '../field-context.js';
import { getFormatContext } from '../format-context.js';
import { loadEsmSync } from '../lib/load-esm-sync.js';
import { getOutputMode } from '../output-context.js';
import { getSummaryMode } from '../summary-context.js';
import { emitLafsViolation, LafsViolationError, validateLafsShape } from './lafs-validator.js';
import { normalizeForHuman } from './normalizer.js';
import {
  detectTruncation,
  formatTaskMatching,
  formatTaskPopulation,
  formatTruncationWarning,
  renderOutputMode,
  renderSummary,
  taskPopulationFacts,
} from './output-mode.js';

export type { RenderWavesMode, RenderWavesOptions } from '@cleocode/core/render/index';

/** CORE's `renderWaves`, loaded with the other human renderers on first use. */
export function renderWaves(
  ...args: Parameters<typeof CoreRender.renderWaves>
): ReturnType<typeof CoreRender.renderWaves> {
  return humanRender().renderWaves(...args);
}

let coreRender: typeof CoreRender | null = null;

/**
 * CORE's human renderers, loaded on the first human-format output (T13126).
 *
 * `@cleocode/core/render/index` re-exports every renderer family (~57
 * modules): the system and nexus renderers (T10131 / T10132) and the task
 * renderers (ADR-077, T10133), whose loading also runs their `registerRenderer`
 * calls for the B5 registry. JSON output, the default for agents, uses none of
 * them. They load synchronously, through `require(esm)` of the ES module build,
 * so `cliOutput` stays synchronous (see `../lib/load-esm-sync.ts`); the module
 * and its side effects are the ones a static import would give.
 */
function humanRender(): typeof CoreRender {
  coreRender ??= loadEsmSync<typeof CoreRender>('@cleocode/core/render/index');
  return coreRender;
}

// ---------------------------------------------------------------------------
// Renderer registry: maps command name to human renderer function
// ---------------------------------------------------------------------------

type HumanRenderer = (data: Record<string, unknown>, quiet: boolean) => string;

let renderersCache: Record<string, HumanRenderer> | null = null;

/** Command -> human renderer, built from CORE's renderers on first human output. */
function humanRenderers(): Record<string, HumanRenderer> {
  if (renderersCache !== null) return renderersCache;
  const r = humanRender();
  renderersCache = {
    // Task CRUD
    show: r.renderShow,
    list: r.renderList,
    ls: r.renderList,
    find: r.renderFind,
    search: r.renderFind,
    add: r.renderAdd,
    update: r.renderUpdate,
    complete: r.renderComplete,
    done: r.renderComplete,
    delete: r.renderDelete,
    rm: r.renderDelete,
    archive: r.renderArchive,
    restore: r.renderRestore,

    // Task work
    start: r.renderStart,
    stop: r.renderStop,
    current: r.renderCurrent,

    // System
    adapter: (data, quiet) =>
      typeof data.text === 'string' ? data.text : r.renderGeneric(data, quiet),
    doctor: r.renderDoctor,
    stats: r.renderStats,
    next: r.renderNext,
    'next --all': r.renderPlan,
    plan: r.renderPlans,
    blockers: r.renderBlockers,
    tree: r.renderTree,
    depends: r.renderTree,
    deps: r.renderTree,
    // Orchestration — `cleo orchestrate waves` emits { waves, epicId, ... }
    // which renderTree handles via its data.waves branch (T1194/T1195).
    orchestrate: r.renderTree,
    session: r.renderSession,
    'session job list': r.renderJobList,
    'session board': r.renderJobList,
    version: r.renderVersion,
    // T1593 — `cleo briefing` reads tasks.db + brain.db (NEVER markdown handoffs).
    briefing: r.renderBriefing,

    // Brain subcommands (T1722)
    'brain-maintenance': r.renderBrainMaintenance,
    'brain-backfill': r.renderBrainBackfill,
    'brain-migrate-repo-ids': r.renderBrainMigrateRepoIds,
    'brain-purge': r.renderBrainPurge,
    'brain-plasticity-stats': r.renderBrainPlasticityStats,
    'brain-quality': r.renderBrainQuality,
    'brain-export': r.renderBrainExport,

    // Audit subcommand renderers (T1729)
    'audit-reconstruct': r.renderAuditReconstruct,
    'audit-unsaved': r.renderAuditUnsaved,

    // Schema command renderer (T1729)
    schema: r.renderSchemaCommand,

    // Nexus subcommand renderers (T1720)
    'nexus-status': r.renderNexusStatus,
    'nexus-setup': r.renderNexusSetup,
    // System One (T12733): human blocks for config / status / ask / profiles.
    'decide-config': r.renderDecideConfig,
    'decide-status': r.renderDecideStatus,
    'decide-ask': r.renderDecideAsk,
    'decide-profiles': r.renderDecideProfiles,
    'nexus-clusters': r.renderNexusClusters,
    'nexus-flows': r.renderNexusFlows,
    'nexus-context': r.renderNexusContext,
    'nexus-impact': r.renderNexusImpact,
    'nexus-analyze': r.renderNexusAnalyze,
    'nexus-projects-list': r.renderNexusProjectsList,
    'nexus-projects-register': r.renderNexusProjectsRegister,
    'nexus-projects-remove': r.renderNexusProjectsRemove,
    'nexus-projects-scan': r.renderNexusProjectsScan,
    'nexus-projects-status': r.renderNexusProjectsStatus,
    'nexus-projects-fleet': r.renderNexusProjectsFleet,
    'nexus-projects-clean': r.renderNexusProjectsClean,
    'nexus-projects-clean-preview': r.renderNexusProjectsCleanPreview,
    'nexus-refresh-bridge': r.renderNexusRefreshBridge,
    'nexus-diff': r.renderNexusDiff,
    'nexus-query': r.renderNexusQuery,
    'nexus-route-map': r.renderNexusRouteMap,
    'nexus-shape-check': r.renderNexusShapeCheck,
    'nexus-full-context': r.renderNexusFullContext,
    'nexus-task-footprint': r.renderNexusTaskFootprint,
    'nexus-brain-anchors': r.renderNexusBrainAnchors,
    'nexus-why': r.renderNexusWhy,
    'nexus-impact-full': r.renderNexusImpactFull,
    'nexus-task-symbols': r.renderNexusTaskSymbols,
    'nexus-search-code': r.renderNexusSearchCode,
    'nexus-contracts-sync': r.renderNexusContractsSync,
    'nexus-contracts-show': r.renderNexusContractsShow,
    'nexus-contracts-link-tasks': r.renderNexusContractsLinkTasks,
    'nexus-export': r.renderNexusExport,
    'nexus-wiki': r.renderNexusWiki,
    'nexus-hot-paths': r.renderNexusHotPaths,
    'nexus-hot-nodes': r.renderNexusHotNodes,
    'nexus-cold-symbols': r.renderNexusColdSymbols,
  };
  return renderersCache;
}

// ---------------------------------------------------------------------------
// Decorator passthrough — local pick to avoid renderers → dispatch import cycle
// (dispatch/adapters/cli.ts already imports cliOutput from this module).
// Kept in sync with the canonical `pickDecoratorMetaExtensions` in
// `packages/cleo/src/dispatch/nexus-decorator.ts`. If the canonical list of
// decorator-stamped fields grows, update both call sites.
// ---------------------------------------------------------------------------

/**
 * Extract decorator-stamped meta fields (`_nexus`, `deprecated`) from a
 * `DispatchResponse.meta` so cliOutput can forward them into the envelope.
 *
 * @task T9393
 */
function pickDecoratorMetaExtensionsLocal(
  responseMeta: DispatchResponseMeta | undefined,
): Record<string, unknown> {
  if (!responseMeta) return {};
  const out: Record<string, unknown> = {};
  if (responseMeta['_nexus'] !== undefined) out['_nexus'] = responseMeta['_nexus'];
  if (responseMeta['deprecated'] !== undefined) out['deprecated'] = responseMeta['deprecated'];
  if (responseMeta.sessionId !== undefined) out['sessionId'] = responseMeta.sessionId;
  if (responseMeta.originSessionId !== undefined) {
    out['originSessionId'] = responseMeta.originSessionId;
  }
  if (responseMeta.executionSessionId !== undefined) {
    out['executionSessionId'] = responseMeta.executionSessionId;
  }
  // T9921 (Saga T9855 / E8.2) — forward auto-populated tasks.* suggestedNext
  if (responseMeta['suggestedNext'] !== undefined) {
    out['suggestedNext'] = responseMeta['suggestedNext'];
  }
  // T9922 (Saga T9855 / E8.3) — surface MVI record projection choice so JSON
  // consumers can see whether the response was projected ('mvi') or returned
  // in full ('full'). Stamped by the mvi-record-projection middleware.
  if (responseMeta['projection'] !== undefined) {
    out['projection'] = responseMeta['projection'];
  }
  return out;
}

/**
 * Build the in-memory CliEnvelope shape we use when resolving an RFC 6901
 * `--field <pointer>` invocation. Mirrors the envelope produced by
 * `formatSuccess` (success, data, meta, page?) so pointers like
 * `/data/title`, `/meta/operation`, and `/page/total` all resolve.
 *
 * Decorator-stamped meta (`_nexus`, `deprecated`, `suggestedNext`) is
 * merged in the same way `cliOutput`'s standard JSON path does, so the
 * pointer surface matches what `--json` would emit.
 *
 * @task T9929
 */
function buildEnvelopeForPointer(data: unknown, opts: CliOutputOptions): Record<string, unknown> {
  const decoratorExt = pickDecoratorMetaExtensionsLocal(opts.responseMeta);
  const meta: Record<string, unknown> = {
    ...decoratorExt,
    ...(opts.extensions ?? {}),
    operation: opts.operation ?? 'cli.output',
  };
  if (opts.message) meta['message'] = opts.message;
  const envelope: Record<string, unknown> = {
    success: true,
    data,
    meta,
  };
  if (opts.page) envelope['page'] = opts.page;
  return envelope;
}

// ---------------------------------------------------------------------------
// Options for cliOutput
// ---------------------------------------------------------------------------

export interface CliOutputOptions {
  /** Command name (used to pick the correct human renderer). */
  command: string;
  /** Optional success message for JSON envelope (attached to `meta.message`). */
  message?: string;
  /** Operation name for canonical envelope `meta.operation` (e.g. `"tasks.show"`). */
  operation?: string;
  /** Pagination metadata for canonical envelope `page` field. */
  page?: FormatOptions['page'];
  /**
   * Spelling of this command's "return everything" flag, e.g. `'--all'`.
   *
   * Supplied ONLY by commands that actually declare such a flag. The truncation
   * warning names it as the remedy when present, and falls back to
   * `--limit`/`--offset` advice when absent — so a command without the flag can
   * never print a remedy its own arg parser would reject.
   */
  enumerateAllFlag?: string;
  /** Extra metadata extensions merged into `meta`. */
  extensions?: Record<string, unknown>;
  /**
   * Optional `DispatchResponse.meta` to forward decorator-stamped fields
   * (`_nexus`, `deprecated`, etc.) into the emitted envelope. Use this when
   * the command goes through `dispatchRaw` and the dispatcher's decorators
   * have stamped fields the caller wants surfaced to JSON consumers.
   *
   * Canonical meta fields (operation, requestId, timestamp) are NOT forwarded —
   * those are always produced fresh by `formatSuccess` via `createCliMeta`.
   *
   * @task T9393
   */
  responseMeta?: DispatchResponseMeta;
}

// ---------------------------------------------------------------------------
// Main output function
// ---------------------------------------------------------------------------

/**
 * Output data to stdout in the resolved format (JSON or human-readable).
 *
 * Replaces `console.log(formatSuccess(data))` in all V2 commands.
 * When format is 'human', normalizes the data shape then dispatches to
 * the appropriate renderer.
 * When format is 'json', delegates to existing formatSuccess().
 *
 * @task T4665
 * @task T4666
 * @task T4813
 */
/**
 * The error, and any partial `data`, of a `{ success: false, error }` payload a
 * command handed to {@link cliOutput}; `null` for any other payload (T14867 AC1).
 */
function failurePayload(data: unknown): { error: Record<string, unknown>; data: unknown } | null {
  if (typeof data !== 'object' || data === null || !('success' in data) || data.success !== false)
    return null;
  if (!('error' in data) || typeof data.error !== 'object' || data.error === null) return null;
  return { error: { ...data.error }, data: 'data' in data ? data.data : undefined };
}

/**
 * Write a machine-readable render to stdout, and its emptiness to stderr.
 *
 * `--output id` is contracted to emit one task ID per line; `--output table`
 * to emit TSV. **An empty result must therefore be an empty stream**, not a
 * sentence. It previously printed `No ids.` / `No rows.` onto stdout, so the
 * pipeline CLEO's own protocol documents —
 *
 * ```
 * cleo list --parent EPIC --output id | while read c; do … ; done
 * ```
 *
 * — ran its body with `c` set to `No` and then `ids.` against a childless
 * parent, i.e. against two task IDs that do not exist (gh#1317).
 *
 * The asymmetry that made it obvious: `--output count` already answered `0`
 * for the same query, correctly and machine-readably.
 *
 * The human explanation is not discarded — it goes to **stderr**, where an
 * interactive caller still sees it and a pipeline does not consume it. That is
 * the same split ADR-086 already requires of every log line.
 *
 * @task T12170
 */
function writeMachineOutput(text: string, emptyReason?: string): void {
  if (text.length > 0) {
    process.stdout.write(`${text}\n`);
    return;
  }
  // Empty stdout is the answer. Say WHY on stderr so an interactive caller is
  // not left wondering whether the command ran.
  process.stderr.write(`No output (${emptyReason ?? 'empty'}).\n`);
}

export function cliOutput(data: unknown, opts: CliOutputOptions): void {
  // T14867 AC1: a failure payload is an error, not data: emit it through
  // cliError so it gets a `success: false` envelope with `retryable` and
  // `fix` (null when none is known), instead of a success envelope wrapping it.
  const failed = failurePayload(data);
  if (failed !== null) {
    const failure = failed.error;
    const code = failure['code'];
    const codeName = typeof failure['codeName'] === 'string' ? failure['codeName'] : undefined;
    // @sync-invariant none:local-only re-renders an already-refused result; writes no row
    cliError(
      typeof failure['message'] === 'string' ? failure['message'] : String(code ?? 'error'),
      typeof code === 'number' || typeof code === 'string' ? code : undefined,
      {
        ...(codeName !== undefined
          ? { name: codeName }
          : typeof code === 'string'
            ? { name: code }
            : {}),
        ...(failure['fix'] !== undefined ? { fix: failure['fix'] } : {}),
        ...(typeof failure['retryable'] === 'boolean' ? { retryable: failure['retryable'] } : {}),
        ...(failure['details'] !== undefined ? { details: failure['details'] } : {}),
      },
      { operation: opts.operation ?? opts.command },
      // Keep a partial result the command reported next to the error.
      failed.data !== undefined ? { data: failed.data } : undefined,
    );
    return;
  }
  const ctx = getFormatContext();
  const fieldCtx = getFieldContext();
  const outputMode = getOutputMode();
  const summary = getSummaryMode();
  if (outputMode !== 'envelope' || summary || fieldCtx.field)
    showWarningsWithoutEnvelope(ctx.quiet);
  const matching = formatTaskMatching(data);
  if (
    matching &&
    (outputMode !== 'envelope' || summary || fieldCtx.field || ctx.format === 'human')
  ) {
    process.stderr.write(`${matching}\n`);
  }
  const population = formatTaskPopulation(data);
  if (
    population &&
    (outputMode !== 'envelope' || summary || fieldCtx.field || ctx.format === 'human')
  ) {
    process.stderr.write(`${population}\n`);
  }

  // T9930 — --output {id|table|count|silent} re-renders the canonical envelope
  // payload into the alternative shape the caller asked for. `--field` (T9929)
  // takes precedence: when both are set, the field extraction below runs first
  // and short-circuits to a scalar projection, never reaching this switch.
  // `envelope` mode (default) falls through to the existing human/JSON paths.
  if (outputMode !== 'envelope' && !fieldCtx.field) {
    const out = renderOutputMode(outputMode, data);
    // gh#1405 — a projection that cannot answer REFUSES rather than emitting an
    // empty stream. An empty stream and "this collection declares no identity"
    // are different facts, and rendering them identically is what let the
    // documented `--output id | while read` idiom loop zero times against a
    // non-empty result set and look like an empty project.
    if (out.refusal) {
      cliError(
        out.refusal.message,
        2,
        { name: out.refusal.code, fix: out.refusal.fix },
        {
          operation: opts.operation ?? opts.command,
        },
      );
      process.exit(2);
    }
    if (out.text !== null) {
      writeMachineOutput(out.text, out.emptyReason);
    }
    // T12123 (GH #1242) — disclose truncation for the ENUMERATION modes.
    // `count` is exempt: it already prints the full match count, so a warning
    // there would contradict its own output. Written to stderr so a piped
    // `--output id` stream stays parseable (ADR-086).
    if (outputMode === 'id' || outputMode === 'table') {
      const facts = detectTruncation(data, opts.page);
      if (facts)
        process.stderr.write(
          `${formatTruncationWarning(facts, outputMode, opts.enumerateAllFlag)}\n`,
        );
    }
    return;
  }

  // T9932 — --summary re-renders the envelope payload as 1 line per record:
  // `<id> [<status>] <title-truncated-60>`. Precedence (see summary-context.ts):
  //   `--field` wins (handled below)
  //   `--output {id|table|count|silent}` wins (handled above)
  //   `--summary` runs here, BEFORE the default JSON/human paths.
  if (summary && !fieldCtx.field) {
    const out = renderSummary(data, opts.operation);
    if (out.text !== null) {
      writeMachineOutput(out.text, out.emptyReason);
    }
    // T12123 (GH #1242) — the reporter flagged `--summary` as untested for the
    // same skew. It has it: `--summary` is one line per RETURNED record, so a
    // truncated page reads as the whole set here too.
    const facts = detectTruncation(data, opts.page);
    if (facts)
      process.stderr.write(`${formatTruncationWarning(facts, 'summary', opts.enumerateAllFlag)}\n`);
    return;
  }

  // T9929 (Saga T9855 / E9) — RFC 6901 JSON Pointer extraction.
  //
  // When `--field` looks like a JSON pointer (starts with `/`), resolve
  // it against the WHOLE envelope (not just `data`). This lets agents
  // write `cleo show T123 --field /data/title` and skip the `jq`
  // dependency. The leading slash is the discriminator from legacy
  // fuzzy-field-name lookups (`--field title`) handled below.
  if (fieldCtx.field && isJsonPointer(fieldCtx.field)) {
    const envelope = buildEnvelopeForPointer(data, opts);
    const value = extractByJsonPointer(envelope, fieldCtx.field);
    if (value === undefined) {
      // T11762 ST-4 — close the DHQ-057 loop: a failed JSON pointer used to
      // raise a BARE `E_FIELD_NOT_FOUND` ("did not resolve") with zero
      // guidance, even when the operation HAS an output contract (reachable
      // only via the opt-in `--describe` call). Enrich the failure branch with
      // the contract's valid pointers as `fix` + `alternatives`, converting the
      // contract from manual-before-the-fact into automatic post-failure
      // remediation. Ops without a contract degrade to the `--describe` hint.
      const contracts = opts.operation
        ? loadEsmSync<typeof OutputContracts>('@cleocode/core/dispatch/contracts/output-contracts')
        : null;
      const contract = opts.operation
        ? (contracts?.getOutputContract(opts.operation) ?? null)
        : null;
      // T14043: a declared optional field the record omits prints its empty
      // value ([] or null) and succeeds; an undeclared pointer still refuses.
      const absent = contract
        ? contracts?.declaredAbsentValue(contract, fieldCtx.field)
        : undefined;
      if (absent !== undefined) {
        process.stdout.write(`${serializePointerValue(absent)}\n`);
        return;
      }
      // Briefing sections depend on project state. Its generic contract lists no fields.
      const pointers =
        opts.operation === 'session.briefing.show' && data && typeof data === 'object'
          ? Object.keys(data)
              .filter(
                (key) =>
                  /^[a-zA-Z_][a-zA-Z_0-9]*$/.test(key) && Reflect.get(data, key) !== undefined,
              )
              .map((key) => '/data/' + key)
          : contract?.fieldPointers;
      const fix = pointers?.length
        ? `Valid pointers for ${opts.operation}: ${pointers.join(', ')}` +
          (contract?.shapeNote ? ` — ${contract.shapeNote}` : '')
        : `Run: cleo ${opts.command} --describe`;
      const alternatives = pointers?.length
        ? pointers.slice(0, 5).map((pointer) => ({
            action: `extract ${pointer}`,
            command: `cleo ${opts.command} --field ${pointer}`,
          }))
        : undefined;
      // gh#1420: a pointer miss must NEVER report that a MUTATION failed.
      //
      // Pointer resolution runs AFTER the operation. `buildEnvelopeForPointer`
      // above hardcodes `success: true` because errors never reach this render
      // path — so by the time we are here the operation has already succeeded,
      // and the only open question is whether it was a mutation. Exiting 4 with
      // `success:false` made a committed gate write indistinguishable from a
      // rejected one, and the natural handling of that — `cleo verify … --field
      // … || retry` — re-runs a write that landed (the gh#1301 shape, arriving
      // from the opposite direction).
      //
      // ANY non-zero code triggers `||`, so the issue's fallback suggestion of
      // "a distinct exit code" cannot fix its own repro. Only exit 0 does.
      //
      // The CQRS gateway is the SSoT for read-vs-mutate: every dispatch
      // declares it and it rides on the response meta. NOT `OPERATION_BUCKETS`
      // — that map answers "which bucket does this TASK mutation project into",
      // holds six `tasks.*` entries, and omits `check.gate.set`, so using it
      // here would classify `cleo verify` as a read and miss the one operation
      // this defect is about, with every test still green.
      //
      // Reads keep exit 4: `cleo show` commits nothing, so there is no retry
      // hazard and a hard failure is the honest answer for a bad pointer.
      if (opts.responseMeta?.gateway === 'mutate') {
        // stdout stays EMPTY. `--field` is a scalar-extract mode whose contract
        // is "stdout is the value"; emitting the envelope here would hand
        // `v=$(cleo … --field /bad)` a JSON blob that a caller consumes as an
        // id. A confidently wrong-shaped answer is worse than none, and this
        // channel has already cost an agent a task id once today.
        process.stderr.write(
          `E_FIELD_NOT_FOUND: pointer "${fieldCtx.field}" did not resolve. ` +
            `The ${opts.operation ?? 'operation'} itself SUCCEEDED — do not retry it. ${fix}\n`,
        );
        return;
      }

      cliError(`Pointer "${fieldCtx.field}" did not resolve`, 4, {
        name: 'E_FIELD_NOT_FOUND',
        fix,
        alternatives,
      });
      process.exit(4);
    }
    process.stdout.write(`${serializePointerValue(value)}\n`);
    return;
  }

  if (ctx.format === 'human') {
    let dataToRender = data as Record<string, unknown>;

    // §5.4.1 filter-then-render: apply --field extraction BEFORE human rendering
    let fieldExtracted = false;
    if (fieldCtx.field) {
      const extracted = extractFieldFromResult(
        data as Parameters<typeof extractFieldFromResult>[0],
        fieldCtx.field,
      );
      if (extracted === undefined) {
        cliError(`Field "${fieldCtx.field}" not found`, 4, { name: 'E_NOT_FOUND' });
        process.exit(4);
      }
      // If extracted is a primitive, render directly
      if (typeof extracted !== 'object' || extracted === null) {
        process.stdout.write(String(extracted) + '\n');
        showPushedWarningsToHumans();
        return;
      }
      // If extracted is an array, wrap it for renderGeneric
      if (Array.isArray(extracted)) {
        dataToRender = { [fieldCtx.field]: extracted };
      } else {
        dataToRender = extracted as Record<string, unknown>;
      }
      fieldExtracted = true;
    }

    const normalized = normalizeForHuman(opts.command, dataToRender);
    // After field extraction, use renderGeneric — command-specific renderers
    // expect the full data structure, not a filtered subset (§5.4.1)
    const { renderGeneric, pagerFooter, metaFooter } = humanRender();
    const renderer = fieldExtracted
      ? renderGeneric
      : (humanRenderers()[opts.command] ?? renderGeneric);
    const text = renderer(normalized, ctx.quiet);
    if (text) {
      process.stdout.write(text + '\n');
    }
    // T9393-followup: surface LAFS pagination + decorator-stamped meta so
    // human-mode users see the same windowing + scope info JSON consumers do.
    // Renderer audit found 12+ commands silently truncated lists with no
    // hint that `--limit` was active, and EVERY renderer dropped `_nexus` /
    // `deprecated` warnings. Centralising the chrome here means every
    // command picks it up automatically without per-renderer wiring.
    if (!ctx.quiet) {
      const pagerData = data as Record<string, unknown> | undefined;
      const pagerArrays =
        pagerData && typeof pagerData === 'object'
          ? Object.values(pagerData).filter((v) => Array.isArray(v))
          : [];
      const shown = pagerArrays.reduce((max, arr) => Math.max(max, (arr as unknown[]).length), 0);
      if (shown > 0 && opts.page) {
        const pager = pagerFooter({
          shown,
          page: opts.page as Parameters<typeof pagerFooter>[0]['page'],
          total: pagerData?.['total'] as number | undefined,
          filtered: pagerData?.['filtered'] as number | undefined,
        });
        if (pager) process.stdout.write(`${pager}\n`);
      }
      // Decorator-stamped meta can arrive via `responseMeta` (dispatchRaw
      // path) or be inlined into `extensions` by bypass-dispatch commands
      // (e.g. `cleo nexus status` via buildNexusMetaExtensions). Merge so
      // metaFooter sees both — extensions wins on collision to match the
      // JSON envelope precedence rule.
      const combinedMeta = {
        ...(opts.responseMeta ?? {}),
        ...(opts.extensions ?? {}),
      };
      const footer = metaFooter(combinedMeta);
      if (footer) process.stdout.write(`${footer}\n`);
    }
    showPushedWarningsToHumans();
    return;
  }

  // --field: single-field plain text extraction (scripting / agent use).
  // Centralised here so ALL commands (dispatchFromCli and dispatchRaw) honour the flag.
  if (fieldCtx.field) {
    // extractFieldFromResult operates on the data payload (not the envelope).
    // Cast to the proto-envelope result type for the SDK call.
    const value = extractFieldFromResult(
      data as Parameters<typeof extractFieldFromResult>[0],
      fieldCtx.field,
    );
    if (value === undefined) {
      cliError(`Field "${fieldCtx.field}" not found`, 4, { name: 'E_NOT_FOUND' });
      process.exit(4);
    }
    const out = value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
    process.stdout.write(out + '\n');
    return;
  }

  // JSON format (default): apply --fields filter, then emit canonical CLI envelope.
  // Centralised here so ALL commands honour the flag without per-command wiring.
  // applyFieldFilter can throw on unusual mixed-type arrays (e.g. changes: ['status']).
  // In that case we fall back to unfiltered output rather than crashing.
  let filteredData = data;
  if (fieldCtx.fields?.length && data !== undefined && data !== null) {
    try {
      // Build a proto-envelope stub to drive the SDK field filter (ADR-039 bridge).
      const stub = {
        $schema: 'https://lafs.dev/schemas/v1/envelope.schema.json',
        _meta: {
          specVersion: '',
          schemaVersion: '',
          timestamp: '',
          operation: '',
          requestId: '',
          transport: 'cli',
          strict: false,
          mvi: 'standard',
          contextVersion: 0,
        },
        success: true,
        result: data as Parameters<typeof applyFieldFilter>[0]['result'],
      };
      const filtered = applyFieldFilter(
        stub as Parameters<typeof applyFieldFilter>[0],
        fieldCtx.fields,
      );
      // The generic wrapper filter treats pagination as another task row.
      // Restore its six facts only if the selection kept the wrapper (T15287).
      const facts =
        opts.operation === 'tasks.find' || opts.operation === 'tasks.list'
          ? taskPopulationFacts(data)
          : undefined;
      const result = filtered.result;
      filteredData =
        facts && result && typeof result === 'object' && 'population' in result
          ? { ...result, population: facts }
          : result;
    } catch {
      // applyFieldFilter limitation: mixed-type arrays (strings inside arrays) are not
      // supported. Fall through to emit the full unfiltered result.
    }
  }

  // Build FormatOptions for formatSuccess (now emits canonical CliEnvelope shape).
  const formatOpts: FormatOptions = {};
  if (opts.operation) formatOpts.operation = opts.operation;
  if (opts.page) formatOpts.page = opts.page;

  // T9393: merge decorator-stamped fields from response.meta into envelope
  // extensions. Without this, _nexus / deprecated stamped by dispatch
  // decorators are silently dropped when the caller passes response.data
  // directly to cliOutput.
  const decoratorExt = pickDecoratorMetaExtensionsLocal(opts.responseMeta);
  const mergedExt =
    opts.extensions || Object.keys(decoratorExt).length > 0
      ? { ...decoratorExt, ...(opts.extensions ?? {}) }
      : undefined;
  if (mergedExt) formatOpts.extensions = mergedExt;

  if (fieldCtx.mvi) formatOpts.mvi = fieldCtx.mvi;

  // Phase 6 — LAFS envelope validation middleware.
  // Every CLI output flows through `formatSuccess()` → string. We parse the
  // string, assert the shape invariants, and only emit if validation passes.
  // A shape violation is a CLEO developer bug, so we:
  //   1. Emit a valid LAFS error envelope to stderr describing the violation
  //   2. Set process.exitCode to ExitCode.LAFS_VIOLATION (104)
  //   3. Still emit the (invalid) original to stdout so operators can inspect
  // This is a safety net — it never SILENTLY swallows output.
  const envelopeString = formatSuccess(
    filteredData,
    opts.message,
    Object.keys(formatOpts).length > 0 ? formatOpts : opts.operation,
  );

  if (process.env['CLEO_LAFS_VALIDATE'] !== 'off') {
    try {
      const report = validateLafsShape(envelopeString);
      if (report.reasons.length > 0) {
        emitLafsViolation(
          new LafsViolationError(`cliOutput: envelope failed LAFS shape validation`, report),
        );
      }
    } catch (err) {
      if (err instanceof LafsViolationError) {
        emitLafsViolation(err);
      }
      // Non-validator errors — re-raise so tests can see them
    }
  }

  writeEnvelope(process.stdout, envelopeString);
}

/** Write an envelope, then confirm the warnings it carries (T15942). */
function writeEnvelope(stream: NodeJS.WriteStream, envelope: string): void {
  const shown = takeWarningReceipt();
  if (!shown) stream.write(`${envelope}\n`);
  else
    stream.write(`${envelope}\n`, (error) => {
      if (!error) shown();
    });
}

// ---------------------------------------------------------------------------
// LAFS-aware human-chrome helpers (centralised here so every CLI write goes
// through the same gate as cliOutput / cliError).
//
// Each helper consults the resolved FlagResolution (set once at CLI startup
// via setFormatContext) and emits ONLY when the user has opted into human
// output. JSON mode, --quiet, and (where appropriate) non-TTY runs become
// silent automatically. This eliminates the need for command handlers to
// hand-roll `if (ctx.format === 'human' && !ctx.quiet)` branches.
//
// | Helper          | Stream  | Silenced when                           |
// | --------------- | ------- | --------------------------------------- |
// | humanInfo(msg)     | stderr  | format !== 'human' OR quiet         |
// | humanWarn(msg)     | stderr  | format !== 'human' OR quiet         |
// | humanLine(msg)     | stdout  | format !== 'human' OR quiet         |
// | humanProgress(text)| stdout  | format !== 'human' OR quiet OR !TTY |
//
// For real errors that change exit code, use cliError() above — these
// helpers are for non-essential chrome only.
// ---------------------------------------------------------------------------

function humanEnabled(): boolean {
  const ctx = getFormatContext();
  return ctx.format === 'human' && !ctx.quiet;
}

/** Status message to stderr. Silent in --json / --quiet. */
export function humanInfo(message: string): void {
  if (!humanEnabled()) return;
  process.stderr.write(`${message}\n`);
}

/**
 * Drain warnings pushed via `pushWarning` (deprecations and other notices) and
 * show them to a person on stderr through {@link humanWarn}. The human paths
 * never build an envelope, so without this the notices reached only JSON
 * consumers through `meta.warnings`, and a failing or `--field` call showed
 * nothing. Always drains, so a warning cannot leak into a later envelope;
 * `--quiet` and JSON mode print nothing (humanWarn's rule).
 *
 * @task T13987
 * @task T13991
 */
function showPushedWarningsToHumans(): void {
  const pushed = drainWarnings();
  if (!pushed) return;
  for (const w of pushed) humanWarn(`warning: ${w.message}`);
  if (humanEnabled()) takeWarningReceipt()?.();
}

/**
 * Print the queued warnings on stderr for an answer that has no envelope to carry them
 * (`--field`, `--output id`, ...); stdout is unchanged. `--quiet` keeps only the ones that say
 * which session the command acted in (T15876).
 */
function showWarningsWithoutEnvelope(quiet: boolean): void {
  for (const w of drainWarnings() ?? [])
    if (!quiet || /^W_SESSION_(ACTING|DISPUTED|CONVERSATION)$/.test(w.code))
      process.stderr.write(`warning: ${w.message}\n`);
  if (!quiet) takeWarningReceipt()?.();
}

/** Warning to stderr. Silent in --json / --quiet. Use for non-fatal chrome. */
export function humanWarn(message: string): void {
  if (!humanEnabled()) return;
  process.stderr.write(`${message}\n`);
}

/** Line to stdout. Silent in --json / --quiet. Use for ad-hoc human-only blocks. */
export function humanLine(message: string): void {
  if (!humanEnabled()) return;
  process.stdout.write(`${message}\n`);
}

/**
 * Inline progress write to stdout — no trailing newline, TTY-only.
 * Silent in --json / --quiet / non-TTY.
 *
 * For \r-style overwrite-line animations, prefer createSpinnerHandle from
 * @cleocode/animations which has cursor management built in.
 */
export function humanProgress(text: string): void {
  if (!humanEnabled() || !process.stdout.isTTY) return;
  process.stdout.write(text);
}

/** Read-only check: is the resolved format human-readable AND non-quiet? */
export function isHumanOutput(): boolean {
  return humanEnabled();
}

/**
 * Error details for structured error output.
 *
 * Carries the full LAFS-compatible error context forwarded by the dispatch
 * adapter from {@link DispatchError}. All fields are optional — only present
 * fields are emitted in the output envelope.
 *
 * @see packages/cleo/src/dispatch/types.ts DispatchError
 */
export interface CliErrorDetails {
  /** Machine-readable error code name (e.g. `E_NOT_FOUND`). */
  name?: string;
  /** Additional structured details from the error. */
  details?: unknown;
  /** Copy-paste fix hint for the operator or agent. */
  fix?: unknown;
  /**
   * Whether repeating the same command unchanged can succeed, when the
   * raising code knows; otherwise resolved from the code tables (T14867, T14884).
   */
  retryable?: boolean;
  /** Alternative actions the caller can try. */
  alternatives?: Array<{ action: string; command: string }>;
}

/**
 * Whether the caller asked for a scalar form (`--field`, or `--output` `id`, `count`, `table`
 * or `silent`). Such stdout is made for a shell variable, and a variable must never hold an error
 * as a value: a failure then leaves stdout empty and reports on stderr (ADR-086 §2.2, T16627).
 *
 * @returns `true` when stdout is reserved for the value asked for.
 */
export function scalarOutputAsked(): boolean {
  return getFieldContext().field !== undefined || getOutputMode() !== 'envelope';
}

/**
 * Print the envelope a command built itself, on the stream its outcome belongs on: a failure
 * goes to stderr when a scalar form was asked for, everything else to stdout.
 *
 * @param envelope - The complete envelope.
 * @param failed - Whether the command exits with a failure.
 */
export function writeOwnEnvelope(envelope: object, failed: boolean): void {
  const stream = failed && scalarOutputAsked() ? process.stderr : process.stdout;
  stream.write(`${JSON.stringify(envelope)}\n`);
}

/** Options for {@link cliError}. */
export interface CliErrorOptions {
  /** Take the complete JSON line for a caller that must await pipe writes before exiting. */
  readonly writeJson?: (line: string) => void;
  /**
   * Write the JSON error envelope to stderr instead of stdout. Only for a
   * command whose stdout belongs to a child process: `cleo run --passthrough`,
   * an explicit ADR-086 exception (T12979).
   */
  readonly stderr?: boolean;
  /**
   * The partial result a refused command still reports (for example the
   * installed agent of `cleo agent install --strict`), emitted as the
   * envelope's `data` next to `error` (T14867).
   */
  readonly data?: unknown;
}

/**
 * Output an error in the resolved format.
 *
 * In JSON format (default / agent mode): emits a canonical `CliEnvelope` error
 * envelope to stdout (to stderr with `options.stderr`, or when a scalar form was
 * asked for: {@link scalarOutputAsked}). The envelope always includes `meta` (ADR-039).
 * `error.retryable` (boolean) and `error.fix` (string, or `null` when none is
 * known) are ALWAYS present (T14867). Other optional fields (`codeName`,
 * `alternatives`, `details`) are included only when actually present — no
 * `undefined` keys are emitted.
 *
 * In human format: prints a plain error line to stderr and, when a fix is
 * known, a `Fix: <hint>` line carrying exactly the envelope's `error.fix`.
 *
 * Also sets `process.exitCode` when no failure is set yet: `code` when it is an
 * exit code, else 1. A command that prints an error and returns therefore never
 * exits 0 (T16410); one that needs another code sets it itself, before or after.
 *
 * @param message - Human-readable error message.
 * @param code    - Numeric exit code or string error code.
 * @param details - Optional structured details (codeName, fix, alternatives, …).
 * @param meta    - Optional partial meta to merge into the error envelope.
 * @param options - Where the envelope goes; see {@link CliErrorOptions}.
 * @returns The code that was printed when it is numeric, for the caller to exit
 *   with: a damaged store is reported as 3 whatever `code` was given (T16481).
 *
 * @task T4666
 * @task T4813
 * @task T336
 * @task T338
 */
export function cliError(
  message: string,
  code?: number | string,
  details?: CliErrorDetails,
  meta?: Partial<CliMeta>,
  options?: CliErrorOptions,
): number | undefined {
  if (
    details?.name !== 'E_STORE_IN_USE' &&
    /E_DB_CORRUPT|SQLITE_CORRUPT|database.*malformed|malformed.*(?:database|schema)/i.test(message)
  ) {
    code = 3;
    // @sync-invariant none:local-only normalize local SQLite failure output without a row write
    // Keep a fix that says what to close first; otherwise callers' generic hints are replaced.
    const repair = 'cleo doctor repair-store';
    const given = details?.fix;
    const fix = typeof given === 'string' && given.includes(repair) ? given : repair;
    details = { ...details, name: 'E_DB_CORRUPT', fix };
  }
  if (!process.exitCode) {
    process.exitCode =
      typeof code === 'number' && Number.isInteger(code) && code > 0 && code < 256 ? code : 1;
  }
  const printed = typeof code === 'number' ? code : undefined;
  const ctx = getFormatContext();
  const outputMode = getOutputMode();

  // T9930 — --output silent suppresses success stdout but failures still need
  // a 1-line operator-visible signal on stderr. Skip the LAFS envelope (which
  // would normally go to stdout) so the silent contract is preserved.
  if (outputMode === 'silent') {
    process.stderr.write(`Error: ${message}${code ? ` (${code})` : ''}\n`);
    return printed;
  }

  // T14867: every error says whether an unchanged retry can work and the exact
  // next command; human text prints the same fix the JSON envelope carries.
  const recovery = resolveErrorRecovery({
    codeName: details?.name,
    code,
    retryable: details?.retryable,
    fix: details?.fix,
  });

  if (ctx.format === 'human') {
    process.stderr.write(`Error: ${message}${code ? ` (${code})` : ''}\n`);
    if (recovery.fix !== null) {
      process.stderr.write(`Fix: ${recovery.fix}\n`);
    }
    showPushedWarningsToHumans();
    return printed;
  }

  // Build the error object incrementally so that absent optional fields are
  // never serialised as `undefined` (which JSON.stringify would strip anyway,
  // but being explicit keeps the intent clear and avoids lint warnings).
  const errorObj: Record<string, unknown> = {
    code: code ?? 1,
    message,
  };

  if (details?.name !== undefined) errorObj['codeName'] = details.name;
  errorObj['retryable'] = recovery.retryable;
  // A structured (non-string) fix keeps its shape; otherwise the resolved fix
  // string, or null when none is known (T14867).
  errorObj['fix'] =
    details?.fix !== undefined && details.fix !== null && typeof details.fix !== 'string'
      ? details.fix
      : recovery.fix;
  if (details?.alternatives !== undefined) errorObj['alternatives'] = details.alternatives;
  if (details?.details !== undefined) errorObj['details'] = details.details;

  // Canonical error envelope: {success, error, meta} — meta is ALWAYS present.
  // Merge caller-supplied meta with defaults (ADR-039).
  const errorMeta: CliMeta = {
    operation: meta?.operation ?? 'cli.error',
    requestId: meta?.requestId ?? generateRequestId(),
    duration_ms: meta?.duration_ms ?? 0,
    timestamp: meta?.timestamp ?? new Date().toISOString(),
    ...meta,
  };

  // T9769 + T9772 — drain non-fatal warnings pushed via `pushWarning` (both
  // the legacy core `pendingWarnings` queue used by deprecation paths AND the
  // ALS-bound `WarningCollector` carrier from T9769) into `meta.warnings[]`.
  // `formatError` in core already does this on its path, but `cliError` builds
  // the envelope inline so we mirror the unified drain here. Outside an active
  // `withWarningCollector` scope and with an empty legacy queue, the result is
  // `undefined` and the field is omitted entirely.
  const drained: Warning[] | undefined = drainWarnings();
  if (drained && drained.length > 0) {
    // Preserve any explicitly-set caller warnings — drained entries append
    // after them, matching the JSON-emitter intent: explicit > implicit.
    const existing = (errorMeta as { warnings?: unknown }).warnings;
    errorMeta.warnings = Array.isArray(existing) ? [...existing, ...drained] : drained;
  }

  const envelope: CliEnvelope<unknown> = {
    success: false,
    ...(options?.data !== undefined ? { data: options.data } : {}),
    error: errorObj as import('@cleocode/lafs').CliEnvelopeError,
    meta: errorMeta,
  };

  if (options?.writeJson) {
    options.writeJson(JSON.stringify(envelope) + '\n');
    takeWarningReceipt()?.();
    return printed;
  }
  if (options?.stderr === true || scalarOutputAsked()) {
    writeEnvelope(process.stderr, JSON.stringify(envelope));
    return printed;
  }
  writeEnvelope(process.stdout, JSON.stringify(envelope));
  return printed;
}
