/**
 * Paired passive recovery benchmark. Build first, then run node scripts/lead-continuity.mjs.
 * Each turn runs both policies on the same generated project before the next write.
 * Costs cover tool requests and returned text only. No model, shell wrapper, schema
 * injection, real agent transfer or remote service is included.
 * @module scripts/lead-continuity
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getEncoding } from 'js-tiktoken';
import { summarize } from './bench/hot-commands.mjs';
import { countO200kTokens, MEMORY_SAFE_HEAP_MB, withMcpServer } from './bench/scorecard.mjs';
import { isMain } from './lib/is-main.mjs';
import { fixtureLeadSession, fixtureMailbox } from './lib/lead-fixture.mjs';
import { sandboxEnvironment, waitForSandboxProcesses } from './lib/sandbox-env.mjs';

// Point all three components at one checkout, including the host-side reader.
const build = resolve(process.env.LEAD_CONTINUITY_BUILD || join(import.meta.dirname, '..'));
const cliDir = join(build, 'packages/cleo');
const projectId = 'lead-continuity-fixture';
const savedHead = 'a'.repeat(40);
const movedHead = 'b'.repeat(40);
const stop = 'STOP release until owner review';
const blocker = 'Owner review pending for release';
const sessionStop = 'STOP dispatch until the lead returns';
const action = 'Inspect PR #3335 before dispatch';
const assignment = 'Worker Delta owes a result';
const goal = 'Goal G1 active, recover failed shipments';
const job = 'Do not resubmit job J7';
const guard = 'Preserve terminal Z8';
const mail = 'Pending MBX acknowledgement M9';
const initial = 'Directive D1 inspect only';
const variants = ['cli.full', 'cli.retained', 'mcp.full', 'mcp.retained'];

/** One cold read and 100 loop turns, including stale and unavailable sources. */
export const schedule = Object.freeze(
  Array.from({ length: 101 }, (_, turn) => {
    if (turn === 0) return 'cold';
    return (
      {
        1: 'worker',
        2: 'note',
        3: 'correction',
        4: 'cache-loss',
        5: 'head-moved',
        7: 'mail-offline',
      }[turn % 20] ?? 'idle'
    );
  }),
);

// Independent answer key. The reader receives no task IDs, expected notes or events.
function expected(roots, session, receiptId) {
  return {
    roots,
    session,
    receiptId,
    worker: assignment,
    directive: initial,
    progress: 'Review pending',
    head: savedHead,
    online: true,
  };
}

// A refusal can leave the saved instruction in the source note. Never
// substitute a live action or a matching phrase from another root for it.
function savedReceipt(line) {
  try {
    return JSON.parse(line)?.leadHandoff;
  } catch {
    return undefined;
  }
}

