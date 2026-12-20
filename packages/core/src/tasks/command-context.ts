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
  /** Render a non-CLEO tool command that enters the execution root. */
  tool(command: string): string;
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
  const cleoHere = (...commands: readonly string[]): string =>
    commands
      .map(
        (command) =>
          `CLEO_PROJECT_ROOT=${shellQuote(storeRoot)} CLEO_EVIDENCE_GIT_ROOT=${shellQuote(executionRoot)} ${command}`,
      )
      .join(' && ');
  return {
    storeRoot,
    executionRoot,
    ...(repo === undefined ? {} : { repo }),
    cwd: executionRoot,
    env,
    process: (base = process.env) => ({ cwd: executionRoot, env: { ...base, ...env } }),
    cleo: (...commands) => `cd ${shellQuote(executionRoot)} && ${cleoHere(...commands)}`,
    cleoHere,
    tool: (command) => `cd ${shellQuote(executionRoot)} && ${command}`,
  };
}
