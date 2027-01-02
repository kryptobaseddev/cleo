/**
 * CLEO exit codes — canonical definitions shared across all layers.
 *
 * Ranges: 0 = success, 1-99 = errors, 100+ = special (non-error) states.
 *
 * @epic T4454
 * @task T4456
 * @task T5710
 */

export enum ExitCode {
  // === SUCCESS (0) ===
  SUCCESS = 0,

  // === GENERAL ERRORS (1-9) ===
  GENERAL_ERROR = 1,
  INVALID_INPUT = 2,
  FILE_ERROR = 3,
  NOT_FOUND = 4,
  DEPENDENCY_ERROR = 5,
  VALIDATION_ERROR = 6,
  LOCK_TIMEOUT = 7,
  CONFIG_ERROR = 8,
  /**
   * The project this directory resolves to was relocated by
   * `cleo project reroot`; a valid `.cleo-moved.json` tombstone names its new
   * root. Refused instead of silently creating an empty store at the old root.
   * LAFS code `E_PROJECT_MOVED`; details carry `movedTo`. @task T12558
   */
  PROJECT_MOVED = 9,

  // === HIERARCHY ERRORS (10-19) ===
  PARENT_NOT_FOUND = 10,
  DEPTH_EXCEEDED = 11,
  SIBLING_LIMIT = 12,
  INVALID_PARENT_TYPE = 13,
  CIRCULAR_REFERENCE = 14,
  ORPHAN_DETECTED = 15,
  HAS_CHILDREN = 16,
  TASK_COMPLETED = 17,
  CASCADE_FAILED = 18,
  HAS_DEPENDENTS = 19,

  // === CONCURRENCY ERRORS (20-29) ===
  CHECKSUM_MISMATCH = 20,
  CONCURRENT_MODIFICATION = 21,
  ID_COLLISION = 22,
  /**
   * Optimistic-concurrency version mismatch: the caller's expected task
   * version (`updatedAt`) no longer matches the stored row. LAFS code
   * `E_CONFLICT`; the error details carry the current version. @task T12503
   */
  VERSION_CONFLICT = 23,
  /**
   * A session MUTATION (end, decision, suspend-on-switch) was asked to act on
   * "the caller's session" but the caller has no bound identity: no connection
   * handle, no `CLEO_SESSION_ID` naming a real row, and no terminal binding
   * from `cleo session start` / `cleo session resume`. Guessing the newest
   * active row would act on ANOTHER agent's session, so the operation refuses.
   * LAFS code `E_SESSION_UNBOUND`. @task T12500
   */
  SESSION_UNBOUND = 24,
  /**
   * A second spawn asked for a task worktree whose per-task lock is held by a
   * live holder (session, agent, pid + process start, device, heartbeat).
   * Re-provisioning would force-remove the holder's live worktree, so the
   * spawn refuses. LAFS code `E_WORKTREE_LOCKED`; the error details name the
   * holder. @task T12506
   */
  WORKTREE_LOCKED = 25,
  /**
   * A guarded write (`--if-match`, or a claim holder's write) named a display
   * id the task no longer carries: sync re-numbered it after a display-id
   * collision (T12341), and the id now names another task or none. Writing
   * would hit the wrong task, so the write refuses. LAFS code
   * `E_TASK_RENAMED`; the details carry the task's current id
   * (`details.expected`). @task T12800
   */
  TASK_RENAMED = 26,
  /**
   * A MUTATION came from an unqualified caller (no `CLEO_AGENT_ID`, no
   * `CLEO_SESSION_ID`) inside a harness session whose provider key has no
   * binding of its own while two or more agents of that harness hold live
   * sessions: which agent is calling cannot be told, so the operation refuses
   * rather than act as one of them. LAFS code `E_SESSION_AMBIGUOUS`; the
   * details name the live agents. @task T14269
   */
  SESSION_AMBIGUOUS = 27,
  /**
   * The machine-wide admission ledger refused to start a typed acceptance
   * gate an evidence write links (memory budget full or external pressure),
   * so no process ran and no verdict exists; the write records nothing.
   * Retry when the machine has headroom (`cleo verify <id> --run`). LAFS code
   * `E_GATE_ADMISSION_REFUSED`; the message names the ledger's reason and
   * holders. @task T14536
   */
  GATE_ADMISSION_REFUSED = 28,

  // === SESSION ERRORS (30-39) ===
  SESSION_EXISTS = 30,
  SESSION_NOT_FOUND = 31,
  SCOPE_CONFLICT = 32,
  SCOPE_INVALID = 33,
  TASK_NOT_IN_SCOPE = 34,
  /**
   * Another session holds the claim lease on the task (`cleo start`,
   * `cleo claim`, spawn). LAFS code `E_TASK_CLAIMED`; the details
   * (`TaskClaimedDetails`) name the holder session and agent, the lease
   * expiry, and the explicit, audited override: `--take-over` for an expired
   * lease or an ended or dead holder, `--force-claim` for a live one. @task T12502
   */
  TASK_CLAIMED = 35,
  SESSION_REQUIRED = 36,
  SESSION_CLOSE_BLOCKED = 37,
  ACTIVE_TASK_REQUIRED = 38,
  NOTES_REQUIRED = 39,

