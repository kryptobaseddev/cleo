/**
 * What `cleo session ready` answers (T16612).
 *
 * @task T16612
 */

/**
 * `stored`: CLEO holds it. `none`: there is none, and none is needed. `check`: CLEO cannot judge
 * it, so the agent must. `missing`: a fresh session would not find it.
 */
export type SessionReadyState = 'stored' | 'none' | 'check' | 'missing';

/** One thing a fresh session needs, and whether it would find it. */
export interface SessionReadyItem {
  /** What it is, in plain words. */
  what: string;
  /** Whether a fresh session would find it. */
  state: SessionReadyState;
  /** What was found. */
  detail: string;
  /** When it was stored (ISO-8601). */
  at?: string;
  /** The command that prints it. */
  read?: string;
  /** The command that stores it. */
  fix?: string;
}

/** The work one seat holds in the project. */
export interface SessionReadySeat {
  /** Agent name, or the session id of a seat without one. */
  seat: string;
  /** Set for the caller's own seat. */
  own?: true;
  /** When the seat last ran `cleo save`, or null when it never did. */
  savedAt: string | null;
  /** Its tasks in flight, each with the time of its last note since the claim, or null. */
  tasks: { id: string; notedAt: string | null }[];
}

/** Whether a fresh session could go on from here. A report about storage, never leave to end. */
export interface SessionReady {
  /** `ready`: all is stored. `check`: nothing is known to be missing. `not-ready`: something is. */
  state: 'ready' | 'check' | 'not-ready';
  /** The answer in one line. */
  line: string;
  /** The seat the answer is for, or null when the caller cannot be told. */
  seat: string | null;
  /** Missing first, then what the agent must judge, then the rest. */
  items: SessionReadyItem[];
  /** The caller's seat, then every other one with a running claim. */
  seats: SessionReadySeat[];
  /** What `cleo resume` would print to the next session of this seat. */
  firstRead: {
    /** What that view leaves out or marks as uncertain, each with its command. */
    gaps: string[];
    /** The view as it is cut. For the long project board, only the part above the task list. */
    view: object;
  };
}
