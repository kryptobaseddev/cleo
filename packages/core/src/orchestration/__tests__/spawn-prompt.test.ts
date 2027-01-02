/**
 * Tests for the canonical spawn prompt builder (T882 / T884 / T885 / T887).
 *
 * Shape-based assertions, not snapshots — the prompt content can evolve
 * without churning these tests, but every required section and every
 * tier-specific content contract is verified.
 *
 * @task T882
 * @task T887
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { ISOLATION_ENV_KEYS, provisionIsolatedShell } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALL_SPAWN_PROTOCOL_PHASES,
  buildSpawnPrompt,
  DEFAULT_SPAWN_TIER,
  INLINE_TEXT_SIZE_LIMIT_BYTES,
  resetSpawnPromptCache,
  resolvePromptTokens,
  type SpawnTier,
  type TaskDocAttachment,
} from '../spawn-prompt.js';

const BASE_TASK: Task = {
  id: 'T9000',
  title: 'Example task for spawn prompt tests',
  description: 'A task used to validate prompt shape across tiers and protocols.',
  status: 'pending',
  priority: 'high',
  type: 'task',
  size: 'medium',
  parentId: 'T8999',
  labels: ['test-label'],
  depends: ['T8998'],
  acceptance: ['AC1: verify first criterion', 'AC2: verify second criterion'],
  createdAt: '2026-04-17T00:00:00Z',
};

const PROJECT_ROOT = '/tmp/spawn-prompt-test-project';

function normalizePromptPaths(prompt: string): string {
  return prompt.replace(/\\/g, '/');
}

beforeEach(() => {
  resetSpawnPromptCache();
});

afterEach(() => {
  resetSpawnPromptCache();
});

describe('buildSpawnPrompt — core contract', () => {
  it('returns a fully-resolved prompt with default tier 1', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.tier).toBe(DEFAULT_SPAWN_TIER);
    expect(result.unresolvedTokens).toHaveLength(0);
    expect(result.prompt).toContain('T9000');
    expect(result.prompt).toContain('Example task for spawn prompt tests');
  });

  it('header identifies task, protocol, and tier', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      tier: 2,
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toMatch(/CLEO Subagent Spawn — T9000/);
    expect(result.prompt).toContain('**Protocol**: implementation');
    expect(result.prompt).toContain('**Tier**: 2');
  });

  it("quality gates carry no other project's commands (T14303)", () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).not.toMatch(/lint-changesets|pnpm biome|pnpm run build/);
    expect(result.prompt).toContain('tool:lint;tool:typecheck');
  });

  it('includes every required section in tier 1 prompts', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      tier: 1,
      projectRoot: PROJECT_ROOT,
    });
    const p = result.prompt;
    // Required sections
    expect(p).toContain('## Task Identity');
    expect(p).toContain('## File Paths');
    expect(p).toContain('## Session Linkage');
    expect(p).toContain('## Stage-Specific Guidance');
    expect(p).toContain('## Closing the Task');
    expect(p).toContain('## Quality Gates');
    expect(p).toContain('## Return Format Contract');
  });

  it('tier 0 omits the full CLEO-INJECTION embed and uses the pointer', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      tier: 0,
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('CLEO Protocol (tier 0 reference)');
    expect(result.prompt).not.toContain('## CLEO Protocol (embedded — tier 1)');
  });

  it('tier 1 includes CLEO-INJECTION embed', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      tier: 1,
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('## CLEO Protocol (embedded — tier 1)');
    const fullTemplate = readFileSync(
      new URL('../../../templates/CLEO-INJECTION.md', import.meta.url),
      'utf8',
    );
    expect(result.prompt.split(fullTemplate)).toHaveLength(2);
    // T12580: tier 1 carries the core only; reference sections stay on demand.
    expect(result.prompt).not.toContain('## CLEO Protocol Reference (embedded — tier 2)');
    expect(result.prompt).toContain('cleo briefing inject --section <name>');
  });

  it('tier 2 includes tier 1 embed + skill excerpts + anti-patterns', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      tier: 2,
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('## CLEO Protocol (embedded — tier 1)');
    expect(result.prompt).toContain('## Skill Excerpts (tier 2)');
    expect(result.prompt).toContain('## Anti-Patterns');
  });

  it('tier 2 embeds the on-demand reference resolved in full, even with the core deduplicated (T12580)', () => {
    const reference = readFileSync(
      new URL('../../../templates/CLEO-REFERENCE.md', import.meta.url),
      'utf8',
    );
    for (const skipCleoInjectionEmbed of [false, true]) {
      const result = buildSpawnPrompt({
        task: BASE_TASK,
        protocol: 'implementation',
        tier: 2,
        projectRoot: PROJECT_ROOT,
        skipCleoInjectionEmbed,
      });
      expect(result.prompt).toContain('## CLEO Protocol Reference (embedded — tier 2)');
      expect(result.prompt.split(reference)).toHaveLength(2);
    }
  });
});

describe('buildSpawnPrompt — protocol phase matrix', () => {
  // Matrix: every protocol × every tier → required markers present, no
  // unresolved tokens.
  for (const protocol of ALL_SPAWN_PROTOCOL_PHASES) {
    for (const tier of [0, 1, 2] as SpawnTier[]) {
      it(`produces a resolved prompt for protocol=${protocol} tier=${tier}`, () => {
        const result = buildSpawnPrompt({
          task: BASE_TASK,
          protocol,
          tier,
          projectRoot: PROJECT_ROOT,
        });
        expect(result.unresolvedTokens).toHaveLength(0);
        expect(result.prompt).toContain('T9000');
        expect(result.prompt).toContain('Stage-Specific Guidance');
        expect(result.prompt).toContain('Return Format Contract');
        // The closure block is always present
        expect(result.prompt).toContain('Closing the Task');
        expect(result.prompt).toMatch(/cleo verify T9000/);
      });
    }
  }
});

describe('buildSpawnPrompt — stage-specific guidance', () => {
  it('research stage stores its document with cleo docs, not under .cleo/rcasd (T13943)', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'research',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('--type research');
    expect(normalizePromptPaths(result.prompt)).not.toContain('.cleo/rcasd');
    expect(result.prompt).toContain('Gather information and evidence');
  });

  it('specification stage uses RFC-2119 language', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'specification',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('RFC-2119');
  });

  it("implementation stage holds the work to the project's own code-quality rules (T14303)", () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    // The any/unknown rule is cleocode's; another project's rules come from its AGENTS.md.
    expect(result.prompt).toContain("The project's code-quality rules (its AGENTS.md) hold");
  });

  it("release stage gates on green CI and the project's own version scheme (T14303)", () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'release',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain("the project's own scheme");
    expect(result.prompt).toContain('CI must be GREEN');
  });

  it('testing stage references canonical tool:test and distinguishes test-run:<json>', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'testing',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('tool:test');
    expect(result.prompt).toContain('executes resolved testing.command');
    expect(result.prompt).toContain('test-run:<json>');
    expect(result.prompt).toContain('pre-recorded structured output');
  });

  it('contribution stage documents follow-up tracking', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'contribution',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('needs_followup');
  });
});

describe('buildSpawnPrompt — return format contract (T12521)', () => {
  it('renders the compressed return block for implementation', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain(
      'Implementation <complete|partial|blocked>. manifest:<entryId>',
    );
    expect(result.prompt).toContain('conclusion: <result>');
    expect(result.prompt).toContain('blocker: <none|why>');
    expect(result.prompt).toContain('proof: <cmd> => exit <n>|<PR|sha|file>');
    expect(result.prompt).toContain('≤100 words; no findings or diffs (detail → PR body).');
    expect(result.prompt).toContain('No proof: line → `cleo done --report` refuses it.');
  });

  it('uses the protocol type word on line 1', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'research',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('Research <complete|partial|blocked>. manifest:<entryId>');
  });

  it('includes the cleo manifest append instruction (ADR-027 / T1096)', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('## Manifest Protocol');
    expect(result.prompt).toContain('cleo manifest append');
    // ADR-027: flat-file manifest sink was retired; verify it's not referenced in generated prompts
    expect(result.prompt).not.toContain(['MANIFEST', 'jsonl'].join('.'));
  });

  it('names the required rich-entry fields and steers task links to linked_tasks[]', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain(
      'needs id, file, title, date, status, agent_type, topics, actionable',
    );
    expect(result.prompt).toContain('`linked_tasks[]`, not `task_id`');
    // Fail fast if the prompt ever reintroduces non-schema JSON fields.
    expect(result.prompt).not.toContain('"task_id":');
    expect(result.prompt).not.toContain('"content":');
    expect(result.prompt).not.toContain('"commits":');
    expect(result.prompt).not.toContain('"gates_passed":');
  });

  it('verifies the append with --field and a readback, never a python3 pipe (ADR-086)', () => {
    for (const protocol of ALL_SPAWN_PROTOCOL_PHASES) {
      const { prompt } = buildSpawnPrompt({ task: BASE_TASK, protocol, projectRoot: PROJECT_ROOT });
      expect(prompt, protocol).not.toContain('python3');
      expect(prompt, protocol).toContain('--field /data/entryId');
      expect(prompt, protocol).toContain('cleo manifest show "$ENTRY_ID"');
    }
  });
});

describe('manifest example — one append, the same entry read back (T12521)', () => {
  for (const scenario of ['success', 'append-exit', 'pointer-miss', 'show-exit', 'show-other-id']) {
    it(`handles ${scenario}`, () => {
      const { prompt } = buildSpawnPrompt({
        task: BASE_TASK,
        protocol: 'implementation',
        tier: 0,
        projectRoot: PROJECT_ROOT,
      });
      const block = prompt.split('## Manifest Protocol')[1]?.split('## Session Linkage')[0] ?? '';
      const examples = [...block.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]);
      expect(examples).toHaveLength(1);
      const example = examples[0] ?? '';
      expect(example.match(/cleo manifest append/g)).toHaveLength(1);
      // The shell function models the real CLI's `--field` contract: a failed
      // append exits non-zero; a pointer miss on a mutation exits 0 with empty
      // stdout (gh#1420). No real provider, CLEO process or database launches.
      const script = [
        'cleo() {',
        '  if [ "$1 $2" = "manifest append" ]; then',
        '    echo APPEND_CALL >&2',
        '    case " $* " in *" --field /data/entryId "*) ;; *) return 96 ;; esac',
        '    [ "$TEST_APPEND_EXIT" = 0 ] || return "$TEST_APPEND_EXIT"',
        '    printf "%s\\n" "$TEST_ENTRY_ID"',
        '    return 0',
        '  fi',
        '  if [ "$1 $2" = "manifest show" ] && [ "$3" = "$TEST_SHOW_ID" ] && [ "$#" = 3 ]; then',
        '    echo SHOW_SAME_ENTRY >&2',
        '    return "$TEST_SHOW_EXIT"',
        '  fi',
        '  return 97',
        '}',
        example,
        'echo VERIFIED_RETURN',
      ].join('\n');
      const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', script], {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          PATH: '/usr/bin:/bin',
          TEST_ENTRY_ID: scenario === 'pointer-miss' ? '' : 'entry with spaces 42',
          TEST_SHOW_ID: scenario === 'show-other-id' ? 'other' : 'entry with spaces 42',
          TEST_APPEND_EXIT: scenario === 'append-exit' ? '8' : '0',
          TEST_SHOW_EXIT: scenario === 'show-exit' ? '4' : '0',
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr.match(/APPEND_CALL/g)).toHaveLength(1);
      if (scenario === 'success') {
        expect(result.status).toBe(0);
        expect(result.stderr).toContain('SHOW_SAME_ENTRY');
        expect(result.stdout).toContain('VERIFIED_RETURN');
      } else {
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain('VERIFIED_RETURN');
        if (scenario === 'append-exit' || scenario === 'pointer-miss') {
          expect(result.stderr).not.toContain('SHOW_SAME_ENTRY');
        }
      }
    });
  }
});

describe('buildSpawnPrompt — worktree binding replaces per-call env (T14869)', () => {
  const workerSession = { sessionId: 'ses_wt_bound', agentId: 'worker-t9000' };
  const exportLine = `export CLEO_SESSION_ID='ses_wt_bound' CLEO_AGENT_ID='worker-t9000'`;

  it('with a worktree, tells the agent to cd into it, never to export its ids on every call', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      tier: 0,
      workerSession,
      worktreePath: '/worktrees/project/T9000',
    });
    expect(result.prompt).not.toMatch(/EVERY Bash call[^\n]*export CLEO_SESSION_ID/);
    expect(result.prompt).not.toMatch(/begin every Bash call with `export CLEO_SESSION_ID/);
    expect(result.prompt).not.toMatch(/^cd .*CLEO_SESSION_ID/m);
    expect(result.prompt).toContain('CLEO resolves your own session and agent from this worktree');
    // The env line survives only as the override for a host with no worktree.
    const binding = /\*\*Command binding\*\*:[^\n]*/.exec(result.prompt)?.[0] ?? '';
    expect(binding).toContain('no per-call export is needed');
    expect(binding).toContain(`\`${exportLine}`);
  });

  it('without a worktree, keeps the per-call export: nothing else identifies the agent', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      tier: 0,
      workerSession,
    });
    expect(result.prompt).toContain(`begin every Bash call with \`${exportLine}`);
  });
});

