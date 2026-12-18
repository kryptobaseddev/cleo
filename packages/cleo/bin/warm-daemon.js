#!/usr/bin/env node
/**
 * Start the warm CLI daemon (T15090 prototype; design: spec `cli-warm-daemon`).
 *
 *   node --max-old-space-size=1536 --disable-warning=ExperimentalWarning bin/warm-daemon.js
 *
 * Sets the flag that stops `dist/cli/index.js` from running a command when it
 * loads, then serves requests from `bin/warm-client.js` and the native client
 * until a signal, the idle window, the memory cap or a changed install ends it.
 *
 * @task T15090
 */

// T15091: a daemon started by a client inherits that client's environment.
// Requests bring their own identity; drop the starter's so the daemon's own
// teardown never acts as that session or agent.
for (const key of ['CLEO_SESSION_ID', 'CLEO_AGENT_ID', 'CLEO_AGENT_ROLE']) delete process.env[key];
Reflect.set(globalThis, Symbol.for('cleocode.cli.warmDaemon'), true);
const { startWarmDaemon } = await import('../dist/cli/index.js');
await startWarmDaemon();
