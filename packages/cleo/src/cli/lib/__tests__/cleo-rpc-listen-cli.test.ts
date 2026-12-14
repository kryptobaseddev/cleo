/**
 * `cleo cloud listen` flag parsing and agentmbx/core resolution (T14849).
 * Pure functions only: nothing here opens a mailbox, a store or the network.
 */

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentMbxRpcMessageRow } from '@cleocode/runtime/gateway/mcp';
import { describe, expect, it } from 'vitest';
import {
  agentMbxCoreCandidates,
  agentMbxRelayCandidates,
  CLEO_RPC_HOST_MAILBOX,
  CloudListenError,
  cloudListenSenderWiring,
  hostPresenceAgents,
  parseCloudListenArgs,
  readKeyPairFile,
  withOrgBoundSender,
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

describe('relay-direct flags (Phase 1.7b)', () => {
  const ENR = '01a27157-f5b0-7b68-a735-a8791561f9bf';
  const base = {
    org: 'acme',
    project: 'cleo',
    enrolment: ENR,
    host: 'mini-cleo',
    'host-key-file': '/k/host.key',
    'enc-key-file': '/k/enc.key',
  };

  it('stays on the daemon path without --enrolment', () => {
    expect(
      parseCloudListenArgs({ org: 'acme', project: 'cleo' }, {}, url).relayDirect,
    ).toBeUndefined();
  });

  it('reads the relay-direct flags, defaulting the relay project to --project and the relay to production', () => {
    expect(parseCloudListenArgs(base, {}, url).relayDirect).toEqual({
      enrolmentId: ENR,
      host: 'mini-cleo',
      relayUrl: 'https://relay.cleocode.dev',
      relayProject: 'cleo',
      hostKeyFile: '/k/host.key',
      encKeyFile: '/k/enc.key',
    });
    expect(
      parseCloudListenArgs(
        { ...base, 'relay-url': 'https://relay-staging.cleocode.dev/', 'relay-pubkey': 'AGJl' },
        {},
        url,
      ).relayDirect,
    ).toMatchObject({ relayUrl: 'https://relay-staging.cleocode.dev', relayPubkey: 'AGJl' });
  });

  it('takes the env fallbacks', () => {
    const cfg = parseCloudListenArgs(
      { org: 'acme', project: 'cleo' },
      {
        CLEO_RPC_ENROLMENT_ID: ENR,
        CLEO_RPC_HOST: 'h1',
        CLEO_RPC_RELAY_URL: 'https://relay-staging.cleocode.dev',
        CLEO_RPC_HOST_KEY_FILE: '/a',
        CLEO_RPC_ENC_KEY_FILE: '/b',
      },
      url,
    );
    expect(cfg.relayDirect).toMatchObject({ host: 'h1', hostKeyFile: '/a', encKeyFile: '/b' });
  });

  it('refuses missing or invalid relay-direct flags', () => {
    const bad = (args: Record<string, unknown>) => () => parseCloudListenArgs(args, {}, url);
    expect(bad({ ...base, host: undefined })).toThrow(CloudListenError);
    expect(bad({ ...base, 'host-key-file': undefined })).toThrow(/host-key-file/);
    expect(bad({ ...base, 'enc-key-file': undefined })).toThrow(/enc-key-file/);
    expect(bad({ ...base, enrolment: '../x' })).toThrow(/enrolment/);
    expect(bad({ ...base, host: 'bad host' })).toThrow(/--host/);
    expect(bad({ ...base, 'relay-url': 'http://relay.example.dev' })).toThrow(/https origin/);
    expect(bad({ ...base, 'relay-url': 'https://relay.example.dev/p/cleo' })).toThrow(
      /https origin/,
    );
    expect(bad({ ...base, project: 'Not_A_Slug' })).toThrow(/relay slug/);
    expect(bad({ ...base, 'mbx-cli': 'claude' })).toThrow(/local daemon/);
  });
});

describe('readKeyPairFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-keyfile-'));
  const write = (name: string, body: string, mode: number) => {
    const p = join(dir, name);
    writeFileSync(p, body);
    chmodSync(p, mode);
    return p;
  };

  it('reads a 0600 JSON key pair', () => {
    const p = write('ok.key', JSON.stringify({ publicKey: 'pub', privateKey: 'priv' }), 0o600);
    expect(readKeyPairFile(p)).toEqual({ publicKey: 'pub', privateKey: 'priv' });
  });

  it('refuses a key file others can read, a malformed file and a missing one', () => {
    expect(() =>
      readKeyPairFile(write('open.key', JSON.stringify({ privateKey: 'x' }), 0o644)),
    ).toThrow(/readable by others/);
    expect(() => readKeyPairFile(write('bad.key', 'not json', 0o600))).toThrow(
      /publicKey, privateKey/,
    );
    expect(() => readKeyPairFile(join(dir, 'missing.key'))).toThrow(/cannot read/);
  });
});

