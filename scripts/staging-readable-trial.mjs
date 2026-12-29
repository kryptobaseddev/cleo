#!/usr/bin/env node
/**
 * Runs the readable trial (T16504) against staging, with made-up rows only.
 *
 * What it uses is thrown away: a store, HOME and CLEO home in a new temporary
 * folder, an account that staging deletes after a day, and a device whose keys
 * and credential stay in memory. It calls no host but api.staging.cleocode.dev,
 * so it has no document: file links lead to the object store.
 *
 * Needs a built core (`pnpm --filter @cleocode/core... run build`), and the
 * test sign-up secret of staging in STAGING_TEST_SIGNUP_SECRET.
 *
 *   node scripts/staging-readable-trial.mjs
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = 'https://api.staging.cleocode.dev';
const TASKS = 6000;

/** `base` for the staging API alone. Any other address throws before a connection is made. */
export function stagingOnly(base) {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== API) throw new Error(`refused: ${url.origin} is not ${API}`);
    return base(input, { ...init, redirect: 'error' });
  };
}

const load = (name) => import(new URL(`../packages/core/dist/${name}.js`, import.meta.url).href);

function check(ok, what, detail = '') {
  if (!ok) throw new Error(`FAILED: ${what} ${detail}`);
  console.log(`ok: ${what}`);
}

