/**
 * /brain/learnings page server load (T990 Wave 1D).
 *
 * @task T990
 * @wave 1D
 */

import type { BrainLearningsResponse } from '$lib/../routes/api/memory/learnings/+server.js';
import type { PageServerLoad } from './$types';

export interface LearningsPageData {
  initial: BrainLearningsResponse | null;
}

export const load: PageServerLoad = async ({ fetch, url }): Promise<LearningsPageData> => {
  try {
    const params = new URLSearchParams(url?.searchParams);
    params.set('limit', '50');
    if (!params.has('offset')) params.set('offset', '0');
    if (!params.has('sort')) params.set('sort', 'created_desc');
    const res = await fetch('/api/memory/learnings?' + params);
    if (!res.ok) return { initial: null };
    const initial = (await res.json()) as BrainLearningsResponse;
    return { initial };
  } catch {
    return { initial: null };
  }
};