  // === VERIFICATION ERRORS (40-47) ===
  VERIFICATION_INIT_FAILED = 40,
  GATE_UPDATE_FAILED = 41,
  INVALID_GATE = 42,
  INVALID_AGENT = 43,
  MAX_ROUNDS_EXCEEDED = 44,
  GATE_DEPENDENCY = 45,
  VERIFICATION_LOCKED = 46,
  ROUND_MISMATCH = 47,
  /**
   * E_AC_LOCKED — Acceptance criteria are locked because the task has
   * advanced into (or past) the implementation pipeline stage.
   *
   * Reframing AC after work has begun is an anti-pattern (the
   * "T-THIN-WRAPPER feature-complete" failure mode where AC was
   * silently rewritten to match what shipped). To override the lock,
   * the operator MUST supply an explicit `--reason "<text>"` which is
   * appended to `.cleo/audit/ac-changes.jsonl`.
   *
   * Locked stages: implementation, validation, testing, release, contribution.
   *
   * @epic T1586 Foundation Lockdown
   * @task T1590 AC-immutability guard
   */
  AC_LOCKED = 48,

  /**
   * E_EPIC_HAS_PENDING_CHILDREN — `cleo complete <epicId>` was called while
   * the epic still has one or more children in `pending` or `active` status.
   *
   * Prevents the T1467+T1603 premature-close bug class: epics may not be
   * marked done while children remain in-flight. Pass `--override-reason`
   * to bypass (audited to `.cleo/audit/premature-close.jsonl`).
   *
   * @epic T1627
   * @task T1632
   */
  EPIC_HAS_PENDING_CHILDREN = 49,

  // === CONTEXT SAFEGUARD (50-54) ===
  CONTEXT_WARNING = 50,
  CONTEXT_CAUTION = 51,
  CONTEXT_CRITICAL = 52,
  CONTEXT_EMERGENCY = 53,
  CONTEXT_STALE = 54,

  // === STORE MIGRATION (55-59) ===
  /**
   * A twin collapse (a bare legacy table folded into its prefixed twin in the
   * project `cleo.db`) could not complete: the pre-migration snapshot could
   * not be written (backup directory unusable, not enough free space) or the
   * merge failed and was rolled back. Both tables are unchanged. LAFS code
   * `E_TWIN_COLLAPSE_FAILED`; details carry the table, the cause, the
   * snapshot path and the free space needed. `cleo doctor twin-collapse`
   * reports it and `--retry` re-runs it. @task T12535
   */
  TWIN_COLLAPSE_FAILED = 55,

  // === ORCHESTRATOR ERRORS (60-68) ===
  PROTOCOL_MISSING = 60,
  INVALID_RETURN_MESSAGE = 61,
  MANIFEST_ENTRY_MISSING = 62,
  SPAWN_VALIDATION_FAILED = 63,
  AUTONOMOUS_BOUNDARY = 64,
  HANDOFF_REQUIRED = 65,
  RESUME_FAILED = 66,
  CONCURRENT_SESSION = 67,
  /**
   * E_THIN_AGENT_VIOLATION — A worker or lead agent attempted to spawn another
   * agent, violating the thin-agent inversion-of-control rule (ORC-012).
   * Only orchestrators may spawn subagents; non-orchestrator roles must
   * escalate via the playbook approval gate.
   *
   * @task T889 Orchestration Coherence v3
   * @task T907 Thin-agent enforcement
   */
  THIN_AGENT_VIOLATION = 68,

  /**
   * E_ATOMICITY_VIOLATION — A worker-role spawn was attempted for a task that
   * exceeds the atomicity budget (more than {@link MAX_WORKER_FILES} files) or
   * lacks an explicit file-scope declaration on its acceptance criteria.
   *
   * Workers MUST remain atomic (≤ 3 files with declared AC.files). Violations
   * should be split into child tasks or promoted to a lead role.
   *
   * @task T889 Orchestration Coherence v3
   * @task T894 Atomicity guard (W3-3)
   */
  ATOMICITY_VIOLATION = 69,

  // === NEXUS ERRORS (70-79) ===
  NEXUS_NOT_INITIALIZED = 70,
  NEXUS_PROJECT_NOT_FOUND = 71,
  NEXUS_PERMISSION_DENIED = 72,
  NEXUS_INVALID_SYNTAX = 73,
  NEXUS_SYNC_FAILED = 74,
  NEXUS_REGISTRY_CORRUPT = 75,
  NEXUS_PROJECT_EXISTS = 76,
  NEXUS_QUERY_FAILED = 77,
  NEXUS_GRAPH_ERROR = 78,
  NEXUS_IMPACT_CRITICAL = 79,

