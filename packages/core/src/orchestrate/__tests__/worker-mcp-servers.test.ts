/**
 * Worker MCP profile from task labels (T15065).
 *
 * @task T15065
 */

import { describe, expect, it } from 'vitest';
import { workerMcpServers } from '../spawn-ops.js';

describe('workerMcpServers (T15065)', () => {
  it('defaults to the mailbox only', () => {
    expect(workerMcpServers(undefined)).toEqual(['mbx']);
    expect(workerMcpServers(['perf'])).toEqual(['mbx']);
  });

  it('adds each server named by an mcp: label, once', () => {
    expect(workerMcpServers(['mcp:playwright', 'mcp:mbx', 'mcp: playwright', 'mcp:'])).toEqual([
      'mbx',
      'playwright',
    ]);
  });
});
