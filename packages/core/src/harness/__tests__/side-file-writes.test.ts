/** Which files a tool call writes, and with what text (T16578). */

import type { HookJsonValue } from '@cleocode/contracts';
import { describe, expect, it } from 'vitest';
import { applyTextEdits, toolWrites } from '../side-file-writes.js';

const ENV = { HOME: '/home/a' };
const plain = { append: false, generated: false };
const shell = (command: string) => toolWrites({ command }, '/repo', ENV);

describe('toolWrites, file tools', () => {
  it.each([
    ['Claude Code', { file_path: '/repo/a.md', content: 'x' }],
    ['OpenCode', { filePath: 'a.md', content: 'x' }],
    ['Kimi', { path: 'a.md', content: 'x', mode: 'overwrite' }],
  ])('reads a write of %s', (_name, input) => {
    expect(toolWrites(input, '/repo', ENV)).toEqual([{ path: '/repo/a.md', text: 'x', ...plain }]);
  });

  it.each([
    ['Edit', { file_path: 'a.md', old_string: 'a', new_string: 'b', replace_all: true }],
    ['OpenCode', { filePath: 'a.md', oldString: 'a', newString: 'b', replaceAll: true }],
    [
      'MultiEdit',
      { file_path: 'a.md', edits: [{ old_string: 'a', new_string: 'b', replace_all: true }] },
    ],
    ['Kimi', { path: 'a.md', old_string: 'a', new_string: 'b', replace_all: true }],
    ['OpenCode 2', { path: 'a.md', oldString: 'a', newString: 'b', replaceAll: true }],
  ])('reads an edit of %s', (_name, input) => {
    expect(toolWrites(input, '/repo', ENV)).toEqual([
      { path: '/repo/a.md', text: null, ...plain, edits: [{ old: 'a', next: 'b', all: true }] },
    ]);
  });

  it('reads a Codex patch', () => {
    const command = [
      '*** Begin Patch',
      '*** Add File: RESUME.md',
      '+one',
      '+two',
      '*** Update File: src/a.ts',
      '@@',
      '-x',
      '+y',
      '*** Delete File: b.md',
      '*** End Patch',
    ].join('\n');
    expect(shell(command)).toEqual([
      { path: '/repo/RESUME.md', text: 'one\ntwo\n', ...plain },
      { path: '/repo/src/a.ts', text: null, ...plain },
    ]);
  });

  it('says nothing about a call that writes no file', () => {
    for (const input of [null, [], 'x', { file_path: '/repo/a.md' }, { pattern: 'x' }])
      expect(toolWrites(input, '/repo', ENV)).toEqual([]);
  });
});

