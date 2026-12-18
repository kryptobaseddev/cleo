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

Reflect.set(globalThis, Symbol.for('cleocode.cli.warmDaemon'), true);
const { startWarmDaemon } = await import('../dist/cli/index.js');
await startWarmDaemon();
