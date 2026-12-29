/**
 * The instruction files of the registered projects (T16507): what they load,
 * and the repair that turns copies into links. Runs in a sandboxed HOME.
 *
 * @task T16507
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { undoGlobalInstructions } from '@cleocode/caamp';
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
  for (const name of ['HOME', 'USERPROFILE', 'CLEO_HOME']) saved[name] = process.env[name];
  process.env['HOME'] = base;
  process.env['USERPROFILE'] = base;
  process.env['CLEO_HOME'] = join(base, '.cleo');
  put(join(base, '.cleo', 'templates', 'CLEO-INJECTION.md'), '# CLEO Protocol\n\nVersion: 9.0.0\n');
  put(join(base, '.agents', 'AGENTS.md'), block('@~/.cleo/templates/CLEO-INJECTION.md'));
  mkdirSync(project);
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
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

  it('keeps an untracked copy while a harness may need it, but links a tracked one', async () => {
    put(join(project, 'AGENTS.md'), oldCopy());
    put(join(project, 'CLAUDE.md'), oldCopy());
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: project });
    await repairProjectInstructions({ projects: projects(), delivered: false });
    expect(read('AGENTS.md')).toBe(block(LINKS));
    expect(read('CLAUDE.md')).toBe(oldCopy());
  });
});
