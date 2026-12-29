/**
 * Automatic staleness check of global provider instructions and the doctor's
 * `caamp` binary check (T12378). Since T13409 the check only reports: CLEO
 * never rewrites a user-global instruction file.
 *
 * Runs against a temp HOME with explicit providers; `force` opts in past the
 * Vitest guard that otherwise keeps the refresh away from real provider files.
 */

import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider } from '@cleocode/caamp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkCaampBinary,
  loadedInstructionVersions,
  refreshStaleGlobalInstructions,
} from '../injection.js';

let home: string;
let originalHome: string | undefined;

async function targets(): Promise<Provider[]> {
  const { getProvider, resetRegistry } = await import('@cleocode/caamp');
  resetRegistry();
  return ['codex', 'pi'].map((id) => {
    const provider = getProvider(id);
    if (!provider) throw new Error(`unknown provider ${id}`);
    return provider;
  });
}

async function writeHub(body: string): Promise<void> {
  await mkdir(join(home, '.agents'), { recursive: true });
  await writeFile(join(home, '.agents', 'protocol.md'), '# Protocol\nCheck authority first.\n');
  await writeFile(
    join(home, '.agents', 'AGENTS.md'),
    `<!-- CAAMP:START -->\n@protocol.md\n<!-- CAAMP:END -->\n${body}`,
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cleo-global-refresh-'));
  originalHome = process.env['HOME'];
  process.env['HOME'] = home;
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(home, '.pi', 'agent'), { recursive: true });
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = originalHome;
  delete process.env['CLEO_INSTRUCTION_AUTOREFRESH'];
  const { resetRegistry } = await import('@cleocode/caamp');
  resetRegistry();
  await rm(home, { recursive: true, force: true });
});

describe('refreshStaleGlobalInstructions', () => {
  it('is skipped under Vitest unless forced, and when disabled by env', async () => {
    expect((await refreshStaleGlobalInstructions()).status).toBe('skipped');
    process.env['CLEO_INSTRUCTION_AUTOREFRESH'] = '0';
    const report = await refreshStaleGlobalInstructions({ force: true });
    expect(report.status).toBe('skipped');
    expect(report.reason).toContain('CLEO_INSTRUCTION_AUTOREFRESH=0');
  });

  it('reports a stale embedded source and never rewrites the file (T13409)', async () => {
    const providers = await targets();
    await writeHub('');
    const { syncGlobalInstructions } = await import('@cleocode/caamp');
    // Seed the delivery the way the owner would: an explicit user command.
    await syncGlobalInstructions({ providers, userRequested: true });
    const delivered = await readFile(join(home, '.codex', 'AGENTS.md'), 'utf8');

    await writeHub('\n- A new owner rule that every provider must receive at once.\n');
    const report = await refreshStaleGlobalInstructions({ force: true, providers });
    expect(report.status).toBe('stale');
    expect(report.line).toContain('2 global instruction file(s) are old. Run: cleo doctor');
    expect(report.stale).toHaveLength(2);
    expect(report.updated).toEqual([]);
    expect(report.remedy).toBe('cleo doctor global-delivery --repair');
    expect(await readFile(join(home, '.codex', 'AGENTS.md'), 'utf8')).toBe(delivered);
  });

  it('reports current when nothing is stale', async () => {
    const providers = await targets();
    await writeHub('');
    const { syncGlobalInstructions } = await import('@cleocode/caamp');
    await syncGlobalInstructions({ providers, userRequested: true });
    const report = await refreshStaleGlobalInstructions({ force: true, providers });
    expect(report.status).toBe('current');
    expect(report.updated).toEqual([]);
  });

  it('leaves an unresolvable delivery untouched and names the owner command', async () => {
    const providers = await targets();
    const stale = `<!-- CAAMP:START -->\n<!-- CAAMP:SOURCE ${encodeURIComponent(join(home, 'gone.md'))} ${'0'.repeat(64)} -->\nold\n<!-- CAAMP:END -->\n`;
    await writeFile(join(home, '.codex', 'AGENTS.md'), stale);
    const report = await refreshStaleGlobalInstructions({ force: true, providers });
    expect(report.status).toBe('stale');
    expect(report.remedy).toBe('cleo doctor global-delivery --repair');
    expect(await readFile(join(home, '.codex', 'AGENTS.md'), 'utf8')).toBe(stale);
  });
});

describe('loadedInstructionVersions (T16507)', () => {
  const protocol = (version: string): string =>
    `# CLEO Protocol\n\nVersion: ${version} | CLI-only dispatch\n`;
  let project: string;
  let configDir: string | undefined;

  beforeEach(async () => {
    configDir = process.env['CLAUDE_CONFIG_DIR'];
    delete process.env['CLAUDE_CONFIG_DIR'];
    project = join(home, 'project');
    await mkdir(join(home, '.claude'), { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(join(home, 'template.md'), protocol('2.75.0'));
    await writeFile(join(project, 'CLAUDE.md'), `@${join(home, 'template.md')}\n`);
  });

  afterEach(() => {
    if (configDir !== undefined) process.env['CLAUDE_CONFIG_DIR'] = configDir;
  });

  it('names both versions when an old copy sits beside the current link', async () => {
    await writeFile(join(home, '.claude', 'CLAUDE.md'), protocol('2.46.0'));
    expect(await loadedInstructionVersions(project, 'claude-code')).toEqual(['2.46.0', '2.75.0']);
  });

  it('counts a file linked from the global and the project file once', async () => {
    await writeFile(join(home, '.claude', 'CLAUDE.md'), `@${join(home, 'template.md')}\n`);
    expect(await loadedInstructionVersions(project, 'claude-code')).toEqual(['2.75.0']);
  });

  it('does not follow links for a harness that does not, and knows no unknown harness', async () => {
    await writeFile(join(project, 'AGENTS.md'), `@${join(home, 'template.md')}\n`);
    expect(await loadedInstructionVersions(project, 'pi')).toEqual([]);
    expect(await loadedInstructionVersions(project, 'no-such-harness')).toBeNull();
  });
});

describe('checkCaampBinary', () => {
  it('passes for a working binary, fails for a dead symlink, warns when absent', async () => {
    const bin = join(home, 'bin');
    await mkdir(bin, { recursive: true });
    expect(checkCaampBinary(bin).status).toBe('warning');
    expect(checkCaampBinary(bin).fix).toBe('npm install -g @cleocode/caamp');

    await symlink(join(home, 'missing', 'cli.js'), join(bin, 'caamp'));
    const dead = checkCaampBinary(bin);
    expect(dead.status).toBe('failed');
    expect(dead.fix).toBe(`rm ${join(bin, 'caamp')} && npm install -g @cleocode/caamp`);

    await rm(join(bin, 'caamp'));
    await writeFile(join(bin, 'caamp'), '#!/bin/sh\n');
    await chmod(join(bin, 'caamp'), 0o755);
    expect(checkCaampBinary(bin).status).toBe('passed');
  });
});
