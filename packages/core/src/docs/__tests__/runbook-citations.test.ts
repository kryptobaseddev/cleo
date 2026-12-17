/**
 * Runbook parsing and the citation lint (T15039).
 *
 * @task T15039
 */

import { describe, expect, it } from 'vitest';
import { type CitationLookups, checkCitations } from '../citation-check.js';
import { parseRunbook } from '../runbook.js';

describe('parseRunbook', () => {
  it('reads each fenced block as a command and the Schedule line', () => {
    const body = [
      '# Nightly sweep',
      '',
      'Schedule: hourly at :05 (cron 5 * * * *)',
      '',
      '```sh',
      'cleo find "stale claim" --all',
      '```',
      '',
      '```sql',
      'SELECT id FROM tasks_tasks',
      "WHERE status = 'active';",
      '```',
    ].join('\n');
    expect(parseRunbook(body)).toEqual({
      schedule: 'hourly at :05 (cron 5 * * * *)',
      commands: [
        'cleo find "stale claim" --all',
        "SELECT id FROM tasks_tasks\nWHERE status = 'active';",
      ],
    });
  });

  it('takes the schedule from a Schedule heading and ignores one inside a code block', () => {
    const body = '```sh\necho schedule: never\n```\n\n## Schedule\n\nafter every reboot\n';
    expect(parseRunbook(body)).toEqual({
      schedule: 'after every reboot',
      commands: ['echo schedule: never'],
    });
  });

  it('has no schedule and no commands for plain prose', () => {
    expect(parseRunbook('Just words.')).toEqual({ schedule: null, commands: [] });
  });
});

function lookups(over: Partial<CitationLookups> = {}): CitationLookups {
  return {
    taskExists: async (id) => ['T4012', 'T5000'].includes(id),
    taskHasRunbook: async (id) => id === 'T5000',
    docExists: async (slug) => slug === 'email-system-runbook',
    pathExists: (path) => path === 'packages/core/src/docs/runbook.ts',
    ...over,
  };
}

describe('checkCitations', () => {
  it('flags a procedure placed in a task that carries no runbook (the T4012 handoff)', async () => {
    const { findings } = await checkCitations(
      'Run the sweep query in T4012 after restart.',
      lookups(),
    );
    expect(findings).toEqual([
      expect.objectContaining({ line: 1, kind: 'runbook', cited: 'T4012' }),
    ]);
    expect(findings[0]?.fix).toBe('cleo docs add T4012 --type runbook --slug <name> --content -');
  });

  it('passes a procedure in a task that carries a runbook, either phrasing', async () => {
    const text = "The sweep query is in T5000.\nT5000's restart command runs it.";
    expect((await checkCitations(text, lookups())).findings).toEqual([]);
  });

  it('flags a task id no task carries once, not again as a runbook', async () => {
    const { findings, checked } = await checkCitations('See the commands in T9999.', lookups());
    expect(findings).toEqual([expect.objectContaining({ kind: 'task', cited: 'T9999' })]);
    expect(checked.task).toBe(1);
  });

  it('flags a docs fetch slug and a backticked path that do not exist', async () => {
    const text = [
      'cleo docs fetch email-system-runbook',
      'cleo docs fetch payments-runbook',
      'Edit `packages/core/src/docs/runbook.ts` and `scripts/gone.mjs`.',
    ].join('\n');
    const { findings } = await checkCitations(text, lookups());
    expect(findings.map((f) => [f.line, f.kind, f.cited])).toEqual([
      [2, 'doc', 'payments-runbook'],
      [3, 'path', 'scripts/gone.mjs'],
    ]);
  });

  it('asks the store once per distinct citation', async () => {
    let calls = 0;
    const counted = lookups({
      taskExists: async () => {
        calls += 1;
        return true;
      },
    });
    await checkCitations('T4012 and T4012\nT4012 again', counted);
    expect(calls).toBe(1);
  });
});
