/**
 * The relay link `cleo cloud listen` sends at start (T16090), against a sandboxed
 * project, a stubbed `fetch` and an in-memory device entry.
 *
 * @task T16090
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SealedNexusDevice } from '../nexus-device.js';
import { sendProjectRelayLink } from '../nexus-relay-link.js';

const API = 'https://nexus.example.test';
const DEVICE = '01929a3e-7f00-7000-8000-0000000000d1';
const AT = '2026-10-01T00:00:00.000Z';

let root: string;
let token: string;
let savedCleoDir: string | undefined;

const device = () =>
  new SealedNexusDevice(API, 'user-1', {
    deviceId: DEVICE,
    createdAt: AT,
    keys: null,
    current: {
      credentialId: '01929a3e-7f00-7000-8000-0000000000c1',
      token,
      profile: 'device',
      scopes: [],
      createdAt: AT,
    },
    pending: null,
    pendingSignOut: null,
    pendingRevoke: null,
  });

const answer = (status: number, body: unknown) =>
  vi.fn(
    async (_input: string, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  );

const send = (fetch: ReturnType<typeof answer>, devices = [device()]) =>
  sendProjectRelayLink({
    projectRoot: root,
    apiUrl: API,
    relaySlug: 'orchard',
    fetch,
    deviceStore: { list: async () => devices },
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-relay-link-'));
  token = `cnx_d1_${randomBytes(32).toString('base64url')}`;
  savedCleoDir = process.env['CLEO_DIR'];
  process.env['CLEO_DIR'] = join(root, '.cleo');
  mkdirSync(join(root, '.cleo'));
  writeFileSync(
    join(root, '.cleo', 'nexus-link.json'),
    JSON.stringify({
      version: 1,
      links: {
        [API]: {
          apiUrl: API,
          localProjectId: 'local-1',
          remoteProjectId: 'proj-remote-1',
          organizationId: 'org-1',
          label: 'p',
          streamId: 'project:p',
          linkedAt: AT,
          replicaId: '01929a3e-7f00-7000-8000-0000000000a1',
          nexusDeviceId: DEVICE,
        },
      },
    }),
  );
});

afterEach(() => {
  if (savedCleoDir === undefined) delete process.env['CLEO_DIR'];
  else process.env['CLEO_DIR'] = savedCleoDir;
  rmSync(root, { recursive: true, force: true });
});

describe('sendProjectRelayLink (T16090)', () => {
  it("links the folder's Nexus project with this device's credential", async () => {
    const fetch = answer(200, { success: true, data: { relaySlug: 'orchard' } });
    expect(await send(fetch)).toEqual({ linked: true, projectId: 'proj-remote-1' });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(`${API}/v1/projects/proj-remote-1/relay-link`);
    expect(init?.method).toBe('PUT');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(JSON.parse(String(init?.body))).toEqual({ relaySlug: 'orchard' });
  });

  it.each([
    [409, 'E_CONFLICT', { fix: 'Change the link there.' }, 'Change the link there.'],
    [403, 'E_FORBIDDEN', { fix: 'Connect the device.' }, 'Connect the device.'],
    [404, 'E_NOT_FOUND', undefined, 'Open the project under Goals'],
  ])('returns a %i with its fix after one request', async (status, code, details, fix) => {
    const fetch = answer(status, {
      success: false,
      error: { code, message: 'refused', requestId: 'r1', details },
    });
    const out = await send(fetch);
    expect(out).toMatchObject({ linked: false, reason: `${code}: refused` });
    expect(out.linked ? '' : out.fix).toContain(fix);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends nothing without a project link or a credential, and never throws', async () => {
    const fetch = answer(200, { success: true, data: { relaySlug: 'orchard' } });
    expect(await send(fetch, [])).toMatchObject({ linked: false, fix: 'run cleo login nexus' });
    rmSync(join(root, '.cleo', 'nexus-link.json'));
    expect(await send(fetch)).toMatchObject({ linked: false, fix: 'run cleo project link' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
