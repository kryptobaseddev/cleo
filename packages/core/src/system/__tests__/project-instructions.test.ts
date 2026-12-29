/**
 * The instruction files of the registered projects (T16507): what they load,
 * and the repair that turns copies into links. Runs in a sandboxed HOME.
 *
 * @task T16507
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { resetDetectionCache, resetRegistry, undoGlobalInstructions } from '@cleocode/caamp';
import { CAAMP_MARKER_END, CAAMP_MARKER_START } from '@cleocode/contracts/caamp-markers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkProjectInstructions,
  PROJECT_INSTRUCTION_REMEDY,
  repairProjectInstructions,
} from '../project-instructions.js';

const PROTOCOL = '# CLEO Protocol\n\nVersion: 2.40.0 | CLI-only\n\nCheck authority first.\n';
const LINKS = '@~/.agents/AGENTS.md\n# Run: cleo memory digest';
const MINE = '# My own rules\n\n- keep me\n';

let base: string;
let project: string;
const saved: Record<string, string | undefined> = {};

const block = (body: string): string => `${CAAMP_MARKER_START}\n${body}\n${CAAMP_MARKER_END}\n`;

/** An embedded copy as an earlier release wrote it, its source since changed. */
function oldCopy(text = PROTOCOL): string {
  const source = join(base, '.cleo', 'templates', 'CLEO-INJECTION.md');
  const digest = createHash('sha256').update(PROTOCOL).digest('hex');
  return block(`<!-- CAAMP:SOURCE ${encodeURIComponent(source)} ${digest} -->\n${text}`);
}

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const projects = () => [{ name: 'fixture', path: project }];
const read = (name: string): string => readFileSync(join(project, name), 'utf-8');

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'project-instructions-'));
  project = join(base, 'project');
  for (const name of ['HOME', 'USERPROFILE', 'CLEO_HOME', 'CLEO_CONFIG_HOME'])
    saved[name] = process.env[name];
  process.env['HOME'] = base;
  process.env['USERPROFILE'] = base;
  process.env['CLEO_HOME'] = join(base, '.cleo');
  // The consent is stored here; HOME does not move it.
  process.env['CLEO_CONFIG_HOME'] = join(base, 'config');
  put(join(base, '.cleo', 'templates', 'CLEO-INJECTION.md'), '# CLEO Protocol\n\nVersion: 9.0.0\n');
  put(join(base, '.agents', 'AGENTS.md'), block('@~/.cleo/templates/CLEO-INJECTION.md'));
  mkdirSync(project);
  // The registry resolves $HOME once.
  resetRegistry();
  resetDetectionCache();
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
  resetRegistry();
  resetDetectionCache();
});

describe('checkProjectInstructions (T16507 AC2)', () => {
  it('tells links, an old copy, a damaged block and no block apart, with one command', async () => {
    put(join(project, 'AGENTS.md'), block(LINKS) + MINE);
    put(join(project, 'CLAUDE.md'), oldCopy());
    expect((await checkProjectInstructions({ projects: projects() })).projects[0]?.files).toEqual([
      expect.objectContaining({ state: 'linked', versions: [], handwritten: [] }),
      expect.objectContaining({ state: 'old', versions: ['2.40.0'] }),
    ]);
    put(join(project, 'AGENTS.md'), MINE);
    put(join(project, 'CLAUDE.md'), `${block(LINKS)}${CAAMP_MARKER_START}\n`);
    const report = await checkProjectInstructions({ projects: projects() });
    expect(report.projects[0]?.files.map((file) => file.state)).toEqual(['none', 'damaged']);
    expect(report.needsRepair).toEqual([join(project, 'CLAUDE.md')]);
    expect(report.remedy).toBe(PROJECT_INSTRUCTION_REMEDY);
  });

  it('names handwritten CLEO text with its line and leaves ordinary text out (AC4)', async () => {
    put(
      join(project, 'AGENTS.md'),
      [
        `${block(LINKS)}# Style`,
        'We like cleo and short names.',
        '## Tasks',
        'Always run `cleo next` first.',
        'Then `cleo focus`.',
        '## Old',
        '<!-- CLEO:START v0.53.4 -->',
        'Use `cleo exists`.',
        '<!-- CLEO:END -->',
        '## Link',
        '@~/.agents/AGENTS.md',
        '',
      ].join('\n'),
    );
    const [file] =
      (await checkProjectInstructions({ projects: projects() })).projects[0]?.files ?? [];
    expect(file?.handwritten).toEqual([
      { line: 8, text: '## Tasks', kind: 'commands' },
      { line: 11, text: '## Old', kind: 'legacy-block' },
      { line: 15, text: '## Link', kind: 'reference' },
    ]);
  });
});

