/** Project-local activation delivery, ownership and hash-guarded removal. */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ProjectHookDeliveryOptions,
  ProjectHookDeliveryReceiptSchema,
} from '@cleocode/contracts/project-hook-delivery.js';
import {
  createProjectHookDeliveryServices,
  resolveProjectHookContext,
} from '@cleocode/core/hooks/project-state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasUnsupportedProjectHookDelivery,
  syncProjectHookProviders,
} from '../project-hook-delivery.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function options(): Promise<ProjectHookDeliveryOptions> {
  const root = await mkdtemp(join(tmpdir(), 'cleo-project-delivery-'));
  dirs.push(root);
  execFileSync('git', ['init', '--quiet', root]);
  await mkdir(join(root, '.codex'));
  return {
    services: createProjectHookDeliveryServices(),
    projectRoot: root,
    stateDir: join(root, '.git/cleo-project-hooks'),
    providers: ['codex'],
    events: ['PreToolUse'],
    enabled: true,
    dryRun: false,
  };
}
/** A root checkout plus a linked worktree, each with its own Git-private receipt directory. */
async function linkedWorktree(): Promise<{
  main: ProjectHookDeliveryOptions;
  worktree: ProjectHookDeliveryOptions;
}> {
  const main = await options();
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', main.projectRoot, ...args], { encoding: 'utf8' }).trim();
  git(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'T1 init',
  );
  const path = await realpath(main.projectRoot);
  git('worktree', 'add', '-q', '-b', 'wt', join(path, '..', 'wt-' + path.split('/').pop()));
  const worktreeRoot = join(path, '..', 'wt-' + path.split('/').pop());
  dirs.push(worktreeRoot);
  const context = resolveProjectHookContext(worktreeRoot);
  return {
    main: { ...main, projectRoot: path, stateDir: join(path, '.git/cleo-project-hooks') },
    worktree: { ...main, projectRoot: context.projectRoot, stateDir: context.stateDir },
  };
}
describe('Codex delivery from a linked worktree (T13772)', () => {
  it('writes the root checkout config Codex reads and keeps the worktree layer discoverable', async () => {
    const { main, worktree } = await linkedWorktree();
    const result = (await syncProjectHookProviders(worktree))[0];
    expect(result?.state).toBe('installed');
    expect(result?.diagnostics).toContain('HOOK_ROOT_CHECKOUT_DELIVERY');
    expect(result?.configPath).toBe(join(main.projectRoot, '.codex/hooks.json'));
    expect(await readFile(join(main.projectRoot, '.codex/hooks.json'), 'utf8')).toContain(
      '--provider codex --event PreToolUse',
    );
    // Codex discovers the layer only through the worktree's own .codex directory.
    expect(existsSync(join(worktree.projectRoot, '.codex'))).toBe(true);
    expect(existsSync(join(worktree.projectRoot, '.codex/hooks.json'))).toBe(false);
    // The runner resolves the invoking worktree from its cwd, not the root checkout.
    expect(resolveProjectHookContext(worktree.projectRoot).projectRoot).toBe(worktree.projectRoot);
    // One shared receipt: the root checkout sees the same delivery as its own.
    expect(existsSync(join(main.stateDir, 'provider-codex.json'))).toBe(true);
    expect((await syncProjectHookProviders(main))[0]?.state).toBe('current');
    expect((await syncProjectHookProviders(worktree))[0]?.state).toBe('current');
  });
  it('a worktree only grows the shared root entry; a root sync can shrink it', async () => {
    const { main, worktree } = await linkedWorktree();
    const file = join(main.projectRoot, '.codex/hooks.json');
    await syncProjectHookProviders({
      ...main,
      events: ['PreToolUse', 'ResponseComplete', 'SessionStart'],
    });
    const full = await readFile(file, 'utf8');
    for (const event of ['PreToolUse', 'ResponseComplete', 'SessionStart'])
      expect(full).toContain('--event ' + event);
    // A subset activation in a worktree keeps every root event.
    expect((await syncProjectHookProviders(worktree))[0]?.state).toBe('current');
    expect(await readFile(file, 'utf8')).toBe(full);
    // A worktree with no agent bindings leaves the root untouched.
    const empty = (await syncProjectHookProviders({ ...worktree, events: [] }))[0];
    expect(empty?.diagnostics).toContain('HOOK_NO_AGENT_BINDINGS');
    expect(await readFile(file, 'utf8')).toBe(full);
    // Shrinking stays with the root checkout.
    await syncProjectHookProviders(main);
    expect(await readFile(file, 'utf8')).not.toContain('--event ResponseComplete');
    // A worktree event the root lacks is added alongside the root's.
    await syncProjectHookProviders({ ...worktree, events: ['ResponseComplete'] });
    const grown = await readFile(file, 'utf8');
    expect(grown).toContain('--event PreToolUse');
    expect(grown).toContain('--event ResponseComplete');
  });
  it('worktree disable keeps the shared root entry; root disable removes it', async () => {
    const { main, worktree } = await linkedWorktree();
    await rm(join(worktree.projectRoot, '.codex'), { recursive: true, force: true });
    await syncProjectHookProviders(worktree);
    const off = (
      await syncProjectHookProviders({ ...worktree, enabled: false, rollback: true })
    )[0];
    expect(off?.state).toBe('disabled');
    expect(off?.diagnostics).toContain('HOOK_ROOT_CHECKOUT_ENTRY_RETAINED');
    expect(existsSync(join(worktree.projectRoot, '.codex'))).toBe(false);
    expect(await readFile(join(main.projectRoot, '.codex/hooks.json'), 'utf8')).toContain(
      '# cleo-project-hook:v1',
    );
    await syncProjectHookProviders({ ...main, enabled: false, rollback: true });
    expect(existsSync(join(main.projectRoot, '.codex/hooks.json'))).toBe(false);
    expect(existsSync(join(main.stateDir, 'provider-codex.json'))).toBe(false);
  });
  it('removes a worktree-local entry an earlier release delivered by its receipt', async () => {
    const { main, worktree } = await linkedWorktree();
    // Produce the 10.17 shape: a worktree-local config plus a worktree receipt pointing at it.
    await syncProjectHookProviders(main);
    const legacy = join(worktree.projectRoot, '.codex/hooks.json');
    await mkdir(join(worktree.projectRoot, '.codex'));
    await writeFile(legacy, await readFile(join(main.projectRoot, '.codex/hooks.json'), 'utf8'));
    const receipt = JSON.parse(await readFile(join(main.stateDir, 'provider-codex.json'), 'utf8'));
    await mkdir(worktree.stateDir, { recursive: true });
    await writeFile(
      join(worktree.stateDir, 'provider-codex.json'),
      JSON.stringify({
        ...receipt,
        configPath: legacy,
        createdConfig: true,
        createdDir: undefined,
      }),
    );
    expect((await syncProjectHookProviders(worktree))[0]?.state).toBe('current');
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(join(worktree.stateDir, 'provider-codex.json'))).toBe(false);
    expect(existsSync(join(worktree.projectRoot, '.codex'))).toBe(true);
  });
  it('leaves Claude Code delivery in the worktree itself', async () => {
    const { main, worktree } = await linkedWorktree();
    const result = (await syncProjectHookProviders({ ...worktree, providers: ['claude-code'] }))[0];
    expect(result?.configPath).toBe(join(worktree.projectRoot, '.claude/settings.local.json'));
    expect(existsSync(join(main.projectRoot, '.claude'))).toBe(false);
  });
});
describe('project hook delivery', () => {
  it('discovers the checkout through injected SDK services despite ambient Git overrides', async () => {
    const opts = await options();
    vi.stubEnv('GIT_DIR', '/nonexistent/foreign-repository');
    vi.stubEnv('GIT_WORK_TREE', '/nonexistent/foreign-checkout');
    try {
      const services = createProjectHookDeliveryServices();
      const result = await syncProjectHookProviders({
        ...opts,
        services,
      });
      expect(result[0]?.state).toBe('installed');
      expect(
        execFileSync('git', ['-C', opts.projectRoot, 'check-ignore', '.codex/hooks.json'], {
          encoding: 'utf8',
          env: services.gitEnvironment,
        }).trim(),
      ).toBe('.codex/hooks.json');
      expect(process.env.GIT_DIR).toBe('/nonexistent/foreign-repository');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('does nothing while disabled and dry-run creates no config or receipt', async () => {
    const opts = await options();
    expect((await syncProjectHookProviders({ ...opts, enabled: false }))[0]?.state).toBe(
      'disabled',
    );
    expect((await syncProjectHookProviders({ ...opts, dryRun: true }))[0]?.state).toBe('planned');
    await expect(readFile(join(opts.projectRoot, '.codex/hooks.json'))).rejects.toThrow();
    await expect(readFile(join(opts.stateDir, 'provider-codex.json'))).rejects.toThrow();
  });
  it('rejects provider traversal and non-Git state paths before creating locks', async () => {
    const opts = await options();
    const traversal = (
      await syncProjectHookProviders({ ...opts, providers: ['x/../../../outside'] })
    )[0];
    expect(traversal?.diagnostics).toContain('HOOK_PROVIDER_INVALID');
    const wrong = (
      await syncProjectHookProviders({ ...opts, stateDir: join(opts.projectRoot, 'foreign') })
    )[0];
    expect(wrong?.diagnostics).toContain('HOOK_STATE_DIRECTORY_INVALID');
    await expect(readFile(join(opts.projectRoot, 'foreign/provider-codex.json'))).rejects.toThrow();
    await symlink(join(opts.projectRoot, '.codex'), opts.stateDir);
    const symlinked = (await syncProjectHookProviders(opts))[0];
    expect(symlinked?.diagnostics).toContain('HOOK_STATE_DIRECTORY_INVALID');
    await expect(readFile(join(opts.projectRoot, '.codex/provider-codex.json'))).rejects.toThrow();
  });
  it('preserves foreign rules and heavy entry through repeated sync and rollback', async () => {
    const opts = await options();
    const file = join(opts.projectRoot, '.codex/hooks.json');
    const heavy = '{"hooks":[{"type":"command","command":"budget # cleo-hook"}]}';
    await writeFile(file, '{// team comment\n"hooks":{"PreToolUse":[' + heavy + ']}}\n');
    expect((await syncProjectHookProviders(opts))[0]?.state).toBe('installed');
    expect((await syncProjectHookProviders(opts))[0]?.state).toBe('current');
    expect(await readFile(file, 'utf8')).toContain(heavy);
    await syncProjectHookProviders({ ...opts, enabled: false, rollback: true });
    const body = await readFile(file, 'utf8');
    expect(body).toContain('// team comment');
    expect(body).toContain(heavy);
    expect(body).not.toContain('# cleo-project-hook:v1');
  });
  it('disable creates nothing for a never-activated provider (T13743)', async () => {
    const opts = await options();
    await rm(join(opts.projectRoot, '.codex'), { recursive: true });
    const result = (await syncProjectHookProviders({ ...opts, enabled: false, rollback: true }))[0];
    expect(result?.state).toBe('disabled');
    expect(existsSync(join(opts.projectRoot, '.codex'))).toBe(false);
    expect(existsSync(join(opts.stateDir, 'provider-codex.json'))).toBe(false);
  });
  it('disable deletes a config activation created and restores a pre-existing one byte-identically (T13743)', async () => {
    const opts = await options();
    const file = join(opts.projectRoot, '.codex/hooks.json');
    await syncProjectHookProviders(opts);
    expect(existsSync(file)).toBe(true);
    await syncProjectHookProviders({ ...opts, enabled: false, rollback: true });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(opts.stateDir, 'provider-codex.json'))).toBe(false);
    // A second disable finds no receipt and writes nothing.
    await syncProjectHookProviders({ ...opts, enabled: false, rollback: true });
    expect(existsSync(file)).toBe(false);
    const original = '{\n  // team settings\n  "model": "o4"\n}\n';
    await writeFile(file, original);
    expect((await syncProjectHookProviders(opts))[0]?.state).toBe('installed');
    expect(await readFile(file, 'utf8')).toContain('# cleo-project-hook:v1');
    await syncProjectHookProviders({ ...opts, enabled: false, rollback: true });
    expect(await readFile(file, 'utf8')).toBe(original);
    // Containers the file already had are never pruned.
    const emptyHooks = '{"hooks":{}}\n';
    await writeFile(file, emptyHooks);
    await syncProjectHookProviders(opts);
    await syncProjectHookProviders({ ...opts, enabled: false, rollback: true });
    expect(await readFile(file, 'utf8')).toBe(emptyHooks);
  });
  it('disable deletes a receipt that delivered no entries (T13743)', async () => {
    const opts = await options();
    await syncProjectHookProviders({ ...opts, events: ['NoSuchEvent'] });
    const receipt = join(opts.stateDir, 'provider-codex.json');
    expect(existsSync(receipt)).toBe(true);
    await syncProjectHookProviders({ ...opts, enabled: false, rollback: true });
    expect(existsSync(receipt)).toBe(false);
    expect(existsSync(join(opts.projectRoot, '.codex/hooks.json'))).toBe(false);
  });
  it('disable removes a config directory activation created only once it is empty (T13743)', async () => {
    const opts = await options();
    const dir = join(opts.projectRoot, '.codex');
    await rm(dir, { recursive: true });
    await syncProjectHookProviders(opts);
    expect(existsSync(join(dir, 'hooks.json'))).toBe(true);
    await syncProjectHookProviders({ ...opts, enabled: false, rollback: true });
    expect(existsSync(dir)).toBe(false);
    await syncProjectHookProviders(opts);
    await writeFile(join(dir, 'team.toml'), 'model = "o4"\n');
    await syncProjectHookProviders({ ...opts, enabled: false, rollback: true });
    expect(existsSync(join(dir, 'hooks.json'))).toBe(false);
    expect(await readFile(join(dir, 'team.toml'), 'utf8')).toBe('model = "o4"\n');
  });
  it('warns and allows native invocation when CLEO is absent or lacks the protocol', async () => {
    const opts = await options();
    await syncProjectHookProviders(opts);
    const receipt = ProjectHookDeliveryReceiptSchema.parse(
      JSON.parse(await readFile(join(opts.stateDir, 'provider-codex.json'), 'utf8')),
    );
    const cmd = receipt.entries[0]?.command;
    expect(cmd).toBeDefined();
    if (!cmd) throw new Error('missing generated command');
    const unavailable = spawnSync('/bin/sh', ['-c', cmd], {
      env: { PATH: '/nonexistent' },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(unavailable.status).toBe(0);
    expect(unavailable.stdout).toBe('');
    expect(unavailable.stderr).toContain('operation allowed');
    const bin = join(opts.projectRoot, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'cleo'),
      '#!/bin/sh\nprintf "%s\\n" "old unsupported CLI"\nexit 1\n',
      { mode: 0o755 },
    );
    expect(
      execFileSync('/bin/sh', ['-c', cmd], {
        env: { PATH: bin },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    ).toBe('');
  });
  it('refreshes a historical same-command entry without dropping its binding', async () => {
    const opts = await options();
    await syncProjectHookProviders(opts);
    const file = join(opts.projectRoot, '.codex/hooks.json');
    const receiptPath = join(opts.stateDir, 'provider-codex.json');
    const receipt = ProjectHookDeliveryReceiptSchema.parse(
      JSON.parse(await readFile(receiptPath, 'utf8')),
    );
    const command = receipt.entries[0]?.command;
    if (!command) throw new Error('missing generated command');
    const legacy = { matcher: '', hooks: [{ type: 'command', command }] };
    const foreign = { hooks: [{ type: 'command', command: 'team migration gate' }] };
    await writeFile(file, JSON.stringify({ hooks: { PreToolUse: [foreign, legacy] } }));
    receipt.entries[0] = {
      event: 'PreToolUse',
      command,
      hash: createHash('sha256').update(JSON.stringify(legacy)).digest('hex'),
    };
    await writeFile(receiptPath, JSON.stringify(receipt));
    const refreshed = (await syncProjectHookProviders(opts))[0];
    expect(refreshed?.state, JSON.stringify(refreshed)).toBe('installed');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      hooks: {
        PreToolUse: [foreign, { matcher: '', hooks: [{ type: 'command', command, timeout: 130 }] }],
      },
    });
    expect((await syncProjectHookProviders(opts))[0]?.state).toBe('current');
  });
  it('preserves tracked provider configuration despite an inherited alternate empty index', async () => {
    const opts = await options();
    const file = join(opts.projectRoot, '.codex/hooks.json');
    const body = '{"hooks":{"PreToolUse":[]}}\n';
    await writeFile(file, body);
    execFileSync('git', ['-C', opts.projectRoot, 'add', '--', '.codex/hooks.json']);
    const index = join(opts.projectRoot, '.git/alternate-index');
    execFileSync('git', ['-C', opts.projectRoot, 'read-tree', '--empty'], {
      env: { ...process.env, GIT_INDEX_FILE: index },
    });
    vi.stubEnv('GIT_INDEX_FILE', index);
    try {
      const result = (await syncProjectHookProviders(opts))[0];
      expect(result?.diagnostics).toContain('HOOK_CONFIG_TRACKED_REVIEW_REQUIRED');
      expect(await readFile(file, 'utf8')).toBe(body);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('refuses a customized managed entry even with its original marker', async () => {
    const opts = await options();
    await syncProjectHookProviders(opts);
    const file = join(opts.projectRoot, '.codex/hooks.json');
    const edited = (await readFile(file, 'utf8')).replace(
      '--event PreToolUse',
      '--event SessionStart',
    );
    await writeFile(file, edited);
    expect((await syncProjectHookProviders(opts))[0]?.state).toBe('conflict');
    await syncProjectHookProviders({ ...opts, rollback: true });
    expect(await readFile(file, 'utf8')).toBe(edited);
  });
  it('never writes through a provider directory symlink outside the checkout', async () => {
    const opts = await options();
    const outside = await mkdtemp(join(tmpdir(), 'cleo-hook-outside-'));
    dirs.push(outside);
    await rm(join(opts.projectRoot, '.codex'), { recursive: true });
    await symlink(outside, join(opts.projectRoot, '.codex'));
    expect((await syncProjectHookProviders(opts))[0]?.state).toBe('conflict');
    await expect(readFile(join(outside, 'hooks.json'))).rejects.toThrow();
  });
  it('delivers OpenCode as an auto-discovered JavaScript plugin with guarded removal', async () => {
    const opts = await options();
    const openCode = { ...opts, providers: ['opencode'] };
    const result = (await syncProjectHookProviders(openCode))[0];
    expect(result?.state).toBe('installed');
    expect(result?.configPath).toBe(
      join(opts.projectRoot, '.opencode/plugins/cleo-project-hooks.js'),
    );
    const file = join(opts.projectRoot, '.opencode/plugins/cleo-project-hooks.js');
    const body = await readFile(file, 'utf8');
    expect(body).toContain('"tool.execute.before"');
    expect(body).toContain('timeout:130000');
    expect(
      (await syncProjectHookProviders({ ...openCode, enabled: false, rollback: true }))[0]?.state,
    ).toBe('disabled');
    await expect(readFile(file)).rejects.toThrow();
    expect(existsSync(join(opts.stateDir, 'provider-opencode.json'))).toBe(false);
    expect(existsSync(join(opts.projectRoot, '.opencode'))).toBe(false);
  });
  it('reports Kimi project-local support unavailable without writing global hooks', async () => {
    const opts = await options();
    const result = (await syncProjectHookProviders({ ...opts, providers: ['kimi'] }))[0];
    expect(result).toMatchObject({
      state: 'unsupported',
      nativeTrust: 'unverified',
      provenance: 'unknown',
    });
  });
  it('reports unsupported plugin bindings without creating a no-op plugin or claiming mixed delivery complete', async () => {
    const opts = await options();
    const sole = await syncProjectHookProviders({
      ...opts,
      providers: ['opencode'],
      events: ['SessionStart'],
    });
    expect(sole[0]?.state).toBe('unsupported');
    await expect(
      readFile(join(opts.projectRoot, '.opencode/plugins/cleo-project-hooks.js')),
    ).rejects.toThrow();
    await expect(readFile(join(opts.stateDir, 'provider-opencode.json'))).rejects.toThrow();
    const mixed = await syncProjectHookProviders({
      ...opts,
      providers: ['opencode'],
      events: ['PreToolUse', 'SessionStart'],
    });
    expect(mixed[0]?.state).toBe('installed');
    expect(hasUnsupportedProjectHookDelivery(mixed)).toBe(true);
    expect(
      await readFile(join(opts.projectRoot, '.opencode/plugins/cleo-project-hooks.js'), 'utf8'),
    ).toContain('"tool.execute.before"');
  });
  it('preserves a plugin changed by another writer during owned rollback', async () => {
    const opts = await options();
    const openCode = { ...opts, providers: ['opencode'] };
    await syncProjectHookProviders(openCode);
    const file = join(opts.projectRoot, '.opencode/plugins/cleo-project-hooks.js');
    const foreign = '// developer changed this plugin during inspection\n';
    const originalRead = opts.services.readTextFile;
    let changed = false;
    const services = {
      ...opts.services,
      async readTextFile(path: string, maxBytes: number): Promise<string> {
        const result = await originalRead(path, maxBytes);
        if (path === file && !changed) {
          changed = true;
          await writeFile(file, foreign);
        }
        return result;
      },
    };
    const result = (await syncProjectHookProviders({ ...openCode, services, rollback: true }))[0];
    expect(result?.diagnostics).toContain('HOOK_CONFIG_CONCURRENT_EDIT');
    expect(await readFile(file, 'utf8')).toBe(foreign);
  });
  it('refuses a corrupt receipt rather than resetting management authority', async () => {
    const opts = await options();
    await mkdir(opts.stateDir);
    await writeFile(join(opts.stateDir, 'provider-codex.json'), '{ corrupt');
    const result = (await syncProjectHookProviders(opts))[0];
    expect(result?.state).toBe('conflict');
    expect(result?.diagnostics).toContain('HOOK_RECEIPT_INVALID');
    await expect(readFile(join(opts.projectRoot, '.codex/hooks.json'))).rejects.toThrow();
  });
  it('preserves a foreign hook even when a schema-valid receipt claims it', async () => {
    const opts = await options();
    const file = join(opts.projectRoot, '.codex/hooks.json');
    const foreign = {
      matcher: '',
      hooks: [{ type: 'command', command: 'project migration check' }],
    };
    const body = JSON.stringify({ hooks: { PreToolUse: [foreign] } });
    await writeFile(file, body);
    await mkdir(opts.stateDir);
    await writeFile(
      join(opts.stateDir, 'provider-codex.json'),
      JSON.stringify({
        schemaVersion: 1,
        provider: 'codex',
        configPath: file,
        entries: [
          {
            event: 'PreToolUse',
            command: 'project migration check',
            hash: createHash('sha256').update(JSON.stringify(foreign)).digest('hex'),
          },
        ],
        recordedAt: new Date().toISOString(),
      }),
    );
    const result = (await syncProjectHookProviders({ ...opts, rollback: true }))[0];
    expect(result?.diagnostics).toContain('HOOK_RECEIPT_OWNERSHIP_INVALID');
    expect(await readFile(file, 'utf8')).toBe(body);
  });
  it('keeps the existing heavy-hook classifier eligible without altering its generated entry', async () => {
    const opts = await options();
    await syncProjectHookProviders(opts);
    const { planCodexProjectHookMigration } = await import(
      '../providers/shared/heavy-command-hook-install.js'
    );
    // Project-hook entries are not the heavy-command hooks Codex now reads globally (T14999).
    expect(planCodexProjectHookMigration(opts.projectRoot)).toEqual([]);
  });
});
