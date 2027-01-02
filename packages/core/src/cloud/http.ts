import type { ErrorCode } from '@cleocode/contracts/cloud';

/**
 * `E_NETWORK`: the request never got an answer. `E_PROTOCOL`: the server answered with something the
 * contract or the E2E checks do not allow (a malformed body, replayed or reordered segments, a rolled-back
 * checkpoint). Both are client-side codes; the server never sends them.
 */
export type ClientErrorCode = ErrorCode | 'E_NETWORK' | 'E_PROTOCOL';

export class NexusError extends Error {
  /** The server's own message, without the code prefix and request id `message` carries. */
  readonly serverMessage: string;

  constructor(
    readonly code: ClientErrorCode,
    message: string,
    readonly status: number,
    readonly requestId: string | null,
    readonly details?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}${requestId ? ` (request ${requestId})` : ''}`);
    this.name = 'NexusError';
    this.serverMessage = message;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Anything with zod's `safeParse`: every response body is parsed against its contract schema. */
export interface ResponseSchema<T> {
  safeParse(data: unknown): { success: boolean; data?: T };
}

export interface HttpOptions {
  /** https, or http only for localhost (tests and local development). */
  baseUrl: string;
  token: string;
  deviceId?: string;
  fetch?: FetchLike;
  /** Attempts for retryable failures: network, 5xx, 429. Default 4. */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

/** The longest a server-sent Retry-After may make the client wait. Longer values are clamped. */
export const MAX_RETRY_AFTER_MS = 30_000;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True for https URLs, and for http URLs on a loopback host. */
export function isSecureUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
  } catch {
    return false;
  }
}

/**
 * The header saying this client reads journal (checkpoint/v3) streams (T13867).
 * Cleo Nexus refuses a v3 stream's checkpoint and head reads to a request
 * without it (T13876): such a client reads only snapshots and would report a
 * stale store as current. Released v2026.10.19 does not send it.
 */
export const NEXUS_STREAM_READER_HEADER = { name: 'x-cleo-stream-reader', value: '3' } as const;

/**
 * Minimal envelope-aware HTTP client. It retries only failures that are safe to retry. Every API
 * write is idempotent or lineage-checked, so a retried write either no-ops or is refused explicitly.
 * It never follows redirects, so a bearer token is never replayed to another origin.
 */
export class Http {
  private readonly fetch: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  /**
   * The server's clock relative to this device's, from the `Date` header of
   * its latest response: `serverDate − receivedAt` in ms (negative when this
   * device runs ahead), or null before one arrived (or when it sent none).
   * Measured at receipt, so time spent after the response never counts as
   * drift. Push pauses when this device runs ahead (journal spec §1.3).
   */
  lastServerOffsetMs: number | null = null;

  constructor(private readonly o: HttpOptions) {
    if (!isSecureUrl(o.baseUrl)) {
      throw new NexusError(
        'E_VALIDATION',
        'baseUrl must be https (http is allowed only for localhost)',
        0,
        null,
      );
    }
    this.fetch = o.fetch ?? ((i, init) => globalThis.fetch(i, init));
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Send a request and parse the success payload against `schema`. A payload that does not parse is E_PROTOCOL. */
  async request<T>(
    method: string,
    path: string,
    schema: ResponseSchema<T>,
    body?: unknown,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<T> {
    return (await this.requestWithStatus(method, path, schema, body, extraHeaders)).data;
  }

  /**
   * {@link Http.request}, plus the HTTP status of the successful response, for routes whose
   * status carries meaning (e.g. `POST /v1/projects`: 201 created, 200 already registered).
   */
  async requestWithStatus<T>(
    method: string,
    path: string,
    schema: ResponseSchema<T>,
    body?: unknown,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<{ data: T; status: number }> {
    const attempts = this.o.maxAttempts ?? 4;
    let lastErr: NexusError | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let res: Response;
      try {
        const headers: Record<string, string> = { authorization: `Bearer ${this.o.token}` };
        if (this.o.deviceId) headers['x-cleo-device-id'] = this.o.deviceId;
        headers[NEXUS_STREAM_READER_HEADER.name] = NEXUS_STREAM_READER_HEADER.value;
        if (body !== undefined) headers['content-type'] = 'application/json';
        Object.assign(headers, extraHeaders);
        res = await this.fetch(`${this.o.baseUrl}${path}`, {
          method,
          headers,
          redirect: 'error',
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (err) {
        lastErr = new NexusError('E_NETWORK', (err as Error).message, 0, null);
        if (attempt < attempts) await this.sleep(backoff(attempt));
        continue;
      }
      const json = (await res.json().catch(() => null)) as
        | { success: true; data: unknown }
        | {
            success: false;
            error: {
              code: ErrorCode;
              message: string;
              requestId: string;
              details?: Record<string, unknown>;
            };
          }
        | null;
      const requestId = res.headers.get('x-request-id');
      const served = Date.parse(res.headers.get('date') ?? '');
      if (Number.isFinite(served)) this.lastServerOffsetMs = served - Date.now();
      if (json?.success === true) {
        const parsed = schema.safeParse(json.data);
        if (!parsed.success) {
          throw new NexusError(
            'E_PROTOCOL',
            `${method} ${path}: response does not match the contract`,
            res.status,
            requestId,
          );
        }
        return { data: parsed.data as T, status: res.status };
      }
      const e = json && json.success === false ? json.error : null;
      lastErr = new NexusError(
        e?.code ?? 'E_INTERNAL',
        e?.message ?? `HTTP ${res.status}`,
        res.status,
        e?.requestId ?? requestId,
        e?.details,
      );
      if (!RETRYABLE.has(res.status) || attempt === attempts) throw lastErr;
      await this.sleep(retryDelay(res.headers.get('retry-after'), attempt));
    }
    throw lastErr ?? new NexusError('E_NETWORK', 'request failed', 0, null);
  }
}

/** Honour a numeric Retry-After, clamped to MAX_RETRY_AFTER_MS; otherwise back off exponentially. */
export function retryDelay(retryAfter: string | null, attempt: number): number {
  const seconds = Number(retryAfter);
  if (retryAfter !== null && retryAfter.trim() !== '' && Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, seconds * 1000);
  }
  return backoff(attempt);
}

const backoff = (attempt: number) =>
  Math.min(8_000, 250 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 100);

/** Limits of {@link progressTimeoutFetch}. */
export interface ProgressTimeout {
  /** Abort when no body bytes move (sent or received) for this long. */
  idleMs: number;
  /** Abort after this long whatever the progress: the hard ceiling of one transfer. */
  maxMs: number;
  /**
   * The least time to wait for the response to a request whose body is not a stream (a Buffer, a
   * string, a Blob). Fetch sends such a body without reporting progress, so the idle timer cannot
   * run until the response arrives: the wait is `max(opaqueMinMs, bytes / opaqueMinBytesPerSec)`.
   */
  opaqueMinMs: number;
  /** The slowest uplink a non-stream request body must be allowed to finish on, in bytes per second. */
  opaqueMinBytesPerSec: number;
}

/** The byte length of a request body fetch sends whole, or 0 when it cannot be known up front. */
function opaqueBodyBytes(body: NonNullable<RequestInit['body']>): number {
  if (typeof body === 'string') return Buffer.byteLength(body);
  if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return body.byteLength;
  if (body instanceof Blob) return body.size;
  return 0;
}

/**
 * Wrap `base` so a transfer is aborted only when it stalls, not when it is merely long (T14977). The
 * idle timer restarts on every request-body chunk `base` reads and every response-body chunk the
 * caller reads, so a multi-GiB vault snapshot on a slow uplink keeps going while bytes move, and a
 * dead connection still fails after `idleMs`. A request body that is not a stream reports no
 * progress while it is sent, so until its response arrives it gets a size-aware budget
 * (`opaqueMinMs`, longer for a large body) instead of the idle timer. `maxMs` bounds the whole
 * transfer. A `signal` the caller passes still aborts it.
 *
 * @param base - The fetch to wrap.
 * @param limits - The idle timeout and the hard ceiling.
 * @returns The wrapped fetch.
 */
export function progressTimeoutFetch(base: FetchLike, limits: ProgressTimeout): FetchLike {
  return async (input, init) => {
    const idle = new AbortController();
    const signals = [idle.signal, AbortSignal.timeout(limits.maxMs)];
    if (init?.signal) signals.push(init.signal);
    const signal = AbortSignal.any(signals);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => clearTimeout(timer);
    const arm = (ms = limits.idleMs, why = `no transfer progress for ${ms} ms`): void => {
      stop();
      timer = setTimeout(() => idle.abort(new DOMException(why, 'TimeoutError')), ms);
      timer.unref?.();
    };
    signal.addEventListener('abort', stop, { once: true });
    /** A pass-through that restarts the idle timer per chunk and errors when the transfer aborts. */
    const watch = (onEnd: () => void) =>
      new TransformStream<Uint8Array, Uint8Array>({
        start(ctl) {
          signal.addEventListener('abort', () => ctl.error(signal.reason), { once: true });
        },
        transform(chunk, ctl) {
          arm();
          ctl.enqueue(chunk);
        },
        flush: onEnd,
      });
    const sent = init?.body;
    if (sent != null && !(sent instanceof ReadableStream)) {
      const bytes = opaqueBodyBytes(sent);
      const ms = Math.max(
        limits.opaqueMinMs,
        Math.ceil((bytes * 1000) / limits.opaqueMinBytesPerSec),
      );
      arm(ms, `request body of ${bytes} bytes not sent and answered within ${ms} ms`);
    } else {
      arm();
    }
    const body = sent instanceof ReadableStream ? sent.pipeThrough(watch(() => arm())) : sent;
    let res: Response;
    try {
      res = await base(input, { ...init, body, signal });
    } catch (err) {
      stop();
      throw err;
    }
    if (res.body === null) {
      stop();
      return res;
    }
    arm();
    return new Response(res.body.pipeThrough(watch(stop)), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}