describe('buildSpawnPrompt — session linkage', () => {
  it('the shared subagent startup recipe preserves the preallocated claim', () => {
    const shared = readFileSync(
      new URL('../../../../skills/skills/_shared/subagent-protocol-base.md', import.meta.url),
      'utf8',
    );
    expect(shared).toContain('preallocated');
    expect(shared).not.toContain('Always `cleo start` before work');
    expect(shared).toContain('Do not start another session');
  });
  it('embeds the session id when provided', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      sessionId: 'ses_20260417_abc123',
    });
    expect(result.prompt).toContain('ses_20260417_abc123');
    expect(result.prompt).toContain('Worker Session');
    expect(result.prompt).toContain(
      "export CLEO_SESSION_ID='ses_20260417_abc123' CLEO_AGENT_ID='agent-t9000'",
    );
    expect(result.prompt).toContain(
      'Do not start another session, re-claim the task, or force-claim it',
    );
  });

  it('surfaces a clear notice when no session is available', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      sessionId: null,
    });
    const linkage = result.prompt.split('## Session Linkage')[1]?.split('## ')[0] ?? '';
    expect(linkage).toContain('No allocated worker session');
    expect(linkage).toContain('Return blocked to the coordinator');
    expect(linkage).not.toContain('cleo session start');
  });

  it('quotes both identity values and preserves a lead role in the per-command export', () => {
    const workerSession = { sessionId: "ses_'$(printf injected)", agentId: "agent'quoted" };
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      tier: 0,
      role: 'lead',
      workerSession: { ...workerSession, role: 'lead' },
    });
    const binding = /\*\*Command binding\*\*:.*?`(export [^`]+)`/.exec(result.prompt)?.[1];
    expect(binding).toBeDefined();
    const run = spawnSync(
      'sh',
      ['-c', `${binding}\nprintf '%s\\n' "$CLEO_SESSION_ID" "$CLEO_AGENT_ID" "$CLEO_AGENT_ROLE"`],
      { encoding: 'utf8' },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(`${workerSession.sessionId}\n${workerSession.agentId}\nlead\n`);
  });

  it('keeps concurrent workers bound to their allocated identity, separately from the coordinator', () => {
    for (const id of ['T9011', 'T9012']) {
      const workerSession = { sessionId: `ses_${id}`, agentId: `allocated-${id}` };
      const result = buildSpawnPrompt({
        task: { ...BASE_TASK, id },
        protocol: 'implementation',
        tier: 0,
        projectRoot: PROJECT_ROOT,
        sessionId: 'legacy-session-must-not-win',
        agentId: 'legacy-agent-must-not-win',
        workerSession,
        coordinatorSessionId: 'ses_coordinator',
        worktreePath: `/worktrees/project/${id}`,
      });
      expect(result.prompt).toContain(`**Worker Session**: \`${workerSession.sessionId}\``);
      expect(result.prompt).toContain(
        '**Coordinator Session (reference only)**: `ses_coordinator`',
      );
      expect(result.prompt).toContain(
        `CLEO_SESSION_ID='${workerSession.sessionId}' CLEO_AGENT_ID='${workerSession.agentId}'`,
      );
      expect(result.prompt).not.toContain('legacy-session-must-not-win');
      expect(result.prompt).not.toContain('legacy-agent-must-not-win');
      expect(result.prompt).not.toContain("CLEO_SESSION_ID='ses_coordinator'");
      expect(result.prompt).toContain(
        `If it still reads expired, renew it yourself and carry on: \`cleo claim ${id} --renew\``,
      );
      expect(result.prompt).toContain(
        'Return blocked to the coordinator for handoff only when that renewal is refused',
      );
    }
  });
});

