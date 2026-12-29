/**
 * A stable release skips its candidate round only for a proven canary of the
 * same commit (T16253). Every other case returns no proof.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { provenCanary } from '../canary-proof.mjs';

const SHA = 'a'.repeat(40);
const V = '2026.12.21-canary.3';
const RUN = { id: 7, head_branch: `v${V}`, head_sha: SHA, conclusion: 'success' };
const REPORT = { version: V, ok: true, checks: [{ name: 'install', ok: true }] };

/** `gh` with these runs and, per run id, this soak report. */
const gh = (runs, reports) => (args) => {
  if (args[0] === 'api') {
    const branch = /[?&]branch=([^&]+)/.exec(args[1])?.[1];
    return JSON.stringify({
      workflow_runs: runs.filter((r) => !branch || r.head_branch === branch),
    });
  }
  const report = reports[args[2]];
  if (!report) throw new Error('no artifact matches');
  expect(args[4]).toBe(
    `canary-soak-${runs.find((r) => String(r.id) === args[2]).head_branch.slice(1)}`,
  );
  writeFileSync(join(args[6], 'canary-soak.json'), JSON.stringify(report));
  return '';
};
const proof = (runs, reports = { 7: REPORT }) => provenCanary(SHA, gh(runs, reports), () => {});

describe('provenCanary (T16253)', () => {
  it('takes a canary of the same commit whose run and soak passed', () => {
    expect(proof([RUN])).toEqual({ version: V, runId: 7 });
  });

  it('takes a candidate tagged beside the CI of the same commit', () => {
    const version = '2026.12.26-rc.candidate.1';
    const run = { ...RUN, head_branch: `v${version}` };
    expect(proof([run], { 7: { ...REPORT, version } })).toEqual({ version, runId: 7 });
    expect(proof([{ ...run, conclusion: null }], { 7: { ...REPORT, version } })).toBeNull();
    expect(proof([{ ...run, head_branch: 'v2026.12.26-rc.1' }])).toBeNull();
  });

  it('refuses a version whose tag was moved here from another commit', () => {
    const before = { ...RUN, id: 6, head_sha: 'b'.repeat(40), conclusion: 'failure' };
    expect(proof([RUN, before])).toBeNull();
  });

  it('passes over an unproven canary to an older proven one', () => {
    const newer = { ...RUN, id: 8, head_branch: 'v2026.12.21-canary.4', conclusion: 'failure' };
    expect(proof([newer, RUN])).toEqual({ version: V, runId: 7 });
  });

  it.each([
    ['no canary run', []],
    ['another commit', [{ ...RUN, head_sha: 'b'.repeat(40) }]],
    ['a stable or candidate run', [{ ...RUN, head_branch: 'v2026.12.21' }]],
    ['a run started from a branch', [{ ...RUN, head_branch: 'main' }]],
    ['a failed run', [{ ...RUN, conclusion: 'failure' }]],
    ['a run still going', [{ ...RUN, conclusion: null }]],
  ])('refuses %s', (_name, runs) => {
    expect(proof(runs)).toBeNull();
  });

  it.each([
    ['no report (the soak was skipped)', undefined],
    ['a failed soak', { ...REPORT, ok: false }],
    ['a report about another version', { ...REPORT, version: '2026.12.20-canary.1' }],
    ['a report without checks', { ...REPORT, checks: [] }],
    ['a failed check', { ...REPORT, checks: [{ name: 'doctor', ok: false }] }],
    ['a skipped check', { ...REPORT, checks: [{ name: 'doctor', ok: true, skipped: true }] }],
  ])('refuses %s', (_name, report) => {
    expect(proof([RUN], { 7: report })).toBeNull();
  });

  it('refuses anything but a full commit sha', () => {
    expect(() => provenCanary('main', () => '{}')).toThrow('not a commit sha');
  });
});
