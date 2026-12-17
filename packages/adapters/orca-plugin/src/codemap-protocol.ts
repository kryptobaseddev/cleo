import type { WorkspaceSelection } from './protocol.ts';

/** Navigation addresses are relative to a single workspace. */
export type CodeLocation = {
  mode: 'tree' | 'search' | 'file' | 'context' | 'impact' | 'links';
  value: string;
  offset?: number;
};

/** Each row has at most one destination. */
export type CodeRow = { title: string; description: string; target?: CodeLocation; task?: string };

/** Display projection of a Nexus read. */
export type CodePage = {
  title: string;
  note: string;
  rows: CodeRow[];
  source?: string;
  next?: CodeLocation;
};

declare module 'orca' {
  interface PluginRequests {
    'cleo.codeMap': {
      input: CodeLocation & { selection: WorkspaceSelection; reload?: boolean };
      output: CodePage;
    };
  }
}
