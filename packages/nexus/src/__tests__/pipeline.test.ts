/**
 * Tests for the code intelligence ingestion pipeline.
 *
 * Covers:
 * - Language detection from file extensions
 * - Filesystem walker: exclusions, large file skipping, monorepo structure
 * - Structure processor: File/Folder node creation, CONTAINS edges
 * - KnowledgeGraph: deduplication, flush interface
 * - Pipeline entry point: runPipeline integration
 *
 * @task T532
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import type {
  GraphIndexFileReport,
  GraphIndexReferenceReport,
  GraphParseCacheEntry,
  GraphPublicationRows,
} from '@cleocode/contracts';
import type { GraphSourceRootAssessment } from '@cleocode/contracts/graph';
import { buildSync } from 'esbuild';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseOriginalSource,
  parseOriginalSourceWithRecovery,
  TYPEOF_IMPORT_RECOVERY_LIMITATION,
} from '../code/parser.js';
import type { ScannedFile } from '../pipeline/filesystem-walker.js';
import { walkRepositoryPaths } from '../pipeline/filesystem-walker.js';
import { buildImportResolutionContext } from '../pipeline/import-processor.js';
import { runPipeline } from '../pipeline/index.js';
import type { DrizzleTableRef } from '../pipeline/knowledge-graph.js';
import { createKnowledgeGraph } from '../pipeline/knowledge-graph.js';
import { detectLanguageFromPath, isIndexableFile } from '../pipeline/language-detection.js';
import { computeExtractorFingerprint } from '../pipeline/parse-cache.js';
import {
  createParentHeapGuard,
  extractOriginalSource,
  NEXUS_HEAP_EXHAUSTED,
  OVERSIZED_FILE_LIMITATION,
  runParseLoop,
} from '../pipeline/parse-loop.js';
import { processStructure } from '../pipeline/structure-processor.js';
import { createSymbolTable } from '../pipeline/symbol-table.js';

/**
 * Build a minimal stub `DrizzleTableRef` for flush-only tests.
 *
 * Tests that call `KnowledgeGraph.flush` with a mocked `insert()` never reach
 * the column-access (`tables.nexusNodes['projectId']`) path — they only need
 * the table identity to pass through to the mock. We construct an empty
 * Proxy that satisfies the `Record<string, Column>` shape without forcing
 * each test to import drizzle internals or build a fake column.
 */
function stubTable(): DrizzleTableRef {
  // Use a string-tagged empty object whose property accesses return undefined.
  // Type-cast-free path: `DrizzleTableRef = { [k: string]: Column }`, and an
  // empty object literal is assignable when no keys are exercised.
  return Object.create(null) as DrizzleTableRef;
}

// ---------------------------------------------------------------------------
// Test utilities
// ---------------------------------------------------------------------------

/** The retained references a publication carries in their stored encoding (T13656). */
function storedReferences(rows: GraphPublicationRows | undefined): GraphIndexReferenceReport[] {
  const payload = rows?.references?.payload;
  return payload
    ? (JSON.parse(gunzipSync(payload).toString('utf8')) as GraphIndexReferenceReport[])
    : [];
}

/** Create a temporary directory that is cleaned up after each test. */
function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'nexus-pipeline-test-'));
}

/** Write a file inside tmpDir (creates parent dirs automatically). */
function writeFile(root: string, relPath: string, content = 'x'): void {
  const abs = join(root, relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content, 'utf-8');
}

// ---------------------------------------------------------------------------
// Language detection
// ---------------------------------------------------------------------------