describe('buildSpawnPrompt — file path resolution', () => {
  it('uses absolute paths anchored to the project root', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: '/abs/proj',
    });
    expect(result.prompt).toContain(join('/abs/proj', '.cleo', 'agent-outputs'));
    expect(result.prompt).not.toContain(join('/abs/proj', '.cleo', 'rcasd'));
    expect(result.prompt).toContain(join('/abs/proj', '.cleo', 'test-runs'));
    // ADR-027 / T1096: no flat-file manifest path is rendered.
    // ADR-027: flat-file manifest sink was retired; verify it's not referenced in generated prompts
    expect(result.prompt).not.toContain(['MANIFEST', 'jsonl'].join('.'));
  });
});

describe('buildSpawnPrompt — agent coordination over AgentMBX (T13943)', () => {
  it('tier 1 points coordination at AgentMBX and never at CONDUIT', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      tier: 1,
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).toContain('## Agent Coordination (AgentMBX)');
    expect(result.prompt).toContain('mbx_whoami');
    expect(result.prompt).toContain('mbx_inbox');
    // The CLI can only send without the MCP lease, and send needs a body flag.
    expect(result.prompt).toContain('-m "<message>"');
    expect(result.prompt).not.toMatch(/agentmbx (inbox|read|ack)/);
    expect(result.prompt).not.toContain('CONDUIT');
    expect(result.prompt).not.toMatch(/cleo conduit|createConduit/);
    // No lead mailbox given: the worker is told where to look.
    expect(result.prompt).toContain('No lead mailbox was given at spawn');
    expect(result.prompt).toContain('cleo show T9000 --recent-notes 3 --field /data/task/notePage');
  });

  it('names the lead mailbox when the spawn passes one', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      tier: 1,
      projectRoot: PROJECT_ROOT,
      leadMailbox: 'lead-t9000',
    });
    expect(result.prompt).toContain("Your lead's mailbox: `lead-t9000`");
    expect(result.prompt).toContain('worker_done --report-path');
    expect(result.prompt).toContain('do not separately send it through AgentMBX');
    expect(result.prompt).not.toContain('No lead mailbox was given at spawn');
  });

  it('tier 0 stays minimal: no coordination block', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      tier: 0,
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).not.toContain('## Agent Coordination (AgentMBX)');
  });
});

