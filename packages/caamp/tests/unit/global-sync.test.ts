/**
 * The single global regenerator and its staleness scan (T12377 · T12378).
 *
 * Every test runs against a temp HOME: `os.homedir()` honours `HOME`, and the
 * provider registry is reset so `$HOME/...` paths resolve inside it. No real
 * provider file is ever touched.
 */

import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkGlobalInstructionStaleness,
  syncGlobalInstructions,
} from '../../src/core/instructions/global-sync.js';
import { undoGlobalInstructions } from '../../src/core/instructions/instruction-receipts.js';
import { inject, injectAll } from '../../src/core/instructions/injector.js';
import {
  EmbeddedDeliveryDowngradeError,
  isEmbeddedDelivery,
  parseBlocks,
} from '../../src/core/instructions/markers.js';
import { generateInjectionContent } from '../../src/core/instructions/templates.js';
import { getProvider, resetRegistry } from '../../src/core/registry/providers.js';
import type { Provider } from '../../src/types.js';

const OWNER_RULE =
  '- Whenever you need the owner to decide anything, use the ask tool with selectable options.';

let home: string;
let originalHome: string | undefined;
let originalCleoHome: string | undefined;

function providers(...ids: string[]): Provider[] {
  return ids.map((id) => {
    const provider = getProvider(id);
    if (!provider) throw new Error(`unknown provider ${id}`);
    return provider;
  });
}

async function writeHub(extra = ''): Promise<void> {
  await mkdir(join(home, '.agents'), { recursive: true });
  await writeFile(join(home, '.agents', 'protocol.md'), '# CLEO Protocol\nCheck authority first.\n');
  await writeFile(
    join(home, '.agents', 'AGENTS.md'),
    `<!-- CAAMP:START -->\n@protocol.md\n<!-- CAAMP:END -->\n${extra}`,
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'caamp-global-sync-'));
  originalHome = process.env['HOME'];
  process.env['HOME'] = home;
  originalCleoHome = process.env['CLEO_HOME'];
  process.env['CLEO_HOME'] = join(home, 'cleo-home');
  resetRegistry();
  for (const dir of ['.claude', '.codex', join('.pi', 'agent')]) {
    await mkdir(join(home, dir), { recursive: true });
  }
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = originalHome;
  if (originalCleoHome === undefined) delete process.env['CLEO_HOME'];
  else process.env['CLEO_HOME'] = originalCleoHome;
  resetRegistry();
  await rm(home, { recursive: true, force: true });
});

describe('syncGlobalInstructions (T12377)', () => {
  it('writes each harness its own form and preserves user text', async () => {
    await writeHub();
    const claude = join(home, '.claude', 'CLAUDE.md');
    await writeFile(claude, '# My own notes\nKeep me.\n');

    const result = await syncGlobalInstructions({ providers: providers('claude-code', 'codex', 'pi'), userRequested: true });

    expect(result.status).toBe('synced');
    expect(result.files.map((f) => f.action).sort()).toEqual(['added', 'created', 'created']);
    for (const file of result.files) {
      const content = await readFile(file.path, 'utf8');
      if (file.path === claude) continue;
      expect(content).toContain('Check authority first.');
      expect(isEmbeddedDelivery(parseBlocks(content)[0]?.content ?? '')).toBe(true);
    }
    const linked = await readFile(claude, 'utf8');
    expect(linked).toContain('# My own notes\nKeep me.');
    expect(parseBlocks(linked).map((block) => block.content.trim())).toEqual(['@~/.agents/AGENTS.md']);

    const again = await syncGlobalInstructions({ providers: providers('claude-code', 'codex', 'pi'), userRequested: true });
    expect(again.files.every((f) => f.action === 'intact')).toBe(true);
  });

  it('refreshes a stale embedded delivery after the hub changes', async () => {
    await writeHub();
    const targets = providers('codex', 'pi');
    await syncGlobalInstructions({ providers: targets, userRequested: true });

    await writeHub(`\n# Owner rule\n${OWNER_RULE}\n`);
    const before = await checkGlobalInstructionStaleness({ providers: targets });
    expect(before.needsSync.sort()).toEqual(
      [join(home, '.codex', 'AGENTS.md'), join(home, '.pi', 'agent', 'AGENTS.md')].sort(),
    );

    const result = await syncGlobalInstructions({ providers: targets, userRequested: true });
    expect(result.files.every((f) => f.action === 'updated')).toBe(true);
    expect(await readFile(join(home, '.pi', 'agent', 'AGENTS.md'), 'utf8')).toContain(OWNER_RULE);
    expect((await checkGlobalInstructionStaleness({ providers: targets })).needsSync).toEqual([]);
  });

  it('writes nothing when the hub cannot be resolved', async () => {
    const result = await syncGlobalInstructions({ providers: providers('claude-code'), userRequested: true });
    expect(result.status).toBe('unresolved');
    expect(result.findings[0]?.kind).toBe('missing-reference');
    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(false);
  });

  it('refuses to write without an explicit user request (T13409)', async () => {
    await writeHub();
    const claude = join(home, '.claude', 'CLAUDE.md');
    await writeFile(claude, '# My own notes\n');
    const result = await syncGlobalInstructions({ providers: providers('claude-code', 'codex') });
    expect(result.status).toBe('refused');
    expect(result.files.every((f) => f.action === 'planned')).toBe(true);
    expect(await readFile(claude, 'utf8')).toBe('# My own notes\n');
    expect(existsSync(join(home, '.codex', 'AGENTS.md'))).toBe(false);
  });

  it('dry run plans without writing', async () => {
    await writeHub();
    const result = await syncGlobalInstructions({ providers: providers('codex'), dryRun: true });
    expect(result.status).toBe('dry-run');
    expect(result.files).toEqual([
      { path: join(home, '.codex', 'AGENTS.md'), providers: ['codex'], action: 'planned' },
    ]);
    expect(existsSync(join(home, '.codex', 'AGENTS.md'))).toBe(false);
  });
});

