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
import * as scaffold from '@cleocode/core/scaffold';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveFieldContext, setFieldContext } from '../../field-context.js';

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
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setFieldContext(resolveFieldContext({}));
    process.exitCode = undefined;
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

  it.each([
    { format: 'markdown', field: undefined, reason: 'SOURCE_MISSING' },
    { format: 'markdown', field: '/data/content', reason: 'SOURCE_UNREADABLE' },
    { format: 'adapter:compact-json', field: undefined, reason: 'SECTION_EMPTY' },
  ])('reports $reason without returning private instructions ($format, $field)', async ({
    format,
    field,
    reason,
  }) => {
    vi.spyOn(scaffold, 'getPackageRoot').mockReturnValue(root);
    vi.stubEnv('CLEO_HOME', join(root, 'home'));
    const template = join(root, 'templates', 'CLEO-REFERENCE.md');
    mkdirSync(join(root, 'templates'));
    if (reason === 'SOURCE_UNREADABLE') mkdirSync(template);
    if (reason === 'SECTION_EMPTY') {
      writeFileSync(
        template,
        '<!-- CLEO-INJECTION:section=nexus -->\n \n<!-- /CLEO-INJECTION:section=nexus -->\n',
      );
    }
    writeFileSync(
      join(root, 'AGENTS-REFERENCE.md'),
      '<!-- CLEO-INJECTION:section=nexus -->\nprivate body\n<!-- /CLEO-INJECTION:section=nexus -->\n',
    );
    setFieldContext(resolveFieldContext({ field }));
    drainWarnings();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await runCommand(briefingCommand, {
      rawArgs: ['inject', '--section', 'nexus', '--format', format],
    });
    expect(process.exitCode).toBe(1);
    expect(outputs).toEqual([]);
    // ADR-086 §2.2 (T16627): with --field the envelope goes to stderr, stdout stays empty.
    if (field) expect(stdout).not.toHaveBeenCalled();
    const calls = (field ? stderr : stdout).mock.calls.map(([chunk]) => String(chunk));
    const text = field ? (calls.find((chunk) => chunk.startsWith('{')) ?? '') : calls.join('');
    expect(calls.join('')).not.toContain('private body');
    expect(JSON.parse(text)).toMatchObject({
      success: false,
      error: {
        codeName: 'E_VALIDATION',
        message: expect.stringContaining(reason),
        fix: expect.stringContaining('CLEO-REFERENCE.md'),
      },
      meta: { operation: 'briefing.inject', warnings: [{ code: 'W_TEMPLATE_INJECT_FAILED' }] },
    });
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
