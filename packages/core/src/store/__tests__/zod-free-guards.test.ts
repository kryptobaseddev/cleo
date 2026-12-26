/**
 * The zod-free guards on the store's read path accept and reject exactly what
 * the zod schemas they replace accepted and rejected (T15077). Each original
 * schema is rebuilt here as it stood before T15077 (the acceptance gate schema
 * is the live contracts one), and a corpus made by replacing each field of a
 * valid record with every value of a pool runs through both.
 */

import { acceptanceItemSchema } from '@cleocode/contracts/acceptance-gate-schema.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { isBackupSidecar } from '../backup-sidecar.js';
import { isStoredAcceptanceGate } from '../converters.js';
import { parseIdentity } from '../exodus/recovery.js';
import { parseStoreGeneration } from '../recover-malformed-db.js';
import { isServerClockJson } from '../sync/clock-store.js';
import { isStickyArchive } from '../twin-collapse.js';

type Json = Record<string, unknown>;

/** Every record made by setting (or deleting) one key of a base to one pool value. */
function mutations(
  bases: readonly Json[],
  keys: readonly string[],
  pool: readonly unknown[],
): Json[] {
  const out: Json[] = [...bases];
  for (const base of bases) {
    for (const key of keys) {
      const { [key]: _dropped, ...without } = base;
      out.push(without);
      for (const value of pool) out.push({ ...base, [key]: value });
    }
  }
  return out;
}

const NON_RECORDS: readonly unknown[] = [null, undefined, 'x', '', 0, 1, true, [], [{}], ['x']];

/** Scalar and structured values every field is tried with. */
const POOL: readonly unknown[] = [
  null,
  '',
  ' ',
  'x',
  0,
  -1,
  1,
  1.5,
  2 ** 60,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  true,
  false,
  [],
  ['a'],
  [1],
  {},
  { a: 'b' },
  { a: 1 },
];

describe('isStoredAcceptanceGate matches acceptanceItemSchema', () => {
  const gateBases: Json[] = [
    { kind: 'test', description: 'tests', command: 'pnpm test', expect: 'pass' },
    {
      kind: 'test',
      description: 'all',
      command: 'c',
      expect: 'exit0',
      args: ['a'],
      minCount: 0,
      cwd: '.',
      env: { A: 'b' },
      envKeys: ['DATABASE_URL'],
      req: 'R-01',
      advisory: true,
      timeoutMs: 1,
      repo: 'cleo.code',
      extra: 'kept',
    },
    { kind: 'file', description: 'f', path: 'a.md', assertions: [{ type: 'exists' }] },
    {
      kind: 'file',
      description: 'f',
      attachmentSha256: 'A'.repeat(64),
      assertions: [{ type: 'maxBytes', value: 3 }],
    },
    { kind: 'command', description: 'c', cmd: 'true', exitCode: -2, stdoutMatches: 'x' },
    { kind: 'lint', description: 'l', tool: 'biome', expect: 'clean', args: [] },
    {
      kind: 'http',
      description: 'h',
      url: 'https://example.com/x',
      status: 200,
      method: 'GET',
      headers: {},
      startupDelayMs: 0,
    },
    { kind: 'manual', description: 'm', prompt: 'ok?', verdicts: ['pass', 'warn'] },
  ];
  const gateKeys = [
    'kind',
    'description',
    'req',
    'advisory',
    'timeoutMs',
    'repo',
    'command',
    'args',
    'expect',
    'minCount',
    'cwd',
    'env',
    'envKeys',
    'path',
    'attachmentSha256',
    'assertions',
    'cmd',
    'exitCode',
    'stdoutMatches',
    'stderrMatches',
    'tool',
    'url',
    'method',
    'status',
    'bodyMatches',
    'headers',
    'startCommand',
    'startupDelayMs',
    'prompt',
    'verdicts',
  ];
  const gatePool: unknown[] = [
    ...POOL,
    'test',
    'file',
    'command',
    'lint',
    'http',
    'manual',
    'other',
    'pass',
    'exit0',
    'clean',
    'noErrors',
    'eslint',
    'clippy',
    'npm',
    'GET',
    'PATCH',
    'HEAD',
    'https://example.com',
    ' https://a.b ',
    'http://[::1]:80',
    'mailto:a@b',
    'not a url',
    99,
    100,
    599,
    600,
    'a'.repeat(64),
    'g'.repeat(64),
    'cleo',
    '.cleo',
    'a/b',
    ['ENV_OK', '_x'],
    ['1BAD'],
    ['pass', 'fail'],
    ['nope'],
    [{ type: 'exists' }, { type: 'absent' }],
    [{ type: 'sha256', value: 'x' }],
    [{ type: 'maxBytes', value: -1 }],
    { k: 'v', n: 'm' },
  ];
  const assertionBases: Json[] = [
    { type: 'exists' },
    { type: 'nonEmpty' },
    { type: 'minBytes', value: 0 },
    { type: 'contains', value: '' },
    { type: 'matches', regex: 'a+', flags: 'g' },
    { type: 'sha256', value: 'b'.repeat(64) },
  ];
  const assertionPool: unknown[] = [
    ...POOL,
    'exists',
    'absent',
    'maxBytes',
    'matches',
    'sha256',
    'bogus',
    'c'.repeat(64),
    'c'.repeat(63),
  ];
  const assertionCases = mutations(
    assertionBases,
    ['type', 'value', 'regex', 'flags'],
    assertionPool,
  ).map((assertion) => ({ kind: 'file', description: 'f', path: 'p', assertions: [assertion] }));
  const cases: unknown[] = [
    ...NON_RECORDS,
    ...mutations(gateBases, gateKeys, gatePool),
    ...assertionCases,
  ];

  it('agrees on every case of the corpus', () => {
    const disagreements = cases.filter(
      (item) =>
        typeof item !== 'string' &&
        isStoredAcceptanceGate(item) !== acceptanceItemSchema.safeParse(item).success,
    );
    expect(disagreements).toEqual([]);
    // The corpus exercises both outcomes.
    expect(cases.filter((item) => isStoredAcceptanceGate(item)).length).toBeGreaterThan(100);
    expect(cases.filter((item) => !isStoredAcceptanceGate(item)).length).toBeGreaterThan(100);
  });
});