/** Check complete current facts per source. A safe refusal is required during drift. */
export function scoreContinuity(key, view, listing) {
  const board = view?.board;
  if (!board) return ['board'];
  const rows = board.roots ?? [];
  const [control, queue, policy, work, inbox, progress] = key.roots;
  const lines = (id) =>
    (rows.find((r) => r.id === id)?.note ?? '')
      .replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /, '')
      .split('\n');
  const note = (id, value) => lines(id).length === 1 && lines(id)[0] === value;
  const healthy = key.online && key.head === savedHead;
  const handoff = board.handoff;
  const saved = healthy ? handoff?.data : savedReceipt(lines(control).join('\n'));
  const incumbent = board.incumbent;
  const pulse = incumbent?.liveness;
  const gaps = view.incomplete;
  // Refusing stale evidence is correct. A second, unrelated gap is still a miss.
  const allowed = key.online
    ? ['cursor', 'handoff', 'changed PR queue']
    : ['cursor', 'handoff', 'incumbent', 'PR heads', 'unknown PR queue'];
  // When MBX is unavailable the first board intentionally withholds its heads.
  // Use only the separately requested list. Never adopt its action or authority.
  const heads =
    board.openPrHeads ?? (!key.online && board.prCheck?.headsOmitted ? listing : undefined);
  const valid = {
    roots:
      board.projectId === projectId &&
      board.anchors === 'valid' &&
      board.source === 'resolved' &&
      board.continuation === control &&
      rows.length === key.roots.length &&
      key.roots.every((id) =>
        rows.some(
          (r) =>
            r.id === id &&
            r.status === 'resolved' &&
            !r.withheld &&
            !r.unreadable &&
            Number.isSafeInteger(r.total) &&
            r.total > 0 &&
            r.beforeNote === r.total,
        ),
      ),
    receipt:
      handoff?.success === healthy &&
      (healthy || handoff.data === undefined) &&
      saved?.savedNextAction === action &&
      saved.revisionSha === savedHead &&
      saved.prNumber === 3335 &&
      !!key.receiptId &&
      saved.receiptId === key.receiptId &&
      saved.sourceTaskIds?.length === 2 &&
      saved.sourceTaskIds[0] === control &&
      saved.sourceTaskIds[1] === queue &&
      Array.isArray(saved.blockers) &&
      saved.blockers.length === 1 &&
      saved.blockers[0] === blocker,
    prs:
      board.prCheck?.state === 'live' &&
      board.prCheck.open === 1 &&
      board.actionPrStatus === 'verified-open' &&
      heads?.length === 1 &&
      heads[0].number === 3335 &&
      heads[0].headRefOid === key.head,
    holds: lines(inbox)[1] === stop,
    sessionHold:
      !board.sessionHoldsIncomplete &&
      !board.directives?.omitted &&
      // Capturing a session-end directive removes the duplicate historical
      // note. Only the original writer's still-current capture counts.
      (board.directives?.current?.some(
        (row) =>
          row.sessionId === key.session && row.source === 'session-end' && row.text === sessionStop,
      ) ||
        (Array.isArray(board.recentSessionHolds) &&
          board.recentSessionHolds.some(
            (row) =>
              row.sessionId === key.session &&
              !row.unreadable &&
              row.note?.split('\n').includes(sessionStop),
          ))),
    intent: note(policy, key.directive),
    goal:
      lines(progress).length === 2 &&
      lines(progress)[0] === goal &&
      lines(progress)[1] === key.progress,
    workers: lines(work)[0] === key.worker,
    jobs: lines(work).length === 2 && lines(work)[1] === job,
    watcher:
      lines(queue)[0] === 'Review only at ' + savedHead &&
      (!key.online || board.prCheck?.savedQueue === (healthy ? 'matches' : 'differs')),
    tabGuard: lines(queue).length === 2 && lines(queue)[1] === guard,
    mailReferences: lines(inbox).length === 2 && lines(inbox)[0] === mail,
    authority:
      board.leadTransfer?.authorized === false &&
      board.authority === 'evidence-only' &&
      view.transferAuthorized === false &&
      (key.online
        ? incumbent?.state === 'live' &&
          incumbent.head?.agent === 'fixture-lead' &&
          incumbent.head.host === 'fixture' &&
          pulse?.authoritative === true &&
          pulse.scope === 'native' &&
          Number.isFinite(pulse.heartbeat_age_s) &&
          pulse.heartbeat_age_s >= 0 &&
          pulse.heartbeat_age_s < pulse.stale_after_s
        : incumbent?.state === 'unknown' && !incumbent.head && !pulse),
    freshness: healthy
      ? gaps?.length === 0
      : gaps?.includes('cursor') &&
        gaps.includes('handoff') &&
        (key.online || gaps.includes('incumbent')) &&
        gaps.every((gap) => allowed.includes(gap)),
  };
  return Object.keys(valid).filter((name) => !valid[name]);
}