describe('buildSpawnPrompt — messages during the work (T16351)', () => {
  const build = (tier: 0 | 1 | 2, leadMailbox?: string): string =>
    buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      tier,
      leadWorkerV1: true,
      ...(leadMailbox ? { leadMailbox } : {}),
    }).prompt;
  const ROUTE = "go through AgentMBX, never through Orca's messages.";
  const SUBAGENT =
    "A subagent that shares its lead's mailbox identity uses the built-in message tool or returns the question in its result.";
  const NOTE = 'put them on the task (`cleo update T9000 --note "<question>"`)';

  it.each([0, 1, 2] as const)('tier %i names the lead and the note fallback', (tier) => {
    const prompt = build(tier, 'lead-t9000');
    expect(prompt).toContain(`${ROUTE} Send them with \`mbx_send\` to \`lead-t9000\`. ${SUBAGENT}`);
    expect(prompt).toContain(`Without a mailbox of your own, ${NOTE}`);
  });

  it.each([0, 1, 2] as const)('tier %i without a lead address names the note only', (tier) => {
    const prompt = build(tier);
    expect(prompt).toContain(`${ROUTE} ${SUBAGENT} Without a lead address, ${NOTE}`);
    expect(prompt).not.toContain('Send them with');
  });
});

describe('buildSpawnPrompt — tier-0 lead report line under leadWorker.v1 (T14429)', () => {
  const LINE = '**Report to your lead:** `mbx_send` to `lead-t9000`';
  const base = {
    task: BASE_TASK,
    protocol: 'implementation' as const,
    projectRoot: PROJECT_ROOT,
    leadMailbox: 'lead-t9000',
  };
  /** Prompt text without the header's per-call `Generated` timestamp. */
  const build = (input: Parameters<typeof buildSpawnPrompt>[0]): string =>
    buildSpawnPrompt(input).prompt.replace(/\*\*Generated\*\*: \S+/, '');

  it('tier 0 with the flag on names the lead mailbox in one line', () => {
    const prompt = build({ ...base, tier: 0, leadWorkerV1: true });
    const lines = prompt.split('\n').filter((l) => l.includes('lead-t9000'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(LINE);
    expect(lines[0]).toContain('at most 100 words: conclusion, blocker, proof');
    expect(lines[0]).toContain('worker_done --report-path');
    expect(lines[0]).toContain('do not separately send it through AgentMBX');
    expect(prompt).not.toContain('## Agent Coordination (AgentMBX)');
  });

  it.each([
    0, 1, 2,
  ] as const)('tier %i asks a worker for a mailed report only when CLEO keeps no record of it (T16372)', (tier) => {
    const mailed = /\*\*Report to your lead:\*\*|Native workers send reports/;
    const input = { ...base, tier, leadWorkerV1: true };
    expect(build(input)).toMatch(mailed);
    const recorded = build({ ...input, workerRecorded: true });
    expect(recorded).not.toMatch(mailed);
    expect(recorded).toContain("Your lead's mailbox: `lead-t9000`.");
    expect(recorded).toContain('Send them with `mbx_send` to `lead-t9000`.');
  });

  it('tier 0 with the flag off is byte-identical to a prompt without the flag', () => {
    const off = build({ ...base, tier: 0, leadWorkerV1: false });
    const absent = build({ ...base, tier: 0 });
    const noMailbox = build({ ...base, tier: 0, leadMailbox: undefined });
    expect(off).toBe(absent);
    expect(off).toBe(noMailbox);
    expect(off).not.toContain('lead-t9000');
  });

  it('tier 0 with the flag on but no lead mailbox changes nothing', () => {
    const on = build({ ...base, tier: 0, leadMailbox: undefined, leadWorkerV1: true });
    const off = build({ ...base, tier: 0, leadMailbox: undefined });
    expect(on).toBe(off);
  });

  it.each([1, 2] as const)('tier %i is unchanged by the flag', (tier) => {
    const on = build({ ...base, tier, leadWorkerV1: true });
    const off = build({ ...base, tier });
    expect(on).toBe(off);
    expect(on).not.toContain('**Report to your lead:**');
  });
});

describe('buildSpawnPrompt — the mailbox a worker claims (T16360)', () => {
  it.each([0, 1, 2] as const)('tier %i tells the worker to claim exactly its name', (tier) => {
    const input = {
      task: BASE_TASK,
      protocol: 'implementation' as const,
      projectRoot: PROJECT_ROOT,
      tier,
    };
    const claim = '`mbx_identity {"action":"claim","name":"fixture-t9000","role":"worker"}`';
    expect(buildSpawnPrompt({ ...input, workerMailbox: 'fixture-t9000' }).prompt).toContain(claim);
    expect(buildSpawnPrompt(input).prompt).not.toContain('claim exactly');
  });
});

describe('resolvePromptTokens', () => {
  it('resolves known tokens', () => {
    const { resolved, unresolved } = resolvePromptTokens('Task: {{TASK_ID}} Date: {{DATE}}', {
      TASK_ID: 'T100',
      DATE: '2026-04-17',
    });
    expect(resolved).toBe('Task: T100 Date: 2026-04-17');
    expect(unresolved).toHaveLength(0);
  });

  it('reports unresolved tokens', () => {
    const { unresolved } = resolvePromptTokens('Missing {{UNKNOWN}}', {});
    expect(unresolved).toContain('UNKNOWN');
  });

  it('does not flag tilde-prefixed @file references', () => {
    const { unresolved } = resolvePromptTokens('See @~/.cleo/templates/CLEO-INJECTION.md', {});
    expect(unresolved).toEqual([]);
  });
});

describe('buildSpawnPrompt — token resolution', () => {
  it('produces a prompt with zero unresolved tokens in default flow', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.unresolvedTokens).toEqual([]);
  });

  it('exposes the token map used for resolution', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.tokens['TASK_ID']).toBe('T9000');
    expect(result.tokens['EPIC_ID']).toBe('T8999');
    expect(result.tokens['TIER']).toBe(String(DEFAULT_SPAWN_TIER));
  });
});

