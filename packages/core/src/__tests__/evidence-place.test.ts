/**
 * One place for evidence (T16581): the folder of a task, what may take it along,
 * the doctor line, and the texts that send an agent there.
 *
 * @task T16581
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AGENT_SCRATCH_RULE } from '../orchestration/lean-change.js';
import { EVIDENCE_FOLDER, evidenceDir, sweepScratch } from '../paths.js';
import { GLOBAL_HOME_RULES, scanSection } from '../store/portable-bundle-scan.js';
import { evidenceSizeHealthCheck } from '../system/store-size-check.js';

const PROJECT_ID = '0f8b6c1e-6f0a-4a55-9d0b-5d7f6a1c2b3d';
let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cleo-evidence-home-'));
  root = mkdtempSync(join(tmpdir(), 'cleo-evidence-project-'));
  vi.stubEnv('CLEO_HOME', home);
  mkdirSync(join(root, '.cleo'));
  writeFileSync(
    join(root, '.cleo', 'project.json'),
    JSON.stringify({ schemaVersion: 1, id: PROJECT_ID, name: 'x' }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

it('gives each task one private folder, the same on every call', () => {
  const dir = evidenceDir(root, 'T7');
  expect(dir).toBe(join(home, EVIDENCE_FOLDER, PROJECT_ID, 'T7'));
  writeFileSync(join(dir, 'screen.png'), 'x');
  expect(evidenceDir(root, 'T7')).toBe(dir);
  expect(existsSync(join(dir, 'screen.png'))).toBe(true);
  if (process.platform !== 'win32') expect(statSync(dir).mode & 0o077).toBe(0);
  expect(() => evidenceDir(root, '../T7')).toThrow('Not a task id');
});

it('stays out of a snapshot and a bundle, and a scratch sweep leaves it alone', () => {
  const file = join(evidenceDir(root, 'T7'), 'screen.png');
  writeFileSync(file, 'x');
  writeFileSync(join(home, 'config.json'), '{}');
  // The vault snapshot and the portable bundle take what this scan returns.
  const scan = scanSection(home, GLOBAL_HOME_RULES);
  const taken = [...scan.files, ...scan.sqlite, ...scan.secrets.map((secret) => secret.relPath)];
  expect(taken).toContain('config.json');
  expect(taken.filter((path) => path.startsWith(EVIDENCE_FOLDER))).toEqual([]);

  sweepScratch({ now: Date.now() + 365 * 24 * 60 * 60 * 1000 });
  expect(existsSync(file)).toBe(true);
});

it('has a size in cleo doctor, largest task first, and no line without evidence', () => {
  expect(evidenceSizeHealthCheck(home)).toBeNull();
  writeFileSync(join(evidenceDir(root, 'T7'), 'a'), Buffer.alloc(10));
  writeFileSync(join(evidenceDir(root, 'T8'), 'b'), Buffer.alloc(2048));
  expect(evidenceSizeHealthCheck(home)).toMatchObject({
    name: 'evidence_size',
    status: 'pass',
    details: { tasks: 2, bytes: 2058, largest: [{ bytes: 2048 }, { bytes: 10 }] },
  });
});

it('no brief, skill or always-loaded text sends an agent to a folder or a state file of its own', () => {
  const repo = resolve(import.meta.dirname, '../../../..');
  const texts = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return texts(path);
      return /\.(?:md|cant)$/.test(entry.name) ? [path] : [];
    });
  // "an output file" names no place either: findings go on the task.
  const own =
    /durable folder|\bwrit(?:e|ten)\b[^.|\n]{0,60}(?:\boutput file\b|OUTPUT_PATH|\.cleo\/agent-outputs)|\boutput files? (?:written|before|follow)|findings go to output files|\bin output file\b|\boutput files?\b[^\n]{0,20}(?:test -f|\+ (?:pipeline_)?manifest|directly)|(?:read|passes?)[^.|\n]{0,30}\.cleo\/agent-outputs|(?:write|create|leave|put|save)[^.|\n]{0,40}\b(?:hand-?off file|state file|HANDOFF\.md|RESUME\.md)/i;
  const shipped = [
    ...texts(join(repo, 'packages/skills/skills')),
    ...texts(join(repo, 'packages/core/templates')),
    ...texts(join(repo, 'packages/core/src/validation/protocols')),
    ...texts(join(repo, 'packages/agents')).filter((path) => !/agents.meta./.test(path)),
  ].map((path) => ({ path, text: readFileSync(path, 'utf8') }));
  expect(shipped.length).toBeGreaterThan(20);
  expect(shipped.filter(({ text }) => own.test(text)).map(({ path }) => path)).toEqual([]);
  expect(AGENT_SCRATCH_RULE).not.toMatch(own);

  expect(AGENT_SCRATCH_RULE).toMatch(/no secrets, no customer data/i);
  expect(AGENT_SCRATCH_RULE).toMatch(/synced/);

  const always = shipped.find(({ path }) => path.endsWith('CLEO-INJECTION.md'));
  const briefing = shipped.filter(({ path }) => /ct-(?:lead|orchestrator).SKILL\.md$/.test(path));
  expect(briefing).toHaveLength(2);
  for (const text of [AGENT_SCRATCH_RULE, always?.text, ...briefing.map(({ text }) => text)]) {
    expect(text).toContain('cleo docs add');
    expect(text).toMatch(/cleo save(?: "|`)/);
    expect(text).toContain('cleo save --evidence');
    // One rule for private texts: never into docs, which are synced.
    expect(text).toMatch(/synced/);
    expect(text).toMatch(/private/i);
  }
});
