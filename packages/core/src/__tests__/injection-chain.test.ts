/**
 * E2E test: injection chain validation after init.
 *
 * Verifies the new AGENTS.md hub injection architecture:
 * 1. Provider files (CLAUDE.md, GEMINI.md) reference @AGENTS.md
 * 2. Project AGENTS.md embeds resolved global guidance
 * 3. Global ~/.agents/AGENTS.md references @~/.cleo/templates/CLEO-INJECTION.md
 * 4. No references to @.cleo/templates/AGENT-INJECTION.md anywhere
 * 5. No CLEO:START markers anywhere (CAAMP uses CAAMP:START/END)
 *
 * Since CAAMP functions depend on actual provider installations,
 * they are mocked via vi.mock to isolate the init logic.
 *
 * @task T4694
 * @epic T4663
 */

import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock @cleocode/caamp to avoid requiring actual provider installations
vi.mock('@cleocode/caamp', () => {
  const providers = [
    {
      id: 'claude',
      name: 'Claude Code',
      instructionFile: 'CLAUDE.md',
      pathProject: '',
      instructFile: 'CLAUDE.md',
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      instructionFile: 'GEMINI.md',
      pathProject: '',
      instructFile: 'GEMINI.md',
    },
  ];

  return {
    // T13257: ensureInjection checks for a $HOME project first.
    isHomeProject: vi.fn(() => false),
    getAllProviders: vi.fn(() => []),
    resolveInstructionDelivery: vi.fn(async (content: string) => ({
      content: content.replace(/^@.*$/gm, '# CLEO Protocol — resolved fixture'),
      sources: [],
      findings: [],
      liveEvaluation: 'unverified',
    })),
    getInstalledProviders: vi.fn(() => providers),
    // injectAll writes @AGENTS.md into provider instruction files
    injectAll: vi.fn(
      async (_providers: unknown[], projectRoot: string, _scope: string, content: string) => {
        const { writeFile: wf } = await import('node:fs/promises');
        const { join: pjoin } = await import('node:path');
        const { existsSync: exists, readFileSync } = await import('node:fs');
        const results = new Map<string, string>();

        for (const p of providers) {
          const filePath = pjoin(projectRoot, p.instructionFile);
          let existing = '';
          if (exists(filePath)) {
            existing = readFileSync(filePath, 'utf-8');
          }
          // Write CAAMP marker block with the content
          const newContent = `<!-- CAAMP:START -->\n${content}\n<!-- CAAMP:END -->\n${existing}`;
          await wf(filePath, newContent);
          results.set(filePath, 'injected');
        }
        return results;
      },
    ),
    // inject writes CLEO content into a specific file (AGENTS.md)
    // Mirrors the real `inject()`: REPLACE an existing block, prepend only when
    // there is none. The previous mock prepended unconditionally, which encoded
    // a duplication ratchet production has never had — and, because
    // `vitest.setup.ts` did not pin AGENTS_HOME until T12051, it ran against
    // the developer's real ~/.agents/AGENTS.md and drove it to 13 blocks.
    inject: vi.fn(async (filePath: string, content: string) => {
      const { writeFile: wf } = await import('node:fs/promises');
      const { existsSync: exists, readFileSync } = await import('node:fs');
      const block = `<!-- CAAMP:START -->\n${content}\n<!-- CAAMP:END -->`;
      const existing = exists(filePath) ? readFileSync(filePath, 'utf-8') : '';
      const pattern = /<!-- CAAMP:START -->[\s\S]*?<!-- CAAMP:END -->/;

      if (pattern.test(existing)) {
        const replaced = existing.replace(pattern, () => block);
        if (replaced === existing) return 'intact';
        await wf(filePath, replaced);
        return 'injected';
      }

      await wf(filePath, existing.length > 0 ? `${block}\n${existing}` : `${block}\n`);
      return 'injected';
    }),
    // buildInjectionContent returns the content string passed to injectAll
    buildInjectionContent: vi.fn(({ references }: { references: string[] }) =>
      references.join('\n'),
    ),
    installMcpServerToAll: vi.fn(async () => []),
    installSkill: vi.fn(async () => ({ success: true })),
    installResolvedSkill: vi.fn(async () => ({ success: true })),
    parseSkillFile: vi.fn(async () => null),
    discoverSkill: vi.fn(async () => null),
    discoverSkills: vi.fn(async () => []),
    installBatchWithRollback: vi.fn(async () => ({
      success: true,
      results: [],
      rolledBack: false,
    })),
    configureProviderGlobalAndProject: vi.fn(async () => ({
      global: { success: true },
      project: { success: true },
    })),
  };
});

// Mock nexus to avoid side effects
vi.mock('../nexus/registry.js', () => ({
  nexusInit: vi.fn(async () => {}),
  nexusRegister: vi.fn(async () => {}),
}));

import { initProject } from '../init.js';

