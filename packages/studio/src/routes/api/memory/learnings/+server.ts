import type { LearningDetail } from '@cleocode/contracts/memory';
import { browseMemoryRecords } from '@cleocode/core/memory/brain-search';
import { json } from '@sveltejs/kit';
import { withStudioReadSnapshot } from '$lib/server/db/connections.js';
import type { RequestHandler } from './$types';

export type { LearningRecord } from '@cleocode/contracts';

/** One filtered, ordered page of learnings from the selected project. */
export interface BrainLearningsResponse {
  learnings: LearningDetail[];
  total: number;
  filtered: number;
}

/** Only read the selected project's existing memory store. */
export const GET: RequestHandler = ({ locals, url }) => {
  const empty: BrainLearningsResponse = { learnings: [], total: 0, filtered: 0 };
  try {
    const result = withStudioReadSnapshot(locals.projectCtx.brainDbPath, (db) => {
      db.exec('BEGIN');
      return browseMemoryRecords(db, 'learnings', new Map(url.searchParams));
    });
    return json(result ?? empty);
  } catch {
    return json(empty, { status: 503 });
  }
};