  // === LIFECYCLE ENFORCEMENT (80-84) ===
  LIFECYCLE_GATE_FAILED = 80,
  AUDIT_MISSING = 81,
  CIRCULAR_VALIDATION = 82,
  LIFECYCLE_TRANSITION_INVALID = 83,
  PROVENANCE_REQUIRED = 84,

  // === ARTIFACT PUBLISH (85-89) ===
  ARTIFACT_TYPE_UNKNOWN = 85,
  ARTIFACT_VALIDATION_FAILED = 86,
  ARTIFACT_BUILD_FAILED = 87,
  ARTIFACT_PUBLISH_FAILED = 88,
  ARTIFACT_ROLLBACK_FAILED = 89,

  // === PROVENANCE (90-94) ===
  PROVENANCE_CONFIG_INVALID = 90,
  SIGNING_KEY_MISSING = 91,
  SIGNATURE_INVALID = 92,
  DIGEST_MISMATCH = 93,
  ATTESTATION_INVALID = 94,

  // === ADAPTER ERRORS (95-99) ===
  ADAPTER_NOT_FOUND = 95,
  ADAPTER_INIT_FAILED = 96,
  ADAPTER_HOOK_FAILED = 97,
  ADAPTER_SPAWN_FAILED = 98,
  ADAPTER_INSTALL_FAILED = 99,

  // === SPECIAL CODES (100+) - NOT errors ===
  NO_DATA = 100,
  ALREADY_EXISTS = 101,
  NO_CHANGE = 102,
  TESTS_SKIPPED = 103,

  /**
   * E_DUPLICATE_TASK_LIKELY — `cleo add` was rejected because the new task's
   * title and description are semantically very similar (score >= 0.92) to one
   * or more active tasks detected by BRAIN-powered duplicate detection.
   *
   * Pass `--force-duplicate` to bypass; the bypass is audited to
   * `.cleo/audit/duplicate-bypass.jsonl` (ADR-051 pattern).
   *
   * @epic T1627
   * @task T1633
   */
  DUPLICATE_TASK_LIKELY = 105,

  // === LAFS ENVELOPE VALIDATION (Phase 6) ===
  /**
   * E_LAFS_VIOLATION — CLI output did not conform to the LAFS envelope
   * schema. Emitted by the CLI renderer middleware when `zod.parse()` on
   * the emitted envelope fails. This is an INTERNAL failure: CLEO itself
   * produced a malformed envelope.
   *
   * @task Phase 6 — LAFS formalization + schema consolidation
   */
  LAFS_VIOLATION = 104,

  // === DECISION VALIDATOR (106) ===
  /**
   * E_DECISION_VALIDATOR_FAILED — An ADR-typed decision write was rejected
   * by the LLM conflict-validator hook because the overall confidence score
   * fell below the configured threshold (`decisions.validatorConfidenceThreshold`,
   * default 0.7).
   *
   * The validator checks for collision, contradiction, and supersession-graph
   * integrity before allowing the write to proceed.  Callers should inspect
   * the error message for the specific violation details and either:
   *   (a) revise the decision / rationale to resolve conflicts, or
   *   (b) explicitly supersede the conflicting entry via `supersedes:` param.
   *
   * @task T1828
   */
  DECISION_VALIDATOR_FAILED = 106,

  /**
   * Lead session attempted to end without delegating any work — `delegate_task_count=0`
   * with `tasks_completed > 0`. Leads MUST fan out to Workers (T9230 / ADR-070).
   * @codeName E_LEAD_BYPASS_DETECTED
   * @task T9230
   */
  LEAD_BYPASS_DETECTED = 107,

  /**
   * `cleo complete <tid>` was rejected because one or more acceptance criteria
   * on the task have no `evidence_ac_bindings` rows pointing at them. The
   * coverage gate is the load-bearing IVTR closure piece — every AC the task
   * declared MUST be backed by a `direct`, `satisfies`, or `coverage` binding
   * before completion is allowed.
   *
   * `error.details.unsatisfied` carries the list of offending ACs (each row
   * has `acId`, `alias` (`AC<n>`), and `text`). Recovery options:
   *   1. Add programmatic evidence that resolves the AC via `cleo verify` so
   *      a binding row is written.
   *   2. Pass `--waive-ac "<csv>" --waive-reason "<text>"` on `cleo complete`
   *      to record an audited waiver (`.cleo/audit/ac-waiver.jsonl`).
   *   3. Set `CLEO_OWNER_OVERRIDE=1` + `CLEO_OWNER_OVERRIDE_REASON=<text>` for
   *      a full bypass (logged to `.cleo/audit/force-bypass.jsonl`).
   *
   * @codeName E_AC_COVERAGE_INCOMPLETE
   * @task T10509
   * @saga T10377 (SG-IVTR-AC-BINDING)
   * @adr ADR-079-r4
   */
  AC_COVERAGE_INCOMPLETE = 108,

