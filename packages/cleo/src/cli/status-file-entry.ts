/**
 * `cleo hook status-file --provider claude-code`: after a file write, point an
 * agent that keeps its own status file to the CLEO command that fits (T16511).
 *
 * Claude Code's `PostToolUse` runs after the write, and this answers with
 * `additionalContext` only, so it can never block or change one. The rule and
 * its markers live in core (`harness/status-file-hint`).
 *
 * @task T16511
 */

import type { HookJsonValue } from '@cleocode/contracts';

/** Harnesses `cleo hook status-file` answers for. */
export const STATUS_FILE_PROVIDERS = ['claude-code'] as const;

function isRecord(
  value: HookJsonValue | undefined,
): value is { readonly [key: string]: HookJsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Answer one `PostToolUse` payload of a file-writing tool.
 *
 * @param stdin - the payload; its file content is never read or kept.
 * @param env - environment (`HOME`, `CLAUDE_PROJECT_DIR`, `CLEO_STATUS_FILE_HINT`).
 * @param cwd - the hook's working directory.
 * @returns the harness answer, or `''` for no output.
 */
export async function statusFileHook(
  stdin: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<string> {
  const raw = JSON.parse(stdin) as HookJsonValue;
  if (!isRecord(raw) || !isRecord(raw.tool_input)) return '';
  const path = raw.tool_input.file_path;
  if (typeof path !== 'string' || typeof raw.session_id !== 'string') return '';
  const { statusFileHint } = await import('@cleocode/core/harness/status-file-hint.js');
  const hint = statusFileHint(
    { path, root: env.CLAUDE_PROJECT_DIR || cwd, sessionId: raw.session_id },
    env,
  );
  if (hint === null) return '';
  const answer: HookJsonValue = {
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: hint },
  };
  return `${JSON.stringify(answer)}\n`;
}
