/**
 * Every shipped file that reads or changes memory, or the documents that go with it
 * (T16558). A file that is new here is not listed and fails the search, so somebody looks
 * at it before memory gets a second backend: whether it reads what an export may answer,
 * or changes what one was made of.
 *
 * A file is found when it does one of these, comments left out:
 * - it names a table that the pilot carries, in SQL or as a Drizzle table. The tables are
 *   read from the pilot's plan, so a new one counts at once;
 * - it opens the memory store, or takes its accessor;
 * - it names a function that another file exports, where that file is a memory module or a
 *   module that works on the document tables itself. These are read from the source too;
 * - it asks for a memory or document operation by name, as a dispatch or as a command.
 *
 * What it cannot see: SQL whose table name is put together from parts, a command inside a
 * longer text, and a caller of one of these callers. What a caller only hands on is found
 * at its first step. Not searched: generated files, and what does not run in the product,
 * which is tests, texts, data, migrations, vendored code, and the scripts that build a package.
 * A folder of memory modules stands on the list as one line, and covers all files in it.
 *
 * @task T16558
 * @epic T14723
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MEMORY_CALLERS } from './memory-callers.js';

const ROOT = fileURLToPath(new URL('../../../../../../', import.meta.url));
const MEMORY = 'packages/core/src/memory/';
const SHIPPED = [
  ':(glob)packages/**',
  ':(glob)crates/**',
  ...[
    '**/__tests__/**',
    '**/tests/**',
    '**/*.test.*',
    '**/*.check.ts',
    '**/test_*.py',
    '**/*.md',
    '**/*.json',
    '**/*.sql',
    '**/*.snapshot',
    '**/generated/**',
    '**/generated.*',
    '**/*.generated.*',
    '**/*.gen.ts',
    'packages/*/scripts/**',
    'packages/*/vitest*',
    'packages/caamp/docs/**',
    'packages/core/vendor/**',
  ].map((path) => ':(exclude,glob)' + path),
];

/** The tables that the plan of the pilot carries. */
const CARRIED = [
  ...readFileSync(join(ROOT, MEMORY, 'pilot/table-plan.ts'), 'utf8').matchAll(
    /^ {2}(\w+): (?:CARRIED,|\{\n {4}home: 'carried')/gm,
  ),
].flatMap(([, table]) => table ?? []);
const drizzleName = (table: string): string =>
  table.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());
/** The task schema exports two document tables under their old names. */
const RENAMED = ['attachments', 'attachmentRefs'];
const MEMORY_NAMES = CARRIED.filter((table) => table.startsWith('brain_'));
const DOCUMENT_NAMES = CARRIED.filter((table) => !table.startsWith('brain_'));
const bothNames = (tables: readonly string[]): string[] => [...tables, ...tables.map(drizzleName)];

