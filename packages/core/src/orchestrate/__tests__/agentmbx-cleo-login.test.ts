/**
 * The agentmbx adapter's `cleo login` surface (T14917, AgentMBX D048/T799):
 * stdin reaches the real child process (the assertion never rides argv), the
 * host key and `--from-cleo` answers are parsed, and the fleet view (sync
 * contract 4) is mapped to the `cleo cloud fleet` contract.
 *
 * @task T14917
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  linkAgentMbxFromCleo,
  type MbxRunner,
  readAgentMbxFleet,
  readAgentMbxHostJwk,
  runAgentMbx,
} from '../agentmbx.js';

const ASSERTION = 'eyJhbGciOiJFZERTQSJ9.eyJhdWQiOiJhZ2VudG1ieC1jbG91ZCJ9.c2lnbmF0dXJl';

const answer =
  (exitCode: number, stdout: string): MbxRunner =>
  async () => ({ missing: false, exitCode, stdout, stderr: '' });

describe('runAgentMbx stdin (T14917)', () => {
  it('writes stdin to the real child and closes it; argv carries no secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mbx-stdin-'));
    const bin = join(dir, 'agentmbx');
    writeFileSync(bin, '#!/bin/sh\nprintf "argv:%s\\n" "$*"\ncat\n');
    chmodSync(bin, 0o755);
    vi.stubEnv('CLEO_AGENTMBX_BIN', bin);
    try {
      const stdin = `${JSON.stringify({ assertion: ASSERTION })}\n`;
      const r = await runAgentMbx(['login', '--from-cleo'], { stdin });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe(`argv:login --from-cleo\n${stdin}`);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('readAgentMbxHostJwk', () => {
  it('returns the Ed25519 JWK', async () => {
    const x = 'a'.repeat(43);
    const r = await readAgentMbxHostJwk(answer(0, `{"kty":"OKP","crv":"Ed25519","x":"${x}"}\n`));
    expect(r).toEqual({ ok: true, value: { kty: 'OKP', crv: 'Ed25519', x } });
  });

  it('reports an older agentmbx (no --print-host-jwk) as a warning, not missing', async () => {
    const r = await readAgentMbxHostJwk(answer(2, 'unknown option --print-host-jwk'));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.missing).toBe(false);
  });
});

describe('linkAgentMbxFromCleo', () => {
  it('passes the assertion on stdin only', async () => {
    const runner = vi.fn<MbxRunner>(answer(0, '{"ok":true,"linked":true,"host_id":"hst_1"}\n'));
    const r = await linkAgentMbxFromCleo(ASSERTION, runner);
    expect(r).toEqual({ ok: true, hostId: 'hst_1' });
    const [args, opts] = runner.mock.calls[0] ?? [];
    expect(args).toEqual(['login', '--from-cleo']);
    expect(JSON.parse(opts?.stdin ?? '')).toEqual({ assertion: ASSERTION });
  });

  it('maps exit 2 to refused with the reason', async () => {
    const r = await linkAgentMbxFromCleo(
      ASSERTION,
      answer(2, '{"ok":false,"linked":false,"reason":"ASSERTION_EXPIRED"}\n'),
    );
    expect(r).toEqual({
      ok: false,
      refused: true,
      warning: 'agentmbx login --from-cleo refused: ASSERTION_EXPIRED',
    });
  });

  it('never runs agentmbx for something that is not a compact JWS', async () => {
    const runner = vi.fn<MbxRunner>(answer(0, ''));
    const r = await linkAgentMbxFromCleo(`cnx_d1_${'a'.repeat(43)}`, runner);
    expect(r.ok).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('readAgentMbxFleet (sync contract 4)', () => {
  it('maps the view and keeps only well-formed hosts', async () => {
    const view = {
      source: 'owner cloud fleet view',
      as_of: '2026-12-15T18:00:00.000Z',
      age_seconds: 12,
      digest: 'f'.repeat(64),
      hosts: [
        {
          host_id: 'hst_01',
          host: 'mac',
          seq: 4,
          state: 'online',
          health: 'green',
          last_sync_at: '2026-12-15T17:59:00.000Z',
          relay_last_pull_at: null,
          agents: [
            {
              name: 'lead',
              address: 'lead@mac',
              role: 'lead',
              cli: 'claude',
              state: 'held',
              project_keys: ['github.com/o/r'],
            },
          ],
        },
        { host_id: 'hst_02', host: 'box', state: 'sideways', health: 'green', agents: [] },
      ],
    };
    const r = await readAgentMbxFleet(answer(0, JSON.stringify(view)));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.asOf).toBe(view.as_of);
    expect(r.value.ageSeconds).toBe(12);
    expect(r.value.hosts).toEqual([
      {
        hostId: 'hst_01',
        host: 'mac',
        state: 'online',
        health: 'green',
        lastSyncAt: '2026-12-15T17:59:00.000Z',
        relayLastPullAt: null,
        agents: [
          {
            name: 'lead',
            address: 'lead@mac',
            role: 'lead',
            cli: 'claude',
            state: 'held',
            projectKeys: ['github.com/o/r'],
          },
        ],
      },
    ]);
    expect(r.value.warnings.map((w) => w.code)).toEqual(['W_AGENTMBX_FLEET_ROW']);
  });

  it('answers no view yet with a note when agentmbx prints null', async () => {
    const r = await readAgentMbxFleet(answer(0, 'null\n'));
    expect(r.ok && r.value.asOf === null && r.value.note !== null).toBe(true);
  });

  it('fails when agentmbx is absent', async () => {
    const r = await readAgentMbxFleet(async () => ({
      missing: true,
      exitCode: null,
      stdout: '',
      stderr: '',
    }));
    expect(r.ok).toBe(false);
  });
});
