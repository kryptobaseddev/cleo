/** @task T15904 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { expect, it } from 'vitest';
import { extractFromFile } from '../../scripts/generate-command-manifest.mjs';
import { COMMAND_TOOL_INDEX } from '../../src/cli/generated/command-dispatches.js';

it('links only reachable factory calls with literal gateway and operation settings', () => {
  const root = allocateScratch({ owner: 'ops', purpose: 'command-manifest' });
  try {
    const path = join(root, 'commands.ts');
    writeFileSync(
      path,
      `
function build(opts) {
  return () => dispatchFromCli(opts.gateway, 'memory', opts.operation, {});
}
const read = build({ gateway: 'query', operation: 'lessons' });
const replace = build({
  args: { operation: 'nested' },
  operation: 'lesson.replace',
  gateway: 'mutate',
  output: { operation: 'display' },
});
const orphan = build({ gateway: 'mutate', operation: 'unused' });
const dynamic = build({ gateway: 'query', operation: getName() });
const overridden = build({ gateway: 'query', operation: 'wrong', ...config });
export const groupCommand = defineCommand({
  meta: { name: 'group', description: 'orphan' },
  subCommands: { read, replace, dynamic, overridden },
});
export const unrelatedCommand = defineCommand({
  meta: { name: 'unrelated' },
  run: (args) => args.read,
  // Example only: read, replace
});
`,
    );
    expect(extractFromFile(path)).toMatchObject([
      { name: 'group', dispatches: ['memory.lesson.replace', 'memory.lessons'] },
      { name: 'unrelated', dispatches: [] },
    ]);
  } finally {
    releaseScratch(root);
  }
});

it('includes the memory, model and service factory calls in the generated CLI index', () => {
  const links = (name: string) =>
    COMMAND_TOOL_INDEX.find((entry) => entry.name === name)?.dispatches;
  expect(links('memory')).toEqual(
    expect.arrayContaining([
      'memory.precompact-flush',
      'memory.backfill.run',
      'memory.backfill.approve',
      'memory.backfill.rollback',
      'memory.recent',
      'memory.diary',
      'memory.diary.write',
      'memory.lessons',
      'memory.lesson.replace',
      'memory.lesson.retire',
    ]),
  );
  expect(links('llm')).toContain('llm.list');
  expect(links('service')).toContain('service.connect');
});