async function main(secret, dir) {
  const [cloud, http, signing, ids, projects, calls, trial] = await Promise.all(
    ['crypto', 'http', 'signing', 'uuidv7', 'projects', 'readable-sync', 'readable-trial'].map(
      (name) => load(`cloud/${name}`),
    ),
  );
  const [capture, conflicts, flags, clocks, replicas, registries, sealer, synthetic] =
    await Promise.all(
      [
        ...['capture', 'conflicts', 'flags', 'hlc', 'replica', 'replica-registry', 'sealer'],
        'synthetic-store',
      ].map((name) => load(`store/sync/${name}`)),
    );
  const stores = await load('store/dual-scope-db');

  // Lose the answer of the next page when asked to.
  let loseNextPage = false;
  const fetch = async (input, init) => {
    const answer = await globalThis.fetch(input, init);
    if (loseNextPage && init?.method === 'PUT') {
      loseNextPage = false;
      throw new TypeError('the answer got lost (on purpose)');
    }
    return answer;
  };

  // A throwaway account and device.
  const signup = await fetch(`${API}/v1/test/users`, {
    method: 'POST',
    headers: { 'x-cleo-test-signup': secret },
    signal: AbortSignal.timeout(30_000),
  });
  check(signup.status === 201, 'staging made a test account', `HTTP ${signup.status}`);
  const { userId, token: session } = (await signup.json()).data;
  const deviceId = ids.uuidv7();
  const [box, sign] = [cloud.generateX25519(), cloud.generateEd25519()];
  const proof = signing.deviceEnrollmentMessage({
    userId,
    deviceId,
    encryptionPublicKeyHex: box.publicKey.toString('hex'),
    signingPublicKeyHex: sign.publicKey.toString('hex'),
    profile: 'device',
  });
  const any = { safeParse: (data) => ({ success: true, data }) };
  const { credential } = await new http.Http({ baseUrl: API, token: session, fetch }).request(
    'POST',
    '/v1/devices/enroll',
    any,
    {
      deviceId,
      name: 'readable trial test',
      platform: 'other',
      arch: 'other',
      cliVersion: 'staging-readable-trial',
      encryptionPublicKey: box.publicKey.toString('base64'),
      signingPublicKey: sign.publicKey.toString('base64'),
      profile: 'device',
      proof: cloud.signEd25519(sign, proof).toString('base64'),
    },
  );
  const api = (maxAttempts) =>
    new http.Http({ baseUrl: API, token: credential.token, deviceId, fetch, maxAttempts });
  const projectId = ids.uuidv7();
  await projects.registerProject(api(4), { projectId });

  // A new store, marked before its first row.
  const dbPath = join(dir, 'project', '.cleo', 'cleo.db');
  mkdirSync(join(dir, 'project', '.cleo'), { recursive: true });
  const db = stores.getDualScopeNativeDb(await stores.openDualScopeDbAtPath('project', dbPath));
  synthetic.markSyntheticStore(db, 'project');
  capture.setCaptureEnabled(db, 'project', true);
  flags.setSyncFlag(db, 'sync.seal', true, { allowUnreleased: true });
  const registry = new registries.ReplicaRegistry(join(dir, 'registry.json'), deviceId);
  const open = { dbPath, scope: 'project', mode: 'test', registry };
  const { replicaId } = replicas.ensureProjectReplica(db, open);
  const write = (work) => {
    db.exec('BEGIN IMMEDIATE');
    const frame = capture.openCaptureFrame(db, 'write', null);
    work();
    capture.finishCaptureFrame(db, frame);
    db.exec('COMMIT');
    const how = { scope: 'project', env: {}, allowUnreleased: true };
    const out = sealer.sealPending(db, { ...how, replica: replicaId, now: Date.now });
    if (out.refused !== null) throw new Error('the made-up rows were not sealed');
  };
  write(() => {
    const task = db.prepare(
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES (?, ?, 'task', 'pending', 'medium', ?, ?)`,
    );
    for (let n = 1; n <= TASKS; n++)
      task.run(`T${n}`, `made-up task ${n}`, ids.uuidv7(), `fp-${n}`);
    db.prepare(
      `INSERT INTO main.brain_attention (id, content, scope_kind, scope_id, created_at, uid, birth_fp)
       VALUES ('n1', 'made-up note', 'global', 'x', 1, ?, 'fp-n1')`,
    ).run(ids.uuidv7());
  });
  write(() => db.exec("DELETE FROM tasks_tasks WHERE id IN ('T2', 'T3')"));
  // An open conflict, as if a change of another device had lost.
  const other = ids.uuidv7();
  const { uid } = db.prepare("SELECT uid FROM tasks_tasks WHERE id = 'T6'").get();
  const lost = { kind: 'concurrent-edit', table: 'tasks_tasks', uid, columns: ['title'] };
  const opHlc = clocks.encodeHlc({ phys: Date.now(), ctr: 0, replica: other });
  conflicts.recordConflicts(
    db,
    { stream: `project:${projectId}`, seq: 1, txnIdx: 0, opIdx: 0 },
    [{ ...lost, resolution: 'incoming-dropped', opHlc }],
    other,
    new Date().toISOString(),
    { title: 'made-up task 6' },
    { title: 'made-up title that lost' },
  );
  await api(4).request('POST', `/v1/projects/${projectId}/replicas`, any, { deviceId, replicaId });

  const run = (maxAttempts = 4) =>
    trial.runReadableTrial({
      db,
      open,
      calls: new calls.HandshakeCalls(api(maxAttempts), projectId, { personal: false }),
      streams: { shared: `project:${projectId}`, personal: `personal:${projectId}:${userId}` },
      isMine: (replica) => (replica === replicaId ? true : null),
      fetch,
    });
  const matches = async (what) => {
    const { comparison, unchecked, leftOut, waiting } = await run();
    const { status, differences } = comparison;
    // Staging's catalogue may not say yet which column names a file.
    const ok = status === 'verified' || (status === 'incomplete' && unchecked.join() === 'files');
    check(ok, what, JSON.stringify({ status, differences, unchecked, leftOut, waiting }));
  };

  await matches('the first upload matches');
  write(() => db.exec("UPDATE tasks_tasks SET title = 'changed' WHERE id = 'T1'"));
  await matches('an upload of one change matches');
  check(conflicts.resolveConflict(db, 1, new Date().toISOString()), 'the conflict is settled');
  await matches('an upload of a settled conflict matches');
  write(() => db.exec("UPDATE tasks_tasks SET title = 'lost' WHERE id = 'T4'"));
  loseNextPage = true;
  const failed = await run(1).then(
    () => false,
    () => true,
  );
  check(failed && !loseNextPage, 'the answer to a page got lost');
  write(() => db.exec("UPDATE tasks_tasks SET title = 'after the loss' WHERE id = 'T5'"));
  await matches('the run after it matches');
  stores._resetDualScopeDbCache();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const secret = process.env.STAGING_TEST_SIGNUP_SECRET;
  if (!secret) {
    console.error('Set STAGING_TEST_SIGNUP_SECRET. Nothing was done.');
    process.exit(1);
  }
  const dir = mkdtempSync(join(tmpdir(), 'cleo-staging-trial-'));
  // Before anything of CLEO is loaded: nothing of this machine may be read.
  for (const name of Object.keys(process.env))
    if (/^(CLEO|XDG|STAGING|NEXUS)_/.test(name)) delete process.env[name];
  Object.assign(process.env, { HOME: dir, USERPROFILE: dir, CLEO_HOME: join(dir, 'cleo') });
  mkdirSync(process.env.CLEO_HOME);
  process.chdir(dir);
  globalThis.fetch = stagingOnly(globalThis.fetch);
  try {
    await main(secret, dir);
    console.log('PASS');
  } catch (err) {
    // Never the request: its headers hold the credential.
    console.error(err instanceof Error ? err.message : 'failed', err?.details ?? '');
    process.exitCode = 1;
  } finally {
    process.chdir(tmpdir());
    rmSync(dir, { recursive: true, force: true });
  }
}