// ---------------------------------------------------------------------------
// T1140 — Worktree Setup section
// ---------------------------------------------------------------------------

describe('buildSpawnPrompt — worktree setup section (T1140)', () => {
  it('emits Worktree Setup section when worktreePath is provided', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: '/home/user/.local/share/cleo/worktrees/abc123/T9000',
      worktreeBranch: 'task/T9000',
      tier: 0,
    });
    expect(result.prompt).toContain('## Worktree Setup (REQUIRED)');
    expect(result.prompt).toContain('/home/user/.local/share/cleo/worktrees/abc123/T9000');
    expect(result.prompt).toContain('task/T9000');
    expect(result.prompt).toContain('Authorized only within');
    expect(result.prompt).toContain('FIRST ACTION');
  });

  it('omits Worktree Setup section when worktreePath is not provided', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      tier: 0,
    });
    expect(result.prompt).not.toContain('## Worktree Setup (REQUIRED)');
  });

  it('uses default branch name task/<taskId> when worktreeBranch is not set', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: '/tmp/worktrees/T9000',
      tier: 0,
    });
    expect(result.prompt).toContain('task/T9000');
  });

  it('injects WORKTREE_PATH and WORKTREE_BRANCH into the token map', () => {
    const path = '/home/user/.local/share/cleo/worktrees/abc123/T9000';
    const branch = 'task/T9000';
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: path,
      worktreeBranch: branch,
      tier: 0,
    });
    expect(result.tokens['WORKTREE_PATH']).toBe(path);
    expect(result.tokens['WORKTREE_BRANCH']).toBe(branch);
  });

  it('worktree section appears after Session Linkage and before File Paths', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: '/tmp/worktrees/T9000',
      tier: 0,
    });
    const sessionIdx = result.prompt.indexOf('## Session Linkage');
    const worktreeIdx = result.prompt.indexOf('## Worktree Setup (REQUIRED)');
    const filePathsIdx = result.prompt.indexOf('## File Paths');
    expect(sessionIdx).toBeLessThan(worktreeIdx);
    expect(worktreeIdx).toBeLessThan(filePathsIdx);
  });
});

// ---------------------------------------------------------------------------
// T1758 — Hardened worktree setup: cwd-reset warning + provisionIsolatedShell preamble
// ---------------------------------------------------------------------------

describe('buildSpawnPrompt — worktree setup hardening (T1758)', () => {
  const WORKTREE = '/home/user/.local/share/cleo/worktrees/abc123/T9000';
  const BRANCH = 'task/T9000';

  it('warns that cwd does not persist between Bash calls', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: WORKTREE,
      worktreeBranch: BRANCH,
      tier: 0,
    });
    // T12502 — env does not persist either, so the per-call line re-binds the session.
    expect(result.prompt).toContain('neither cwd nor env persists between Bash calls');
    expect(result.prompt).toContain('re-binds your own session');
    expect(result.prompt).toContain('new shell');
  });

  it('embeds the cd-guard snippet with worktree path', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: WORKTREE,
      worktreeBranch: BRANCH,
      tier: 0,
    });
    // T12520 — ONE cd guard, from the provisionIsolatedShell preamble, with
    // the path single-quoted. The old unquoted `WORKTREE=<path>` snippet and
    // the bare `cd <path>` FIRST ACTION were redundant copies that broke on
    // any path containing a space.
    // T12502 — the guard also re-exports the agent identity on every call.
    const guard = `cd '${WORKTREE}' && export `;
    expect(result.prompt.split(guard).length - 1).toBe(1);
    expect(result.prompt).toMatch(
      new RegExp(
        `^cd '${WORKTREE}' && export CLEO_AGENT_ID='[^']+' CLEO_AGENT_ROLE='worker' \\|\\| exit 1$`,
        'm',
      ),
    );
    expect(result.prompt).not.toContain('WORKTREE=');
    expect(result.prompt).not.toContain(`cd ${WORKTREE}`);
  });

  it('embeds provisionIsolatedShell preamble with export block (single source of truth)', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: WORKTREE,
      worktreeBranch: BRANCH,
      tier: 0,
    });
    // The preamble from provisionIsolatedShell exports isolation env keys
    expect(result.prompt).toContain('export CLEO_WORKTREE_ROOT=');
    expect(result.prompt).toContain('export CLEO_AGENT_ROLE=');
    expect(result.prompt).toContain('export CLEO_WORKTREE_BRANCH=');
    expect(result.prompt).toContain('export CLEO_PROJECT_HASH=');
  });

  it('lists ISOLATION_ENV_KEYS in the prompt — drift detection', () => {
    // This test will fail if ISOLATION_ENV_KEYS shape changes without prompt update.
    // The prompt must mention each canonical env key from the utility.
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: WORKTREE,
      worktreeBranch: BRANCH,
      tier: 0,
    });
    const expectedKeys = [
      'CLEO_WORKTREE_ROOT',
      'CLEO_AGENT_ROLE',
      'CLEO_WORKTREE_BRANCH',
      'CLEO_PROJECT_HASH',
    ];
    for (const key of expectedKeys) {
      expect(result.prompt, `prompt must reference env key ${key}`).toContain(key);
    }
  });

  it('includes CRITICAL WORKTREE ISOLATION section header', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: WORKTREE,
      worktreeBranch: BRANCH,
      tier: 0,
    });
    expect(result.prompt).toContain('CRITICAL — WORKTREE ISOLATION');
  });
});