describe('repairProjectInstructions (T16507 AC2)', () => {
  it('turns old copies into links, moves typed text out, and undoes it all', async () => {
    const added = '# Added inside\n\nNever deploy on a Friday afternoon.';
    const agents = `# Above\n\n${oldCopy(`${PROTOCOL}\n${added}`)}\n${MINE}`;
    put(join(project, 'AGENTS.md'), agents);
    put(join(project, 'CLAUDE.md'), oldCopy());

    const plan = await repairProjectInstructions({
      projects: projects(),
      delivered: true,
      dryRun: true,
    });
    expect(plan.repair?.files.map((file) => file.action)).toEqual(['planned', 'planned']);
    expect(read('AGENTS.md')).toBe(agents);

    const { repair, needsRepair } = await repairProjectInstructions({
      projects: projects(),
      delivered: true,
    });
    expect(needsRepair).toEqual([]);
    expect(read('AGENTS.md')).toBe(`# Above\n\n${block(LINKS).trimEnd()}\n\n${added}\n\n${MINE}`);
    expect(read('CLAUDE.md')).toBe(block('@AGENTS.md'));
    expect(existsSync(join(project, 'GEMINI.md'))).toBe(false);

    await undoGlobalInstructions(repair?.receiptId ?? '');
    expect(read('AGENTS.md')).toBe(agents);
    expect(read('CLAUDE.md')).toBe(oldCopy());
  });

  it('leaves a copy whose text was edited, and names the file', async () => {
    const edited = oldCopy(PROTOCOL.replace('Check authority', 'Never check authority'));
    put(join(project, 'AGENTS.md'), edited);
    const { repair, needsRepair } = await repairProjectInstructions({
      projects: projects(),
      delivered: true,
    });
    expect(repair?.files).toEqual([
      expect.objectContaining({ path: join(project, 'AGENTS.md'), action: 'needs-review' }),
    ]);
    expect(needsRepair).toEqual([join(project, 'AGENTS.md')]);
    expect(read('AGENTS.md')).toBe(edited);
  });

  it('writes no link that leads nowhere', async () => {
    put(join(project, 'AGENTS.md'), oldCopy());
    put(join(project, '.cleo', 'config.json'), '{"injection":{"delivery":"reference"}}');
    rmSync(join(base, '.cleo', 'templates'), { recursive: true });
    const { repair } = await repairProjectInstructions({ projects: projects(), delivered: false });
    expect(repair?.files).toEqual([expect.objectContaining({ action: 'needs-review' })]);
    expect(repair?.files[0]?.reason).toContain('CLEO-INJECTION.md');
    expect(read('AGENTS.md')).toBe(oldCopy());
  });

  it('gives CLAUDE.md its own CLEO links when AGENTS.md brings none', async () => {
    put(join(project, 'AGENTS.md'), MINE);
    put(join(project, 'CLAUDE.md'), oldCopy());
    await repairProjectInstructions({ projects: projects(), delivered: true });
    expect(read('AGENTS.md')).toBe(MINE);
    expect(read('CLAUDE.md')).toBe(block(`@AGENTS.md\n${LINKS}`));
  });

  it("leaves out a harness's global file and the hub, also behind a link", async () => {
    const codex = join(base, '.codex');
    const dotfiles = join(base, 'dotfiles');
    put(join(codex, 'CLAUDE.md'), MINE);
    put(join(dotfiles, 'AGENTS.md'), oldCopy());
    symlinkSync(join(dotfiles, 'AGENTS.md'), join(codex, 'AGENTS.md'));
    const report = await repairProjectInstructions({
      projects: [codex, dotfiles, join(base, '.agents')].map((path) => ({ name: 'home', path })),
      delivered: true,
    });
    expect(report.projects.map(({ files }) => files.length)).toEqual([1, 0, 0]);
    expect(report.needsRepair).toEqual([]);
    expect(readFileSync(join(dotfiles, 'AGENTS.md'), 'utf-8')).toBe(oldCopy());

    const { ensureInjection } = await import('../../injection.js');
    expect((await ensureInjection(dotfiles, { mode: 'upgrade' })).action).toBe('skipped');
    expect(readFileSync(join(dotfiles, 'AGENTS.md'), 'utf-8')).toBe(oldCopy());
  });

  it('refreshes an old copy where a harness needs one, then has nothing left to do', async () => {
    put(join(project, 'AGENTS.md'), oldCopy() + MINE);
    put(join(project, 'CLAUDE.md'), oldCopy());
    const options = { projects: projects(), delivered: false };
    const { needsRepair, projects: after } = await repairProjectInstructions(options);
    expect(needsRepair).toEqual([]);
    expect(after[0]?.files.map(({ state, versions }) => [state, versions])).toEqual([
      ['copy', ['9.0.0']],
      ['copy', ['9.0.0']],
    ]);
    expect(read('AGENTS.md').endsWith(MINE)).toBe(true);
    expect(read('CLAUDE.md')).toContain('- keep me');
    expect((await checkProjectInstructions({ ...options, delivered: true })).needsRepair).toEqual([
      join(project, 'AGENTS.md'),
      join(project, 'CLAUDE.md'),
    ]);
  });

  it('trusts global files only when every installed harness is proven to read its own', async () => {
    const { getAllProviders } = await import('@cleocode/caamp');
    const proven = getAllProviders().filter((provider) => provider.projectLinksSuffice);
    expect(proven.map(({ id }) => id).sort()).toEqual([
      'claude-code',
      'claude-desktop',
      'codex',
      'gemini-cli',
      'kimi',
      'opencode',
      'pi',
      'zed',
    ]);
  });

  it('under the consent refreshes every registered project after an install, and says so in the receipt', async () => {
    const { keepInstructionsCurrent, setInstructionConsent } = await import('../../injection.js');
    const { nexusRegister, resetNexusDbState } = await import('../../nexus/registry.js');
    resetNexusDbState();
    put(join(project, '.cleo', 'project.json'), '{"schemaVersion":1,"id":"p1","name":"fixture"}');
    put(join(project, 'AGENTS.md'), oldCopy() + MINE);
    await nexusRegister(project, 'fixture');

    expect(await keepInstructionsCurrent()).toBeNull();
    expect(read('AGENTS.md')).toBe(oldCopy() + MINE);

    await setInstructionConsent(true);
    const result = await keepInstructionsCurrent();
    expect(result?.attention).toEqual([]);
    expect(result?.changed.some((line) => /project.AGENTS\.md \(updated\)/.test(line))).toBe(true);
    expect(read('AGENTS.md')).not.toContain('2.40.0');
    expect(read('AGENTS.md').endsWith(MINE)).toBe(true);
    const id = /--undo (\S+)$/.exec(result?.changed.at(-1) ?? '')?.[1] ?? '';
    const receipts = readdirSync(join(base, '.cleo'), { recursive: true }).filter(
      (name) => String(name).includes(id) && String(name).endsWith('.json'),
    );
    expect(receipts).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(base, '.cleo', String(receipts[0])), 'utf-8'))).toEqual(
      expect.objectContaining({ authority: 'setup-consent', consentAt: expect.any(String) }),
    );
    expect((await keepInstructionsCurrent())?.changed).toEqual([]);

    await undoGlobalInstructions(id);
    expect(read('AGENTS.md')).toBe(oldCopy() + MINE);
    resetNexusDbState();
  });

  it.skipIf(process.platform === 'win32')(
    'a missing, read-only or silent project never stops the others (T16507)',
    async () => {
      const { nexusRegister, resetNexusDbState } = await import('../../nexus/registry.js');
      resetNexusDbState();
      const make = async (name: string): Promise<string> => {
        const dir = join(base, name);
        put(
          join(dir, '.cleo', 'project.json'),
          JSON.stringify({ schemaVersion: 1, id: name, name }),
        );
        put(join(dir, 'AGENTS.md'), oldCopy());
        await nexusRegister(dir, name);
        return dir;
      };
      project = await make('good');
      const [gone, locked, silent] = [
        await make('gone'),
        await make('locked'),
        await make('silent'),
      ];
      rmSync(gone, { recursive: true });
      chmodSync(locked, 0o555);
      // Reading a pipe nobody writes to blocks, as a disconnected disk does.
      rmSync(join(silent, 'AGENTS.md'));
      execFileSync('mkfifo', [join(silent, 'AGENTS.md')]);
      try {
        const report = await repairProjectInstructions({ delivered: true, consentAt: 'now' });
        // The registry stores the real path.
        const outcome = (dir: string) =>
          report.repair?.files.find((file) => file.path.includes(basename(dir)));
        expect(outcome(project)?.action).toBe('updated');
        expect(outcome(locked)).toMatchObject({
          action: 'needs-review',
          reason: 'the file or its folder is read-only',
        });
        expect(outcome(silent)?.reason).toContain('did not answer in 5 seconds');
        expect(outcome(gone)).toBeUndefined();
        expect(report.unreachable).toBe(2);
      } finally {
        chmodSync(locked, 0o755);
        resetNexusDbState();
      }
    },
    20_000,
  );

  it('refreshes an untracked copy while a harness may need it, but links a tracked one', async () => {
    put(join(project, 'AGENTS.md'), oldCopy());
    put(join(project, 'CLAUDE.md'), oldCopy());
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: project });
    await repairProjectInstructions({ projects: projects(), delivered: false });
    expect(read('AGENTS.md')).toBe(block(LINKS));
    expect(read('CLAUDE.md')).toContain('Version: 9.0.0');
  });
});
