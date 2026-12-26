import type { CleoFailure, WorkspaceSelection } from './protocol.ts';

/** Project knowledge collections available for browsing or search. */
export type Collection = 'brain' | 'decision' | 'lesson' | 'docs';

/** A page index refers to results unless an individual record is requested. */
export type KnowledgeRequest = {
  selection: WorkspaceSelection;
  collection: Collection;
  query: string;
  page: number;
  id?: string;
};

/** Only display metadata leaves the worker before a record is opened. */
export type KnowledgeRow = { id: string; title: string; description: string; tasks: string[] };

/** A bounded page of matches or plain text from one explicit selection. */
export type KnowledgeResult = {
  ok: true;
  rows: KnowledgeRow[];
  body?: string;
  tasks: string[];
  more: boolean;
  notice?: string;
};

declare module 'orca' {
  interface PluginRequests {
    'cleo.knowledge': { input: KnowledgeRequest; output: KnowledgeResult | CleoFailure };
  }
}
