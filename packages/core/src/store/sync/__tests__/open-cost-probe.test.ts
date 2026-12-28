/** Measurement only (T16250): where the first open by project root spends its time. Never merged. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import { getDb } from '../../sqlite.js';
import { setCaptureEnabled } from '../capture.js';
import { setSyncFlag } from '../flags.js';

const SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const OUT = process.env.PROBE_OUT as string;
const say = (s: string) => appendFileSync(OUT, s + '\n');

let sql: Map<string, { n: number; ms: number }> | null = null;
function timed<A extends unknown[], T>(key: string, fn: () => T): T {
  if (!sql) return fn();
  const t = performance.now();
  try {
    return fn();
  } finally {
    const k = key.replace(/\s+/g, ' ').slice(0, 110);
    const e = sql.get(k) ?? { n: 0, ms: 0 };
    e.n++;
    e.ms += performance.now() - t;
    sql.set(k, e);
  }
}
const proto = DatabaseSync.prototype;
const exec = proto.exec;
proto.exec = function (s: string) {
  return timed('exec ' + s, () => exec.call(this, s));
};
const prepare = proto.prepare;
proto.prepare = function (s: string, ...rest: []) {
  const st = timed('prepare ' + s, () => prepare.call(this, s, ...rest));
  for (const m of ['run', 'all', 'get'] as const) {
    const f = st[m] as (...a: unknown[]) => unknown;
    Object.defineProperty(st, m, {
      value: (...a: unknown[]) => timed(m + ' ' + s, () => f.apply(st, a)),
    });
  }
  return st;
};

async function step(name: string, fn: () => Promise<unknown>) {
  const s = new Session();
  s.connect();
  await s.post('Profiler.enable');
  await s.post('Profiler.setSamplingInterval', { interval: 1000 });
  await s.post('Profiler.start');
  sql = new Map();
  const cpu0 = process.cpuUsage();
  const t = performance.now();
  await fn();
  const ms = performance.now() - t;
  const cpu = process.cpuUsage(cpu0);
  const rows = [...sql.entries()].sort((a, b) => b[1].ms - a[1].ms);
  sql = null;
  const { profile } = await s.post('Profiler.stop');
  s.disconnect();
  const total = rows.reduce((a, r) => a + r[1].ms, 0);
  say(
    `\n## ${name}: wall ${ms.toFixed(0)} ms, cpu ${((cpu.user + cpu.system) / 1000).toFixed(0)} ms, SQL ${total.toFixed(0)} ms in ${rows.reduce((a, r) => a + r[1].n, 0)} calls`,
  );
  for (const [k, v] of rows.slice(0, 14)) say(`  sql ${v.ms.toFixed(0)} ms x${v.n} ${k}`);
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const self = new Map<number, number>();
  (profile.samples ?? []).forEach((id, i) =>
    self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas?.[i] ?? 0)),
  );
  const label = (id: number) => {
    const f = byId.get(id)?.callFrame;
    return f
      ? `${f.functionName || '(anon)'} ${f.url.split('/').slice(-2).join('/')}:${f.lineNumber + 1}`
      : '?';
  };
  const selfBy = new Map<string, number>();
  const incl = new Map<string, number>();
  for (const [id, us] of self) {
    selfBy.set(label(id), (selfBy.get(label(id)) ?? 0) + us);
    const seen = new Set<string>();
    for (let n: number | undefined = id; n !== undefined; n = parent.get(n)) seen.add(label(n));
    for (const l of seen) incl.set(l, (incl.get(l) ?? 0) + us);
  }
  const top = (m: Map<string, number>, n: number) =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  for (const [l, us] of top(selfBy, 12)) say(`  self ${(us / 1000).toFixed(0)} ms ${l}`);
  for (const [l, us] of top(incl, 45)) say(`  incl ${(us / 1000).toFixed(0)} ms ${l}`);
}

it('measures the first open by root', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-probe-'));
  mkdirSync(join(dir, 'home', 'cleo'), { recursive: true });
  vi.stubEnv('HOME', join(dir, 'home'));
  vi.stubEnv('CLEO_HOME', join(dir, 'home', 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  for (const name of ['capture', 'plain', 'capture2']) {
    const root = join(dir, name);
    mkdirSync(join(root, '.cleo'), { recursive: true });
    mkdirSync(join(root, '.git'));
    let db: DatabaseSync | undefined;
    await step(`${name}: raw open`, async () => {
      db = getDualScopeNativeDb(
        await openDualScopeDbAtPath('project', join(root, '.cleo', 'cleo.db')),
      );
    });
    if (name !== 'plain') {
      await step(`${name}: switch capture and sealing on`, async () => {
        setCaptureEnabled(db as DatabaseSync, 'project', true, { schemaRoot: SCHEMA });
        setSyncFlag(db as DatabaseSync, 'sync.seal', true, {
          schemaRoot: SCHEMA,
          allowUnreleased: true,
        });
      });
    }
    await step(`${name}: getDb(root)`, () => getDb(root));
  }
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
  expect(true).toBe(true);
}, 300_000);
