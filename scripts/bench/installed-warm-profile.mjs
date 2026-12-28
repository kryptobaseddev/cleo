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
      if (!totals) {
        const result = fn.apply(this, args);
        // This branch runs outside the measured response, once the socket finishes.
        if (
          key === 'run' &&
          result.changes &&
          /^insert/i.test(this.sourceSQL) &&
          this.sourceSQL.includes('brain_retrieval_log')
        ) {
          appendFileSync(join(process.env.CLEO_HOME, 'retrievals.jsonl'), args.at(-1) + '\n');
        }
        return result;
      }
      const start = performance.now();
      try {
        const result = fn.apply(this, args);
        // Distinguish a balanced cold-open lease from changes to application data.
        if (
          key === 'run' &&
          result.changes &&
          /^\s*(?:insert|replace|update|delete)\b/i.test(this.sourceSQL)
        ) {
          const change = /^\s*(INSERT INTO|DELETE FROM|UPDATE) (\w+)( SET active = 0)?\b/i.exec(
            this.sourceSQL,
          );
          totals.changes.push([
            change?.[3] ? 'release' : change?.[1],
            change?.[2],
            Number(result.changes),
          ]);
        }
        return result;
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
    totals = { total: 0, json: 0, sqlite: 0, changes: [] };
    socket.once('finish', () => {
      const row = { ...totals, total: performance.now() - start };
      totals = undefined;
      appendFileSync(file, JSON.stringify(row) + '\n');
    });
  });
});
