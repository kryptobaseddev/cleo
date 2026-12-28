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
 * Flags with which `memory find` and `memory fetch` only read (T16149). Any other token that
 * starts with a dash goes direct. Must equal MEMORY_READ_FLAGS in crates/cleo-warm-client.
 */
export const MEMORY_READ_FLAGS = Object.freeze([
  '--type',
  '--docs',
  '--no-docs',
  '--history',
  '--pattern-type',
  '--min-confidence',
  '--actionable',
  '--limit',
  '--include-partial',
  '--no-include-partial',
  '--exact-only',
  '--compact',
  '--agent',
  '--json',
  '--human',
  '--quiet',
  '--field',
  '--fields',
  '--mvi',
  '--full',
  '--output',
  '--summary',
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
    (args[0] === 'docs' && args[1] === 'fetch' && args.length >= 3) ||
    (args[0] === 'memory' &&
      (args[1] === 'find' || args[1] === 'fetch') &&
      args.length >= 3 &&
      args
        .slice(2)
        .every((arg) => !arg.startsWith('-') || MEMORY_READ_FLAGS.includes(arg.split('=')[0] ?? '')))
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
