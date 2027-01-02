/**
 * The warning for a server that is reachable from other machines (T16144).
 */

import { pushWarning } from '@cleocode/core/output';

/**
 * Warns when `host` is not this machine only: CLEO's servers speak plain HTTP.
 *
 * @param host - The host a server binds to.
 * @param secret - What a listener on the network could read, such as `the gateway token`.
 */
export function warnUnencryptedHost(host: string, secret: string): void {
  if (/^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/i.test(host)) return;
  pushWarning({
    code: 'W_UNENCRYPTED_HOST',
    message: `${host} can be reached from other machines, and the connection is not encrypted: whoever can read the network traffic can read ${secret} and act as you. Use 127.0.0.1, or an encrypted tunnel such as ssh.`,
    severity: 'warn',
  });
}
