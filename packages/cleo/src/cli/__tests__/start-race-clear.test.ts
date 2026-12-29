import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  holder,
  insert,
  leaveRow,
  notes,
  query,
  root,
  shell,
  useSharedConversation,
} from './helpers/start-race.js';

/**
 * T15876: `session start --agent worker` in the lead's conversation. An older release moved the
 * conversation to the worker without a word; `bindTerminalToSession` alone still writes those rows.
 */
describe('a worker that starts by name only in the lead’s conversation', () => {
  useSharedConversation();

  it.each([
    ['from the start', 'export CLEO_AGENT_ID=lead &&', false],
    ['only after /clear', '', false],
    ['from the start, beside another agent', 'export CLEO_AGENT_ID=lead &&', true],
  ])(
    'keeps a lead that exported its name in its session after /clear, named %s',
    async (_when, named, peer) => {
      if (peer) await insert('ses_20260101000300_dddddd', 'peer', Date.now());
      const lead = `${named} cleo session start --agent lead >&2 && cleo claim T7001 >&2`;
      const cleared = 'export CLEO_AGENT_ID=lead CLAUDE_CODE_SESSION_ID=race-cleared';
      const reads = ['briefing', 'session status', 'current'].map((read) => `cleo ${read} >&2`);
      const save = 'cleo update T7000 --note cleared';
      const again = 'export CLAUDE_CODE_SESSION_ID=race-cleared-again';
      const wrote = await shell(
        [
          lead,
          cleared,
          ...reads,
          `${save} >first.json`,
          'cat first.json >&2',
          again,
          ...reads,
          save,
        ].join(' && '),
      );
      expect(wrote.code, wrote.label).toBe(0);
      const own = holder('T7001');
      expect(own).toBeTruthy();
      expect(wrote.body.meta.sessionId, wrote.label).toBe(own);
    },
    180_000,
  );

  it.each([
    ['before', 'CLEO_AGENT_ID=lead'],
    ['after', 'CLEO_AGENT_ID=lead'],
    ['before', 'unnamed=1'],
  ])(
    'keeps the lead in its session when a refused copy tried %s its /clear and still runs, started with %s',
    async (when, named) => {
      // The copy tries in the old conversation, then after a /clear of its own.
      const tries =
        'cleo update T7000 --note copy >copy1.json; export CLAUDE_CODE_SESSION_ID=race-copy; cleo update T7000 --note copy >copy2.json; touch tried; exec sleep 60';
      const copy = `CLEO_AGENT_ID=lead CLAUDE_CODE_SESSION_ID=race-conversation ./claude -c '${tries}' >&2 & while [ ! -e tried ]; do sleep 0.1; done`;
      const clear = 'export CLEO_AGENT_ID=lead CLAUDE_CODE_SESSION_ID=race-cleared';
      const wrote = await shell(
        [
          `trap 'kill %1' EXIT; export ${named}`,
          'cleo session start --agent lead >&2; cleo claim T7001 >&2',
          ...(when === 'before' ? [copy, clear] : [clear, copy]),
          'cleo update T7001 --note cleared',
        ].join('\n'),
      );
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
      for (const name of ['copy1.json', 'copy2.json'])
        expect(JSON.parse(readFileSync(join(root, name), 'utf8')).success, name).toBe(false);
      expect(query('SELECT id FROM tasks_sessions'), wrote.label).toHaveLength(1);
      expect(String(notes())).not.toContain('copy');
    },
    180_000,
  );

  it('lets a second process write in an unnamed session, without recording it beside the live one', async () => {
    const wrote = await shell(
      [
        'cleo session start >&2; cleo claim T7001 >&2',
        './claude -c "cleo update T7000 --note second >second.json; true"',
        'cleo update T7001 --note first',
      ].join('\n'),
    );
    expect(wrote.code, wrote.label).toBe(0);
    const second = JSON.parse(readFileSync(join(root, 'second.json'), 'utf8'));
    expect(second.meta.sessionId, JSON.stringify(second)).toBe(holder('T7001'));
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
    const rows = query(
      "SELECT DISTINCT substr(binding_key, 1, instr(binding_key, '|') - 1) AS process FROM session_terminal_bindings WHERE key_kind = 'harness'",
    );
    expect(rows).toHaveLength(1);
  }, 180_000);

  it.each([
    ['lead', 'name'],
    ['copy', 'name'],
    ['lead', 'session id'],
    ['copy', 'session id'],
  ] as const)(
    'gives a dead lead’s session to the %s when it acts first by its %s, never to both',
    async (winner, by) => {
      const named = { CLEO_AGENT_ID: 'lead' };
      const lead = await shell('cleo session start --agent lead >&2; cleo claim T7001', named);
      expect(lead.code, lead.label).toBe(0);
      const env = by === 'name' ? named : { CLEO_SESSION_ID: String(holder('T7001')) };
      const other = winner === 'lead' ? 'copy' : 'lead';
      const wait = (name: string) => `while [ ! -e ${name} ]; do sleep 0.1; done`;
      const act = (name: string) =>
        `cleo update T7000 --note ${name} >${name}.json; echo $? >${name}.code`;
      const run = (name: string) =>
        shell(
          `echo $$ >${name}.pid; ${wait(`${name}.go`)}; ${act(name)}; touch ${name}.done; ${wait(`${name}.stop`)}`,
          env,
        );
      const at = (name: string) => join(root, name);
      const seen = (name: string) =>
        vi.waitFor(() => expect(existsSync(at(name))).toBe(true), 60_000);
      const both = [run('lead'), run('copy')];
      try {
        await seen('copy.pid');
        await vi.waitFor(() => expect(readFileSync(at('copy.pid'), 'utf8')).toMatch(/\d\n/), 5_000);
        leaveRow(Number(readFileSync(at('copy.pid'), 'utf8')));
        for (const name of [winner, other]) {
          writeFileSync(at(`${name}.go`), '');
          await seen(`${name}.done`);
        }
        const said = (name: string) => readFileSync(at(`${name}.json`), 'utf8');
        expect(readFileSync(at(`${winner}.code`), 'utf8').trim(), said(winner)).toBe('0');
        expect(readFileSync(at(`${other}.code`), 'utf8').trim(), said(other)).toBe('27');
        const { fix } = JSON.parse(said(other)).error;
        expect(fix).toContain(`pid ${readFileSync(at(`${winner}.pid`), 'utf8').trim()}`);
        expect(fix).toContain('close it, then repeat this command');
      } finally {
        for (const name of ['lead', 'copy'])
          for (const step of ['go', 'stop']) writeFileSync(at(`${name}.${step}`), '');
        await Promise.all(both);
      }
      const back = await shell('cleo update T7001 --note back', env);
      expect(back.code, back.label).toBe(0);
      expect(back.body.meta.sessionId, back.label).toBe(holder('T7001'));
    },
    180_000,
  );

  it.each(
    (['at the same time', 'one after the other'] as const).flatMap((when) =>
      [true, false].flatMap((old) => [undefined, 'lead'].map((name) => [when, old, name] as const)),
    ),
  )(
    'lets one of two write by the exported id %s once the lead died, with a row of an older release: %s, named %s',
    async (when, old, name) => {
      const env = { CLEO_AGENT_ID: 'lead' };
      const lead = await shell(
        'cleo session start --agent lead --field /data/id >lead.id; cleo claim T7001',
        env,
      );
      expect(lead.code, lead.label).toBe(0);
      const row = spawn('sleep', ['120']);
      try {
        if (old) leaveRow(row.pid ?? 0);
        const wait = (file: string) => `while [ ! -e ${file} ]; do sleep 0.05; done`;
        const act = (self: string, other: string, first: string) =>
          shell(
            `read CLEO_SESSION_ID <lead.id; export CLEO_SESSION_ID; touch ${self}.up; ${wait(first)}; cleo update T7000 --note ${self}; code=$?; touch ${self}.done; ${wait(`${other}.done`)}; exit $code`,
            { CLEO_AGENT_ID: name },
          );
        const both = await Promise.all([
          act('one', 'two', 'two.up'),
          act('two', 'one', when === 'at the same time' ? 'one.up' : 'one.done'),
        ]);
        const label = both.map((one) => one.label).join('\n');
        const codes = both.map((one) => one.code);
        expect(when === 'at the same time' ? codes.sort() : codes, label).toEqual([0, 27]);
        expect(
          both.map((_, i) => String(notes()).includes([': one', ': two'][i] ?? '')).sort(),
          label,
        ).toEqual([false, true]);
      } finally {
        row.kill();
      }
    },
    180_000,
  );
});
