/**
 * Tests for the core side of heavy-command hook delivery (T13124): loading the
 * adapters delivery module at run time, the mode init/upgrade install from,
 * the init/upgrade report lines, and the briefing warning.
 *
 * @task T13124
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  HeavyCommandHookMode,
  HeavyHookDeliveryApi,
  HeavyHookDeliveryOptions,
  HeavyHookDeliveryOutcome,
  HeavyHookInspection,
} from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deliverHeavyCommandHooks,
  heavyHookBriefingWarning,
  heavyHookReportLines,
  inspectHeavyCommandHooks,
  loadHeavyHookDelivery,
  planCodexGlobalHookFor,
  planCodexHookMigrationFor,
} from '../heavy-command-hook-delivery.js';

let dir: string;
let project: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-heavy-delivery-core-'));
  project = join(dir, 'project');
  mkdirSync(join(project, '.cleo'), { recursive: true });
  mkdirSync(join(dir, 'home'));
  mkdirSync(join(dir, 'bin'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const env = () => ({ HOME: join(dir, 'home'), PATH: join(dir, 'bin') });

/** A fake delivery module that records the mode it was given. */
function fakeApi(
  outcomes: readonly HeavyHookDeliveryOutcome[],
  inspections: readonly HeavyHookInspection[],
): HeavyHookDeliveryApi & {
  modes: HeavyCommandHookMode[];
  inspectOptions: Array<HeavyHookDeliveryOptions | undefined>;
} {
  const modes: HeavyCommandHookMode[] = [];
  const inspectOptions: Array<HeavyHookDeliveryOptions | undefined> = [];
  return {
    modes,
    inspectOptions,
    syncProjectHeavyCommandHooks: async (_dir, mode) => {
      modes.push(mode);
      return outcomes;
    },
    inspectProjectHeavyCommandHooks: (_dir, mode, options) => {
      modes.push(mode);
      inspectOptions.push(options);
      return inspections;
    },
    probeHeavyHookCli: () => ({ state: 'current', path: '/bin/cleo', detail: 'd' }),
  };
}

describe('planCodexHookMigrationFor (T14999)', () => {
  it('returns the adapters plan, or none from an adapters build without it', async () => {
    const step = { path: '/p/.codex/hooks.json', entries: 2, action: 'delete-file' } as const;
    const api = { ...fakeApi([], []), planCodexProjectHookMigration: () => [step] };
    expect(await planCodexHookMigrationFor(project, { api })).toEqual([step]);
    expect(await planCodexHookMigrationFor(project, { api: fakeApi([], []) })).toEqual([]);
  });
});

describe('planCodexGlobalHookFor (T14999 dry-run)', () => {
  it('returns the global write the fix would make, or null from an adapters build without it', async () => {
    const plan = { path: '/h/.codex/hooks.json', action: 'install', held: 0 } as const;
    const api = { ...fakeApi([], []), planCodexGlobalHooks: async () => plan };
    expect(await planCodexGlobalHookFor({ api })).toStrictEqual(plan);
    expect(await planCodexGlobalHookFor({ api: fakeApi([], []) })).toBeNull();
  });

  it('the real adapters module plans the install for a CODEX_HOME without hooks', async () => {
    const codexHome = join(dir, 'codex-home');
    mkdirSync(codexHome);
    expect(
      await planCodexGlobalHookFor({ env: { ...env(), CODEX_HOME: codexHome } }),
    ).toStrictEqual({
      path: join(codexHome, 'hooks.json'),
      action: 'install',
      held: 0,
    });
    expect(existsSync(join(codexHome, 'hooks.json'))).toBe(false);
  });
});

describe('loadHeavyHookDelivery', () => {
  it('loads the adapters delivery module and installs through it', async () => {
    const api = await loadHeavyHookDelivery();
    expect(typeof api.syncProjectHeavyCommandHooks).toBe('function');
    mkdirSync(join(project, '.claude'));
    const { mode, outcomes } = await deliverHeavyCommandHooks(project, { env: env() });
    expect(mode).toBe('rewrite');
    expect(outcomes.find((o) => o.provider === 'claude-code')?.status).toBe('installed');
    expect(existsSync(join(project, '.claude', 'settings.local.json'))).toBe(true);
    const { inspections } = await inspectHeavyCommandHooks(project, { env: env() });
    expect(inspections.find((i) => i.provider === 'claude-code')?.state).toBe('installed');
  });
});

describe('deliverHeavyCommandHooks', () => {
  it('installs from resources.heavyCommandHook, never from the environment variable', async () => {
    writeFileSync(
      join(project, '.cleo', 'config.json'),
      JSON.stringify({ resources: { heavyCommandHook: 'off' } }),
    );
    const api = fakeApi([], []);
    const saved = process.env.CLEO_HEAVY_COMMAND_HOOK;
    process.env.CLEO_HEAVY_COMMAND_HOOK = 'rewrite';
    try {
      expect((await deliverHeavyCommandHooks(project, { api })).mode).toBe('off');
    } finally {
      if (saved === undefined) delete process.env.CLEO_HEAVY_COMMAND_HOOK;
      else process.env.CLEO_HEAVY_COMMAND_HOOK = saved;
    }
    expect(api.modes).toEqual(['off']);
  });
});

