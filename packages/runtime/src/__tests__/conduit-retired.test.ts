/**
 * Conduit is off the runtime path: AgentPoller and HeartbeatService never call
 * `conduitFetch` or the network, even for a non-retired base URL and with
 * group conversations configured.
 *
 * @task T13933
 */

import type { ConduitMessage, Transport } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const conduitFetch = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/core/conduit/cloud-endpoint.js', () => ({ conduitFetch }));

import { AgentPoller } from '../services/agent-poller.js';
import { HeartbeatService } from '../services/heartbeat.js';

const LIVE_LOOKING_URL = 'https://cloud.example.test/api/v1';
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  conduitFetch.mockReset();
  fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runtime services no longer use Conduit', () => {
  it('AgentPoller without a transport is idle: no conduitFetch, no fetch', async () => {
    const poller = new AgentPoller({
      agentId: 'agent-1',
      apiKey: 'sk_test_key',
      apiBaseUrl: LIVE_LOOKING_URL,
      pollIntervalMs: 60_000,
      groupConversationIds: ['conv-1'],
    });
    const seen: ConduitMessage[] = [];
    poller.onMessage((m) => seen.push(m));
    poller.start();
    await settle();
    poller.stop();
    expect(conduitFetch).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('AgentPoller still delivers from an injected transport, once per message id', async () => {
    const msg: ConduitMessage = {
      id: 'm1',
      from: 'lead',
      content: 'hi',
      timestamp: '2026-12-11T00:00:00.000Z',
    };
    const transport = {
      name: 'local',
      connect: async () => {},
      disconnect: async () => {},
      push: async () => ({ messageId: 'x' }),
      poll: vi.fn(async (): Promise<ConduitMessage[]> => [msg]),
      ack: async () => {},
    } as Transport;
    const poller = new AgentPoller({
      agentId: 'agent-1',
      apiKey: 'k',
      apiBaseUrl: LIVE_LOOKING_URL,
      pollIntervalMs: 5,
      groupConversationIds: ['conv-1'],
      transport,
    });
    const seen: ConduitMessage[] = [];
    poller.onMessage((m) => seen.push(m));
    poller.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    poller.stop();
    expect(seen).toEqual([msg]);
    expect(conduitFetch).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('HeartbeatService sends nothing for a non-retired URL and reports no failures', async () => {
    const heartbeat = new HeartbeatService({
      agentId: 'agent-1',
      apiKey: 'k',
      apiBaseUrl: LIVE_LOOKING_URL,
      intervalMs: 5,
    });
    heartbeat.start();
    expect(heartbeat.status()).toEqual({ running: true, consecutiveFailures: 0 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    heartbeat.stop();
    expect(heartbeat.status()).toEqual({ running: false, consecutiveFailures: 0 });
    expect(conduitFetch).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
