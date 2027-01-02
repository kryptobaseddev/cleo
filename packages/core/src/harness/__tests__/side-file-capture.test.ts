/**
 * Side files are stored before they are refused, and any failure lets the
 * write through (T16578, T16621).
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookJsonValue } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureSideFiles,
  isNamedFile,
  isVault,
  isWorkspace,
  judge,
  keptText,
  projectOfSession,
  type RefusedSideFile,
  readText,
  refusalText,
  rememberNamedFiles,
  type SaveSideFile,
  type SideFileCopy,
} from '../side-file-capture.js';

let root: string;
let home: string;
let repo: string;
let saved: SideFileCopy[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-side-file-')));
  home = join(root, 'home');
  repo = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  saved = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const save: SaveSideFile = async (input) => {
  saved.push(input);
  return {
    id: `id${saved.length}`,
    read: 'cleo save --show',
    masked: input.text.includes('sk-ant-'),
  };
};

const capture = (
  input: HookJsonValue,
  more: {
    mode?: string;
    save?: typeof save;
    project?: string | null;
    named?: (file: string) => boolean;
    kept?: (file: RefusedSideFile) => void;
  } = {},
) =>
  captureSideFiles(
    {
      provider: 'claude-code',
      sessionId: 's1',
      input,
      cwd: repo,
      project: more.project === undefined ? repo : more.project,
      named: more.named ?? (() => false),
      kept: more.kept,
    },
    { HOME: home, ...(more.mode !== undefined && { CLEO_SIDE_FILES: more.mode }) },
    more.save ?? save,
  );

const lines = (): Record<string, string>[] => {
  const dir = join(home, '.cache', 'cleo', 'side-files');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) =>
      readFileSync(join(dir, name), 'utf-8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );
};

const resume = (content = 'where I am') => ({ file_path: join(repo, 'RESUME.md'), content });

describe('captureSideFiles', () => {
  it('knows a folder of the session and a notes vault from any other place', () => {
    const vault = join(root, 'vault');
    mkdirSync(join(vault, '.obsidian'), { recursive: true });
    mkdirSync(join(vault, '.git'));
    expect(isVault(join(vault, 'daily', 'x.md'))).toBe(true);
    expect(isVault(join(repo, 'x.md'))).toBe(false);
    // A vault in `~/logseq` does not make a vault of the whole home folder.
    const graph = join(home, 'logseq');
    mkdirSync(join(graph, 'logseq'), { recursive: true });
    writeFileSync(join(graph, 'logseq', 'config.edn'), '{}');
    expect(isVault(join(graph, 'pages', 'x.md'))).toBe(true);
    expect(isVault(join(home, 'work', 'x.md'))).toBe(false);
    const lies = (file: string, folder: string | null) =>
      isWorkspace(join(root, file), [folder, null], { HOME: home });
    expect(lies('vault/daily/x.md', repo)).toBe(false);
    expect(lies('work/notes/x.md', join(root, 'work'))).toBe(true);
    expect(lies('keep/x.md', repo)).toBe(false);
    // A session started at home does not own everything below it.
    expect(lies('home/keep/x.md', home)).toBe(false);
  });

  it('stores the whole text first, then refuses with the id', async () => {
    const refused = await capture(resume());
    expect(saved).toEqual([
      {
        project: repo,
        text: 'where I am',
        agent: 'claude-code:s1',
        path: join(repo, 'RESUME.md'),
        sessionId: 's1',
        kind: 'resume',
        harness: 'claude-code',
      },
    ]);
    expect(refused).toEqual([
      { path: join(repo, 'RESUME.md'), kind: 'resume', id: 'id1', read: 'cleo save --show' },
    ]);
    expect(refusalText(refused)).toContain('RESUME.md (resume): stored whole as id1');
    expect(refusalText(refused)).toContain('Another name or another folder is no way out');
    // The count holds neither text nor path.
    expect(lines()).toMatchObject([{ result: 'refused', kind: 'resume', ending: '.md' }]);
    expect(JSON.stringify(lines())).not.toContain(repo);
  });

  it('only counts in observe mode', async () => {
    expect(await capture(resume(), { mode: 'observe' })).toEqual([]);
    expect(saved).toEqual([]);
    expect(lines()).toMatchObject([{ action: 'refuse', result: 'counted' }]);
  });

  it('refuses a clear name in a folder git ignores, keeps nothing and says so', async () => {
    writeFileSync(join(repo, '.gitignore'), 'machine-notes/\n');
    mkdirSync(join(repo, 'machine-notes'));
    const files = ['machine-notes/RESUME.md', '.capture/RESUME.md'];
    for (const name of files) {
      const refused = await capture({ file_path: join(repo, name), content: 'mine' });
      expect(refused).toEqual([{ path: join(repo, name), kind: 'resume' }]);
      expect(refusalText(refused)).toContain('NOTHING of it was kept');
      expect(refusalText(refused)).toContain('with cleo save');
    }
    await capture({ file_path: join(repo, 'machine-notes', 'result.txt'), content: 'a b c' });
    expect(saved).toEqual([]);
  });

  it.each([
    'repo',
    'home/.cleo/worktrees/p/T1',
  ])('keeps nothing of a repository inside a folder git ignores: %s', async (place) => {
    const outer = join(root, place);
    const clone = join(outer, 'clones', 'other');
    mkdirSync(join(clone, 'sub'), { recursive: true });
    writeFileSync(join(outer, '.gitignore'), 'clones/\n');
    execFileSync('git', ['init', '-q', outer]);
    execFileSync('git', ['init', '-q', clone]);
    const path = join(clone, 'sub', 'RESUME.md');
    expect(await capture({ file_path: path, content: 'x' }, { project: outer })).toEqual([
      { path, kind: 'resume' },
    ]);
    expect(saved).toEqual([]);
  });

  /** Repositories below the test's folder, each with its ignore rules. */
  const repositories = (rules: Readonly<Record<string, string>>) => {
    for (const [place, ignore] of Object.entries(rules)) {
      mkdirSync(join(root, place), { recursive: true });
      execFileSync('git', ['init', '-q', join(root, place)]);
      writeFileSync(join(root, place, '.gitignore'), ignore);
    }
  };

  it.each([
    ['a rule for the contents only', 'repo/clones/other', 'clones/other/*\n'],
    ['a CLEO worktree in it', 'repo/clones/other/.cleo/worktrees/p/T9', 'clones/\n'],
    ['both', 'repo/clones/other/.cleo/worktrees/p/T9', 'clones/other/*\n'],
  ])('keeps nothing of a repository in an ignored folder: %s (T16759)', async (_, place, rule) => {
    repositories({ repo: rule, 'repo/clones/other': '.cleo/\n', [place]: '' });
    const path = join(root, place, 'sub', 'RESUME.md');
    expect(await capture({ file_path: path, content: 'x' })).toEqual([{ path, kind: 'resume' }]);
    expect(saved).toEqual([]);
  });

  it('keeps nothing written through an ignored link, also when one leads to the next (T16759)', async () => {
    repositories({ repo: 'notes\nTODO.md\n', 'home/keep': '' });
    symlinkSync(join(home, 'keep'), join(repo, 'notes'));
    symlinkSync(join(repo, 'notes'), join(root, 'first'));
    writeFileSync(join(home, 'keep', 'PLAN.md'), 'mine');
    symlinkSync(join(home, 'keep', 'PLAN.md'), join(repo, 'TODO.md'));
    const path = join(home, 'keep', 'RESUME.md');
    for (const written of [join(repo, 'notes', 'RESUME.md'), join(root, 'first', 'RESUME.md')])
      expect(await capture({ file_path: written, content: 'x' })).toEqual([
        { path, kind: 'resume' },
      ]);
    // One of two names for the file is enough.
    await capture({ command: `echo a > ${path}; echo b >> notes/RESUME.md` });
    await capture({ file_path: join(repo, 'TODO.md'), content: 'x' });
    expect(saved).toEqual([]);
  });

  it('still keeps a file no rule ignores: in a submodule, a CLEO worktree or behind a link (T16759)', async () => {
    const tree = 'repo/part/.cleo/worktrees/p/T9';
    repositories({ repo: 'clones/\n.cleo/\n', 'repo/part': '.cleo/\n', [tree]: '', keep: '' });
    const link = ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},part`];
    execFileSync('git', ['-C', repo, ...link]);
    symlinkSync(join(root, 'keep'), join(repo, 'linked'));
    for (const place of ['part', 'part/.cleo/worktrees/p/T9', 'linked'])
      expect(
        await capture({ file_path: join(repo, place, 'RESUME.md'), content: 'x' }),
      ).toMatchObject([{ id: expect.any(String) }]);
    expect(saved).toHaveLength(3);
  });

  /** A real worktree of a project, both below the test's folder. */
  const worktree = (project: string, place: string) => {
    const git = ['-C', join(root, project), '-c', 'user.name=a', '-c', 'user.email=a@example.org'];
    execFileSync('git', [...git, 'commit', '-q', '--allow-empty', '-m', 'x']);
    execFileSync('git', [...git, 'worktree', 'add', '-q', '--detach', join(root, place)]);
  };

  const TREES = [
    'home/Worktrees.noindex/p/T9',
    'home/.local/share/cleo/worktrees/p/T9',
    'elsewhere/T9',
  ];

  it.each(
    TREES.flatMap((tree) => [
      [tree, 'repo/clones/other', 'clones/\n'],
      [tree, 'repo/clones/other', 'clones/other/*\n'],
      [tree, '.hidden/other', ''],
    ]),
  )('keeps nothing in the worktree %s of the private project %s (T16765)', async (tree, project, rule) => {
    repositories({ repo: rule, [project]: '' });
    worktree(project, tree);
    const path = join(root, tree, 'sub', 'RESUME.md');
    expect(await capture({ file_path: path, content: 'x' })).toEqual([{ path, kind: 'resume' }]);
    expect(saved).toEqual([]);
  });

  it('keeps nothing in a worktree whose project nobody can name (T16765)', async () => {
    const [tree = ''] = TREES;
    repositories({ 'repo/part': '' });
    worktree('repo/part', tree);
    // As a submodule or a repository with its git folder elsewhere has it.
    renameSync(join(repo, 'part', '.git'), join(repo, 'git-of-part'));
    execFileSync('git', ['-C', join(repo, 'git-of-part'), 'worktree', 'repair']);
    const path = join(root, tree, 'RESUME.md');
    await capture({ file_path: path, content: 'x' });
    expect(saved).toEqual([]);
    // A bare repository says that it has no checkout: then its own place counts.
    execFileSync('git', ['-C', join(repo, 'git-of-part'), 'config', 'core.bare', 'true']);
    expect(await capture({ file_path: path, content: 'x' })).toMatchObject([{ id: 'id1' }]);
    writeFileSync(join(repo, '.gitignore'), 'git-of-part/\n');
    expect(await capture({ file_path: path, content: 'x' })).toEqual([{ path, kind: 'resume' }]);
    expect(saved).toHaveLength(1);
  });

  it('still keeps a file in a worktree of a project no rule ignores (T16765)', async () => {
    const own = 'repo/part/.cleo/worktrees/p/T1';
    const trees = [...TREES, own, `${own}/.cleo/worktrees/p/T2`];
    repositories({ repo: 'clones/\n.cleo/\n', 'repo/part': '.cleo/\n' });
    for (const tree of trees) {
      worktree('repo/part', tree);
      writeFileSync(join(root, tree, '.gitignore'), '.cleo/\n');
      expect(
        await capture({ file_path: join(root, tree, 'sub', 'RESUME.md'), content: 'x' }),
      ).toMatchObject([{ id: expect.any(String) }]);
    }
    expect(saved).toHaveLength(trees.length);
  });

  it('takes the checkout a submodule names for the project of its worktree (T16765)', async () => {
    const [tree = ''] = TREES;
    const folder = join(repo, '.git', 'modules', 'part');
    mkdirSync(join(repo, '.git', 'modules'));
    execFileSync('git', ['init', '-q', '--separate-git-dir', folder, join(repo, 'part')]);
    const checkout = (place: string) =>
      execFileSync('git', ['--git-dir', folder, 'config', 'core.worktree', place]);
    checkout('../../../part');
    worktree('repo/part', tree);
    const file = { file_path: join(root, tree, 'RESUME.md'), content: 'x' };
    expect(await capture(file)).toMatchObject([{ id: 'id1' }]);
    writeFileSync(join(repo, '.gitignore'), 'part/\n');
    expect(await capture(file)).toEqual([{ path: file.file_path, kind: 'resume' }]);
    // A checkout that is not one of this repository says nothing.
    checkout(root);
    expect(await capture(file)).toEqual([{ path: file.file_path, kind: 'resume' }]);
    expect(saved).toHaveLength(1);
  });

  it.each([
    'vault/app',
    'private-client/app',
    'home/Documents/app',
    'own/app',
  ])('keeps nothing in a worktree of a project a person keeps to themselves: %s (T16765)', async (project) => {
    const [tree = ''] = TREES;
    mkdirSync(join(root, 'vault', '.obsidian'), { recursive: true });
    mkdirSync(join(repo, '.cleo'));
    const exclude = [join(root, 'own')];
    writeFileSync(join(repo, '.cleo', 'config.json'), JSON.stringify({ sideFiles: { exclude } }));
    repositories({ [project]: '' });
    worktree(project, tree);
    expect(await capture({ file_path: join(root, tree, 'RESUME.md'), content: 'x' })).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('takes no folder of a worktree in the home folder for one of the person (T16765)', async () => {
    const tree = 'home/.local/share/cleo/worktrees/p/T9';
    worktree('repo', tree);
    mkdirSync(join(home, 'notes', '.obsidian'), { recursive: true });
    mkdirSync(join(repo, '.cleo'));
    const exclude = [join(home, 'own')];
    writeFileSync(join(repo, '.cleo', 'config.json'), JSON.stringify({ sideFiles: { exclude } }));
    for (const folder of ['desktop', 'documents', 'notes', 'own'])
      expect(
        await capture({ file_path: join(root, tree, folder, 'RESUME.md'), content: folder }),
      ).toMatchObject([{ id: expect.any(String) }]);
    expect(saved).toHaveLength(4);
  });

  it('still keeps the work of a session in a worktree of a project below Documents (T16765)', async () => {
    const [tree = ''] = TREES;
    repositories({ 'home/Documents/app': '' });
    worktree('home/Documents/app', tree);
    const file = { file_path: join(root, tree, 'RESUME.md'), content: 'x' };
    expect(await capture(file, { project: join(root, tree) })).toMatchObject([{ id: 'id1' }]);
  });

  it('lets the last rule win for a link, as git does for a folder (T16765)', async () => {
    repositories({ repo: 'build/\nnotes/\n', keep: '' });
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '!notes/\n');
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'sub', '.gitignore'), '!build/\n');
    const through = (link: string) => {
      symlinkSync(join(root, 'keep'), join(repo, link));
      return capture({ file_path: join(repo, link, 'RESUME.md'), content: 'x' });
    };
    expect(await through('sub/build')).toMatchObject([{ id: 'id1' }]);
    for (const link of ['build', 'notes'])
      expect(await through(link)).toEqual([
        { path: join(root, 'keep', 'RESUME.md'), kind: 'resume' },
      ]);
    expect(saved).toHaveLength(1);
  });

  it('keeps nothing behind a link that a rule for folders names (T16765)', async () => {
    repositories({ repo: 'notes/\nsome/*.md\n', 'repo/docs': 'mine/\n', 'home/keep': '' });
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'local/\n');
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'sub', '.gitignore'), '/deep/\n');
    const links = ['notes', 'some', 'docs/mine', 'docs/notes', 'sub/deep', 'local'];
    for (const link of links) {
      symlinkSync(join(home, 'keep'), join(repo, link));
      const file_path = join(repo, link, 'RESUME.md');
      expect(await capture({ file_path, content: 'x' })).toEqual([
        { path: join(home, 'keep', 'RESUME.md'), kind: 'resume' },
      ]);
    }
    expect(saved).toEqual([]);
  });

  it('keeps nothing that is reached through a folder with a dot (T16765)', async () => {
    mkdirSync(join(root, 'keep'));
    mkdirSync(join(root, '.hidden'));
    symlinkSync(join(root, 'keep'), join(repo, '.notes'));
    symlinkSync(join(root, 'keep'), join(root, '.hidden', 'way'));
    symlinkSync(join(root, '.hidden', 'way'), join(repo, 'first'));
    for (const place of ['repo/.notes', '.hidden/way', 'repo/first'])
      expect(await capture({ file_path: join(root, place, 'RESUME.md'), content: 'x' })).toEqual([
        { path: join(root, 'keep', 'RESUME.md'), kind: 'resume' },
      ]);
    expect(saved).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'asks git no more often than needed (T16765)',
    async () => {
      const [tree = ''] = TREES;
      repositories({ repo: 'clones/\n', part: '', keep: '' });
      worktree('part', tree);
      symlinkSync(join(root, 'keep'), join(repo, 'linked'));
      const real = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
      const calls = join(root, 'calls');
      mkdirSync(join(root, 'bin'));
      const script = `#!/bin/sh\necho x >> '${calls}'\nexec '${real}' "$@"\n`;
      writeFileSync(join(root, 'bin', 'git'), script, { mode: 0o755 });
      vi.stubEnv('PATH', `${join(root, 'bin')}:${process.env.PATH}`);
      const asked = async (input: HookJsonValue) => {
        writeFileSync(calls, '');
        await capture(input);
        return readFileSync(calls, 'utf-8').length / 2;
      };
      // Whether git tracks it, and whether it ignores it.
      expect(await asked({ file_path: join(root, tree, 'RESUME.md'), content: 'x' })).toBe(2);
      // A link in a repository: the link itself, and the link as if it were a folder.
      expect(await asked({ file_path: join(repo, 'linked', 'RESUME.md'), content: 'x' })).toBe(4);
      const append = 'echo a >> linked/TODO.md; ';
      expect(await asked({ command: append.repeat(10) })).toBe(4);
      expect(await asked({ file_path: join(repo, 'a.ts'), content: 'x' })).toBe(0);
      expect(saved).toHaveLength(3);
    },
  );

  it.each([
    '{"sideFiles":{"exclude":"notes"}}',
    '{"sideFiles":{"exclude":[1]}}',
    '{ broken',
  ])('stores nothing while the list of excluded folders cannot be read: %s', async (config) => {
    mkdirSync(join(repo, '.cleo'));
    writeFileSync(join(repo, '.cleo', 'config.json'), config);
    expect(await capture(resume())).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('leaves the excluded folders of the project and of the person alone', async () => {
    vi.stubEnv('CLEO_CONFIG_HOME', join(home, 'config'));
    const config = (dir: string, exclude: string[]) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ sideFiles: { exclude } }));
    };
    config(join(repo, '.cleo'), ['notes', '~/own']);
    config(join(home, 'config'), ['drafts']);
    for (const path of ['notes/a/TODO.md', 'drafts/TODO.md', '../home/own/TODO.md'])
      expect(await capture({ file_path: join(repo, path), content: 'x' })).toEqual([]);
    expect(saved).toEqual([]);
    expect(await capture({ file_path: join(repo, 'notes-2/TODO.md'), content: 'x' })).toHaveLength(
      1,
    );
  });

  it('does nothing when off, and says once who runs without it', async () => {
    expect(await capture(resume(), { mode: 'off' })).toEqual([]);
    expect(await capture(resume(), { mode: 'off' })).toEqual([]);
    expect(saved).toEqual([]);
    expect(lines()).toMatchObject([
      { result: 'off', by: 'CLEO_SIDE_FILES', who: expect.any(String) },
    ]);
  });

  it('takes the mode from the project, below the environment variable', async () => {
    mkdirSync(join(repo, '.cleo'));
    writeFileSync(join(repo, '.cleo', 'config.json'), '{"sideFiles":{"mode":"observe"}}');
    expect(await capture(resume())).toEqual([]);
    expect(await capture(resume(), { mode: 'nonsense' })).toEqual([]);
    expect(await capture(resume(), { mode: 'enforce' })).toHaveLength(1);
  });

  it('stores the file an edit or an append leads to', async () => {
    writeFileSync(join(repo, 'TODO.md'), 'one two');
    await capture({ file_path: join(repo, 'TODO.md'), old_string: 'two', new_string: 'three' });
    await capture({ command: 'echo four >> TODO.md' });
    expect(saved.map((entry) => entry.text)).toEqual(['one three', 'one twofour\n']);
  });

  it('stores the source of a copy, but never a secret file', async () => {
    writeFileSync(join(root, 'draft.md'), 'from the draft');
    writeFileSync(join(root, '.env'), 'A=1');
    expect(await capture({ command: 'cp ../draft.md RESUME.md' })).toHaveLength(1);
    expect(await capture({ command: 'cp ../.env RESUME.md' })).toEqual([]);
    symlinkSync(join(root, '.env'), join(root, 'plain.md'));
    expect(await capture({ command: 'cp ../plain.md RESUME.md' })).toEqual([]);
    expect(saved.map((entry) => entry.text)).toEqual(['from the draft']);
  });

  it.each([
    ['echo a > plan.md; echo b >> plan.md', 'plan.md', 'a\nb\n'],
    [String.raw`printf 'a\n' > plan.md; printf '%s\n' b >> plan.md`, 'plan.md', 'a\nb\n'],
    ["cat > ../x.md <<'E'\nnew state\nE\ncp ../x.md RESUME.md", 'RESUME.md', 'new state\n'],
  ])('follows the text through %s', async (command, file, text) => {
    // What lies on the disk is older than the line.
    writeFileSync(join(root, 'x.md'), 'old state');
    expect(await capture({ command })).toMatchObject([{ path: join(repo, file), id: 'id1' }]);
    expect(saved.map((entry) => entry.text)).toEqual([text]);
  });

  it('lets the call run when an earlier part of it leaves a text nobody can see', async () => {
    writeFileSync(join(root, 'x.md'), 'old state');
    expect(await capture({ command: 'date > ../x.md; cp ../x.md RESUME.md' })).toEqual([]);
    expect(await capture({ command: 'date > plan.md; echo b >> plan.md' })).toEqual([]);
    expect(saved).toEqual([]);
  });

  it.each([
    'cp ../.env TODO.md',
    'mv ../.env TODO.md',
    'cat ../.env > TODO.md',
    'cat < ../.env | sort | tee TODO.md',
    'cp ../.env ../x.txt && cp ../x.txt TODO.md',
    'echo "$(cat ../.env)" > TODO.md',
    "bash -c 'cat ../.env' > TODO.md",
    '. ../.env; echo "$ANY" > TODO.md',
    `python3 -c "open('TODO.md','w').write(open('../.env').read())"`,
    'echo "$API_TOKEN" > TODO.md',
    'cat <<< "$API_TOKEN" > TODO.md',
    'tee TODO.md <<< "$(cat ../.env)"',
    'cat <<< "$(< ../.env)" > TODO.md',
  ])('never reads what a secret file went into: %s', async (command) => {
    writeFileSync(join(root, '.env'), 'A=1');
    expect(await capture({ command })).toEqual([]);
    // The command ran, and another call or a later check comes across the file.
    writeFileSync(join(repo, 'TODO.md'), 'A=1');
    expect(readText(join(repo, 'TODO.md'), { HOME: home })).toBeNull();
    expect(await capture({ command: 'cp TODO.md plan.md; echo x >> TODO.md' })).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('lets the write through when the text was masked', async () => {
    expect(await capture(resume(`key sk-ant-${'a'.repeat(30)}`))).toEqual([]);
    expect(lines()).toMatchObject([{ result: 'stored-masked' }]);
  });

  it('lets the write through and remembers the file when CLEO fails', async () => {
    const fails = async () => {
      throw new Error('locked');
    };
    expect(await capture(resume(), { save: fails })).toEqual([]);
    expect(await capture(resume(), { project: null })).toEqual([]);
    expect(await capture({ command: "python3 -c \"open('plan.md', 'w')\"" })).toEqual([]);
    expect(lines().map((line) => [line.result, line.path])).toEqual([
      ['failed', join(repo, 'RESUME.md')],
      ['no-project', join(repo, 'RESUME.md')],
      ['text-not-seen', join(repo, 'plan.md')],
    ]);
  });

  it('does not wait for a store that hangs', async () => {
    expect(await capture(resume(), { save: () => new Promise(() => {}) })).toEqual([]);
    expect(lines()).toMatchObject([{ result: 'failed' }]);
  });

  it("only counts an agent's notes, and not when the person named the file", async () => {
    const text = 'the third run failed because the lease of the other lead was still alive';
    // Not below the test's own folder: that one is temporary, where nothing is kept.
    const judged = (named: boolean) =>
      judge(
        { text, generated: false },
        '/nowhere/keep/run-7.md',
        {
          provider: 'claude-code',
          sessionId: 's1',
          cwd: repo,
          project: repo,
          named: () => named,
        },
        { HOME: home },
      );
    expect(await judged(false)).toMatchObject({ action: 'count', reason: 'agent-notes' });
    expect((await judged(true)).reason).toBe('named-by-person');
  });

  it('stores a page of an agent, lets it through and says so', async () => {
    const kept: RefusedSideFile[] = [];
    const page = { file_path: join(repo, 'project-plan.html'), content: '<p>step one</p>' };
    expect(await capture(page, { kept: (file) => kept.push(file) })).toEqual([]);
    expect(saved).toMatchObject([{ text: '<p>step one</p>', kind: 'plan' }]);
    expect(keptText(kept)).toContain('project-plan.html (plan): stored whole as id1');
    await capture({ ...page, file_path: join(repo, 'src', 'plan.html') });
    expect(saved).toHaveLength(1);
  });

  it('mirrors a plan the harness demands', async () => {
    const plan = join(home, '.claude', 'plans', 'x.md');
    expect(await capture({ file_path: plan, content: 'step one' })).toEqual([]);
    expect(saved).toMatchObject([{ text: 'step one', path: plan, kind: 'harness' }]);
  });

  it('does not refuse a tracked file or one the person named', async () => {
    writeFileSync(join(repo, 'TODO.md'), 'x');
    execFileSync('git', ['-C', repo, 'add', 'TODO.md']);
    expect(await capture({ file_path: join(repo, 'TODO.md'), content: 'y' })).toEqual([]);
    expect(await capture(resume(), { named: (file) => file === 'RESUME.md' })).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('keeps the file names of a message, and nothing else of it', () => {
    const session = { provider: 'kimi', sessionId: 's1' };
    const env = { HOME: home };
    rememberNamedFiles(session, 'my secret wish: put it into docs/Notes.md, then TODO', env);
    expect(isNamedFile(session, 'notes.md', env)).toBe(true);
    expect(isNamedFile(session, 'TODO', env)).toBe(true);
    expect(isNamedFile(session, 'RESUME.md', env)).toBe(false);
    expect(isNamedFile({ ...session, sessionId: 's2' }, 'notes.md', env)).toBe(false);
    const kept = readFileSync(join(home, '.cache/cleo/side-files/kimi-s1.names'), 'utf-8');
    expect(kept).toBe('notes.md\ntodo\n');
  });

  it('keeps files written beside every project in the last one the session worked in', async () => {
    const session = { provider: 'codex', sessionId: 's1' };
    const env = { HOME: home };
    const other = join(root, 'other');
    for (const project of [repo, other]) mkdirSync(join(project, '.cleo'), { recursive: true });
    expect(projectOfSession(session, null, env)).toBeNull();
    expect(projectOfSession(session, repo, env)).toBe(repo);
    expect(projectOfSession(session, other, env)).toBe(other);
    expect(projectOfSession(session, null, env)).toBe(other);
    expect(projectOfSession({ ...session, sessionId: 's2' }, null, env)).toBeNull();
    rmSync(other, { recursive: true });
    expect(projectOfSession(session, null, env)).toBeNull();
  });

  it('stores nothing from a notes vault that git keeps', async () => {
    mkdirSync(join(repo, '.obsidian'));
    expect(await capture(resume())).toEqual([]);
    expect(saved).toEqual([]);
    expect(lines()).toMatchObject([{ result: 'counted', reason: 'personal' }]);
  });

  it('leaves source files and secret files without a trace', async () => {
    await capture({ file_path: join(repo, 'a.ts'), content: 'x' });
    await capture({ file_path: join(repo, '.env'), content: 'A=1' });
    expect(readdirSync(home)).toEqual([]);
  });
});
