/** Whole verbs eligible for warm dispatch. Session reads require an exact argument match. */
export const WARM_COMMANDS: readonly string[];

/** Whether this invocation is eligible for the read-only warm daemon. */
export function isWarmCommand(args: readonly string[]): boolean;
