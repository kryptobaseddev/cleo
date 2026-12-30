import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { applyOp } from '../engine.js';
import { applyOp as oldApplyOp } from '../engine-old.js';
import { mergeSpecFor } from '../rules.js';
import { encodeHlc } from '../../hlc.js';
import { UNSEEN_ROW } from '../types.js';
const R = ['1','2','3'].map((c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`);
let s = 7; const rnd = (n: number) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
const pick = (o: any) => ({ status: o.status, effect: o.effect, next: o.next, written: o.written, skipped: o.skipped });
it('old and new engine: same rows and statuses', () => {
  const tables: Array<[string, string[], Record<string, any[]>]> = [
    ['tasks_tasks', ['title','priority','status','completed_at','cancelled_at','cancellation_reason','pipeline_stage'],
      { title: ['a','b','c'], priority: ['low','high'], pipeline_stage: ['research','testing',null] }],
    ['docs_publications', ['last_blob_sha','published_at'], { last_blob_sha: ['a','b'], published_at: ['x','y'] }],
    ['tasks_releases', ['notes','changelog','created_at'], { notes: ['a','b',null], changelog: ['q','r'], created_at: ['x','y'] }],
  ];
  let ops = 0, more = 0;
  for (let run = 0; run < 20000; run++) {
    const [t, columns, vals] = tables[run % 3]!;
    let a: any = UNSEEN_ROW, b: any = UNSEEN_ROW;
    for (let i = 0; i < 8; i++) {
      const o = i === 0 ? 'I' : ['I','U','U','U','D'][rnd(5)]!;
      const img = () => Object.fromEntries(Object.entries(vals).filter(() => rnd(3) > 0).map(([k, v]) => [k, v[rnd(v.length)]]));
      const h = encodeHlc({ phys: 1700000000000 + rnd(12), ctr: rnd(2), replica: R[rnd(3)]! });
      const op: any = { t, u: 'u', o, h, ...(o !== 'D' ? { a: img() } : {}), ...(rnd(3) > 0 && o !== 'I' ? { b: img() } : {}) };
      const table = mergeSpecFor(t, columns);
      const x: any = applyOp(a, op, { table, writer: R[rnd(3)]!, heirOf: (r) => (r === R[2] ? R[0]! : r) });
      const y: any = oldApplyOp(b, op, { table });
      expect(pick(x)).toEqual(pick(y));
      a = x.next; b = y.next; ops++; more += x.conflicts.length - y.conflicts.length;
    }
  }
  console.log('OLDNEW ops', ops, 'more conflicts', more);
});
it('golden', () => {
  const g = JSON.parse(readFileSync(join(import.meta.dirname, 'golden/merge-vectors.json'), 'utf8'));
  for (const c of g.merge) {
    let row: any = UNSEEN_ROW, old: any = UNSEEN_ROW;
    const was = JSON.stringify(c.row);
    c.outcomes = c.steps.map((st: any, i: number) => {
      const ctx = { table: mergeSpecFor(c.table, c.columns), actorOp: st.actorOp };
      const out = applyOp(row, st.op, ctx), o2 = oldApplyOp(old, st.op, ctx);
      expect(pick(out)).toEqual(pick(o2));
      row = out.next; old = o2.next;
      const before = c.outcomes[i];
      if (before) expect([out.status, out.effect]).toEqual([before.status, before.effect]);
      return { status: out.status, effect: out.effect, conflicts: out.conflicts.map((x) => [x.kind, x.rule ?? null, x.resolution]) };
    });
    if (was !== '{}') expect(row).toEqual(c.row);
    c.row = row;
  }
  console.log('GOLDEN>' + gzipSync(JSON.stringify(g)).toString('base64') + '<GOLDEN');
});
