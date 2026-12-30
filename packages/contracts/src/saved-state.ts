/**
 * The present state of an agent, saved in one step and given back on resume (T16577).
 *
 * @task T16577
 */

/** What an agent, a command or a harness hook hands over to be kept. */
export interface SaveStateInput {
  /** Any directory of the project the state belongs to. */
  project: string;
  /** The whole state, in any form. */
  text: string;
  /** Who saves. Default: `CLEO_AGENT_ID`, then the name in the bound session, then its id. */
  agent?: string;
  /** Session it was written in. Default: the caller's own, when it has one. */
  sessionId?: string;
  /** Task the state is mainly about. An unknown one is named in `notes`, never refused. */
  task?: string;
  /**
   * Where the text comes from: `save` (default) for the command, `file:<path>` for a file a hook
   * took in. A save replaces the last one of the same agent and source only.
   */
  source?: string;
  /** What kind of record it is. Default: `state`. Each kind has its own revisions. */
  kind?: string;
  /** Where the text was caught, for a hook. */
  origin?: SavedStateOrigin;
  /**
   * Longest wait for another writer, in milliseconds. When it runs out nothing is reported as
   * saved. Opening the store counts, but cannot be interrupted.
   */
  timeoutMs?: number;
  /** Parts that belong to other projects. Each is stored there, and this save points at it. */
  parts?: readonly SaveStatePart[];
}

/** Where a saved text came from. */
export interface SavedStateOrigin {
  /** Harness the agent runs in. */
  harness?: string;
  /** Tool whose call was caught. */
  tool?: string;
  /** File the text was meant for. */
  path?: string;
}

/** The part of a save that belongs to another project. */
export interface SaveStatePart {
  /** Registered name or absolute root directory of that project. */
  project: string;
  /** What that project needs to know. */
  text: string;
  /** Task of that project the part is about. */
  task?: string;
}

/** Where the part for another project went. */
export interface SavedStatePart {
  /** The project as the caller named it. */
  project: string;
  /** Record id in that project's store. */
  id?: string;
  /** Command that prints it whole. */
  read?: string;
  /** Kept here whole because that project's store could not take it. */
  text?: string;
  /** Why it could not. */
  error?: string;
  /** True when a credential in it was masked. */
  masked?: boolean;
}

/** Tasks, pull requests and runs a saved text names. */
export interface SavedStateLinks {
  /** Task ids of this project. */
  tasks: string[];
  /** Pull request numbers. */
  prs: number[];
  /** GitHub Actions run ids. */
  runs: string[];
}

/** One saved state. */
export interface SavedState {
  /** Record id. */
  id: string;
  /** `state`, unless the caller saved another kind. */
  kind: string;
  /** 1 for the first save of this kind, agent and source, then one more each time. */
  revision: number;
  /** SHA-256 of `text`. */
  digest: string;
  /** Where the text was caught. */
  origin: SavedStateOrigin;
  /** Who may read it once records are shared between devices. */
  visibility: string;
  /** Identity of the project it was saved in. */
  projectId: string | null;
  /** Who saved it. */
  agent: string;
  /** What it replaces when saved again, see {@link SaveStateInput.source}. */
  source: string;
  /** Task it is mainly about. */
  taskId: string | null;
  /** Session it was written in. */
  sessionId: string | null;
  /** When it was saved. */
  createdAt: string;
  /** The whole text. */
  text: string;
  /** What the text names. */
  links: SavedStateLinks;
  /** Parts stored in other projects. */
  parts: SavedStatePart[];
  /** The save this one took the place of. */
  replaces: string | null;
  /** False once a later save took its place. */
  current: boolean;
}

/** A copy of a file the side-file hook stopped or stored. It stays on this computer (T16690). */
export interface SavedCopy {
  /** Id of the copy. */
  id: string;
  /** File the text was meant for. */
  path: string;
  /** What the file's name says it is. */
  kind: string;
  /** Who wrote it. */
  agent: string;
  /** Session it was written in. */
  sessionId: string | null;
  /** 1 for the first text of this file, then one more for each change. */
  revision: number;
  /** When it was kept. */
  createdAt: string;
  /** Command that prints it whole. */
  read: string;
}

/** One saved state on one line. */
export interface SavedStateLine {
  /** Who saved it. */
  agent: string;
  /** What it replaces when saved again, when it is not a save by command. */
  source?: string;
  /** When it was saved. */
  createdAt: string;
  /** First line of the text. */
  text: string;
  /** Command that prints it whole. */
  read: string;
}

/** Saved states as `cleo resume`, `cleo briefing` and a session start show them. */
export interface ResumeSavedStates {
  /** What the asking agent saved last, whole in `cleo resume`. `clipped`: only its start. */
  own?: SavedStateLine & { clipped?: true };
  /** Newest first: other texts of this agent, then, for the lead, those of every other agent. */
  others?: SavedStateLine[];
  /** How many are not shown, and the command that lists them. */
  more?: { count: number; read: string };
  /** Copies of files the side-file hook kept on this computer: how many, and those of the caller. */
  copies?: { count: number; files?: SavedCopy[]; read: string };
}

/** The answer to a save. It is given only once the state is on disk. */
export interface SaveStateResult {
  /** Record id. */
  id: string;
  /** Name of the project it was saved in. */
  project: string;
  /** Who it was saved for. */
  agent: string;
  /** Command that prints it whole. */
  read: string;
  /** Which save of this agent and source it is. */
  revision: number;
  /** SHA-256 of the stored text. */
  digest: string;
  /** False when the last save already said the same: `id` is then that one. */
  changed: boolean;
  /** True when a credential was masked, in the text or in a part: `notes` says where. */
  masked: boolean;
  /** The save it took the place of, still readable by id. */
  replaced?: string;
  /** Where the parts for other projects went. */
  parts?: SavedStatePart[];
  /** What was kept as it is but could not be sorted, or was masked. */
  notes: string[];
}