describe('agentMbxRelayCandidates', () => {
  it('orders the override, the bare package, then the launcher package', () => {
    const launcher =
      "#!/bin/sh\nAGENTMBX_ENTRY='/opt/n/lib/node_modules/agentmbx/bin/agentmbx.js'\n";
    expect(
      agentMbxRelayCandidates(
        { CLEO_AGENTMBX_RELAY: '/x/relay-stateless.js' },
        '/home/u',
        () => launcher,
      ),
    ).toEqual([
      'file:///x/relay-stateless.js',
      'agentmbx/relay',
      'file:///opt/n/lib/node_modules/agentmbx/dist/relay-stateless.js',
    ]);
    expect(agentMbxRelayCandidates({}, '/home/u', () => null)).toEqual(['agentmbx/relay']);
  });
});

describe('hostPresenceAgents (T14884)', () => {
  it('fails (so the presence loop backs off) when agentmbx cannot be read, never posting an empty list', async () => {
    const prev = process.env['CLEO_AGENTMBX_DISABLE'];
    process.env['CLEO_AGENTMBX_DISABLE'] = '1';
    try {
      await expect(hostPresenceAgents()).rejects.toThrow('agentmbx is not installed');
    } finally {
      if (prev === undefined) delete process.env['CLEO_AGENTMBX_DISABLE'];
      else process.env['CLEO_AGENTMBX_DISABLE'] = prev;
    }
  });
});

describe('G11 cloud listen sender wiring (T14903)', () => {
  type Binding = { orgId: string; orgSlug?: string } | null;
  /** A Nexus key source double: key id -> binding. */
  const source = (bindings: Record<string, Binding>) => ({
    async getSenderKeyIds(forOrg?: { orgId: string }) {
      return Object.entries(bindings)
        .filter(([, b]) => b && (!forOrg || b.orgId === '*' || b.orgId === forOrg.orgId))
        .map(([k]) => k);
    },
    async getSenderKeyBinding(id: string) {
      return bindings[id] ?? null;
    },
  });
  const row = (key: string, host = 'nexus-acme'): AgentMbxRpcMessageRow => ({
    id: 'm1',
    body: '{}',
    trust: 'verified',
    thread: null,
    envelope: JSON.stringify({
      from: 'cleo-rpc@' + host,
      sig: { alg: 'ed25519', host, key, value: 'c2ln' },
      meta: { sender_verification: 'cloud-delegated' },
    }),
  });
  const keys = {
    shared: { orgId: '*' },
    a: { orgId: 'org-a' },
    b: { orgId: 'org-b' },
  } as const;

  it('the handler key list is org-filtered, or exactly the pins', async () => {
    const n = source(keys);
    expect(await cloudListenSenderWiring({ orgId: 'org-a' }, n).allowedSenderKeyIds()).toEqual([
      'shared',
      'a',
    ]);
    expect(
      await cloudListenSenderWiring({ orgId: 'org-a', signerKeys: ['b'] }, n).allowedSenderKeyIds(),
    ).toEqual(['b']);
  });

  it('the mailbox option is the live check: it refuses a key bound to another org, pinned or not', async () => {
    const n = source(keys);
    const w = cloudListenSenderWiring({ orgId: 'org-a' }, n);
    expect(await w.mailboxOptions.senderKeyIdOf(row('a'))).toBe('a');
    expect(await w.mailboxOptions.senderKeyIdOf(row('shared'))).toBe('shared');
    expect(await w.mailboxOptions.senderKeyIdOf(row('b'))).toBeNull();
    const pinned = cloudListenSenderWiring({ orgId: 'org-a', signerKeys: ['b', 'a'] }, n);
    expect(await pinned.mailboxOptions.senderKeyIdOf(row('b'))).toBeNull();
    expect(await pinned.mailboxOptions.senderKeyIdOf(row('a'))).toBe('a');
  });

  it('withOrgBoundSender nulls a relay-direct sender key id that belongs to another org', async () => {
    const w = cloudListenSenderWiring({ orgId: 'org-a' }, source(keys));
    const inner = (senderKeyId: string | null) => ({
      list: async () => [],
      open: async () => ({ body: '{}', thread: null, senderKeyId }),
      reply: async () => ({ id: 'r' }),
      ack: async () => undefined,
    });
    expect((await withOrgBoundSender(inner('b'), w.policy).open('m')).senderKeyId).toBeNull();
    expect((await withOrgBoundSender(inner('a'), w.policy).open('m')).senderKeyId).toBe('a');
    expect((await withOrgBoundSender(inner(null), w.policy).open('m')).senderKeyId).toBeNull();
  });

  it('runCloudListen uses the wiring on both sides (mailbox options, handler list, relay-direct wrapper)', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../cleo-rpc-listen-cli.ts', import.meta.url)),
      'utf8',
    );
    expect(src).toContain('cloudListenSenderWiring(cfg, nexus)');
    expect(src).toContain('createAgentMbxCoreRpcMailbox(mbx, wiring.mailboxOptions)');
    expect(src).toContain('allowedSenderKeyIds: wiring.allowedSenderKeyIds');
    expect(src).toContain('withOrgBoundSender(mailbox, wiring.policy)');
  });
});
