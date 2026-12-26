/** @task T15307 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ProtocolType } from '../../orchestration/protocol-validators.js';

const routes = {
  consensus: 'validateProtocolConsensus',
  contribution: 'validateProtocolContribution',
  decomposition: 'validateProtocolDecomposition',
  implementation: 'validateProtocolImplementation',
  specification: 'validateProtocolSpecification',
  research: 'validateProtocolResearch',
  'architecture-decision': 'validateProtocolArchitectureDecision',
  validation: 'validateProtocolValidation',
  testing: 'validateProtocolTesting',
  release: 'validateProtocolRelease',
  'artifact-publish': 'validateProtocolArtifactPublish',
  provenance: 'validateProtocolProvenance',
} as const satisfies Record<ProtocolType, keyof typeof import('../engine-ops.js')>;

it('loads no protocol for the gate engine and only the requested wrapper for each check', async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'cleo-protocol-'));
  const manifestFile = join(root, 'entry.json');
  const taskId = 'T15307';
  writeFileSync(manifestFile, JSON.stringify({ linked_tasks: [taskId] }));
  const loaded: string[] = [];
  onTestFinished(() => {
    for (const name of Object.keys(routes)) vi.doUnmock(`../protocols/${name}.js`);
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });
  vi.spyOn(await import('../../paths.js'), 'getManifestPath').mockReturnValue(manifestFile);
  for (const name of Object.keys(routes)) {
    vi.doMock(`../protocols/${name}.js`, async (original) => {
      loaded.push(name);
      return original();
    });
  }
  const engine = await import('../engine-ops.js');
  expect(loaded).toEqual([]);

  for (const [protocol, method] of Object.entries(routes)) {
    const check = engine[method];
    const expected = { success: true, data: { protocol } };
    expect(await check(root, { mode: 'task', taskId })).toMatchObject(expected);
    expect(await check(root, { mode: 'manifest', manifestFile })).toMatchObject(expected);
    expect(loaded.splice(0)).toEqual([protocol]);
    expect(await check(root, { mode: 'manifest' })).toMatchObject({
      success: false,
      error: { code: 'E_INVALID_INPUT' },
    });
  }
  expect(
    await engine.validateProtocolResearch(root, {
      mode: 'task',
      taskId,
      strict: true,
      hasCodeChanges: true,
    }),
  ).toMatchObject({
    success: false,
    error: { code: 'E_PROTOCOL_VIOLATION' },
  });
});
