/** @task T15399 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkCapabilities,
  fromGit,
  pack,
  parseManifestArgs,
  treeEntries,
} from '../capability-manifest.mjs';

const before = new Set(['cli:resume', 'cli:briefing']);
const after = new Set(['cli:briefing']);
const record = { task: 'T15399', reason: 'Consolidated entry route', successor: 'cli:briefing' };
const retiring = (value) => pack(before, { 'cli:resume': value });

describe('capability inventory', () => {
  it('distinguishes a committed snapshot from an unresolved base', () => {
    expect(fromGit('HEAD')).toMatchObject({ version: 1, entries: { cli: expect.any(Array) } });
    expect(() => fromGit('refs/heads/__missing_capability_fixture__')).toThrow();
  });

  it('defaults to checking and only writes on request', () => {
    expect(parseManifestArgs([])).toEqual({});
    expect(parseManifestArgs(['--base', 'HEAD', '--json', '--write'])).toEqual({
      base: 'HEAD',
      json: true,
      write: true,
    });
    for (const args of [['--base'], ['--base='], ['--base', '--write'], ['--writ'], ['HEAD']]) {
      expect(() => parseManifestArgs(args)).toThrow();
    }
  });

  it('preserves command scope, aliases, named positionals, gateway and exposure boundaries', () => {
    const ids = new Set();
    treeEntries(
      {
        cli: [
          {
            path: 'session resume',
            args: [
              { name: 'id', type: 'positional' },
              { name: 'mbx', type: 'boolean', alias: ['m', 'mail'] },
            ],
          },
        ],
        operations: ['query', 'mutate'].map((gateway) => ({
          key: 'session.resume',
          gateway,
          params: [{ name: 'id' }],
          cli: ['session'],
          mcpTool: 'cleo_session_resume',
          mcpRemote: true,
          mcpApprovalRequired: true,
        })),
      },
      (facet, name) => ids.add(facet + ':' + name),
    );
    expect(pack(ids).entries).toEqual({
      cli: ['session resume'],
      positional: ['session resume id'],
      flag: [
        'session resume --id',
        'session resume --mail',
        'session resume --mbx',
        'session resume --no-mbx',
        'session resume -m',
      ],
      operation: ['mutate session.resume', 'query session.resume'],
      parameter: ['mutate session.resume id', 'query session.resume id'],
      dispatch: ['session mutate session.resume', 'session query session.resume'],
      mcp: [
        'cleo_session_resume mutate session.resume',
        'cleo_session_resume query session.resume',
      ],
      remote: ['cleo_session_resume'],
      approval: ['cleo_session_resume'],
    });
  });

  it('catches the loss of a real identity in every pinned facet', () => {
    const { entries } = JSON.parse(
      readFileSync(new URL('../bench/capabilities.json', import.meta.url)),
    );
    const sample = new Set(Object.entries(entries).map(([key, names]) => key + ':' + names[0]));
    expect(sample.size).toBeGreaterThan(0);
    for (const id of sample) {
      const missing = new Set(sample);
      missing.delete(id);
      expect(() => checkCapabilities(missing, pack(sample))).toThrow('Missing ' + id);
    }
  });

  it('keeps additions nonblocking, sorted and pinnable', () => {
    expect(checkCapabilities(before, pack(after), pack(after))).toEqual(['cli:resume']);
    expect(JSON.stringify(pack(before))).toBe(JSON.stringify(pack(new Set([...before].reverse()))));
  });

  it('refuses to erase an entry even if a PR rewrites the snapshot', () => {
    expect(() => checkCapabilities(after, pack(after), pack(before))).toThrow(
      'Baseline erased cli:resume',
    );
  });

  it('allows a documented move to a live successor and keeps the original identity', () => {
    expect(checkCapabilities(after, retiring(record), pack(before))).toEqual([]);
    expect(checkCapabilities(after, retiring(record), retiring(record))).toEqual([]);
  });

  it.each([
    null,
    { task: 'T0' },
    { task: ['T12'] },
    { reason: ' ' },
    { successor: '' },
    { successor: 'cli:resume' },
    { successor: 'cli:missing' },
  ])('rejects an invalid retirement %j', (override) => {
    expect(() =>
      checkCapabilities(after, retiring(override && { ...record, ...override })),
    ).toThrow();
  });
  it('rejects an unknown retirement, a stale record and a cycle', () => {
    expect(() => checkCapabilities(before, pack(before, { 'cli:typo': record }))).toThrow(
      'Unknown',
    );
    expect(() => checkCapabilities(before, retiring(record))).toThrow('still live');
    expect(() =>
      checkCapabilities(
        new Set(),
        pack(before, {
          'cli:resume': record,
          'cli:briefing': { ...record, successor: 'cli:resume' },
        }),
      ),
    ).toThrow('No live successor');
  });

  it.each([
    {},
    pack([]),
    { ...pack(before), version: 2 },
    { ...pack(before), entries: { cli: ['resume', 'resume'] } },
  ])('refuses malformed snapshots %j', (manifest) => {
    expect(() => checkCapabilities(before, manifest)).toThrow();
  });
});
