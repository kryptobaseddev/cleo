/**
 * `cleo session ready`: would a fresh session find everything it needs to go on (T16612)?
 *
 * It reads what other commands already keep: the saved state, the lead's handoff, claims, goals,
 * checkouts, mail and backups. It writes no record, and it judges storage only: it is never leave
 * to end a session. What cannot be read counts as `check`, never as stored.
 *
 * @task T16612
 * @epic T16576
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ResumeLeadView } from '@cleocode/contracts/resume.js';
import type { ResumeSavedStates, SavedState } from '@cleocode/contracts/saved-state.js';
import type {
  SessionReady,
  SessionReadyItem,
  SessionReadySeat,
} from '@cleocode/contracts/session-ready.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { and, isNotNull, notInArray } from 'drizzle-orm';
import { shellQuote } from '../lib/shell-quote.js';
import { getCleoHome } from '../paths.js';
import { callerCheckout, isGitLinkedCheckout } from '../project-scope.js';
import { getDb, getNativeTasksDb } from '../store/sqlite.js';
import { tasks } from '../store/tasks-schema.js';
import {
  holdsLeadSeat,
  listSavedStates,
  MIRRORED_FILE_KIND,
  SAVE_COMMAND_SOURCE,
  savedStateRead,
  withSavedStates,
} from './save-state.js';

/** shortcut: a backup counts as fresh for a day; make it a setting when a project needs another. */
const BACKUP_FRESH_MS = 24 * 60 * 60 * 1000;
/** Longest wait for Git over the seat's own checkouts. */
const GIT_WAIT_MS = 10_000;
const SAVE = 'cleo save "<what runs, what is next, what binds you>"';
/** Branches nobody commits to directly. */
const TRUNKS = ['main', 'master', 'development', 'develop'];

type Item = Omit<SessionReadyItem, 'what'>;

/** The caller, and whether it leads. */
interface Seat {
  name: string | null;
  /** The name in the session record, when the caller goes by another one. */
  sessionName: string | null;
  sessionId: string | null;
  lead: boolean;
}

