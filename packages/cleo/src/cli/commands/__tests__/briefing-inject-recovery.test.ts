/**
 * `cleo briefing inject --section <recovery section>` end to end against a
 * real temporary project store (T15051): the inject branch, `--scope` and
 * `--full` reach the core reader, with no briefing computation mocked.
 *
 * @task T15051
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const outputs = vi.hoisted((): unknown[] => []);

vi.mock('../../renderers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../renderers/index.js')>();
  return {
    ...actual,
    cliOutput: (data: unknown) => {
      outputs.push(data);
    },
  };
});

import { briefingCommand } from '../briefing.js';

describe('cleo briefing inject — recovery sections (T15051)', () => {
  let root: string;

  beforeEach(() => {
    outputs.length = 0;
    root = mkdtempSync(join(tmpdir(), 'cleo-briefing-inject-'));
    mkdirSync(join(root, '.cleo'), { recursive: true });
    vi.stubEnv('CLEO_ROOT', root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('prints a bounded section with its scoped pointer', async () => {
    await runCommand(briefingCommand, {
      rawArgs: ['inject', '--section', 'lastSession', '--scope', 'global'],
    });
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      section: 'lastSession',
      truncated: false,
      tokenBound: 2000,
      full: 'cleo briefing inject --section lastSession --scope global --full',
    });
  });

  it('--full prints the uncut record with no bound', async () => {
    await runCommand(briefingCommand, {
      rawArgs: ['inject', '--section', 'projectHandoff', '--full'],
    });
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      section: 'projectHandoff',
      content: null,
      truncated: false,
      tokenBound: null,
      full: 'cleo briefing inject --section projectHandoff --full',
    });
  });

  it("prints a section of the project's own AGENTS-REFERENCE.md (T15669)", async () => {
    const reference = join(root, 'AGENTS-REFERENCE.md');
    writeFileSync(
      reference,
      '<!-- CLEO-INJECTION:section=house-rules -->\nproject body\n<!-- /CLEO-INJECTION:section=house-rules -->\n',
    );
    await runCommand(briefingCommand, { rawArgs: ['inject', '--section', 'house-rules'] });
    expect(outputs).toEqual([
      { section: 'house-rules', source: reference, content: 'project body' },
    ]);
  });
});
