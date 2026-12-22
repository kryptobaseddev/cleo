import {
  HOST_CAPABILITY_FEATURES,
  HOST_CAPABILITY_IDS,
  type HostCapabilityDeclaration,
  type HostCapabilityId,
  type HostManifest,
} from './manifest.js';

function full(capability: HostCapabilityId): HostCapabilityDeclaration {
  return { contracts: [1], features: [...HOST_CAPABILITY_FEATURES[capability]] };
}

function partial(
  features: readonly string[],
  reason: string,
  fallback = 'Use the CLEO CLI directly',
  task?: string,
): HostCapabilityDeclaration {
  return { contracts: [1], features: [...features], reason, fallback, ...(task ? { task } : {}) };
}

function unavailable(reason: string, fallback?: string, task?: string): HostCapabilityDeclaration {
  return { ...partial([], reason, fallback, task), contracts: [] };
}

function declarations(
  overrides: Partial<Record<HostCapabilityId, HostCapabilityDeclaration>>,
): HostManifest['capabilities'] {
  const capabilities = Object.fromEntries(
    HOST_CAPABILITY_IDS.map((id) => [
      id,
      unavailable(`No ${id} integration is wired for this host`),
    ]),
  ) as HostManifest['capabilities'];
  for (const id of HOST_CAPABILITY_IDS) {
    const declaration = overrides[id];
    if (declaration) capabilities[id] = declaration;
  }
  return capabilities;
}