/** A task in flight, as the seats hold it. */
interface Claim {
  id: string;
  agent: string | null;
  session: string | null;
  running: boolean;
  notedAt: string | null;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Read one thing. A read that fails is no proof that it is stored. */
async function item(
  what: string,
  read: () => Promise<Item | undefined>,
): Promise<SessionReadyItem[]> {
  try {
    const found = await read();
    return found ? [{ what, ...found }] : [];
  } catch (error) {
    return [{ what, state: 'check', detail: `could not be read: ${messageOf(error)}` }];
  }
}

/** Who asks. An ambiguous caller is nobody, which the answer says. */
async function callerSeat(root: string): Promise<Seat> {
  const { resolveBoundSession } = await import('../store/session-store.js');
  const bound = await resolveBoundSession(root, undefined, {
    readOnly: true,
    skipRestart: true,
  }).catch(() => null);
  const session = bound?.session;
  const recorded = session?.agentIdentifier?.trim() || session?.agentHandle?.trim() || null;
  const named = process.env['CLEO_AGENT_ID']?.trim() || recorded;
  const sessionId = session?.id ?? null;
  return {
    name: named || sessionId,
    sessionName: recorded === named ? null : recorded,
    sessionId,
    lead: await holdsLeadSeat(root, sessionId, named || undefined),
  };
}

/** When the newest note was written that is not older than the claim. */
function notedSince(json: string | null, claimedAt: string | null): string | null {
  let last: unknown;
  try {
    const notes: unknown = JSON.parse(json || '[]');
    if (Array.isArray(notes)) last = notes.at(-1);
  } catch {
    // Notes nobody can read are as good as none.
  }
  const stamp = typeof last === 'string' && /^(\d{4}-\d\d-\d\d) (\S{8}) UTC: /.exec(last);
  if (!stamp) return null;
  const at = `${stamp[1]}T${stamp[2]}.000Z`;
  // A note has no milliseconds: one of the same second as the claim counts.
  return claimedAt && at < `${claimedAt.slice(0, 19)}.000Z` ? null : at;
}

/** Every claimed task that is still open. */
async function openClaims(root: string): Promise<Claim[]> {
  const now = new Date().toISOString();
  const rows = (await getDb(root))
    .select({
      id: tasks.id,
      agent: tasks.claimedByAgent,
      session: tasks.claimedBySession,
      claimedAt: tasks.claimedAt,
      lease: tasks.leaseExpiresAt,
      notes: tasks.notesJson,
    })
    .from(tasks)
    .where(
      and(isNotNull(tasks.claimedBySession), notInArray(tasks.status, [...TERMINAL_TASK_STATUSES])),
    )
    .all();
  return rows.map(({ id, agent, session, claimedAt, lease, notes }) => ({
    id,
    agent,
    session,
    running: (lease ?? '') > now,
    notedAt: notedSince(notes, claimedAt),
  }));
}

/** The caller's seat with all its claims, an expired one too, then the others with a running one. */
function seatsOf(
  me: Seat,
  claims: readonly Claim[],
  states: readonly SavedState[],
): SessionReadySeat[] {
  // A file a hook caught is kept under the same name, but nobody saved it as a state.
  const savedAt = new Map<string, string>();
  for (const { source, agent, createdAt } of states)
    if (source === SAVE_COMMAND_SOURCE && !savedAt.has(agent)) savedAt.set(agent, createdAt);
  // Helpers share the session of their lead, so a name on the claim decides before the session.
  const isMine = ({ agent, session }: Claim) =>
    agent ? agent === me.name : session !== null && session === me.sessionId;
  const seat = (name: string, held: readonly Claim[]): SessionReadySeat => ({
    seat: name,
    savedAt: savedAt.get(name) ?? null,
    tasks: held.map(({ id, notedAt }) => ({ id, notedAt })),
  });
  const others = Map.groupBy(
    claims.filter((claim) => claim.running && !isMine(claim)),
    ({ agent, session }) => agent ?? session ?? '',
  );
  return [
    ...(me.name ? [{ ...seat(me.name, claims.filter(isMine)), own: true as const }] : []),
    ...[...others].map(([name, held]) => seat(name, held)),
  ];
}

/** What `cleo resume` prints, cut as it cuts it, and what that leaves out. */
async function firstRead(root: string, own: SessionReadySeat | undefined) {
  const { computeFittedResumeBoard, computeLeadContinuity } = await import('./resume-board.js');
  const lead = await computeLeadContinuity(root);
  const gaps: string[] = [];
  /** Gaps through which the next session would miss a rule or its own work. */
  const serious: string[] = [];
  const gap = (text: string, isSerious = false) => {
    gaps.push(text);
    if (isSerious) serious.push(text);
  };
  let view: object;
  if (lead) {
    view = await withSavedStates(root, lead);
    if (lead.status !== 'checked')
      gap(`The next action reads as ${lead.status}. ${lead.statusReason ?? ''}`.trim());
    for (const { section, count: n, read } of lead.omitted ?? [])
      gap(
        `${n ?? 'An unknown number of'} ${section} left out: ${read}`,
        section === 'holds' || section === 'directives',
      );
    if (lead.clipped) gap(`The next action is cut: ${lead.clipped}`, true);
  } else {
    const { board } = await computeFittedResumeBoard(root, { reconcile: false });
    const { summary, projectHandoff, tasks: rows, _truncatedFields: withheld } = board;
    view = await withSavedStates(root, {
      ...(summary && { summary }),
      ...(projectHandoff && { projectHandoff }),
      ...(rows && { tasks: rows.items.map(({ id }) => id) }),
    });
    if (withheld?.length)
      gap(
        `Withheld for size: ${withheld.join(', ')}. cleo resume`,
        withheld.includes('summary') || withheld.includes('projectHandoff'),
      );
  }
  const { savedStates }: { savedStates?: ResumeSavedStates } = view;
  if (savedStates?.own?.clipped) gap(`Your saved state is cut: ${savedStates.own.read}`, true);
  const text = JSON.stringify(view);
  for (const { id } of own?.tasks ?? [])
    if (!new RegExp(`\\b${id}\\b`).test(text))
      gap(`Your task ${id} is not named: cleo show ${id} --full`, true);
  return { gaps, serious, view, lead };
}

function nextAction(me: Seat, lead: ResumeLeadView | null, saved?: SessionReadySeat): Item {
  if (lead?.savedNextAction && (me.lead || !saved?.savedAt)) {
    const at = lead.checkpoint.savedAt ?? undefined;
    const newer = lead.workNoteCheck?.newer ?? 0;
    const read = 'cleo resume';
    if (!me.lead)
      return {
        state: 'check',
        detail: "only the lead's handoff names one, not yours",
        read,
        fix: SAVE,
      };
    if (lead.status === 'checked' && newer === 0)
      return { state: 'stored', detail: "in the lead's handoff", at, read };
    const why = [
      ...(lead.status === 'checked' ? [] : [`it reads as ${lead.status}`]),
      ...(newer ? [`${count(newer, 'note')} on its tasks came later`] : []),
    ];
    return {
      state: 'check',
      detail: `in the lead's handoff, but ${why.join(' and ')}: is it still right?`,
      at,
      read,
      fix: `cleo update ${lead.checkpoint.taskId} --checkpoint-task <task> --note "<next action>"`,
    };
  }
  if (saved?.savedAt)
    return {
      state: 'stored',
      detail: 'in your saved state',
      at: saved.savedAt,
      read: 'cleo resume',
    };
  return {
    state: 'missing',
    detail: 'neither a saved state nor a lead handoff names it',
    fix: SAVE,
  };
}

function savedState(seat: SessionReadySeat | undefined, states: readonly SavedState[]): Item {
  if (!seat)
    return {
      state: 'check',
      detail: 'CLEO cannot tell which seat you are, so it cannot look for your state',
      fix: 'export CLEO_AGENT_ID=<your name>',
    };
  if (!seat.savedAt) {
    const caught = states.find(
      ({ agent, kind }) => agent === seat.seat && kind !== MIRRORED_FILE_KIND,
    );
    if (!caught) return { state: 'missing', detail: `${seat.seat} never saved one`, fix: SAVE };
    return {
      state: 'check',
      detail: `${seat.seat} never ran cleo save. Only ${caught.source} was kept: does it say all?`,
      at: caught.createdAt,
      read: savedStateRead(caught.id),
      fix: SAVE,
    };
  }
  const at = seat.savedAt;
  const read = `cleo save --list --agent ${shellQuote(seat.seat)}`;
  const later = seat.tasks.filter(({ notedAt }) => (notedAt ?? '') > at).map(({ id }) => id);
  if (!later.length) return { state: 'stored', detail: 'saved', at, read };
  return {
    state: 'check',
    detail: `${later.join(', ')} got a note after it: is it still right?`,
    at,
    read,
    fix: SAVE,
  };
}

/**
 * A claim carries the name in the session record before `CLEO_AGENT_ID`, so what the caller claimed
 * may stand under the name of the session it shares. Nobody can tell whose it is but the caller.
 */
function sessionClaims(me: Seat, claims: readonly Claim[]): Item | undefined {
  const { sessionId, sessionName } = me;
  const held = claims.filter(
    ({ agent, session }) => session === sessionId && agent === sessionName,
  );
  if (!sessionName || !held.length) return undefined;
  return {
    state: 'check',
    detail: `${held.map(({ id }) => id).join(', ')} stand under ${sessionName}, the name of your session. Are any yours? The command below answers for that name`,
    read: 'env -u CLEO_AGENT_ID cleo session ready',
  };
}

async function holds(root: string): Promise<Item> {
  const { listLeadDirectives, standingHoldCounts } = await import('../store/lead-directives.js');
  const directives = (await listLeadDirectives(root)).length;
  const { holdsTotal = 0, outsideHolds } = await standingHoldCounts(root);
  if (!directives && !holdsTotal && !outsideHolds)
    return {
      state: 'none',
      detail: 'no rule is stored. One that was only said here would be lost',
    };
  return {
    state: 'stored',
    detail: `${count(directives, 'standing directive')}, ${count(holdsTotal, 'STOP or HOLD note')}${outsideHolds ? `. ${outsideHolds}` : ''}`,
    read: 'cleo session board --cursor rules',
  };
}

async function goals(root: string): Promise<Item> {
  const { goalReadProblems, goalsNotStored } = await import('../goal/copy-stamp.js');
  const read = 'cleo goal status --open';
  const missing = await goalsNotStored(root);
  if (missing.length)
    return { state: 'missing', detail: missing.join('; '), read, fix: 'cleo goal store' };
  const problems = await goalReadProblems(realpathSync(root));
  if (problems.length) return { state: 'check', detail: problems.join('; '), read };
  const { listOpenGoals } = await import('../goal/current.js');
  const open = await listOpenGoals(root);
  if (!open.length) return { state: 'none', detail: 'no open goal' };
  return {
    state: 'stored',
    detail: open.map(({ goal, state }) => `${goal}${state ? ` (${state})` : ''}`).join(', '),
    read,
  };
}

async function handoffDocument(root: string): Promise<Item> {
  const { createAttachmentStore } = await import('../store/attachment-store.js');
  const docs = await createAttachmentStore().listAllInProject(root, { type: 'handoff' });
  const newest = docs
    .filter(({ slug }) => slug)
    .sort((a, b) => b.metadata.createdAt.localeCompare(a.metadata.createdAt))[0];
  if (!newest) return { state: 'none', detail: 'no handoff document. None is needed' };
  return {
    state: 'stored',
    detail: `${newest.slug}, the newest of the project`,
    at: newest.metadata.createdAt,
    read: `cleo docs fetch ${newest.slug} --content`,
  };
}

async function decisions(root: string): Promise<Item> {
  const { openOwnerQuestionIds } = await import('../tasks/owner-ask.js');
  const db = getNativeTasksDb(root);
  const asked = db && (await openOwnerQuestionIds(db, root));
  if (!db || !asked) return { state: 'none', detail: 'no decision is recorded' };
  const row = db
    .prepare(
      "SELECT count(*) AS n, max(created_at) AS at FROM main.brain_decisions WHERE confirmation_state = 'accepted'",
    )
    .get();
  return {
    state: 'stored',
    detail: `${count(Number(row?.['n'] ?? 0), 'accepted decision')}${row?.['at'] ? `, the last of ${row['at']}` : ''}; ${count(asked.length, 'open question')} for the owner`,
    read: asked[0] ? `cleo ask show ${asked[0]}` : 'cleo memory decision-find "<words>"',
  };
}

async function backup(root: string): Promise<Item> {
  const { listSqliteBackups } = await import('../store/sqlite-backup.js');
  const [newest] = listSqliteBackups(root);
  const fix = 'cleo backup add';
  if (!newest) return { state: 'missing', detail: 'the project store has no backup', fix };
  const at = new Date(newest.mtimeMs).toISOString();
  if (Date.now() - newest.mtimeMs > BACKUP_FRESH_MS)
    return { state: 'missing', detail: 'the newest backup is older than a day', at, fix };
  return { state: 'stored', detail: newest.name, at, read: 'cleo backup list' };
}

/** Changes, untracked files and commits that exist only in the checkouts of this seat. */
async function checkouts(
  root: string,
  me: Seat,
  seats: readonly SessionReadySeat[],
): Promise<SessionReadyItem[]> {
  const { auditWorktrees } = await import('../doctor/worktrees.js');
  // Git may name a checkout by another path than the caller reached it by.
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const here = real(callerCheckout(root));
  const held = seats.find((seat) => seat.own)?.tasks.map(({ id }) => id) ?? [];
  const own = new Set(held);
  const { worktrees, registered, hasRemote } = await auditWorktrees(root, {
    waitMs: GIT_WAIT_MS,
    select: (trees) =>
      trees.filter(({ path, taskId }) => real(path) === here || (taskId && own.has(taskId))),
  });
  const rows = worktrees.flatMap((tree): SessionReadyItem[] => {
    const { path, branch, head, unassessed } = tree;
    const what = `work in ${path}`;
    const git = `git -C ${shellQuote(path)}`;
    const files = tree.dirtyTracked?.length ?? 0;
    const commits = hasRemote ? (tree.localOnlyCommits?.length ?? 0) : 0;
    const found: SessionReadyItem[] = [];
    // Never a command that adds these: they may be keys or notes, and origin may be public.
    if (tree.untracked?.length)
      found.push({
        what: `untracked files in ${path}`,
        state: 'check',
        detail: `${count(tree.untracked.length, 'file')} only here: ${tree.untracked.join(', ')}. Add yours by name, never all at once`,
        read: `${git} status --short`,
      });
    // Never onto the trunk: a rescue branch takes what was done on it, or on no branch.
    const onBranch = branch && !TRUNKS.includes(branch);
    const target = onBranch ? branch : `rescue/wip-${(head ?? '').slice(0, 7)}`;
    const push = `${git} push origin HEAD:refs/heads/${shellQuote(target)}`;
    const changed = `${count(files, 'changed file')}${files ? `: ${tree.dirtyTracked?.join(', ')}` : ''}`;
    const detail = `${count(files, 'changed file')}, ${count(commits, 'unpushed commit')}`;
    if (unassessed.length || tree.mergeInProgress || tree.rebaseInProgress) {
      const why = unassessed.length
        ? `not read: ${unassessed.join(', ')}`
        : 'a merge or rebase is unfinished';
      found.push({
        what,
        state: 'check',
        detail: `${changed}; ${count(commits, 'unpushed commit')}; ${why}`,
        read: `${git} status`,
      });
    } else if (!files && !commits) {
      const where = hasRemote ? 'committed and pushed' : 'committed. This repository has no remote';
      found.push({ what, state: 'stored', detail: where });
    } else if (files && seats.length > 1 && !isGitLinkedCheckout(path)) {
      found.push({
        what,
        state: 'check',
        detail: `${changed}. Several seats share this checkout: which are yours?`,
        read: `${git} status --short`,
      });
      // The commits are made, so their push takes nothing of another seat that is not committed.
      if (commits)
        found.push({
          what: `commits in ${path}`,
          state: 'missing',
          detail: count(commits, 'unpushed commit'),
          fix: push,
        });
    } else {
      const task = tree.taskId ?? (held.length === 1 ? held[0] : undefined);
      const message = `chore: save work in progress${task ? ` (${task})` : ''}`;
      const commit = [
        ...(onBranch ? [] : [`${git} switch -c ${target}`]),
        `${git} add -u`,
        `${git} commit -m "${message}"`,
      ];
      const fix = [...(files ? commit : []), ...(hasRemote ? [push] : [])].join(' && ');
      found.push({ what, state: 'missing', detail, fix });
    }
    return found;
  });
  if (!worktrees.length)
    rows.push({
      what: `work in ${here}`,
      state: 'check',
      detail: 'Git lists no checkout here, so nothing was looked at',
      read: 'cleo doctor worktrees',
    });
  const others = registered - worktrees.length;
  if (me.lead && others > 0)
    rows.push({
      what: 'work of others',
      state: 'check',
      detail: `${count(others, 'other checkout')} of the project not looked at`,
      read: 'cleo doctor worktrees',
    });
  return rows;
}

/** Files in the scratch folders Claude Code gave to this session. No other harness has such a folder. */
async function scratch(task: string | undefined): Promise<Item | undefined> {
  const session = process.env['CLAUDE_CODE_SESSION_ID'];
  const uid = process.getuid?.();
  if (!session || uid === undefined) return undefined;
  const { scratchpads, tempRoots } = await import('../gc/scratch.js');
  // Claude Code names the folder by the session, or by the last 12 digits of its SHA-256.
  const digest = createHash('sha256').update(session).digest('hex');
  const names = [session, (BigInt(`0x${digest}`) % 10n ** 12n).toString().padStart(12, '0')];
  const pads = tempRoots()
    .flatMap((root) => scratchpads(root, uid))
    .filter((pad) => names.includes(basename(dirname(pad))));
  const entries = pads.flatMap((pad) => readdirSync(pad));
  const [pad] = pads;
  if (!pad) return { state: 'none', detail: 'no scratch folder of this session was found' };
  if (!entries.length) return { state: 'none', detail: 'the scratch folder is empty' };
  // A copy on this computer only: a document could reach others, and the files may hold secrets.
  // Each folder keeps its path below a folder that is new every time, so no copy replaces another.
  const all = join(getCleoHome(), 'kept-scratch');
  const kept = join(all, `${session}-${new Date().toISOString().replace(/\D/g, '')}`);
  const copies = pads.map((from) => {
    const to = shellQuote(join(kept, from));
    return `mkdir -p ${to} && cp -Rp ${shellQuote(`${from}/.`)} ${to}`;
  });
  const note = `cleo update ${task} --note ${shellQuote(`Scratch files kept in ${kept}`)}`;
  return {
    state: 'check',
    detail: `${entries.length} files and folders in ${pads.join(', ')}: ${entries.join(', ')}. A restart may delete them: does the next session need them?`,
    read: `ls -lt ${shellQuote(pad)}`,
    fix: [
      `mkdir -p ${shellQuote(all)}`,
      `mkdir ${shellQuote(kept)}`,
      ...copies,
      ...(task ? [note] : []),
    ].join(' && '),
  };
}

async function mail(root: string): Promise<Item> {
  const { readBacklog } = await import('./resume-mail.js');
  const backlog = await readBacklog(root);
  if (backlog.state === 'available' && !backlog.messages)
    return { state: 'none', detail: 'no unread mail' };
  if (backlog.state !== 'available' && backlog.reason === 'unbound')
    return { state: 'none', detail: 'this session holds no mailbox' };
  const { runnerOf } = await import('../orchestrate/agentmbx.js');
  const { missing, stdout } = await runnerOf()(['whoami', '--json'], { timeoutMs: 1500 });
  if (missing) return { state: 'none', detail: 'AgentMBX is not installed' };
  const mailbox = /"agent":\s*"([^"]+)"/.exec(stdout)?.[1];
  const read = mailbox ? `agentmbx inbox --as ${shellQuote(mailbox)}` : 'agentmbx whoami';
  if (backlog.state !== 'available')
    return { state: 'check', detail: `the mailbox could not be read (${backlog.reason})`, read };
  const { messages, urgent } = backlog;
  return {
    state: 'check',
    detail: `${count(messages, 'message')} unresolved, ${urgent} urgent. They stay in the mailbox`,
    read,
  };
}

