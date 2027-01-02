/** T14062: the packed install resolves what the lockfile tested and parses fixtures as CI does. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real capture path, without kernel memory/task limits on a CI host
// (the same substitution assert-cleo-tarball.test.mjs makes).
vi.mock('../../packages/core/dist/resources/spawn-wrapper.js', async () => {
  const source = await import('../../packages/core/src/resources/spawn-wrapper.ts');
  return {
    ...source,
    captureWrapped: (command, args, options) =>
      source.captureWrapped(command, args, {
        ...options,
        memoryMaxMb: undefined,
        tasksMax: undefined,
      }),
  };
});

import {
  assertInitLookupsInstalled,
  assertPackedInit,
  installedDependencyVersion,
  lockedRuntimeVersions,
  packedLockDrift,
  packedReferenceSize,
  runPackedEmbedding,
  verifyPackedSchemas,
  verifyPackedSpawnAdapter,
} from '../packed-install-smoke.mjs';

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'packed-lock-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Write `node_modules/<name>/package.json` (and optional files) under `dir`. */
function installPackage(dir, name, version, files = {}) {
  const pkgDir = join(dir, 'node_modules', name);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version, ...files.manifest }));
  for (const [file, text] of Object.entries(files.sources ?? {}))
    writeFileSync(join(pkgDir, file), text);
  return pkgDir;
}

const LOCK = `lockfileVersion: '9.0'
importers:
  packages/contracts:
    dependencies:
      '@cleocode/lafs':
        specifier: workspace:*
        version: link:../lafs
      zod:
        specifier: 4.3.6
        version: 4.3.6
      zod-to-json-schema:
        specifier: ^3.25.2
        version: 3.25.2(zod@4.3.6)
`;

describe('T15831 packed reference footprint', () => {
  const stamp =
    JSON.stringify(
      { schema: 1, reference: { digest: 'payload', readerDigest: 'reader' } },
      null,
      2,
    ) + '\n';
  const files = [
    { path: 'dist/akb-reference-LICENSE', bytes: 10 },
    { path: 'dist/akb-reference-reader.mjs', bytes: 20 },
    { path: 'dist/cleo-reference.akb', bytes: 30 },
  ];

  it('charges the pin and artifact bytes and enforces the unpacked limit', () => {
    const { stampBytes, addedBytes } = packedReferenceSize(
      [...files, { path: 'templates/CLEO-REFERENCE.md', bytes: 1000 }],
      stamp,
    );
    expect(stampBytes).toBeGreaterThan(0);
    expect(addedBytes).toBe(stampBytes + 60);
    const at = (delta) => [
      ...files.slice(0, 2),
      { ...files[2], bytes: 1_000_000 - stampBytes - 30 + delta },
    ];
    expect(packedReferenceSize(at(0), stamp).addedBytes).toBe(1_000_000);
    expect(() => packedReferenceSize(at(1), stamp)).toThrow(/budget/);
  });

  it('rejects missing or duplicate payloads, build inputs and extra stores', () => {
    expect(() => packedReferenceSize(files.slice(1), stamp)).toThrow(/Missing/);
    expect(() => packedReferenceSize([...files, files[0]], stamp)).toThrow(/Duplicate/);
    for (const path of [
      'vendor/akb/LICENSE',
      'dist/engine-file.mjs',
      'dist/build-reference.js',
      'dist/akb-engine.mjs',
      'dist/other.akb',
    ]) {
      expect(() => packedReferenceSize([...files, { path, bytes: 1 }], stamp)).toThrow(
        /Unexpected/,
      );
    }
  });
});