describe('embedded delivery is never downgraded (T12377 regression)', () => {
  it('refuses to replace an embedded block with the generic stub, in inject and injectAll', async () => {
    await writeHub();
    await syncGlobalInstructions({ providers: providers('pi'), userRequested: true });
    const pi = join(home, '.pi', 'agent', 'AGENTS.md');
    const embedded = await readFile(pi, 'utf8');

    await expect(inject(pi, generateInjectionContent())).rejects.toBeInstanceOf(
      EmbeddedDeliveryDowngradeError,
    );
    await expect(
      injectAll(providers('pi'), home, 'global', '@~/.agents/AGENTS.md'),
    ).rejects.toBeInstanceOf(EmbeddedDeliveryDowngradeError);
    expect(await readFile(pi, 'utf8')).toBe(embedded);
  });

  it('repairs a stub-only (unembedded) block through the regenerator', async () => {
    await writeHub();
    const pi = join(home, '.pi', 'agent', 'AGENTS.md');
    await inject(pi, generateInjectionContent());
    const targets = providers('pi');

    expect((await checkGlobalInstructionStaleness({ providers: targets })).files[0]?.state).toBe(
      'unembedded',
    );
    const result = await syncGlobalInstructions({ providers: targets, userRequested: true });
    expect(result.files[0]?.action).toBe('updated');
    expect(await readFile(pi, 'utf8')).not.toContain('CAAMP Managed Configuration');
  });
});

describe('checkGlobalInstructionStaleness (T12378)', () => {
  it('reports absent, no-block and current files', async () => {
    await writeHub();
    await writeFile(join(home, '.codex', 'AGENTS.md'), '# user only\n');
    await syncGlobalInstructions({ providers: providers('claude-code'), userRequested: true });

    const report = await checkGlobalInstructionStaleness({
      providers: providers('claude-code', 'codex', 'pi'),
    });
    const states = Object.fromEntries(report.files.map((f) => [f.providers[0], f.state]));
    expect(states).toEqual({ 'claude-code': 'current', codex: 'no-block', pi: 'absent' });
    expect(report.needsSync).toEqual([]);
  });

  it('reports a hand-appended copy of managed content outside CAAMP:END as a duplicate', async () => {
    const rule = `# Owner rule\n${OWNER_RULE}\n- Each option carries enough detail to act on and a clear way to select it.\n`;
    await writeHub(`\n${rule}`);
    const codex = join(home, '.codex', 'AGENTS.md');
    await syncGlobalInstructions({ providers: providers('codex', 'pi'), userRequested: true });
    const synced = await readFile(codex, 'utf8');
    await writeFile(codex, `${synced}\n${rule}`);

    const report = await checkGlobalInstructionStaleness({
      providers: providers('codex', 'pi'),
    });
    expect(report.duplicates).toEqual([codex]);
    expect(report.files.find((f) => f.path === codex)?.duplicateLines).toBe(2);

    // Reported only: a sync never deletes user text outside the block.
    await syncGlobalInstructions({ providers: providers('codex'), userRequested: true });
    expect(await readFile(codex, 'utf8')).toContain(`${rule}`);
  });
});

