// `orca plugin check` renders the panel once per scenario, with Orca's own runtime and checks.
// It is the plugin's rendering proof: the decisions behind each state are tested by the vitest
// suite in packages/adapters, which CI runs. Every scenario stands in for the
// worker's CLEO reads (`requests`), so check never starts a `cleo` process; `remoteOnly` leaves
// `cleo.workspaces` to the real worker over the stand-in host's workspace list.
import { defineCheck } from 'orca/testing';
import type { WorkspaceList, WorkspaceOption, WorkspaceSelection } from './protocol.ts';

const CHOSEN: WorkspaceSelection = { id: 'ws-app', hostId: 'local', path: '/work/app' };
const LOCAL: WorkspaceOption = {
  ...CHOSEN,
  name: 'app',
  branch: 'main',
  label: 'app — /work/app',
  blocked: null,
  focused: false,
};
const TWIN: WorkspaceOption = {
  ...LOCAL,
  id: 'ws-twin',
  path: '/work/app-2',
  label: 'app — /work/app-2',
};
const REMOTE: WorkspaceOption = {
  id: 'ws-ssh',
  hostId: 'ssh:build',
  path: '/srv/app',
  name: 'server',
  branch: 'main',
  label: 'server (remote: ssh:build)',
  blocked: 'remote',
  focused: false,
};

const listing = (workspaces: WorkspaceOption[], matches = 0): WorkspaceList => ({
  ok: true,
  workspaces,
  truncated: false,
  focus: { name: matches > 0 ? 'app' : null, matches },
});

export default defineCheck({
  manualWorkspace: {
    persisted: { plugin: { selection: CHOSEN, follow: false } },
    requests: {
      'cleo.workspaces': {
        ...listing([LOCAL, { ...TWIN, focused: true }]),
        focus: { workspaceId: TWIN.id, name: TWIN.name, matches: 1 },
      },
    },
  },
  followFocus: {
    persisted: { plugin: { selection: CHOSEN, task: 'T100' } },
    requests: {
      'cleo.workspaces': {
        ...listing([LOCAL, { ...TWIN, focused: true }]),
        focus: { workspaceId: TWIN.id, name: TWIN.name, matches: 1 },
      },
    },
  },
  noWorkspaces: { requests: { 'cleo.workspaces': listing([]) } },
  ambiguousFocus: { requests: { 'cleo.workspaces': listing([LOCAL, TWIN, REMOTE], 2) } },
  remoteOnly: {
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-ssh',
            kind: 'worktree',
            name: 'server',
            path: '/srv/app',
            branch: 'main',
            hostId: 'ssh:build',
          },
        ],
        truncated: true,
      },
      'workspace.readContext': null,
    },
  },
});