describe('T16481 packed init', () => {
  const installed = [
    'models-catalog: seeded 7 models (v1.0.0)',
    'schemas/ (8 files)',
    'Installed 7 git hooks',
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    'agents: registered 5 project-tier worker templates',
  ];
  const init = (warnings, created = installed) =>
    JSON.stringify({ success: true, data: { created, warnings } });

  // What the published 2026.12.34 prints on a machine with several harnesses.
  const expected = [
    'Instruction delivery failed: missing-reference: /tmp/home/.agents/AGENTS.md',
    'agent definition (opencode) cleo-lead: not installed; OpenCode agent files cannot restrict tools to an allow-list or declare per-agent MCP servers',
    'agent definitions unsupported (no project agent-file support): codex, kimi, zed, claude-desktop, pi',
    "codex needs-consent: CLEO's Codex hooks are missing from the user-global /tmp/codex/hooks.json, which cleo init and cleo upgrade never write (T13409); project .codex/hooks.json files stay until it holds them Remedy: preview with: cleo doctor heavy-command-hook --dry-run, then run: cleo doctor heavy-command-hook --fix",
    'kimi unsupported: Kimi reads hooks only from its global config.toml, and CLEO never writes user-global configs Remedy: add these [[hooks]] entries (event, matcher, command) to it yourself: (PreToolUse, "Bash", "cleo hook heavy-command --provider kimi")',
    'Brownfield detected — run `cleo init --map-codebase` to anchor the existing codebase in BRAIN (Phase 5 context anchoring).',
  ];

  it('accepts the warnings of a good init', () => {
    expect(assertPackedInit(init(expected))).toEqual({ created: 5, warnings: expected });
    expect(
      assertPackedInit(JSON.stringify({ success: true, data: { created: installed } })),
    ).toEqual({ created: 5, warnings: [] });
  });

  it.each([
    "models_catalog seed failed: ENOENT: no such file or directory, open '/tmp/app/node_modules/@cleocode/core/dist/llm/curated-catalog.json'",
    'skills package not found, skipping core skill installation',
    'Instruction delivery failed: missing-reference: /tmp/app/node_modules/@cleocode/core/templates/CLEO-INJECTION.md',
    'agent definition (opencode) cleo-lead: EACCES: permission denied',
    'agent definition (claude-code) cleo-lead: not installed; Claude Code agent files cannot restrict tools to an allow-list',
    'agent definitions unsupported (no project agent-file support): codex, claude-code',
    'a warning that nobody has seen before',
  ])('rejects "%s" with its text', (warning) => {
    expect(() => assertPackedInit(init([...expected, warning]))).toThrow(`know: ${warning}`);
  });

  it.each(installed)('rejects an init that does not report "%s"', (line) => {
    const created = installed.filter((other) => other !== line);
    expect(() => assertPackedInit(init([], created))).toThrow('did not install');
    if (/^Installed/.test(line))
      expect(() => assertPackedInit(init([], [...created, 'Installed 0 git hooks']))).toThrow(
        'hooks',
      );
  });

  it('refuses a looked-for file that the repository has and the package lacks', () => {
    const tracked = [
      'packages/core/templates/cleo-gitignore',
      'packages/core/new-source/rules.json',
      'packages/core/src/llm/catalog.json',
      'packages/core/src/sessions/journal.ts',
      'packages/core/migrations/tasks/0001/migration.sql',
      'packages/core/schemas/one.json',
      'packages/core/schemas/deep/two.json',
    ];
    const missing = (lookups, absent) => () =>
      assertInitLookupsInstalled(
        lookups,
        tracked,
        (path) => !absent.some((gone) => path === gone || path.startsWith(`${gone}/`)),
        (path) => ['core/dist/stamp.json', 'core/node_modules/zod'].includes(path),
      );
    const all = [
      { path: 'core/templates/cleo-gitignore' },
      { path: 'core/new-source/rules.json' },
      { path: 'core/dist/llm/catalog.json' },
      { path: 'core/dist/sessions/journal.js' },
      { path: 'core/dist/stamp.json' },
      { path: 'core/migrations/tasks', list: 'direct' },
      { path: 'core/schemas', list: 'deep' },
    ];
    expect(missing(all, [])()).toBe(7);
    for (const gone of [
      'core/templates/cleo-gitignore',
      'core/new-source/rules.json',
      'core/dist/llm/catalog.json',
      'core/dist/sessions/journal.js',
      'core/dist/stamp.json',
      'core/migrations/tasks/0001',
      'core/schemas/deep/two.json',
    ])
      expect(missing(all, [gone])).toThrow(`reads: ${gone}`);
    // Neither has it, or npm put it elsewhere: an optional lookup.
    for (const path of ['core/dist/package.json', 'core/node_modules/zod'])
      expect(missing([{ path }], [path])()).toBe(1);
    // A listing shows a folder; what it holds is looked for by itself.
    const listing = [{ path: 'core/schemas', list: 'direct' }];
    expect(missing(listing, ['core/schemas/deep/two.json'])()).toBe(1);
  });

  it('records what a program looks for in the packages, found or not', () => {
    const scope = join(root, 'node_modules', '@cleocode', 'core');
    mkdirSync(join(scope, 'templates'), { recursive: true });
    writeFileSync(join(scope, 'templates', 'here'), '');
    const trace = join(root, 'trace');
    mkdirSync(trace);
    const program = `
      import { cpSync, createReadStream, existsSync, readdirSync } from 'node:fs';
      import { createRequire } from 'node:module';
      import { readFile } from 'node:fs/promises';
      const at = (path) => ${JSON.stringify(scope)} + '/' + path;
      existsSync(at('templates/gone'));
      readdirSync(at('templates'));
      cpSync(at('templates'), ${JSON.stringify(join(root, 'copy'))}, { recursive: true });
      await readFile(at('templates/here'));
      createReadStream(at('templates/../stream')).on('error', () => {});
      existsSync(new URL('file://' + at('url')));
      await import('file://' + at('dist/imported.js')).catch(() => {});
      try { createRequire(at('dist/index.js'))('./required.js'); } catch {}
      existsSync(${JSON.stringify(root)});`;
    const tracer = new URL('../lib/package-read-trace.mjs', import.meta.url).href;
    const { status, stderr } = spawnSync(
      process.execPath,
      ['--import', tracer, '--input-type=module', '--eval', program],
      { env: { ...process.env, CLEO_PACKAGE_READ_TRACE: trace }, encoding: 'utf8' },
    );
    expect(status, stderr).toBe(0);
    const lines = readdirSync(trace).flatMap((file) =>
      readFileSync(join(trace, file), 'utf8').trimEnd().split('\n'),
    );
    expect(lines.map((line) => JSON.parse(line))).toEqual(
      expect.arrayContaining([
        { path: 'core/templates/gone' },
        { path: 'core/templates', list: 'direct' },
        { path: 'core/templates', list: 'deep' },
        { path: 'core/templates/here' },
        { path: 'core/stream' },
        { path: 'core/url' },
        { path: 'core/dist/imported.js' },
        { path: 'core/dist/required.js' },
      ]),
    );
    expect(lines.every((line) => JSON.parse(line).path.startsWith('core/'))).toBe(true);
  });
});