describe('refresh of an old embedded copy (T16507)', () => {
  const OLD_RULE = '# Owner rule (older text)\n\n- Ask with the ask tool, never in prose, for every decision.';
  const NEW_RULE = '# Owner rule\n\n- Agents decide routine choices; ask only for the closed list.';
  const CONSENT = '2026-12-29T00:00:00.000Z';

  /** The hub as CLEO installs it: the template reference, then the owner's own text. */
  async function installHub(version: string, rule: string): Promise<void> {
    await mkdir(join(home, '.cleo', 'templates'), { recursive: true });
    await mkdir(join(home, '.agents'), { recursive: true });
    await writeFile(
      join(home, '.cleo', 'templates', 'CLEO-INJECTION.md'),
      `# CLEO Protocol\n\nVersion: ${version} | CLI-only dispatch\n\n## Work Loop\n\n1. Pick the next task and read its criteria (${version}).\n`,
    );
    await writeFile(
      join(home, '.agents', 'AGENTS.md'),
      `<!-- CAAMP:START -->\n@~/.cleo/templates/CLEO-INJECTION.md\n<!-- CAAMP:END -->\n${rule}\n`,
    );
  }

  /** The embedded block an older CLEO wrote: source stamps, no body stamp. */
  async function oldBlock(): Promise<string> {
    await syncGlobalInstructions({ providers: providers('pi'), userRequested: true });
    const block = parseBlocks(await readFile(join(home, '.pi', 'agent', 'AGENTS.md'), 'utf8'))[0];
    const body = (block?.content ?? '').trim().split('\n').slice(1).join('\n');
    return `<!-- CAAMP:START -->\n${body}\n<!-- CAAMP:END -->`;
  }

  async function seedOld(edit: (block: string) => string = (block) => block): Promise<string> {
    await installHub('2.46.0', OLD_RULE);
    const claude = join(home, '.claude', 'CLAUDE.md');
    await writeFile(claude, `# Mine, above\n\n${edit(await oldBlock())}\n\n# Mine, below\n`);
    await installHub('2.75.0', NEW_RULE);
    return claude;
  }

  const link = '<!-- CAAMP:START -->\n@~/.agents/AGENTS.md\n<!-- CAAMP:END -->';

  it('turns an old embedded copy into the link form and drops only what its stamps prove', async () => {
    const claude = await seedOld();
    const result = await syncGlobalInstructions({
      providers: providers('claude-code'),
      consentAt: CONSENT,
    });
    expect(result.files[0]).toMatchObject({ action: 'updated' });
    expect(result.files[0]?.movedOut).toBeUndefined();
    expect(await readFile(claude, 'utf8')).toBe(`# Mine, above\n\n${link}\n\n# Mine, below\n`);
  });

  it('moves a rule someone added inside the block below it, unchanged', async () => {
    const rule = '# HARD RULE (mine)\n\n- Never deploy on a Friday, whatever the task says.\n  - Not even a hotfix.';
    const claude = await seedOld((block) =>
      block.replace('<!-- CAAMP:END -->', `\n${rule}\n<!-- CAAMP:END -->`),
    );
    const result = await syncGlobalInstructions({
      providers: providers('claude-code'),
      consentAt: CONSENT,
    });
    expect(result.files[0]?.movedOut).toEqual([rule]);
    expect(await readFile(claude, 'utf8')).toBe(
      `# Mine, above\n\n${link}\n\n${rule}\n\n# Mine, below\n`,
    );
  });

  it('does not double a rule that the hub delivers today', async () => {
    const claude = await seedOld((block) =>
      block.replace('<!-- CAAMP:END -->', `\n${NEW_RULE}\n<!-- CAAMP:END -->`),
    );
    await syncGlobalInstructions({ providers: providers('claude-code'), consentAt: CONSENT });
    expect(await readFile(claude, 'utf8')).toBe(`# Mine, above\n\n${link}\n\n# Mine, below\n`);
  });

  it('stops at an edit inside the CLEO text, in a dry run too, and writes nothing', async () => {
    const claude = await seedOld((block) => block.replace('## Work Loop', '## Work Loop\nmy edit'));
    const before = await readFile(claude, 'utf8');
    for (const authority of [{ dryRun: true, userRequested: true }, { consentAt: CONSENT }]) {
      const result = await syncGlobalInstructions({
        providers: providers('claude-code'),
        ...authority,
      });
      expect(result.files[0]?.action).toBe('needs-review');
      expect(result.files[0]?.reason).toContain('edited by hand');
      expect(result.receiptId).toBeUndefined();
    }
    expect(await readFile(claude, 'utf8')).toBe(before);
  });

  it('under a consent leaves a file without a CLEO block alone', async () => {
    await installHub('2.75.0', NEW_RULE);
    const claude = join(home, '.claude', 'CLAUDE.md');
    await writeFile(claude, '# Mine only\n');
    const result = await syncGlobalInstructions({
      providers: providers('claude-code'),
      consentAt: CONSENT,
    });
    expect(result.files[0]?.action).toBe('intact');
    expect(await readFile(claude, 'utf8')).toBe('# Mine only\n');
  });

  it('writes a receipt with backups; undo restores, and keeps a file changed since', async () => {
    const claude = await seedOld();
    const before = await readFile(claude, 'utf8');
    const result = await syncGlobalInstructions({
      providers: providers('claude-code', 'codex'),
      consentAt: CONSENT,
    });
    const codex = join(home, '.codex', 'AGENTS.md');
    const receipt = JSON.parse(
      await readFile(
        join(home, 'cleo-home', 'audit', 'global-instructions', result.receiptId ?? '', 'receipt.json'),
        'utf8',
      ),
    );
    expect(receipt).toMatchObject({ authority: 'setup-consent', consentAt: CONSENT });
    expect(receipt.files).toHaveLength(2);

    const changed = `${await readFile(codex, 'utf8')}\nadded later\n`;
    await writeFile(codex, changed);
    const undone = await undoGlobalInstructions('last');
    expect(undone.id).toBe(result.receiptId);
    expect(Object.fromEntries(undone.files.map((f) => [f.action, f.path.endsWith('CLAUDE.md')]))).toEqual({
      kept: false,
      restored: true,
    });
    expect(await readFile(claude, 'utf8')).toBe(before);
    expect(await readFile(codex, 'utf8')).toBe(changed);
  });

  it('writes through a symlinked instruction file', async () => {
    const claude = await seedOld();
    const real = join(home, 'dotfiles-claude.md');
    await writeFile(real, await readFile(claude, 'utf8'));
    await rm(claude);
    await symlink(real, claude);
    await syncGlobalInstructions({ providers: providers('claude-code'), userRequested: true });
    expect((await lstat(claude)).isSymbolicLink()).toBe(true);
    expect(await readFile(real, 'utf8')).toContain(link);
  });

  it('lists the files in the OpenCode config, keeps its comments, and drops the embedded copy', async () => {
    await installHub('2.46.0', OLD_RULE);
    const agents = join(home, '.config', 'opencode', 'AGENTS.md');
    const config = join(home, '.config', 'opencode', 'opencode.jsonc');
    await mkdir(join(home, '.config', 'opencode'), { recursive: true });
    await writeFile(agents, `${await oldBlock()}\n`);
    await writeFile(config, '{\n  // mine\n  "instructions": ["docs/*.md"]\n}\n');
    const targets = providers('opencode');
    await syncGlobalInstructions({ providers: targets, userRequested: true });
    expect(existsSync(agents)).toBe(false);
    const after = await readFile(config, 'utf8');
    expect(after).toContain('// mine');
    expect(after).toMatch(
      /"docs\/\*\.md",\s*"~\/\.agents\/AGENTS\.md",\s*"~\/\.cleo\/templates\/CLEO-INJECTION\.md"/,
    );
    expect((await checkGlobalInstructionStaleness({ providers: targets })).files[0]?.state).toBe(
      'current',
    );
  });

  it('gives Kimi, which reads the hub itself, only the protocol, at ~/.kimi-code', async () => {
    await installHub('2.75.0', NEW_RULE);
    const result = await syncGlobalInstructions({ providers: providers('kimi'), userRequested: true });
    expect(result.files[0]?.path).toBe(join(home, '.kimi-code', 'AGENTS.md'));
    const content = await readFile(join(home, '.kimi-code', 'AGENTS.md'), 'utf8');
    expect(content).toContain('Version: 2.75.0');
    expect(content).not.toContain('# Owner rule');
  });
});