it('says a refused write on stderr as well (T15705)', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const refused = { provider: 'claude-code', status: 'blocked', target: 't' } as const;
    await deliverHeavyCommandHooks(project, {
      api: fakeApi([{ ...refused, reason: 'a link', remedy: 'replace it' }], []),
    });
    expect(stderr).toHaveBeenCalledWith(
      '[cleo] claude-code hooks not written: a link. Remedy: replace it\n',
    );
  } finally {
    stderr.mockRestore();
  }
});

describe('heavyHookReportLines', () => {
  it('reports every write and every provider whose hook could not be put in place', () => {
    const lines = heavyHookReportLines([
      { provider: 'claude-code', status: 'installed', target: '/p/.claude/settings.local.json' },
      {
        provider: 'codex',
        status: 'blocked',
        target: '/p/.codex/hooks.json',
        reason: 'r',
        remedy: 'fix it',
      },
      { provider: 'opencode', status: 'unchanged', target: '/p/.opencode/plugins/x.js' },
      { provider: 'kimi', status: 'skipped', target: '/h/.kimi/config.toml', reason: 'not in use' },
    ]);
    expect(lines).toEqual([
      {
        status: 'applied',
        details: 'heavy-command hook (claude-code): installed /p/.claude/settings.local.json',
      },
      {
        status: 'skipped',
        details: 'heavy-command hook (codex): blocked, /p/.codex/hooks.json',
        reason: 'codex blocked: r',
        fix: 'fix it',
      },
    ]);
    expect(
      heavyHookReportLines([
        { provider: 'codex', status: 'failed', target: 't', reason: 'boom' },
      ])[0]?.status,
    ).toBe('skipped');
  });
});

describe('heavyHookBriefingWarning', () => {
  const inspection = (
    provider: HeavyHookInspection['provider'],
    state: HeavyHookInspection['state'],
  ): HeavyHookInspection => ({ provider, detected: true, state, target: 't', detail: 'd' });

  it('names each provider in use without a working hook, with the remedy', async () => {
    const api = fakeApi(
      [],
      [
        inspection('claude-code', 'missing'),
        inspection('codex', 'blocked'),
        inspection('opencode', 'installed'),
        inspection('kimi', 'unsupported'),
      ],
    );
    const consent = fakeApi([], [inspection('codex', 'needs-consent')]);
    // A team's needs-consent is doctor's to report, not every briefing's.
    expect(await heavyHookBriefingWarning(project, { api: consent })).toBeNull();
    const warning = await heavyHookBriefingWarning(project, { api });
    expect(warning).toMatch(/claude-code \(missing\), codex \(blocked\):/);
    expect(warning).not.toMatch(/kimi|opencode/);
    expect(warning).toMatch(/Remedy: cleo doctor heavy-command-hook --fix/);
    expect(warning).toContain(
      'Open questions of a crashed Claude Code lead can also stay unknown until cleo doctor heavy-command-hook --fix or cleo upgrade has run in this project; only questions asked after that are recorded, an older open question stays unknown.',
    );
    const codex = fakeApi([], [inspection('codex', 'blocked')]);
    expect(await heavyHookBriefingWarning(project, { api: codex })).not.toContain('Open questions');
    // The briefing skips the git checks (review LOW-5); doctor keeps them.
    expect(api.inspectOptions).toEqual([{ gitChecks: false }]);
  });

  it('names the reason, not the refused fix, when the Claude settings must not be written (T15705)', async () => {
    const blocked = {
      ...inspection('claude-code', 'blocked'),
      detail: 'the file is a link',
      remedy: 'replace the link',
    };
    const warning = await heavyHookBriefingWarning(project, { api: fakeApi([], [blocked]) });
    expect(warning).toContain('Remedy: replace the link (the file is a link)');
    expect(warning).toContain('stay unknown until that is done; only questions asked after that');
    expect(warning).not.toContain('--fix');
  });

  it('says nothing when every provider in use is covered, or when the check fails', async () => {
    const covered = fakeApi([], [inspection('claude-code', 'installed')]);
    expect(await heavyHookBriefingWarning(project, { api: covered })).toBeNull();
    const broken: HeavyHookDeliveryApi = {
      syncProjectHeavyCommandHooks: async () => [],
      inspectProjectHeavyCommandHooks: () => {
        throw new Error('boom');
      },
      probeHeavyHookCli: () => ({ state: 'unknown', path: null, detail: 'd' }),
    };
    expect(await heavyHookBriefingWarning(project, { api: broken })).toBeNull();
  });
});
