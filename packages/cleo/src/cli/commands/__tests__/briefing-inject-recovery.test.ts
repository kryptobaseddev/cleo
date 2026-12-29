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
import { readInjectionSection } from '@cleocode/core/injection';
import { drainWarnings } from '@cleocode/core/output';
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
    vi.stubEnv('CLEO_AKB_REFERENCE', '1');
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
    expect(outputs[0]).not.toHaveProperty('reference');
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
    expect(outputs[0]).not.toHaveProperty('reference');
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

  it('keeps the canonical adapter content and reports the actual reference route', async () => {
    const section = 'task-creation';
    vi.stubEnv('CLEO_AKB_REFERENCE', '0');
    const { source, content } = readInjectionSection(section);
    vi.stubEnv('CLEO_AKB_REFERENCE', '1');
    const { reference } = readInjectionSection(section);
    expect(reference).toBeDefined();
    drainWarnings();
    await runCommand(briefingCommand, {
      rawArgs: ['inject', '--section', section, '--format', 'adapter:compact-json'],
    });
    const warnings = drainWarnings();
    if (reference?.via === 'canonical') {
      expect(warnings).toContainEqual(
        expect.objectContaining({
          code: 'W_AKB_REFERENCE_FALLBACK',
          context: { reason: reference.reason },
        }),
      );
    } else {
      expect(warnings).toBeUndefined();
    }
    expect(outputs).toEqual([
      { section, source, content: JSON.stringify({ section, content }), reference },
    ]);
  });
});
