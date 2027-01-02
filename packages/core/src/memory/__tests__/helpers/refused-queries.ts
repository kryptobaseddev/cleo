/**
 * Records every query that SQLite refuses because of what the store looks like: an unknown table or
 * column, or a broken statement. Code that catches such an error and goes on with an empty result
 * looks as if there was nothing to do. Four parts of memory consolidation were dead for months that
 * way, and their tests used a stand-in for the database (T16914).
 *
 * @task T16914
 */

import { DatabaseSync, StatementSync } from 'node:sqlite';

/** An error of the statement itself, not of the data. */
const REFUSED =
  /no such (table|column|function|index)|has no column|ambiguous column|syntax error|misuse of/;

/** One refused query. */
export interface RefusedQuery {
  sql: string;
  error: string;
}

/**
 * Run something and record what SQLite refused meanwhile, on every connection of this process.
 *
 * @param run - What to run.
 * @returns Its result, and each refused query once.
 */
export async function recordRefusedQueries<T>(
  run: () => Promise<T>,
): Promise<{ result: T; refused: RefusedQuery[] }> {
  const refused = new Map<string, RefusedQuery>();
  const note = (sql: string, err: unknown): void => {
    const error = err instanceof Error ? err.message : String(err);
    const text = sql.replace(/\s+/g, ' ').trim();
    if (REFUSED.test(error)) refused.set(`${error}|${text}`, { sql: text, error });
  };
  const restore: Array<() => void> = [];
  for (const name of ['prepare', 'exec'] as const) {
    const original = DatabaseSync.prototype[name] as (this: DatabaseSync, sql: string) => unknown;
    Object.defineProperty(DatabaseSync.prototype, name, {
      configurable: true,
      writable: true,
      value(this: DatabaseSync, sql: string, ...rest: unknown[]) {
        try {
          return Reflect.apply(original, this, [sql, ...rest]);
        } catch (err) {
          note(sql, err);
          throw err;
        }
      },
    });
    restore.push(() =>
      Object.defineProperty(DatabaseSync.prototype, name, {
        configurable: true,
        writable: true,
        value: original,
      }),
    );
  }
  for (const name of ['run', 'get', 'all', 'iterate'] as const) {
    const original = StatementSync.prototype[name] as (...args: unknown[]) => unknown;
    Object.defineProperty(StatementSync.prototype, name, {
      configurable: true,
      writable: true,
      value(this: StatementSync, ...args: unknown[]) {
        try {
          return Reflect.apply(original, this, args);
        } catch (err) {
          note(this.sourceSQL, err);
          throw err;
        }
      },
    });
    restore.push(() =>
      Object.defineProperty(StatementSync.prototype, name, {
        configurable: true,
        writable: true,
        value: original,
      }),
    );
  }
  try {
    const result = await run();
    return { result, refused: [...refused.values()] };
  } finally {
    for (const undo of restore) undo();
  }
}
