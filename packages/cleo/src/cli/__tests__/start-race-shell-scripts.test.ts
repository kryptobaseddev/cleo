import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  holder,
  kept,
  named,
  notes,
  query,
  root,
  run,
  seen,
  shell,
  until,
  useSharedConversation,
} from './helpers/start-race.js';

/** Scripts of a named agent, each in a process of its own (T16461). */
describe('T16461: a named session that only scripts run', () => {
  useSharedConversation();

  /** `text` as a script file: unlike `-c`, its process is the one CLEO records under an agent name. */
  const script = (text: string, caller: NodeJS.ProcessEnv = {}, program = '/bin/bash') => {
    writeFileSync(join(root, 'step.sh'), `${text}\nexit $?\n`);
    return run([program, join(root, 'step.sh')], {
      ...named,
      PATH: `${root}/bin:${process.env['PATH']}`,
      CLAUDE_CODE_SESSION_ID: undefined,
      ...caller,
    });
  };
  const bindings = () => query('SELECT * FROM session_terminal_bindings ORDER BY rowid');

  it.each([
    'bash',
    'plainsh',
  ])('keeps the session it names after one command without CI: %s', async (name) => {
    // Any other program than a shell, such as node, is recorded as a host.
    const program = name === 'bash' ? '/bin/bash' : join(root, name);
    const started = await script('cleo session start --agent lead', { CI: '1' }, program);
    expect(started.code, started.label).toBe(0);
    const id = started.body.data.id;
    const caller = { CLEO_SESSION_ID: id };

    const before = bindings();
    const signIn = await script('cleo current', { ...caller, CI: undefined }, program);
    expect(signIn.code, signIn.label).toBe(0);
    expect(bindings()).toEqual(before);

    const wrote = await script('cleo update T7000 --note after', { ...caller, CI: '1' }, program);
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(id);
  }, 180_000);

  it('writes in the script that took the id with $(…), whose shell is gone', async () => {
    const wrote = await script(
      'export CLEO_SESSION_ID=$(cleo session start --agent lead --field /data/id) && cleo claim T7001',
    );
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
  }, 180_000);

  it('refuses everyone else who has its id', async () => {
    const started = await script('cleo session start --agent lead >&2 && cleo claim T7001');
    expect(started.code, started.label).toBe(0);
    const id = String(holder('T7001'));
    const caller = { ...named, CLEO_SESSION_ID: id };
    const before = kept();
    const write = 'cleo update T7000 --note foreign';
    const others = {
      'another conversation': () => shell(write, { ...caller, CLAUDE_CODE_SESSION_ID: 'race-x' }),
      'an agent program without a conversation id': () =>
        shell(write, { ...caller, CLAUDE_CODE_SESSION_ID: undefined }, 'kimi'),
      'a script with another agent name': () =>
        script(write, { ...caller, CLEO_AGENT_ID: 'other' }),
    };
    for (const [who, tries] of Object.entries(others)) {
      const refused = await tries();
      expect(refused.body.error?.codeName, `${who}: ${refused.label}`).toBe('E_SESSION_UNBOUND');
      expect(kept(), who).toEqual(before);
    }
  }, 180_000);

  it('is refused in a session that an agent program ran, with the way back', async () => {
    const started = await shell('cleo session start --agent lead >&2 && cleo claim T7001', named);
    expect(started.code, started.label).toBe(0);
    const id = String(holder('T7001'));
    const refused = await script('cleo update T7000 --note script', { CLEO_SESSION_ID: id });
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${id}'`);
  }, 180_000);

  it('writes below the agent program that resumed the session, and nobody else does', async () => {
    const started = await script('cleo session start --agent lead >&2 && cleo claim T7001');
    expect(started.code, started.label).toBe(0);
    const id = String(holder('T7001'));
    writeFileSync(join(root, 'child.sh'), 'cleo update T7000 --note "$1"\nexit $?\n');
    const caller = { ...named, CLAUDE_CODE_SESSION_ID: undefined, CLEO_SESSION_ID: id };
    const running = shell(
      `cleo session resume ${id} >&2 && touch up; ${until('go')}; ./kimi -c 'cleo update T7000 --note nested; exit $?' >nested.json; ./plainsh child.sh child`,
      caller,
      'codex',
    );
    try {
      await seen('up');
      const before = kept();
      const apart = await script('cleo update T7000 --note apart', caller);
      expect(apart.body.error?.codeName, apart.label).toBe('E_SESSION_AMBIGUOUS');
      expect(kept()).toEqual(before);
    } finally {
      writeFileSync(join(root, 'go'), '');
      await running;
    }
    const child = await running;
    expect(child.code, child.label).toBe(0);
    expect(child.body.meta.sessionId, child.label).toBe(id);
    const nested = JSON.parse(readFileSync(join(root, 'nested.json'), 'utf8'));
    expect(nested.success, JSON.stringify(nested)).toBe(false);
    expect(String(notes())).toContain('child');
    expect(String(notes())).not.toMatch(/apart|nested/);
  }, 180_000);

  it.each([
    ['its own conversation', ''],
    ['a new one after /clear', 'export CLAUDE_CODE_SESSION_ID=race-cleared; '],
  ])(
    'T16468: writes from scripts, one and two levels down, of a program with %s',
    async (_, change) => {
      writeFileSync(join(root, 'one.sh'), 'cleo update T7000 --note "$1"\nexit $?\n');
      writeFileSync(join(root, 'two.sh'), 'bash one.sh "$1"\nexit $?\n');
      // The name is gone in the scripts, as in a tool call that sets only the session id.
      const running = shell(
        `CLEO_AGENT_ID=lead cleo session start --agent lead --field /data/id >lead.id && export CLEO_SESSION_ID=$(cat lead.id) && CLEO_AGENT_ID=lead cleo claim T7001 >&2 && touch up; ${until('go')}; ${change}bash one.sh first >&2 && bash two.sh second`,
      );
      try {
        await seen('up');
        const id = String(holder('T7001'));
        const before = kept();
        const copy = await shell('bash one.sh copy', { CLEO_SESSION_ID: id });
        expect(copy.body.error?.codeName, copy.label).toBe('E_SESSION_AMBIGUOUS');
        expect(kept()).toEqual(before);
      } finally {
        writeFileSync(join(root, 'go'), '');
        await running;
      }
      const wrote = await running;
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
      expect(String(notes())).toMatch(/first[\s\S]*second/);
      expect(String(notes())).not.toContain('copy');
    },
    180_000,
  );
});
