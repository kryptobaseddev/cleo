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
 * Shared by the client and daemon. Only an exact passive lead read is replayable
 * within the session family. Keep the native client in step (T15594).
 * @param {readonly string[]} args
 */
export function isWarmCommand(args) {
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
  return WARM_COMMANDS.includes(args[0] ?? '') && !args.includes('--help', 1) && !args.includes('-h');
}
