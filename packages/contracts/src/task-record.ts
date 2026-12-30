/**
 * TaskRecord — string-widened version of Task for JSON serialization in dispatch/LAFS layer.
 *
 * Union-typed fields (status, priority, origin, etc.) are widened to string
 * so that the dispatch layer does not need to validate enum membership.
 *
 * @task T4657
 * @epic T4654
 */

import type { AcceptanceItem, TaskClaim, TaskVerification } from './task.js';

/** Omitted source fields and their UTF-8 serialized sizes on partial records. */
export interface RecordProjectionDisclosure {
  /** Absence means this projection did not omit any source fields. */
  _withheld?: Record<string, number>;
}

/** Per-result retrieval basis; never implies semantic or runtime-call completeness. */
export interface TaskMatch {
  /** Actual reason this row matched, including explicitly requested fuzzy fallback. */
  kind: 'lexical' | 'fuzzy' | 'exact' | 'id' | 'filter';
  /** Source fields that support this match. */
  fields: Array<'title' | 'description' | 'notes' | 'id'>;
  /** Query terms present literally in those fields (empty for fuzzy-only matches). */
  terms: string[];
  /** Human-readable ranking basis without exposing hidden source content. */
  reason: string;
}

/** A single task relation entry (string-widened version). */
export interface TaskRecordRelation {
  taskId: string;
  type: string;
  reason?: string;
}

/** Validation history entry. */
export interface ValidationHistoryEntry {
  round: number;
  agent: string;
  result: string;
  timestamp: string;
}

/** Compact relation/document counts surfaced on default `cleo show` MVI output. */
export interface TaskRecordRelationCounts {
  /** Direct dependencies declared by the task. */
  depends: number;
  /** Explicit blockedBy entries on the task record. */
  blockedBy: number;
  /** Non-dependency task relation links. */
  relates: number;
  /** Direct child tasks. */
  children: number;
  /** Docs attachments linked to the task. */
  docs: number;
}

/** One goal of a task that a split or combine made or ended (T16624). */
export interface TaskRecordGoalMove {
  /** The goal's id. */
  goal: string;
  /** The runtime's state of its run. */
  status: string;
  /** Goals its criteria stood in first. */
  from?: string[];
  /** Goals its criteria moved to. */
  became?: string[];
}

/** String-widened Task for JSON serialization in dispatch/LAFS layer. */
export interface TaskRecord extends RecordProjectionDisclosure {
  /** Search provenance when this full record is returned by task search. */
  match?: TaskMatch;
  /** Slug of the task's current plan, when task search found one: `cleo docs fetch <slug>`. */
  plan?: string;
  id: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  type?: string;
  phase?: string;
  createdAt: string;
  updatedAt: string | null;
  completedAt?: string | null;
  cancelledAt?: string | null;
  parentId?: string | null;
  position?: number | null;
  positionVersion?: number;
  depends?: string[];
  relates?: TaskRecordRelation[];
  files?: string[];
  /** Canonical text criteria and typed gates, preserved in full record projections. */
  acceptance?: AcceptanceItem[];
  notes?: string[];
  /** Explicit tasks.show projection. The original notes remain available in full. */
  notePage?: {
    items: string[];
    total: number;
    nextBeforeNote: number | null;
    /** Records after this page and the next contiguous tasks.show read, oldest first. */
    newer?: {
      count: number;
      params: { taskId: string; recentNotes: number; beforeNote: number };
    };
  };
  labels?: string[];
  size?: string | null;
  epicLifecycle?: string | null;
  noAutoComplete?: boolean | null;
  verification?: TaskVerification | null;
  origin?: string | null;
  createdBy?: string | null;
  validatedBy?: string | null;
  testedBy?: string | null;
  lifecycleState?: string | null;
  validationHistory?: ValidationHistoryEntry[];
  blockedBy?: string[];
  /** Compact counts for relationships and docs, kept in default MVI projection. */
  relationCounts?: TaskRecordRelationCounts;
  /** Goals for this task that were split or combined: where they came from, what they became (T16624). */
  goalMoves?: TaskRecordGoalMove[];
  cancellationReason?: string;
  /** Why the task was cancelled (T14267). */
  cancellationKind?: string;
  /** The task that replaced this cancelled one (T14267). */
  replacedBy?: string;
  /** RCASD-IVTR+C pipeline stage. @task T060 */
  pipelineStage?: string | null;
  /**
   * Task kind axis — intent of work (string-widened from {@link TaskKind}).
   * Values: work | research | experiment | bug | spike | release
   * DB column is named `role` (T9067 deferral).
   * @task T944
   * @task T9072
   */
  kind?: string | null;
  /**
   * Task scope axis — granularity of work (string-widened from {@link TaskScope}).
   * Values: project | feature | unit
   * @task T944
   */
  scope?: string | null;
  /**
   * Bug severity (string-widened from {@link TaskSeverity}).
   * Only valid when role='bug'. OWNER-WRITE-ONLY.
   * Values: P0 | P1 | P2 | P3
   * @task T944
   */
  severity?: string | null;
  /** Who or what the task is waiting on (T14921): owner | person | pr | lab | ci. */
  waitingOn?: string | null;
  /** The party or condition that ends the wait (T14997). */
  waitingFor?: string | null;
  /** When to look at the wait again, ISO-8601 (T14997). */
  waitingUntil?: string | null;
  /**
   * The agent work lease held on this task (T12502); absent when unclaimed.
   * Surfaced so `cleo show` reads back what `cleo claim` wrote (T14165).
   */
  claim?: TaskClaim;
}

/**
 * Minimal task representation for find results.
 *
 * Includes depends, type, and size by default so agents can determine
 * task readiness without N+1 show calls.
 * @task T091
 */
export interface MinimalTaskRecord extends RecordProjectionDisclosure {
  /** Search provenance when this record is a search result. */
  match?: TaskMatch;
  /** Slug of the task's current plan, when it has one: `cleo docs fetch <slug>` (T16616). */
  plan?: string;
  id: string;
  title: string;
  status: string;
  priority: string;
  parentId?: string | null;
  /** Dependency IDs — agents need this to determine task readiness. @task T091 */
  depends?: string[];
  /** Task type — epic (coordinate), task (execute), or subtask (detail). @task T091 */
  type?: string;
  /** Scope size estimate — helps agents decide if decomposition is needed. @task T091 */
  size?: string;
  /**
   * Bug severity axis — P0|P1|P2|P3 (string-widened). Surfaced so the unified
   * urgency surface (`cleo find --urgent`) can identify P0/P1 rows without a
   * follow-up `cleo show` per row.
   * @task T9905
   */
  severity?: string | null;
}