describe('isBackupSidecar matches the former backupSidecarSchema', () => {
  const schema = z
    .object({
      backupId: z.string().min(1),
      type: z.string().min(1),
      timestamp: z.string().min(1),
      note: z.string().optional(),
      files: z.array(z.string()),
      pinned: z.boolean().optional(),
      pinnedReason: z.string().optional(),
      releasedAt: z.string().optional(),
      releasedReason: z.string().optional(),
    })
    .passthrough();
  const base = { backupId: 'b', type: 'snapshot', timestamp: 't', files: ['a.db'] };
  const keys = Object.keys(schema.shape).concat('extra');
  const cases = [
    ...NON_RECORDS,
    ...mutations([base, { ...base, pinned: true, note: 'n' }], keys, POOL),
  ];

  it('agrees on every case of the corpus', () => {
    expect(cases.filter((c) => isBackupSidecar(c) !== schema.safeParse(c).success)).toEqual([]);
  });
});

describe('isServerClockJson matches the former strict ServerClockJson schema', () => {
  const schema = z.object({ offsetMs: z.number(), atMs: z.number() }).strict();
  const cases = [
    ...NON_RECORDS,
    ...mutations([{ offsetMs: -5, atMs: 1_700_000_000_000 }], ['offsetMs', 'atMs', 'extra'], POOL),
  ];

  it('agrees on every case of the corpus', () => {
    expect(cases.filter((c) => isServerClockJson(c) !== schema.safeParse(c).success)).toEqual([]);
  });
});

describe('parseStoreGeneration matches the former storeGenerationSchema', () => {
  const schema = z
    .object({ current: z.string().uuid(), history: z.array(z.string().uuid()).min(1).max(256) })
    .refine((g) => g.history.includes(g.current));
  const v4 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const v7 = '01890a5d-ac96-774b-bcce-b302099a8057';
  const uuids: unknown[] = [
    v4,
    v7,
    '00000000-0000-0000-0000-000000000000',
    'ffffffff-ffff-ffff-ffff-ffffffffffff',
    v4.toUpperCase(),
    '3f2504e0-4f89-01d3-9a0c-0305e82c3301',
    '3f2504e0-4f89-41d3-7a0c-0305e82c3301',
    `${v4}x`,
  ];
  const histories: unknown[] = [
    [v4],
    [v7, v4],
    [],
    Array.from({ length: 256 }, () => v4),
    Array.from({ length: 257 }, () => v4),
    [v4, 'x'],
    ...uuids.map((u) => [u]),
  ];
  const cases = [
    ...NON_RECORDS,
    ...mutations(
      [{ current: v4, history: [v7, v4] }],
      ['current', 'history', 'extra'],
      [...POOL, ...uuids, ...histories],
    ),
  ];

  it('agrees on every case of the corpus, returning the same two fields', () => {
    for (const c of cases) {
      const parsed = schema.safeParse(c);
      expect(parseStoreGeneration(c)).toEqual(parsed.success ? parsed.data : undefined);
    }
  });
});

describe('parseIdentity matches the former identitySchema', () => {
  const schema = z.array(
    z.tuple([z.enum(['null', 'integer', 'real', 'text', 'blob']), z.string()]),
  );
  const pairs: unknown[] = [
    ['null', ''],
    ['integer', '42'],
    ['real', '9.0e+999'],
    ['text', '6869'],
    ['blob', 'ff'],
    ['other', 'x'],
    ['text'],
    ['text', 1],
    ['text', 'a', 'b'],
    [1, 'x'],
    'text',
    null,
    {},
  ];
  const cases: unknown[] = [...NON_RECORDS, ...pairs.map((p) => [p]), pairs.slice(0, 5), {}];

  it('agrees on every case of the corpus', () => {
    for (const c of cases) {
      const encoded = JSON.stringify(c) ?? 'null';
      const parsed = schema.safeParse(JSON.parse(encoded));
      if (parsed.success) expect(parseIdentity(encoded)).toEqual(parsed.data);
      else
        expect(() => parseIdentity(encoded)).toThrow('Invalid Exodus recovery identity encoding');
    }
  });
});

describe('isStickyArchive matches the former StickyArchiveShape', () => {
  const schema = z.array(z.string());
  const cases: unknown[] = [...NON_RECORDS, ...POOL, ['a\tb', ''], ['a', 1], [null], [[]]];

  it('agrees on every case of the corpus', () => {
    expect(cases.filter((c) => isStickyArchive(c) !== schema.safeParse(c).success)).toEqual([]);
  });
});
