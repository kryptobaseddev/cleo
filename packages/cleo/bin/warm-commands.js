/** Verbs sent to the daemon; must equal WARM_COMMANDS in src/cli/warm/protocol.ts. */
export const WARM_COMMANDS = Object.freeze([
  'show',
  'find',
  'next',
  'current',
  'list',
  '--version',
  '--help',
]);

/**
 * Check the argv before loading the socket client, including on the hook fast path.
 * @param {string[]} args
 */
export function isWarmCommand(args) {
  return WARM_COMMANDS.includes(args[0] ?? '') && !args.includes('--help', 1) && !args.includes('-h');
}
