/**
 * Every shipped file that reads or changes memory (T16558). A file that is new here is
 * not listed and fails the search, so somebody looks at it before memory gets a second
 * backend: whether it reads what an export may answer, or changes what one was made of.
 *
 * A file is found when it does one of these, comments left out:
 * - it names a memory table that the pilot carries, in SQL or as a Drizzle table;
 * - it opens the memory store, or takes its accessor;
 * - it stands outside `memory/` and names a function that a module there exports. The
 *   functions are read from the source, so a new one counts at once;
 * - it asks for a memory operation by name, as a dispatch or as a command.
 *
 * What it cannot see: SQL whose table name is put together from parts, and a caller of
 * one of these callers. What a caller only hands on is found at its first step.
 *
 * @task T16558
 * @epic T14723
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MEMORY_CALLERS } from './memory-callers.js';

const ROOT = fileURLToPath(new URL('../../../../../../', import.meta.url));
const MEMORY = 'packages/core/src/memory/';
const SHIPPED = [
  ':(glob)packages/*/src/**',
  ':(glob)packages/*/bin/**',
  ':(glob)crates/*/src/**',
  ':(exclude,glob)**/__tests__/**',
  ':(exclude,glob)**/*.test.ts',
  ':(exclude,glob)**/*.md',
  ':(exclude,glob)**/*.json',
];

const NOUNS = [
  ['decisions', 'Decisions'],
  ['patterns', 'Patterns'],
  ['learnings', 'Learnings'],
  ['observations', 'Observations'],
  ['sticky_notes', 'StickyNotes'],
  ['sticky_tags', 'StickyTags'],
  ['attention', 'Attention'],
  ['page_nodes', 'PageNodes'],
  ['page_edges', 'PageEdges'],
  ['memory_links', 'MemoryLinks'],
  ['task_observations', 'TaskObservations'],
] as const;
const TABLES = [
  ...NOUNS.flatMap(([table, drizzle]) => ['brain_' + table, 'brain' + drizzle]),
  'stickyTags',
];
const DOORS = [
  'getBrainDb',
  'getBrainNativeDb',
  'getBrainAccessor',
  'openProjectBrainNativeDb',
  'bindBrainDomain',
  'establishBrainSchema',
  'BrainDataAccessor',
];
/** As a dispatch, ['memory', 'find'], and as a command in a shell script. */
const BY_NAME = ["'query', 'memory', '", "'mutate', 'memory', '", "['memory', '", '_cmd" memory '];

/** Modules in the folder that hold no memory rows: manifests, models, locks, dates, rules. */
const OTHER_MODULES =
  /^(index|manifest-|pipeline-manifest|steward-unit|redaction|dispatch-trace|llm-backend|embedding-(local|queue)|brain-(host|dates|embedding|writer-thread)|edge-types|typed-store|decision-(recorder|contradiction)|recall-ranking|quality-scoring|promotion-score|dream-lock|retrieval\/get-current|observation-type|auto-row-rules)/;
/** Names that other code uses for something else, such as the context of a canvas. */
const HOMONYMS = new Set(['getContext', 'getImpact', 'deriveSessionId']);

interface Line {
  readonly file: string;
  readonly text: string;
}

/** Lines that are no comment. In a folder that is no repository, all files are searched. */
function search(root: string, flags: readonly string[], patterns: readonly string[]): Line[] {
  const outside = root === ROOT ? [] : ['--no-index'];
  const asked = patterns.flatMap((pattern) => ['-e', pattern]);
  let found: string;
  try {
    found = execFileSync('git', ['grep', '-nI', ...outside, ...flags, ...asked, '--', ...SHIPPED], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 2 ** 28,
    });
  } catch (error) {
    // Exit code 1 says that nothing was found.
    if (error instanceof Error && 'status' in error && error.status === 1) return [];
    throw error;
  }
  return found.split('\n').flatMap((line) => {
    const [, file, text] = /^([^:]+):\d+:(.*)$/.exec(line) ?? [];
    if (file === undefined || text === undefined) return [];
    return /^\s*(\/\/|\/\*|\*|<!--|#)/.test(text) ? [] : [{ file, text }];
  });
}