describe('E2E: injection chain validation (T4694)', () => {
  let testDir: string;
  let origCwd: string;
  let origCleoDir: string | undefined;
  let origCleoHome: string | undefined;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'cleo-injection-chain-'));
    origCwd = process.cwd();
    origCleoDir = process.env['CLEO_DIR'];
    origCleoHome = process.env['CLEO_HOME'];
    process.chdir(testDir);
    process.env['CLEO_DIR'] = join(testDir, '.cleo');
    // Use a temp CLEO_HOME so we don't write to real ~/.cleo
    process.env['CLEO_HOME'] = join(testDir, '.cleo-home');
  });

  afterEach(async () => {
    process.chdir(origCwd);
    if (origCleoDir !== undefined) {
      process.env['CLEO_DIR'] = origCleoDir;
    } else {
      delete process.env['CLEO_DIR'];
    }
    if (origCleoHome !== undefined) {
      process.env['CLEO_HOME'] = origCleoHome;
    } else {
      delete process.env['CLEO_HOME'];
    }
    try {
      const { closeAllDatabases } = await import('../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* ignore */
    }
    // initProject opens conduit.db in addition to tasks/brain/nexus.
    // closeAllDatabases() now covers conduit, but we also call it here
    // explicitly for belt-and-suspenders. On Windows the WAL sidecar files
    // stay OS-locked after close() for a brief window; maxRetries: 5 +
    // retryDelay: 500 gives up to 2.5 s for the lock to clear (T9182).
    try {
      const { closeConduitDb } = await import('../store/conduit-sqlite.js');
      closeConduitDb();
    } catch {
      /* ignore */
    }
    await rm(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });

  it('initProject creates provider files with self-contained protocol', async () => {
    await initProject({ name: 'chain-test' });

    // CLAUDE.md should exist and reference @AGENTS.md
    const claudePath = join(testDir, 'CLAUDE.md');
    expect(existsSync(claudePath)).toBe(true);
    const claudeContent = await readFile(claudePath, 'utf-8');
    expect(claudeContent).toContain('# CLEO Protocol');

    // GEMINI.md should exist and reference @AGENTS.md
    const geminiPath = join(testDir, 'GEMINI.md');
    expect(existsSync(geminiPath)).toBe(true);
    const geminiContent = await readFile(geminiPath, 'utf-8');
    expect(geminiContent).toContain('# CLEO Protocol');
  });

  it('AGENTS.md embeds resolved global guidance', async () => {
    await initProject({ name: 'chain-test' });

    const agentsPath = join(testDir, 'AGENTS.md');
    expect(existsSync(agentsPath)).toBe(true);
    const agentsContent = await readFile(agentsPath, 'utf-8');
    expect(agentsContent).toContain('# CLEO Protocol');
  });

  it('no references to @.cleo/templates/AGENT-INJECTION.md in generated files', async () => {
    await initProject({ name: 'chain-test' });

    const filesToCheck = ['CLAUDE.md', 'GEMINI.md', 'AGENTS.md'];
    for (const file of filesToCheck) {
      const filePath = join(testDir, file);
      if (existsSync(filePath)) {
        const content = await readFile(filePath, 'utf-8');
        expect(content).not.toContain('@.cleo/templates/AGENT-INJECTION.md');
      }
    }
  });

  it('no CLEO:START markers in generated files', async () => {
    await initProject({ name: 'chain-test' });

    const filesToCheck = ['CLAUDE.md', 'GEMINI.md', 'AGENTS.md'];
    for (const file of filesToCheck) {
      const filePath = join(testDir, file);
      if (existsSync(filePath)) {
        const content = await readFile(filePath, 'utf-8');
        expect(content).not.toContain('CLEO:START');
      }
    }
  });

  it('CAAMP:START markers are used for injection blocks', async () => {
    await initProject({ name: 'chain-test' });

    // Provider files should use CAAMP markers (via CAAMP library)
    const claudePath = join(testDir, 'CLAUDE.md');
    if (existsSync(claudePath)) {
      const content = await readFile(claudePath, 'utf-8');
      expect(content).toContain('CAAMP:START');
      expect(content).toContain('CAAMP:END');
    }
  });

  it('initProject returns injection entries in created list', async () => {
    const result = await initProject({ name: 'chain-test' });
    expect(result.initialized).toBe(true);

    // Check that injection-related entries appear in created
    const createdStr = result.created.join(', ');
    expect(createdStr).toContain('injection');
    expect(createdStr).toContain('AGENTS.md');
  });

  it('injection chain resolves into self-contained provider and project files', async () => {
    await initProject({ name: 'chain-test' });

    // Verify the full chain:
    // CLAUDE.md -> @AGENTS.md (via injectAll)
    const claudeContent = await readFile(join(testDir, 'CLAUDE.md'), 'utf-8');
    expect(claudeContent).toContain('# CLEO Protocol');

    // AGENTS.md -> @~/.agents/AGENTS.md (project hub references global hub)
    const agentsContent = await readFile(join(testDir, 'AGENTS.md'), 'utf-8');
    expect(agentsContent).toContain('# CLEO Protocol');

    // Neither should reference the old AGENT-INJECTION.md pattern
    expect(claudeContent).not.toContain('AGENT-INJECTION.md');
    expect(agentsContent).not.toContain('AGENT-INJECTION.md');
  });

  it('creates AGENTS.md even when no providers detected', async () => {
    // Override the mock to return no providers
    const caamp = await import('@cleocode/caamp');
    const getInstalledProviders = caamp.getInstalledProviders as ReturnType<typeof vi.fn>;
    getInstalledProviders.mockReturnValueOnce([]);

    await initProject({ name: 'no-provider-test' });

    // AGENTS.md should still exist and reference the global hub
    const agentsPath = join(testDir, 'AGENTS.md');
    expect(existsSync(agentsPath)).toBe(true);
    const agentsContent = await readFile(agentsPath, 'utf-8');
    expect(agentsContent).toContain('# CLEO Protocol');
  });

  it('updateDocs refreshes injection without full reinit', async () => {
    // First init
    await initProject({ name: 'chain-test' });

    // Verify files exist after init
    expect(existsSync(join(testDir, 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(testDir, 'AGENTS.md'))).toBe(true);

    // Run updateDocs directly (no longer available via initProject flag — use upgrade path)
    const { updateDocs } = await import('../init.js');
    const result = await updateDocs();
    expect(result.updateDocsOnly).toBe(true);
    expect(result.initialized).toBe(true);
  });
});
