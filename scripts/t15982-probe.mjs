// Scratch branch only (T16398): say per attempt which comparison of copyDoctorView fails.
import { readFileSync, writeFileSync } from 'node:fs';
const file = 'packages/core/src/store/open-cleo-db.ts';
let s = readFileSync(file, 'utf8');
const swap = (from, to) => {
  if (s.split(from).length !== 2) throw new Error('anchor ' + from);
  s = s.replace(from, () => to);
};
swap(`  const deadline = Date.now() + 2_000;
  // SQLite updates`, `  const deadline = Date.now() + 2_000;
  const t0 = performance.now();
  const why: string[] = [];
  const note = (end: string): void =>
    process.getBuiltinModule('node:fs').appendFileSync(
      '/tmp/t15982.jsonl',
      JSON.stringify({ target: target.includes('cleo-home') ? 'global' : target.slice(-30), end, ms: Math.round(performance.now() - t0), why }) + '\\n',
    );
  // SQLite updates`);
const a = s.indexOf(`      if (
        shm === sidecar(`), b = s.indexOf(`        return;
`, a);
if (a < 0 || b < 0) throw new Error('no comparison');
s = s.slice(0, a) + `      const live = storeSnapshotIdentity(target);
      const copy = storeSnapshotIdentity(file);
      const bad = [
        shm === sidecar(file + '-shm') || 'shm-copy',
        shm === sidecar(target + '-shm') || 'shm-live',
        journal === sidecar(file + '-journal') || 'journal-copy',
        journal === sidecar(target + '-journal') || 'journal-live',
        before.duplicateKey === copy.duplicateKey || 'data-copy',
        before.cacheKey === live.cacheKey || 'data-live',
      ].filter((x) => x !== true);
      why.push(Math.round((performance.now() - t0) * 10) / 10 + ':' + bad.join('+'));
      if (bad.length === 0) {
        note('stable');
        return;
      }
` + s.slice(b + '        return;\n'.length);
swap(`    if (Date.now() >= deadline) break;
    for (const suffix of REPAIR_SIDECARS) rmSync(file + suffix`, `    if (Date.now() >= deadline) break;
    if (attempt === 15) note('refused');
    for (const suffix of REPAIR_SIDECARS) rmSync(file + suffix`);
swap(`    if (Date.now() >= deadline) break;
`, `    if (Date.now() >= deadline) {
      note('refused-time');
      break;
    }
`);
writeFileSync(file, s);
