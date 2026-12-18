/**
 * Worker MCP profile (T15065): a worker loads only the MCP servers its task
 * needs, mbx by default, plus servers named by `mcp:<server>` labels.
 *
 * @task T15065
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnContext } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexWorkerMcp } from '../../codex/spawn.js';
import { prepareWorkerMcp, WORKER_MCP_FILE } from '../lead-mcp.js';
import { buildClaudeArgs } from '../spawn.js';

describe('worker MCP profile (T15065)', () => {
  let root: string;
  let project: string;
  let spawnDir: string;
  let mbxBin: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'worker-mcp-'));
    project = join(root, 'project');
    spawnDir = join(root, 'spawn');
    mkdirSync(project);
    mkdirSync(spawnDir);
    mkdirSync(join(root, 'bin'));
    mbxBin = join(root, 'bin', 'agentmbx');
    writeFileSync(mbxBin, '#!/bin/sh\n');
    chmodSync(mbxBin, 0o755);
    writeFileSync(
      join(root, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          mbx: { type: 'stdio', command: mbxBin, args: ['mcp'] },
          playwright: { type: 'stdio', command: 'npx', args: ['@playwright/mcp'] },
          robloxstudio: { type: 'stdio', command: 'npx', args: ['robloxstudio-mcp'] },
        },
      }),
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('claude: loads mbx only by default, strictly', async () => {
    const setup = await prepareWorkerMcp(spawnDir, project, ['mbx'], { HOME: root });
    const file = join(spawnDir, WORKER_MCP_FILE);
    expect(setup.args).toEqual(['--mcp-config', file, '--strict-mcp-config']);
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).mcpServers)).toEqual(['mbx']);
    expect(setup.report).toEqual({ servers: ['mbx'], missing: [], applied: true });
  });

  it('claude: adds a requested server and reports an unknown one', async () => {
    const setup = await prepareWorkerMcp(spawnDir, project, ['mbx', 'playwright', 'nope'], {
      HOME: root,
    });
    const config = JSON.parse(readFileSync(join(spawnDir, WORKER_MCP_FILE), 'utf8'));
    expect(Object.keys(config.mcpServers)).toEqual(['mbx', 'playwright']);
    expect(setup.report).toEqual({
      servers: ['mbx', 'playwright'],
      missing: ['nope'],
      applied: true,
    });
  });

  it.each([
    ['not configured', {}],
    ['refused', { mbx: { type: 'stdio', command: 'bash', args: ['mcp'] } }],
  ])('claude: without a valid mbx (%s) the profile is not applied, with a warning', async (_, servers) => {
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ mcpServers: servers }));
    const setup = await prepareWorkerMcp(spawnDir, project, ['mbx', 'playwright'], { HOME: root });
    expect(setup.args).toEqual([]);
    expect(setup.report).toMatchObject({ servers: [], missing: ['mbx'], applied: false });
    expect(setup.report.warning).toMatch(/keeps its mailbox/);
    expect(existsSync(join(spawnDir, WORKER_MCP_FILE))).toBe(false);
  });

  it('claude: puts the profile args in a worker argv before the prompt', () => {
    const context: SpawnContext = { taskId: 'T1', prompt: 'work' };
    const args = buildClaudeArgs(context, '/p.txt', [], undefined, ['--strict-mcp-config']);
    expect(args.slice(-2)).toEqual(['--strict-mcp-config', '/p.txt']);
  });

  it('codex: disables every declared server outside the profile', () => {
    const config = join(root, 'config.toml'); // CODEX_HOME = root
    writeFileSync(
      config,
      [
        '[mcp_servers.mbx]',
        'command = "agentmbx"',
        '[mcp_servers.playwright]',
        '[mcp_servers.playwright.tools.browser_navigate]',
        '[mcp_servers.robloxstudio] # comment',
      ].join('\n'),
    );
    const profile = codexWorkerMcp(['mbx', 'figma'], { CODEX_HOME: root });
    expect(profile.args).toEqual([
      '-c',
      'mcp_servers.playwright.enabled=false',
      '-c',
      'mcp_servers.robloxstudio.enabled=false',
    ]);
    expect(profile.report).toEqual({ servers: ['mbx'], missing: ['figma'], applied: true });
  });
});
