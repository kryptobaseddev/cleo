/**
 * HeartbeatService — retired no-op.
 *
 * It used to POST an online-status heartbeat to the agent's Conduit cloud API
 * through `conduitFetch`. That cloud is retired; agent presence is now an
 * AgentMBX identity lease (`agentmbx identity claim`, adapter in
 * `packages/core/src/orchestrate/agentmbx.ts`). The class and its types stay
 * exported so existing callers compile, but it makes no network request.
 *
 * @task T218
 */

/** Heartbeat service configuration. */
export interface HeartbeatConfig {
  /** Agent ID to send heartbeats for. */
  agentId: string;
  /** @deprecated No longer used: the Conduit heartbeat was retired. */
  apiKey: string;
  /** @deprecated No longer used: the Conduit heartbeat was retired. */
  apiBaseUrl: string;
  /** @deprecated No longer used: the Conduit heartbeat was retired. */
  intervalMs?: number;
}

/**
 * Retired no-op kept for source compatibility. start() and stop() only flip
 * the running flag; nothing is sent and no failure is ever counted.
 *
 * @deprecated Presence is an AgentMBX identity lease, not a heartbeat.
 */
export class HeartbeatService {
  private running = false;

  /** @param config - Accepted for source compatibility; nothing reads it. */
  constructor(readonly config: HeartbeatConfig) {}

  /** Mark running. Sends nothing. */
  start(): void {
    this.running = true;
  }

  /** Mark stopped. */
  stop(): void {
    this.running = false;
  }

  /** Get heartbeat service status. consecutiveFailures is always 0. */
  status(): { running: boolean; consecutiveFailures: number } {
    return { running: this.running, consecutiveFailures: 0 };
  }
}
