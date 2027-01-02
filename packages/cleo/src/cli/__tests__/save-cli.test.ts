/**
 * `cleo save` in a fresh shell without a session (T16577). Runs the BUILT CLI in a sandbox
 * project, skipped when it is not built.
 *
 * @task T16577
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'dist/cli/index.js');
const BINDING = ['CLAUDE_CODE_SESSION_ID', 'TMUX_PANE', 'CLAUDECODE'];

let sandbox: string;
let project: string;
let env: NodeJS.ProcessEnv;

function cleo(args: string[], options: { input?: string; agent?: string } = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: project,
    env: { ...env, ...(options.agent && { CLEO_AGENT_ID: options.agent }) },
    encoding: 'utf8',
    input: options.input ?? '',
    timeout: 60_000,
  });
  return { status: run.status, json: JSON.parse(run.stdout), stderr: run.stderr };
}

describe.skipIf(!existsSync(CLI))('cleo save', () => {
  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'cleo-t16577-cli-'));
    project = join(sandbox, 'project');
    const home = join(sandbox, 'home');
    mkdirSync(project);
    mkdirSync(home);
    env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(CLEO_|VITEST)/.test(key) && !BINDING.includes(key),
      ),
    );
    Object.assign(env, {
      HOME: home,
      CLEO_HOME: join(home, '.cleo'),
      CLEO_STEWARD_UNIT_DISABLE: '1',
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CONFIG_HOME: join(home, '.config'),
      CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    });
    spawnSync('git', ['init', '-q', '.'], { cwd: project });
    expect(cleo(['init', '--quiet']).json.success).toBe(true);
  }, 120_000);

  afterAll(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  });

  it('keeps text from the argument or stdin, and gives it back by id', () => {
    const typed = cleo(['save', 'PR #12 waits, number 7 too'], { agent: 'helper' });
    expect(typed.status, typed.stderr).toBe(0);
    const text = '# State\n\nnext: "x" `y` $(z)\n';
    const piped = cleo(['save'], { agent: 'helper', input: text });
    expect(piped.json.data).toMatchObject({ agent: 'helper', replaced: typed.json.data.id });
    const shown = cleo(['save', '--show', piped.json.data.id]);
    expect(shown.json.data.text).toBe(text);
    expect(cleo(['save', '--list', '--agent', 'helper']).json.data.count).toBe(1);
    expect(cleo(['save', '--list', '--history', '--agent', 'helper']).json.data.count).toBe(2);
    expect(cleo(['save', '--list', '--task', 'T999999']).json.data).toEqual({
      count: 0,
      states: [],
      copies: { count: 0, files: [] },
    });
  }, 120_000);

  it('prints the evidence folder of a task, and makes none for an unknown one (T16581)', () => {
    const text = ['--title', 'A theme', '--description', 'A saga with a screen'];
    const added = cleo(['saga', 'create', ...text, '--acceptance', 'one|two|three|four|five']);
    expect(added.status, added.stderr).toBe(0);
    const id: string = added.json.data.created[0];
    const { status, json, stderr } = cleo(['save', '--evidence', id]);
    expect(status, stderr).toBe(0);
    expect(json.data).toEqual({ taskId: id, path: expect.stringContaining('evidence') });
    expect(existsSync(json.data.path)).toBe(true);
    expect(cleo(['save', '--evidence', 'T999999']).status).toBe(4);
  }, 120_000);

  it('lists the files the hook kept apart, and forgets them only with --yes', () => {
    const text = 'kept from the hook';
    const event = {
      session_id: 's1',
      cwd: project,
      tool_name: 'Write',
      tool_input: { file_path: join(project, 'notes', 'RESUME.md'), content: text },
    };
    const refused = cleo(['hook', 'side-file', '--provider', 'claude-code'], {
      input: JSON.stringify(event),
    });
    expect(refused.json.hookSpecificOutput.permissionDecision).toBe('deny');
    const listed = () => cleo(['save', '--list']).json.data;
    const before = listed();
    expect(before.copies).toMatchObject({ count: 1, files: [{ kind: 'resume', sessionId: 's1' }] });
    expect(JSON.stringify(before.states)).not.toContain(text);
    const [{ id }] = before.copies.files;
    expect(cleo(['save', '--show', id]).json.data.text).toBe(text);
    const folder = join(project, 'notes');
    expect(cleo(['save', '--forget-folder', folder]).json.data).toMatchObject({
      count: 1,
      removed: false,
    });
    expect(listed().copies.count).toBe(1);
    expect(cleo(['save', '--forget-folder', folder, '--yes']).json.data.removed).toBe(true);
    expect(listed().copies.count).toBe(0);
  }, 180_000);

  it('comes first in cleo resume, below the goal, and is named in briefing and session start', () => {
    const { id } = cleo(['save', 'next: release'], { agent: 'resumer' }).json.data;
    const { data } = cleo(['resume', '--no-prs', '--no-mbx'], { agent: 'resumer' }).json;
    const above = ['notice', 'goal', 'summary'];
    expect(Object.keys(data).filter((key) => !above.includes(key))[0]).toBe('savedStates');
    expect(data.savedStates.own).toMatchObject({ text: 'next: release' });
    expect(data.savedStates.own.read).toContain(id);
    for (const command of [['briefing'], ['session', 'start']])
      expect(cleo(command, { agent: 'resumer' }).json.data.savedStates.own).toMatchObject({
        text: 'next: release',
        read: `cleo save --show ${id}`,
      });
  }, 120_000);

  it('reads stdin for -, takes a text that starts with a dash, and drops no word', () => {
    const textOf = (run: ReturnType<typeof cleo>) =>
      cleo(['save', '--show', run.json.data.id]).json.data.text;
    expect(textOf(cleo(['save', '-'], { input: 'from the pipe' }))).toBe('from the pipe');
    for (const text of ['- next: merge', '---\nnext: merge\n---', '--field is the flag'])
      expect(textOf(cleo(['save', text]))).toBe(text);
    const before = cleo(['save', '--list', '--history']).json.data.count;
    const loose = cleo(['save', 'next:', 'merge', '#12']);
    expect(loose.status).toBe(6);
    expect(loose.json.success).toBe(false);
    expect(cleo(['save', '--list', '--history']).json.data.count).toBe(before);
  }, 180_000);

  it('keeps both saves of one agent that come at once, one after the other', async () => {
    const save = (text: string) =>
      new Promise<{ id: string; replaced?: string }>((done, fail) => {
        const child = spawn(process.execPath, [CLI, 'save', text], {
          cwd: project,
          env: { ...env, CLEO_AGENT_ID: 'twice' },
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        let answer = '';
        child.stdout.on('data', (chunk) => {
          answer += chunk;
        });
        child.on('error', fail);
        child.on('close', () => {
          try {
            done(JSON.parse(answer).data);
          } catch {
            fail(new Error(`no answer: ${answer}`));
          }
        });
      });
    const [one, two] = await Promise.all([save('one'), save('two')]);
    const [first, second] = one.replaced ? [two, one] : [one, two];
    expect(first.replaced).toBeUndefined();
    expect(second.replaced).toBe(first.id);
    const kept = cleo(['save', '--list', '--history', '--agent', 'twice']).json.data;
    expect(kept.count).toBe(2);
  }, 120_000);

  it('is there after a hard stop right behind the answer', async () => {
    const child = spawn(process.execPath, [CLI, 'save', 'before the stop'], {
      cwd: project,
      env: { ...env, CLEO_AGENT_ID: 'stopped' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const id = await new Promise<string>((done, fail) => {
      let answer = '';
      child.on('error', fail);
      child.on('close', () => fail(new Error(`no answer: ${answer}`)));
      child.stdout.on('data', (chunk) => {
        answer += chunk;
        if (!answer.includes('\n')) return;
        child.kill('SIGKILL');
        done(JSON.parse(answer).data.id);
      });
    });
    expect(cleo(['save', '--show', id]).json.data.text).toBe('before the stop');
  }, 120_000);

  it('refuses nothing to save and an unknown id, and says what to do', () => {
    const empty = cleo(['save']);
    expect(empty.status).toBe(6);
    expect(empty.json.success).toBe(false);
    expect(cleo(['save', '--show', 'nope']).status).toBe(4);
  }, 60_000);
});
