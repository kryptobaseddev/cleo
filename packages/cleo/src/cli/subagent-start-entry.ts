/**
 * `cleo hook subagent-start --provider claude-code`: give each subagent
 * its own CLEO identity (T15242), ct-lean rules (T13667) and the scratch
 * folder rule (T16368).
 *
 * Session-start context reaches the main thread only, so a subagent spawned
 * through the harness (Claude Code's Agent tool) runs without the lean rules
 * unless a SubagentStart hook injects them. CLEO-spawned agents already get
 * them from the spawn prompt. Mirrors Ponytail 5.1.0's `ponytail-subagent.js`
 * (DietrichGebert, MIT): the level-specific rules go in as
 * `hookSpecificOutput.additionalContext`, with no lean rules at level `off`.
 * `CLEO_LEAN_SUBAGENT_MATCHER` (a case-insensitive regex over `agent_type`)
 * scopes the rules without affecting session binding.
 *
 * @task T13667
 * @epic T13418
 */

import type { HookJsonValue } from '@cleocode/contracts';

/** Harnesses `cleo hook subagent-start` answers for. */
export const SUBAGENT_START_PROVIDERS = ['claude-code'] as const;

/** One of {@link SUBAGENT_START_PROVIDERS}. */
export type SubagentStartProvider = (typeof SUBAGENT_START_PROVIDERS)[number];

/** Longest matcher accepted; a longer one is ignored (inject), bounding regex cost. */
const MAX_MATCHER_LENGTH = 200;

function isRecord(
  value: HookJsonValue | undefined,
): value is { readonly [key: string]: HookJsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A harness agent id safe to include in a shell command. */
export const AGENT_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

function parseSubagent(stdin: string) {
  try {
    const raw = JSON.parse(stdin.replace(/^\uFEFF/, '')) as HookJsonValue;
    if (isRecord(raw)) {
      return {
        agentType: typeof raw.agent_type === 'string' ? raw.agent_type.trim() : '',
        agentId:
          typeof raw.agent_id === 'string' && AGENT_ID_SHAPE.test(raw.agent_id)
            ? raw.agent_id
            : null,
      };
    }
  } catch {
    // Unparseable payload: still inject the lean rules.
  }
  return { agentType: '', agentId: null };
}

/**
 * Whether the subagent is in scope: no matcher, an unusable matcher, or an
 * unknown agent type all mean yes; only a definite mismatch skips it.
 *
 * @param matcher - `CLEO_LEAN_SUBAGENT_MATCHER`, if set.
 * @param agentType - the payload's `agent_type`.
 */
export function subagentInScope(matcher: string | undefined, agentType: string): boolean {
  if (!matcher || matcher.length > MAX_MATCHER_LENGTH || !agentType) return true;
  try {
    return new RegExp(matcher, 'i').test(agentType);
  } catch {
    return true;
  }
}

/**
 * Answer one SubagentStart payload.
 *
 * @param stdin - the payload.
 * @param env - environment (`CLEO_LEAN_*`, `CLEO_SESSION_ID`).
 * @param cwd - the hook's working directory (the project is found above it).
 * @returns the harness answer, or `''` for no output.
 */
export async function subagentStartHook(
  stdin: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<string> {
  const { agentType, agentId } = parseSubagent(stdin);
  const injectLean = subagentInScope(env.CLEO_LEAN_SUBAGENT_MATCHER, agentType);
  if (!injectLean && !agentId) return '';
  const { heavyHookProjectRoot } = await import('@cleocode/core/resources/heavy-command.js');
  const projectRoot = env.CLAUDE_PROJECT_DIR || heavyHookProjectRoot(cwd);
  // The session the CLI would bind: CLEO_SESSION_ID, else the terminal binding,
  // which under Claude Code is keyed by CLAUDE_CODE_SESSION_ID.
  const { ensureAgentSession, resolveBoundSessionId } = await import(
    '@cleocode/core/store/session-store.js'
  );
  const sessionId = await resolveBoundSessionId(projectRoot, env).catch(() => null);
  const context: string[] = [];
  if (agentId) {
    const { resolveTerminalKeys } = await import('@cleocode/core/sessions/terminal-identity.js');
    const child = { ...env, CLEO_AGENT_ID: agentId };
    const id = await ensureAgentSession(
      projectRoot,
      resolveTerminalKeys({ env: child, cwd }),
      child,
      sessionId,
    ).catch(() => null);
    if (id && AGENT_ID_SHAPE.test(id))
      context.push(
        `For CLEO commands, run \`export CLEO_AGENT_ID='${agentId}' CLEO_SESSION_ID='${id}'\`.`,
      );
  }
  if (injectLean) {
    const lean = await import('@cleocode/core/orchestration/lean-change.js');
    const { level } = await lean.effectiveLeanLevel({ projectRoot, sessionId, env });
    const block = lean.buildLeanChangeBlock(level);
    if (block) context.push(block);
  }
  if (!context.length && !agentId) return '';
  const { AGENT_SCRATCH_RULE } = await import('@cleocode/core/orchestration/lean-change.js');
  context.push(AGENT_SCRATCH_RULE);
  const answer: HookJsonValue = {
    hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: context.join('\n\n') },
  };
  return `${JSON.stringify(answer)}\n`;
}
