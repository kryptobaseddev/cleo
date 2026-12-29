import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { describe, expect, it } from 'vitest';
import {
  claim,
  cli,
  conversation,
  holder,
  insert,
  LEAD,
  leadSwitchesBack,
  line,
  notes,
  printed,
  query,
  root,
  shell,
  useSharedConversation,
  WORKER,
  workerIsIntact,
  write,
} from './helpers/start-race.js';

/**
 * T15876: `session start --agent worker` in the lead's conversation. An older release moved the
 * conversation to the worker without a word; `bindTerminalToSession` alone still writes those rows.
 */
describe('a worker that starts by name only in the lead’s conversation', () => {
  useSharedConversation();

  it('gives neither an inherited name nor the old conversation the lead’s session while it runs', async () => {
    // Each nested program is a process of its own, below the lead's, which still runs.
    const nested = (conversation: string, name: string) =>
      `CLAUDE_CODE_SESSION_ID=${conversation} ${root}/claude -c "cleo update T7000 --note ${name} >${name}.json; true" >&2`;
    const lead = await shell(
      [
        'export CLEO_AGENT_ID=lead',
        'cleo session start --agent lead >&2',
        'cleo claim T7001 >&2',
        nested('race-child', 'child'),
        'export CLAUDE_CODE_SESSION_ID=race-cleared',
        'cleo update T7001 --note cleared >&2',
        nested('race-child', 'child-after'),
        nested('race-conversation', 'old'),
        'cleo update T7001 --note still-lead',
      ].join(' && '),
    );
    expect(lead.code, lead.label).toBe(0);
    const own = holder('T7001');
    expect(lead.body.meta.sessionId, lead.label).toBe(own);
    for (const name of ['child', 'child-after', 'old']) {
      const answer = readFileSync(join(root, `${name}.json`), 'utf8');
      expect(JSON.parse(answer).success, `${name}: ${answer}`).toBe(false);
    }
    expect(String(notes())).not.toMatch(/child|old/);

    // The lead's process is gone: its old conversation gets the session back.
    const old = { CLEO_AGENT_ID: 'lead' };
    const first = await shell('cleo update T7000 --note back', old);
    const command = first.code === 0 ? 'true' : `cleo session resume ${own}`;
    if (first.code !== 0) expect(first.body.error.fix, first.label).toContain(command);
    const back = await shell(`${command} >&2 && cleo update T7001 --note back`, old);
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(own);
  }, 180_000);

  it.each([
    ['claude', 'CLAUDE_CODE_SESSION_ID', undefined],
    ['claude', 'CLAUDE_CODE_SESSION_ID', 'lead'],
    ['codex', 'CODEX_THREAD_ID', undefined],
    ['codex', 'CODEX_THREAD_ID', 'lead'],
  ])(
    'keeps a lead that exported its session id in its session after /clear: %s, %s, named %s',
    async (program, conversation, name) => {
      const caller = { CLAUDE_CODE_SESSION_ID: undefined, [conversation]: 'race-first' };
      const wrote = await shell(
        [
          // No start inside $(…): that forks a second process of the harness.
          'cleo session start --agent lead --field /data/id > lead.id && read id < lead.id',
          'cleo claim T7001 >&2',
          `export CLEO_SESSION_ID=$id ${conversation}=race-cleared${name ? ` CLEO_AGENT_ID=${name}` : ''}`,
          ...['briefing', 'session status', 'current'].map((read) => `cleo ${read} >&2`),
          'cleo update T7001 --note cleared',
        ].join(' && '),
        caller,
        program,
      );
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
      // Its process is gone. Changed by T16276: a helper inherits the exported id too, so another
      // conversation continues the session only after the resume that its refusal names.
      const id = String(holder('T7001'));
      const later = { ...caller, [conversation]: 'race-other', CLEO_SESSION_ID: id };
      const refused = await shell('cleo update T7000 --note other', later, program);
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${id}'`);
      expect(notes()).not.toContain('other');
      const other = await shell(
        `cleo session resume ${id} >&2 && cleo update T7000 --note other`,
        later,
        program,
      );
      expect(other.code, other.label).toBe(0);
      expect(other.body.meta.sessionId, other.label).toBe(id);
      expect(holder('T7001')).toBe(id);
    },
    180_000,
  );

  it('gives the claims back after /clear, with the printed command, in the running process', async () => {
    const wrote = await shell(
      "cleo session start --agent lead >&2 && cleo claim T7001 >&2 && export CLAUDE_CODE_SESSION_ID=race-cleared && cleo update T7000 --note cleared >first.json && $(grep -o 'cleo session resume ses_[0-9a-z_]*' first.json) >&2 && cleo update T7001 --note back",
    );
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
    expect(line(wrote, 'W_SESSION_ACTING') ?? '', wrote.label).not.toContain(
      'without an agent name',
    );
  }, 180_000);

  it.each([
    undefined,
    'lead',
  ])('names the earlier lead and a way back after a codex thread changed, named %s', async (name) => {
    const wrote = await shell(
      [
        'cleo session start --agent lead >&2 && cleo claim T7001 >&2',
        `export CODEX_THREAD_ID=race-codex-new${name ? ` CLEO_AGENT_ID=${name}` : ''}`,
        '{ cleo update T7000 --note refused >refused.json; cat refused.json >&2; }',
        "eval $(grep -o 'export CLEO_SESSION_ID=ses_[0-9a-z_]*' refused.json)",
        'cleo update T7001 --note back',
      ].join(' && '),
      { CLAUDE_CODE_SESSION_ID: undefined, CODEX_THREAD_ID: 'race-codex' },
      'codex',
    );
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
    const refused = JSON.parse(readFileSync(join(root, 'refused.json'), 'utf8'));
    expect(refused.error.fix).toContain("(agent 'lead')");
    expect(String(notes())).not.toContain('refused');
  }, 180_000);

  it('gives another harness a command that works at once after its conversation changed', async () => {
    const codex = { CLAUDE_CODE_SESSION_ID: undefined, CODEX_THREAD_ID: 'race-codex' };
    const refused = await shell(
      'cleo session start --agent lead >&2 && cleo claim T7001 >&2 && export CODEX_THREAD_ID=race-codex-new && cleo update T7000 --note cleared',
      codex,
      'codex',
    );
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    const [command = ''] = printed(refused.body.error.fix);
    const next = await shell(
      `${command} >&2 && cleo update T7000 --note cleared`,
      { ...codex, CODEX_THREAD_ID: 'race-codex-new' },
      'codex',
    );
    expect(next.code, next.label).toBe(0);
  }, 180_000);

  it('prints only commands that run where they are printed', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const elsewhere = 'env:CLAUDE_CODE_SESSION_ID=race-earlier';
    const row = { source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' } as const;
    await bindTerminalToSession(LEAD, root, [{ key: elsewhere, ...row }]);
    // With work of its own: the printed starts below give the caller a session, and one without
    // claims would then be its second one.
    await claim('T7001', LEAD);
    // Unknown liveness: unbound write, taken name, another session's end and resume.
    for (const text of [
      'cleo update T7000 --note unbound',
      'cleo session start --agent lead',
      `cleo session end --session ${LEAD}`,
      `cleo session resume ${LEAD}`,
      `CLEO_SESSION_ID=${LEAD} cleo update T7000 --note crossed`,
    ]) {
      const refused = await shell(text);
      expect(refused.code, refused.label).not.toBe(0);
      expect(refused.label).not.toMatch(/Session ses_\S+ started/);
      expect(refused.body.error.fix, refused.label).not.toMatch(/<[a-z ]+>/);
      const commands = printed(refused.body.error.fix);
      expect(commands.length, refused.label).toBeGreaterThan(0);
      for (const command of commands) {
        const ran = await shell(command);
        expect(ran.code, `${text}\n${ran.label}`).toBe(0);
      }
    }
    // The same taken name once its holder is proven gone.
    await bindTerminalToSession(LEAD, root, [
      {
        key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${elsewhere}`,
        source: 'process',
        kind: 'harness',
      },
    ]);
    const taken = await shell('cleo session start --agent lead');
    expect(taken.code, taken.label).not.toBe(0);
    expect(taken.body.error.fix, taken.label).toContain(`cleo session resume ${LEAD}`);
    for (const command of printed(taken.body.error.fix)) {
      const ran = await shell(command);
      expect(ran.code, `${command}\n${ran.label}`).toBe(0);
    }
  }, 300_000);

  it('does not trust the check of a holder the conversation has since moved from', async () => {
    const lead = (await cli('session', 'start', '--agent', 'lead')).body.data.id;
    await insert(WORKER, 'worker', Date.now() + 1000);
    await claim('T7001', WORKER);
    // Another release writes the row without knowing the mark.
    query(
      `INSERT INTO session_terminal_bindings (binding_key, key_source, key_kind, session_id, bound_by_provider, bound_at) SELECT binding_key || '|session:' || session_id, key_source, key_kind, session_id, bound_by_provider, bound_at FROM session_terminal_bindings WHERE binding_key = '${conversation}' RETURNING session_id`,
    );
    query(
      `UPDATE session_terminal_bindings SET session_id = '${WORKER}' WHERE binding_key NOT LIKE '%|session:%' RETURNING session_id`,
    );
    const refused = await cli(...write);
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    await leadSwitchesBack(`cleo session resume ${lead}`, lead);
    workerIsIntact();
  }, 180_000);
});