describe('bounded parser workers (T12262)', () => {
  it('proves heap exhaustion, per-file deadlines, cancellation and quiet termination in a clean process', () => {
    const directory = makeTempDir();
    try {
      const poolPath = join(directory, 'pool.mjs');
      buildSync({
        entryPoints: [
          fileURLToPath(new URL('../pipeline/workers/worker-pool.ts', import.meta.url)),
        ],
        outfile: poolPath,
        bundle: true,
        platform: 'node',
        format: 'esm',
      });
      const probePath = join(directory, 'probe.mjs');
      writeFileSync(
        probePath,
        `
        import assert from 'node:assert/strict';
        import { writeFileSync } from 'node:fs';
        import { createWorkerPool } from './pool.mjs';
        function fixture(body) {
          const url = new URL('./fixture.mjs', import.meta.url);
          writeFileSync(url, "import {parentPort,resourceLimits} from 'node:worker_threads'; import {getHeapStatistics} from 'node:v8';\\n" + body);
          return url;
        }
        let pool = createWorkerPool(fixture(\`
          let count = 0;
          parentPort.on('message', message => {
            if (message.files.length !== 1) throw new Error('unbounded batch');
            count++; parentPort.postMessage({ type: 'sub-batch-done', data: { count, heap: getHeapStatistics().heap_size_limit } });
          });
        \`), 1, { workerHeapMb: 32 });
        try {
          const results = [];
          await pool.dispatch([1,2,3], { onResult: (data) => results.push(data) });
          assert.deepEqual(results.map((data) => data.count), [1, 2, 3], 'one result per sub-batch, as it arrives');
          const result = results[2];
          assert.ok(result.heap < 64 * 1024 * 1024, 'actual V8 ceiling, not merely reported configuration');
        } finally { await pool.terminate(); }
        pool = createWorkerPool(fixture("parentPort.on('message', () => { while(true) {} });"), 1, { timeoutMs: 100 });
        await assert.rejects(pool.dispatch([1], { onResult() {} }), /E_PARSE_WORKER_TIMEOUT/);
        await assert.rejects(pool.dispatch([2], { onResult() {} }), /terminated/);
        await pool.terminate();
        const controller = new AbortController();
        pool = createWorkerPool(fixture("parentPort.on('message', () => { while(true) {} });"), 1, { signal: controller.signal });
        const pending = pool.dispatch([1], { onResult() {} });
        await assert.rejects(pool.dispatch([2], { onResult() {} }), /active dispatch/);
        setTimeout(() => controller.abort(), 100);
        await assert.rejects(pending, /E_PARSE_CANCELLED/);
        await pool.terminate();
        pool = createWorkerPool(fixture("parentPort.on('message', () => { const retained = []; while(true) retained.push(new Array(100000).fill('retained')); });"), 1, { workerHeapMb: 16 });
        await assert.rejects(pool.dispatch([1], { onResult() {} }), /memory|heap|OOM/i);
        await assert.rejects(pool.dispatch([2], { onResult() {} }), /terminated/);
        await pool.terminate();
        process.env.NODE_OPTIONS = '--max-old-space-size=1024';
        assert.throws(() => createWorkerPool(new URL('./fixture.mjs', import.meta.url)), /E_PARSE_WORKER_HEAP_OVERRIDE/);
      `,
      );
      execFileSync(process.execPath, [probePath], {
        timeout: 20000,
        env: {
          PATH: process.env['PATH'],
          HOME: directory,
          TMPDIR: directory,
          TMP: directory,
          TEMP: directory,
        },
        stdio: 'pipe',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('isolated shared extraction (T12262)', () => {
  it('preserves language capabilities and per-file failures through actual process IPC', () => {
    const directory = makeTempDir();
    try {
      symlinkSync(
        fileURLToPath(new URL('../../node_modules', import.meta.url)),
        join(directory, 'node_modules'),
        'dir',
      );
      const entries = [
        ['worker', fileURLToPath(new URL('../pipeline/workers/parse-worker.ts', import.meta.url))],
        ['pipeline', fileURLToPath(new URL('../pipeline/index.ts', import.meta.url))],
        ['extractor', fileURLToPath(new URL('../pipeline/parse-loop.ts', import.meta.url))],
        ['pool', fileURLToPath(new URL('../pipeline/workers/worker-pool.ts', import.meta.url))],
        [
          'provider',
          fileURLToPath(new URL('../../../core/src/resources/spawn-wrapper.ts', import.meta.url)),
        ],
      ];
      for (const [name, entry] of entries) {
        // The core provider has its own JavaScript dependencies. Resolve them
        // from its original importer before relocating the fixture output;
        // native parser entries retain their Nexus package installation.
        const result = buildSync({
          entryPoints: [entry],
          outfile: join(directory, `${name}.mjs`),
          bundle: true,
          packages: name === 'provider' ? 'bundle' : 'external',
          metafile: true,
          platform: 'node',
          format: 'esm',
        });
        if (name === 'provider') {
          const runtimeImports = Object.values(result.metafile.outputs).flatMap(
            (output) => output.imports,
          );
          expect(runtimeImports.every((binding) => binding.path.startsWith('node:'))).toBe(true);
          expect(Object.keys(result.metafile.inputs).some((input) => input.includes('/zod/'))).toBe(
            true,
          );
        }
      }
      const script = join(directory, 'probe.mjs');
      writeFileSync(
        script,
        `
        import assert from 'node:assert/strict';
        import { createWorkerPool } from './pool.mjs';
        import { runPipeline } from './pipeline.mjs';
        import { extractOriginalSource } from './extractor.mjs';
        import { mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
        import { fileURLToPath } from 'node:url';
        import { createParserExecutionPort, _forceSystemdRunAvailable } from './provider.mjs';
        _forceSystemdRunAvailable(false);
        const inputs = [
          { path: 'large.ts', content: '/*' + 'x'.repeat(65536) + '*/\\nimport { 源 } from "./資料🌱"; export function 解析(){return obj.値;} 解析();' },
          { path: 'unicode.js', content: 'function 読む(){return obj.値;} 読む();' },
          { path: 'unicode.py', content: 'def 読む():\\n    return obj.値\\n読む()\\n' },
          { path: 'unicode.go', content: 'package main\\nfunc 読む(){ obj.値() }\\nfunc main(){読む()}\\n' },
          { path: 'unicode.rs', content: 'fn 読む(){ obj.値(); } fn main(){読む();}' },
          { path: 'lexical.ts', publicationGeneration: '44444444-4444-4444-8444-444444444444', content: '// 😀\\nimport { orgNameTaken } from "./production"; const hooks={beforeCreateOrganization:(input)=>orgNameTaken(input.name)}; function mock(orgNameTaken){return orgNameTaken();} [()=>orgNameTaken()];' },
          { path: 'too-large.ts', content: 'const 文 = "🌱";', limits: { maxSourceBytes: 1 } },
          { path: 'invalid.ts', content: 'export function broken( {' },
        ];
        let childCount = 0;
        const actual = createParserExecutionPort();
        const execution = { spawn(path, limits) { childCount++; return actual.spawn(path, limits); } };
        const pool = createWorkerPool(new URL('./worker.mjs', import.meta.url), 2, { workerHeapMb: 64 }, execution);
        try {
          const results = [];
          await pool.dispatch(inputs, { onResult: (result) => results.push(result) });
          assert.equal(childCount, 2, 'extractor must not recursively enter worker dispatch');
          const extractions = results.flatMap(result => result.files.map(file => file.extraction));
          const symbols = extractions.flatMap(extraction => extraction.definitions);
          const calls = extractions.flatMap(extraction => extraction.calls);
          const accesses = extractions.flatMap(extraction => extraction.accesses);
          const reports = results.flatMap(result => result.reports);
          for (const input of inputs.slice(0, 5)) {
            assert.ok(symbols.some(symbol => symbol.filePath === input.path && ['解析','読む'].includes(symbol.name)), input.path + ' declaration');
            assert.ok(calls.some(call => call.filePath === input.path && ['解析','読む'].includes(call.calledName)), input.path + ' caller');
            assert.ok(accesses.some(access => access.filePath === input.path), input.path + ' access');
            assert.equal(reports.find(report => report.path === input.path).status, 'analyzed');
          }
          assert.ok(extractions.flatMap(extraction => extraction.imports).some(binding => binding.rawImportPath === './資料🌱'));
          // T12315: results stay grouped per file, one extraction per analyzed file.
          assert.deepEqual(results.flatMap(result => result.files.map(file => file.path)).sort(), reports.filter(report => report.status === 'analyzed').map(report => report.path).sort());
          assert.match(reports.find(report => report.path === 'too-large.ts').reason, /E_PARSE_SIZE/);
          assert.match(reports.find(report => report.path === 'invalid.ts').reason, /E_PARSE_SYNTAX/);
          const lexicalInput = inputs.find(input => input.path === 'lexical.ts');
          const direct = extractOriginalSource(lexicalInput.content, lexicalInput.path, undefined, lexicalInput.publicationGeneration);
          const json = value => JSON.parse(JSON.stringify(value));
          assert.deepEqual(symbols.filter(symbol => symbol.filePath === lexicalInput.path), json(direct.definitions));
          assert.deepEqual(calls.filter(call => call.filePath === lexicalInput.path), json(direct.calls));
          assert.deepEqual(accesses.filter(access => access.filePath === lexicalInput.path), json(direct.accesses));
          assert.equal(direct.calls.find(call => call.sourceId === 'lexical.ts::mock').lexical.kind, 'shadowed');
          assert.ok(direct.definitions.some(node => node.id.includes('#' + lexicalInput.publicationGeneration + '>')));
          assert.ok(direct.calls.every(call => call.publicationGeneration === lexicalInput.publicationGeneration));
          assert.notEqual(direct.calls[0].generation, lexicalInput.publicationGeneration);
          assert.equal(results.reduce((sum, result) => sum + result.fileCount, 0), 6);
          assert.equal(results.reduce((sum, result) => sum + result.skippedCount, 0), 2);
          // T13325: one result per file, never a worker's accumulated chunk.
          assert.equal(results.length, inputs.length);
          assert.ok(results.every((result) => result.reports.length === 1), 'results must not accumulate');
        } finally { await pool.terminate(); }
        // T13325: each file's result reaches the parent before the next file is
        // even read, so the parent never holds more than the in-flight file.
        const events = [];
        const orderPool = createWorkerPool(new URL('./worker.mjs', import.meta.url), 1, { workerHeapMb: 64 }, actual);
        try {
          await orderPool.dispatch(inputs.slice(0, 4), {
            prepare: (input) => { events.push('send:' + input.path); return input; },
            onResult: (result) => { events.push('recv:' + result.reports.map((report) => report.path).join(',')); },
          });
        } finally { await orderPool.terminate(); }
        assert.deepEqual(events, inputs.slice(0, 4).flatMap((input) => ['send:' + input.path, 'recv:' + input.path]));
        mkdirSync(new URL('./workers/', import.meta.url));
        copyFileSync(new URL('./worker.mjs', import.meta.url), new URL('./workers/parse-worker.js', import.meta.url));
        writeFileSync(new URL('./package.json', import.meta.url), '{"type":"module"}');
        const repo = new URL('./repo/', import.meta.url);
        mkdirSync(repo);
        writeFileSync(new URL('main.ts', repo), inputs[0].content);
        const publications = [];
        const noWrites = { insert() { throw new Error('unexpected live store mutation'); } };
        const tables = { nexusNodes: {}, nexusRelations: {} };
        await runPipeline(fileURLToPath(repo), 'fixture', noWrites, tables, undefined, {
          parserExecution: execution, parserLimits: { workerHeapMb: 64 }, publishGraph(rows) { publications.push(rows); },
        });
        assert.equal(childCount, 3, 'production pipeline must use exactly one owned child for one file');
        assert.equal(publications.length, 1);
        assert.ok([...publications[0].nodes].some(node => node.name === '解析'));
        assert.equal(publications[0].assessment.files.find(file => file.path === 'main.ts').status, 'analyzed');
        const observedCapabilities = publications[0].assessment.files.find(file => file.path === 'main.ts').capabilities;
        assert.equal(observedCapabilities.role, 'executable');
        assert.deepEqual(observedCapabilities.requested, ['file-evidence','declarations','imports','call-references','access-references','type-heritage']);
        assert.deepEqual(observedCapabilities.completed, observedCapabilities.requested);
        assert.ok(observedCapabilities.limitations.some(value => value.includes('runtime')));
        writeFileSync(new URL('README.md', repo), '# Documentary fixture');
        writeFileSync(new URL('migration.sql', repo), 'CREATE TABLE fixture(id INTEGER);');
        const mixedPublications = [];
        await runPipeline(fileURLToPath(repo), 'fixture', noWrites, tables, undefined, {
          parserExecution: execution, parserLimits: { workerHeapMb: 64 }, publishGraph(rows) { mixedPublications.push(rows); },
        });
        assert.deepEqual(mixedPublications[0].assessment.files.find(file => file.path === 'README.md').capabilities.completed, ['file-evidence','documentary-evidence']);
        const sql = mixedPublications[0].assessment.files.find(file => file.path === 'migration.sql');
        // T14383: the SQL extractor completes every SQL capability a SQL file requests.
        assert.equal(sql.status, 'analyzed');
        assert.deepEqual(sql.capabilities.requested, ['file-evidence','sql-schema-objects','sql-migrations','sql-triggers','sql-constraints']);
        assert.deepEqual(sql.capabilities.completed, sql.capabilities.requested);
        assert.ok([...mixedPublications[0].nodes].some(node => node.id === 'migration.sql::table:fixture'));

        await assert.rejects(runPipeline(fileURLToPath(repo), 'fixture', noWrites, tables, undefined, {
          parserExecution: execution, parserLimits: { maxSourceBytes: 1, workerHeapMb: 64 }, publishGraph(rows) { publications.push(rows); },
        }), /E_PARSE_SIZE/);
        assert.equal(publications.length, 1, 'failed file must not replace prior published generation');
        const controller = new AbortController(); controller.abort(new Error('cancel before publication'));
        await assert.rejects(runPipeline(fileURLToPath(repo), 'fixture', noWrites, tables, undefined, {
          parserExecution: execution, parserLimits: { signal: controller.signal }, publishGraph(rows) { publications.push(rows); },
        }), /cancel before publication/);
        assert.equal(publications.length, 1);
        const busy = new URL('./busy.cjs', import.meta.url);
        writeFileSync(busy, "process.send({type:'ready',heapBytes:require('node:v8').getHeapStatistics().heap_size_limit}); process.on('message',()=>{process.send({type:'progress',filesProcessed:1}); while(true){};});");
        let entered = false;
        const deadlinePool = createWorkerPool(busy, 1, { timeoutMs: 300, workerHeapMb: 32 }, actual);
        await assert.rejects(deadlinePool.dispatch([1], { onResult() {}, onProgress: () => {entered = true;} }), /E_PARSE_WORKER_TIMEOUT/);
        assert.equal(entered, true, 'deadline must interrupt a running process, not just its startup');
        await deadlinePool.terminate();
        const cancel = new AbortController();
        const cancelPool = createWorkerPool(busy, 1, { timeoutMs: 5000, workerHeapMb: 32, signal: cancel.signal }, actual);
        await assert.rejects(cancelPool.dispatch([1], { onResult() {}, onProgress: () => {setTimeout(() => cancel.abort(), 50);} }), /E_PARSE_CANCELLED/);
        await cancelPool.terminate();
        const allocate = new URL('./allocate.cjs', import.meta.url);
        writeFileSync(allocate, "process.send({type:'ready',heapBytes:require('node:v8').getHeapStatistics().heap_size_limit}); process.on('message',()=>{const retained=[];while(true) retained.push(new Array(100000).fill('retained'));});");
        const heapPool = createWorkerPool(allocate, 1, { workerHeapMb: 16 }, actual);
        await assert.rejects(heapPool.dispatch([1], { onResult() {} }), /OOM|heap|memory/i);
        await heapPool.terminate();

      `,
      );
      execFileSync(process.execPath, [script], {
        timeout: 20000,
        stdio: 'pipe',
        env: {
          PATH: process.env['PATH'],
          NODE_OPTIONS: '--max-old-space-size=1024',
          HOME: directory,
          TMPDIR: directory,
          TMP: directory,
          TEMP: directory,
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('streamed parse results (T13325)', () => {
  it('bounds the parent by one sub-batch, not by the chunk, over real JSON IPC', () => {
    // 48 files x 4 MiB results = 192 MiB in all, received by a parent capped
    // at 64 MiB. Accumulating a chunk in the worker, or buffering results in
    // the pool, makes the parent hold (and JSON.parse) far more than its heap
    // and V8 aborts it — the axiom-app crash, scaled down.
    const directory = makeTempDir();
    try {
      const poolPath = join(directory, 'pool.mjs');
      buildSync({
        entryPoints: [
          fileURLToPath(new URL('../pipeline/workers/worker-pool.ts', import.meta.url)),
        ],
        outfile: poolPath,
        bundle: true,
        platform: 'node',
        format: 'esm',
      });
      writeFileSync(
        join(directory, 'worker.cjs'),
        `process.send({ type: 'ready', heapBytes: require('node:v8').getHeapStatistics().heap_size_limit });
        process.on('message', (message) => {
          process.send({ type: 'sub-batch-done', data: { path: message.files[0], blob: 'x'.repeat(4 * 1024 * 1024) } });
        });`,
      );
      const probePath = join(directory, 'probe.mjs');
      writeFileSync(
        probePath,
        `
        import assert from 'node:assert/strict';
        import { fork } from 'node:child_process';
        import { once } from 'node:events';
        import { createWorkerPool } from './pool.mjs';
        const execution = {
          spawn(path, limits) {
            const child = fork(path, [], { execArgv: ['--max-old-space-size=' + limits.workerHeapMb, '--max-semi-space-size=8'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
            const closed = once(child, 'close');
            return { child, heapMb: limits.workerHeapMb, nativeMemory: 'unverified', stderrTail: () => '', async stop() { child.kill('SIGKILL'); await closed; } };
          },
        };
        const pool = createWorkerPool(new URL('./worker.cjs', import.meta.url), 2, { workerHeapMb: 512 }, execution);
        const seen = [];
        let bytes = 0;
        try {
          await pool.dispatch(Array.from({ length: 48 }, (_, index) => 'file-' + index), {
            onResult: (result) => { seen.push(result.path); bytes += result.blob.length; },
          });
        } finally { await pool.terminate(); }
        assert.equal(seen.length, 48);
        assert.equal(new Set(seen).size, 48, 'each file delivered exactly once');
        assert.equal(bytes, 48 * 4 * 1024 * 1024);
      `,
      );
      execFileSync(process.execPath, ['--max-old-space-size=64', probePath], {
        timeout: 60000,
        env: { PATH: process.env['PATH'], HOME: directory, TMPDIR: directory },
        stdio: 'pipe',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('resumes a dead worker after the items it delivered: every item exactly once, in order', () => {
    // T13332: a worker killed after k of n sub-batches is replaced, and the
    // replacement starts at the first undelivered item. Resuming from 0 would
    // deliver items twice; skipping the in-flight item would lose it.
    const directory = makeTempDir();
    try {
      buildSync({
        entryPoints: [
          fileURLToPath(new URL('../pipeline/workers/worker-pool.ts', import.meta.url)),
        ],
        outfile: join(directory, 'pool.mjs'),
        bundle: true,
        platform: 'node',
        format: 'esm',
      });
      // First life only: on `killAt`, either die while handling it ('before',
      // so it is in flight and undelivered) or reply and die at once ('after').
      writeFileSync(
        join(directory, 'worker.cjs'),
        `const fs = require('node:fs');
        const [mode, killAt, marker] = process.argv.slice(2);
        let processed = 0;
        process.send({ type: 'ready', heapBytes: require('node:v8').getHeapStatistics().heap_size_limit });
        process.on('message', (message) => {
          const item = message.files[0];
          if (item === killAt && !fs.existsSync(marker)) {
            fs.writeFileSync(marker, '');
            if (mode === 'before') process.exit(3);
            process.send({ type: 'sub-batch-done', data: item }, () => process.exit(3));
            return;
          }
          process.send({ type: 'progress', filesProcessed: ++processed });
          process.send({ type: 'sub-batch-done', data: item });
        });`,
      );
      writeFileSync(
        join(directory, 'probe.mjs'),
        `
        import assert from 'node:assert/strict';
        import { fork } from 'node:child_process';
        import { once } from 'node:events';
        import { fileURLToPath } from 'node:url';
        import { createWorkerPool } from './pool.mjs';
        const items = Array.from({ length: 6 }, (_, index) => 'item-' + index);
        const scenarios = [['before', 'item-2'], ['before', 'item-5'], ['after', 'item-2'], ['after', 'item-5']];
        for (const [mode, killAt] of scenarios) {
          const marker = fileURLToPath(new URL('./marker-' + mode + '-' + killAt, import.meta.url));
          let spawns = 0;
          const execution = {
            spawn(path, limits) {
              spawns++;
              const child = fork(path, [mode, killAt, marker], { execArgv: ['--max-old-space-size=' + limits.workerHeapMb, '--max-semi-space-size=8'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
              const closed = once(child, 'close');
              return { child, heapMb: limits.workerHeapMb, nativeMemory: 'unverified', stderrTail: () => '', async stop() { child.kill('SIGKILL'); await closed; } };
            },
          };
          const pool = createWorkerPool(new URL('./worker.cjs', import.meta.url), 1, { workerHeapMb: 64 }, execution);
          const seen = [];
          try {
            await pool.dispatch(items, { onResult: (item) => seen.push(item) });
          } finally { await pool.terminate(); }
          assert.deepEqual(seen, items, mode + ' ' + killAt + ': every item exactly once, in scan order');
          if (mode === 'before') assert.equal(spawns, 2, mode + ' ' + killAt + ': the dead worker was replaced');
        }
      `,
      );
      execFileSync(process.execPath, [join(directory, 'probe.mjs')], {
        timeout: 60000,
        env: { PATH: process.env['PATH'], HOME: directory, TMPDIR: directory },
        stdio: 'pipe',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses only when a heap breach survives a full collection, naming the remedy', () => {
    const mib = 1024 * 1024;
    let used = 1000 * mib;
    let majorGcs = 0;
    const guard = createParentHeapGuard({
      heap: () => ({ used_heap_size: used, heap_size_limit: 1728 * mib }),
      majorGcCount: () => majorGcs,
    });
    guard.check(10, 5357);
    // Above the share, but no collection has run since: it may be garbage.
    used = 1600 * mib;
    guard.check(11, 5357);
    guard.check(12, 5357);
    // A collection reclaimed it: the breach is cleared, not remembered.
    majorGcs = 1;
    used = 1000 * mib;
    guard.check(13, 5357);
    used = 1600 * mib;
    guard.check(14, 5357);
    // The same breach after a completed collection is live data: refuse.
    majorGcs = 2;
    let caught: Error | undefined;
    try {
      guard.check(4000, 5357);
    } catch (error) {
      caught = error instanceof Error ? error : undefined;
    }
    guard.dispose();
    expect(caught?.message).toMatch(new RegExp(`^${NEXUS_HEAP_EXHAUSTED}:`));
    expect(caught?.message).toContain('1600 MiB of its 1728 MiB');
    expect(caught?.message).toContain('4000 of 5357 files');
    expect(caught?.message).toContain('a full collection did not free it');
    expect(caught?.message).toContain('CLEO sizes its own heap from available RAM');
    expect(caught?.message).not.toContain('CLEO_MAX_OLD_SPACE_MB');
    expect(caught?.message).toContain('previous graph is retained');
    const live = createParentHeapGuard();
    expect(() => live.check(1, 1)).not.toThrow();
    live.dispose();
  });

  it('bounds the run by one file, not by the repository: sites and references are streamed', () => {
    // 100 files x 1 000 call and 1 000 access sites, none resolvable: 200 000
    // retained references. Holding the sites or the references for the whole
    // repository needs well over 64 MiB and V8 aborts the probe — the
    // axiom-app crash, scaled down (T13656). Streamed, the run fits in 40 MiB.
    // Mutation check: retaining the references, or materializing the call
    // sites, in the built pipeline makes this probe abort.
    const directory = makeTempDir();
    try {
      symlinkSync(
        fileURLToPath(new URL('../../node_modules', import.meta.url)),
        join(directory, 'node_modules'),
        'dir',
      );
      buildSync({
        entryPoints: [fileURLToPath(new URL('../pipeline/index.ts', import.meta.url))],
        outfile: join(directory, 'pipeline.mjs'),
        bundle: true,
        packages: 'external',
        platform: 'node',
        format: 'esm',
      });
      const repo = join(directory, 'repo');
      for (let file = 0; file < 100; file++) {
        const body = Array.from(
          { length: 1000 },
          (_, site) => `  missing${site}(); value.member${site};`,
        ).join('\n');
        writeFile(
          repo,
          `module${file}.ts`,
          `export function run${file}(value: unknown) {\n${body}\n}\n`,
        );
      }
      const probePath = join(directory, 'probe.mjs');
      writeFileSync(
        probePath,
        `
        import assert from 'node:assert/strict';
        import { runPipeline } from './pipeline.mjs';
        let nodes = 0;
        let relations = 0;
        let references = 0;
        const noWrites = { insert() { throw new Error('unexpected live store mutation'); } };
        await runPipeline(${JSON.stringify(repo)}, 'probe', noWrites, { nexusNodes: {}, nexusRelations: {} }, undefined, {
          publishGraph(rows) {
            for (const _ of rows.nodes) nodes++;
            for (const _ of rows.relations) relations++;
            references = rows.references.count;
            assert.equal(rows.assessment.referenceCount, references);
            assert.equal(rows.assessment.references, undefined);
          },
        });
        assert.equal(nodes, 200);
        assert.equal(relations, 100);
        assert.equal(references, 200000);
      `,
      );
      execFileSync(process.execPath, ['--max-old-space-size=64', probePath], {
        timeout: 120000,
        env: { PATH: process.env['PATH'], HOME: directory, TMPDIR: directory },
        stdio: 'pipe',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 150000);

  it('re-parses a corrupt cached extraction at merge time and never resolves from it (T13676)', async () => {
    const directory = makeTempDir();
    try {
      writeFile(
        directory,
        'main.ts',
        'function helper(){ return 1; } export function main(){ return helper(); }',
      );
      const files = await walkRepositoryPaths(directory);
      const generation = '11111111-1111-4111-8111-111111111111';
      const parse = async (reusedEntries?: Map<string, GraphParseCacheEntry>) => {
        const payloads: Uint8Array[] = [];
        const graph = createKnowledgeGraph();
        const result = await runParseLoop(
          files,
          graph,
          createSymbolTable(),
          buildImportResolutionContext(['main.ts']),
          directory,
          {
            publicationGeneration: generation,
            reusedEntries,
            onFileReport: () => undefined,
            onFileExtracted: (_path, payload) => payloads.push(payload),
          },
        );
        return { result, payloads, graph };
      };
      const fresh = await parse();
      const freshCalls = [...fresh.result.allCalls];
      expect(freshCalls.map((call) => call.calledName)).toContain('helper');
      // Corrupt the calls section only: the head still decodes, so a head-only
      // check at merge would accept the entry and fail (or misread) in resolution.
      const payload = Buffer.from(fresh.payloads[0] ?? new Uint8Array());
      payload[12 + payload.readUInt32LE(0) + 12] ^= 0xff;
      const corrupt: GraphParseCacheEntry = {
        path: 'main.ts',
        contentHash: 'unused',
        fingerprint: 'unused',
        generation,
        payload,
      };
      const second = await parse(new Map([['main.ts', corrupt]]));
      expect(second.result.reusedFileCount).toBe(0);
      expect(second.result.reusedPaths.size).toBe(0);
      expect(second.result.parsedFileCount).toBe(1);
      // The re-parsed extraction replaces the corrupt cache entry.
      expect(second.payloads).toHaveLength(1);
      expect([...second.result.allCalls]).toEqual(freshCalls);
      expect([...second.graph.nodes.keys()]).toEqual([...fresh.graph.nodes.keys()]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('serves an unchanged syntax failure from the cache and still reports it each run (T12350)', async () => {
    const directory = makeTempDir();
    try {
      writeFile(directory, 'broken.ts', 'export function broken( { return ; }}}');
      const files = await walkRepositoryPaths(directory);
      const parse = async (reusedEntries?: Map<string, GraphParseCacheEntry>) => {
        const payloads: Uint8Array[] = [];
        const reports: GraphIndexFileReport[] = [];
        const result = await runParseLoop(
          files,
          createKnowledgeGraph(),
          createSymbolTable(),
          buildImportResolutionContext(['broken.ts']),
          directory,
          {
            reusedEntries,
            onFileReport: (report) => reports.push(report),
            onFileExtracted: (_path, payload) => payloads.push(payload),
          },
        );
        return { result, payloads, reports };
      };
      const fresh = await parse();
      expect(fresh.result.parsedFileCount).toBe(1);
      expect(fresh.reports[0]).toMatchObject({ status: 'failed' });
      expect(fresh.reports[0]?.reason).toMatch(/E_PARSE_SYNTAX/);
      expect(fresh.payloads).toHaveLength(1);
      const cached: GraphParseCacheEntry = {
        path: 'broken.ts',
        contentHash: 'unused',
        fingerprint: 'unused',
        generation: 'unused',
        payload: fresh.payloads[0] ?? new Uint8Array(),
      };
      const second = await parse(new Map([['broken.ts', cached]]));
      expect(second.result.parsedFileCount).toBe(0);
      expect(second.result.reusedFileCount).toBe(1);
      expect(second.payloads).toHaveLength(0);
      expect(second.reports).toHaveLength(1);
      expect(second.reports[0]).toMatchObject({
        path: 'broken.ts',
        status: 'failed',
        reason: fresh.reports[0]?.reason,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('typeof import() grammar-defect recovery (T13379)', () => {
  // tree-sitter-typescript 0.23.2 rejects a type query as a call's type
  // argument; this is the vitest mock idiom, and it dropped whole files.
  const idiom = [
    "import { vi } from 'vitest';",
    'vi.mock("@/lib/api", async (importOriginal) => ({',
    '  ...(await importOriginal<typeof import("@/lib/api")>()),',
    '  extra: 1,',
    '}));',
    'export function afterMock(value: number): number {',
    '  return helper(value);',
    '}',
  ].join('\n');

  it('documents the defect: the grammar alone still rejects the idiom', () => {
    // When the grammar parses this natively, this test fails: remove the
    // workaround then (T13382).
    const parser = new Parser();
    parser.setLanguage(TypeScript.typescript);
    expect(() => parseOriginalSource(parser, 'const a = f<typeof import("x")>();')).toThrow(
      /E_PARSE_SYNTAX/,
    );
  });

  it('indexes the vitest idiom with original positions and records the limitation', () => {
    const extracted = extractOriginalSource(idiom, 'route.test.ts');
    expect(extracted.parseLimitations).toEqual([TYPEOF_IMPORT_RECOVERY_LIMITATION]);
    const afterMock = extracted.definitions.find((node) => node.name === 'afterMock');
    expect(afterMock?.startLine).toBe(6);
    // The grammar reads `await f<T>()` as a call of `await f` (a separate,
    // pre-existing quirk), so match the callee by suffix.
    const call = extracted.calls.find((entry) => entry.calledName.endsWith('importOriginal'));
    expect(call?.span?.startIndex).toBe(idiom.indexOf('await importOriginal'));
    expect(call?.span?.startLine).toBe(3);
    const helper = extracted.calls.find((entry) => entry.calledName === 'helper');
    expect(helper?.span?.startIndex).toBe(idiom.indexOf('helper(value)'));
    expect(helper?.span?.startLine).toBe(7);
  });

  it('reads node text from the original source, not the masked parse text', () => {
    const source = 'const a = await f<typeof import("資料🌱")>();\nexport const b = 1;';
    const parser = new Parser();
    parser.setLanguage(TypeScript.typescript);
    const { tree, limitations } = parseOriginalSourceWithRecovery(parser, source);
    expect(limitations).toEqual([TYPEOF_IMPORT_RECOVERY_LIMITATION]);
    expect(tree.rootNode.text).toBe(source);
    expect(tree.rootNode.descendantsOfType('type_arguments')[0]?.text).toBe(
      '<typeof import("資料🌱")>',
    );
  });

  it('still fails a file closed when it also has a genuine syntax error', () => {
    expect(() =>
      extractOriginalSource(`${idiom}\nexport function broken( {`, 'route.test.ts'),
    ).toThrow(/E_PARSE_SYNTAX/);
    expect(() => extractOriginalSource('export function broken( {', 'plain.ts')).toThrow(
      /E_PARSE_SYNTAX/,
    );
    const clean = extractOriginalSource('export const ok = 1;', 'clean.ts');
    expect(clean.parseLimitations).toEqual([]);
  });

  it('carries the limitation onto the file report', async () => {
    const directory = makeTempDir();
    try {
      writeFile(directory, 'route.test.ts', idiom);
      const files = await walkRepositoryPaths(directory);
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        files,
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext(['route.test.ts']),
        directory,
        { onFileReport: (report) => reports.push(report) },
      );
      expect(reports).toHaveLength(1);
      expect(reports[0]?.status).toBe('analyzed');
      expect(reports[0]?.capabilities?.limitations).toContain(TYPEOF_IMPORT_RECOVERY_LIMITATION);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('bounded original parser capacity (T12262)', () => {
  function sourceOfLength(length: number): string {
    const head = 'import { 源 } from "./資料🌱";\n/*';
    const tail = '*/\nexport function 解析(入力: string) { return 源(入力); }\n解析("🌱");\n';
    return head + 'x'.repeat(length - head.length - tail.length) + tail;
  }

  function nativeParser(): Parser {
    const parser = new Parser();
    parser.setLanguage(TypeScript.typescript);
    return parser;
  }

  it.each([
    32766, 32767, 32768, 65536, 262144,
  ])('preserves original identifiers, imports and UTF-16 tail spans at %i units', (length) => {
    const source = sourceOfLength(length);
    const tree = parseOriginalSource(nativeParser(), source);
    expect(tree.rootNode.hasError).toBe(false);
    expect(tree.rootNode.endIndex).toBe(length);
    const declaration = tree.rootNode.descendantsOfType('function_declaration')[0];
    expect(declaration.childForFieldName('name')?.text).toBe('解析');
    expect(tree.rootNode.descendantsOfType('import_statement')[0].text).toBe(
      'import { 源 } from "./資料🌱";',
    );
    const call = tree.rootNode.descendantsOfType('call_expression').at(-1);
    expect(call?.text).toBe('解析("🌱")');
    expect(call?.startIndex).toBe(source.lastIndexOf('解析('));
    expect(call?.endIndex).toBe(source.lastIndexOf('解析(') + '解析("🌱")'.length);
    expect(call?.startIndex).not.toBe(Buffer.byteLength(source.slice(0, call?.startIndex), 'utf8'));
  });

  it.each([
    32766, 32767, 32768, 65536, 262144,
  ])('extracts tail declarations and calls from original %i-unit files', (length) => {
    const extracted = extractOriginalSource(sourceOfLength(length), 'original.ts');
    expect(extracted.definitions.some((node) => node.name === '解析')).toBe(true);
    expect(extracted.imports[0].rawImportPath).toBe('./資料🌱');
    expect(extracted.calls.some((call) => call.calledName === '解析')).toBe(true);
  });

  it('rejects native syntax error trees rather than declaring complete extraction', () => {
    expect(() => parseOriginalSource(nativeParser(), 'export function broken( {')).toThrow(
      'E_PARSE_SYNTAX',
    );
  });

  // tree-sitter 0.21.1 threw "Invalid argument" on a default parse above 32767 units;
  // 0.25.1 (T14637) parses it whole. This pins the native upgrade; the chunked input
  // used by parseOriginalSource does not depend on it.
  it.each([32767, 32768, 262144])('native default parse reads all %i units', (length) => {
    const tree = nativeParser().parse(sourceOfLength(length));
    expect(tree.rootNode.hasError).toBe(false);
    expect(tree.rootNode.endIndex).toBe(length);
  });

  it('preserves an astral surrogate pair across the input chunk boundary', () => {
    const source = '/*' + 'x'.repeat(4093) + '🌱*/\nconst 文 = "資料🌱";';
    expect(source.charCodeAt(4095)).toBe(0xd83c);
    const tree = parseOriginalSource(nativeParser(), source);
    expect(tree.rootNode.hasError).toBe(false);
    expect(tree.rootNode.text).toBe(source);
    expect(tree.rootNode.descendantsOfType('identifier').map((node) => node.text)).toContain('文');
  });

  it('rejects excess source bytes and pre-cancelled work without corrupting parser reuse', () => {
    const parser = nativeParser();
    const source = 'const 文 = "🌱";';
    expect(() => parseOriginalSource(parser, source, { maxSourceBytes: source.length })).toThrow(
      'E_PARSE_SIZE',
    );
    const controller = new AbortController();
    controller.abort(new Error('controlled cancellation'));
    expect(() => parseOriginalSource(parser, source, { signal: controller.signal })).toThrow(
      'controlled cancellation',
    );
    expect(parseOriginalSource(parser, source).rootNode.hasError).toBe(false);
  });

  it('enforces the native deadline and resets timed-out parser state', () => {
    const parser = nativeParser();
    const source = 'const x = 1;\n'.repeat(20000);
    expect(() => parseOriginalSource(parser, source, { timeoutMs: 0.001 })).toThrow();
    expect(parseOriginalSource(parser, 'const 文 = 1;').rootNode.hasError).toBe(false);
  });
});

describe('capability-specific file evidence (T12289)', () => {
  it.each([
    ['README.md', '# Explanation\n```js\nrun();\n```', 'documentation', 'documentary-evidence'],
    ['records.json', '[{"value":1}]', 'data', 'data-evidence'],
    [
      'tsconfig.node.json',
      '{"compilerOptions":{"module":"ESNext",},}',
      'configuration',
      'configuration-evidence',
    ],
    [
      'tsconfig.app.json',
      '// authored configuration\n{"compilerOptions":{},}',
      'configuration',
      'configuration-evidence',
    ],
    [
      'jsconfig.test.json',
      '{/* comment */"compilerOptions":{}}',
      'configuration',
      'configuration-evidence',
    ],
    ['tsconfig.jsonc', '{"compilerOptions":{},}', 'configuration', 'configuration-evidence'],
    [
      'package.json',
      '{"name":"fixture","scripts":{"test":"vitest"}}',
      'configuration',
      'configuration-evidence',
    ],
    [
      'shape.json',
      '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}',
      'schema',
      'schema-evidence',
    ],
    ['package-lock.json', '{"lockfileVersion":3,"packages":{}}', 'generated-data', 'data-evidence'],
    [
      '__snapshots__/page.snap',
      '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`page 1`] = `hello`;\n',
      'generated-data',
      'data-evidence',
    ],
    ['misleading.schema.json', '{"message":"ordinary user data"}', 'data', 'data-evidence'],
    [
      'generated.json',
      '{"generated":true,"message":"ordinary user data"}',
      'data',
      'data-evidence',
    ],
  ])('assesses %s for its evidenced role without requesting caller analysis', async (path, content, role, capability) => {
    const directory = makeTempDir();
    try {
      writeFile(directory, path, content);
      const files = await walkRepositoryPaths(directory);
      const reports: GraphIndexFileReport[] = [];
      const graph = createKnowledgeGraph();
      await runParseLoop(
        files,
        graph,
        createSymbolTable(),
        buildImportResolutionContext([path]),
        directory,
        {
          onFileReport: (report) => reports.push(report),
        },
      );
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        path,
        status: 'analyzed',
        capabilities: {
          role,
          requested: ['file-evidence', capability],
          completed: ['file-evidence', capability],
          classification: {
            basis: expect.stringMatching(/path|content/),
            reason: expect.any(String),
          },
        },
      });
      expect(reports[0]?.capabilities?.requested).not.toContain('call-references');
      expect(reports[0]?.capabilities?.classification.reason.length).toBeGreaterThan(10);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retains a verified image as resource evidence without pretending to extract symbols', async () => {
    const directory = makeTempDir();
    try {
      writeFileSync(
        join(directory, 'image.png'),
        Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex'),
      );
      const files = await walkRepositoryPaths(directory);
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        files,
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext(['image.png']),
        directory,
        {
          onFileReport: (report) => reports.push(report),
        },
      );
      expect(reports[0]).toMatchObject({
        status: 'analyzed',
        capabilities: {
          role: 'asset',
          requested: ['file-evidence', 'resource-evidence'],
          completed: ['file-evidence', 'resource-evidence'],
          classification: { basis: 'path-and-content' },
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  /** A complete one-pixel ICO with either a 32-bit DIB and mask or a PNG image. */
  function iconFixture(png = false): Buffer {
    const image = png
      ? Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/gDkAAAAASUVORK5CYII=',
          'base64',
        )
      : Buffer.alloc(48);
    if (!png) {
      image.writeUInt32LE(40, 0);
      image.writeInt32LE(1, 4);
      image.writeInt32LE(2, 8);
      image.writeUInt16LE(1, 12);
      image.writeUInt16LE(32, 14);
    }
    const directory = Buffer.alloc(22);
    directory.writeUInt16LE(1, 2);
    directory.writeUInt16LE(1, 4);
    directory[6] = 1;
    directory[7] = 1;
    directory.writeUInt16LE(1, 10);
    directory.writeUInt16LE(32, 12);
    directory.writeUInt32LE(image.length, 14);
    directory.writeUInt32LE(22, 18);
    return Buffer.concat([directory, image]);
  }

  it.each([
    false,
    true,
  ])('recognizes a bounded ICO image without requesting caller extraction (PNG: %s)', async (png) => {
    const directory = makeTempDir();
    try {
      writeFileSync(join(directory, 'favicon.ico'), iconFixture(png));
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        await walkRepositoryPaths(directory),
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext(['favicon.ico']),
        directory,
        { onFileReport: (report) => reports.push(report) },
      );
      expect(reports[0]).toMatchObject({
        status: 'analyzed',
        capabilities: {
          role: 'asset',
          requested: ['file-evidence', 'resource-evidence'],
          completed: ['file-evidence', 'resource-evidence'],
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    'short-directory',
    'truncated-pixels',
    'out-of-bounds-offset',
    'wrong-dimensions',
    'fake-payload',
    'zero-images',
    'wrong-depth',
    'wrong-plane',
    'png-without-data',
    'png-chunk-overrun',
  ])('keeps defective ICO %s out of completed resource evidence', async (defect) => {
    const directory = makeTempDir();
    try {
      let bytes = iconFixture();
      if (defect === 'short-directory') bytes = bytes.subarray(0, 12);
      if (defect === 'truncated-pixels') bytes = bytes.subarray(0, bytes.length - 1);
      if (defect === 'out-of-bounds-offset') bytes.writeUInt32LE(0xffffffff, 18);
      if (defect === 'wrong-dimensions') bytes[6] = 32;
      if (defect === 'fake-payload') bytes.fill(0, 22);
      if (defect === 'zero-images') bytes.writeUInt16LE(0, 4);
      if (defect === 'wrong-depth') bytes.writeUInt16LE(24, 12);
      if (defect === 'wrong-plane') bytes.writeUInt16LE(2, 10);
      if (defect === 'png-without-data') {
        const full = iconFixture(true);
        bytes = Buffer.concat([full.subarray(0, 55), full.subarray(full.length - 12)]);
        bytes.writeUInt32LE(bytes.length - 22, 14);
      }
      if (defect === 'png-chunk-overrun') {
        bytes = iconFixture(true);
        bytes.writeUInt32BE(0xffffffff, 55);
      }
      writeFileSync(join(directory, 'favicon.ico'), bytes);
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        await walkRepositoryPaths(directory),
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext(['favicon.ico']),
        directory,
        { onFileReport: (report) => reports.push(report) },
      );
      expect(reports[0]?.status).not.toBe('analyzed');
      expect(reports[0]?.capabilities?.completed).not.toContain('resource-evidence');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['component.svelte', '<script>run();</script>', 'executable'],
    ['script.sh', 'echo hello', 'executable'],
    ['page.mdx', 'export const value = run();\n# Heading', 'executable'],
    ['entry', '#!/bin/sh\necho hello', 'executable'],
    ['favicon.ico', '#!/bin/sh\nrun();', 'executable'],
    ['disguised.png', '#!/bin/sh\necho hello', 'executable'],
    ['mystery.bin', 'unclassified content', 'unknown'],
    ['image.png', 'not an image or a known executable', 'unknown'],
    [
      'injected.snap',
      `// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\nexports[\`case\`] = \`\${run()}\`;`,
      'unknown',
    ],
    [
      'unsafe.snap',
      '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\nrun();',
      'unknown',
    ],
  ])('keeps unsupported or uncertain executable scope %s explicit', async (path, content, role) => {
    const directory = makeTempDir();
    try {
      writeFile(directory, path, content);
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        await walkRepositoryPaths(directory),
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext([path]),
        directory,
        {
          onFileReport: (report) => reports.push(report),
        },
      );
      expect(reports[0]).toMatchObject({
        status: 'unsupported',
        capabilities: {
          role,
          requested: expect.arrayContaining([
            'file-evidence',
            'declarations',
            'imports',
            'call-references',
          ]),
          completed: ['file-evidence'],
        },
      });
      expect(reports[0]?.reason).toMatch(/unsupported|unclassified|extractor/i);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('requests only extracted SQL capabilities and states the unassessed SQL semantics as limitations (T14377, T14383)', async () => {
    const directory = makeTempDir();
    try {
      writeFile(
        directory,
        'migration.sql',
        'CREATE TABLE items(id INTEGER PRIMARY KEY); SELECT * FROM items; EXECUTE query;',
      );
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        await walkRepositoryPaths(directory),
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext(['migration.sql']),
        directory,
        {
          onFileReport: (report) => reports.push(report),
        },
      );
      expect(reports[0]).toMatchObject({
        // T14383: EXECUTE matches no SQL form, so the file is read only in part.
        status: 'unsupported',
        reason: expect.stringMatching(
          /^Partial SQL extraction: 1 statement\(s\) matched no recognized SQL form/,
        ),
        capabilities: {
          role: 'sql',
          requested: [
            'file-evidence',
            'sql-schema-objects',
            'sql-migrations',
            'sql-triggers',
            'sql-constraints',
          ],
          completed: ['file-evidence'],
          limitations: expect.arrayContaining([
            expect.stringMatching(/dynamic SQL.*unresolved/i),
            expect.stringMatching(/^Partial SQL extraction/),
          ]),
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not silently replace invalid UTF-8 in documentary evidence', async () => {
    const directory = makeTempDir();
    try {
      writeFileSync(join(directory, 'README.md'), Buffer.from([0xc3, 0x28]));
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        await walkRepositoryPaths(directory),
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext(['README.md']),
        directory,
        {
          onFileReport: (report) => reports.push(report),
        },
      );
      expect(reports[0]).toMatchObject({
        status: 'failed',
        reason: expect.stringMatching(/encoded data|encoding/i),
        capabilities: { completed: [] },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not treat malformed JSON as completed data analysis', async () => {
    const directory = makeTempDir();
    try {
      writeFile(directory, 'data.json', '{"incomplete":');
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        await walkRepositoryPaths(directory),
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext(['data.json']),
        directory,
        {
          onFileReport: (report) => reports.push(report),
        },
      );
      expect(reports[0]).toMatchObject({
        status: 'failed',
        reason: expect.stringMatching(/JSON/),
        capabilities: {
          role: 'data',
          requested: ['file-evidence', 'data-evidence'],
          completed: ['file-evidence'],
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['ordinary.json', '{"value":1,}', 'data'],
    ['ordinary.json', '// comment\n{"value":1}', 'data'],
    ['package.json', '{"name":"fixture",}', 'data'],
    ['tsconfig.node.json', '{"compilerOptions":', 'configuration'],
    ['tsconfig.app.json', '{"compilerOptions": nope}', 'configuration'],
    ['jsconfig.json', '[]', 'configuration'],
  ])('retains malformed %s as failed evidence', async (path, content, role) => {
    const directory = makeTempDir();
    try {
      writeFile(directory, path, content);
      const reports: GraphIndexFileReport[] = [];
      await runParseLoop(
        await walkRepositoryPaths(directory),
        createKnowledgeGraph(),
        createSymbolTable(),
        buildImportResolutionContext([path]),
        directory,
        { onFileReport: (report) => reports.push(report) },
      );
      expect(reports[0]).toMatchObject({
        status: 'failed',
        capabilities: { role, completed: ['file-evidence'] },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('records supported static extraction capabilities only after actual parser success', async () => {
    const directory = makeTempDir();
    try {
      writeFile(
        directory,
        'main.ts',
        'function helper(){ return 1; } export function main(){ return helper(); }',
      );
      const reports: GraphIndexFileReport[] = [];
      const graph = createKnowledgeGraph();
      const result = await runParseLoop(
        await walkRepositoryPaths(directory),
        graph,
        createSymbolTable(),
        buildImportResolutionContext(['main.ts']),
        directory,
        {
          onFileReport: (report) => reports.push(report),
        },
      );
      expect([...result.allCalls].some((call) => call.calledName === 'helper')).toBe(true);
      expect(reports[0]).toMatchObject({
        status: 'analyzed',
        capabilities: {
          role: 'executable',
          requested: [
            'file-evidence',
            'declarations',
            'imports',
            'call-references',
            'access-references',
            'type-heritage',
          ],
          completed: [
            'file-evidence',
            'declarations',
            'imports',
            'call-references',
            'access-references',
            'type-heritage',
          ],
          limitations: expect.arrayContaining([expect.stringMatching(/runtime/)]),
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('source evidence fidelity', () => {
  it('honors escaped Git patterns, directory-only rules, and nested negation', async () => {
    const root = makeTempDir();
    try {
      writeFile(
        root,
        '.gitignore',
        String.raw`\#private.ts
\!private.ts
cache/
*.tmp
`,
      );
      writeFile(root, '#private.ts');
      writeFile(root, '!private.ts');
      writeFile(root, 'cache/hidden.ts');
      writeFile(root, 'src/cache');
      writeFile(root, 'src/.gitignore', '!keep.tmp');
      writeFile(root, 'src/keep.tmp');
      writeFile(root, 'src/drop.tmp');
      const files = (await walkRepositoryPaths(root)).map((file) => file.path);
      expect(files).toContain('src/cache');
      expect(files).toContain('src/keep.tmp');
      expect(files).not.toContain('src/drop.tmp');
      expect(files).not.toContain('#private.ts');
      expect(files).not.toContain('!private.ts');
      expect(files).not.toContain('cache/hidden.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses Git repository and global excludes for an explicitly included nested repository', async () => {
    const root = makeTempDir();
    try {
      const repo = join(root, 'app');
      mkdirSync(repo);
      execFileSync('git', ['init', '--quiet', repo]);
      const globalExclude = join(root, 'global-ignore');
      writeFile(root, 'global-ignore', 'global-secret.ts\n');
      execFileSync('git', ['config', 'core.excludesFile', globalExclude], { cwd: repo });
      writeFile(repo, '.git/info/exclude', 'repository-secret.ts\n');
      writeFile(repo, 'global-secret.ts');
      writeFile(repo, 'repository-secret.ts');
      writeFile(repo, 'visible.ts');
      const reports: GraphIndexFileReport[] = [];
      const files = await walkRepositoryPaths(root, undefined, (report) => reports.push(report), [
        'app',
      ]);
      expect(files.map((file) => file.path)).toContain('app/visible.ts');
      expect(files.map((file) => file.path)).not.toContain('app/global-secret.ts');
      expect(files.map((file) => file.path)).not.toContain('app/repository-secret.ts');
      expect(
        reports
          .filter((report) => report.path.endsWith('-secret.ts'))
          .map((report) => report.status),
      ).toEqual(['excluded', 'excluded']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects content edits that preserve size and modification time', async () => {
    const root = makeTempDir();
    try {
      writeFile(root, 'code.ts', 'export const x = 1;');
      const before = await walkRepositoryPaths(root);
      const stat = statSync(join(root, 'code.ts'));
      writeFile(root, 'code.ts', 'export const x = 2;');
      utimesSync(join(root, 'code.ts'), stat.atime, stat.mtime);
      const after = await walkRepositoryPaths(root);
      expect(before[0]?.size).toBe(after[0]?.size);
      expect(before[0]?.contentHash).not.toBe(after[0]?.contentHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('detectLanguageFromPath', () => {
  it('detects TypeScript from .ts extension', () => {
    expect(detectLanguageFromPath('src/foo.ts')).toBe('typescript');
  });

  it('detects TypeScript from .tsx extension', () => {
    expect(detectLanguageFromPath('src/App.tsx')).toBe('typescript');
  });

  it('detects JavaScript from .js extension', () => {
    expect(detectLanguageFromPath('dist/index.js')).toBe('javascript');
  });

  it('detects Python from .py extension', () => {
    expect(detectLanguageFromPath('scripts/run.py')).toBe('python');
  });

  it('detects Go from .go extension', () => {
    expect(detectLanguageFromPath('main.go')).toBe('go');
  });

  it('detects Rust from .rs extension', () => {
    expect(detectLanguageFromPath('src/lib.rs')).toBe('rust');
  });

  it('detects JSON from .json extension', () => {
    expect(detectLanguageFromPath('package.json')).toBe('json');
  });

  it('returns null for unknown extensions', () => {
    expect(detectLanguageFromPath('binary.bin')).toBeNull();
    expect(detectLanguageFromPath('image.png')).toBeNull();
  });

  it('returns null for files without extension', () => {
    expect(detectLanguageFromPath('Makefile')).toBeNull();
    expect(detectLanguageFromPath('Dockerfile')).toBeNull();
  });

  it('is case-insensitive for extensions', () => {
    expect(detectLanguageFromPath('Foo.TS')).toBe('typescript');
    expect(detectLanguageFromPath('Bar.JS')).toBe('javascript');
  });
});

describe('isIndexableFile', () => {
  it('returns true for known source extensions', () => {
    expect(isIndexableFile('src/index.ts')).toBe(true);
    expect(isIndexableFile('main.py')).toBe(true);
    expect(isIndexableFile('README.md')).toBe(true);
  });

  it('returns false for unknown extensions', () => {
    expect(isIndexableFile('logo.png')).toBe(false);
    expect(isIndexableFile('data.bin')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Filesystem walker
// ---------------------------------------------------------------------------

describe('walkRepositoryPaths', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('requires explicit inclusion for nested repositories and worktrees', async () => {
    writeFile(tmpDir, 'src/main.ts');
    writeFile(tmpDir, 'app/main.ts');
    mkdirSync(join(tmpDir, '.cleo'));
    execFileSync('git', [
      'init',
      '--quiet',
      '--separate-git-dir',
      join(tmpDir, '.cleo/git'),
      join(tmpDir, 'app'),
    ]);
    const reports: GraphIndexFileReport[] = [];
    const excluded = await walkRepositoryPaths(tmpDir, undefined, (report) => reports.push(report));
    expect(excluded.map((file) => file.path)).not.toContain('app/main.ts');
    expect(reports).toContainEqual({
      path: 'app',
      status: 'excluded',
      reason: 'Nested repository requires explicit inclusion',
    });
    const included = await walkRepositoryPaths(tmpDir, undefined, undefined, ['app']);
    expect(included.map((file) => file.path)).toContain('app/main.ts');
  });

  it('honors ordered negation and nested ignore files', async () => {
    writeFile(tmpDir, '.gitignore', '*.generated.ts\n!keep.generated.ts\n');
    writeFile(tmpDir, 'drop.generated.ts');
    writeFile(tmpDir, 'keep.generated.ts');
    writeFile(tmpDir, 'nested/.gitignore', 'private.ts\n');
    writeFile(tmpDir, 'nested/private.ts');
    writeFile(tmpDir, 'nested/public.ts');
    const paths = (await walkRepositoryPaths(tmpDir)).map((file) => file.path);
    expect(paths).toContain('keep.generated.ts');
    expect(paths).toContain('nested/public.ts');
    expect(paths).not.toContain('drop.generated.ts');
    expect(paths).not.toContain('nested/private.ts');
  });

  it('discovers files in nested directories', async () => {
    writeFile(tmpDir, 'src/index.ts');
    writeFile(tmpDir, 'src/utils/helpers.ts');
    writeFile(tmpDir, 'package.json');

    const files = await walkRepositoryPaths(tmpDir);
    const paths = files.map((f) => f.path).sort();

    expect(paths).toContain('src/index.ts');
    expect(paths).toContain('src/utils/helpers.ts');
    expect(paths).toContain('package.json');
  });

  it('excludes node_modules directory', async () => {
    writeFile(tmpDir, 'src/index.ts');
    writeFile(tmpDir, 'node_modules/lodash/index.js');

    const files = await walkRepositoryPaths(tmpDir);
    const paths = files.map((f) => f.path);

    expect(paths).toContain('src/index.ts');
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
  });

  it('excludes dist directory', async () => {
    writeFile(tmpDir, 'src/index.ts');
    writeFile(tmpDir, 'dist/index.js');

    const files = await walkRepositoryPaths(tmpDir);
    const paths = files.map((f) => f.path);

    expect(paths).toContain('src/index.ts');
    expect(paths.some((p) => p.includes('dist'))).toBe(false);
  });

  it('excludes .cleo directory', async () => {
    writeFile(tmpDir, 'src/index.ts');
    writeFile(tmpDir, '.cleo/tasks.db', 'binary');

    const files = await walkRepositoryPaths(tmpDir);
    const paths = files.map((f) => f.path);

    expect(paths).toContain('src/index.ts');
    expect(paths.some((p) => p.includes('.cleo'))).toBe(false);
  });

  it('excludes .git directory', async () => {
    writeFile(tmpDir, 'src/index.ts');
    execFileSync('git', ['init', '--quiet', tmpDir]);

    const files = await walkRepositoryPaths(tmpDir);
    const paths = files.map((f) => f.path);

    expect(paths).toContain('src/index.ts');
    expect(paths.some((p) => p.includes('.git'))).toBe(false);
  });

  it('skips files larger than 512KB', async () => {
    writeFile(tmpDir, 'small.ts', 'const x = 1;');
    // Write a file just over the 512KB limit
    const bigContent = 'a'.repeat(513 * 1024);
    writeFile(tmpDir, 'large.ts', bigContent);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const files = await walkRepositoryPaths(tmpDir);
    warnSpy.mockRestore();

    const paths = files.map((f) => f.path);
    expect(paths).toContain('small.ts');
    expect(paths).not.toContain('large.ts');
  });

  it('includes ScannedFile with language detection', async () => {
    writeFile(tmpDir, 'src/parser.ts', 'export const x = 1;');

    const files = await walkRepositoryPaths(tmpDir);
    const tsFile = files.find((f) => f.path === 'src/parser.ts');

    expect(tsFile).toBeDefined();
    expect(tsFile?.language).toBe('typescript');
    expect(tsFile?.size).toBeGreaterThan(0);
  });

  it('returns null language for unknown file types', async () => {
    writeFile(tmpDir, 'Makefile', '# make');

    const files = await walkRepositoryPaths(tmpDir);
    const makeFile = files.find((f) => f.path === 'Makefile');

    expect(makeFile).toBeDefined();
    expect(makeFile?.language).toBeNull();
  });

  it('calls onProgress for each processed file', async () => {
    writeFile(tmpDir, 'a.ts');
    writeFile(tmpDir, 'b.ts');

    const progressCalls: number[] = [];
    await walkRepositoryPaths(tmpDir, (current) => {
      progressCalls.push(current);
    });

    expect(progressCalls.length).toBeGreaterThan(0);
  });

  it('excludes files matching .cleoignore patterns', async () => {
    writeFile(tmpDir, 'src/index.ts');
    writeFile(tmpDir, 'temp/build.tmp', 'temp');
    writeFile(tmpDir, 'src/config.local.json', 'config');
    // Create .cleoignore file with patterns
    writeFileSync(`${tmpDir}/.cleoignore`, 'temp/\n*.local.json\n');

    const files = await walkRepositoryPaths(tmpDir);
    const paths = files.map((f) => f.path);

    expect(paths).toContain('src/index.ts');
    expect(paths).not.toContain('temp/build.tmp');
    expect(paths).not.toContain('src/config.local.json');
  });

  it('handles empty repository', async () => {
    const files = await walkRepositoryPaths(tmpDir);
    expect(files).toHaveLength(0);
  });

  it('scans 10,000 files in under 2 seconds', { timeout: 10000 }, async () => {
    // Create a directory structure with 10,000 empty TypeScript files
    // using a batched approach for efficiency
    const startTime = performance.now();

    // Create files in subdirectories to simulate realistic repo structure
    // 10 directories x 1000 files each
    for (let dir = 0; dir < 10; dir++) {
      for (let file = 0; file < 1000; file++) {
        const dirName = `src${dir}`;
        const fileName = `file${file}.ts`;
        const relPath = `${dirName}/${fileName}`;
        writeFile(tmpDir, relPath);
      }
    }

    const setupTime = performance.now() - startTime;

    // Now measure the walker performance
    const walkStart = performance.now();
    const files = await walkRepositoryPaths(tmpDir);
    const walkTime = performance.now() - walkStart;

    // Verify we got all 10,000 files
    expect(files).toHaveLength(10000);

    // Assert performance criterion: walker completes in under 2 seconds
    expect(walkTime).toBeLessThan(2000);

    // Log performance metrics for validation
    console.log(`  [T514-B] Setup: ${setupTime.toFixed(2)}ms, Walk: ${walkTime.toFixed(2)}ms`);
  });
});

// ---------------------------------------------------------------------------
// Structure processor
// ---------------------------------------------------------------------------

describe('processStructure', () => {
  it('creates File node for each scanned file', () => {
    const files: ScannedFile[] = [{ path: 'src/index.ts', size: 100, language: 'typescript' }];
    const graph = createKnowledgeGraph();
    processStructure(files, graph);

    expect(graph.nodes.has('src/index.ts')).toBe(true);
    const node = graph.nodes.get('src/index.ts')!;
    expect(node.kind).toBe('file');
    expect(node.name).toBe('index.ts');
    expect(node.language).toBe('typescript');
  });

  it('creates Folder nodes for intermediate directories', () => {
    const files: ScannedFile[] = [
      { path: 'packages/core/src/index.ts', size: 100, language: 'typescript' },
    ];
    const graph = createKnowledgeGraph();
    processStructure(files, graph);

    expect(graph.nodes.has('packages/')).toBe(true);
    expect(graph.nodes.has('packages/core/')).toBe(true);
    expect(graph.nodes.has('packages/core/src/')).toBe(true);
    expect(graph.nodes.has('packages/core/src/index.ts')).toBe(true);
  });

  it('creates CONTAINS edges between parent folder and child', () => {
    const files: ScannedFile[] = [{ path: 'src/index.ts', size: 50, language: 'typescript' }];
    const graph = createKnowledgeGraph();
    processStructure(files, graph);

    const containsEdges = graph.relations.filter(
      (r) => r.source === 'src/' && r.target === 'src/index.ts' && r.type === 'contains',
    );
    expect(containsEdges).toHaveLength(1);
    expect(containsEdges[0]!.confidence).toBe(1.0);
  });

  it('deduplicates shared parent folders across multiple files', () => {
    const files: ScannedFile[] = [
      { path: 'src/a.ts', size: 10, language: 'typescript' },
      { path: 'src/b.ts', size: 10, language: 'typescript' },
    ];
    const graph = createKnowledgeGraph();
    processStructure(files, graph);

    // 'src/' folder should appear only once despite two children
    const srcNodes = [...graph.nodes.values()].filter((n) => n.id === 'src/');
    expect(srcNodes).toHaveLength(1);
  });

  it('uses "unknown" language for files with null language', () => {
    const files: ScannedFile[] = [{ path: 'Makefile', size: 200, language: null }];
    const graph = createKnowledgeGraph();
    processStructure(files, graph);

    const node = graph.nodes.get('Makefile')!;
    expect(node.language).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// KnowledgeGraph
// ---------------------------------------------------------------------------

describe('createKnowledgeGraph', () => {
  it('starts empty', () => {
    const graph = createKnowledgeGraph();
    expect(graph.nodes.size).toBe(0);
    expect(graph.relations).toHaveLength(0);
  });

  it('deduplicates nodes by ID', () => {
    const graph = createKnowledgeGraph();
    const node = {
      id: 'src/index.ts',
      kind: 'file' as const,
      name: 'index.ts',
      filePath: 'src/index.ts',
      startLine: 1,
      endLine: 1,
      language: 'typescript',
      exported: false,
    };
    graph.addNode(node);
    graph.addNode({ ...node, name: 'different' }); // should be ignored
    expect(graph.nodes.size).toBe(1);
    expect(graph.nodes.get('src/index.ts')!.name).toBe('index.ts');
  });

  it('deduplicates relations by source + target + type', () => {
    const graph = createKnowledgeGraph();
    const rel = {
      source: 'src/',
      target: 'src/index.ts',
      type: 'contains' as const,
      confidence: 1.0,
    };
    graph.addRelation(rel);
    graph.addRelation(rel);
    expect(graph.relations).toHaveLength(1);
  });

  it('flush calls db.insert with nodes and relations', async () => {
    const graph = createKnowledgeGraph();
    graph.addNode({
      id: 'src/foo.ts',
      kind: 'file',
      name: 'foo.ts',
      filePath: 'src/foo.ts',
      startLine: 1,
      endLine: 1,
      language: 'typescript',
      exported: false,
    });
    graph.addNode({
      id: 'src/',
      kind: 'folder',
      name: 'src',
      filePath: 'src/',
      startLine: 1,
      endLine: 1,
      language: '',
      exported: false,
    });
    graph.addRelation({
      source: 'src/',
      target: 'src/foo.ts',
      type: 'contains',
      confidence: 1.0,
    });

    const insertedRows: unknown[][] = [];
    const mockOnConflict = { onConflictDoNothing: () => Promise.resolve() };
    const mockDb = {
      insert: (_table: unknown) => ({
        values: (rows: unknown[]) => {
          insertedRows.push(rows);
          return mockOnConflict;
        },
      }),
    };

    // Tests pass a stub table reference — the mockDb.insert() handler ignores
    // the table identity and only inspects the rows. The flush path never
    // accesses columns on the stub, so an empty Record<string, Column> shape
    // suffices and avoids the `as unknown as` cast chain.
    await graph.flush('project-abc', mockDb, {
      nexusNodes: stubTable(),
      nexusRelations: stubTable(),
    });

    // Both nodes and relations should have been inserted
    expect(insertedRows.length).toBeGreaterThanOrEqual(2);
    // First insert batch should contain the file node
    const nodeRows = insertedRows[0] as Array<{ id: string; kind: string }>;
    expect(nodeRows.some((r) => r.id === 'src/foo.ts' && r.kind === 'file')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runPipeline integration
// ---------------------------------------------------------------------------

describe('runPipeline', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports only observed fingerprints before incremental owner validation', async () => {
    const source = 'export const unchanged = true;';
    writeFile(tmpDir, 'main.ts', source);
    const nodes = stubTable();
    const relations = stubTable();
    const persisted = [
      {
        kind: 'file',
        filePath: 'main.ts',
        contentHash: createHash('sha256').update(source).digest('hex'),
      },
    ];
    const insert = vi.fn(() => {
      throw new Error('Unexpected live mutation');
    });
    const db = {
      insert,
      select: () => ({
        from: async (table: DrizzleTableRef) => (table === nodes ? persisted : []),
      }),
    };
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    const output = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await runPipeline(
        tmpDir,
        'project',
        db,
        { nexusNodes: nodes, nexusRelations: relations },
        undefined,
        // T12315: "unchanged" also requires the graph to come from this extractor build.
        { incremental: true, publishGraph, publishedFingerprint: computeExtractorFingerprint() },
      );
      expect(result.nodeCount).toBe(1);
      expect(result.relationCount).toBe(0);
      expect(publishGraph).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      const text = output.mock.calls.map((call) => String(call[0])).join('');
      expect(text).toContain('no source fingerprint changes; returning existing graph statistics');
      expect(text).not.toContain('index is up to date');
      expect(text).not.toContain('Pipeline complete:');
    } finally {
      output.mockRestore();
    }
  });

  it('stages a validated complete generation without inserting live rows', async () => {
    writeFile(tmpDir, 'main.ts', "import pg from 'pg'; export function example() { return pg; }");
    const insert = vi.fn(() => {
      throw new Error('Live graph must not be mutated during staging');
    });
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    await runPipeline(
      tmpDir,
      'project',
      { insert },
      { nexusNodes: stubTable(), nexusRelations: stubTable() },
      undefined,
      { publishGraph },
    );
    expect(insert).not.toHaveBeenCalled();
    expect(publishGraph).toHaveBeenCalledOnce();
    expect(publishGraph.mock.calls[0]![0].assessment?.files).toEqual([
      expect.objectContaining({ path: 'main.ts', status: 'analyzed' }),
    ]);
    expect([...publishGraph.mock.calls[0]![0].relations]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceId: 'main.ts', targetId: 'module:pg', type: 'imports' }),
      ]),
    );
  });

  // T13380: an oversized file is never read; its report must still carry
  // provenance, or knowledge coverage counts it as a "legacy" report.
  it('gives oversized files path-based provenance with an oversized limitation', async () => {
    writeFile(tmpDir, 'main.ts', 'export const ok = 1;');
    writeFile(tmpDir, 'generated/schema.ts', `export const big = "${'x'.repeat(600 * 1024)}";`);
    writeFile(tmpDir, 'dump.bin', 'y'.repeat(600 * 1024));
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    await runPipeline(
      tmpDir,
      'project',
      { insert: vi.fn() },
      { nexusNodes: stubTable(), nexusRelations: stubTable() },
      undefined,
      { publishGraph },
    );
    const files = publishGraph.mock.calls[0]?.[0].assessment?.files ?? [];
    const schema = files.find((file) => file.path === 'generated/schema.ts');
    expect(schema).toMatchObject({
      status: 'oversized',
      capabilities: { role: 'executable', classification: { basis: 'path' }, completed: [] },
    });
    expect(schema?.capabilities?.limitations).toContain(OVERSIZED_FILE_LIMITATION);
    expect(files.find((file) => file.path === 'dump.bin')?.capabilities).toMatchObject({
      role: 'unknown',
      completed: [],
    });
    expect(files.every((file) => file.capabilities !== undefined)).toBe(true);
  });

  it.each([
    'resolve',
    'reject',
  ])('waits for a delayed publisher to %s before reporting an outcome', async (outcome) => {
    writeFile(tmpDir, 'main.ts', 'export const current = true;');
    const native = new DatabaseSync(':memory:');
    native.exec(`
      CREATE TABLE nodes (id TEXT PRIMARY KEY, payload TEXT);
      CREATE TABLE relations (id TEXT PRIMARY KEY, source TEXT, target TEXT);
      CREATE TABLE generation (id TEXT PRIMARY KEY);
      INSERT INTO nodes VALUES ('old-source', 'original'), ('old-target', 'original');
      INSERT INTO relations VALUES ('old-edge', 'old-source', 'old-target');
      INSERT INTO generation VALUES ('previous-generation');
    `);
    const inventory = () =>
      JSON.stringify({
        nodes: native.prepare('SELECT * FROM nodes ORDER BY id').all(),
        relations: native.prepare('SELECT * FROM relations ORDER BY id').all(),
        generation: native.prepare('SELECT * FROM generation').all(),
      });
    const before = inventory();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // The old implementation discards the publisher promise. Keep its deliberate
    // rejection observed so the oracle fails on premature success, not process noise.
    const gate = release.promise.catch((error: Error) => {
      throw error;
    });
    void gate.catch(() => {});
    const settled = vi.fn();
    const output = vi.spyOn(process.stderr, 'write');
    const insert = vi.fn(() => {
      throw new Error('Unexpected live graph write during staging');
    });
    const callback = vi.fn((rows: GraphPublicationRows) => {
      entered.resolve();
      const publication = gate.then(() => {
        native.prepare('UPDATE generation SET id = ?').run(rows.generation!);
      });
      void publication.catch(() => {});
      return publication;
    });
    const running = runPipeline(
      tmpDir,
      'project',
      { insert },
      { nexusNodes: stubTable(), nexusRelations: stubTable() },
      undefined,
      { publishGraph: callback },
    ).then(
      (result) => {
        settled('fulfilled');
        return { result, error: null };
      },
      (error: Error) => {
        settled('rejected');
        return { result: null, error };
      },
    );
    try {
      await entered.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      expect(output.mock.calls.some((call) => String(call[0]).includes('Pipeline complete:'))).toBe(
        false,
      );
      expect(inventory()).toBe(before);
      if (outcome === 'reject') release.reject(new Error('publisher precondition rejected'));
      else release.resolve();
      const completion = await running;
      expect(callback).toHaveBeenCalledOnce();
      expect(insert).not.toHaveBeenCalled();
      if (outcome === 'reject') {
        expect(completion.error?.message).toBe('publisher precondition rejected');
        expect(completion.result).toBeNull();
        expect(inventory()).toBe(before);
        expect(
          output.mock.calls.some((call) => String(call[0]).includes('Pipeline complete:')),
        ).toBe(false);
      } else {
        expect(completion.error).toBeNull();
        expect(completion.result?.fileCount).toBe(1);
        expect(native.prepare('SELECT id FROM generation').get()?.id).toBe(
          callback.mock.calls[0]?.[0].generation,
        );
        expect(
          output.mock.calls.some((call) => String(call[0]).includes('Pipeline complete:')),
        ).toBe(true);
      }
    } finally {
      release.resolve();
      await running;
      await gate.catch(() => {});
      output.mockRestore();
      native.close();
    }
  });

  it('reports committed publication success when cancellation arrives after commit', async () => {
    writeFile(tmpDir, 'main.ts', 'export const current = true;');
    const controller = new AbortController();
    const native = new DatabaseSync(':memory:');
    native.exec('CREATE TABLE generation (id TEXT PRIMARY KEY)');
    const insert = vi.fn(() => {
      throw new Error('Unexpected live graph write during staging');
    });
    try {
      const result = await runPipeline(
        tmpDir,
        'project',
        { insert },
        { nexusNodes: stubTable(), nexusRelations: stubTable() },
        undefined,
        {
          parserLimits: { signal: controller.signal },
          async publishGraph(rows) {
            await Promise.resolve();
            native.prepare('INSERT INTO generation VALUES (?)').run(rows.generation!);
            controller.abort(new Error('arrived after commit'));
          },
        },
      );
      expect(native.prepare('SELECT id FROM generation').get()?.id).toMatch(/^[a-f0-9-]{36}$/);
      expect(result.fileCount).toBe(1);
      expect(controller.signal.aborted).toBe(true);
      expect(insert).not.toHaveBeenCalled();
    } finally {
      native.close();
    }
  });

  it('retains supplied source-root provenance in the staged assessment', async () => {
    writeFile(tmpDir, 'main.ts', 'export const current = true;');
    const sourceRoots: GraphSourceRootAssessment = Object.freeze({
      projectId: 'stable-parent',
      projectRoot: join(tmpDir, 'identity'),
      sourceRoot: tmpDir,
      assessedAt: '2026-09-19T00:00:00.000Z',
      roots: Object.freeze([
        Object.freeze({
          requestedPath: tmpDir,
          canonicalPath: tmpDir,
          graphPrefix: '',
          explicitlyIncluded: false,
          revision: null,
          status: 'unversioned',
          diagnostics: Object.freeze(['Identity root is not a Git repository.']),
        }),
      ]),
    });
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    const insert = vi.fn(() => {
      throw new Error('Unexpected live graph write');
    });
    const options = { sourceRoots, publishGraph };
    const running = runPipeline(
      tmpDir,
      'stable-parent',
      { insert },
      { nexusNodes: stubTable(), nexusRelations: stubTable() },
      undefined,
      options,
    );
    options.sourceRoots = { ...sourceRoots, projectId: 'changed-after-call' };
    await running;
    expect(publishGraph.mock.calls[0]?.[0].assessment?.sourceRoots).toEqual(sourceRoots);
    expect(publishGraph.mock.calls[0]?.[0].assessment?.sourceRoots?.projectId).toBe(
      'stable-parent',
    );
    expect(insert).not.toHaveBeenCalled();
  });

  it('allocates one publication identity before anonymous extraction and preserves the source hash separately', async () => {
    writeFile(tmpDir, 'anonymous.ts', '// 😀\nexport const callbacks=[()=>missing()];');
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    const insert = vi.fn(() => {
      throw new Error('Unexpected live mutation');
    });
    await runPipeline(
      tmpDir,
      'project',
      { insert },
      { nexusNodes: stubTable(), nexusRelations: stubTable() },
      undefined,
      { publishGraph },
    );
    const rows = publishGraph.mock.calls[0]![0];
    expect(rows.generation).toMatch(/^[a-f0-9-]{36}$/);
    expect(rows.assessment?.generation).toBe(rows.generation);
    const anonymous = [...rows.nodes].find((node) => node.name?.startsWith('<anonymous@'));
    expect(anonymous?.id).toContain(`#${rows.generation}>`);
    const sourceHash = rows.assessment?.files.find(
      (file) => file.path === 'anonymous.ts',
    )?.contentHash;
    expect(sourceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(sourceHash).not.toBe(rows.generation);
    expect(anonymous?.metaJson).toContain(`"sourceGeneration":"${sourceHash}"`);
    expect(anonymous?.metaJson).toContain(`"publicationGeneration":"${rows.generation}"`);
    expect(storedReferences(rows)[0]).toMatchObject({
      generation: sourceHash,
      publicationGeneration: rows.generation,
    });
  });

  it('publishes every unresolved lexical call/access with original evidence', async () => {
    const source = `// 😀 original span prefix
import { orgNameTaken as production } from './production';
import { remote } from 'external';
export function GET(input) {
  const orgNameTaken=vi.fn(); orgNameTaken(); remote(); choose();
  input.orgNameTaken; input.orgNameTaken; input[key];
  return production('real');
}`;
    writeFile(tmpDir, 'main.ts', source);
    writeFile(
      tmpDir,
      'production.ts',
      'export function orgNameTaken(name) {return false;} export function choose() {}',
    );
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    const insert = vi.fn(() => {
      throw new Error('Unexpected live mutation');
    });
    const result = await runPipeline(
      tmpDir,
      'project',
      { insert },
      { nexusNodes: stubTable(), nexusRelations: stubTable() },
      undefined,
      { publishGraph },
    );
    const generation = publishGraph.mock.calls[0]?.[0];
    const references = storedReferences(generation);
    expect(result.referenceCount).toBe(references.length);
    expect(generation?.assessment?.referenceCount).toBe(references.length);
    expect(
      references.some((site) => site.kind === 'external' && site.targetName === 'remote'),
    ).toBe(true);
    expect(
      references.some(
        (site) =>
          site.kind === 'unresolved' &&
          site.targetName === 'choose' &&
          site.candidateIds?.includes('production.ts::choose'),
      ),
    ).toBe(true);
    expect(
      references.some((site) => site.kind === 'dynamic' && site.relationship === 'accesses'),
    ).toBe(true);
    const repeated = references.filter(
      (site) => site.relationship === 'accesses' && site.targetName === 'orgNameTaken',
    );
    expect(repeated).toHaveLength(2);
    expect(new Set(repeated.map((site) => site.span?.startIndex)).size).toBe(2);
    for (const site of references) {
      expect(site.sourceId).toBe('main.ts::GET');
      expect(site.span?.offsetEncoding).toBe('utf16');
      expect(site.generation).toMatch(/^[a-f0-9]{64}$/);
      expect(site.reason.length).toBeGreaterThan(10);
      expect(source.slice(site.span?.startIndex, site.span?.endIndex).length).toBeGreaterThan(0);
    }
    const productionEdges = [...(generation?.relations ?? [])].filter(
      (edge) => edge.targetId === 'production.ts::orgNameTaken',
    );
    expect(productionEdges.filter((edge) => edge.type === 'calls')).toHaveLength(1);
    expect(productionEdges.filter((edge) => edge.type === 'accesses')).toHaveLength(0);
    expect(
      [...(generation?.relations ?? [])].some(
        (edge) => edge.type === 'imports' && edge.targetId === 'production.ts',
      ),
    ).toBe(true);
    expect(insert).not.toHaveBeenCalled();
  });

  it('publishes AST-proven nested and object scopes with matching call endpoints', async () => {
    writeFile(
      tmpDir,
      'main.ts',
      `
export function known() { return 1; }
export function modeled() { return known(); }
export default { async fetch() { return known(); } };
export function outer() { const nested = () => known(); return nested(); }
`,
    );
    const insert = vi.fn(() => {
      throw new Error('Unexpected live mutation');
    });
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    const result = await runPipeline(
      tmpDir,
      'project',
      { insert },
      { nexusNodes: stubTable(), nexusRelations: stubTable() },
      undefined,
      { publishGraph },
    );
    const generation = publishGraph.mock.calls[0]?.[0];
    expect(generation).toBeDefined();
    expect(storedReferences(generation)).toEqual([]);
    expect(result.referenceCount).toBe(0);
    const nodes = [...(generation?.nodes ?? [])];
    const relations = [...(generation?.relations ?? [])];
    expect(nodes.map((node) => node.id)).toEqual(
      expect.arrayContaining(['main.ts::fetch', 'main.ts::outer.nested']),
    );
    for (const sourceId of ['main.ts::fetch', 'main.ts::outer.nested']) {
      expect(relations).toContainEqual(
        expect.objectContaining({
          sourceId,
          targetId: 'main.ts::known',
          type: 'calls',
        }),
      );
    }
    expect(relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceId: 'main.ts::modeled',
          targetId: 'main.ts::known',
          type: 'calls',
        }),
      ]),
    );
    const ids = new Set(nodes.map((node) => node.id));
    expect(relations.every((edge) => ids.has(edge.sourceId) && ids.has(edge.targetId))).toBe(true);
    expect(insert).not.toHaveBeenCalled();
  });

  it('retains the live graph when indexing is interrupted', async () => {
    writeFile(tmpDir, 'main.ts', 'export function example() {}');
    const insert = vi.fn(() => {
      throw new Error('Unexpected live mutation');
    });
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    await expect(
      runPipeline(
        tmpDir,
        'project',
        { insert },
        { nexusNodes: stubTable(), nexusRelations: stubTable() },
        () => {
          throw new Error('Cancelled');
        },
        { publishGraph },
      ),
    ).rejects.toThrow('Cancelled');
    expect(insert).not.toHaveBeenCalled();
    expect(publishGraph).not.toHaveBeenCalled();
  });

  it('rejects files added during staging before publishing mixed source state', async () => {
    writeFile(tmpDir, 'main.ts', 'export function example() {}');
    const insert = vi.fn(() => {
      throw new Error('Unexpected live mutation');
    });
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    let progressCalls = 0;
    await expect(
      runPipeline(
        tmpDir,
        'project',
        { insert },
        { nexusNodes: stubTable(), nexusRelations: stubTable() },
        () => {
          progressCalls++;
          if (progressCalls === 2) writeFile(tmpDir, 'added.ts', 'export function added() {}');
        },
        { publishGraph },
      ),
    ).rejects.toThrow('Source files changed');
    expect(insert).not.toHaveBeenCalled();
    expect(publishGraph).not.toHaveBeenCalled();
  });

  it('rejects source changes during staging even when size and timestamps are preserved', async () => {
    writeFile(tmpDir, 'main.ts', 'export function example() { return 1; }');
    const original = statSync(join(tmpDir, 'main.ts'));
    const insert = vi.fn(() => {
      throw new Error('Unexpected live mutation');
    });
    const publishGraph = vi.fn<(rows: GraphPublicationRows) => void>();
    let progressCalls = 0;
    await expect(
      runPipeline(
        tmpDir,
        'project',
        { insert },
        { nexusNodes: stubTable(), nexusRelations: stubTable() },
        () => {
          if (++progressCalls === 2) {
            writeFile(tmpDir, 'main.ts', 'export function example() { return 2; }');
            utimesSync(join(tmpDir, 'main.ts'), original.atime, original.mtime);
          }
        },
        { publishGraph },
      ),
    ).rejects.toThrow('Source changed between scanning and parsing');
    expect(insert).not.toHaveBeenCalled();
    expect(publishGraph).not.toHaveBeenCalled();
  });

  it('returns counts from a simple repository', async () => {
    writeFile(tmpDir, 'src/index.ts', 'export const x = 1;');
    writeFile(tmpDir, 'src/utils/helpers.ts', 'export function help() {}');
    writeFile(tmpDir, 'package.json', '{}');

    const insertedRows: unknown[][] = [];
    const mockOnConflict = { onConflictDoNothing: () => Promise.resolve() };
    const mockDb = {
      insert: (_table: unknown) => ({
        values: (rows: unknown[]) => {
          insertedRows.push(rows);
          return mockOnConflict;
        },
      }),
    };

    const result = await runPipeline(tmpDir, 'proj-1', mockDb, {
      nexusNodes: 'nodes',
      nexusRelations: 'relations',
    });

    expect(result.fileCount).toBe(3);
    // Nodes: src/, src/index.ts, src/utils/, src/utils/helpers.ts, package.json = 5
    expect(result.nodeCount).toBeGreaterThanOrEqual(5);
    // CONTAINS edges: src/→src/index.ts, src/→src/utils/, src/utils/→src/utils/helpers.ts
    expect(result.relationCount).toBeGreaterThanOrEqual(3);
  });

  it('excludes node_modules from pipeline result', async () => {
    writeFile(tmpDir, 'src/index.ts', 'export const x = 1;');
    writeFile(tmpDir, 'node_modules/pkg/index.js', 'module.exports = {}');

    const mockOnConflict = { onConflictDoNothing: () => Promise.resolve() };
    const mockDb = {
      insert: (_table: unknown) => ({
        values: (_rows: unknown[]) => mockOnConflict,
      }),
    };

    const result = await runPipeline(tmpDir, 'proj-2', mockDb, {
      nexusNodes: 'nodes',
      nexusRelations: 'relations',
    });

    expect(result.fileCount).toBe(1);
    expect(result.nodeCount).toBe(2); // src/ + src/index.ts
  });

  it('handles empty repository', async () => {
    const mockOnConflict = { onConflictDoNothing: () => Promise.resolve() };
    const mockDb = {
      insert: (_table: unknown) => ({
        values: (_rows: unknown[]) => mockOnConflict,
      }),
    };

    const result = await runPipeline(tmpDir, 'proj-3', mockDb, {
      nexusNodes: 'nodes',
      nexusRelations: 'relations',
    });

    expect(result.fileCount).toBe(0);
    expect(result.nodeCount).toBe(0);
    expect(result.relationCount).toBe(0);
  });
});
