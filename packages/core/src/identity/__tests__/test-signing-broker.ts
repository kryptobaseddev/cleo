/**
 * Shared test fixture that starts a real in-process signing broker over a
 * temporary Unix socket and binds the current test process `(pid, startTime)`
 * as a registered root (zero bearer tokens in env).
 *
 * Used by tests that exercise fail-closed agent signing or severity
 * attestation (T15383).
 *
 * @task T15383
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionPublicIdentity, SigningAgentRole } from '@cleocode/contracts';
import { SIGNING_BROKER_SOCKET_ENV } from '@cleocode/contracts/signing-identity.js';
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
 * Start a real signing broker for the duration of a test, bind `process.pid`
 * as the registered session root, and export ONLY `CLEO_SIGNING_BROKER_SOCKET`.
 */
export async function startTestSigningBroker(opts?: {
  sessionId?: string;
  agentId?: string;
  role?: SigningAgentRole;
}): Promise<TestSigningBrokerEnv> {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-test-broker-'));
  const socketPath = join(dir, 'broker.sock');
  const uid = process.getuid?.() ?? 0;
  const startTime = '100000';

  const prevSocket = process.env[SIGNING_BROKER_SOCKET_ENV];

  const broker = await startSigningBrokerServer({
    socketPath,
    removeDirOnClose: true,
    peerCredentialsResolver: async () => ({ pid: process.pid, uid, pidStartTime: startTime }),
    processTreeReader: (pid) =>
      pid === process.pid ? { pid: process.pid, ppid: 1, startTime, uid } : null,
  });

  const adminClient = new SigningBrokerClient({ socketPath, adminToken: broker.adminToken });
  const provisioned = await adminClient.registerSession({
    sessionId:
      opts?.sessionId ?? `ses_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    agentId: opts?.agentId ?? 'agent-test',
    role: opts?.role ?? 'lead',
    rootPid: process.pid,
    rootStartTime: startTime,
  });

  resetResolvedBrokerClients();
  process.env[SIGNING_BROKER_SOCKET_ENV] = socketPath;

  return {
    broker,
    identity: provisioned.identity,
    socketPath,
    cleanup: async () => {
      resetResolvedBrokerClients();
      if (prevSocket === undefined) delete process.env[SIGNING_BROKER_SOCKET_ENV];
      else process.env[SIGNING_BROKER_SOCKET_ENV] = prevSocket;
      await broker.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
