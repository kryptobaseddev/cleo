#!/usr/bin/env node
/**
 * Start the warm CLI daemon (T15090; design: spec `cli-warm-daemon`).
 *
 *   node --disable-warning=ExperimentalWarning bin/warm-daemon.js --supervise
 *
 * With `--supervise` (how `cleo daemon warm start` and client autostart run
 * it, T15091) this process is the T15059 supervisor: it runs this same file
 * without the flag as the daemon, under a heap cap, a memory ceiling, a
 * maximum lifetime and a guard that stops the daemon if the supervisor dies.
 * Without it, it is the daemon: it sets the flag that stops
 * `dist/cli/index.js` from running a command when it loads, then serves
 * requests from `bin/warm-client.js` and the native client until a signal,
 * the idle window, the memory cap or a changed install ends it.
 *
 * @task T15090
 * @task T15091
 */

import { fileURLToPath } from 'node:url';

// T15091: a daemon started by a client inherits that client's environment.
// Requests bring their own identity; drop the starter's so the daemon's own
// teardown never acts as that session or agent.
for (const key of ['CLEO_SESSION_ID', 'CLEO_AGENT_ID', 'CLEO_AGENT_ROLE']) delete process.env[key];
Reflect.set(globalThis, Symbol.for('cleocode.cli.warmDaemon'), true);
const cli = await import('../dist/cli/index.js');
if (process.argv.includes('--supervise')) {
  await cli.superviseWarmDaemon(fileURLToPath(import.meta.url));
} else {
  await cli.startWarmDaemon();
}