describe('toolWrites, shell', () => {
  it('takes the text of a heredoc', () => {
    expect(shell("cat > RESUME.md <<'E'\nstate $x\n  next\nE\necho done")).toEqual([
      { path: '/repo/RESUME.md', text: 'state $x\n  next\n', ...plain },
    ]);
    expect(shell('cat <<E | tee -a ~/plan.md\nstep\nE')).toEqual([
      { path: '/home/a/plan.md', text: 'step\n', append: true, generated: false },
    ]);
  });

  it('does not claim a text the shell still changes', () => {
    expect(shell('cat > a.md <<E\nat $(date)\nE')).toMatchObject([
      { text: null, generated: false },
    ]);
  });

  it('keeps several heredocs apart', () => {
    expect(shell('cat > a.md <<A\n1\nA\ncat > b.md <<B\n2\nB').map((w) => w.text)).toEqual([
      '1\n',
      '2\n',
    ]);
  });

  it('follows cd and variables of the same line', () => {
    expect(shell('cd /tmp/s && echo "all done" > "$HOME/x.md"')).toMatchObject([
      { path: '/home/a/x.md', text: 'all done\n' },
    ]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own syntax
    expect(shell('D=/tmp/s; echo a >> $D/x.md; echo b > ${D}/y.md')).toMatchObject([
      { path: '/tmp/s/x.md', append: true },
      { path: '/tmp/s/y.md', append: false },
    ]);
    expect(shell('echo a > $UNKNOWN/x.md')).toEqual([]);
  });

  it('puts only harmless variables of the environment into a text', () => {
    const env = { HOME: '/home/a', TMPDIR: '/t', API: 'abc', DIR: '/d' };
    const texts = (command: string) => toolWrites({ command }, '/repo', env).map((w) => w.text);
    expect(texts('echo "$HOME $TMPDIR $PWD" > a.md; cd sub; echo $PWD > b.md')).toEqual([
      '/home/a /t /repo\n',
      '/repo/sub\n',
    ]);
    expect(texts('echo "$API" > a.md; X=$API; echo $X > b.md; X=c; echo $X > c.md')).toEqual([
      null,
      null,
      'c\n',
    ]);
    expect(toolWrites({ command: 'echo a > $DIR/x.md' }, '/repo', env)).toMatchObject([
      { path: '/d/x.md', text: 'a\n' },
    ]);
  });

  it.each([
    ["printf 'a b'", 'a b'],
    [String.raw`printf 'a\n\tb\n'`, 'a\n\tb\n'],
    [String.raw`printf "\n- a\n"`, '\n- a\n'],
    [String.raw`printf '%s\n' 'a\n' b`, 'a\\n\nb\n'],
    [String.raw`printf -- '%s is 100%%\n' a`, 'a is 100%\n'],
    ["echo '- [ ] a'", '- [ ] a\n'],
    ['echo -n a', 'a'],
    [String.raw`echo -e 'a\nb'`, 'a\nb\n'],
    ["cat <<< 'a b'", 'a b\n'],
    ['echo - [ ] a', '- [ ] a\n'],
    ["printf '%s\\n' '*.md'", '*.md\n'],
    // Only running it would tell.
    ['echo *.md', null],
    ["printf '%s\\n' a?", null],
    ['echo {a,b}', null],
    ['echo ~', null],
    ["printf '%d' 7", null],
    [String.raw`printf '\x41'`, null],
    ['printf "$UNKNOWN"', null],
    ['cat <<< "$UNKNOWN"', null],
  ])('reads the text of %s', (command, text) => {
    expect(shell(`${command} > a.md`)).toMatchObject([{ path: '/repo/a.md', text }]);
  });

  it('reads a here-string into tee', () => {
    expect(shell("tee -a a.md <<< 'x'")).toMatchObject([{ text: 'x\n', append: true }]);
  });

  it('marks the output of a program, and skips stderr and devices', () => {
    expect(shell('git log > log.txt 2> err.txt')).toEqual([
      { path: '/repo/log.txt', text: null, append: false, generated: true },
    ]);
    expect(shell('make > /dev/null 2>&1')).toEqual([]);
  });

  it('names the source of a copy', () => {
    expect(shell('cp -p /tmp/a.md RESUME.md && mv x.md y.md notes')).toMatchObject([
      { path: '/repo/RESUME.md', from: '/tmp/a.md' },
      { path: '/repo/notes/x.md', from: '/repo/x.md' },
      { path: '/repo/notes/y.md', from: '/repo/y.md' },
    ]);
  });

  it('finds files a script opens for writing', () => {
    expect(
      shell("python3 - <<'E'\nopen('RESUME.md', 'w').write(s)\nopen('in.md').read()\nE"),
    ).toEqual([{ path: '/repo/RESUME.md', text: null, ...plain }]);
    expect(shell(`node -e "fs.writeFileSync('todo.md', t)"`)).toMatchObject([
      { path: '/repo/todo.md' },
    ]);
  });

  it("reads the text of sh -c, and stays in that shell's folder", () => {
    expect(
      shell('bash -lc \'cd sub && echo hi > RESUME.md\' && /bin/sh -c "echo b > $HOME/b.md"'),
    ).toEqual([
      { path: '/repo/sub/RESUME.md', text: 'hi\n', ...plain },
      { path: '/home/a/b.md', text: 'b\n', ...plain },
    ]);
    expect(shell("zsh -c 'cat > a.md <<E\nstep\nE' && echo x > c.md")).toMatchObject([
      { path: '/repo/a.md', text: 'step\n' },
      { path: '/repo/c.md' },
    ]);
    expect(shell('sh -c "$SCRIPT"; sh script.sh; sh -c')).toEqual([]);
  });

  it('gives up on a line that is not valid shell', () => {
    expect(shell("echo 'open > a.md")).toEqual([]);
  });
});

/**
 * The whole event of each harness, with invented content. The shapes are taken
 * from the published source of the installed versions, not recorded in a session:
 * Codex `pre-tool-use.command.input.schema.json` and `apply_patch_tests.rs`,
 * Kimi `docs/en/customization/hooks.md` and its tool schemas, OpenCode
 * `core/src/tool/plugin`.
 */
type HookEvent = { readonly cwd: string; readonly [field: string]: HookJsonValue };
const PATCH = '*** Begin Patch\n*** Add File: RESUME.md\n+where I am\n*** End Patch';
const CODEX = {
  cwd: '/repo',
  hook_event_name: 'PreToolUse',
  model: 'some-model',
  permission_mode: 'default',
  session_id: 's1',
  tool_use_id: 'call-1',
  transcript_path: null,
  turn_id: 't1',
};
const KIMI = {
  hook_event_name: 'PreToolUse',
  session_id: 'session_1',
  session_title: 'Fix the page',
  client_type: 'kimi_code_cli',
  cwd: '/repo',
  agent_id: 'main',
  tool_call_id: 'call-1',
};
const OPENCODE = {
  cwd: '/repo',
  sessionID: 'ses_1',
  agent: 'build',
  messageID: 'msg_1',
  id: 'call-1',
};
const LINE = "cat > RESUME.md <<'E'\nwhere I am\nE";

describe('toolWrites, whole events', () => {
  it.each<[string, HookEvent]>([
    ['Codex 0.180.0 patch', { ...CODEX, tool_name: 'apply_patch', tool_input: { command: PATCH } }],
    ['Codex 0.180.0 shell', { ...CODEX, tool_name: 'Bash', tool_input: { command: LINE } }],
    [
      'Kimi 2.11.1 write',
      {
        ...KIMI,
        tool_name: 'Write',
        tool_input: { path: 'RESUME.md', content: 'where I am\n', mode: 'overwrite' },
      },
    ],
    [
      'Kimi 2.11.1 shell',
      { ...KIMI, cwd: '/', tool_name: 'Bash', tool_input: { command: LINE, cwd: '/repo' } },
    ],
  ])('reads %s', (_name, event) => {
    expect(toolWrites(event.tool_input, event.cwd, ENV)).toEqual([
      { path: '/repo/RESUME.md', text: 'where I am\n', ...plain },
    ]);
  });

  it.each<[string, HookEvent]>([
    [
      'write',
      { ...OPENCODE, tool: 'write', input: { path: 'RESUME.md', content: 'where I am\n' } },
    ],
    ['patch', { ...OPENCODE, tool: 'patch', input: { patchText: PATCH } }],
    ['shell', { ...OPENCODE, tool: 'shell', input: { command: LINE, workdir: '.' } }],
  ])('reads OpenCode 2.6.7 %s', (_name, event) => {
    expect(toolWrites(event.input, event.cwd, ENV)).toEqual([
      { path: '/repo/RESUME.md', text: 'where I am\n', ...plain },
    ]);
  });
});

describe('applyTextEdits', () => {
  it('applies edits in order, literally', () => {
    const edits = [
      { old: 'a', next: '$&', all: false },
      { old: 'b', next: 'c', all: true },
    ];
    expect(applyTextEdits('a b b', edits)).toBe('$& c c');
    expect(applyTextEdits('', [{ old: '', next: 'new', all: false }])).toBe('new');
    expect(applyTextEdits('x', [{ old: 'y', next: 'z', all: false }])).toBeNull();
  });
});
