/**
 * `orchestrate.client: true` isolation guard on the AgentMBX adapter.
 *
 * A client project (for example Axiom) may only send from and to its own
 * mailbox namespace; an ordinary project is unaffected.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AgentMbxClient,
  type ClientIsolationPolicy,
  createAgentMbxClient,
  createProjectAgentMbxClient,
  E_CLIENT_ISOLATION,
  leadMailboxName,
  resolveClientIsolation,
  withClientIsolation,
} from '../agentmbx.js';

vi.mock('../../sessions/role-guard.js', () => ({
  assertSessionHolder: vi.fn().mockResolvedValue(undefined),
}));

const ok = { exitCode: 0, stdout: JSON.stringify({ id: 'm1' }), stderr: '', missing: false };
const lead = leadMailboxName('Axiom', 'p-axiom');
const epicLead = leadMailboxName('Axiom', 'p-axiom', 'T100');
const policy: ClientIsolationPolicy = { names: [lead], prefixes: ['axiom'] };

function recording() {
  const runner = vi.fn(async (_args: readonly string[]) => ok);
  return { runner, client: createAgentMbxClient(runner) };
}
const base = { subject: 's', body: 'b' };

describe('withClientIsolation', () => {
  it('passes the client through unchanged when the project is not a client project', () => {
    const { client } = recording();
    expect(withClientIsolation(client, null)).toBe(client);
  });

  it('allows sends inside the project namespace', async () => {
    const { runner, client } = recording();
    const guarded = withClientIsolation(client, policy);
    for (const [as, to] of [
      [lead, lead],
      ['axiom-worker-1', lead],
      [epicLead, 'axiom'],
      ['axiom-w1', 'axiom-w2, axiom-w3'],
    ] as const) {
      expect((await guarded.send({ as, to, ...base })).ok).toBe(true);
    }
    expect(runner).toHaveBeenCalledTimes(4);
  });

  it('refuses a recipient or sender outside the namespace without calling AgentMBX', async () => {
    const { runner, client } = recording();
    const guarded = withClientIsolation(client, policy);
    const toPersonal = await guarded.send({ as: lead, to: 'cleocode-lead', ...base });
    const fromPersonal = await guarded.send({ as: 'cleocode-lead', to: lead, ...base });
    const mixed = await guarded.send({ as: lead, to: `${lead},vida-lead`, ...base });
    for (const r of [toPersonal, fromPersonal, mixed]) {
      expect(r.ok).toBe(false);
      expect(!r.ok && r.warning).toContain(E_CLIENT_ISOLATION);
    }
    expect(!mixed.ok && mixed.warning).toContain('vida-lead');
    expect(runner).not.toHaveBeenCalled();
  });

  it('does not treat a longer name sharing the prefix characters as inside the namespace', async () => {
    const { runner, client } = recording();
    const guarded = withClientIsolation(client, policy);
    const r = await guarded.send({ as: lead, to: 'axiomatic-lead', ...base });
    expect(r.ok).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it('an empty namespace refuses every send (fail closed)', async () => {
    const { runner, client } = recording();
    const guarded = withClientIsolation(client, { names: [], prefixes: [] });
    expect((await guarded.send({ as: 'a1', to: 'b1', ...base })).ok).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it('leaves reads untouched', async () => {
    const { client } = recording();
    const spy = vi.spyOn(client, 'inbox');
    const guarded: AgentMbxClient = withClientIsolation(client, policy);
    await guarded.inbox('cleocode-lead');
    expect(spy).toHaveBeenCalledWith('cleocode-lead');
  });
});

describe('resolveClientIsolation / createProjectAgentMbxClient', () => {
  const dirs: string[] = [];
  beforeEach(() => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function project(orchestrate: Record<string, unknown> | undefined): string {
    const root = mkdtempSync(join(tmpdir(), 'cleo-client-iso-'));
    dirs.push(root);
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(
      join(root, '.cleo', 'config.json'),
      JSON.stringify(orchestrate ? { orchestrate } : {}),
    );
    return root;
  }

  it('defaults to not a client project when client is unset or false', async () => {
    expect(await resolveClientIsolation(project(undefined))).toBeNull();
    expect(await resolveClientIsolation(project({ client: false }))).toBeNull();
    const { client } = recording();
    expect(await createProjectAgentMbxClient(project({ client: false }), client)).toBe(client);
  });

  it('derives the namespace from the lead mailbox and clientNamespace', async () => {
    const root = project({
      client: true,
      leadMailbox: { name: lead, projectId: 'p-axiom', cli: 'claude' },
      clientNamespace: 'axiom-analytics',
    });
    expect(await resolveClientIsolation(root)).toEqual({
      names: [lead],
      prefixes: ['axiom', 'axiom-analytics'],
    });
  });

  it('a client project with no namespace is refused on send', async () => {
    const { runner, client } = recording();
    const guarded = await createProjectAgentMbxClient(project({ client: true }), client);
    expect((await guarded.send({ as: 'a1', to: 'b1', ...base })).ok).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('leadMailboxSlug keeps hyphenated project names', () => {
  function projectWith(leadName: string): string {
    const root = mkdtempSync(join(tmpdir(), 'cleo-client-iso-slug-'));
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(
      join(root, '.cleo', 'config.json'),
      JSON.stringify({
        orchestrate: {
          client: true,
          leadMailbox: { name: leadName, projectId: 'p-myc', cli: 'claude' },
        },
      }),
    );
    return root;
  }

  it('extracts my-client from my-client-<hash>-lead and rejects my-other', async () => {
    const slugLead = leadMailboxName('My Client', 'p-myc');
    expect(slugLead).toMatch(/^my-client-[0-9a-f]{12}-lead$/);
    const root = projectWith(slugLead);
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    try {
      expect(await resolveClientIsolation(root)).toEqual({
        names: [slugLead],
        prefixes: ['my-client'],
      });
      const { runner, client } = recording();
      const guarded = await createProjectAgentMbxClient(root, client);
      expect((await guarded.send({ as: slugLead, to: 'my-client-dev', ...base })).ok).toBe(true);
      expect((await guarded.send({ as: slugLead, to: 'my-other', ...base })).ok).toBe(false);
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('an epic-scoped lead name still yields the project slug', async () => {
    const epic = leadMailboxName('My Client', 'p-myc', 'T100');
    expect(epic).toMatch(/^my-client-t100-[0-9a-f]{12}-lead$/);
    const root = projectWith(epic);
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    try {
      expect(await resolveClientIsolation(root)).toEqual({
        names: [epic],
        prefixes: ['my-client'],
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('cross-host name@host addresses', () => {
  it('matches the local mailbox part and rejects another namespace or malformed addresses', async () => {
    const { runner, client } = recording();
    const guarded = withClientIsolation(client, policy);
    expect((await guarded.send({ as: 'axiom@grok-box', to: 'axiom@macbook', ...base })).ok).toBe(
      true,
    );
    expect((await guarded.send({ as: lead, to: 'axiom-dev@grok-box', ...base })).ok).toBe(true);
    expect(runner).toHaveBeenCalledTimes(2);
    for (const to of ['other@macbook', 'axiom@', '@macbook', 'axiom@mac@book', 'axiom@Mac']) {
      expect((await guarded.send({ as: lead, to, ...base })).ok).toBe(false);
    }
    expect(runner).toHaveBeenCalledTimes(2);
  });
});
