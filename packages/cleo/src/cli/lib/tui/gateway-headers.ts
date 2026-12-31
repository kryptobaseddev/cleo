/**
 * What every request of the cockpit carries: the token and the project it was
 * started in. A daemon of another project then refuses instead of showing or
 * changing its own tasks (T16144).
 *
 * @task T16144
 */

import { gatewayAuthHeaders } from '@cleocode/core/gateway-client/token';
import { getProjectRoot } from '@cleocode/core/project-scope';

/**
 * The project the cockpit was started in.
 *
 * @returns Its root, or undefined outside a project.
 */
export function cockpitProject(): string | undefined {
  try {
    return getProjectRoot();
  } catch {
    return undefined;
  }
}

/**
 * Request headers of the cockpit for the gateway at `baseUrl`.
 *
 * @param baseUrl - Base URL of the gateway.
 * @returns The headers; none for a gateway on another machine.
 */
export function cockpitHeaders(baseUrl: string): Record<string, string> {
  // Outside a project no daemon matches, and the user is told which one runs.
  const project = cockpitProject() ?? process.cwd(); // CWD-OK: names the folder itself, there is no project root
  return gatewayAuthHeaders(baseUrl, project);
}
