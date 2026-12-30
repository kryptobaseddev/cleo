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
import { codexWorkerMcp, writeCodexWorktreeMcp } from '../../codex/spawn.js';
import { prepareWorkerMcp, WORKER_MCP_FILE, writeClaudeWorktreeMcp } from '../lead-mcp.js';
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
        'command = "npx"',
        '[mcp_servers.playwright.tools.browser_navigate]',
        '[mcp_servers.robloxstudio] # comment',
        'command = "npx"',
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

  it('orca claude: allows the profile by name only, self-ignored, the mailbox by its command (T15081)', async () => {
    writeFileSync(
      join(root, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          mailbox: { type: 'stdio', command: mbxBin, args: ['mcp'] },
          playwright: {
            type: 'stdio',
            command: 'npx',
            args: ['@playwright/mcp', '--token=SECRET'],
          },
          context7: { type: 'http', url: 'https://example.invalid/mcp' },
          robloxstudio: { type: 'stdio', command: 'npx', args: ['robloxstudio-mcp'] },
        },
      }),
    );
    const report = await writeClaudeWorktreeMcp(
      project,
      ['mbx', 'playwright', 'context7', 'nope'],
      {
        HOME: root,
      },
    );
    expect(report).toEqual({
      servers: ['mailbox', 'playwright', 'context7'],
      missing: ['nope'],
      applied: true,
    });
    const settings = readFileSync(join(project, '.claude', 'settings.local.json'), 'utf8');
    expect(JSON.parse(settings)).toEqual({
      allowedMcpServers: [
        { serverName: 'mailbox' },
        { serverName: 'playwright' },
        { serverName: 'context7' },
      ],
    });
    expect(settings).not.toContain('SECRET');
    expect(readFileSync(join(project, '.claude', '.gitignore'), 'utf8')).toBe(
      '/.gitignore\n/settings.local.json\n',
    );
    // A relaunch rewrites CLEO's own file.
    expect((await writeClaudeWorktreeMcp(project, ['mbx'], { HOME: root })).applied).toBe(true);
  });

  it.each([
    ['settings.local.json', '{"permissions":{"allow":["Bash"]}}'],
    ['.gitignore', 'node_modules\n'],
  ])('orca claude: a worktree %s CLEO did not write is left alone (T15081)', async (name, text) => {
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(project, '.claude', name), text);
    const report = await writeClaudeWorktreeMcp(project, ['mbx'], { HOME: root });
    expect(report).toMatchObject({ applied: false });
    expect(readFileSync(join(project, '.claude', name), 'utf8')).toBe(text);
    expect(existsSync(join(project, '.claude', 'settings.local.json'))).toBe(
      name === 'settings.local.json',
    );
  });

  it('the mailbox is also found when node runs its installed script, whatever its name (T15081)', async () => {
    const node = join(root, 'bin', 'node');
    writeFileSync(node, '#!/bin/sh\n');
    const script = join(root, 'lib', 'node_modules', 'agentmbx', 'bin', 'agentmbx.js');
    mkdirSync(join(script, '..'), { recursive: true });
    writeFileSync(script, '');
    const other = join(root, 'other.js');
    writeFileSync(other, '');
    const user = (args: string[]) =>
      writeFileSync(
        join(root, '.claude.json'),
        JSON.stringify({ mcpServers: { mailbox: { type: 'stdio', command: node, args } } }),
      );
    user([script, 'mcp']);
    expect(await writeClaudeWorktreeMcp(project, ['mbx'], { HOME: root })).toEqual({
      servers: ['mailbox'],
      missing: [],
      applied: true,
    });
    // Another script, or the mailbox script with another verb, is not the mailbox.
    for (const args of [
      [other, 'mcp'],
      [script, 'login'],
      ['-e', script, 'mcp'],
    ]) {
      user(args);
      const report = await writeClaudeWorktreeMcp(project, ['mbx'], { HOME: root });
      expect(report).toMatchObject({ applied: false });
    }
    writeFileSync(
      join(root, 'config.toml'),
      `[mcp_servers.mailbox]\ncommand = "${node}"\nargs = ["${script}", "mcp"]\n[mcp_servers.other]\ncommand = "${node}"\nargs = ["${other}"]\n`,
    );
    expect(codexWorkerMcp(['mbx'], { CODEX_HOME: root })).toMatchObject({
      disabled: new Map([['other', 'command']]),
      report: { servers: ['mailbox'], missing: [] },
    });
  });

  it('orca claude: without a valid mailbox nothing is written (T15081)', async () => {
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ mcpServers: {} }));
    const report = await writeClaudeWorktreeMcp(project, ['mbx'], { HOME: root });
    expect(report).toMatchObject({ applied: false });
    expect(report.warning).toMatch(/keeps its mailbox/);
    expect(existsSync(join(project, '.claude'))).toBe(false);
  });

  it('orca codex: disables the rest in a self-ignoring worktree config, never the mailbox (T15081)', async () => {
    writeFileSync(
      join(root, 'config.toml'),
      [
        '[mcp_servers.mailbox]',
        'command = "/opt/bin/agentmbx"',
        'args = ["mcp"]',
        '[mcp_servers.playwright]',
        'command = "npx"',
        '[mcp_servers.docs]',
        'url = "https://example.invalid/mcp"',
        '[mcp_servers.no-transport]',
        'enabled = false',
      ].join('\n'),
    );
    const report = await writeCodexWorktreeMcp(project, ['mbx'], { CODEX_HOME: root });
    expect(report).toEqual({ servers: ['mailbox'], missing: [], applied: true });
    expect(readFileSync(join(project, '.codex', 'config.toml'), 'utf8')).toBe(
      [
        '# CLEO worker MCP profile (generated; T15081)\n',
        '[mcp_servers.playwright]\ncommand = "false"\nenabled = false\n',
        '[mcp_servers.docs]\nurl = "http://127.0.0.1:9/"\nenabled = false\n',
      ].join('\n'),
    );
    expect(readFileSync(join(project, '.codex', '.gitignore'), 'utf8')).toBe('*\n');
    writeFileSync(join(project, '.codex', 'config.toml'), 'model = "x"\n');
    const own = await writeCodexWorktreeMcp(project, ['mbx'], { CODEX_HOME: root });
    expect(own).toMatchObject({ applied: false });
    expect(readFileSync(join(project, '.codex', 'config.toml'), 'utf8')).toBe('model = "x"\n');
  });

  it.each([
    ['with the server', '[mcp_servers.docs]\nurl = "https://example.invalid/mcp"\n'],
    ['without the server', 'model = "x"\n'],
  ])('orca codex: every table in the written file is valid on its own, user config %s (T16432)', async (_case, config) => {
    writeFileSync(join(root, 'config.toml'), config);
    await writeCodexWorktreeMcp(project, ['mbx'], { CODEX_HOME: root });
    const [, ...tables] = readFileSync(join(project, '.codex', 'config.toml'), 'utf8').split(
      /^(?=\[)/m,
    );
    expect(tables).toHaveLength(config.includes('docs') ? 1 : 0);
    // Codex: "invalid transport in mcp_servers.<name>" for a table without one.
    for (const table of tables) expect(table).toMatch(/^(command|url) = ".+"$/m);
    expect(readFileSync(join(root, 'config.toml'), 'utf8')).toBe(config);
  });

  it('orca codex: repairs its old tables and keeps other content byte for byte (T16432)', async () => {
    writeFileSync(join(root, 'config.toml'), '[mcp_servers.docs]\nurl = "https://a.invalid"\n');
    mkdirSync(join(project, '.codex'));
    const file = join(project, '.codex', 'config.toml');
    const marker = '# CLEO worker MCP profile (generated; T15081)\n';
    const other = 'model = "x"  # mine\n\n[tui]\ntheme = "dark"\n';
    const edited = '\n[mcp_servers.edited]\nenabled = false\ncommand = "npx"\n';
    const old = (name: string) => `\n[mcp_servers.${name}]\nenabled = false\n`;
    writeFileSync(file, `${marker}${other}${old('gone')}${old('docs')}${edited}`);
    await writeCodexWorktreeMcp(project, ['mbx'], { CODEX_HOME: root });
    const repaired = `${marker}${other}${edited}\n[mcp_servers.docs]\nurl = "http://127.0.0.1:9/"\nenabled = false\n`;
    expect(readFileSync(file, 'utf8')).toBe(repaired);
    await writeCodexWorktreeMcp(project, ['mbx'], { CODEX_HOME: root });
    expect(readFileSync(file, 'utf8')).toBe(repaired);
    // No blank lines around the old tables, and no line break at the end.
    const bare = (name: string) => `[mcp_servers.${name}]\nenabled = false\n`;
    writeFileSync(
      file,
      `${marker}${bare('gone')}${bare('docs')}# mine\n[a]\nb = 1\n${bare('gone')}[tui]\ntheme = "dark"`,
    );
    await writeCodexWorktreeMcp(project, ['mbx'], { CODEX_HOME: root });
    const joined = `${marker}# mine\n[a]\nb = 1\n[tui]\ntheme = "dark"\n\n[mcp_servers.docs]\nurl = "http://127.0.0.1:9/"\nenabled = false\n`;
    expect(readFileSync(file, 'utf8')).toBe(joined);
    await writeCodexWorktreeMcp(project, ['mbx'], { CODEX_HOME: root });
    expect(readFileSync(file, 'utf8')).toBe(joined);
  });

  it('orca codex: an unreadable user config writes no entry and says what stays on (T16432)', async () => {
    const env = { CODEX_HOME: join(root, 'nowhere') };
    const report = await writeCodexWorktreeMcp(project, ['mbx'], env);
    expect(report).toMatchObject({ applied: false });
    expect(report.warning).toMatch(/every server the worker's Codex config enables stays on/);
    expect(existsSync(join(project, '.codex'))).toBe(false);
    const marker = '# CLEO worker MCP profile (generated; T15081)\n';
    mkdirSync(join(project, '.codex'));
    const file = join(project, '.codex', 'config.toml');
    writeFileSync(file, `${marker}\n[mcp_servers.gone]\nenabled = false\n`);
    await writeCodexWorktreeMcp(project, ['mbx'], env);
    expect(readFileSync(file, 'utf8')).toBe(marker);
  });
});