const DOORS = [
  'getBrainDb',
  'getBrainNativeDb',
  'getBrainAccessor',
  'openProjectBrainNativeDb',
  'bindBrainDomain',
  'establishBrainSchema',
  'BrainDataAccessor',
];
/** As a dispatch, ('query', 'memory', 'find'), as arguments, ['docs', 'add'], and in a shell. */
const BY_NAME = [
  /(?:[[(]|["'](?:query|mutate|cleo)["'],)\s*["'](?:memory|docs)["'],\s*["']\w/,
  /["'](?:query|mutate)["'],\s*["']pipeline["'],\s*["']manifest/,
  /(?:_cmd"|^\s*cleo) (?:memory|docs) [a-z]/m,
];

/** Modules in the folder that hold no memory rows: models, locks, dates, rules. */
const OTHER_MODULES =
  /^(index|manifest-(builder|filter)|steward-unit|redaction|dispatch-trace|llm-backend|embedding-(local|queue)|brain-(host|dates|embedding|writer-thread)|edge-types|typed-store|decision-(recorder|contradiction)|recall-ranking|quality-scoring|promotion-score|dream-lock|retrieval\/get-current|observation-type|auto-row-rules)/;
/** Where modules work on the document rows; one counts when it names such a table itself. */
const DOCUMENT_MODULES =
  /^packages\/core\/src\/(docs\/|store\/([a-z-]*attachment|conduit-doc|decision-adr))[a-z-]*\.ts$/;
/** Names that other code uses for something else, such as the context of a canvas. */
const HOMONYMS = new Set(['getContext', 'getImpact', 'deriveSessionId', 'filterEntries']);

/** The shipped text files, each with its lines that are no comment. */
type Source = ReadonlyMap<string, readonly string[]>;

/** In a folder that is no repository, all files count. */
function readSource(root: string): Source {
  const outside = root === ROOT ? [] : ['--no-index'];
  const files = execFileSync('git', ['grep', '-lIz', ...outside, '-e', '', '--', ...SHIPPED], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 2 ** 28,
  });
  return new Map(
    files
      .split('\0')
      .filter((file) => file !== '')
      .map((file) => {
        const lines = readFileSync(join(root, file), 'utf8').split('\n');
        return [file, lines.filter((line) => !/^\s*(\/\/|\/\*|\*|<!--|#)/.test(line))];
      }),
  );
}

const filesWith = (source: Source, asked: RegExp): string[] =>
  [...source].flatMap(([file, lines]) => (lines.some((line) => asked.test(line)) ? [file] : []));
const anyOf = (names: readonly string[]): string => '\\b(' + names.join('|') + ')\\b';

/** Files that name a carried document table. */
function documentFiles(source: Source): string[] {
  const renamed = '(' + RENAMED.join('|') + ')';
  const calls = '(from|insert|update|delete|Join)\\(' + renamed + '[,)]';
  const sql = '(FROM|JOIN|INTO|UPDATE) ' + renamed + '\\b';
  const names = anyOf(bothNames(DOCUMENT_NAMES));
  return filesWith(source, new RegExp(names + '|' + calls + '|' + sql));
}

/** The functions that count as a way to the rows, each with the files that export one. */
function functions(source: Source, documents: readonly string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [file, lines] of source) {
    const counts = file.startsWith(MEMORY)
      ? !file.startsWith(MEMORY + 'pilot/') && !OTHER_MODULES.test(file.slice(MEMORY.length))
      : DOCUMENT_MODULES.test(file) && documents.includes(file);
    if (!counts) continue;
    for (const line of lines) {
      const [, name] = /^export (?:async )?function (\w+)/.exec(line) ?? [];
      if (name === undefined || HOMONYMS.has(name)) continue;
      found.set(name, [...(found.get(name) ?? []), file]);
    }
  }
  return found;
}

function memoryCallers(root: string): string[] {
  const source = readSource(root);
  const documents = documentFiles(source);
  const exported = functions(source, documents);
  const word = new RegExp(anyOf([...exported.keys()]), 'g');
  const found = [
    ...documents,
    ...filesWith(source, new RegExp(anyOf([...bothNames(MEMORY_NAMES), 'stickyTags', ...DOORS]))),
  ];
  for (const [file, lines] of source) {
    // The words of one request may stand on lines of their own.
    const text = lines.join('\n');
    // What a file calls its own function says nothing, unless another file exports that name
    // too: then one of them may stand in front of the other.
    const through = text
      .match(word)
      ?.some((name) => exported.get(name)?.some((exporter) => exporter !== file));
    if (through || BY_NAME.some((asked) => asked.test(text))) found.push(file);
  }
  return [...new Set(found)].sort();
}

/** Files that write a carried table themselves. */
function memoryWriters(root: string): string[] {
  const tables = '(main\\.)?(' + [...CARRIED, 'attachments', 'attachment_refs'].join('|') + ')';
  const drizzle = [...CARRIED.map(drizzleName), ...RENAMED].join('|');
  const sql = '(INSERT (OR [A-Z]+ )?INTO|UPDATE|DELETE FROM) ' + tables + '\\b';
  const calls = '\\.(insert|update|delete)\\((\\w+\\.)?(' + drizzle + ')\\)';
  return filesWith(readSource(root), new RegExp(sql + '|' + calls));
}

type Callers = typeof MEMORY_CALLERS;
const inFolder = ({ folders }: Callers, file: string): boolean =>
  folders.some((folder) => file.startsWith(folder));

/** What to do about each file that is found and not listed, or listed and not found. */
function problems(root: string, callers: Callers): string[] {
  const found = memoryCallers(root);
  const writers = memoryWriters(root);
  const files = [...callers.changes, ...callers.reads, ...callers.names];
  const missing = found
    .filter((file) => !files.includes(file) && !inFolder(callers, file))
    .map((file) => {
      const group = writers.includes(file)
        ? 'changes'
        : 'reads (or changes, if what it calls writes memory)';
      return (
        file +
        ' uses memory. Add this line to memory-callers.ts, group ' +
        group +
        ":  '" +
        file +
        "',  The list exists so that somebody looks at every use of memory before memory gets " +
        'a second backend.'
      );
    });
  const stale = [...callers.folders, ...files]
    .filter(
      (path) =>
        !found.some((file) => file === path || (path.endsWith('/') && file.startsWith(path))),
    )
    .map((path) =>
      existsSync(join(root, path))
        ? path + ' no longer uses memory. Take its line out of memory-callers.ts.'
        : path +
          ' was renamed or deleted. Change its line in memory-callers.ts to the new name, or take it out.',
    );
  return [...missing, ...stale];
}

describe('the map of every memory caller', () => {
  it('lists each shipped file that reads or changes memory, and no other', () => {
    expect(CARRIED).toHaveLength(21);
    const found = problems(ROOT, MEMORY_CALLERS);
    expect(found, found.join('\n')).toEqual([]);
    const { changes, reads, names } = MEMORY_CALLERS;
    const files = [...changes, ...reads, ...names];
    expect(new Set(files).size).toBe(files.length);
    expect(files.filter((file) => inFolder(MEMORY_CALLERS, file))).toEqual([]);
  }, 60_000);

  it('lists no file as a reader that writes a carried table itself', () => {
    const writers = memoryWriters(ROOT);
    expect(writers.length).toBeGreaterThan(20);
    const { changes } = MEMORY_CALLERS;
    const others = writers.filter((file) => !inFolder(MEMORY_CALLERS, file));
    expect(others.filter((file) => !changes.includes(file))).toEqual([]);
  }, 60_000);

  it('says what to do about a new, a renamed and a former caller', () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-callers-'));
    try {
      const files = {
        'packages/one/src/reads.ts': 'const db = await getBrainDb(root);',
        'packages/one/src/writes.ts': "db.exec('DELETE FROM brain_attention');",
        'packages/one/src/former.ts': 'export const nothing = 1;',
        'packages/two/src/covered.ts': 'const db = await getBrainDb(root);',
      };
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text + '\n');
      }
      const said = problems(root, {
        folders: ['packages/two/src/', 'packages/three/src/'],
        changes: ['packages/one/src/renamed.ts'],
        reads: ['packages/one/src/former.ts'],
        names: [],
      });
      expect(said).toEqual([
        expect.stringContaining(
          "group reads (or changes, if what it calls writes memory):  'packages/one/src/reads.ts',",
        ),
        expect.stringContaining("group changes:  'packages/one/src/writes.ts',"),
        expect.stringContaining('packages/three/src/ was renamed or deleted.'),
        expect.stringContaining('packages/one/src/renamed.ts was renamed or deleted.'),
        expect.stringContaining('packages/one/src/former.ts no longer uses memory.'),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds an invented caller in each area, and nothing else', () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-callers-'));
    try {
      // By area: the file, and whether the search has to find it.
      const files: Record<string, readonly [text: string, found: boolean]> = {
        // Tables and doors
        'packages/one/src/sql.ts': ["db.prepare('SELECT 1 FROM main.brain_decisions');", true],
        'packages/two/src/drizzle.ts': ['db.select().from(schema.brainPageEdges);', true],
        'packages/two/bin/door.mjs': ['const db = await getBrainDb(root);', true],
        'crates/three/src/lib.rs': ['let sql = "DELETE FROM brain_observations";', true],
        // Through a function, from outside the folder and from inside it
        [MEMORY + 'invented.ts']: ['export async function recallInvented() {}', false],
        'packages/one/src/calls.ts': ['await recallInvented();', true],
        [MEMORY + 'session-invented.ts']: ['const kept = await recallInvented();', true],
        // Two files with one name for a function, where one stands in front of the other
        [MEMORY + 'llm-kept.ts']: ['export async function keepAlike() {}', true],
        [MEMORY + 'auto-kept.ts']: [
          "export async function keepAlike() {\n  (await import('./llm-kept.js')).keepAlike();\n}",
          true,
        ],
        // Folders beside src
        'packages/four/extensions/hooks.ts': ['  spawn("cleo", [\n  "memory", "observe",', true],
        'packages/four/extensions/bridge.ts': ['await core.recallInvented(query);', true],
        'packages/four/plugin/src/knowledge.ts': ["return ['memory', 'recent', ...limit];", true],
        'packages/four/scripts-of-skill/run.py': ['["cleo", "docs", "add", owner]', true],
        // By name
        'packages/two/src/dispatch.ts': ["dispatch('query', 'memory', 'find', {});", true],
        'packages/two/src/manifest.ts': [
          "dispatch(\n  'mutate',\n  'pipeline',\n  'manifest.append',",
          true,
        ],
        'packages/two/src/hook.sh': ['"$cleo_cmd" memory observe "text"', true],
        // Documents
        'packages/five/src/sql.ts': ["db.exec('UPDATE conduit_doc_heads SET uid = 1');", true],
        'packages/five/src/drizzle.ts': ['db.insert(docsWikilinks).values(edge);', true],
        'packages/five/src/renamed.ts': ['await db.select().from(attachments).all();', true],
        'packages/core/src/docs/invented.ts': [
          'export function keepInvented() {}\ntx.insert(docsAttachments);',
          true,
        ],
        'packages/five/src/calls.ts': ['await keepInvented();', true],
        // None of these
        'packages/one/src/comment.ts': [' * reads brain_decisions through getBrainDb', false],
        'packages/one/src/other.ts': ["const words = ['tasks', 'brain_decisions_other'];", false],
        'packages/one/src/words.ts': ["const areas = ['tasks', 'docs', 'memory', 'check'];", false],
        'packages/one/src/field.ts': ['for (const attachment of mail.attachments) {}', false],
        'packages/one/src/generated/sql.ts': ['SELECT 1 FROM brain_decisions', false],
        'packages/one/src/__tests__/sql.test.ts': ['SELECT 1 FROM brain_decisions', false],
      };
      for (const [file, [text]] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text + '\n');
      }
      const expected = Object.keys(files).filter((file) => files[file]?.[1]);
      expect(memoryCallers(root)).toEqual(expected.sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
