/** Real config command parsing and isolated manifest persistence (T15144). */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CommandDef, runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFormatContext } from '../../../format-context.js';
import { configGetCommand } from '../get.js';
import { configSetCommand } from '../set.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

interface CapturedEnvelope {
  success: boolean;
  data?: { scope: string; key: string; value: unknown; validate?: { ok: boolean } };
  error?: { message: string };
}

class CliExit extends Error {
  constructor(readonly code: number) {
    super(`CLI exit ${code}`);
  }
}

/** Exercise citty's real argument parser, command coercion and JSON renderer. */
async function invoke(command: CommandDef, rawArgs: string[]) {
  const writes: string[] = [];
  let exitCode: number | null = null;
  const stdout = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
  const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new CliExit(code == null ? 0 : Number(code));
  });
  try {
    await runCommand(command, { rawArgs: [...rawArgs, '--json'] });
  } catch (error) {
    if (!(error instanceof CliExit)) throw error;
    exitCode = error.code;
  } finally {
    stdout.mockRestore();
    exit.mockRestore();
  }
  return { envelope: JSON.parse(writes.join('')) as CapturedEnvelope, exitCode };
}

describe('project resume anchors', () => {
  const key = 'project.resumeAnchors';
  const projectId = 'c78d09c3a8ee';
  let scratch: string;
  let projectRoot: string;
  let manifestFile: string;
  let configFile: string;
  let globalConfigFile: string;
  const anchors = () => ({
    schemaVersion: 1,
    projectId,
    rootTaskIds: ['T4009'],
    index: { kind: 'document', slug: 'project-index', sha256: 'b'.repeat(64) },
    continuation: { kind: 'task', id: 'T4010' },
    source: { kind: 'decision', id: 'D946' },
  });
  const bytes = () => actualFs.readFileSync(manifestFile, 'utf8');
  const request = (value: unknown = anchors()) =>
    JSON.stringify({ expectedProjectId: projectId, anchors: value });
  const set = (value = request(), scope = 'project') =>
    invoke(configSetCommand, [key, value, '--scope', scope, '--type', 'json']);

  beforeEach(() => {
    vi.mocked(fs.readFileSync).mockReset().mockImplementation(actualFs.readFileSync);
    vi.mocked(fs.writeFileSync).mockReset().mockImplementation(actualFs.writeFileSync);
    vi.mocked(fs.renameSync).mockReset().mockImplementation(actualFs.renameSync);
    scratch = actualFs.mkdtempSync(join(tmpdir(), 'cleo-config-anchor-cli-'));
    projectRoot = join(scratch, 'project');
    actualFs.mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
    actualFs.mkdirSync(join(scratch, 'global'));
    actualFs.mkdirSync(join(scratch, 'global-config'));
    manifestFile = join(projectRoot, '.cleo', 'project.json');
    configFile = join(projectRoot, '.cleo', 'config.json');
    globalConfigFile = join(scratch, 'global-config', 'config.json');
    actualFs.writeFileSync(
      manifestFile,
      JSON.stringify({
        schemaVersion: 1,
        id: projectId,
        name: 'CLI Project',
        future: { keep: true },
      }),
    );
    actualFs.writeFileSync(
      join(projectRoot, '.cleo', 'project-info.json'),
      JSON.stringify({ projectId, projectHash: 'anchor-cli-fixture', name: 'CLI Project' }),
    );
    for (const name of [
      'CLEO_DIR',
      'CLEO_ROOT',
      'CLEO_CONFIG_HOME',
      'CLEO_FORMAT',
      'CLEO_SESSION_ID',
      'CLEO_AGENT_ID',
      'CLEO_AGENT_ROLE',
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv('CLEO_PROJECT_ROOT', projectRoot);
    vi.stubEnv('CLEO_HOME', join(scratch, 'global'));
    vi.stubEnv('CLEO_CONFIG_HOME', join(scratch, 'global-config'));
    vi.stubEnv('HOME', join(scratch, 'home'));
    vi.stubEnv('XDG_DATA_HOME', join(scratch, 'xdg-data'));
    vi.stubEnv('XDG_CONFIG_HOME', join(scratch, 'xdg-config'));
    vi.stubEnv('CLEO_DISABLE_PROJECT_AUTOREGISTER', '1');
    setFormatContext({ format: 'json', source: 'default', quiet: false });
  });

  afterEach(() => {
    vi.mocked(fs.readFileSync).mockReset().mockImplementation(actualFs.readFileSync);
    vi.mocked(fs.writeFileSync).mockReset().mockImplementation(actualFs.writeFileSync);
    vi.mocked(fs.renameSync).mockReset().mockImplementation(actualFs.renameSync);
    vi.unstubAllEnvs();
    actualFs.rmSync(scratch, { recursive: true, force: true });
  });

  it('round-trips, replaces and explicitly clears through existing parsed set/get commands', async () => {
    for (const value of [anchors(), { ...anchors(), rootTaskIds: ['T5000'] }, null]) {
      const written = await set(request(value));
      expect(written.exitCode).toBeNull();
      expect(written.envelope.success).toBe(true);
      expect(written.envelope.data).toMatchObject({
        scope: 'project',
        key,
        value: {
          projectRoot,
          expectedProjectId: projectId,
          projectId,
          file: manifestFile,
          sha256: createHash('sha256').update(bytes()).digest('hex'),
          declaration: value === null ? { status: 'absent' } : { status: 'valid', anchors: value },
        },
        validate: { ok: true, issues: [] },
      });
      const read = await invoke(configGetCommand, [key, '--scope', 'project']);
      expect(read.exitCode).toBeNull();
      expect(read.envelope.success).toBe(true);
      expect(read.envelope.data?.value).toEqual(written.envelope.data?.value);
      expect(JSON.parse(bytes())).toEqual({
        schemaVersion: 1,
        id: projectId,
        name: 'CLI Project',
        future: { keep: true },
        ...(value === null ? {} : { resumeAnchors: value }),
      });
    }
    expect(actualFs.existsSync(configFile)).toBe(false);
    expect(actualFs.existsSync(globalConfigFile)).toBe(false);
  });

  it('returns the committed target receipt when both unrelated runtime config files are malformed', async () => {
    actualFs.writeFileSync(configFile, '{bad project config');
    actualFs.writeFileSync(globalConfigFile, '{bad global config');
    const written = await set();
    expect(written.exitCode).toBeNull();
    expect(written.envelope.success).toBe(true);
    expect(written.envelope.data).toMatchObject({
      value: {
        projectId,
        file: manifestFile,
        sha256: createHash('sha256').update(bytes()).digest('hex'),
        declaration: { status: 'valid', anchors: anchors() },
      },
      validate: { ok: true },
    });
    const read = await invoke(configGetCommand, [key, '--scope', 'project']);
    expect(read.envelope.data?.value).toEqual(written.envelope.data?.value);
    expect(actualFs.readFileSync(configFile, 'utf8')).toBe('{bad project config');
    expect(actualFs.readFileSync(globalConfigFile, 'utf8')).toBe('{bad global config');
  });

  it('refuses wrong identity, partial JSON, global writes and default merged reads without mutation', async () => {
    const previous = bytes();
    for (const value of [
      JSON.stringify({ expectedProjectId: 'foreign-id', anchors: anchors() }),
      JSON.stringify({ expectedProjectId: projectId }),
      JSON.stringify({ expectedProjectId: projectId, anchors: anchors(), verified: true }),
    ]) {
      const refused = await set(value);
      expect(refused.exitCode).toBe(1);
      expect(refused.envelope.success).toBe(false);
      expect(bytes()).toBe(previous);
    }
    for (const scope of ['global', 'merged']) {
      const refused = await set(request(), scope);
      expect(refused.exitCode).toBe(1);
      expect(refused.envelope.success).toBe(false);
    }
    const read = await invoke(configGetCommand, [key]);
    expect(read.exitCode).toBe(1);
    expect(read.envelope.success).toBe(false);
    const malformed = await set('{bad request');
    expect(malformed.exitCode).toBe(2);
    expect(malformed.envelope.success).toBe(false);
    expect(bytes()).toBe(previous);
    expect(actualFs.existsSync(configFile)).toBe(false);
    expect(actualFs.existsSync(globalConfigFile)).toBe(false);
  });

  it('reports real writer and committed-readback failures without a false success receipt', async () => {
    const previous = bytes();
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('injected CLI anchor staging failure');
    });
    const staging = await set();
    expect(staging.exitCode).toBe(1);
    expect(staging.envelope.success).toBe(false);
    expect(staging.envelope.error?.message).toContain('injected CLI anchor staging failure');
    expect(bytes()).toBe(previous);
    vi.mocked(fs.renameSync).mockImplementationOnce((from, to) => {
      actualFs.renameSync(from, to);
      vi.mocked(fs.readFileSync).mockImplementationOnce(() => {
        throw new Error('injected CLI committed readback failure');
      });
    });
    const readback = await set();
    expect(readback.exitCode).toBe(1);
    expect(readback.envelope.success).toBe(false);
    expect(readback.envelope.error?.message).toContain('injected CLI committed readback failure');
    expect(bytes()).toBe(previous);
    expect(actualFs.existsSync(configFile)).toBe(false);
    expect(actualFs.readdirSync(join(projectRoot, '.cleo')).sort()).toEqual([
      'project-info.json',
      'project.json',
    ]);
    vi.mocked(fs.renameSync)
      .mockImplementationOnce((from, to) => {
        actualFs.renameSync(from, to);
        vi.mocked(fs.readFileSync).mockImplementationOnce(() => {
          throw new Error('injected CLI unverified readback');
        });
      })
      .mockImplementationOnce(() => {
        throw new Error('injected CLI rollback failure');
      });
    const uncertain = await set();
    expect(uncertain.exitCode).toBe(1);
    expect(uncertain.envelope.success).toBe(false);
    expect(uncertain.envelope.error?.message).toContain('outcome unknown');
    expect(uncertain.envelope.data).toBeUndefined();
    expect(JSON.parse(bytes())).toHaveProperty('resumeAnchors', anchors());
  });

  it('retains ordinary config coercion, merged reads and literal numeric error contracts', async () => {
    const previous = bytes();
    const ordinary = await invoke(configSetCommand, [
      'hierarchy.maxDepth',
      '5',
      '--scope',
      'project',
      '--type',
      'number',
    ]);
    expect(ordinary.exitCode).toBeNull();
    expect(ordinary.envelope.data).toMatchObject({
      scope: 'project',
      key: 'hierarchy.maxDepth',
      value: 5,
      validate: { ok: true },
    });
    const read = await invoke(configGetCommand, ['hierarchy.maxDepth']);
    expect(read.exitCode).toBeNull();
    expect(read.envelope.data?.value).toBe(5);
    const configBefore = actualFs.readFileSync(configFile, 'utf8');
    const invalid = await invoke(configSetCommand, [
      'hierarchy.maxDepth',
      'no',
      '--type',
      'number',
    ]);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.envelope.success).toBe(false);
    expect(actualFs.readFileSync(configFile, 'utf8')).toBe(configBefore);
    expect(bytes()).toBe(previous);
  });
});
