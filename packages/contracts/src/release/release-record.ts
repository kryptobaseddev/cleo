/**
 * What a project needs to run a release and to undo it (T16551).
 *
 * Kept on the release row of any project, also one that publishes no package.
 *
 * @task T16551
 */

/** How to undo a release: the command and what it goes back to, or why there is no way back. */
export type ReleaseRollbackPlan = { command: string; target: string } | { none: string };

/** The operational part of a release record. Every field is optional until the release is live. */
export interface ReleaseOperations {
  /** The version the platform itself gives the live build. */
  liveVersion?: string;
  /** Where it runs: ids of the places, apps, services or environments. */
  targets?: string[];
  /** The file that was published. */
  buildFile?: string;
  /** Who approved the release and how. A note for the reader, never a grant. */
  approval?: { by: string; how: string };
  /** Result of the smoke test. */
  smoke?: string;
  /** Whether and how running servers were restarted. */
  restart?: string;
  /** Required before the release is live. */
  rollback?: ReleaseRollbackPlan;
  /** Data checks made after the release, with their results. */
  dataChecks?: string[];
  /** Open follow-ups. A task id counts as open until that task is finished. */
  followUps?: string[];
  /** Fields of this project alone. */
  extra?: Record<string, string | number | boolean>;
  /** When the release was last recorded as live (ISO-8601 UTC). Set by `cleo release record --live`. */
  liveAt?: string;
}

/** Input of `cleo release record`: a given field replaces the stored one, null clears it. */
export type ReleaseRecordInput = {
  [K in keyof Omit<ReleaseOperations, 'liveAt'>]?: ReleaseOperations[K] | null;
} & {
  /** The released commit. */
  commit?: string;
  /** When it was published (ISO-8601). */
  publishedAt?: string;
};

/** The live release as `cleo resume` and the lead board show it. */
export interface LiveRelease {
  version: string;
  /** When it was recorded as live. */
  liveAt: string;
  /** A later version shipped without being recorded as live, so this one may be out of date. */
  notice?: string;
  liveVersion?: string;
  commit?: string;
  /** Left out when it is long or there is no room. `read` prints it. */
  rollback?: ReleaseRollbackPlan;
  /** `items` may hold fewer rows than `count`. */
  openFollowUps: { count: number; items: string[] };
  /** Prints the whole record. */
  read: string;
}