// ---------------------------------------------------------------------------
// T1760 — Export block verbatim snapshot + ISOLATION_ENV_KEYS drift detection
// ---------------------------------------------------------------------------

describe('buildSpawnPrompt — export block snapshot and drift detection (T1760)', () => {
  const WORKTREE = '/home/user/.local/share/cleo/worktrees/abc123/T9000';
  const BRANCH = 'task/T9000';
  const PROJECT_HASH = 'abc123'; // second-to-last segment of the worktree path

  it('export block in rendered prompt matches provisionIsolatedShell preamble verbatim', () => {
    // T11343 — buildSpawnPrompt defaults agentId to the deterministic handle
    // `agent-<taskId>` when no explicit agentId is passed. Mirror that here so
    // the canonical preamble matches the rendered worktree-setup export block.
    const defaultAgentId = `agent-${BASE_TASK.id.toLowerCase()}`;
    const isolation = provisionIsolatedShell({
      worktreePath: WORKTREE,
      branch: BRANCH,
      role: 'worker',
      projectHash: PROJECT_HASH,
      agentId: defaultAgentId,
    });

    // Extract the export lines from the preamble itself (the canonical
    // output), so this test pins "verbatim from the utility" and not a copy of
    // the utility's quoting rule. Empty values (e.g. no sessionId) are skipped
    // by the export block, so every non-empty key must have exactly one line.
    const expectedExportLines = isolation.preamble
      .split('\n')
      .filter((line) => line.startsWith('export '));
    expect(expectedExportLines).toHaveLength(
      ISOLATION_ENV_KEYS.filter((k) => isolation.env[k] !== '').length,
    );

    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: WORKTREE,
      worktreeBranch: BRANCH,
      tier: 0,
    });

    // Every non-empty export line from the utility MUST appear verbatim.
    for (const line of expectedExportLines) {
      expect(result.prompt, `rendered prompt must contain verbatim export line: ${line}`).toContain(
        line,
      );
    }
  });

  it('ISOLATION_ENV_KEYS drift: prompt references every key in the canonical list', () => {
    // This test imports ISOLATION_ENV_KEYS dynamically from @cleocode/contracts.
    // If a new key is added to the canonical list without updating the spawn-prompt
    // render path, this assertion will fail — ensuring no silent drift.
    //
    // T12520 — the redundant "Injected env vars" name list was removed; the
    // export block is now the only place keys appear, so supply a session id
    // (the agent id defaults to `agent-<taskId>`) and require every key to be
    // EXPORTED, which is the property the list only gestured at.
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: WORKTREE,
      worktreeBranch: BRANCH,
      tier: 0,
      sessionId: 'ses_drift',
    });

    // T14869: with a worktree the session and agent ids are named once, in
    // the override line for a host the worktree binding does not cover.
    const overrideOnly = new Set<string>(['CLEO_SESSION_ID', 'CLEO_AGENT_ID']);
    for (const key of ISOLATION_ENV_KEYS) {
      expect(result.prompt, `prompt must export canonical env key ${key}`).toContain(
        overrideOnly.has(key) ? `${key}='` : `export ${key}=`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// T12520 — quoted paths, one cd guard, no stale literal, omitted without worktree
// ---------------------------------------------------------------------------

describe('buildSpawnPrompt — worktree setup quoting and size (T12520)', () => {
  const SPACED = '/Users/someone/Library/Application Support/cleo/worktrees/857f8997/T9000';

  /** Every ```bash fence in the prompt, in order. */
  function bashFences(prompt: string): string[] {
    return [...prompt.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');
  }

  /** The Worktree Setup section, up to the next top-level heading outside a fence. */
  function worktreeSection(prompt: string): string {
    const lines = prompt.slice(prompt.indexOf('## Worktree Setup (REQUIRED)')).split('\n');
    let inFence = false;
    let end = 1;
    for (; end < lines.length; end++) {
      const line = lines[end] ?? '';
      if (line.startsWith('```')) inFence = !inFence;
      if (!inFence && line.startsWith('## ')) break;
    }
    return lines.slice(0, end).join('\n');
  }

  it('a worktree path with a space yields quoted commands that `bash -n` accepts', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: SPACED,
      worktreeBranch: 'task/T9000',
      tier: 0,
      sessionId: 'ses_space',
    });
    const section = worktreeSection(result.prompt);
    const fences = bashFences(section);
    expect(fences).toHaveLength(1);
    const script = fences[0] ?? '';
    // T14869: the spawn binds the worktree to the session, so the per-call
    // line only re-enters it (and sets the git-shim role).
    expect(script).toContain(`cd '${SPACED}' && export CLEO_AGENT_ROLE='worker' || exit 1`);
    expect(script).toContain(`export CLEO_WORKTREE_ROOT='${SPACED}'`);

    const check = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
    expect(check.status, check.stderr).toBe(0);

    // The path never appears bare (unquoted) anywhere in the section.
    const unquoted = section.split(SPACED).length - 1;
    const quoted = section.split(`'${SPACED}'`).length - 1;
    expect(unquoted).toBe(quoted);
  });

  it('executes the guard: cd succeeds into a real directory whose name has a space', () => {
    const dir = mkdtempSync(join(tmpdir(), 'T12520 space '));
    try {
      const result = buildSpawnPrompt({
        task: BASE_TASK,
        protocol: 'implementation',
        projectRoot: PROJECT_ROOT,
        worktreePath: dir,
        worktreeBranch: 'task/T9000',
        tier: 0,
      });
      const script = bashFences(worktreeSection(result.prompt))[0] ?? '';
      const run = spawnSync('bash', ['-c', `${script}\nprintf %s "$CLEO_WORKTREE_ROOT"`], {
        encoding: 'utf8',
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits exactly one cd guard', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      worktreePath: SPACED,
      worktreeBranch: 'task/T9000',
      tier: 0,
    });
    const section = worktreeSection(result.prompt);
    expect(section.match(/^cd /gm) ?? []).toHaveLength(1);
    expect(section).not.toContain('WORKTREE=');
    expect(section).not.toContain('pwd | grep');
  });

  it('contains no /mnt literal', () => {
    for (const tier of [0, 1, 2] as const) {
      const result = buildSpawnPrompt({
        task: BASE_TASK,
        protocol: 'implementation',
        projectRoot: PROJECT_ROOT,
        worktreePath: SPACED,
        worktreeBranch: 'task/T9000',
        tier,
      });
      expect(worktreeSection(result.prompt)).not.toContain('/mnt');
    }
  });

  it('omits the whole block, FIRST ACTION and cd guard when there is no worktree', () => {
    // Tier 1+ embeds CLEO-INJECTION.md, which DESCRIBES the section in prose,
    // so match the heading only at line start.
    for (const tier of [0, 1, 2] as const) {
      const result = buildSpawnPrompt({
        task: BASE_TASK,
        protocol: 'implementation',
        projectRoot: PROJECT_ROOT,
        tier,
      });
      expect(result.prompt).not.toMatch(/^## Worktree Setup/m);
      expect(result.prompt).not.toContain('**FIRST ACTION**');
      expect(result.prompt).not.toContain('## Worktree Isolation');
      expect(result.prompt).not.toContain('export CLEO_WORKTREE_ROOT=');
    }
  });
});

// ---------------------------------------------------------------------------
// T1614 — Task Documents section (spawn auto-attaches docs)
// ---------------------------------------------------------------------------

describe('buildSpawnPrompt — task documents section (T1614)', () => {
  const TEXT_ATTACHMENT: TaskDocAttachment = {
    name: 'spec.md',
    sha256: 'a'.repeat(64),
    sizeBytes: 200,
    mimeType: 'text/markdown',
    textContent: '# Spec\n\nThis is the spec content.',
  };

  const BINARY_ATTACHMENT: TaskDocAttachment = {
    name: 'diagram.png',
    sha256: 'b'.repeat(64),
    sizeBytes: 4096,
    mimeType: 'image/png',
    // no textContent — binary blob
  };

  const LARGE_TEXT_ATTACHMENT: TaskDocAttachment = {
    name: 'big-notes.txt',
    sha256: 'c'.repeat(64),
    sizeBytes: INLINE_TEXT_SIZE_LIMIT_BYTES + 1,
    mimeType: 'text/plain',
    // no textContent — oversized, not inlined by composeSpawnPayload
  };

  it('omits ## Task Documents section when docAttachments is undefined', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).not.toContain('## Task Documents');
  });

  it('omits ## Task Documents section when docAttachments is empty', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [],
    });
    expect(result.prompt).not.toContain('## Task Documents');
  });

  it('emits ## Task Documents section when attachments are provided', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [TEXT_ATTACHMENT],
    });
    expect(result.prompt).toContain('## Task Documents');
  });

  it('inlines text attachment content between fenced code blocks', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [TEXT_ATTACHMENT],
    });
    expect(result.prompt).toContain('spec.md');
    expect(result.prompt).toContain('# Spec');
    expect(result.prompt).toContain('This is the spec content.');
  });

  it('renders binary attachment with sha256 and cleo docs fetch pointer (no inline content)', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [BINARY_ATTACHMENT],
    });
    expect(result.prompt).toContain('diagram.png');
    expect(result.prompt).toContain('SHA-256');
    // Should contain the first 8 chars of sha256 in the fetch command
    expect(result.prompt).toContain(`cleo docs fetch ${BINARY_ATTACHMENT.sha256.slice(0, 8)}`);
    // Must NOT inline binary content (there is none)
    expect(result.prompt).not.toContain('data:image');
  });

  it('renders oversized text attachment as list-only (no inline content)', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [LARGE_TEXT_ATTACHMENT],
    });
    expect(result.prompt).toContain('big-notes.txt');
    expect(result.prompt).toContain(`cleo docs fetch ${LARGE_TEXT_ATTACHMENT.sha256.slice(0, 8)}`);
  });

  it('renders mixed attachments: inlined text + binary listing', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [TEXT_ATTACHMENT, BINARY_ATTACHMENT],
    });
    // Both should appear
    expect(result.prompt).toContain('spec.md');
    expect(result.prompt).toContain('diagram.png');
    // Text content inlined
    expect(result.prompt).toContain('# Spec');
    // Binary fetch pointer
    expect(result.prompt).toContain(`cleo docs fetch ${BINARY_ATTACHMENT.sha256.slice(0, 8)}`);
  });

  it('shows attachment count in the section header', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [TEXT_ATTACHMENT, BINARY_ATTACHMENT],
    });
    expect(result.prompt).toContain('2 attachments');
  });

  it('shows singular "attachment" for a single doc', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [TEXT_ATTACHMENT],
    });
    expect(result.prompt).toContain('1 attachment');
    expect(result.prompt).not.toContain('1 attachments');
  });

  it('docs section appears after File Paths and before Stage Guidance', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [TEXT_ATTACHMENT],
    });
    const filePathsIdx = result.prompt.indexOf('## File Paths');
    const docsIdx = result.prompt.indexOf('## Task Documents');
    const stageIdx = result.prompt.indexOf('## Stage-Specific Guidance');
    expect(filePathsIdx).toBeGreaterThan(-1);
    expect(docsIdx).toBeGreaterThan(-1);
    expect(stageIdx).toBeGreaterThan(-1);
    expect(filePathsIdx).toBeLessThan(docsIdx);
    expect(docsIdx).toBeLessThan(stageIdx);
  });

  it('includes cleo docs list CLI command in the header', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [TEXT_ATTACHMENT],
    });
    expect(result.prompt).toContain(`cleo docs list --task ${BASE_TASK.id}`);
  });

  it('INLINE_TEXT_SIZE_LIMIT_BYTES is exported and equals 32 KB', () => {
    expect(INLINE_TEXT_SIZE_LIMIT_BYTES).toBe(32 * 1024);
  });

  it('produces zero unresolved tokens when docAttachments provided', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      docAttachments: [TEXT_ATTACHMENT, BINARY_ATTACHMENT],
    });
    expect(result.unresolvedTokens).toHaveLength(0);
  });
});

