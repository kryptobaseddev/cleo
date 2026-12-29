/**
 * The status-file hint: which file names it is for, when it speaks and what it
 * keeps (T16511).
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { statusFileHint, statusFileKind } from '../status-file-hint.js';

const root = join('/', 'repo');

// Names agents gave their own tracking files, this repository's among them.
const STATUS_FILES: readonly (readonly [string, string])[] = [
  ['open-items.md', 'todo'],
  ['OPEN_ITEMS.md', 'todo'],
  ['TODO', 'todo'],
  ['TODO.md', 'todo'],
  ['notes/todo-list.txt', 'todo'],
  ['STATUS.md', 'status'],
  ['PROJECT_STATUS.md', 'status'],
  ['status-2026-12-29.md', 'status'],
  ['docs/project-status.md', 'status'],
  ['docs/status-2026-12-29.md', 'status'],
  ['HANDOFF', 'handoff'],
  ['waiting-on-owner.md', 'waiting'],
  ['NEXT-SESSION-HANDOFF.md', 'handoff'],
  ['SESSION-HANDOFF-2026-05-08-v2026.5.51.md', 'handoff'],
  ['T1566-HANDOFF-2026-05-01.md', 'handoff'],
  ['lead-handover.md', 'handoff'],
  ['/tmp/cache/open-items.md', 'todo'],
  ['/home/a/.cleo/worktrees/p/T1/STATUS.md', 'status'],
];

const OTHER_FILES: readonly string[] = [
  // Documentation about a status, a handoff or a todo.
  'README.md',
  'CHANGELOG.md',
  'docs/adr/ADR-068-per-worktree-handoff.md',
  'docs/adr/adr-018-unified-status-registry.md',
  'docs/reference/http-status-codes.md',
  'docs/guide/todo-app-tutorial.md',
  'docs/spec/order-status.md',
  'docs/plan/waiting-room.md',
  'packages/skills/skills/ct-orchestrator/references/orchestrator-handoffs.md',
  // Source, tests and data.
  'packages/core/src/goal/status.ts',
  'packages/core/src/sessions/handoff.ts',
  'packages/core/src/sessions/__tests__/handoff.test.ts',
  'packages/studio/src/lib/components/tasks/StatusBadge.svelte',
  'src/todos.js',
  'data/status.json',
  // Changesets, CLEO's own files, templates and slash commands.
  '.changeset/status.md',
  '.changeset/plain-note-keeps-lead-handoff.md',
  '.cleo/agent-outputs/NEXT-SESSION-HANDOFF.md',
  '/home/a/.cleo/worktrees/p/T1/.cleo/status.md',
  'node_modules/pkg/TODO.md',
  'packages/core/templates/HANDOFF-REDIRECT-STUB.md',
  '.claude/commands/handoff.md',
  '.claude/commands/project/status.md',
  '.claude/commands/team/handoff.md',
  '.claude/skills/x/references/handoff.md',
  // Scripts without an ending.
  'bin/status',
  'bin/handoff',
  'scripts/todo',
  'src/status',
  // Reference pages, examples and test data.
  'docs/status.md',
  'docs/api/status.md',
  'docs/reference/handoff.md',
  'examples/todo.md',
  'tests/fixtures/todo.txt',
  'packages/core/src/__fixtures__/open-items.md',
  // A qualifier alone says nothing.
  'notes.md',
  'project-notes.md',
  '2026-12-29.md',
];

describe('statusFileKind', () => {
  it.each(STATUS_FILES)('takes %s as a %s file', (path, kind) => {
    expect(statusFileKind(path.startsWith('/') ? path : join(root, path), root)).toBe(kind);
  });

  it.each(OTHER_FILES)('leaves %s alone', (path) => {
    expect(statusFileKind(path.startsWith('/') ? path : join(root, path), root)).toBeNull();
  });

  it('ignores managed folders above the project', () => {
    expect(statusFileKind('/x/node_modules/app/TODO.md', '/x/node_modules/app')).toBe('todo');
  });
});

describe('statusFileHint', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cleo-status-file-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const wrote = (path: string, sessionId = 's1', env: Record<string, string> = {}) =>
    statusFileHint({ path, root, sessionId }, { HOME: home, ...env });

  it('prints one line at the second write, once per file and session', () => {
    expect(wrote('open-items.md')).toBeNull();
    const hint = wrote('/repo/open-items.md');
    expect(hint).toContain('open-items.md');
    expect(hint).toContain('cleo add ');
    expect(hint).not.toContain('\n');
    expect(wrote('open-items.md')).toBeNull();
    // Another file, and another session, count for themselves.
    expect(wrote('STATUS.md')).toBeNull();
    expect(wrote('STATUS.md')).toContain('cleo update <id> --note');
    expect(wrote('open-items.md', 's2')).toBeNull();
    expect(wrote('open-items.md', 's2')).not.toBeNull();
  });

  it('names the wait command for a waiting file', () => {
    wrote('waiting.md');
    expect(wrote('waiting.md')).toContain('--waiting-on owner|person|pr|lab|ci --waiting-for');
  });

  it('is turned off by one switch, and keeps nothing then', () => {
    const off = { CLEO_STATUS_FILE_HINT: 'off' };
    expect(wrote('TODO.md', 's1', off)).toBeNull();
    expect(wrote('TODO.md', 's1', off)).toBeNull();
    expect(readdirSync(home)).toEqual([]);
  });

  it('keeps only empty files named by a hash, and nothing for other files', () => {
    wrote('README.md');
    expect(readdirSync(home)).toEqual([]);
    wrote('open-items.md');
    wrote('open-items.md');
    const dir = join(home, '.cache', 'cleo', 'status-file', 's1');
    const kept = readdirSync(dir);
    expect(kept).toHaveLength(2);
    for (const name of kept) {
      expect(name).toMatch(/^[a-f0-9]{64}(?:\.hinted)?$/);
      expect(readFileSync(join(dir, name), 'utf-8')).toBe('');
    }
  });

  it('refuses a session id that is not a plain name', () => {
    expect(wrote('TODO.md', '../../x')).toBeNull();
    expect(wrote('TODO.md', '../../x')).toBeNull();
    expect(readdirSync(home)).toEqual([]);
  });

  it('drops the markers of sessions a week old and keeps newer ones', () => {
    const store = join(home, '.cache', 'cleo', 'status-file');
    mkdirSync(join(store, 'old'), { recursive: true });
    mkdirSync(join(store, 'recent'));
    const week = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(join(store, 'old'), week, week);
    wrote('TODO.md');
    expect(readdirSync(store).sort()).toEqual(['recent', 's1']);
  });
});
