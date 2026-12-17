/** Offline join proof. Run with node src/portfolio.check.ts. */
import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { projectRows } from './portfolio.ts';

const root = resolve('example');
const local = { current: true, path: root, state: 'live' };
const rows = projectRows(
  [
    { name: 'Local', locations: [{ ...local, path: resolve('archive') }, local] },
    { name: 'Remote', locations: [{ ...local, current: false }] },
    { name: 'Missing', locations: [{ ...local, state: 'missing' }] },
    { name: 'Relative', locations: [{ ...local, path: './example' }] },
  ],
  new Set([root]),
);

assert.equal(rows.length, 4);
assert.equal(rows[0]?.path, root);
assert.equal(rows[0]?.inOrca, true);
for (const row of rows.slice(1)) {
  assert.equal(row.path, '');
  assert.equal(row.inOrca, false);
  assert.equal(row.ready, null);
}
