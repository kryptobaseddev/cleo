import type { EvidenceRepositoryDeclaration } from '@cleocode/contracts';
import { shellQuote } from '../lib/shell-quote.js';

/** The store and code-tree identity shared by task evidence commands. */
export interface TaskCommandContext {
  /** CLEO project root that owns the task store. */
  readonly storeRoot: string;
  /** Checkout whose code the evidence describes. */
  readonly executionRoot: string;
  /** Declared repository, when the task names one explicitly. */
  readonly repo?: EvidenceRepositoryDeclaration;
  /** Structured working directory for process execution. */
  readonly cwd: string;
  /** Environment overlay that binds a child CLEO process to both roots. */
  readonly env: Readonly<Record<string, string>>;
  /** Build a process working directory and environment from a base environment. */
  process(base?: NodeJS.ProcessEnv): { cwd: string; env: NodeJS.ProcessEnv };
  /** Render CLEO commands that enter the execution root and pin both roots. */
  cleo(...commands: readonly string[]): string;
  /** Render CLEO commands for a caller already inside the selected checkout. */
  cleoHere(...commands: readonly string[]): string;
  /**
   * Render CLEO commands for a caller already inside a shell-evaluated checkout
   * directory (such as `"$cleo_gate_checkout"`), pinning `CLEO_PROJECT_ROOT` to
   * the store and `CLEO_EVIDENCE_GIT_ROOT` to that shell expression.
   */
  cleoInShellDir(shellDirExpr: string, ...commands: readonly string[]): string;
  /**
   * Bind a single-line bare `cleo` command to both roots; leave prose,
   * multi-line hints, non-CLEO commands, and already-bound commands untouched.
   */
  remedy(text: string): string;
  /** Render a non-CLEO tool command that enters the execution root. */
  tool(command: string): string;
}

function isBareCleoCommand(text: string): boolean {
  return text.length > 0 && !/[\r\n]/.test(text) && /^cleo(?:\s|$)/.test(text);
}

/**
 * Bind task commands to the store that owns the task and the checkout that holds its code.
 * Printed commands use POSIX quoting; process callers receive structured `cwd` and `env`.
 */
export function createTaskCommandContext(
  storeRoot: string,
  executionRoot: string,
  repo?: EvidenceRepositoryDeclaration,
): TaskCommandContext {
  const env = {
    CLEO_PROJECT_ROOT: storeRoot,
    CLEO_EVIDENCE_GIT_ROOT: executionRoot,
  } as const;
  const cleoInShellDir = (shellDirExpr: string, ...commands: readonly string[]): string =>
    commands
      .map(
        (command) =>
          `CLEO_PROJECT_ROOT=${shellQuote(storeRoot)} CLEO_EVIDENCE_GIT_ROOT=${shellDirExpr} ${command}`,
      )
      .join(' && ');
  const cleoHere = (...commands: readonly string[]): string =>
    cleoInShellDir(shellQuote(executionRoot), ...commands);
  const cleo = (...commands: readonly string[]): string =>
    `cd ${shellQuote(executionRoot)} && ${cleoHere(...commands)}`;
  return {
    storeRoot,
    executionRoot,
    ...(repo === undefined ? {} : { repo }),
    cwd: executionRoot,
    env,
    process: (base = process.env) => ({ cwd: executionRoot, env: { ...base, ...env } }),
    cleo,
    cleoHere,
    cleoInShellDir,
    remedy: (text) => {
      const trimmed = text.trim();
      return isBareCleoCommand(trimmed) ? cleo(trimmed) : text;
    },
    tool: (command) => `cd ${shellQuote(executionRoot)} && ${command}`,
  };
}
