/** T14062: the packed install resolves what the lockfile tested and parses fixtures as CI does. */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  assertInitSourcesInstalled,
  assertPackedInit,
  INIT_SOURCE_FOLDERS,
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

  it('accepts warnings about the machine or the project', () => {
    const warnings = [
      'Brownfield detected — run `cleo init --map-codebase` to anchor the existing codebase in BRAIN (Phase 5 context anchoring).',
      'Instruction delivery failed: missing-reference: /tmp/home/.agents/AGENTS.md',
      "codex needs-consent: CLEO's Codex hooks are missing from the user-global /tmp/codex/hooks.json",
    ];
    expect(assertPackedInit(init(warnings))).toEqual({ created: 5, warnings });
    expect(
      assertPackedInit(JSON.stringify({ success: true, data: { created: installed } })),
    ).toEqual({ created: 5, warnings: [] });
  });

  it.each([
    "models_catalog seed failed: ENOENT: no such file or directory, open '/tmp/app/node_modules/@cleocode/core/dist/llm/curated-catalog.json'",
    'skills package not found, skipping core skill installation',
    'identity skipped: CLEOOS-IDENTITY.md source not found in monorepo or installed package',
    'Instruction delivery failed: missing-reference: /tmp/app/node_modules/@cleocode/core/templates/CLEO-INJECTION.md',
    'project-tier agent templates not found — ensure @cleocode/agents is installed',
  ])('rejects %s', (warning) => {
    expect(() => assertPackedInit(init([warning]))).toThrow(warning);
  });

  it.each(installed)('rejects an init that does not report "%s"', (line) => {
    const created = installed.filter((other) => other !== line);
    expect(() => assertPackedInit(init([], created))).toThrow('did not install');
  });

  it('refuses an installed package that lacks one file init reads', () => {
    const packages = fileURLToPath(new URL('../../packages/', import.meta.url));
    const installedScope = join(root, 'node_modules', '@cleocode');
    for (const folder of INIT_SOURCE_FOLDERS)
      cpSync(join(packages, folder), join(installedScope, folder), { recursive: true });
    expect(() => assertInitSourcesInstalled(root)).not.toThrow();
    // Init has a fallback for this one, so its own output would not tell.
    rmSync(join(installedScope, 'core/templates/cleo-gitignore'));
    expect(() => assertInitSourcesInstalled(root)).toThrow(/reads: core.templates.cleo-gitignore$/);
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
