import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { MEMBER_TESTS, refusals } from '../train-join.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('train-join (T16451)', () => {
  const member = (name, ...statuses) => ({ name, sha: 'abc', statuses });
  const own = (state) => ({ context: MEMBER_TESTS, state, target_url: 'https://run' });

  it('lets a member with green tests join and names each other one', () => {
    expect(refusals([member('#1', own('success'))])).toEqual([]);
    const refused = refusals([
      member('#1', own('success')),
      member('#2', own('failure')),
      member('task/T3', { context: 'CI', state: 'success' }),
    ]);
    expect(refused).toEqual([
      expect.stringMatching(/^#2: its own tests are red \(https:\/\/run\) at abc\./),
      expect.stringMatching(/^task\/T3: its own tests did not run at abc\./),
    ]);
  });

  it('reads the status that repeat-run.yml writes, from a job that runs no tested code', () => {
    const wf = parseYaml(readFileSync(path.join(ROOT, '.github/workflows/repeat-run.yml'), 'utf8'));
    const { permissions, steps } = wf.jobs['report-changed-tests'];
    expect(permissions).toEqual({ statuses: 'write' });
    expect(steps).toHaveLength(1);
    expect(steps[0].run).toContain(`context='${MEMBER_TESTS}'`);
    expect(wf.jobs['changed-tests'].permissions).toBeUndefined();
  });
});
