/** Diagnostic preload for a separate warm daemon, never the timed runs. */
import { subscribe } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';

const file = join(process.env.CLEO_HOME, 'profile.jsonl');
let totals;
for (const [obj, methods, field] of [
  [JSON, ['parse', 'stringify'], 'json'],
  [DatabaseSync.prototype, ['prepare', 'exec'], 'sqlite'],
  [StatementSync.prototype, ['all', 'get', 'run', 'iterate'], 'sqlite'],
]) {
  for (const key of methods) {
    const fn = obj[key];
    obj[key] = function (...args) {
      if (!totals) return fn.apply(this, args);
      const start = performance.now();
      try {
        return fn.apply(this, args);
      } finally {
        totals[field] += performance.now() - start;
      }
    };
  }
}
// Requests run serially. A connect-only probe never sends a request.
subscribe('net.server.socket', ({ socket }) => {
  socket.prependOnceListener('data', () => {
    const start = performance.now();
    totals = { total: 0, json: 0, sqlite: 0 };
    socket.once('finish', () => {
      const row = { ...totals, total: performance.now() - start };
      totals = undefined;
      appendFileSync(file, JSON.stringify(row) + '\n');
    });
  });
});