describe("buildSpawnPrompt — the project's own commands and ADR-099 closure (T14303)", () => {
  /** A non-cleocode project: npm, its own build, no changesets. */
  function fixtureProject(): string {
    const root = mkdtempSync(join(tmpdir(), 'spawn-prompt-npm-'));
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({
        schemaVersion: '1.0.0',
        testing: { framework: 'jest', command: 'npm test' },
        build: { command: 'npm run build' },
      }),
    );
    return root;
  }

  it('a fixture project gets its own test and build commands, branch and Closes: grammar, and no cleocode constants', () => {
    const root = fixtureProject();
    try {
      for (const tier of [0, 1, 2] as SpawnTier[]) {
        const p = buildSpawnPrompt({
          task: BASE_TASK,
          protocol: 'implementation',
          tier,
          projectRoot: root,
          worktreePath: join(root, 'wt'),
          worktreeBranch: 'feature/T9000-example',
        }).prompt;
        expect(p).toContain('`npm test`');
        expect(p).toContain('cleo run --wait --class full-build -- npm run build');
        expect(p).toContain('feature/T9000-example');
        expect(p).toContain('`Closes: T9000 AC1,AC2`');
        expect(p).toContain('`Refs: T9000 AC…`');
        expect(p).not.toMatch(
          /pnpm biome|pnpm run build|lint-changesets|kryptobaseddev\/cleocode|packages\/<pkg>|CalVer|npm publish/,
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the PR path (Closes: and the merge sweep) comes before the no-PR gate path', () => {
    const p = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    }).prompt;
    const closes = p.indexOf('Closes: T9000');
    const sweep = p.indexOf('merge sweep');
    const plan = p.indexOf('cleo done T9000 --plan');
    expect(closes).toBeGreaterThan(-1);
    expect(sweep).toBeGreaterThan(closes);
    expect(plan).toBeGreaterThan(sweep);
    expect(p).not.toMatch(/--gate implemented[^\n]*commit:/);
  });

  it('a project with no testing.command is told cleo done --plan names what to run', () => {
    const p = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    }).prompt;
    expect(p).toMatch(/declares no `testing\.command`|This project's test command is/);
  });
});