describe('T15591 packed embedding deadline', () => {
  const timeout = {
    stderr:
      'Error: Gateway timeout error occurred while trying to load file: "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model.onnx".\n',
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries the probe once with only the unused part of its original budget', async () => {
    const probe = vi
      .fn()
      .mockImplementationOnce(() => {
        vi.advanceTimersByTime(110_000);
        throw timeout;
      })
      .mockReturnValue('native output');
    const result = runPackedEmbedding(probe, Date.now() + 300_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe('native output');
    expect(probe.mock.calls).toEqual([[240_000], [125_000]]);
  });

  it('honors the shorter enclosing deadline and propagates a second timeout', async () => {
    const probe = vi.fn().mockRejectedValue(timeout);
    const check = expect(runPackedEmbedding(probe, Date.now() + 12_000)).rejects.toBe(timeout);
    await vi.advanceTimersByTimeAsync(5_000);
    await check;
    expect(probe.mock.calls).toEqual([[12_000], [7_000]]);
  });

  it('does not schedule a retry when backoff would consume the remaining time', async () => {
    const probe = vi.fn().mockRejectedValue(timeout);
    await expect(runPackedEmbedding(probe, Date.now() + 5_000)).rejects.toBe(timeout);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('never starts an expired probe', async () => {
    const probe = vi.fn();
    await expect(runPackedEmbedding(probe, Date.now())).rejects.toThrow(/deadline/i);
    expect(probe).not.toHaveBeenCalled();
  });

  it('preserves the original failure when the deadline passes during backoff', async () => {
    const probe = vi.fn().mockRejectedValue(timeout);
    const check = expect(runPackedEmbedding(probe, Date.now() + 6_000)).rejects.toBe(timeout);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 2_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await check;
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it.each([
    { stderr: 'Native inference failed' },
    { stderr: timeout.stderr.replace('Gateway timeout', 'Unauthorized') },
    { stderr: timeout.stderr.replace('huggingface.co/', 'huggingface.co.invalid/') },
    { stderr: timeout.stderr, signal: 'SIGTERM' },
  ])('preserves non-retryable failures verbatim %#', async (error) => {
    const probe = vi.fn().mockRejectedValue(error);
    await expect(runPackedEmbedding(probe, Date.now() + 60_000)).rejects.toBe(error);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('lockfile comparison (T14062)', () => {
  it('reads the tested versions, dropping workspace links and peer suffixes', () => {
    expect(lockedRuntimeVersions(LOCK, 'packages/contracts')).toEqual({
      zod: '4.3.6',
      'zod-to-json-schema': '3.25.2',
    });
    expect(() => lockedRuntimeVersions(LOCK, 'packages/core')).toThrow(/packages\/core/);
  });

  it('resolves a dependency as Node does: nested first, then hoisted', () => {
    const contracts = installPackage(root, '@cleocode/contracts', '1.0.0');
    installPackage(root, 'zod', '4.6.7');
    expect(installedDependencyVersion(contracts, 'zod', root)).toBe('4.6.7');
    installPackage(contracts, 'zod', '4.3.6');
    expect(installedDependencyVersion(contracts, 'zod', root)).toBe('4.3.6');
    expect(installedDependencyVersion(contracts, 'absent', root)).toBeNull();
  });

  it('fails on the T14061 repro: zod ^4.3.6 resolving to 4.6.7', () => {
    const locked = lockedRuntimeVersions(LOCK, 'packages/contracts');
    const installed = { zod: '4.6.7', 'zod-to-json-schema': '3.25.2' };
    const drift = packedLockDrift(
      '@cleocode/contracts',
      { '@cleocode/lafs': '1.0.0', zod: '^4.3.6', 'zod-to-json-schema': '^3.25.2' },
      locked,
      (name) => installed[name] ?? null,
    );
    expect(drift.failures).toEqual([
      '@cleocode/contracts -> zod: installed 4.6.7, lockfile tested 4.3.6',
    ]);
    expect(drift.untested).toEqual([]);
  });

  it('passes when every resolution is the tested one', () => {
    const drift = packedLockDrift(
      '@cleocode/contracts',
      { zod: '4.3.6', 'zod-to-json-schema': '^3.25.2' },
      { zod: '4.3.6', 'zod-to-json-schema': '3.25.2' },
      (name) => ({ zod: '4.3.6', 'zod-to-json-schema': '3.25.2' })[name],
    );
    expect(drift).toEqual({ failures: [], untested: [] });
  });

  it('core: zod drift fails, other drift is recorded as untested', () => {
    const drift = packedLockDrift(
      '@cleocode/core',
      { zod: '4.3.6', yaml: '^2.8.3', '@cleocode/contracts': '1.0.0' },
      { zod: '4.3.6', yaml: '2.8.3' },
      (name) => ({ zod: '4.4.0', yaml: '2.9.1' })[name],
    );
    expect(drift.failures).toEqual([
      '@cleocode/core -> zod: installed 4.4.0, lockfile tested 4.3.6',
    ]);
    expect(drift.untested).toEqual([
      '@cleocode/core -> yaml: installed 2.9.1, lockfile tested 2.8.3',
    ]);
  });
});

describe('fixtures parsed through the installed contracts (T14062)', () => {
  /** A stand-in `@cleocode/contracts` whose summary schema accepts iff `summaryOk`. */
  function fakeContracts(summaryOk) {
    const accept = { success: true };
    const reject = { success: false, error: { issues: [{ message: 'nonoptional' }] } };
    installPackage(root, '@cleocode/contracts', '1.0.0', {
      manifest: { type: 'module', exports: './index.js' },
      sources: {
        'index.js': `export const acceptanceGateSchema = { safeParse: () => (${JSON.stringify(accept)}) };
export const testCountSummarySchema = { safeParse: (s) => ('testResults' in s ? ${JSON.stringify(reject)} : ${JSON.stringify(summaryOk ? accept : reject)}) };
`,
      },
    });
  }

  it('passes when the installed package parses every fixture as CI does', async () => {
    fakeContracts(true);
    await expect(verifyPackedSchemas(root, { ...process.env })).resolves.toHaveLength(3);
  });

  it('fails naming the fixture when a summary without testResults is rejected (T14061)', async () => {
    fakeContracts(false);
    await expect(verifyPackedSchemas(root, { ...process.env })).rejects.toThrow(
      /count summary without testResults/,
    );
  });
});

describe('installed CLI adapter-selection probe (T14449)', () => {
  it('loads selection from the installed CLI dependency graph in a project without packages', async () => {
    installPackage(root, '@cleocode/cleo', '1.0.0', {
      manifest: { type: 'module', exports: './index.js' },
      sources: { 'index.js': '' },
    });
    installPackage(root, '@cleocode/core', '1.0.0', {
      manifest: { type: 'module', exports: { './harness': './harness.js' } },
      sources: {
        'harness.js': `import { existsSync } from 'node:fs';
import { join } from 'node:path';
export async function selectHarnessSpawnProvider(capabilities) {
  if (existsSync(join(process.env.CLEO_ROOT, 'packages'))) throw new Error('monorepo fixture');
  if (!process.env.PATH.includes('adapter-bin')) throw new Error('availability marker missing');
  return { success: true, data: { adapterId: 'claude-code', providerId: 'claude-code', capabilities } };
}`,
      },
    });
    const result = await verifyPackedSpawnAdapter(root, root, { ...process.env });
    expect(result).toEqual({
      adapterId: 'claude-code',
      providerId: 'claude-code',
      capabilities: ['supportsSubagents'],
    });
  });

  it('rejects a missing adapter instead of accepting an empty discovery', async () => {
    installPackage(root, '@cleocode/cleo', '1.0.0', {
      manifest: { type: 'module', exports: './index.js' },
      sources: { 'index.js': '' },
    });
    installPackage(root, '@cleocode/core', '1.0.0', {
      manifest: { type: 'module', exports: { './harness': './harness.js' } },
      sources: {
        'harness.js': `export async function selectHarnessSpawnProvider() { return { success: false, error: { code: 'E_SPAWN_NO_ADAPTER' } }; }`,
      },
    });
    await expect(verifyPackedSpawnAdapter(root, root, { ...process.env })).rejects.toThrow(
      'Packed command failed',
    );
  });
});
