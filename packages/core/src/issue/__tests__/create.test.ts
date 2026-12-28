/**
 * Tests for `addIssue` enum validation — `--severity` and `--area` are closed
 * enums and must be rejected at the core boundary (gh#1383).
 *
 * No call reaches GitHub: `gh` is mocked. Every test runs as if outside a CLEO
 * project (T16064).
 *
 * @task T13478
 */

import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(() => 'https://github.com/kryptobaseddev/cleo/issues/7'),
}));
vi.mock('../../paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../paths.js')>()),
  getProjectRoot: () => {
    throw new Error('Not inside a CLEO project');
  },
}));

import { type AddIssueParams, addIssue } from '../create.js';

const base = { issueType: 'bug', title: 't', body: 'b', dryRun: true } as const;

describe('addIssue — severity/area enum validation (gh#1383)', () => {
  it('rejects a P0-P3 severity and names the allowed values', () => {
    expect(() => addIssue({ ...base, severity: 'P2' })).toThrow(
      /Invalid --severity 'P2': expected one of Blocker, Major, Moderate, Minor.*cleo add --severity/,
    );
  });

  it('rejects an undeclared area', () => {
    expect(() => addIssue({ ...base, area: 'frontend' })).toThrow(
      /Invalid --area 'frontend': expected one of cli, dispatch, docs, tests, other/,
    );
  });

  it('accepts declared values and writes them into the body', () => {
    const result = addIssue({ ...base, severity: 'Major', area: 'cli' });
    expect(result.dryRun).toBe(true);
    expect(result.body).toContain('**Severity**: Major');
    expect(result.body).toContain('**Area**: cli');
  });
});

describe('addIssue — public text (T16064)', () => {
  it('uses the packaged templates outside a CLEO project', () => {
    const result = addIssue(base);
    expect(result.title).toBe('[Bug]: t');
    expect(result.labels).toEqual(['bug', 'triage']);
  });

  it('names only the kind of installation and hides home folders the reporter typed', () => {
    vi.stubEnv('SHELL', '/Users/jane/.nix/bin/zsh');
    try {
      const { title, body } = addIssue({
        ...base,
        title: 'fails in /home/jane/app',
        body: `${homedir()}/a, "/Users/jane/b", C:\\Users\\jane\\c, https://example.com/home/page, D:\\\\Users\\\\jane\\\\d, -Users-jane-app`,
      });
      expect(title).toBe('[Bug]: fails in ~/app');
      expect(body).toContain('~/a, "~/b", ~\\c, https://example.com/home/page, ~\\\\d, ~-app');
      expect(body).toMatch(/^\| Install \| (npm|Homebrew|mise|other) \|$/m);
      expect(body).toContain('| Shell | zsh |');
      expect(body).not.toContain(homedir());
      expect(body).not.toContain('jane');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('shows the exact text before it is sent, and nothing on a dry run', () => {
    const gh = vi.mocked(execFileSync);
    const sent = () => gh.mock.calls.filter(([, args]) => args?.[1] === 'create');
    const shown: string[][] = [];
    const beforeSend: AddIssueParams['beforeSend'] = ({ repo, title, labels, body }) => {
      expect(sent()).toHaveLength(0);
      shown.push(['--repo', repo, '--title', title, '--body', body, '--label', labels]);
    };
    addIssue({ ...base, beforeSend });
    expect(shown).toHaveLength(0);

    addIssue({ ...base, dryRun: false, beforeSend });
    expect(shown).toHaveLength(1);
    expect(sent().map(([, args]) => args?.slice(2))).toEqual(shown);
  });
});