describe('buildSpawnPrompt — worker budget constraints (ORC-006 · T1656 · T1657)', () => {
  it('emits Worker Budget Constraints section when max_tool_calls is set', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      workerConstraints: { max_tool_calls: 200 },
    });
    expect(result.prompt).toContain('## Worker Budget Constraints');
    expect(result.prompt).toContain('200');
    expect(result.prompt).toContain('E_TOOL_BUDGET_EXCEEDED');
  });

  it('calculates 90% warning threshold correctly', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      workerConstraints: { max_tool_calls: 100 },
    });
    expect(result.prompt).toContain('90');
    expect(result.prompt).toContain('100');
  });

  it('emits allowed-files ACL section when allowedFiles is set', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      workerConstraints: {
        allowedFiles: ['packages/core/src/foo.ts', 'packages/core/src/bar.ts'],
      },
    });
    expect(result.prompt).toContain('## Worker Budget Constraints');
    expect(result.prompt).toContain('Allowed-Files ACL');
    expect(result.prompt).toContain('packages/core/src/foo.ts');
    expect(result.prompt).toContain('packages/core/src/bar.ts');
    expect(result.prompt).toContain('CLEO_ACL_STRICT=1');
  });

  it('emits both budget and ACL when both are set', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      workerConstraints: {
        max_tool_calls: 150,
        allowedFiles: ['packages/core/src/mod.ts'],
      },
    });
    expect(result.prompt).toContain('150');
    expect(result.prompt).toContain('Allowed-Files ACL');
  });

  it('omits Worker Budget Constraints section when workerConstraints is absent', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
    });
    expect(result.prompt).not.toContain('## Worker Budget Constraints');
  });

  it('omits Worker Budget Constraints section when workerConstraints is empty', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      workerConstraints: {},
    });
    expect(result.prompt).not.toContain('## Worker Budget Constraints');
  });

  it('produces zero unresolved tokens when workerConstraints provided', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      workerConstraints: {
        max_tool_calls: 200,
        allowedFiles: ['packages/core/src/foo.ts'],
      },
    });
    expect(result.unresolvedTokens).toHaveLength(0);
  });

  it('worker constraints section references task ID', () => {
    const result = buildSpawnPrompt({
      task: BASE_TASK,
      protocol: 'implementation',
      projectRoot: PROJECT_ROOT,
      workerConstraints: { max_tool_calls: 50 },
    });
    expect(result.prompt).toContain(BASE_TASK.id);
  });
});
