/**
 * The Claude Code and Codex spawn providers apply a worker's MCP profile
 * themselves (T15065): the argv they launch carries it, read from the
 * worker's own environment.
 *
 * @task T15065
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { launched } = vi.hoisted(() => ({
  launched: [] as Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }>,
}));

const fakeChild = () => ({ pid: 4242, unref: () => undefined, on: () => undefined });

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (command: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
    launched.push({ command, args, env: opts?.env });
    return fakeChild();
  },
}));

vi.mock('../../shared/cli-spawn.js', () => ({
  spawnCli: (command: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
    launched.push({ command, args, env: opts?.env });
    return fakeChild();
  },
}));

vi.mock('../../../cant-context.js', () => ({
  buildCantEnrichedPrompt: async (opts: { basePrompt: string }) => opts.basePrompt,
}));

describe('spawn providers apply the worker MCP profile (T15065)', () => {
  let root: string;

  beforeEach(() => {
    launched.length = 0;
    root = mkdtempSync(join(tmpdir(), 'worker-mcp-spawn-'));
    mkdirSync(join(root, 'project'));
    mkdirSync(join(root, 'bin'));
    const mbxBin = join(root, 'bin', 'agentmbx');
    writeFileSync(mbxBin, '#!/bin/sh\n');
    chmodSync(mbxBin, 0o755);
    writeFileSync(
      join(root, '.claude.json'),
      JSON.stringify({ mcpServers: { mbx: { type: 'stdio', command: mbxBin, args: ['mcp'] } } }),
    );
    writeFileSync(
      join(root, 'config.toml'),
      '[mcp_servers.mbx]\ncommand = "agentmbx"\n[mcp_servers.playwright]\ncommand = "npx"\n',
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('claude: a worker argv carries the strict profile', async () => {
    const { ClaudeCodeSpawnProvider } = await import('../spawn.js');
    const result = await new ClaudeCodeSpawnProvider().spawn({
      taskId: 'T1',
      prompt: 'work',
      workingDirectory: join(root, 'project'),
      workerMcpServers: ['mbx'],
      options: { env: { HOME: root } },
    });
    expect(result.workerMcp).toEqual({ servers: ['mbx'], missing: [], applied: true });
    expect(launched[0]?.args).toContain('--strict-mcp-config');
  });

  it('claude: no profile requested, no MCP flags', async () => {
    const { ClaudeCodeSpawnProvider } = await import('../spawn.js');
    const result = await new ClaudeCodeSpawnProvider().spawn({
      taskId: 'T1',
      prompt: 'work',
      workingDirectory: join(root, 'project'),
      options: { env: { HOME: root } },
    });
    expect(result.workerMcp).toBeUndefined();
    expect(launched[0]?.args).not.toContain('--strict-mcp-config');
  });

  it('codex: reads CODEX_HOME from the worker env and passes it to the child', async () => {
    const { CodexSpawnProvider } = await import('../../codex/spawn.js');
    const result = await new CodexSpawnProvider().spawn({
      taskId: 'T1',
      prompt: 'work',
      workerMcpServers: ['mbx'],
      options: { env: { CODEX_HOME: root } },
    });
    expect(result.workerMcp).toEqual({ servers: ['mbx'], missing: [], applied: true });
    expect(launched[0]?.args.slice(0, 2)).toEqual(['-c', 'mcp_servers.playwright.enabled=false']);
    expect(launched[0]?.env?.CODEX_HOME).toBe(root);
  });
});