/** Declared host capabilities for every host named by the host-plugin specification. */
export const BUNDLED_HOST_MANIFESTS: readonly HostManifest[] = [
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 'opencode',
    kind: 'harness',
    lifecycle: 'active',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [
      { type: 'env', pattern: 'OPENCODE_VERSION', description: 'OpenCode sets this variable' },
      { type: 'file', pattern: '.opencode/config.json', description: 'OpenCode project config' },
      { type: 'cli', pattern: 'opencode', description: 'OpenCode CLI in PATH' },
    ],
    capabilities: declarations({
      tasks: partial(['cli'], 'The native board and local MCP route are not wired'),
      evidence: partial(
        ['worker-report', 'hook-receipt'],
        'Goal outcome receipts come through OpenCode-Goal',
      ),
      goals: partial(
        ['install', 'status'],
        'Turn-end ticks and continuation require a verified host hook',
        'Use cleo-goal directly',
      ),
      identity: unavailable(
        'One OpenCode server cannot yet distinguish concurrent sessions safely',
        'Set CLEO_SESSION_ID explicitly',
      ),
      presence: partial(
        ['last-activity'],
        'A shared server cannot provide verified per-session live state',
      ),
      hooks: partial(
        ['prompt-submit', 'pre-tool', 'post-tool', 'pre-compact'],
        'Session lifecycle and blocking turn-end hooks are not installed',
        'Use the CLEO CLI for lifecycle operations',
      ),
      spawn: partial(
        ['observe', 'mcp-profile', 'model-choice', 'parallel'],
        'Distinct worker sessions, lead tool stripping and exact stop are not proven',
        'Refuse launches that require those safety features',
        'T14306',
      ),
      resume: partial(
        ['after-compact'],
        'Automatic session-start resume is not wired',
        'Run cleo briefing at session start',
      ),
      context: partial(
        ['instruction-file', 'reference-expansion', 'skills', 'agent-definitions'],
        'OpenCode exposes no CLEO usage monitor or transcript reader',
      ),
    }),
  },
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 'claude-code',
    kind: 'harness',
    lifecycle: 'active',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [
      { type: 'env', pattern: 'CLAUDE_CODE_ENTRYPOINT', description: 'Claude Code entrypoint' },
      { type: 'file', pattern: '.claude/settings.json', description: 'Claude project settings' },
      { type: 'cli', pattern: 'claude', description: 'Claude CLI in PATH' },
    ],
    capabilities: declarations({
      tasks: partial(['cli'], 'The local MCP route and native board are not wired'),
      evidence: partial(
        ['worker-report', 'hook-receipt'],
        'Goal outcome receipts come through OpenCode-Goal',
      ),
      goals: partial(
        ['install', 'status'],
        'Goal ticks and continuation require a verified OpenCode-Goal installation',
        'Use cleo-goal directly',
      ),
      identity: full('identity'),
      presence: full('presence'),
      hooks: full('hooks'),
      spawn: full('spawn'),
      resume: partial(
        ['after-compact'],
        'Automatic session-start resume is not wired',
        'Run cleo briefing at session start',
      ),
      context: full('context'),
    }),
  },
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 'codex',
    kind: 'harness',
    lifecycle: 'active',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [
      { type: 'cli', pattern: 'codex', description: 'Codex CLI in PATH' },
      { type: 'file', pattern: '.codex/hooks.json', description: 'Codex project hooks' },
    ],
    capabilities: declarations({
      tasks: partial(['cli'], 'The local MCP route and native board are not wired'),
      goals: partial(
        ['install', 'status'],
        'Goal ticks and continuation require a verified OpenCode-Goal installation',
        'Use cleo-goal directly',
      ),
      identity: partial(
        ['native-session-id', 'resumable-id', 'mailbox-claim'],
        'Codex subagents do not expose a stable CLEO agent key',
      ),
      presence: partial(['last-activity'], 'No verified per-session live-state probe is wired'),
      hooks: partial(
        ['session-start', 'prompt-submit', 'turn-end', 'turn-end-block'],
        'Tool, session-end, subagent and compaction hooks are not installed',
        'Use the CLEO CLI for lifecycle operations',
      ),
      spawn: unavailable(
        'Codex spawn is disabled until its implementation and registration agree',
        'Use the current harness or an explicit Orca launch',
        'T14306',
      ),
      resume: partial(
        [],
        'Automatic resume delivery is not wired',
        'Run cleo briefing at session start',
      ),
      context: partial(
        ['instruction-file', 'reference-expansion', 'skills', 'transcript'],
        'Agent-definition writing and usage monitoring are not wired',
      ),
    }),
  },
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 'kimi',
    kind: 'harness',
    lifecycle: 'active',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [
      { type: 'cli', pattern: 'kimi', description: 'Kimi CLI in PATH' },
      { type: 'file', pattern: '.kimi/config.toml', description: 'Kimi project configuration' },
    ],
    capabilities: declarations({
      tasks: partial(['cli'], 'The local MCP route and native board are not wired'),
      identity: partial(
        ['native-session-id', 'mailbox-claim'],
        'Process identity cannot resume a session or distinguish subagents',
        'Set CLEO_SESSION_ID explicitly for recovery',
      ),
      presence: partial(['last-activity'], 'No verified per-session live-state probe is wired'),
      hooks: unavailable(
        'No Kimi project hook is installed by the current adapter',
        'Use the CLEO CLI for lifecycle operations',
        'T15415',
      ),
      spawn: unavailable('The text-only model call is not an agent spawn'),
      resume: partial(
        [],
        'Automatic resume delivery is not wired',
        'Run cleo briefing at session start',
      ),
      context: partial(
        ['instruction-file', 'reference-expansion', 'skills'],
        'Agent-definition writing, usage monitoring and transcript reading are not wired',
      ),
    }),
  },
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 'antigravity',
    kind: 'harness',
    lifecycle: 'discovery',
    lifecycleReason: 'CAAMP registry data exists but CLEO runtime integration is unverified',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [
      { type: 'file', pattern: '.agent', description: 'Antigravity project directory' },
      { type: 'process', pattern: 'antigravity', description: 'Antigravity process hint' },
    ],
    capabilities: declarations({
      context: partial(
        ['skills'],
        'Only the CAAMP skill path is declared; runtime capabilities remain unverified',
      ),
    }),
  },
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 'pi',
    kind: 'harness',
    lifecycle: 'frozen',
    lifecycleReason: 'Frozen under ADR-098',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [
      { type: 'env', pattern: 'PI_CLI_PATH', description: 'Explicit Pi CLI path' },
      { type: 'env', pattern: 'PI_HOME', description: 'Pi home directory' },
      { type: 'cli', pattern: 'pi', description: 'Pi CLI in PATH' },
    ],
    capabilities: declarations({
      tasks: partial(['cli'], 'The local MCP route and native board are not wired'),
      identity: partial(
        ['native-session-id', 'mailbox-claim'],
        'Process identity cannot distinguish every subagent',
      ),
      presence: partial(['last-activity'], 'No verified per-session live-state probe is wired'),
      hooks: partial(
        [
          'session-start',
          'prompt-submit',
          'pre-tool',
          'post-tool',
          'turn-end',
          'session-end',
          'subagent-start',
          'pre-compact',
        ],
        'Tool rewriting and blocking turn-end responses are not wired',
      ),
      spawn: full('spawn'),
      resume: partial(
        [],
        'Automatic resume delivery is not wired',
        'Run cleo briefing at session start',
      ),
      context: partial(
        ['instruction-file', 'reference-expansion', 'skills'],
        'Agent-definition writing, usage monitoring and transcript reading are not wired',
      ),
    }),
  },
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 'orca',
    kind: 'workbench',
    lifecycle: 'active',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [{ type: 'process', pattern: 'orca', description: 'Orca workbench process' }],
    capabilities: declarations({
      tasks: partial(['cli', 'board-view'], 'The local MCP route is not wired'),
      evidence: partial(
        ['worker-report'],
        'Hook and goal evidence belongs to the nested harness and goal runtime',
      ),
      identity: partial(
        ['native-session-id', 'resumable-id', 'mailbox-claim'],
        'The nested harness owns subagent identity',
      ),
      presence: full('presence'),
      spawn: partial(
        ['distinct-worker-session', 'exact-stop', 'observe', 'model-choice', 'parallel'],
        'Lead tool stripping and MCP profiles depend on the nested harness',
        'Use the nested harness when it declares the required safety feature',
      ),
      resume: partial(
        [],
        'Orca does not inject CLEO resume text automatically',
        'Run cleo briefing in the nested harness',
      ),
    }),
  },
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 'opencode-goal',
    kind: 'goal-runtime',
    lifecycle: 'active',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [{ type: 'cli', pattern: 'cleo-goal', description: 'OpenCode-Goal CLI in PATH' }],
    capabilities: declarations({
      evidence: partial(['goal-outcome'], 'Worker and hook receipts belong to the host harness'),
      goals: full('goals'),
    }),
  },
  {
    schema: 'cleo.host-manifest/v1',
    hostId: 't3-code',
    kind: 'workbench',
    lifecycle: 'discovery',
    lifecycleReason: 'No CLEO integration exists; host classification is provisional under T15457',
    adapterVersion: '1.0.0',
    testedHostVersions: null,
    detection: [{ type: 'process', pattern: 't3', description: 'T3 Code process hint' }],
    capabilities: declarations({}),
  },
];