  /**
   * E_CANCELLED_CHILD_NO_WAIVER — `cleo complete <parentId>` was rejected
   * because the parent has one or more `cancelled` children that have NOT been
   * waived or replaced. A cancelled child represents work that was NOT done;
   * silently treating it as satisfied lets a parent complete as if cancelled
   * work had shipped (PM-Core V2 design-point 4 — agent-trust completion).
   *
   * `error.details.cancelledChildIds` lists the offending children. Recovery:
   *   1. Record an audited waiver for the cancelled children via
   *      `cleo complete <parentId> --waive-cancelled-children "<reason>"`
   *      (logged to `.cleo/audit/cancelled-child-waiver.jsonl`).
   *   2. Re-open and finish the work (the child stops being cancelled).
   *   3. Replace the cancelled work with a new done child and waive the
   *      original, citing the replacement task id in the reason.
   *
   * @codeName E_CANCELLED_CHILD_NO_WAIVER
   * @saga T10538 (PM-Core V2 agent-trust)
   */
  CANCELLED_CHILD_NO_WAIVER = 109,

  /**
   * E_OBSERVE_NOT_STORED — `cleo memory observe` stored nothing: the
   * extraction gate merged the text into an existing entry (a duplicate),
   * deferred it or rejected it.
   *
   * `error.details.id` names the existing entry for a duplicate, so a script
   * can treat this code as "already known" and keep that id.
   *
   * @codeName E_OBSERVE_NOT_STORED
   * @task T13949
   */
  OBSERVE_NOT_STORED = 110,

  /**
   * E_NEXUS_INDEX_STALE — a `cleo nexus` graph answer was refused because the
   * index trails the checked-out HEAD by more than
   * `nexus.freshness.maxCommitsBehind`, or the queried symbol is missing from
   * an index that is stale for this checkout. `error.fix` names the reindex command; `--allow-stale` (or
   * `CLEO_NEXUS_ALLOW_STALE=1`) accepts the stale answer.
   *
   * @codeName E_NEXUS_INDEX_STALE
   * @task T14008
   */
  NEXUS_INDEX_STALE = 111,
}

// ---------------------------------------------------------------------------
// Release pipeline v2 error code names (SPEC-T9345 §4.7)
//
// String-valued error codes emitted by the new release verbs (plan, open,
// reconcile, rollback). These are the `code` field of EngineErrorPayload;
// the numeric exit code is the bucket the verb resolves to (per SPEC §4.7).
//
// @task T9525
// @epic T9492
// @spec .cleo/rcasd/T9345/research/SPEC-T9345-release-pipeline-v2.md §4.7
// ---------------------------------------------------------------------------

/** Dirty version files block `cleo release plan` (R-020). Exit code 13. */
export const E_DIRTY_TREE = 'E_DIRTY_TREE' as const;
/** Epic referenced by `--epic` has zero children (R-021). Exit code 4. */
export const E_EPIC_EMPTY = 'E_EPIC_EMPTY' as const;
/** Epic referenced by `--epic` does not exist (R-021). Exit code 10. */
export const E_EPIC_NOT_FOUND = 'E_EPIC_NOT_FOUND' as const;
/**
 * Leaf-Epic-as-Task ship (`--epic <id>` where the Epic has zero non-cancelled
 * child tasks) was attempted but the Epic itself carries zero ADR-051 evidence
 * atoms. Per ADR-073 the leaf-Epic-as-PR pattern is canonical for atomic ships,
 * but the Epic still needs evidence (commit:sha, files, pr:<num>, etc.) to
 * be promoted into a release. Exit code 83. `error.details.epicId` reports
 * the offending Epic. `error.details.fix` points at `cleo verify`.
 *
 * @task T9838
 */
export const E_EPIC_EMPTY_LEAF_NO_EVIDENCE = 'E_EPIC_EMPTY_LEAF_NO_EVIDENCE' as const;
/** Channel + version scheme are incompatible (R-022). Exit code 6. */
export const E_CHANNEL_MISMATCH = 'E_CHANNEL_MISMATCH' as const;
/**
 * One or more tasks in the plan are missing required ADR-051 evidence atoms
 * (R-301 / R-310). Exit code 83. `error.details.tasks[]` lists offenders.
 */
export const E_EVIDENCE_INSUFFICIENT = 'E_EVIDENCE_INSUFFICIENT' as const;
/** Plan file at `.cleo/release/<version>.plan.json` is absent. Exit code 4. */
export const E_PLAN_NOT_FOUND = 'E_PLAN_NOT_FOUND' as const;
/** Generic release-plan validation failure (e.g. schema). Exit code 6. */
export const E_RELEASE_PLAN_INVALID = 'E_RELEASE_PLAN_INVALID' as const;
/**
 * `cleo release cut` found no recent default-branch commit whose required `CI`
 * check run concluded `success` (or the pinned `--sha` is not green). Exit code 6.
 * `error.details.candidates[]` lists each commit checked and its CI state.
 *
 * @task T14102
 */
