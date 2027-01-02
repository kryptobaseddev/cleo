/**
 * Unit tests for the built-CLI startup ratchet (T13126).
 *
 * The runtime probes need a built CLI and run in CI's Build & Verify job; these
 * tests pin the pure pieces: what counts as a static import, how the static
 * graph is walked, and how a probe is judged against its budgets.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildPrecondition,
  cleanupSandbox,
  FORBIDDEN_STATIC_EXTERNALS,
  judgeProbe,
  main,
  PROBES,
  SKIPPED_EXIT_CODE,
  sandboxEnv,
  staticImportSpecifiers,
  topPackages,
  walkStaticGraph,
} from '../check-cli-startup-graph.mjs';

describe('staticImportSpecifiers', () => {
  it('collects static imports, side-effect imports and re-exports', () => {
    const source = [
      '#!/usr/bin/env node',
      'import {',
      '  a,',
      '  b',
      '} from "./chunk-AAAAAAAA.js";',
      'import "./chunk-BBBBBBBB.js";',
      'import { enforceNodeVersion } from "@cleocode/paths";',
      'export { c } from "./chunk-CCCCCCCC.js";',
      'export * from "@cleocode/lafs";',
    ].join('\n');
    expect(staticImportSpecifiers(source)).toEqual([
      './chunk-AAAAAAAA.js',
      './chunk-BBBBBBBB.js',
      '@cleocode/paths',
      './chunk-CCCCCCCC.js',
      '@cleocode/lafs',
    ]);
  });

  it('ignores dynamic import() — it costs nothing until it runs', () => {
    const source = [
      'const { cliOutput } = await import("./renderers-XJCPXIWY.js");',
      'await import("@cleocode/core/internal");',
      'const x = import ("@cleocode/core");',
      'import("./lazy-entry-AAAAAAAA.js").then((m) => m.run());',
      'import ("@cleocode/core/internal");',
    ].join('\n');
    expect(staticImportSpecifiers(source)).toEqual([]);
  });
});

describe('walkStaticGraph', () => {
  const files = {
    '/dist/cli/index.js': 'import "./chunk-A.js";\nawait import("./lazy.js");\n',
    '/dist/cli/chunk-A.js': 'import { x } from "@cleocode/lafs";\nimport "node:fs";\n',
    '/dist/cli/lazy.js': 'import { y } from "@cleocode/core";\n',
  };
  const read = (path) => {
    const source = files[path];
    if (source === undefined) throw new Error(`unexpected read ${path}`);
    return source;
  };

  it('follows static relative imports only and reports bare externals', () => {
    const graph = walkStaticGraph('/dist/cli/index.js', read);
    expect(graph.files).toEqual(['/dist/cli/index.js', '/dist/cli/chunk-A.js']);
    expect(graph.externals).toEqual(['@cleocode/lafs']);
  });

  it('would surface a hoisted barrel (the T13126 failure shape)', () => {
    const hoisted = { ...files, '/dist/cli/index.js': 'import { y } from "@cleocode/core";\n' };
    const graph = walkStaticGraph('/dist/cli/index.js', (path) => hoisted[path] ?? '');
    expect(graph.externals.filter((spec) => FORBIDDEN_STATIC_EXTERNALS.includes(spec))).toEqual([
      '@cleocode/core',
    ]);
  });
});

describe('sandboxEnv', () => {
  it('preserves the snapshot behavior measured by the probes', () => {
    const env = sandboxEnv('/tmp/startup-graph-home', '/tmp/startup-graph-trace.json');
    expect(env.CLEO_SESSION_END_SNAPSHOT).toBeUndefined();
  });
});

describe('cleanupSandbox', () => {
  it('removes the sandbox recursively with retries', () => {
    const removals = [];
    const warnings = [];
    cleanupSandbox(
      '/tmp/startup-graph-probe',
      (path, options) => removals.push({ path, options }),
      (message) => warnings.push(message),
    );
    expect(removals).toEqual([
      {
        path: '/tmp/startup-graph-probe',
        options: { recursive: true, force: true, maxRetries: 5, retryDelay: 100 },
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'waits for a real detached writer before removing the sandbox',
    () => {
      const sandbox = mkdtempSync(join(tmpdir(), 'cleo-startup-graph-writer-'));
      const source = `
        const { appendFileSync } = require('node:fs');
        const { join } = require('node:path');
        const sandbox = process.argv[2];
        let writes = 0;
        const timer = setInterval(() => {
          try {
            appendFileSync(join(sandbox, 'late-' + writes++ + '.txt'), 'x');
          } catch {
            clearInterval(timer);
          }
        }, 25);
        setTimeout(() => clearInterval(timer), 1000);
      `;
      const child = spawn(
        process.execPath,
        ['-e', source, 'session-end-snapshot-entry.js', sandbox],
        { detached: true, stdio: 'ignore' },
      );
      child.unref();
      const warnings = [];
      const started = Date.now();
      cleanupSandbox(sandbox, undefined, (message) => warnings.push(message));
      expect(Date.now() - started).toBeGreaterThanOrEqual(750);
      expect(warnings).toEqual([]);
      expect(existsSync(sandbox)).toBe(false);
    },
  );

  it('warns without failing when cleanup still races a late writer', () => {
    const warnings = [];
    expect(() =>
      cleanupSandbox(
        '/tmp/startup-graph-probe',
        () => {
          throw new Error('ENOTEMPTY: directory not empty');
        },
        (message) => warnings.push(message),
      ),
    ).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('WARNING');
    expect(warnings[0]).toContain('ENOTEMPTY');
  });
});

describe('main', () => {
  it('cleans up and still exits 1 for a graph violation when cleanup warns', () => {
    const warnings = [];
    const exits = [];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      main({
        precondition: { action: 'measure' },
        graph: { files: [], bytes: 0, externals: ['@cleocode/core'] },
        probes: [],
        cleanup: (sandbox) => {
          cleanupSandbox(
            sandbox,
            () => {
              throw new Error('ENOTEMPTY: directory not empty');
            },
            (message) => warnings.push(message),
          );
          cleanupSandbox(sandbox);
        },
        exit: (code) => exits.push(code),
      });
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('WARNING');
    expect(exits).toEqual([1]);
  });

  it('T16248 fails a slow repeat against the same project even when the first read passes', () => {
    const version = PROBES.find((probe) => probe.name === 'version');
    const exits = [];
    const run = vi.fn((probe) => ({
      name: probe.name,
      exitCode: 0,
      modules: 1,
      maxRssMb: 60,
      urls: [],
      ms: 51,
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      main({
        precondition: { action: 'measure' },
        graph: { files: [], bytes: 0, externals: [] },
        probes: [{ ...version, maxMs: 100, maxRepeatMs: 50 }],
        probeRunner: run,
        exit: (code) => exits.push(code),
      });
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[1][1]).toBe(run.mock.calls[0][1]);
      expect(error.mock.calls.flat().join(' ')).toContain('version-repeat: 51 ms');
      expect(exits).toEqual([1]);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('keeps exit 0 when every probe passes and cleanup warns', () => {
    const version = PROBES.find((probe) => probe.name === 'version');
    const warnings = [];
    const exits = [];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      main({
        precondition: { action: 'measure' },
        graph: { files: [], bytes: 0, externals: [] },
        probes: [version],
        probeRunner: (probe) => ({
          name: probe.name,
          exitCode: 0,
          modules: 1,
          maxRssMb: 60,
          urls: [],
          stderr: '',
        }),
        cleanup: (sandbox) => {
          cleanupSandbox(
            sandbox,
            () => {
              throw new Error('ENOTEMPTY: directory not empty');
            },
            (message) => warnings.push(message),
          );
          cleanupSandbox(sandbox);
        },
        exit: (code) => exits.push(code),
      });
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ENOTEMPTY');
    expect(exits).toEqual([]);
  });
});

describe('judgeProbe', () => {
  const version = PROBES.find((probe) => probe.name === 'version');

  it('passes a probe within budget that loads nothing forbidden', () => {
    expect(version).toBeDefined();
    const urls = ['file:///repo/packages/cleo/dist/cli/index.js', 'node:fs'];
    expect(judgeProbe(version, { modules: 1, maxRssMb: 60, urls })).toEqual([]);
  });

  it.each([
    'file:///repo/packages/core/dist/internal.js',
    'file:///repo/node_modules/@cleocode/core/dist/index.js',
    'file:///repo/node_modules/@cleocode/contracts/dist/index.js',
    'file:///repo/node_modules/.pnpm/drizzle-orm@1/node_modules/drizzle-orm/index.js',
    'node:sqlite',
    'file:///repo/node_modules/@anthropic-ai/sdk/index.mjs',
  ])('fails --version when it loads %s', (url) => {
    const reasons = judgeProbe(version, { modules: 1, maxRssMb: 60, urls: [url] });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('forbidden');
  });

  it('fails when the module budget or the RSS ceiling is exceeded', () => {
    const reasons = judgeProbe(version, {
      modules: version.maxModules + 1,
      maxRssMb: version.maxRssMb + 1,
      urls: [],
    });
    expect(reasons).toHaveLength(2);
    expect(reasons[0]).toContain('over its budget');
    expect(reasons[1]).toContain('over its ceiling');
  });

  describe('require(esm) paths (top-level await guard)', () => {
    const listHuman = PROBES.find((probe) => probe.name === 'list-human');
    const fieldMiss = PROBES.find((probe) => probe.name === 'field-miss');
    const render = 'file:///r/packages/core/dist/render/index.js';
    const driver = 'file:///r/node_modules/drizzle-orm/node-sqlite/driver.js';
    const passing = { modules: 1, maxRssMb: 60, urls: [render, driver], exitCode: 100 };

    it('runs a human-format command and a failed --field pointer', () => {
      expect(listHuman?.args).toContain('--human');
      expect(fieldMiss?.args).toContain('--field');
      expect(judgeProbe(listHuman, passing)).toEqual([]);
    });

    it('fails on an unexpected exit code and reports the stderr', () => {
      const stderr = 'Error: require() cannot be used on an ESM graph with top-level await.';
      const reasons = judgeProbe(listHuman, { ...passing, exitCode: 1, stderr });
      expect(reasons).toEqual([`list-human: exited 1, expected 100\n${stderr}`]);
    });

    it('fails when the probe stops loading the module it guards', () => {
      const reasons = judgeProbe(listHuman, { ...passing, urls: [driver] });
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain('no longer tests that path');
    });

    it("fails a store-opening probe that fell back to drizzle's CommonJS build", () => {
      const cjs = 'file:///r/node_modules/drizzle-orm/node-sqlite/driver.cjs';
      for (const probe of PROBES.filter((entry) => entry.needsProject)) {
        const reasons = judgeProbe(probe, {
          modules: 1,
          maxRssMb: 60,
          urls: [...passing.urls, cjs],
          exitCode: probe.expectExit ?? null,
        });
        expect(reasons.some((reason) => reason.includes('forbidden'))).toBe(true);
      }
    });
  });

  it('T16248 bounds the first briefing, repeat resume and both lead board reads', () => {
    const probe = (name) => PROBES.find((entry) => entry.name === name);
    const briefing = probe('briefing-lead');
    const resume = probe('resume-lead');
    const board = probe('board-lead');
    expect(briefing?.args[0]).toBe('briefing');
    expect(resume?.args[0]).toBe('resume');
    expect(board?.args.slice(0, 3)).toEqual(['session', 'board', '--lead']);
    expect(briefing?.maxMs).toBeGreaterThan(0);
    expect(resume?.maxRepeatMs).toBeGreaterThan(0);
    expect(board?.maxMs).toBeGreaterThan(0);
    expect(board?.maxRepeatMs).toBeGreaterThan(0);
    for (const read of [briefing, resume, board]) {
      expect(read.seedLeadHandoff).toBe(true);
      expect(read.expectExit).toBe(0);
      const result = { exitCode: 0, modules: 1, maxRssMb: 1, urls: [], ms: read.maxMs };
      expect(judgeProbe(read, result)).toEqual([]);
      expect(judgeProbe(read, { ...result, ms: read.maxMs + 1 })[0]).toContain('ms');
      for (const ms of [NaN, undefined, -1]) {
        expect(judgeProbe(read, { ...result, ms })[0]).toContain('ms');
      }
    }
  });

  it('keeps every probe budget positive and the startup probes under 120 MB', () => {
    for (const probe of PROBES) expect(probe.maxModules).toBeGreaterThan(0);
    for (const name of ['version', 'help']) {
      expect(PROBES.find((probe) => probe.name === name)?.maxRssMb).toBeLessThanOrEqual(120);
    }
  });

  it.each([
    'docs-fetch',
    'docs-list',
    'next',
    'worktree-list',
  ])('keeps unrelated registrations off %s (T15800)', (name) => {
    const probe = PROBES.find((entry) => entry.name === name);
    const urls = ['file:///repo/packages/core/dist/registrations.js'];
    const reasons = judgeProbe(probe, {
      modules: 1,
      maxRssMb: 60,
      urls,
      exitCode: probe.expectExit,
    });
    expect(reasons.join(' ')).toContain('forbidden module');
  });

  it.each([
    'docs-fetch',
    'docs-list',
  ])('keeps parsers and write handlers off %s (T15800)', (name) => {
    const probe = PROBES.find((entry) => entry.name === name);
    for (const url of [
      'file:///repo/packages/contracts/dist/index.js',
      'file:///repo/node_modules/yaml/dist/index.js',
      'file:///repo/node_modules/js-yaml/index.js',
      'file:///repo/node_modules/gray-matter/index.js',
      'file:///repo/packages/core/dist/docs/docs-update.js',
      'file:///repo/packages/core/dist/docs/projection.js',
    ]) {
      const reasons = judgeProbe(probe, {
        modules: 1,
        maxRssMb: 60,
        urls: [url],
        exitCode: probe.expectExit,
      });
      expect(reasons.join(' '), url).toContain('forbidden module');
    }
  });

  it('guards plain update --note against resume-lead, lead-checkpoint, and CORE barrel (T15739)', () => {
    const probe = PROBES.find((entry) => entry.name === 'update-note');
    expect(probe?.args.slice(0, 3)).toEqual(['update', 'T600001', '--note']);
    expect(probe?.seedLeadHandoff).toBe(true);
    expect(probe?.ownSession).toBe(true);
    expect(probe?.env?.CLEO_AGENT_ROLE).toBe('lead');
    for (const url of [
      'file:///repo/packages/core/dist/index.js',
      'file:///repo/packages/core/dist/sessions/resume-lead.js',
      'file:///repo/packages/core/dist/sessions/lead-checkpoint.js',
    ]) {
      const reasons = judgeProbe(probe, { modules: 1, maxRssMb: 60, urls: [url], exitCode: 0 });
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain('forbidden');
    }
  });

  it('keeps the large-store session start probe seeded and its ceiling below the regressed peak (T14453)', () => {
    const probe = PROBES.find((entry) => entry.name === 'session-start-large-store');
    expect(probe?.args.slice(0, 2)).toEqual(['session', 'start']);
    expect(probe?.seedEndedSessions?.sessions).toBeGreaterThanOrEqual(2000);
    expect(probe?.seedEndedSessions?.debriefKb).toBeGreaterThanOrEqual(64);
    // T14679 · T14682: and enough done and pending tasks that an uncapped
    // whole-table task read shows.
    expect(probe?.seedEndedSessions?.doneTasks).toBeGreaterThanOrEqual(8000);
    expect(probe?.seedEndedSessions?.pendingTasks).toBeGreaterThanOrEqual(5000);
    expect(probe?.seedEndedSessions?.taskKb).toBeGreaterThanOrEqual(8);
    // Whole-table session reads peaked at ~1 GB RSS on this seed.
    expect(probe?.maxRssMb).toBeLessThanOrEqual(300);
  });

  it('keeps the large-store session end probe seeded, on its own session, below the regressed peak (T14680)', () => {
    const probe = PROBES.find((entry) => entry.name === 'session-end-large-store');
    expect(probe?.args.slice(0, 2)).toEqual(['session', 'end']);
    expect(probe?.ownSession).toBe(true);
    // T14680: its handoff read every task row; the store carries many tasks.
    expect(probe?.seedEndedSessions?.doneTasks).toBeGreaterThanOrEqual(5000);
    // T14682: and pending tasks, which the handoff's open-task read is capped over.
    expect(probe?.seedEndedSessions?.pendingTasks).toBeGreaterThanOrEqual(5000);
    expect(probe?.seedEndedSessions?.sessions).toBeGreaterThanOrEqual(2000);
    expect(probe?.seedEndedSessions?.debriefKb).toBeGreaterThanOrEqual(64);
    expect(probe?.maxRssMb).toBeLessThanOrEqual(300);
  });

  it('guards complete gate-fail against CORE/contracts/MCP barrels and model SDKs (T15740)', () => {
    const probe = PROBES.find((entry) => entry.name === 'complete-gate-fail');
    expect(probe?.args).toEqual(['complete', 'T001']);
    expect(probe?.session).toBe(true);
    expect(probe?.expectExit).toBe(45);
    expect(probe?.env).toEqual({ PATH: '', CLEO_LIFECYCLE_MODE: 'advisory' });
    for (const url of [
      'file:///repo/packages/core/dist/index.js',
      'file:///repo/packages/contracts/dist/index.js',
      'file:///repo/packages/runtime/dist/gateway/mcp/index.js',
      'file:///repo/node_modules/@anthropic-ai/sdk/index.mjs',
    ]) {
      const reasons = judgeProbe(probe, { modules: 1, maxRssMb: 60, urls: [url], exitCode: 45 });
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain('forbidden');
    }
  });
});

describe('topPackages', () => {
  it('groups loaded modules by package, largest first', () => {
    const urls = [
      'file:///r/node_modules/zod/a.js',
      'file:///r/node_modules/zod/b.js',
      'file:///r/node_modules/@cleocode/lafs/dist/x.js',
      'file:///r/packages/core/dist/y.js',
      'node:fs',
    ];
    expect(topPackages(urls)).toEqual(['     2 zod', '     1 @cleocode/lafs', '     1 core']);
  });
});

describe('buildPrecondition (review LOW on #1812)', () => {
  const current = {
    entryExists: true,
    entryMtimeMs: 2000,
    isBundle: true,
    newest: { path: 'packages/core/src/x.ts', mtimeMs: 1000 },
  };

  it('measures a current esbuild bundle', () => {
    expect(buildPrecondition(current, false)).toEqual({ action: 'measure' });
    expect(buildPrecondition(current, true)).toEqual({ action: 'measure' });
  });

  it.each([
    ['a missing build', { ...current, entryExists: false }, /is missing/],
    ['a stale build', { ...current, entryMtimeMs: 500 }, /older than packages\/core\/src\/x\.ts/],
    [
      'tsc output in place of the bundle',
      { ...current, isBundle: false },
      /not the esbuild bundle/,
    ],
  ])('skips %s locally and fails it in CI', (_name, build, reason) => {
    const local = buildPrecondition(build, false);
    expect(local.action).toBe('skip');
    expect(local.message).toMatch(reason);
    expect(local.message).toMatch(/^skipped: no current build/);
    const ci = buildPrecondition(build, true);
    expect(ci.action).toBe('fail');
    expect(ci.message).toMatch(reason);
  });

  it('uses the exit code cleo check arch reports as skipped', () => {
    expect(SKIPPED_EXIT_CODE).toBe(78);
  });
});
