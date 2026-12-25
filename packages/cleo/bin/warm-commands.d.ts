/** Whole verbs eligible for warm dispatch. Grouped commands are checked separately. */
export const WARM_COMMANDS: readonly string[];

/** Whether this invocation is eligible for the read-only warm daemon. */
export function isWarmCommand(args: readonly string[]): boolean;

/** Context reads require a pre-dispatch refusal before retrying a sent request. */
export function isContextRead(args: readonly string[]): boolean;
