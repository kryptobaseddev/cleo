/**
 * What CLEO tells a session whose lead state it does not save (T15942). A leaf, so a plain
 * shell update can tell it without loading the checkpoint modules (T15739).
 */

import { z } from 'zod';
import { pushWarning } from '../output.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { tryCompareAndSetMetaValue } from '../store/sqlite-data-accessor.js';

/** A late notice gives way quickly to other writers. */
const LATE_WRITE_WAIT_MS = 250;

/** What each caller (`<session>:<conversation>`) was last told. `text` is still to be shown. */
const notices = z.record(
  z.string(),
  z.object({
    issuedAt: z.number(),
    code: z.string(),
    state: z.string(),
    text: z.string().optional(),
  }),
);
/** What to tell a caller. `state` says when the same caller is told again. */
export type Notice = { code: string; state: string; text: string };
/** A notice that waited longer than this is checked again before anyone sees it. */
const NOTICE_WAIT_MS = 10 * 60_000;
/** How long, and for how many callers, CLEO remembers what it said. */
const NOTICE_KEPT_MS = 7 * 24 * 60 * 60_000;
const NOTICES_KEPT = 200;

/**
 * Tell each caller once per state that its lead state is not saved (T15942). A notice no
 * response can still carry, after the output budget or at a turn end, waits for the caller's
 * next command. Without `notice` this shows only such a waiting one. `null` forgets the state:
 * the caller is the recorded lead, so losing the seat later is news again.
 */
export async function showNotice(
  root: string,
  caller: string,
  now: number,
  output: AbortSignal | 'closed' | undefined,
  notice?: Notice | null,
): Promise<void> {
  const key = 'lead_binding_warning';
  const accessor = await getTaskAccessor(root);
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await accessor.getMetaValue<unknown>(key);
    const parsed = notices.safeParse(raw);
    const { [caller]: last, ...others } = parsed.success ? parsed.data : {};
    const expired = !!last?.text && now - last.issuedAt >= NOTICE_WAIT_MS;
    if (notice === null ? !last : notice === undefined ? !last?.text || expired : false) return;
    // An unanswered check says nothing new about a caller that already got a notice.
    if (
      notice &&
      last &&
      !expired &&
      (last.state === notice.state || notice.code === 'W_LEAD_SEAT_UNVERIFIED')
    )
      return;
    const next = notice ?? last;
    const shown = output !== 'closed' && !output?.aborted;
    const kept = Object.entries(others)
      .filter(([, { issuedAt }]) => now - issuedAt < NOTICE_KEPT_MS)
      .sort(([, a], [, b]) => b.issuedAt - a.issuedAt)
      .slice(0, NOTICES_KEPT);
    const outcome = await tryCompareAndSetMetaValue(
      root,
      key,
      raw,
      {
        ...Object.fromEntries(kept),
        ...(notice !== null &&
          next && {
            [caller]: {
              issuedAt: now,
              code: next.code,
              state: next.state,
              ...(!shown && { text: next.text }),
            },
          }),
      },
      shown ? {} : { busyTimeoutMs: LATE_WRITE_WAIT_MS },
    );
    // Another caller's notice was stored in between.
    if (outcome === 'superseded') continue;
    if (shown && notice !== null && next?.text)
      pushWarning({ code: next.code, message: next.text });
    return;
  }
}

/** The notice for a session that may be the lead, but whose state CLEO cannot save. */
export function notSavedNotice(because: string, fix: string): Notice {
  return {
    // @sync-invariant none:local-only This advisory refuses nothing. The next command checks again.
    code: 'W_LEAD_SEAT_UNVERIFIED',
    state: because,
    text: `The lead state of this session is not being saved, because ${because}. ${fix} Until then keep each next step with cleo update <task> --note "<next step>".`,
  };
}

/** The notice for a shell that names no agent session, so CLEO cannot tell whether it leads. */
export const NO_CONVERSATION: Notice = notSavedNotice(
  'this shell has no single agent session id to compare with the live lead',
  'If you lead this project, run cleo from inside the agent session that cleo session board --lead names.',
);
