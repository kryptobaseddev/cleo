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
 * These reads may require a one-time recovery or audit on the direct path.
 * The daemon must wait for dispatch acknowledgment before running them.
 * @param {readonly string[]} args
 */
export function isContextRead(args) {
  return (
    (args[0] === 'briefing' && !args.includes('inject')) ||
    (args[0] === 'session' && args[1] === 'status') ||
    (args[0] === 'docs' && args[1] === 'fetch' && args.length >= 3)
  );
}

/**
 * Shared by the client and daemon. Keep the native client in step (T15594, T15847).
 * @param {readonly string[]} args
 */
export function isWarmCommand(args) {
  if (args.includes('--help', 1) || args.includes('-h')) return false;
  if (isContextRead(args)) return true;
  if (args[0] === 'session') {
    if (args[1] !== 'board' || args[2] !== '--lead') return false;
    const next = args[3] === '--no-mbx' ? 4 : 3;
    return (
      args.length === next ||
      (args.length === next + 2 &&
        args[next] === '--cursor' &&
        /^lead\.[A-Za-z0-9_-]{43}$/.test(args[next + 1]))
    );
  }
  return WARM_COMMANDS.includes(args[0] ?? '');
}
