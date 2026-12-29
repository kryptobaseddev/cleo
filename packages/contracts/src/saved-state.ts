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
  /** Who saves. Default: `CLEO_AGENT_ID`, then the bound session. */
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
  /** Parts that belong to other projects. Each is stored there, and this save points at it. */
  parts?: readonly SaveStatePart[];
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

/** Saved states as `cleo resume` shows them, ahead of everything older. */
export interface ResumeSavedStates {
  /** The newest state of the asking agent. `clipped` when only its start is shown. */
  own?: Omit<SavedStateLine, 'source'> & { clipped?: true };
  /** Newest first: other states of this agent, then those of every other agent. */
  others?: SavedStateLine[];
  /** How many more there are, and the command that lists them. */
  more?: { count: number; read: string };
}

/** The answer to a save. It is given only once the state is on disk. */
export interface SaveStateResult {
  /** Record id. */
  id: string;
  /** Who it was saved for. */
  agent: string;
  /** Command that prints it whole. */
  read: string;
  /** The save it took the place of, still readable by id. */
  replaced?: string;
  /** Where the parts for other projects went. */
  parts?: SavedStatePart[];
  /** What was kept as it is but could not be sorted, or was masked. */
  notes: string[];
}
