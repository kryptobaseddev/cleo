/**
 * Entry of the warm CLI daemon (T15090 prototype; design: spec `cli-warm-daemon`).
 *
 * Loads the CLI once (`./index.js`, told by a global flag not to run a command
 * at load), then serves `show`, `find`, `next` and `current` requests from
 * thin clients over `<cleoHome>/run/warm.sock`, authenticated by the 0600
 * token beside it. Started by hand for the prototype:
 *
 *   node --max-old-space-size=1536 --disable-warning=ExperimentalWarning \
 *     <pkg>/dist/cli/warm-daemon-entry.js
 *
 * and used by `bin/cleo.js` only when `CLEO_WARM=1`. It exits on SIGTERM or
 * SIGINT, after `CLEO_WARM_IDLE_MS` without a request (default 10 minutes),
 * when its resident set passes `CLEO_WARM_MAX_RSS_MB` (default 1024), or when
 * the installed CLI changes under it (version skew).
 *
 * @task T15090
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCleoHome } from '@cleocode/paths';
import { WARM_RUN_DIR, WARM_SOCKET_NAME, WARM_TOKEN_NAME } from './warm/protocol.js';
import { startWarmServer } from './warm/server.js';

Reflect.set(globalThis, Symbol.for('cleocode.cli.warmDaemon'), true);

const entryPath = join(dirname(fileURLToPath(import.meta.url)), 'index.js');
const { CLI_VERSION, runWarmCliRequest } = await import('./index.js');
const runDir = join(getCleoHome(), WARM_RUN_DIR);
const positive = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const handle = await startWarmServer({
  socketPath: join(runDir, WARM_SOCKET_NAME),
  tokenPath: join(runDir, WARM_TOKEN_NAME),
  version: CLI_VERSION,
  entryPath,
  staleWatchPath: entryPath,
  run: runWarmCliRequest,
  idleMs: positive(process.env['CLEO_WARM_IDLE_MS']),
  maxRssMb: positive(process.env['CLEO_WARM_MAX_RSS_MB']),
  onClose: (reason) => {
    void (async () => {
      process.stderr.write(`[cleo warm] closing: ${reason}\n`);
      try {
        const { shutdownCliRuntime } = await import('@cleocode/core/shutdown');
        await shutdownCliRuntime();
      } finally {
        process.exit(0);
      }
    })();
  },
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void handle.close(signal));
}
process.stderr.write(
  `${JSON.stringify({ warmDaemon: 'ready', pid: process.pid, version: CLI_VERSION, socket: join(runDir, WARM_SOCKET_NAME) })}\n`,
);
