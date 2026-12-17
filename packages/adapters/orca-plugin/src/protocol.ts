/**
 * Panel <-> worker contract of the CLEO Orca plugin (T14462, T14451).
 *
 * `src/panel.tsx` and `src/worker.ts` both read these types. The plugin folder
 * is self-contained by Orca's packaging rules (no bundler, no `node_modules`),
 * so it cannot import `@cleocode/contracts`: the worker treats every CLI
 * envelope as untrusted JSON and narrows it into the view types below.
 *
 * Everything here is a `type` alias (never an `interface`) so each payload
 * stays assignable to Orca's JSON value type.
 */

/** The views of the CLEO panel, as its tabs name them. */
export type PanelView = 'tasks' | 'waves' | 'portfolio' | 'agents';

/** Epic status the panel filters the top-level list by; `all` sends no filter. */
export type TaskStatusFilter = 'active' | 'pending' | 'blocked' | 'done' | 'all';

/**
 * The explicit workspace choice: Orca's workspace id plus the host and path it
 * named when the person chose it. The worker re-checks all three against a
 * fresh `workspace.list` before every read.
 */
export type WorkspaceSelection = {
  id: string;
  hostId: string | null;
  path: string;
};

/** One row of the workspace picker. */
export type WorkspaceOption = WorkspaceSelection & {
  name: string;
  branch: string | null;
  /** Picker text; carries the path when two workspaces share a name. */
  label: string;
  /** Why CLEO cannot be read there, or `null` when the workspace is selectable. */
  blocked: 'remote' | 'duplicate-id' | null;
  /** True for the one workspace the focused Orca workspace matches exactly. */
  focused: boolean;
};

/** How Orca's focused workspace relates to the listed workspaces. */
export type FocusHint = {
  /** Display name of the focused workspace, or `null` when none is focused. */
  name: string | null;
  /**
   * The `workspace.list` id Orca gave for the focused workspace (host API 1.7 and later), or
   * `null` when Orca named none and the focus could only be matched by name and branch.
   */
  workspaceId: string | null;
  /** Listed workspaces matching it; above 1 the focus is ambiguous. */
  matches: number;
};

/** Why a read produced no data. */
export type CleoFailureCode =
  | 'cleo-missing'
  | 'not-a-project'
  | 'timeout'
  | 'cancelled'
  | 'malformed-envelope'
  | 'output-too-large'
  | 'cli-error'
  | 'workspace-unavailable'
  | 'workspace-remote'
  | 'workspace-changed'
  | 'invalid-request'
  | 'host-error';

/** A read that failed, with a message safe to show as is. */
export type CleoFailure = {
  ok: false;
  code: CleoFailureCode;
  message: string;
};

/** Answer to `cleo.workspaces`. */
export type WorkspaceList = {
  ok: true;
  workspaces: WorkspaceOption[];
  /** Orca listed only part of its workspaces. */
  truncated: boolean;
  focus: FocusHint;
};

/** One task or epic as the tree shows it. */
export type TaskRow = {
  id: string;
  title: string;
  status: string;
  type: string;
  priority: string | null;
  parentId: string | null;
};

/** Input of `cleo.tasks`: epics of a workspace, or the children of one task. */
export type TaskListRequest = {
  selection: WorkspaceSelection;
  /** Lists this task's direct children; omitted lists epics. */
  parentId?: string;
  /** Applies to the epic list only. */
  status?: TaskStatusFilter;
  /** Rows to skip, for the page after a truncated one. */
  offset?: number;
};

/** Answer to `cleo.tasks`: one bounded page. */
export type TaskPage = {
  ok: true;
  tasks: TaskRow[];
  /** Rows matching the filter in the store. */
  matched: number;
  /** More rows match than this page (and the ones before it) returned. */
  truncated: boolean;
  offset: number;
};

/** One acceptance criterion and the gates whose evidence names it. */
export type AcceptanceRow = {
  alias: string;
  text: string;
  /** Gates carrying a `satisfies` atom for this criterion. */
  gates: string[];
};

/** One evidence gate of a task. */
export type GateRow = {
  gate: string;
  passed: boolean;
  /** Evidence atom kinds recorded for the gate, e.g. `commit, files, satisfies x2`. */
  atoms: string;
  capturedAt: string | null;
};

