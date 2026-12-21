/**
 * Canonical default loopback gateway network coordinates shared across
 * `cleo daemon serve`, `cleo web`, `cleo tui`, and CLEO Studio.
 *
 * Kept dependency-free so CLI commands and Studio routes can import the
 * defaults without pulling zod schemas onto the startup path.
 *
 * @module @cleocode/contracts/gateway/defaults
 * @task T15314
 */

/** Default loopback TCP port for the CLEO HTTP gateway (`cleo daemon serve`). */
export const DEFAULT_GATEWAY_PORT = 7777 as const;

/** Default loopback host for the CLEO HTTP gateway. */
export const DEFAULT_GATEWAY_HOST = '127.0.0.1' as const;

/** Default loopback base URL for the CLEO HTTP gateway (`http://127.0.0.1:7777`). */
export const DEFAULT_GATEWAY_URL =
  `http://${DEFAULT_GATEWAY_HOST}:${DEFAULT_GATEWAY_PORT}` as const;
