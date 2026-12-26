/**
 * T14884 review (T13169): the Nexus hub directory calls cleo agents makes
 * (directory tools, harness login and token refresh, host presence) go through
 * conduitFetch, so a retired SignalDock host is refused before any network
 * I/O even when the CLI's process-wide fetch guard is not installed.
 *
 * @task T14884
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNexusAgentsTool } from '../nexus-agents.js';
import { loginNexusHarness, nexusHarnessBearer } from '../nexus-harness-token.js';
import { buildHostPresenceBody, postHostPresence } from '../nexus-host-presence.js';

const RETIRED = 'https://api.signaldock.io';
const ENROLMENT = '0198a1b2-0000-7000-8000-0000000000e1';

let dir: string;
let spy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 't14884-chokepoint-'));
  spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('network reached');
  });
});

afterEach(() => {
  spy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

function expiredStore(): string {
  const path = join(dir, 'tokens.json');
  const past = new Date(Date.now() - 3_600_000).toISOString();
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      clients: {},
      tokens: {
        [RETIRED]: {
          label: 'test',
          clientId: 'client',
          tokenEndpoint: RETIRED + '/oauth/token',
          resource: RETIRED + '/mcp',
          accessToken: 'expired-access',
          refreshToken: 'refresh',
          expiresAt: past,
          scope: 'mbx:read',
          createdAt: past,
        },
      },
    }),
    { mode: 0o600 },
  );
  return path;
}

describe('Nexus directory calls use the conduitFetch chokepoint (T14884, T13169)', () => {
  it('cleo agents tool call refuses a retired host before any fetch', async () => {
    await expect(
      callNexusAgentsTool('agents_list', {}, { apiUrl: RETIRED, bearer: async () => 'bearer' }),
    ).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });

  it('cleo agents login refuses a retired host before any fetch', async () => {
    await expect(
      loginNexusHarness({ apiUrl: RETIRED, path: join(dir, 'login.json'), label: 'test' }),
    ).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });

  it('harness token refresh refuses a retired host before any fetch', async () => {
    await nexusHarnessBearer({ apiUrl: RETIRED, path: expiredStore() }).catch(() => null);
    expect(spy).not.toHaveBeenCalled();
  });

  it('host presence post refuses a retired host before any fetch', async () => {
    const r = await postHostPresence(
      { apiUrl: RETIRED, enrolmentId: ENROLMENT, sign: () => 'c2ln' },
      buildHostPresenceBody([{ name: 'T1-worker', status: 'online' }]),
    );
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).not.toContain('"posted":true');
  });
});