/** The worker claim CLEO holds on a task. */
export type WorkerClaim = {
  agentId: string | null;
  sessionId: string | null;
  claimedAt: string | null;
  leaseExpiresAt: string | null;
};

/** Input of `cleo.task`. */
export type TaskDetailRequest = {
  selection: WorkspaceSelection;
  taskId: string;
};

/** Answer to `cleo.task`: one task with acceptance, evidence and worker state. */
export type TaskDetail = {
  ok: true;
  task: TaskRow & {
    description: string;
    size: string | null;
    pipelineStage: string | null;
    /** Direct children, from CLEO's relation counts. */
    children: number;
    updatedAt: string | null;
  };
  acceptance: AcceptanceRow[];
  gates: GateRow[];
  /** CLEO's own verdict that every gate passed. */
  verificationPassed: boolean;
  /** `null` when no worker holds the task. */
  claim: WorkerClaim | null;
  nextAction: string | null;
};

/** Task counts of one CLEO project by status, from `cleo dash`. */
export type StatusCounts = {
  pending: number;
  active: number;
  blocked: number;
  done: number;
  /** Pending, active and blocked: the work still open. */
  open: number;
};

/** Input of the requests that read or act on one chosen workspace. */
export type WorkspaceRequest = { selection: WorkspaceSelection };

/** Answer to `cleo.summary`: the CLEO project of a workspace, its counts and current task. */
export type ProjectSummary = {
  ok: true;
  /** CLEO's name for the project. */
  project: string;
  counts: StatusCounts;
  /** The task CLEO records as current, or `null` when there is none. */
  current: TaskRow | null;
  /** Every task the summary named, with its status: the current, blocked and recent ones. */
  seen: TaskRow[];
};

/** One registered CLEO project as the portfolio shows it. */
export type PortfolioRow = {
  projectId: string;
  name: string;
  /** Its checkout on this machine, or `null` when it has none here. */
  path: string | null;
  /** `null` when it could not be counted (no checkout here, or the read failed). */
  counts: StatusCounts | null;
  /** Why it was not counted, or `null`. */
  note: string | null;
  /** The Orca workspace that shows the checkout, or `null` when Orca has none. */
  workspaceId: string | null;
  /** Whether Orca lists a project at the checkout's path. */
  inOrca: boolean;
};

/** Answer to `cleo.portfolio`. */
export type Portfolio = {
  ok: true;
  projects: PortfolioRow[];
  /** Projects in CLEO's registry. */
  total: number;
  /** The registry held more projects than one read returns. */
  truncated: boolean;
};

/** Input of `cleo.openWorkspace`. */
export type OpenWorkspaceRequest = { workspaceId: string };

/** Answer to a request that changed something and has nothing else to say. */
export type Done = { ok: true };

/** One task of a dependency wave. */
export type WaveTask = {
  id: string;
  title: string;
  status: string;
  /** No open dependency holds it and it is pending or active. */
  ready: boolean;
  /** The dependencies that still hold it. */
  blockedBy: string[];
};

/** One dependency wave of an epic. */
export type Wave = {
  number: number;
  status: string;
  tasks: WaveTask[];
};

/** Input of `cleo.waves`. */
export type WavesRequest = { selection: WorkspaceSelection; epicId: string };

/** Answer to `cleo.waves`: the epic's tasks in dependency waves, from `cleo deps waves`. */
export type WavePlan = {
  ok: true;
  epicId: string;
  waves: Wave[];
  totalTasks: number;
  /** More tasks than the panel draws; the rest are left out. */
  truncated: boolean;
};

/** A task write the plugin offers. `complete` and `block` are confirmed before they run. */
export type TaskAction = 'start' | 'complete' | 'block' | 'note';

/** Input of `cleo.action`. */
export type TaskActionRequest = {
  selection: WorkspaceSelection;
  taskId: string;
  action: TaskAction;
  /** The note, or the reason a task is blocked. */
  text?: string;
};

/** Answer to `cleo.action`. */
export type TaskActionResult = { ok: true; taskId: string; action: TaskAction };

