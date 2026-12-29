/**
 * One governed path for heavy work on every agent surface (T13134).
 *
 * P0 snapshot 2 (2026-10-03) showed agents improvising: private wrapper
 * queues, wrappers nested inside `cleo run` (deadlock, T13133), explicit
 * `NODE_OPTIONS=--max-old-space-size=8192` overrides, and whole-suite runs as
 * evidence. Every surface an agent reads now carries the same recipe:
 *
 *   1. `CLEO-INJECTION.md`, injected into every session (Rules);
 *   2. the `ct-orchestrator` skill (Evidence-Based Completion); the `ct-cleo`
 *      skill sends its reader to surface 1 instead of repeating it (T16547);
 *   3. the spawn prompt at every tier (Quality Gates), whose commands
 *      gate 23 checks.
 *
 * The markers are short, stable phrases: wording can be tightened, but
 * deleting the recipe from one surface fails here.
 *
 * @task T13134
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Task } from '@cleocode/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildSpawnPrompt,
  GOVERNED_HEAVY_WORK_LINE,
  type SpawnTier,
  SUPERVISED_SERVER_LINE,
} from '../spawn-prompt.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE = resolve(HERE, '..', '..', '..');
const INJECTION = readFileSync(resolve(CORE, 'templates', 'CLEO-INJECTION.md'), 'utf-8');
const skill = (name: string) =>
  readFileSync(resolve(CORE, '..', 'skills', 'skills', name, 'SKILL.md'), 'utf-8');
const CT_CLEO = skill('ct-cleo');
const CT_ORCHESTRATOR = skill('ct-orchestrator');
const CT_TASK_EXECUTOR = skill('ct-task-executor');

/** What every surface must say (case-insensitive substrings). */
const MARKERS: readonly string[] = [
  'cleo run --wait --class <test|build|full-build> --',
  'exit 75',
  'never wrap `cleo run`',
  '`cleo verify`',
  'NODE_OPTIONS',
  '--maxWorkers',
];

const TASK: Task = {
  id: 'T9000',
  title: 'Example task for spawn prompt tests',
  description: 'A task used to validate the governed heavy-work recipe.',
  status: 'pending',
  priority: 'high',
  type: 'task',
  size: 'medium',
  acceptance: ['AC1: verify first criterion'],
  createdAt: '2026-04-17T00:00:00Z',
};

function prompt(protocol: string, tier: SpawnTier): string {
  return buildSpawnPrompt({
    task: TASK,
    protocol,
    tier,
    projectRoot: '/tmp/spawn-prompt-governed-heavy',
  }).prompt;
}

function missing(text: string): string[] {
  const lower = text.toLowerCase();
  return MARKERS.filter((m) => !lower.includes(m.toLowerCase()));
}

describe('the governed heavy-work recipe reaches every agent surface (T13134)', () => {
  it('CLEO-INJECTION.md carries it', () => {
    expect(missing(INJECTION)).toEqual([]);
    expect(INJECTION).toMatch(/`tool:test-affected` or `ci:<pr>`, never a whole suite/);
  });

  it('ct-orchestrator carries it and ct-cleo sends its reader to the text that does', () => {
    expect(CT_CLEO).toMatch(
      /CLEO-INJECTION\.md`, already loaded in your session\. If it is not, read it first/,
    );
    expect(missing(CT_ORCHESTRATOR)).toEqual([]);
  });

  it.each([
    ['implementation', 0],
    ['implementation', 1],
    ['implementation', 2],
    ['testing', 1],
    ['validation', 1],
  ] as const)('the %s spawn prompt at tier %s carries it', (protocol, tier) => {
    const p = prompt(protocol, tier);
    expect(missing(p)).toEqual([]);
    expect(p).toContain(GOVERNED_HEAVY_WORK_LINE);
    // T15059: long-lived servers start only supervised.
    expect(p).toContain(SUPERVISED_SERVER_LINE);
  });

  it('ct-task-executor and ct-orchestrator tell workers to start servers only supervised (T15059)', () => {
    expect(SUPERVISED_SERVER_LINE).toContain('cleo run --class server --');
    expect(CT_TASK_EXECUTOR).toContain('only with `cleo run --class server -- <command>`');
    expect(CT_ORCHESTRATOR).toContain('only with `cleo run --class server -- <cmd>`');
  });

  it('names the remote runner only when the project declares one (T16289)', () => {
    const root = mkdtempSync(join(tmpdir(), 'governed-heavy-'));
    try {
      mkdirSync(join(root, '.cleo'), { recursive: true });
      writeFileSync(
        join(root, '.cleo', 'project-context.json'),
        JSON.stringify({ schemaVersion: '1.0.0', testing: { remoteCommand: 'tools/remote' } }),
      );
      const p = buildSpawnPrompt({
        task: TASK,
        protocol: 'implementation',
        tier: 1,
        projectRoot: root,
      }).prompt;
      expect(p).toContain('remote runner first: `tools/remote`');
      expect(prompt('implementation', 1)).not.toContain('remote runner first');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the spawn prompt runs the project's own build through cleo run (T14303)", () => {
    const root = mkdtempSync(join(tmpdir(), 'governed-heavy-'));
    try {
      mkdirSync(join(root, '.cleo'), { recursive: true });
      writeFileSync(
        join(root, '.cleo', 'project-context.json'),
        JSON.stringify({ schemaVersion: '1.0.0', build: { command: 'make build' } }),
      );
      const p = buildSpawnPrompt({
        task: TASK,
        protocol: 'implementation',
        tier: 1,
        projectRoot: root,
      }).prompt;
      expect(p).toContain('cleo run --wait --class full-build -- make build');
      expect(p).not.toMatch(/^make build\b/m);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