export const E_RELEASE_NO_GREEN_COMMIT = 'E_RELEASE_NO_GREEN_COMMIT' as const;
/**
 * `cleo release cut` found a changeset in range that no merged pull request
 * brought in (pushed straight to the default branch). Exit code 6.
 * `error.details.changesets[]` lists each file and the commit that added it.
 *
 * @task T14102
 */
export const E_RELEASE_UNMERGED_CHANGESET = 'E_RELEASE_UNMERGED_CHANGESET' as const;
/**
 * `cleo release cut` could not create the tag (the tag object or its ref POST
 * failed). Exit code 1. `error.details.tagObject` names a created but
 * unreferenced tag object, which is harmless. The attempt is audited.
 *
 * @task T14102
 */
export const E_RELEASE_TAG_FAILED = 'E_RELEASE_TAG_FAILED' as const;
/**
 * `cleo release cut --yes` from a non-interactive caller (an agent) without a
 * standing release authorization (owner decision D11212; T14141 stores it).
 * Exit code 6. A human at a terminal confirms with `--yes` directly.
 *
 * @task T14102
 */
export const E_RELEASE_NOT_AUTHORIZED = 'E_RELEASE_NOT_AUTHORIZED' as const;
/**
 * `cleo release cut --yes` found a `release.yml` run still in progress for a
 * lower release tag: its GitHub Release may not exist yet, so the new release
 * would base its notes on an older tag and repeat that release's entries.
 * Exit code 6. `--allow-in-flight` cuts anyway; `error.details.inFlight`
 * names the runs.
 *
 * @task T14184
 */
export const E_RELEASE_IN_FLIGHT = 'E_RELEASE_IN_FLIGHT' as const;
/**
 * `cleo release cut` found docs rot (stale, duplicate or orphaned docs, per
 * `cleo docs rot`) and refused to tag. Exit code 6. `error.details.docsRot`
 * carries the scan.
 *
 * @task T14102
 * @task T14111
 */
export const E_DOCS_ROT = 'E_DOCS_ROT' as const;
/**
 * A stable `cleo release cut` found no passing release smoke for the commit it
 * would tag: `scripts/release-mac-smoke.mjs` writes
 * `.cleo/release-smoke/<sha12>/results.json`, and a missing, failing or
 * other-commit receipt refuses the cut (prereleases are not gated).
 *
 * @task T14250
 */
export const E_RELEASE_SMOKE_MISSING = 'E_RELEASE_SMOKE_MISSING' as const;
/**
 * `cleo release plan` (or the lint script) encountered a `.changeset/*.md`
 * file whose YAML frontmatter cannot be parsed. Exit code 6 (VALIDATION_ERROR).
 *
 * Replaces the pre-T10105 silent-skip that caused the v2026.5.100 ship to
 * lose v5.100/v5.101/v5.103 CHANGELOG entries when a single changeset had
 * an unquoted colon in `summary:`.
 *
 * @task T10105
 * @epic E-RELEASE-PLAN-CHANGELOG
 * @saga T10099
 */
export const E_CHANGESET_YAML_INVALID = 'E_CHANGESET_YAML_INVALID' as const;
/**
 * Release row exists but is not in the status FSM state required by the
 * caller (R-051 — `cleo release open` requires status='planned'). Exit code 6.
 * `error.details.currentStatus` MUST report the actual status; `error.details.expectedStatus`
 * SHOULD list the accepted state(s).
 *
 * @task T9530
 */
export const E_INVALID_STATE = 'E_INVALID_STATE' as const;
/**
 * `gh auth status` exited non-zero (R-052). The GitHub CLI is either not
 * installed or not authenticated for the active hostname. Exit code 5.
 *
 * @task T9530
 */
export const E_GH_NOT_AUTHENTICATED = 'E_GH_NOT_AUTHENTICATED' as const;
/**
 * The expected GitHub Actions workflow file is missing under `.github/workflows/`
 * (R-053). Without it, `gh workflow run` would fail with a non-recoverable error.
 * Exit code 4.
 *
 * @task T9530
 */
export const E_WORKFLOW_NOT_FOUND = 'E_WORKFLOW_NOT_FOUND' as const;