const ORDER: readonly SessionReadyItem['state'][] = ['missing', 'check', 'stored', 'none'];

function verdict(items: readonly SessionReadyItem[]): Pick<SessionReady, 'state' | 'line'> {
  const of = (state: SessionReadyItem['state']) => items.filter((row) => row.state === state);
  const [missing, open] = [of('missing'), of('check')];
  const names = (rows: readonly SessionReadyItem[]) => rows.map(({ what }) => what).join(', ');
  if (missing.length)
    return {
      state: 'not-ready',
      line: `Not yet. A fresh session would not find: ${names(missing)}. Run each fix, then ask again.`,
    };
  if (open.length)
    return {
      state: 'check',
      line: `CLEO cannot tell whether a fresh session would find: ${names(open)}. Judge each one first.`,
    };
  return {
    state: 'ready',
    line: 'A fresh session would find everything with cleo resume. This gives no leave to end: obey every STOP and HOLD.',
  };
}

/**
 * Whether a fresh session could go on with the work of the calling seat, what is stored, what would
 * be lost, and what the next session would read first.
 *
 * @param projectRoot - Project root.
 * @returns The answer. It writes no record.
 * @example
 * ```ts
 * const { state, line } = await readSessionReady(root);
 * ```
 */
export async function readSessionReady(projectRoot: string): Promise<SessionReady> {
  const { withoutGoalCopy } = await import('../goal/copy-stamp.js');
  return withoutGoalCopy(async () => {
    const me = await callerSeat(projectRoot);
    const [claims, states] = await Promise.all([
      openClaims(projectRoot),
      listSavedStates(projectRoot),
    ]);
    const seats = seatsOf(me, claims, states);
    const own = seats.find((seat) => seat.own);
    const { gaps, serious, view, lead } = await firstRead(projectRoot, own);
    const items = (
      await Promise.all([
        item('next action', async () => nextAction(me, lead, own)),
        item('saved state', async () => savedState(own, states)),
        item('what cleo resume shows', async () =>
          serious.length
            ? { state: 'check', detail: serious.join(' | '), read: 'cleo resume' }
            : { state: 'stored', detail: 'every rule and all of your tasks', read: 'cleo resume' },
        ),
        item(`tasks claimed as ${me.sessionName}`, async () => sessionClaims(me, claims)),
        item('STOP and HOLD rules', () => holds(projectRoot)),
        item('open goals', () => goals(projectRoot)),
        item('handoff document', () => handoffDocument(projectRoot)),
        item('decisions', () => decisions(projectRoot)),
        item('backup', () => backup(projectRoot)),
        ...(own?.tasks ?? []).map(({ id, notedAt }) =>
          item(`note of ${id}`, async () => {
            const read = `cleo show ${id} --recent-notes 1`;
            return notedAt
              ? { state: 'stored', detail: 'noted since you claimed it', at: notedAt, read }
              : {
                  state: 'missing',
                  detail: 'no note since you claimed it',
                  read,
                  fix: `cleo update ${id} --note "<what is done, what is next>"`,
                };
          }),
        ),
        checkouts(projectRoot, me, seats).catch((error) => [
          {
            what: 'work in your checkouts',
            state: 'check' as const,
            detail: `could not be read: ${messageOf(error)}`,
            read: 'cleo doctor worktrees',
          },
        ]),
        item('scratch files', () => scratch(own?.tasks[0]?.id)),
        item('mail', () => mail(projectRoot)),
      ])
    )
      .flat()
      .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state));
    return { ...verdict(items), seat: me.name, items, seats, firstRead: { gaps, view } };
  });
}
