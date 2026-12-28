/**
 * T16071 — a push to main compares its files with the newest earlier commit
 * whose own ci.yml run was green, not with the previous push. Otherwise a red
 * path-gated job on commit A is skipped on commit B, and B looks proven.
 *
 * The step's script runs against a real git history with a fake `gh` that
 * applies the step's own jq filter to a list of runs.
 *
 * @task T16071
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const ci = parseYaml(
  readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'),
);
const { steps, outputs } = ci.jobs.changes;
const baseStep = steps.find((s) => s.id === 'push-base');
const filterStep = steps.find((s) => s.id === 'filter');

describe('the comparison base of a push to main (T16071)', () => {
  let dir;
  let work;
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8' }).trim();
  const commit = (file) => {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), 'x\n');
    git('add', '.');
    git('-c', 'user.name=T', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', file);
    return git('rev-parse', 'HEAD');
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'ci-push-base-'));
    work = path.join(dir, 'work');
    mkdirSync(work);
    git('init', '-q', '--initial-branch=main');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Run the step as run number 10; `runs` is GitHub's answer, null for a failed call. */
  function choose(runs) {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const answer = path.join(dir, 'runs.json');
    writeFileSync(answer, JSON.stringify({ workflow_runs: runs }));
    const gh = runs ? `exec jq -r "$4" ${JSON.stringify(answer)}` : 'echo "{}"; exit 1';
    writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n${gh}\n`);
    chmodSync(path.join(bin, 'gh'), 0o755);
    const output = path.join(dir, 'output');
    writeFileSync(output, '');
    const r = spawnSync('bash', ['-e', '-c', baseStep.run], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        REPO: 'o/r',
        GITHUB_RUN_NUMBER: '10',
        GITHUB_OUTPUT: output,
      },
    });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(output, 'utf8');
    const base = /^base=(.*)$/m.exec(text)?.[1];
    return {
      base,
      green: /^green=(.*)$/m.exec(text)?.[1],
      // The diff paths-filter takes for a commit base.
      changed: git('diff', '--name-only', `${base}..HEAD`).split('\n'),
    };
  }

  it('keeps the files of a red commit in view of the green-looking commit after it', () => {
    const good = commit('README.md');
    commit('crates/cant-core/a.rs'); // red or cancelled: absent from the successful runs
    const head = commit('packages/core/b.ts');
    const { base, green, changed } = choose([
      { run_number: 12, head_sha: head }, // a later run, when an old one is re-run
      { run_number: 7, head_sha: good },
      { run_number: 5, head_sha: '0'.repeat(40) },
    ]);
    expect([base, green]).toEqual([good, good]);
    expect(changed).toEqual(['crates/cant-core/a.rs', 'packages/core/b.ts']);
  });

  it('counts every file as changed when no green commit can be read', () => {
    commit('README.md');
    commit('packages/core/b.ts');
    for (const runs of [[], null, [{ run_number: 7, head_sha: 'a'.repeat(40) }]]) {
      const { green, changed } = choose(runs);
      expect(green).toBeUndefined();
      expect(changed).toEqual(['README.md', 'packages/core/b.ts']);
    }
  });

  it('feeds the path filter and the scripts-test selection', () => {
    expect(baseStep.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(steps.indexOf(baseStep)).toBeLessThan(steps.indexOf(filterStep));
    expect(filterStep.with.base).toMatch(/\|\| steps\.push-base\.outputs\.base \|\| '' \}\}$/);
    expect(outputs.green_base).toBe(`\${{ steps.push-base.outputs.green }}`);
    const select = ci.jobs['scripts-tests'].steps.find((s) => s.id === 'select');
    expect(select.env.BASE_SHA).toContain('|| needs.changes.outputs.green_base');
  });
});
