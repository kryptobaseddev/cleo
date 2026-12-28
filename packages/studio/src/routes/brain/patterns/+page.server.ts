/**
 * /brain/patterns page server load (T990 Wave 1D).
 *
 * Initial pass fetches the default patterns list so SSR delivers a
 * populated page. Client-side interactions (filter, sort, paginate)
 * re-issue the same endpoint.
 *
 * @task T990
 * @wave 1D
 */

import type { BrainPatternsResponse } from '$lib/../routes/api/memory/patterns/+server.js';
import type { PageServerLoad } from './$types';

export interface PatternsPageData {
  initial: BrainPatternsResponse | null;
}

export const load: PageServerLoad = async ({ fetch, url }): Promise<PatternsPageData> => {
  try {
    const params = new URLSearchParams(url?.searchParams);
    params.set('limit', '50');
    if (!params.has('offset')) params.set('offset', '0');
    if (!params.has('sort')) params.set('sort', 'created_desc');
    const res = await fetch('/api/memory/patterns?' + params);
    if (!res.ok) return { initial: null };
    const initial = (await res.json()) as BrainPatternsResponse;
    return { initial };
  } catch {
    return { initial: null };
  }
};
