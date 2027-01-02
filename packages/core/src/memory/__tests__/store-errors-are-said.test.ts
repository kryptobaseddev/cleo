/**
 * A catch around the store in this folder that gives an empty result says so: in its result, in the
 * log (`swallowed`), or it stands here with a reason (T16914). Comments do not count as saying it.
 *
 * @task T16914
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const FOLDER = fileURLToPath(new URL('..', import.meta.url));

/** Silent on purpose: file and function, and why. */
const SILENT: Readonly<Record<string, string>> = {
  'brain-search.ts checkFts5Available':
    'asks whether this SQLite has FTS5; an error is the answer no',
  'brain-search.ts prepareFts5ForRead':
    'the result says searchable or not, and the LIKE search answers',
  'brain-search.ts rebuildFts5Index': 'an index that does not exist yet is made by the next write',
  'brain-search.ts searchWithFts5':
    'a question can break the full-text syntax; the LIKE search answers',
  'brain-sweep-executor.ts executeSweep':
    'a pragma for waiting; without it a busy store is an error',
  'claude-mem-migration.ts migrateClaudeMem': 'only the rollback; the first error is thrown',
  'embedding-queue.ts initWorker': 'no worker threads: the queue works in this thread',
  'engine-compat.ts memoryDecisionFind': 'a question can break the full-text syntax; LIKE answers',
  'retrieval/log-retrieval.ts logGlobalRetrieval': 'the result says unrecorded',
};

const STORE = /prepare|exec\(|\.all\(|\.get\(|\.run\(|select\(|getBrain|nativeDb|accessor|db\./;
const SAYS = /throw|warn|error\(|log\.|failed\(|console\.|swallowed\(/i;

/** Every silent catch around the store, as file and function. */
function silentCatches(): Set<string> {
  const found = new Set<string>();
  for (const name of readdirSync(FOLDER, { recursive: true, encoding: 'utf8' })) {
    if (!name.endsWith('.ts') || name.includes('__tests__')) continue;
    const path = join(FOLDER, name);
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node, fn: string): void => {
      const named = ts.isFunctionLike(node) && node.name ? node.name.getText() : fn;
      if (ts.isCatchClause(node)) {
        const error = node.variableDeclaration?.name.getText();
        const body = node.block.statements.map((statement) => statement.getText()).join('\n');
        const says = SAYS.test(body) || (error && new RegExp(`\\b${error}\\b`).test(body));
        if (!says && STORE.test(node.parent.tryBlock.getText()))
          found.add(`${relative(FOLDER, path).replaceAll('\\', '/')} ${named}`);
      }
      ts.forEachChild(node, (child) => visit(child, named));
    };
    visit(source, 'module');
  }
  return found;
}

describe('errors of the store in memory code', () => {
  it('are said, or stand on the list with a reason', () => {
    const found = silentCatches();
    expect([...found].filter((place) => !(place in SILENT))).toEqual([]);
    expect(Object.keys(SILENT).filter((place) => !found.has(place))).toEqual([]); // taken off when repaired
  });
});