/**
 * E_WRITE_CONTENTION — Persistent SQLITE_BUSY after exhausting application-level
 * retry. Emitted by {@link withWriteRetry} (in `@cleocode/core`'s
 * `store/with-retry.ts`) when a SQLite write transaction fails 4 consecutive
 * attempts with `SQLITE_BUSY: database is locked` despite the engine-level
 * `busy_timeout=30000ms` pragma.
 *
 * **Recovery**: retry the operation after a brief delay (the contended writer
 * usually commits within 1-2 seconds). If the error reoccurs reliably, suspect
 * a long-running writer holding a RESERVED lock — inspect with
 * `sqlite3 .cleo/tasks.db "PRAGMA wal_checkpoint(FULL); SELECT * FROM sqlite_lock;"`.
 *
 * Maps to {@link ExitCode.LOCK_TIMEOUT} (7) at the CLI boundary.
 *
 * @bug gh-391 — parallel `cleo update --add-labels` losing ~50% of writes.
 * @task T9839
 */
export const E_WRITE_CONTENTION = 'E_WRITE_CONTENTION' as const;

/**
 * E_INVALID_SEVERITY_VALUE — `--severity` was passed a value that is not one
 * of the canonical {@link TASK_SEVERITIES} members (`P0|P1|P2|P3`).
 *
 * Returned by the `cleo add` and `cleo update` CLI commands at the dispatch
 * boundary BEFORE the request reaches the database. Replaces the previous
 * late-stage failure mode where SQLite surfaced a cryptic
 * `CHECK constraint failed: severity` error after the write attempt.
 *
 * Maps to {@link ExitCode.VALIDATION_ERROR} (6) at the CLI boundary.
 *
 * @task T10341
 * @epic T10327
 * @saga T10326
 */
export const E_INVALID_SEVERITY_VALUE = 'E_INVALID_SEVERITY_VALUE' as const;

/**
 * E_INVALID_PIPELINE_STAGE — `--pipeline-stage` was passed a value that
 * either (a) is not a recognised stage name in the canonical RCASD-IVTR+C
 * pipeline (`research|consensus|architecture_decision|specification|`
 * `decomposition|implementation|validation|testing|release|contribution|`
 * `cancelled`), or (b) would move the task BACKWARD relative to its
 * current stage. Pipeline stages are forward-only.
 *
 * Returned by the `cleo update` CLI command at the dispatch boundary BEFORE
 * the request reaches the database. Replaces the previous late-stage
 * failure mode where SQLite surfaced a cryptic
 * `CHECK constraint failed: pipeline_stage` error or the core engine threw
 * an opaque {@link CleoError} after a partial round-trip.
 *
 * Maps to {@link ExitCode.VALIDATION_ERROR} (6) at the CLI boundary.
 *
 * @task T10341
 * @epic T10327
 * @saga T10326
 */
export const E_INVALID_PIPELINE_STAGE = 'E_INVALID_PIPELINE_STAGE' as const;

/**
 * E_AC_COVERAGE_INCOMPLETE — `cleo complete <tid>` was rejected because at
 * least one acceptance criterion on the task has no `evidence_ac_bindings`
 * row. The coverage gate is the load-bearing IVTR closure piece — every AC
 * the task declared MUST be backed by a binding (`direct`, `satisfies`, or
 * `coverage`) before completion is allowed.
 *
 * `error.details.unsatisfied` carries the offending ACs (each entry has
 * `acId`, `alias`, and `text`). Recovery options live on the {@link ExitCode.AC_COVERAGE_INCOMPLETE}
 * JSDoc.
 *
 * Maps to {@link ExitCode.AC_COVERAGE_INCOMPLETE} (108) at the CLI boundary.
 *
 * @task T10509
 * @saga T10377 (SG-IVTR-AC-BINDING)
 * @adr ADR-079-r4
 */
export const E_AC_COVERAGE_INCOMPLETE = 'E_AC_COVERAGE_INCOMPLETE' as const;

/**
 * E_CWD_WALKUP_FORBIDDEN — `getCleoDirAbsolute(cwd)` was called while
 * `CLEO_PATHS_STRICT=1` is set. The caller MUST migrate to
 * `resolveProjectByCwd(cwd)` + `resolveCanonicalCleoDir(projectId)`
 * instead of relying on CWD-walk-up path resolution.
 *
 * This is the enforcement mechanism for the T10297 migration — once all
 * callers are migrated, the strict gate will be made the default and
 * `getCleoDirAbsolute` will be removed entirely.
 *
 * `error.details.fix` carries the exact migration commands.
 *
 * Maps to {@link ExitCode.CONFIG_ERROR} (8) at the CLI boundary.
 *
 * @task T11022
 * @epic T10296
 * @saga T10295
 */
export const E_CWD_WALKUP_FORBIDDEN = 'E_CWD_WALKUP_FORBIDDEN' as const;

/**
 * E_LEAD_TOOLS_UNSTRIPPED — a lead spawn under the lead/worker split
 * (`orchestrate.leadWorker.v1`) was refused because the provider cannot strip
 * the lead's denied tools (`LeadToolPolicy.stripSupport` is `'unsupported'`).
 * A lead that keeps `Bash`, `Edit` or `Write` could do the work itself.
 *
 * Maps to {@link ExitCode.SPAWN_VALIDATION_FAILED} (63) at the CLI boundary.
 *
 * @task T14356
 * @epic T14351
 */
