/**
 * What a call through the generated gateway client came to.
 *
 * The generated client never throws: a refusal and a daemon that is down both
 * come back as `{ error }` without `data`, so a caller that looks only at
 * `data.success` takes them for success.
 *
 * @task T16144
 */

/** The code a daemon refuses a call for another project with. */
export const OTHER_PROJECT_CODE = 'E_HTTP_OTHER_PROJECT';

/** What a method of the generated client resolves to, as far as it is read here. */
export interface GatewayReply<T> {
  /** The LAFS envelope of a 2xx answer. */
  data?: { success?: boolean; data?: T; error?: { message?: string } };
  /** The body of any other answer, or what the request failed with. */
  error?: unknown;
  /** Missing when no answer came. */
  response?: { status?: number };
}

/** The outcome of a gateway call. */
export type GatewayResult<T> =
  | { kind: 'ok'; data: T | undefined }
  /** No daemon of this project took the request, so nothing was done. `reason` is what one of another project said. */
  | { kind: 'unreachable'; reason?: string }
  /** The daemon refused or failed, or the connection broke while it worked. */
  | { kind: 'failed'; message: string };

/** Errors of a connection that was never made. */
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** The property `key` of `value`, when `value` is an object that has it. */
const read = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

/**
 * Waits for a gateway call and tells success, refusal and a missing daemon apart.
 *
 * @param call - The pending call of a client method.
 * @returns The data of the envelope, or why there is none.
 */
export async function gatewayResult<T>(call: Promise<GatewayReply<T>>): Promise<GatewayResult<T>> {
  const { data, error, response } = await call;
  if (response === undefined || response === null) {
    const code = read(read(error, 'cause'), 'code');
    // A connection that broke later may have carried a write that was done: never "unreachable".
    return typeof code !== 'string' || NOT_CONNECTED.has(code)
      ? { kind: 'unreachable' }
      : {
          kind: 'failed',
          message: `The connection to the daemon broke (${code}); the change may have been made`,
        };
  }
  // Anything but an envelope that says so is no success: another program may hold the port.
  if (error === undefined && data?.success === true) return { kind: 'ok', data: data.data };
  // A refusal is the envelope itself, or one of the edge: both hold error.message.
  const refusal = read(error ?? data, 'error');
  const message = read(refusal, 'message') ?? read(error, 'message');
  if (read(refusal, 'code') === OTHER_PROJECT_CODE && typeof message === 'string')
    return { kind: 'unreachable', reason: message };
  return {
    kind: 'failed',
    message:
      typeof message === 'string' && message !== ''
        ? message
        : `The daemon gave no usable answer (status ${response.status ?? 'unknown'})`,
  };
}
