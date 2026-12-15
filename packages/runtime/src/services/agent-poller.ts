/**
 * AgentPoller — delivers messages from an injected {@link Transport} to a handler.
 *
 * The legacy Conduit/SignalDock HTTP paths (the raw `/messages/peek` fallback and
 * group-conversation @mention polling) were retired: AgentMBX is the mailbox
 * (`packages/core/src/orchestrate/agentmbx.ts`), and no runtime service calls
 * `conduitFetch` any more. Without a transport the poller has nothing to poll
 * and stays idle. The HTTP-era config fields are kept so callers still compile.
 *
 * @task T183
 */

import type { ConduitMessage, Transport } from '@cleocode/contracts';

/** Message handler callback. */
export type MessageHandler = (message: ConduitMessage) => void;

/** Poller configuration. */
export interface AgentPollerConfig {
  /** Agent ID to poll as. */
  agentId: string;
  /** @deprecated No longer used: the Conduit HTTP fallback was retired. Kept for source compatibility. */
  apiKey: string;
  /** @deprecated No longer used: the Conduit HTTP fallback was retired. Kept for source compatibility. */
  apiBaseUrl: string;
  /** Poll interval in milliseconds. Default: 5000. */
  pollIntervalMs?: number;
  /** @deprecated No longer used: group conversation polling over Conduit HTTP was retired. */
  groupConversationIds?: string[];
  /** @deprecated No longer used: group conversation polling over Conduit HTTP was retired. */
  groupPollLimit?: number;
  /**
   * Transport instance for polling messages. poll() delegates to
   * transport.poll(); the transport must already be connected. Without one the
   * poller makes no request.
   */
  transport?: Transport;
}

const DEFAULT_POLL_INTERVAL = 5000;

/**
 * AgentPoller service — polls the injected transport and deduplicates
 * messages by ID.
 */
export class AgentPoller {
  private config: AgentPollerConfig;
  private handler: MessageHandler | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private seenMessageIds = new Set<string>();
  private running = false;

  constructor(config: AgentPollerConfig) {
    this.config = config;
  }

  /** Register a message handler. */
  onMessage(handler: MessageHandler): void {
    this.handler = handler;
  }

  /** Start the polling loop. */
  start(): void {
    if (this.running) return;
    this.running = true;

    const intervalMs = this.config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL;

    // Initial poll immediately
    void this.pollCycle();

    this.interval = setInterval(() => {
      void this.pollCycle();
    }, intervalMs);
  }

  /** Stop the polling loop. */
  stop(): void {
    this.running = false;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  /** Get poller status. */
  status(): { running: boolean; seenCount: number } {
    return {
      running: this.running,
      seenCount: this.seenMessageIds.size,
    };
  }

  /** Single poll cycle over the injected transport. */
  private async pollCycle(): Promise<void> {
    const handler = this.handler;
    const transport = this.config.transport;
    if (!handler || !transport) return;

    const newMessages: ConduitMessage[] = [];
    try {
      for (const msg of await transport.poll({ limit: 50 })) {
        if (!this.seenMessageIds.has(msg.id)) {
          this.seenMessageIds.add(msg.id);
          newMessages.push(msg);
        }
      }
    } catch {
      // Best-effort — don't crash the loop
    }

    for (const msg of newMessages) {
      handler(msg);
    }

    // Prevent unbounded growth of seen set (keep last 5000)
    if (this.seenMessageIds.size > 5000) {
      const entries = [...this.seenMessageIds];
      this.seenMessageIds = new Set(entries.slice(-3000));
    }
  }
}
