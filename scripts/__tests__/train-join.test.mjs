import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { MEMBER_TESTS, refusals } from '../train-join.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('train-join (T16451)', () => {
  const member = (name, ...statuses) => ({ name, sha: 'abc', statuses });
  const sha = (digit) => digit.repeat(40);
  const own = (state, base = sha('0')) => ({
    context: MEMBER_TESTS,
    state,
    description: `3 test files (0 never run in CI), types, base ${base}`,
    target_url: 'https://run',
  });
  // Main holds 0. Member 'abc' is built on its own older commit 1, 'top' on 'abc', 'other' on 2.
  const history = {
    main: [sha('0')],
    abc: [sha('1')],
    top: ['abc', sha('1')],
    other: [sha('2')],
    sibling: [sha('2')],
    [sha('2')]: [sha('0')],
  };
  const contains = (ancestor, commit) => ancestor === commit || history[commit].includes(ancestor);
  const judge = (members) => refusals(members, ['main'], contains);

  it('lets a member with green tests join and names each other one', () => {
    expect(judge([member('#1', own('success'))])).toEqual([]);
    const refused = judge([
      member('#1', own('success')),
      member('#2', own('failure')),
      member('task/T3', { context: 'CI', state: 'success' }),
    ]);
    expect(refused).toEqual([
      expect.stringMatching(/^#2: its own tests are red \(https:\/\/run\) at abc\./),
      expect.stringMatching(/^task\/T3: its own tests did not run at abc\./),
    ]);
  });

  it('refuses a status that measured from an older commit of the member itself', () => {
    const older = member('#1', own('success', sha('1')));
    const refusal = [
      expect.stringMatching(/^#1: its own tests measured only the change since 1{40}/),
    ];
    expect(judge([older])).toEqual(refusal);
    // A member stacked on it contains that commit too and does not vouch for it.
    const top = { ...member('#2', own('success')), sha: 'top' };
    expect(judge([older, top])).toEqual(refusal);
    // A member stacked on another one is measured from that one.
    const other = { ...member('#3', own('success')), sha: 'other' };
    expect(judge([member('#1', own('success', sha('2'))), other])).toEqual([]);
    // Two members on the same unknown commit do not vouch for each other.
    const sibling = { ...member('#4', own('success', sha('2'))), sha: 'sibling' };
    const pair = [sibling, { ...sibling, name: '#5', sha: 'other' }];
    expect(judge(pair)).toHaveLength(2);
    expect(judge([...pair, { ...member('#6', own('success')), sha: sha('2') }])).toEqual([]);
    const unnamed = { ...own('success'), description: 'types against main' };
    expect(judge([member('#1', unnamed)])).toEqual([
      expect.stringContaining('do not say from which commit'),
    ]);
  });

  it('takes a red member that the lead excepts, and one stacked on it', () => {
    const large = { ...member('#1', own('failure')), sha: 'other' };
    const stacked = { ...member('#2', own('success', sha('2'))), sha: 'sibling' };
    expect(judge([large, stacked])).toHaveLength(2);
    expect(refusals([large, stacked], ['main'], contains, new Map([['#1', 'too large']]))).toEqual(
      [],
    );
  });

  it('a joined tree runs no tests and its status is none of a member', () => {
    const wf = parseYaml(readFileSync(path.join(ROOT, '.github/workflows/repeat-run.yml'), 'utf8'));
    const [{ run }] = wf.jobs['report-changed-tests'].steps;
    const report = (JOINED) =>
      spawnSync('bash', ['-c', `gh() { printf '%s\\n' "$@"; }\n${run}`], {
        encoding: 'utf8',
        env: {
          ...process.env,
          JOINED,
          COUNT: '123',
          NEAR: '1234',
          NOT_RUN: '10',
          BASE: sha('0'),
          STATE: 'success',
        },
      }).stdout;
    expect(report('true')).not.toContain(MEMBER_TESTS);
    expect(report('true')).toContain('context=Joined tree');
    const description = report('false').match(/^description=(.*)$/m)[1];
    expect(description.length).toBeLessThanOrEqual(140);
    expect(judge([member('#1', { context: MEMBER_TESTS, state: 'success', description })])).toEqual(
      [],
    );
  });

  it('reads the status that repeat-run.yml writes, from a job that runs no tested code', () => {
    const wf = parseYaml(readFileSync(path.join(ROOT, '.github/workflows/repeat-run.yml'), 'utf8'));
    const { permissions, steps } = wf.jobs['report-changed-tests'];
    expect(permissions).toEqual({ statuses: 'write' });
    expect(steps).toHaveLength(1);
    expect(steps[0].run).toContain(`context='${MEMBER_TESTS}'`);
    expect(steps[0].run).toMatch(/, base \$BASE"$/m);
    expect(steps[0].env.BASE).toContain('outputs.base');
    expect(wf.jobs['changed-tests'].permissions).toBeUndefined();
  });
});
