/**
 * What CLEO tells a session whose lead state it does not save (T15942). A leaf, so a plain
 * shell update can tell it without loading the checkpoint modules (T15739).
 */

import { z } from 'zod';
import { pushWarning } from '../output.js';
import { trackBackgroundOp } from '../store/background-ops.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { tryCompareAndSetMetaValue } from '../store/sqlite-data-accessor.js';

/** A notice gives way quickly to other writers. */
const WRITE_WAIT_MS = 250;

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
type Notices = z.infer<typeof notices>;
/** What to tell a caller. `state` says when the same caller is told again. */
export type Notice = { code: string; state: string; text: string };
/** A notice that waited longer than this is checked again before anyone sees it. */
const NOTICE_WAIT_MS = 10 * 60_000;
/** How long, and for how many callers, CLEO remembers what it said. */
const NOTICE_KEPT_MS = 7 * 24 * 60 * 60_000;
const NOTICES_KEPT = 200;

/**
 * Tell each caller once per state that its lead state is not saved (T15942). The text stays
 * stored until an output that carries it was written, so a `--field` call, a closed output or
 * a turn end leaves it for the caller's next command. Without `notice` this shows only such a
 * waiting one. `null` forgets the state: the caller is the recorded lead, so losing the seat
 * later is news again.
 */
export async function showNotice(
  root: string,
  caller: string,
  now: number,
  output: AbortSignal | 'closed' | undefined,
  notice?: Notice | null,
): Promise<void> {
  const show = ({ code, state, text }: Notice) => {
    if (output !== 'closed' && !output?.aborted)
      pushWarning({ code, message: text }, () => {
        void trackBackgroundOp(markShown(root, caller, state));
      });
  };
  await changeNotices(root, now, (all) => {
    const { [caller]: last, ...others } = all;
    if (notice === null) return last && { next: others };
    const waiting = last?.text && now - last.issuedAt < NOTICE_WAIT_MS ? last.text : undefined;
    if (!notice) {
      if (last && waiting) show({ ...last, text: waiting });
      return undefined;
    }
    // An unanswered check says nothing new about a caller that already got a notice.
    if (
      last &&
      (waiting || !last.text) &&
      (last.state === notice.state || notice.code === 'W_LEAD_SEAT_UNVERIFIED')
    )
      return undefined;
    return {
      next: { ...others, [caller]: { issuedAt: now, ...notice } },
      done: () => show(notice),
    };
  });
}

/** Whether {@link showNotice} would say nothing new, so a costly notice need not be built. */
export async function noticeKnown(root: string, caller: string, state: string, now: number) {
  const accessor = await getTaskAccessor(root);
  const { data } = notices.safeParse(await accessor.getMetaValue<unknown>('lead_binding_warning'));
  const last = data?.[caller];
  return last?.state === state && (!last.text || now - last.issuedAt < NOTICE_WAIT_MS);
}

/** Forget the text of a notice the caller has seen, unless its state changed since. */
async function markShown(root: string, caller: string, state: string): Promise<void> {
  await changeNotices(root, Date.now(), ({ [caller]: last, ...others }) =>
    last?.text && last.state === state
      ? {
          next: { ...others, [caller]: { issuedAt: last.issuedAt, code: last.code, state } },
        }
      : undefined,
  ).catch(() => undefined);
}

/** Change the stored notices, again when another caller's change was stored in between. */
async function changeNotices(
  root: string,
  now: number,
  change: (all: Notices) => { next: Notices; done?: () => void } | undefined,
): Promise<void> {
  const key = 'lead_binding_warning';
  const accessor = await getTaskAccessor(root);
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await accessor.getMetaValue<unknown>(key);
    const parsed = notices.safeParse(raw);
    const changed = change(parsed.success ? parsed.data : {});
    if (!changed) return;
    const kept = Object.entries(changed.next)
      .filter(([, { issuedAt }]) => now - issuedAt < NOTICE_KEPT_MS)
      .sort(([, a], [, b]) => b.issuedAt - a.issuedAt)
      .slice(0, NOTICES_KEPT);
    const outcome = await tryCompareAndSetMetaValue(root, key, raw, Object.fromEntries(kept), {
      busyTimeoutMs: WRITE_WAIT_MS,
    });
    if (outcome === 'superseded') continue;
    changed.done?.();
    return;
  }
}

/** An automatic checkpoint can be skipped even when an explicit save succeeded. */
export function notSavedNotice(because: string, fix: string): Notice {
  return {
    // @sync-invariant none:local-only This advisory refuses nothing. The next command checks again.
    code: 'W_LEAD_SEAT_UNVERIFIED',
    state: because,
    text: `Automatic lead checkpoint skipped because ${because}. Before retrying an explicit save, run cleo session board --lead --crash-checkpoint. Check intent.savedAt, intent.savedNextAction and any newer unverifiedSave. Follow unverifiedSave.read for the full note. ${fix} Until then keep each next step with cleo update <task> --note "<next step>".`,
  };
}

/** The notice for a shell that names no agent session, so CLEO cannot tell whether it leads. */
export const NO_CONVERSATION: Notice = notSavedNotice(
  'this shell has no single agent session id to compare with the live lead',
  'If you lead this project, run cleo from inside the agent session that cleo session board --lead names.',
);
