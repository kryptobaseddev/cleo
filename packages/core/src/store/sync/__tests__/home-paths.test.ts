/**
 * Home directories in free text (T16413).
 *
 * @task T16413
 */

import { describe, expect, it } from 'vitest';
import { withoutHomePaths } from '../home-paths.js';
import { localizedValue, sharedValue, stripRulesOf } from '../strip-values.js';

describe('withoutHomePaths', () => {
  it.each([
    ['at the start', '/Users/me/shop/a.ts', '~/shop/a.ts'],
    ['in a sentence', 'Saved to /home/me.', 'Saved to ~.'],
    ['two in one line', 'cp /Users/me/a /home/you/b', 'cp ~/a ~/b'],
    ['root', 'in /root/work', 'in ~/work'],
    ['a name with a dot and an accent', '/Users/zoé.b/x', '~/x'],
    ['Windows', 'C:\\Users\\me\\a.txt', '~\\a.txt'],
    ['Windows with slashes', 'c:/Users/me/a.txt', '~/a.txt'],
    ['the macOS data volume', '/System/Volumes/Data/Users/me/a', '~/a'],
    ['WSL', '/mnt/c/Users/me/a', '~/a'],
    ['Git Bash', '/c/Users/me/a', '~/a'],
    ['a file address', 'file:///Users/me/a', 'file://~/a'],
    ['a served file', 'http://localhost:5173/@fs/Users/me/a', 'http://localhost:5173/@fs~/a'],
    ['a stack trace', 'at run (/Users/me/a.js:3:7)', 'at run (~/a.js:3:7)'],
    ['a flag', 'cc -I/Users/me/inc --out=/home/me/o', 'cc -I~/inc --out=~/o'],
    ['a terminal colour', '\u001b[31m/Users/me/a\u001b[0m', '\u001b[31m~/a\u001b[0m'],
    [
      'a folder named after a path',
      '~/.claude/projects/-Users-me-shop/x',
      '~/.claude/projects/-~-shop/x',
    ],
    ['such a name at a line start', '-Users-me-shop', '-~-shop'],
    ['a name with a space', 'open /Users/John Smith/a', 'open ~/a'],
    ['an escaped space', 'open /Users/John\\ Smith/a', 'open ~/a'],
    ['a name in an address', 'file:///Users/Zo%C3%A9%20Smith/a', 'file://~/a'],
    ['Windows with a space', 'C:\\Users\\John Smith\\a.txt', '~\\a.txt'],
    ['a decomposed accent', '/Users/zoe\u0301.b/x', '~/x'],
    ['a removed line of a patch', '-/Users/me/a\n+/Users/me/b', '-~/a\n+~/b'],
    ['a flag at a line start', '-I/Users/me/inc', '-I~/inc'],
  ])('%s', (_what, text, sent) => {
    expect(withoutHomePaths(text)).toBe(sent);
    expect(withoutHomePaths(sent)).toBe(sent);
    // The same inside JSON, and inside JSON text within JSON.
    const once = JSON.stringify({ a: ['x\n' + text + '\ny'] });
    const twice = JSON.stringify({ log: once });
    expect(JSON.parse(withoutHomePaths(once))).toEqual({ a: ['x\n' + sent + '\ny'] });
    expect(JSON.parse(JSON.parse(withoutHomePaths(twice)).log)).toEqual({
      a: ['x\n' + sent + '\ny'],
    });
  });

  it.each([
    'src/routes/home/page.ts',
    'app/Users/List.php',
    './home/a',
    'https://example.com/home/me',
    'https://api.example.com/Users/7',
    '/Users/Shared/tool',
    '/Users/<name>/x',
    '/home/$USER/x',
    '/usr/local/bin',
    '~/shop',
    'the user goes home',
    'cafe\u0301/Users/List.php',
    'a-/Users/List.php',
    '',
  ])('leaves alone: %s', (text) => {
    expect(withoutHomePaths(text)).toBe(text);
  });

  it('takes more words only where a path goes on or is the whole text', () => {
    expect(withoutHomePaths('{"cwd":"/Users/John Smith"}')).toBe('{"cwd":"~"}');
    expect(withoutHomePaths('/Users/John Smith')).toBe('~');
    expect(withoutHomePaths('in /Users/me yesterday')).toBe('in ~ yesterday');
    expect(withoutHomePaths('/Users/me and /Users/you')).toBe('~ and ~');
    expect(withoutHomePaths('copied from /Users/me to packages/core/src')).toBe(
      'copied from ~ to packages/core/src',
    );
    expect(withoutHomePaths('/Users/me has no node_modules/ folder')).toBe(
      '~ has no node_modules/ folder',
    );
    expect(withoutHomePaths('cp /home/user file.txt dir/')).toBe('cp ~ file.txt dir/');
    expect(withoutHomePaths(String.raw`cd /Users/john\ smith/a`)).toBe('cd ~/a');
  });

  it('reads escaped accents in JSON', () => {
    expect(withoutHomePaths(String.raw`"/Users/zo\u00e9/x"`)).toBe('"~/x"');
  });

  it('reads escaped slashes in JSON', () => {
    expect(withoutHomePaths(String.raw`{"p":"\/Users\/me\/a"}`)).toBe(String.raw`{"p":"~\/a"}`);
  });

  it('is quick on long text', () => {
    const text = 'home -a/b [31;1;4m '.repeat(50_000);
    const start = performance.now();
    expect(withoutHomePaths(text)).toBe(text);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('the registry rule for free text', () => {
  const rulesOf = (table: string, column: string) => stripRulesOf('project', table)?.get(column);
  const notes = rulesOf('tasks_tasks', 'notes_json');

  it('keeps the bytes of everything but the path', () => {
    const text = '{ "n": 12345678901234567890,\n  "p": "/Users/me/a" }';
    expect(sharedValue(rulesOf('tasks_audit_log', 'details_json'), text)).toBe(
      text.replace('/Users/me', '~'),
    );
    expect(sharedValue(rulesOf('tasks_tasks', 'description'), 'see /Users/me/a')).toBe('see ~/a');
  });

  it('puts the own text back where the shared text is the same', () => {
    const mine = JSON.stringify(['in /Users/me/a', 'plain']);
    expect(localizedValue(notes, sharedValue(notes, mine), mine)).toBe(mine);
    const theirs = JSON.stringify(['new ~/b', 'in ~/a', 'plain']);
    expect(localizedValue(notes, theirs, mine)).toBe(
      JSON.stringify(['new ~/b', 'in /Users/me/a', 'plain']),
    );
    const object = rulesOf('tasks_sessions', 'handoff_json');
    const local = JSON.stringify({ note: 'in /Users/me/a', files: { '/Users/me/a': 1 }, n: 1 });
    expect(
      localizedValue(object, JSON.stringify({ note: 'in ~/a', files: { '~/a': 1 }, n: 2 }), local),
    ).toBe(JSON.stringify({ note: 'in /Users/me/a', files: { '/Users/me/a': 1 }, n: 2 }));
  });

  it.each<[table: string, column: string, local: unknown, sent: unknown]>([
    ['conduit_doc_migration_ledger', 'legacy_path', '/srv/me/docs/a.md', 'a.md'],
    ['docs_attachments', 'attachment_json', { path: '/srv/me/a.md' }, { path: 'a.md' }],
    ['tasks_audit_log', 'details_json', { file: '/srv/me/a.ts' }, { file: 'a.ts' }],
    ['tasks_audit_log', 'details_json', { worktreePath: '/srv/me/wt' }, { worktreePath: 'wt' }],
    ['tasks_audit_log', 'details_json', { toPath: '/srv/me/new' }, { toPath: 'new' }],
    [
      'tasks_audit_log',
      'details_json',
      { atoms: [{ files: [{ path: 'a', resolvedPath: '/srv/me/a' }] }] },
      { atoms: [{ files: [{ path: 'a' }] }] },
    ],
    ...['tasks_sessions', 'tasks_session_handoff_entries'].map(
      (table): [string, string, unknown, unknown] => [
        table,
        'handoff_json',
        { continuation: { worktrees: ['/srv/me/wt', 'main'] } },
        { continuation: { worktrees: ['wt', 'main'] } },
      ],
    ),
  ])('a field that holds one whole path: %s.%s %j', (table, column, local, sent) => {
    const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
    const rules = rulesOf(table, column);
    expect(sharedValue(rules, text(local))).toBe(text(sent));
    expect(localizedValue(rules, text(sent), text(local))).toBe(text(local));
  });
});