/** One agent running in a workspace, from Orca's `agents.list`. */
export type AgentRow = {
  /** Its terminal, or a stand-in key when Orca names none. */
  key: string;
  terminalId: string | null;
  agent: string | null;
  title: string | null;
  state: 'working' | 'blocked' | 'waiting' | 'done';
  /** Epoch ms the state began. */
  since: number;
  /** The task Orca dispatched it with, if any. */
  task: string | null;
};

/** One past agent session in a workspace, from Orca's `agent.listSessions`. */
export type SessionRow = {
  sessionId: string;
  agent: string;
  title: string;
  /** Epoch ms of its last activity. */
  updatedAt: number;
  /** An Orca terminal here runs it now. */
  running: boolean;
  /** `agent.resume` can resume this agent by id. */
  resumable: boolean;
};

/** Answer to `cleo.agents`. */
export type AgentsView = {
  ok: true;
  agents: AgentRow[];
  sessions: SessionRow[];
  sessionsTruncated: boolean;
  /** Why past sessions could not be read (the agents above still were), or `null`. */
  sessionsError: string | null;
  /** Agent names the "launch on task" action offers. */
  launchable: string[];
};

/** Input of `cleo.resume`. */
export type ResumeRequest = { selection: WorkspaceSelection; sessionId: string; agent: string };

/** Input of `cleo.launch`: start an agent in the workspace, on one task. */
export type LaunchRequest = { selection: WorkspaceSelection; taskId: string; agent: string };

/** Answer to `cleo.resume` and `cleo.launch`. */
export type AgentStarted = { ok: true; terminalId: string; started: boolean };

declare module 'orca' {
  interface PluginRequests {
    /** Orca's workspaces as picker rows; remote ones are listed but blocked. */
    'cleo.workspaces': { output: WorkspaceList | CleoFailure };
    /** One bounded `cleo list` page for the chosen local workspace. */
    'cleo.tasks': { input: TaskListRequest; output: TaskPage | CleoFailure };
    /** One bounded `cleo show --full` for the chosen local workspace. */
    'cleo.task': { input: TaskDetailRequest; output: TaskDetail | CleoFailure };
    /** `cleo dash` for the chosen local workspace: counts and the current task. */
    'cleo.summary': { input: WorkspaceRequest; output: ProjectSummary | CleoFailure };
    /** `cleo deps waves` for one epic of the chosen local workspace. */
    'cleo.waves': { input: WavesRequest; output: WavePlan | CleoFailure };
    /** Every registered CLEO project, counted and joined to Orca's projects and workspaces. */
    'cleo.portfolio': { output: Portfolio | CleoFailure };
    /** Shows one Orca workspace, as clicking it in the sidebar does. */
    'cleo.openWorkspace': { input: OpenWorkspaceRequest; output: Done | CleoFailure };
    /** One task write (start, complete, block, note) in the chosen local workspace. */
    'cleo.action': { input: TaskActionRequest; output: TaskActionResult | CleoFailure };
    /** The agents and past agent sessions of the chosen workspace. */
    'cleo.agents': { input: WorkspaceRequest; output: AgentsView | CleoFailure };
    /** Resumes a past agent session in the chosen workspace. */
    'cleo.resume': { input: ResumeRequest; output: AgentStarted | CleoFailure };
    /** Starts an agent in the chosen workspace on one task, with `CLEO_TASK_ID` set. */
    'cleo.launch': { input: LaunchRequest; output: AgentStarted | CleoFailure };
  }
  interface PluginPanelEvents {
    /** Posted by the `cleo.refresh` palette command: open panels reload. */
    'cleo.refresh': { requestedAt: number };
    /** The focused Orca workspace changed; a panel that follows focus reloads. */
    'cleo.focus': { workspaceId: string | null };
    /** An agent changed status in some workspace; an open agents view reloads. */
    'cleo.agents': { workspaceId: string | null };
    /** A command or the worker's poll asks open panels to show a view. */
    'cleo.view': { view: PanelView };
    /** CLEO data changed through the plugin (a task write) or between polls. */
    'cleo.changed': { reason: 'write' | 'poll' };
  }
}
