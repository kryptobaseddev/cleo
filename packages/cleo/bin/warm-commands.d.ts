/** Whole verbs eligible for warm dispatch. Grouped commands are checked separately. */
export const WARM_COMMANDS: readonly string[];

/** Flags with which `memory find` and `memory fetch` are passive reads. */
export const MEMORY_READ_FLAGS: readonly string[];

/** Whether this invocation is eligible for the read-only warm daemon. */
export function isWarmCommand(args: readonly string[]): boolean;

/** Context reads can fall back until the client acknowledges dispatch. */
export function isContextRead(args: readonly string[]): boolean;
