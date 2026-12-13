/**
 * `cleo cloud listen` flag parsing and agentmbx/core resolution (T14849).
 * Pure functions only: nothing here opens a mailbox, a store or the network.
 */

import { describe, expect, it } from 'vitest';
import {
  agentMbxCoreCandidates,
  CLEO_RPC_HOST_MAILBOX,
  CloudListenError,
  parseCloudListenArgs,
} from '../cleo-rpc-listen-cli.js';

const url = (raw?: string) => raw ?? 'https://api.cleocode.dev';

describe('parseCloudListenArgs', () => {
  it('reads --org / --project and defaults the mailbox to cleo-rpc', () => {
    const cfg = parseCloudListenArgs({ org: 'org-a', project: 'proj-1' }, {}, url);
    expect(cfg).toEqual({
      orgId: 'org-a',
      projectId: 'proj-1',
      orgSlug: 'org-a',
      expectedSender: 'cleo-rpc@nexus-org-a',
      apiUrl: 'https://api.cleocode.dev',
      as: CLEO_RPC_HOST_MAILBOX,
      allowInsecureLocalhost: false,
      once: false,
    });
  });

  it('N1: binds the expected sender to --org-slug (lowercased), else $CLEO_RPC_ORG_SLUG', () => {
    expect(
      parseCloudListenArgs({ org: 'OrgId_123', project: 'p', 'org-slug': 'My-Org' }, {}, url),
    ).toMatchObject({ orgSlug: 'my-org', expectedSender: 'cleo-rpc@nexus-my-org' });
    expect(
      parseCloudListenArgs({ org: 'OrgId_123', project: 'p' }, { CLEO_RPC_ORG_SLUG: 'acme' }, url),
    ).toMatchObject({ expectedSender: 'cleo-rpc@nexus-acme' });
  });

  it('N1: refuses an opaque --org without a slug, and an invalid slug', () => {
    expect(() => parseCloudListenArgs({ org: 'OrgId_123', project: 'p' }, {}, url)).toThrow(
      /org slug/,
    );
    expect(() =>
      parseCloudListenArgs({ org: 'o', project: 'p', 'org-slug': 'bad slug!' }, {}, url),
    ).toThrow(/invalid Nexus org slug/);
  });

  it('N4: insecure localhost is off by default; --allow-insecure-localhost or the env turns it on', () => {
    const base = { org: 'o', project: 'p' };
    expect(parseCloudListenArgs(base, {}, url).allowInsecureLocalhost).toBe(false);
    expect(
      parseCloudListenArgs(base, { CLEO_CLOUD_ALLOW_INSECURE_LOCALHOST: 'true' }, url)
        .allowInsecureLocalhost,
    ).toBe(false);
    expect(
      parseCloudListenArgs({ ...base, 'allow-insecure-localhost': true }, {}, url)
        .allowInsecureLocalhost,
    ).toBe(true);
    expect(
      parseCloudListenArgs(base, { CLEO_CLOUD_ALLOW_INSECURE_LOCALHOST: '1' }, url)
        .allowInsecureLocalhost,
    ).toBe(true);
  });

  it('B1: --signer-key pins are parsed (deduplicated) and validated', () => {
    expect(
      parseCloudListenArgs(
        { org: 'o', project: 'p', 'signer-key': '1a2b-3c4d-5e6f-7a8b, nx-abc,1a2b-3c4d-5e6f-7a8b' },
        {},
        url,
      ).signerKeys,
    ).toEqual(['1a2b-3c4d-5e6f-7a8b', 'nx-abc']);
    expect(() =>
      parseCloudListenArgs({ org: 'o', project: 'p', 'signer-key': 'a,,b' }, {}, url),
    ).toThrow(/signer-key/);
    expect(parseCloudListenArgs({ org: 'o', project: 'p' }, {}, url).signerKeys).toBeUndefined();
  });

  it('falls back to CLEO_RPC_ORG_ID / CLEO_RPC_PROJECT_ID and passes every tuning flag', () => {
    const cfg = parseCloudListenArgs(
      {
        'api-url': 'https://api.staging.cleocode.dev',
        as: 'cleo-rpc-2',
        'mbx-cli': 'claude',
        'mbx-session': 's1',
        'poll-ms': '500',
        concurrency: '8',
        once: true,
      },
      { CLEO_RPC_ORG_ID: 'org-env', CLEO_RPC_PROJECT_ID: 'proj-env' },
      url,
    );
    expect(cfg).toMatchObject({
      orgId: 'org-env',
      projectId: 'proj-env',
      apiUrl: 'https://api.staging.cleocode.dev',
      as: 'cleo-rpc-2',
      mbxCli: 'claude',
      mbxSession: 's1',
      pollMs: 500,
      concurrency: 8,
      once: true,
    });
  });

  it.each([
    [{ project: 'p' }, 'org'],
    [{ org: 'o' }, 'project'],
    [{ org: ' ', project: 'p' }, 'blank org'],
  ])('refuses %j (missing %s)', (args) => {
    expect(() => parseCloudListenArgs(args, {}, url)).toThrow(CloudListenError);
  });

  it.each([
    [{ as: 'Bad_Name' }],
    [{ 'poll-ms': '10' }],
    [{ concurrency: '0' }],
    [{ concurrency: '33' }],
    [{ concurrency: 'two' }],
  ])('refuses invalid tuning %j', (extra) => {
    expect(() => parseCloudListenArgs({ org: 'o', project: 'p', ...extra }, {}, url)).toThrow(
      /must be|invalid mailbox/,
    );
  });

  it('propagates an --api-url refusal from the validator', () => {
    const strict = (raw?: string) => {
      if (raw?.startsWith('http://')) throw new Error('E_NEXUS_INVALID_API_URL');
      return url(raw);
    };
    expect(() =>
      parseCloudListenArgs({ org: 'o', project: 'p', 'api-url': 'http://evil' }, {}, strict),
    ).toThrow(/E_NEXUS_INVALID_API_URL/);
  });
});

describe('agentMbxCoreCandidates', () => {
  const launcher = [
    '#!/bin/sh',
    "AGENTMBX_SEA=''",
    "AGENTMBX_NODE='/opt/homebrew/bin/node'",
    "AGENTMBX_ENTRY='/opt/homebrew/lib/node_modules/agentmbx/bin/agentmbx.js'",
  ].join('\n');

  it('tries the override, the bare package, then the launcher package', () => {
    expect(
      agentMbxCoreCandidates(
        { CLEO_AGENTMBX_CORE: '/x/agentmbx/dist/core.js' },
        '/home/u',
        () => launcher,
      ),
    ).toEqual([
      'file:///x/agentmbx/dist/core.js',
      'agentmbx/core',
      'file:///opt/homebrew/lib/node_modules/agentmbx/dist/core.js',
    ]);
  });

  it('reads the launcher from ~/.local/share/agentmbx/bin/agentmbx only', () => {
    const seen: string[] = [];
    agentMbxCoreCandidates({}, '/home/u', (p) => {
      seen.push(p);
      return null;
    });
    expect(seen).toEqual(['/home/u/.local/share/agentmbx/bin/agentmbx']);
  });

  it('ignores a launcher without an absolute entry', () => {
    expect(agentMbxCoreCandidates({}, '/h', () => "AGENTMBX_ENTRY='rel/agentmbx.js'")).toEqual([
      'agentmbx/core',
    ]);
  });
});
