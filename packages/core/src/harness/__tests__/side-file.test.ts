/**
 * The rule for files an agent keeps beside CLEO: what is refused, what is only
 * counted, and what is never touched (T16578, T16621).
 */

import { describe, expect, it } from 'vitest';
import { classifySideFile, isSecretFile, sideFileKind } from '../side-file.js';

const ENV = { HOME: '/home/a' };
const SENTENCE = 'the third run failed because the lease of the other lead was still alive';

/** A new file; relative paths lie in the repository `/repo`. */
const verdict = (
  file: string,
  more: {
    tracked?: boolean;
    named?: boolean;
    generated?: boolean;
    text?: string;
    env?: Record<string, string>;
  } = {},
) => {
  const inRepo = !file.startsWith('/');
  const { env, ...rest } = more;
  return classifySideFile(
    {
      path: inRepo ? `/repo/${file}` : file,
      repo: inRepo ? '/repo' : null,
      tracked: false,
      named: false,
      ...rest,
    },
    { ...ENV, ...env },
  );
};

describe('classifySideFile', () => {
  it.each([
    ['RESUME.md', 'resume'],
    ['/tmp/scratch/RESUME.md', 'resume'],
    ['team-resume-points.md', 'resume'],
    ['LEAD-HANDOVER-2026-12-29.md', 'handoff'],
    ['/tmp/scratch/receipts.txt', 'receipt'],
    ['T1566-plan.md', 'plan'],
    ['project-state.html', 'state'],
    ['progress.md', 'status'],
    ['next-steps.md', 'todo'],
    ['TODO', 'todo'],
  ])('refuses %s as a %s file', (file, kind) => {
    expect(verdict(file)).toEqual({ action: 'refuse', reason: 'tracking-name', kind });
  });

  it.each([
    ['/tmp/scratch/checkout-reproof-e102d976.md', 'unclear'],
    ['/tmp/scratch/findings.md', 'unclear'],
    ['notes.md', 'unclear'],
    ['.cleo/agent-outputs/NEXT-SESSION-HANDOFF.md', 'unclear'],
    // A name that tells, in a place or form where it can be the product.
    ['docs/project-plan.md', 'tracking-name'],
    ['resume.md', 'tracking-name'],
    ['status.json', 'tracking-name'],
  ])('only counts %s', (file, reason) => {
    expect(verdict(file)).toMatchObject({ action: 'count', reason });
  });

  it('counts a tracked tracking file instead of blocking its edits', () => {
    expect(verdict('TODO.md', { tracked: true })).toMatchObject({ action: 'count', kind: 'todo' });
  });

  it.each([
    ['src/index.ts', 'not-text'],
    ['bin/status', 'not-text'],
    ['packages/x/README.md', 'product'],
    ['CLAUDE.md', 'product'],
    ['docs/guide/install.md', 'product'],
    ['docs/api/status.md', 'product'],
    ['tests/fixtures/todo.txt', 'product'],
    ['.changeset/plan.md', 'managed'],
    ['node_modules/pkg/TODO.md', 'managed'],
  ])('lets %s pass (%s)', (file, reason) => {
    expect(verdict(file)).toEqual({ action: 'pass', reason, kind: null });
  });

  it('lets a file pass that git tracks or the person named', () => {
    expect(verdict('notes.md', { tracked: true }).reason).toBe('tracked');
    expect(verdict('RESUME.md', { named: true }).reason).toBe('named-by-person');
  });

  it('never refuses the output of a program', () => {
    expect(verdict('/tmp/out.txt', { generated: true }).reason).toBe('data');
    expect(verdict('/tmp/status.txt', { generated: true }).action).toBe('count');
  });

  it('tells prose from data in JSON and YAML', () => {
    const file = '/tmp/scratch/run-7.json';
    expect(verdict(file, { text: '{"runs":[1,2,3],"name":"a b c"}' }).reason).toBe('data');
    expect(verdict(file, { text: JSON.stringify({ why: SENTENCE }) }).action).toBe('count');
    expect(verdict('/tmp/scratch/run.yml', { text: `why: ${SENTENCE}\n` }).action).toBe('count');
    // Without the text nobody can tell, so nothing is claimed.
    expect(verdict(file).reason).toBe('data');
  });

  it.each([
    '/home/a/.claude/plans/calm-river.md',
    '/home/a/.claude/projects/-repo/memory/MEMORY.md',
    '/home/a/.codex/memories/notes.md',
    '/home/a/.kimi/plans/plan.md',
    '.opencode/plans/plan.md',
  ])('mirrors %s, which the harness demands', (file) => {
    expect(verdict(file)).toMatchObject({ action: 'mirror', reason: 'harness' });
  });

  it('follows the folder a harness was given', () => {
    const env = { CLAUDE_CONFIG_DIR: '/profiles/one' };
    expect(verdict('/profiles/one/plans/x.md', { env }).action).toBe('mirror');
    expect(verdict('/profiles/two/plans/x.md', { env }).action).toBe('count');
  });

  it.each([
    '.env',
    '.env.production',
    'server.pem',
    'aws-credentials.json',
    'secrets.yml',
    'token.txt',
    '/home/a/.ssh/plan.md',
    '/home/a/.claude/projects/-repo/memory/passwords.md',
  ])('never touches %s', (file) => {
    expect(isSecretFile(file.startsWith('/') ? file : `/repo/${file}`)).toBe(true);
    expect(verdict(file, { text: SENTENCE })).toEqual({
      action: 'pass',
      reason: 'secret',
      kind: null,
    });
  });
});

describe('sideFileKind', () => {
  it('does not count folders above the root', () => {
    expect(sideFileKind('/x/node_modules/app/TODO.md', '/x/node_modules/app')).toBe('todo');
  });
});