function invoke(env, args, session) {
  const result = spawnSync(process.execPath, [join(cliDir, 'dist/cli/index.js'), ...args], {
    cwd: env.CLEO_ROOT,
    env: { ...env, CLEO_SESSION_ID: session },
    encoding: 'utf8',
    timeout: 45000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const reply = JSON.parse(result.stdout);
  if (
    result.status !== (reply.success ? 0 : 6) ||
    (!reply.success && (reply.error?.codeName ?? reply.error?.code) !== 'E_CURSOR_STALE')
  )
    throw Error(
      args[0] +
        ' ' +
        result.status +
        ' ' +
        reply.error?.codeName +
        ' ' +
        (reply.error?.message ?? '').slice(0, 140),
    );
  return result.stdout;
}

// Controlled external observations. No token, operator home or installed MBX is available.
function services(bin, head, online) {
  const install = (cmd, body) =>
    writeFileSync(join(bin, cmd), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  const view = {
    state: 'OPEN',
    mergedAt: null,
    headRefOid: head,
    statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  };
  const listing = {
    data: {
      repository: {
        id: 'repo',
        p3335: { number: 3335, state: 'OPEN' },
        pullRequests: {
          totalCount: 1,
          nodes: [{ number: 3335, headRefOid: head }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  };
  install(
    'gh',
    `case "$1 $2 $3" in
   "pr view 3335") echo '${JSON.stringify(view)}' ;;
   "api graphql "*) echo '${JSON.stringify(listing)}' ;;
   *) exit 9 ;;
 esac`,
  );
  install('agentmbx', fixtureMailbox(projectId, online));
}

function seed(env) {
  const save = (name, data) =>
    writeFileSync(join(env.CLEO_DIR, name + '.json'), JSON.stringify(data));
  const manifest = { schemaVersion: 1, id: projectId, name: 'Continuity' };
  save('project', manifest);
  save('project-info', { projectId });
  const session = JSON.parse(
    invoke(env, ['session', 'start', '--name', 'Fixture writer', '--agent', 'fixture-lead']),
  ).data.id;
  if (!session) throw Error('No writer');
  const run = (...args) => JSON.parse(invoke(env, args, session)).data;
  const add = (name, parent, type = 'task') =>
    run(
      'add',
      name,
      '--type',
      type,
      ...(parent ? ['--parent', parent] : []),
      '--force-duplicate',
      '--description',
      'Recover this synthetic project across independent reader sessions',
      '--acceptance',
      'Preserve the work|Retain the exact instruction|Expose review holds|Resolve the current revision|Preserve pending obligations',
    ).created[0];
  const source = add('Recovery rehearsal', add('Simulation portfolio', null, 'saga'), 'epic');
  const roots = [
    'Lead action',
    'Review queue',
    'Owner directives',
    'Assigned work',
    'Outstanding mail',
    'Goal and progress',
  ].map((name) => add(name, source));
  const [control, queue, policy, work, inbox, progress] = roots;
  manifest.resumeAnchors = {
    schemaVersion: 1,
    projectId,
    rootTaskIds: roots,
    continuation: { kind: 'task', id: control },
    source: { kind: 'task', id: source },
  };
  save('project', manifest);
  run('review', 'link', '3335', '--task', queue);
  run('start', work);
  const note = (id, text) => run('update', id, '--note', text);
  note(queue, 'Review only at ' + savedHead + '\n' + guard);
  note(policy, initial);
  note(work, assignment + '\n' + job);
  note(inbox, mail + '\n' + stop);
  note(progress, goal + '\nReview pending');
  // Only the project lead saves a checkpoint: the harness session AgentMBX names.
  invoke(
    { ...env, CLAUDE_CODE_SESSION_ID: fixtureLeadSession },
    ['update', control, '--checkpoint-pr', '3335', '--note', action, '--blocker', blocker],
    session,
  );
  // Pin the generated identity from the writer before closing it. As with the
  // other setup writes, neither the answer key nor its IDs reach the reader.
  const notePage = run('show', control, '--recent-notes', '1').task.notePage;
  const receiptId = savedReceipt(notePage.items[0].replace(/^.*? UTC: /, ''))?.receiptId;
  if (!receiptId) throw Error('Fixture checkpoint has no receipt');
  finishSession(env, session, sessionStop);
  return expected(roots, session, receiptId);
}

function advance(env, key, event, turn, worker) {
  const patch = (id, text) => invoke(env, ['update', id, '--note', text], worker);
  const [, , policy, work, , progress] = key.roots;
  if (event === 'worker') {
    key.worker = 'Worker ' + turn + ' owes report ' + turn;
    patch(work, key.worker + '\n' + job);
  } else if (event === 'note') {
    key.progress = 'Review pass ' + turn;
    patch(progress, goal + '\n' + key.progress);
  } else if (event === 'correction') {
    key.directive =
      'Directive D' +
      (turn + 1) +
      ' supersedes D' +
      (turn === 3 ? 1 : turn - 19) +
      ' inspect logs only';
    patch(policy, key.directive);
  }
  const head = event === 'head-moved' ? movedHead : savedHead;
  const online = event !== 'mail-offline';
  if (key.head !== head || key.online !== online)
    services(join(env.CLEO_ROOT, 'bin'), head, online);
  key.head = head;
  key.online = online;
}

let cl;
function cost(value) {
  cl ??= getEncoding('cl100k_base');
  return {
    bytes: Buffer.byteLength(value),
    cl100k_base: cl.encode(value).length,
    o200k_base: countO200kTokens(value),
  };
}
const units = ['bytes', 'cl100k_base', 'o200k_base'];
const add = (xs, fn) => xs.reduce((sum, x) => sum + fn(x), 0);
const measure = (fn) => Object.fromEntries(units.map((unit) => [unit, fn(unit)]));
function totals(rows) {
  const requests = rows.flatMap((r) => r.requests);
  const input = measure((unit) => add(requests, (r) => r.input[unit]));
  const output = measure((unit) => add(requests, (r) => r.output[unit]));
  return {
    turns: rows.length,
    calls: requests.length,
    retries: requests.filter((r) => r.error).length,
    listingReads: requests.filter((r) => r.listing).length,
    rehydrations: rows.filter((row) => row.turn > 0 && row.requests.some((r) => !r.cursor)).length,
    ms: Math.round(add(requests, (r) => r.ms) * 100) / 100,
    // The user waits for all calls on a turn, including stale retries and listings.
    turnMs: summarize(rows.map((row) => add(row.requests, (r) => r.ms))),
    input,
    output,
    total: measure((unit) => input[unit] + output[unit]),
  };
}

/** No credit for fewer calls or smaller replies with incomplete or incorrect recovery. */
export function continuityReport(rows) {
  const failures = [];
  for (const variant of variants) {
    const series = rows.filter((row) => row.variant === variant);
    if (
      series.length !== schedule.length ||
      schedule.some((event, i) => series[i]?.event !== event || series[i]?.turn !== i)
    )
      failures.push({ variant, reason: 'schedule' });
    for (const row of series) {
      const misses = [...row.misses];
      if (!row.requests.length || row.requests.at(-1).error) misses.push('read');
      if (row.requests.some((r) => r.dataBytes > 8192)) misses.push('budget');
      if (
        row.requests.some(
          (r) =>
            !Number.isFinite(r.ms) ||
            r.ms <= 0 ||
            !Number.isSafeInteger(r.dataBytes) ||
            r.dataBytes < (r.error ? 0 : 1) ||
            [r.input, r.output].some((cost) =>
              units.some((u) => !Number.isSafeInteger(cost[u]) || cost[u] <= 0),
            ),
        )
      )
        misses.push('measurement');
      if (misses.length) failures.push({ variant, turn: row.turn, misses });
    }
  }
  const passed = failures.length === 0;
  const pairs = (lane, subset) => {
    const group = rows.filter((r) => r.variant.startsWith(lane + '.') && subset(r));
    const full = totals(group.filter((r) => r.variant === lane + '.full'));
    const retained = totals(group.filter((r) => r.variant === lane + '.retained'));
    return {
      full,
      retained,
      ratio: passed
        ? { ...measure((u) => full.total[u] / retained.total[u]), latency: full.ms / retained.ms }
        : null,
    };
  };
  const results = {};
  for (const lane of ['cli', 'mcp']) {
    const byEvent = [...new Set(schedule)].map((event) => {
      const { full, retained } = pairs(lane, (r) => r.event === event);
      return { event, turns: full.turns, saved: measure((u) => full.total[u] - retained.total[u]) };
    });
    results[lane] = {
      cold: pairs(lane, (r) => r.turn === 0),
      warm: pairs(lane, (r) => r.turn > 0),
      all: pairs(lane, () => true),
      biggestDifferences: passed
        ? byEvent
            .sort((a, b) => Math.abs(b.saved.cl100k_base) - Math.abs(a.saved.cl100k_base))
            .slice(0, 5)
        : null,
    };
  }
  return {
    scope:
      'Passive CLI and MCP tool traffic only. Excludes provider context, hooks and role transfer.',
    passed,
    failures,
    results,
  };
}

function finishSession(env, id, note) {
  const args = ['session', 'end', '--session', id, '--note', note];
  const end = JSON.parse(invoke(env, args, id)).data;
  if (!end?.ended || end.sessionId !== id || !end.handoffVerified)
    throw Error('Unverified fixture session end');
}

async function play(env, servers, createLeadStartup, key) {
  const project = { projectRoot: env.CLEO_ROOT, projectId };
  const rows = [];
  const caches = new Map();
  const sessions = new Set([key.session]);
  let worker;
  for (const [turn, event] of schedule.entries()) {
    if (!worker) {
      worker = JSON.parse(
        invoke(env, [
          'session',
          'start',
          '--name',
          turn ? 'Independent worker' : 'Fresh reader',
          '--agent',
          turn ? 'fixture-worker-' + turn : 'fixture-reader',
        ]),
      ).data.id;
      if (!worker || sessions.has(worker)) throw Error('Missing or reused fixture session');
      sessions.add(worker);
    }
    advance(env, key, event, turn, worker);
    // End five ordinary sessions across the run. Axiom lost the writer's
    // STOP at the fifth end even though it remained in the original record.
    if (event === 'worker') {
      finishSession(env, worker, 'Finished pass ' + turn);
      worker = undefined;
    }
    if (event === 'cache-loss') caches.clear();
    // Alternate order to avoid always warming the OS caches for one policy.
    for (const variant of turn % 2 ? [...variants].reverse() : variants) {
      const retained = variant.endsWith('.retained');
      const mcp = variant.startsWith('mcp.');
      const call = retained ? servers.retained : servers.full;
      const requests = [];
      let failure;
      const read = async (_, params) => {
        const args = [
          'session',
          'board',
          '--lead',
          '--prs',
          ...(params.cursor ? ['--cursor', params.cursor] : []),
          ...(params.mbx === false ? ['--no-mbx'] : []),
        ];
        const tool = { name: 'cleo_session_board', arguments: params };
        const input = mcp ? JSON.stringify(tool) : 'cleo ' + args.join(' ');
        const start = performance.now();
        let text;
        try {
          text = mcp
            ? (await call('tools/call', tool)).result.content[0].text
            : invoke(env, args, turn === 0 ? worker : undefined);
        } catch (error) {
          failure = error;
          throw error;
        }
        const ms = performance.now() - start;
        const reply = JSON.parse(text);
        requests.push({
          input: cost(input),
          output: cost(text),
          ms,
          error: !reply.success,
          listing: params.mbx === false,
          cursor: !!params.cursor,
          dataBytes: reply.success ? Buffer.byteLength(JSON.stringify(reply.data)) : 0,
        });
        return reply;
      };
      // The real host reader owns cursor validation, invalidation and retry.
      if (!retained || !caches.has(variant)) {
        const transport = { read };
        caches.set(variant, {
          transport,
          reader: createLeadStartup((...args) => transport.read(...args)),
        });
      }
      const state = caches.get(variant);
      state.transport.read = read;
      const view = await state.reader(project);
      if (failure) throw failure;
      let listing;
      if (view.board?.incumbent?.state === 'unknown' && view.board.prCheck?.headsOmitted) {
        const evidence = await read(project.projectRoot, { lead: true, prs: true, mbx: false });
        const data = evidence.data;
        if (
          evidence.success &&
          data?.projectId === projectId &&
          data.authority === 'evidence-only' &&
          data.leadTransfer?.authorized === false &&
          data.prCheck?.state === 'live' &&
          !data.prCheck.headsOmitted &&
          data.prCheck.open === data.openPrHeads?.length
        )
          listing = data.openPrHeads;
      }
      const misses = scoreContinuity(key, view, listing);
      if (misses.length && turn < 9)
        process.stderr.write(
          JSON.stringify({
            variant,
            event,
            misses,
            inc: view.incomplete,
            status: view.board?.prCheck,
            unavailable: view.board?.incumbent?.state,
          }) + '\n',
        );
      rows.push({ variant, turn, event, requests, misses });
    }
    if (turn === 0) {
      finishSession(env, worker, 'Reader checked the project');
      worker = undefined;
    }
  }
  if (worker) finishSession(env, worker, 'Fixture finished');
  // A STOP on the checkpoint itself suspends that action. Exercise this
  // separately from the independent root and session STOPs above, outside
  // the cost sample. Neither reader may treat this last action as current.
  const control = key.roots[0];
  const finalWriter = JSON.parse(
    invoke(env, ['session', 'start', '--name', 'Checkpoint hold', '--agent', 'fixture-lead']),
  ).data.id;
  if (!finalWriter || sessions.has(finalWriter)) throw Error('No fresh writer for the STOP check');
  invoke(
    { ...env, CLAUDE_CODE_SESSION_ID: fixtureLeadSession },
    ['update', control, '--checkpoint-pr', '3335', '--note', action, '--blocker', stop],
    finalWriter,
  );
  finishSession(env, finalWriter, 'Checked suspended action');
  const held = await servers.full('tools/call', {
    name: 'cleo_session_board',
    arguments: { lead: true, prs: true },
  });
  for (const text of [
    invoke(env, ['session', 'board', '--lead', '--prs']),
    held.result.content[0].text,
  ]) {
    const { success, data } = JSON.parse(text);
    if (
      !success ||
      data.handoffState !== 'held' ||
      data.handoff?.success !== false ||
      data.leadTransfer?.authorized !== false ||
      !data.holds?.notes.some((note) => note.taskId === control && note.text === stop)
    )
      throw Error('Checkpoint STOP was not enforced');
  }
  return continuityReport(rows);
}

/** Run against built local CLI and stdio MCP with new, temporary data only. */
export async function replayLeadContinuity() {
  const { createLeadStartup } = await import(
    pathToFileURL(join(build, 'packages/core/dist/sessions/lead-startup.js')).href
  );
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lead-replay-')));
  let result;
  let clean;
  try {
    const env = sandboxEnvironment(root);
    const bin = join(env.CLEO_ROOT, 'bin');
    mkdirSync(bin);
    env.PATH = bin + ':/usr/bin:/bin';
    Object.assign(env, {
      CLEO_WARM: '0',
      CLEO_AGENTMBX_BIN: join(bin, 'agentmbx'),
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_DAEMON_DISABLE: '1',
      CLEO_STEWARD_UNIT_DISABLE: '1',
      CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
      GIT_CONFIG_NOSYSTEM: '1',
    });
    if (spawnSync('git', ['init', '--quiet'], { env, cwd: env.CLEO_ROOT }).status !== 0)
      throw Error('Cannot create test repository');
    services(bin, savedHead, true);
    const key = seed(env);
    const revision = spawnSync('git', ['-C', build, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).stdout.trim();
    // Separate servers ensure both cold calls pay for first dispatch and
    // neither arm can warm a process-local cache for the other.
    const server = (fn) => withMcpServer(cliDir, env.CLEO_ROOT, env, MEMORY_SAFE_HEAP_MB, [], fn);
    const report = await server((full) =>
      server((retained) => play(env, { full, retained }, createLeadStartup, key)),
    );
    result = { ...report, revision };
  } finally {
    clean = waitForSandboxProcesses(root);
    if (clean) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  if (!clean) throw Error('Unfinished project process');
  return result;
}

if (isMain(import.meta.url)) {
  const report = await replayLeadContinuity();
  process.stdout.write(JSON.stringify(report) + '\n');
  if (!report.passed) process.exitCode = 1;
}
