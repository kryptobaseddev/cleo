/**
 * Shared test fixture that starts a real in-process signing broker over a
 * temporary Unix socket and authenticates the current test process session.
 *
 * Used by tests that exercise fail-closed severity attestation or signed gate
 * audits (T15383) without falling back to the legacy shared project key file.
 *
 * @task T15383
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSigningRole, SessionPublicIdentity } from '@cleocode/contracts';
import {
  SIGNING_ADMIN_TOKEN_ENV,
  SIGNING_BOOTSTRAP_TOKEN_ENV,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_TOKEN_ENV,
} from '@cleocode/contracts/signing-identity.js';
import {
  resetResolvedBrokerClients,
  SigningBrokerClient,
  type SigningBrokerServerHandle,
  startSigningBrokerServer,
} from '../signing-broker.js';

/** Handle returned by {@link startTestSigningBroker}. */
export interface TestSigningBrokerEnv {
  /** Running signing broker server handle. */
  broker: SigningBrokerServerHandle;
  /** Registered session's public identity (use `identity.pubkeyHex` for `ownerPubkeys`). */
  identity: SessionPublicIdentity;
  /** Unix socket path exported into `CLEO_SIGNING_BROKER_SOCKET`. */
  socketPath: string;
  /** Stop the broker, restore process env, and remove the temp socket directory. */
  cleanup: () => Promise<void>;
}

/**
 * Start a real signing broker for the duration of a test and export the
 * session's bootstrap token + socket path into `process.env`.
 */
export async function startTestSigningBroker(opts?: {
  sessionId?: string;
  agentId?: string;
  role?: AgentSigningRole;
}): Promise<TestSigningBrokerEnv> {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-test-broker-'));
  const socketPath = join(dir, 'broker.sock');
  const uid = process.getuid?.() ?? 0;

  const prevSocket = process.env[SIGNING_BROKER_SOCKET_ENV];
  const prevBoot = process.env[SIGNING_BOOTSTRAP_TOKEN_ENV];
  const prevTok = process.env[SIGNING_TOKEN_ENV];
  const prevAdmin = process.env[SIGNING_ADMIN_TOKEN_ENV];

  const broker = await startSigningBrokerServer({
    socketPath,
    peerCredentialsResolver: async () => ({ pid: process.pid, uid }),
  });

  const adminClient = new SigningBrokerClient({ socketPath });
  const provisioned = await adminClient.registerSession(broker.adminToken, {
    sessionId:
      opts?.sessionId ?? `ses_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    agentId: opts?.agentId ?? 'agent-test',
    role: opts?.role ?? 'lead',
  });

  resetResolvedBrokerClients();
  process.env[SIGNING_BROKER_SOCKET_ENV] = socketPath;
  process.env[SIGNING_BOOTSTRAP_TOKEN_ENV] = provisioned.bootstrapToken;
  delete process.env[SIGNING_TOKEN_ENV];
  delete process.env[SIGNING_ADMIN_TOKEN_ENV];

  return {
    broker,
    identity: provisioned.identity,
    socketPath,
    cleanup: async () => {
      resetResolvedBrokerClients();
      if (prevSocket === undefined) delete process.env[SIGNING_BROKER_SOCKET_ENV];
      else process.env[SIGNING_BROKER_SOCKET_ENV] = prevSocket;
      if (prevBoot === undefined) delete process.env[SIGNING_BOOTSTRAP_TOKEN_ENV];
      else process.env[SIGNING_BOOTSTRAP_TOKEN_ENV] = prevBoot;
      if (prevTok === undefined) delete process.env[SIGNING_TOKEN_ENV];
      else process.env[SIGNING_TOKEN_ENV] = prevTok;
      if (prevAdmin === undefined) delete process.env[SIGNING_ADMIN_TOKEN_ENV];
      else process.env[SIGNING_ADMIN_TOKEN_ENV] = prevAdmin;
      await broker.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
