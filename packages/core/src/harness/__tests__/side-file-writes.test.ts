/** Which files a tool call writes, and with what text (T16578). */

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
    ['Kimi', { path: 'a.md', edit: { old: 'a', new: 'b', replace_all: true } }],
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

  it('gives up on a line that is not valid shell', () => {
    expect(shell("echo 'open > a.md")).toEqual([]);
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
