/**
 * The rule for files an agent keeps beside CLEO: what is refused, what is only
 * counted, and what is never touched (T16578, T16621).
 */

import { describe, expect, it } from 'vitest';
import { AGENT_NOTES_ACTION, classifySideFile, isSecretFile, sideFileKind } from '../side-file.js';

const ENV = { HOME: '/home/a' };
const SENTENCE = 'the third run failed because the lease of the other lead was still alive';

/** A new file; relative paths lie in the repository `/repo`. */
const verdict = (
  file: string,
  more: {
    tracked?: boolean;
    named?: boolean;
    generated?: boolean;
    workspace?: boolean;
    vault?: boolean;
    ignored?: boolean;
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
    ['/private/tmp/scratch/lead-resume-20261229.md', 'resume'],
    ['T1566-resume.md', 'resume'],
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
    ['my-resume.md', 'tracking-name'],
    ['resume-2026.md', 'tracking-name'],
    ['todo-list.html', 'tracking-name'],
    ['resume.html', 'tracking-name'],
    ['site/plan.html', 'tracking-name'],
    ['/tmp/x/site/receipt.html', 'tracking-name'],
    ['audit.html', 'unclear'],
    ['website/pages/status.md', 'tracking-name'],
    ['pages/plans.md', 'tracking-name'],
    ['testdata/plan.txt', 'tracking-name'],
    ['status.json', 'tracking-name'],
  ])('only counts %s', (file, reason) => {
    expect(verdict(file)).toMatchObject({ action: 'count', reason });
  });

  it.each([
    '/home/a/lead-keep/checkout-reproof-e102d976.md',
    '/home/a/.local/share/reviews/pr-41.md',
    '/home/a/kept/lead-v2026.12.28.md',
    '/work/lead-keep/findings.txt',
  ])('only counts the sentences an agent keeps in %s, for now', (file) => {
    const text = `# Run\n\n${SENTENCE}\n`;
    const notes = { reason: 'agent-notes', kind: null };
    expect(AGENT_NOTES_ACTION).toBe('count');
    expect(verdict(file, { text })).toEqual({ action: 'count', ...notes });
    const write = { path: file, repo: null, tracked: false, named: false, text };
    expect(classifySideFile(write, ENV, 'refuse')).toEqual({ action: 'refuse', ...notes });
    // Asked for, not seen, a copy or output, no sentences, or work of its own.
    expect(verdict(file, { text, named: true }).action).toBe('pass');
    expect(verdict(file).action).toBe('count');
    expect(verdict(file, { text, generated: true }).action).toBe('pass');
    expect(verdict(file, { text: 'fix: T1 a short line' }).action).toBe('count');
    expect(verdict(file, { text, workspace: true }).action).toBe('count');
  });

  it.each([
    '/private/tmp/claude/scratchpad/pr-41.md',
    '/var/folders/x/T/run.md',
    '/home/a/work/scratch/message.txt',
    '/home/a/Downloads/audit.md',
    '/home/a/Documents/letter.md',
    '/home/a/.claude/rules/style.md',
    '/home/a/site/docs/adr/adr-037.md',
    '/home/a/work/operations/runbooks/monthly-limit/APPROVAL.md',
    '/home/a/lead-keep/answers.json',
    '/home/a/lead-keep/page.html',
    '/home/a/lead-keep/probe.test.ts.txt',
    '/home/a/evidence/case-7-private.txt',
    '/home/a/draft/.cleo/council-runs/1/phase0.md',
    '/home/a/.orca/bots/cleanup/MEMORY.md',
    '/home/a/.Trash/keep/RESUME.md',
    'findings.md',
  ])('only counts sentences in %s, or lets them pass', (file) => {
    expect(verdict(file, { text: SENTENCE }).action).toMatch(/^(?:count|pass)$/);
  });

  it.each([
    ['project-state.html', 'state'],
    ['T1566-plan.html', 'plan'],
    ['/tmp/scratch/session-report-2026-12-29.html', 'report'],
    ['/home/a/keep/lead-handoff.htm', 'handoff'],
    ['receipts.html', 'receipt'],
  ])('stores the page %s and never refuses it', (file, kind) => {
    const page = { action: 'mirror', reason: 'agent-page', kind };
    expect(verdict(file)).toEqual(page);
    expect(verdict(file, { tracked: true }).action).not.toBe('mirror');
    expect(verdict(file, { named: true }).action).toBe('pass');
    expect(verdict(file, { vault: true }).reason).toBe('personal');
  });

  it.each([
    '/home/a/Documents/RESUME.md',
    '/home/a/Documents/project-plan.html',
    '/home/a/Desktop/todo-list.txt',
    '/home/a/Library/Mobile Documents/notes/open-items.md',
    '/home/a/private/lead-handover.md',
    'private/TODO.md',
    'case-7-private/.opencode/plans/plan.md',
  ])('stores nothing from a place of the person: %s', (file) => {
    expect(verdict(file, { text: SENTENCE })).toMatchObject({
      action: 'count',
      reason: 'personal',
    });
  });

  it('stores nothing from a notes vault, but from a repository the session works in', () => {
    const personal = { action: 'count', reason: 'personal' };
    expect(verdict('RESUME.md', { vault: true })).toMatchObject(personal);
    expect(verdict('RESUME.md', { vault: true, workspace: true })).toMatchObject(personal);
    const write = {
      path: '/home/a/Documents/app/RESUME.md',
      repo: '/home/a/Documents/app',
      tracked: false,
      named: false,
    };
    expect(classifySideFile(write, ENV)).toMatchObject(personal);
    expect(classifySideFile({ ...write, workspace: true }, ENV).action).toBe('refuse');
  });

  it.each([
    '.capture/RESUME.md',
    '.capture/t1/lead-handoff.md',
    '/home/a/.local/share/keep/T1-plan.md',
    '/home/a/.cache/x/TODO',
  ])('refuses %s without a copy, because its folder is private', (file) => {
    expect(verdict(file)).toMatchObject({ action: 'refuse', reason: 'private-folder' });
    expect(verdict(file, { named: true }).action).toBe('pass');
  });

  it('refuses a clear name git ignores without a copy, and copies no page there', () => {
    const hidden = { reason: 'private-folder' };
    expect(verdict('RESUME.md', { ignored: true })).toMatchObject({ action: 'refuse', ...hidden });
    expect(verdict('plan.html', { ignored: true })).toMatchObject({ action: 'count', ...hidden });
    expect(verdict('.capture/plan.html')).toMatchObject({ action: 'count', ...hidden });
    expect(verdict('.capture/result.txt', { text: SENTENCE }).action).toBe('count');
    const nested = { path: '/w/.capture/clone/RESUME.md', repo: '/w/.capture/clone' };
    expect(classifySideFile({ ...nested, tracked: false, named: false }, ENV)).toMatchObject({
      action: 'refuse',
      ...hidden,
    });
    for (const root of ['.cleo', '.local/share/cleo']) {
      const tree = `/home/a/${root}/worktrees/p/T1`;
      const write = { repo: tree, tracked: false, named: false };
      const kept = { action: 'refuse', reason: 'tracking-name' };
      expect(classifySideFile({ ...write, path: `${tree}/RESUME.md` }, ENV)).toMatchObject(kept);
      expect(classifySideFile({ ...write, path: `${tree}/.x/RESUME.md` }, ENV)).toMatchObject(
        hidden,
      );
    }
    // A folder with a dot above the project counts as well, also from a worktree in a worktree.
    const above = verdict('/x/.hidden/p/.cleo/worktrees/p/T1/RESUME.md');
    expect(above).toMatchObject({ action: 'refuse', ...hidden });
    const inner = verdict('/x/.cleo/worktrees/p/T1/.cleo/worktrees/p/T2/RESUME.md');
    expect(inner.reason).toBe('tracking-name');
    // CLEO's own worktrees are ordinary checkouts, and a harness keeps its files as before.
    expect(verdict('/x/.cleo/worktrees/p/T1/RESUME.md').reason).toBe('tracking-name');
    expect(verdict('.opencode/plans/plan.md', { ignored: true }).action).toBe('mirror');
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
    ['vendor/x/TODO', 'managed'],
    ['third_party/x/TODO.md', 'managed'],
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
    '/home/a/.kimi-code/sessions/wd_repo_1/session_1/agents/main/plans/calm-river.md',
    '/home/a/.opencode/plan/plan.md',
    '/home/a/.local/share/opencode/plans/1-plan.md',
    '.opencode/plans/plan.md',
  ])('mirrors %s, which the harness demands', (file) => {
    expect(verdict(file)).toMatchObject({ action: 'mirror', reason: 'harness' });
  });

  it('follows the folder a harness was given', () => {
    const env = { CLAUDE_CONFIG_DIR: '/profiles/one' };
    expect(verdict('/profiles/one/plans/x.md', { env }).action).toBe('mirror');
    expect(verdict('/profiles/two/plans/x.md', { env }).action).toBe('count');
    const kimi = { KIMI_CODE_HOME: '/profiles/kimi' };
    expect(verdict('/profiles/kimi/plans/x.md', { env: kimi }).action).toBe('mirror');
    expect(verdict('/profiles/kimi/notes/x.md', { env: kimi }).action).toBe('count');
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
  ['owner-answers-0344.md', 'waiting'],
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
  'owner-manual.md',
  'packages/skills/skills/ct-orchestrator/references/orchestrator-handoffs.md',
  // Source and tests.
  'packages/core/src/goal/status.ts',
  'packages/core/src/sessions/handoff.ts',
  'packages/core/src/sessions/__tests__/handoff.test.ts',
  'packages/studio/src/lib/components/tasks/StatusBadge.svelte',
  'src/todos.js',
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

const inRepo = (file: string): string => (file.startsWith('/') ? file : `/repo/${file}`);

describe('sideFileKind', () => {
  it.each(STATUS_FILES)('takes %s as a %s file', (file, kind) => {
    expect(sideFileKind(inRepo(file), '/repo')).toBe(kind);
  });

  it.each(OTHER_FILES)('leaves %s alone', (file) => {
    expect(sideFileKind(inRepo(file), '/repo')).toBeNull();
  });

  it('does not count folders above the root', () => {
    expect(sideFileKind('/x/node_modules/app/TODO.md', '/x/node_modules/app')).toBe('todo');
  });
});
