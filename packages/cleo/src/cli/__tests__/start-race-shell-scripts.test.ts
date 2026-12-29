import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  holder,
  kept,
  named,
  query,
  root,
  run,
  shell,
  useSharedConversation,
} from './helpers/start-race.js';

/** Scripts of a named agent, each in a shell of its own, below no agent program (T16461). */
describe('T16461: a named session that only shell scripts run', () => {
  useSharedConversation();

  /** `text` as a script file: unlike `-c`, its shell is the one CLEO records under an agent name. */
  const script = (text: string, caller: NodeJS.ProcessEnv = {}) => {
    writeFileSync(join(root, 'step.sh'), `${text}\nexit $?\n`);
    return run(['/bin/bash', join(root, 'step.sh')], {
      ...named,
      PATH: `${root}/bin:${process.env['PATH']}`,
      CLAUDE_CODE_SESSION_ID: undefined,
      ...caller,
    });
  };
  const bindings = () => query('SELECT * FROM session_terminal_bindings ORDER BY rowid');

  it('keeps the session it names after one command without CI', async () => {
    const started = await script('cleo session start --agent lead', { CI: '1' });
    expect(started.code, started.label).toBe(0);
    const id = started.body.data.id;
    const caller = { CLEO_SESSION_ID: id };

    const before = bindings();
    const signIn = await script('cleo current', { ...caller, CI: undefined });
    expect(signIn.code, signIn.label).toBe(0);
    expect(bindings()).toEqual(before);

    const wrote = await script('cleo update T7000 --note after', { ...caller, CI: '1' });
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
});