export const E_LEAD_TOOLS_UNSTRIPPED = 'E_LEAD_TOOLS_UNSTRIPPED' as const;

/** A negotiated host capability is unavailable or unsafe to call. */
export const E_HOST_CAPABILITY_UNAVAILABLE = 'E_HOST_CAPABILITY_UNAVAILABLE' as const;
/** A host call needs a feature its manifest does not declare. */
export const E_HOST_FEATURE_MISSING = 'E_HOST_FEATURE_MISSING' as const;
/** A host argument or native payload failed schema validation. */
export const E_HOST_INPUT_INVALID = 'E_HOST_INPUT_INVALID' as const;
/** The host binary, server, or process is unreachable. */
export const E_HOST_UNREACHABLE = 'E_HOST_UNREACHABLE' as const;
/** The host did not answer in time and no mutation was proven. */
export const E_HOST_TIMEOUT = 'E_HOST_TIMEOUT' as const;
/** The host returned an unknown or unreadable protocol response. */
export const E_HOST_PROTOCOL = 'E_HOST_PROTOCOL' as const;
/** The host understood an operation and reported failure. */
export const E_HOST_OPERATION_FAILED = 'E_HOST_OPERATION_FAILED' as const;
/** Spawn admission does not match the start request. */
export const E_HOST_ADMISSION_MISMATCH = 'E_HOST_ADMISSION_MISMATCH' as const;
/** A host adapter method threw and core wrapped the fault. */
export const E_HOST_ADAPTER_FAULT = 'E_HOST_ADAPTER_FAULT' as const;

/**
 * E_WORKER_REPORT_PROOF — a worker's `WorkerReport` was rejected because its
 * proof does not back its conclusion (no proof entry, or an entry with no
 * command, exit code or artifact).
 *
 * Maps to {@link ExitCode.INVALID_RETURN_MESSAGE} (61) at the CLI boundary.
 *
 * @task T14356
 * @task T14361
 * @epic T14351
 */
export const E_WORKER_REPORT_PROOF = 'E_WORKER_REPORT_PROOF' as const;

/** Check if an exit code represents an error (1-99). */
export function isErrorCode(code: ExitCode): boolean {
  return code >= 1 && code < 100;
}

/** Check if an exit code represents success (0 or 100+). */
export function isSuccessCode(code: ExitCode): boolean {
  return code === 0 || code >= 100;
}

/** Check if an exit code indicates no change (idempotent operation). */
export function isNoChangeCode(code: ExitCode): boolean {
  return code === ExitCode.NO_CHANGE;
}

/** Check if an exit code is recoverable (retry may succeed). */
export function isRecoverableCode(code: ExitCode): boolean {
  const nonRecoverable = new Set<ExitCode>([
    ExitCode.FILE_ERROR,
    ExitCode.DEPENDENCY_ERROR,
    ExitCode.CIRCULAR_REFERENCE,
    ExitCode.CASCADE_FAILED,
    ExitCode.SESSION_CLOSE_BLOCKED,
    ExitCode.VERIFICATION_LOCKED,
    ExitCode.CONTEXT_WARNING,
    ExitCode.CONTEXT_CAUTION,
    ExitCode.CONTEXT_CRITICAL,
    ExitCode.CONTEXT_EMERGENCY,
    ExitCode.CONTEXT_STALE,
    ExitCode.AUTONOMOUS_BOUNDARY,
    ExitCode.HANDOFF_REQUIRED,
    ExitCode.NEXUS_PERMISSION_DENIED,
    ExitCode.NEXUS_REGISTRY_CORRUPT,
    ExitCode.CIRCULAR_VALIDATION,
    ExitCode.LIFECYCLE_TRANSITION_INVALID,
    ExitCode.ARTIFACT_TYPE_UNKNOWN,
    ExitCode.ARTIFACT_ROLLBACK_FAILED,
    ExitCode.DIGEST_MISMATCH,
  ]);

  if (!isErrorCode(code)) return false;
  return !nonRecoverable.has(code);
}

/** Human-readable name for an exit code. */
export function getExitCodeName(code: ExitCode): string {
  return ExitCode[code] ?? 'UNKNOWN';
}

/**
 * `Symbol.for` key of the process-wide set of live worker threads that core
 * `exitProcess` stops, within a deadline, before it exits (T14670).
 *
 * `process.exit` joins every live worker thread with no timeout, so a worker
 * blocked in native code hangs the exit forever. Packages that cannot import
 * core (nexus) add their workers to `globalThis[Symbol.for(key)]`, a
 * `Set<Worker>`, and remove them on `exit`. It lives here, not in `jobs`,
 * because every CLI path already loads this module (gate 39 module budgets).
 */
