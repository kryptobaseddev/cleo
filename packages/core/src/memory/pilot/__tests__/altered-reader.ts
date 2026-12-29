/**
 * An AKB reader that shows other rows than its file holds (T16218).
 *
 * @task T16218
 */

import type { AkbReader, AkbRow, AkbTables } from '@cleocode/contracts/memory/akb-engine.js';

/** The rows of every table, which a test may change. */
export type Tables = Record<string, AkbRow[]>;

/** Read all rows of a file at once. */
export function readAll(reader: AkbReader): Promise<Tables> {
  return reader.readTables(async (tables) => {
    const all: Tables = {};
    for (const name of await tables.names()) {
      const rows: AkbRow[] = [];
      for await (const row of tables.rows(name)) rows.push(row);
      all[name] = rows;
    }
    return all;
  });
}

/**
 * Change what `readTables` shows. Every other call still answers from the file.
 *
 * @returns Puts the reader back as it was.
 */
export async function alterRows(
  reader: AkbReader,
  alter: (tables: Tables) => void,
): Promise<() => void> {
  const { readTables } = reader;
  const all = await readAll(reader);
  alter(all);
  const altered: AkbTables = {
    names: async () => Object.keys(all),
    async *rows(name) {
      yield* all[name] ?? [];
    },
  };
  reader.readTables = (use) => use(altered);
  return () => {
    reader.readTables = readTables;
  };
}