/** Lines that hold one of these names as a whole word, which Git finds slowly for so many. */
function searchNames(root: string, names: readonly string[]): Line[] {
  const word = new RegExp('\\b(' + names.join('|') + ')\\b');
  return search(root, ['-F'], names).filter(({ text }) => word.test(text));
}

/** The functions that the memory modules of this source export. */
function memoryFunctions(root: string): string[] {
  const exported = search(root, ['-E'], ['^export (async )?function [A-Za-z0-9_]+']);
  return exported.flatMap(({ file, text }) => {
    if (!file.startsWith(MEMORY) || file.startsWith(MEMORY + 'pilot/')) return [];
    if (OTHER_MODULES.test(file.slice(MEMORY.length))) return [];
    const [, name] = /function (\w+)/.exec(text) ?? [];
    return name === undefined || HOMONYMS.has(name) ? [] : [name];
  });
}

function memoryCallers(root: string): string[] {
  const direct = searchNames(root, [...TABLES, ...DOORS]);
  const through = searchNames(root, memoryFunctions(root)).filter(
    ({ file }) => !file.startsWith(MEMORY),
  );
  const found = [...direct, ...through, ...search(root, ['-F'], BY_NAME)];
  return [...new Set(found.map(({ file }) => file))].sort();
}

const { changes, reads, names } = MEMORY_CALLERS;
const listed = [...changes, ...reads, ...names];

describe('the map of every memory caller', () => {
  it('lists each shipped file that reads or changes memory, and no other', () => {
    const found = memoryCallers(ROOT);
    // Add a new file to memory-callers.ts, under what it does. Take out one that is gone.
    expect({
      notListed: found.filter((file) => !listed.includes(file)),
      gone: listed.filter((file) => !found.includes(file)),
    }).toEqual({ notListed: [], gone: [] });
    expect(new Set(listed).size).toBe(listed.length);
  }, 60_000);

  it('lists no file as a reader that writes a memory table itself', () => {
    const tables = '(main\\.)?(' + NOUNS.map(([table]) => 'brain_' + table).join('|') + ')';
    const drizzle = '([A-Za-z]+\\.)?(' + NOUNS.map(([, name]) => 'brain' + name).join('|') + ')';
    const writes = search(
      ROOT,
      ['-E'],
      [
        '(INSERT (OR [A-Z]+ )?INTO|UPDATE|DELETE FROM) ' + tables,
        '\\.(insert|update|delete)\\(' + drizzle + '\\)',
      ],
    );
    expect(writes.length).toBeGreaterThan(20);
    const writers = new Set(writes.map(({ file }) => file));
    expect([...writers].filter((file) => !changes.includes(file))).toEqual([]);
  }, 60_000);

  it('finds an invented caller of each sort, and no comment', () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-callers-'));
    try {
      const files = {
        [MEMORY + 'invented.ts']: 'export async function recallInvented() {}',
        'packages/one/src/calls.ts': 'await recallInvented();',
        'packages/one/src/sql.ts': "db.prepare('SELECT 1 FROM main.brain_decisions');",
        'packages/two/src/drizzle.ts': 'db.select().from(schema.brainPageEdges);',
        'packages/two/bin/door.mjs': 'const db = await getBrainDb(root);',
        'packages/two/src/dispatch.ts': "dispatch('query', 'memory', 'find', {});",
        'packages/two/src/hook.sh': '"$cleo_cmd" memory observe "text"',
        'crates/three/src/lib.rs': 'let sql = "DELETE FROM brain_observations";',
        'packages/one/src/comment.ts': ' * reads brain_decisions through getBrainDb',
        'packages/one/src/other.ts': "const words = ['tasks', 'brain_decisions_other'];",
        'packages/one/src/__tests__/sql.test.ts': 'SELECT 1 FROM brain_decisions',
      };
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text + '\n');
      }
      expect(memoryCallers(root)).toEqual([
        'crates/three/src/lib.rs',
        'packages/one/src/calls.ts',
        'packages/one/src/sql.ts',
        'packages/two/bin/door.mjs',
        'packages/two/src/dispatch.ts',
        'packages/two/src/drizzle.ts',
        'packages/two/src/hook.sh',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