export const EXIT_WORKER_REGISTRY_KEY = 'cleo.exitWorkers';

// ---------------------------------------------------------------------------
// Error recovery contract (T14867): whether retrying the same command can
// work, and the exact next command to run.
//
// Evidence (Mac mini, 2026-12-13): 319 of 511 failed `cleo` calls were retried
// unchanged within ten minutes. Agents run whatever command an error hands
// them, so every error output (CLI JSON envelope, human text, dispatch / MCP /
// HTTP / cleo-rpc responses) carries `retryable` and `fix`.
//
// This is the data half: the types and the classification tables. The
// resolver that applies them is `resolveErrorRecovery` in
// `@cleocode/core/errors` (contracts is types-only, arch gate 10). Both live in
// modules every CLI path already loads (gate 39 module budgets).
//
// Resolution order:
//   1. an explicit `retryable` on the error wins;
//   2. RETRYABLE_BY_CODE_NAME by code name, then
//      NON_RETRYABLE_CODE_NAME_PREFIXES;
//   3. RETRYABLE_EXIT_CODES by numeric exit code;
//   4. otherwise `false`: a blind retry is the failure mode being removed.
// ---------------------------------------------------------------------------

/**
 * What a caller knows about a failed operation when it resolves recovery.
 *
 * @task T14867
 */
export interface ErrorRecoveryInput {
  /** Stable code name (e.g. `E_NOT_FOUND`, `E_NEXUS_INDEX_STALE`). */
  readonly codeName?: string;
  /** The error's `code`: a code name string or a numeric exit code. */
  readonly code?: string | number;
  /** Numeric process exit code, when known. */
  readonly exitCode?: number;
  /** Explicit retryability set by the code that raised the error; wins. */
  readonly retryable?: boolean;
  /** The fix the error carried, if any (a string is trimmed; others ignored). */
  readonly fix?: unknown;
}

/**
 * The recovery block every error output carries.
 *
 * @task T14867
 */
export interface ErrorRecovery {
  /** `true` only when repeating the SAME command unchanged can succeed. */
  readonly retryable: boolean;
  /** The exact next command (or instruction) to run, or `null` when none is known. */
  readonly fix: string | null;
}

/**
 * Retryability by stable code name. `true` marks transient refusals (a lock,
 * a busy store, a resource deferral, a rate limit) that the same command can
 * pass once the condition clears; `false` marks refusals no unchanged retry
 * can pass.
 *
 * @task T14867
 */
export const RETRYABLE_BY_CODE_NAME: Readonly<Record<string, boolean>> = {
  // Transient: the same command can succeed once the condition clears.
  E_LOCK_TIMEOUT: true,
  E_STORE_IN_USE: true,
  E_STORE_RESTORING: true,
  E_RESOURCE_DEFERRED: true,
  E_RESOURCE_BACKPRESSURE: true,
  E_RESOURCE_EXTERNAL_PRESSURE: true,
  E_GATE_ADMISSION_REFUSED: true,
  E_CONCURRENT_MODIFICATION: true,
  E_RATE_LIMIT: true,
  E_RATE_LIMITED: true,
  E_RATE_LIMIT_EXCEEDED: true,
  E_TIMEOUT: true,
  E_BUSY: true,
  // Never: the command or the state must change first.
  E_NEXUS_INDEX_STALE: false,
  E_UNKNOWN_FLAG: false,
  E_INVALID_INPUT: false,
  E_INVALID_OPERATION: false,
  E_MISSING_PARAMS: false,
  E_NOT_FOUND: false,
  E_DB_CORRUPT: false,
  E_FIELD_NOT_FOUND: false,
  E_FLAG_REMOVED: false,
};

/**
 * Code-name prefixes that are never retryable unchanged (validation refusals:
 * `E_VALIDATION`, `E_VALIDATION_FAILED`, …).
 *
 * @task T14867
 */
export const NON_RETRYABLE_CODE_NAME_PREFIXES: readonly string[] = ['E_VALIDATION'];

/**
 * Numeric exit codes whose class is transient (lock contention, concurrent
 * writers, machine admission). Every other exit code is not retryable unless
 * its code name or the error itself says so.
 *
 * @task T14867
 */
export const RETRYABLE_EXIT_CODES: ReadonlySet<number> = new Set<number>([
  ExitCode.LOCK_TIMEOUT,
  ExitCode.CONCURRENT_MODIFICATION,
  ExitCode.ID_COLLISION,
  ExitCode.GATE_ADMISSION_REFUSED,
]);

/**
 * Runnable default fix by code name, used only when the error carries none.
 *
 * @task T14867
 */
export const DEFAULT_FIX_BY_CODE_NAME: Readonly<Record<string, string>> = {
  E_DB_CORRUPT: 'cleo doctor repair-store',
  E_NEXUS_INDEX_STALE: 'cleo nexus analyze',
};
