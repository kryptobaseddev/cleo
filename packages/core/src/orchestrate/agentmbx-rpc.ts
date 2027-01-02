import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isValidSessionId } from '../sessions/session-id.js';

/** AgentMBX daemon verbs supported by MBXRPC1. */
export const MBX_RPC_VERBS = [
  'version',
  'rpc.methods',
  'task.threads',
  'session.join',
  'send',
  'inbox',
  'status',
  'identity.list',
  'identity.claim',
  'identity.release',
  'identity.result',
  'agents',
  'search.tasks',
] as const;

/** AgentMBX daemon verb supported by MBXRPC1. */
export type MbxRpcVerb = (typeof MBX_RPC_VERBS)[number];

/** JSON values accepted as MBXRPC1 arguments. */
export type MbxRpcArgument = string | number | boolean | readonly string[];

/** One MBXRPC1 request without its transport-managed correlation id. */
export interface MbxRpcCall {
  /** Daemon verb to invoke. */
  verb: MbxRpcVerb;
  /** CLI-shaped snake_case arguments. */
  args: Readonly<Record<string, MbxRpcArgument | undefined>>;
  /** Daemon operation deadline in milliseconds; defaults to 3000 and is capped at 8000. */
  timeoutMs?: number;
}

/** Whether a failed daemon operation wrote nothing, may have run, or committed. */
export type MbxRpcOutcome = 'none' | 'unknown' | 'committed';

/** Successful MBXRPC1 response data. */
export interface MbxRpcSuccess {
  /** Response discriminator. */
  ok: true;
  /** The same data the corresponding CLI `--json` call returns. */
  data: unknown;
  /** Optional daemon stage durations in milliseconds, when MBX_RPC_STAGES is enabled. */
  stages?: Record<string, number>;
  /** Optional daemon receipt and response-encoding marks on its monotonic clock. */
  mono?: { in: number; out: number };
}

/** A daemon refusal or operation failure. */
export interface MbxRpcFailure {
  /** Response discriminator. */
  ok: false;
  /** Stable AgentMBX error code. */
  code: string;
  /** Human-readable failure detail. */
  message: string;
  /** Write outcome used to decide whether a CLI fallback is safe. */
  outcome: MbxRpcOutcome;
  /** Optional recovery command or instruction. */
  fix?: string;
  /** Omitted on legacy peers. Null means the structured details were unreadable. */
  receiptId?: string | null;
  /** The session the peer reports as joined, when supplied on a mismatch. */
  cleoSessionId?: string;
}

/** Validated result of an MBXRPC1 call. */
export type MbxRpcResult = MbxRpcSuccess | MbxRpcFailure;

/** AgentMBX version and supported RPC verbs returned by the `version` verb. */
export interface MbxRpcCapabilities {
  /** Installed AgentMBX version. */
  agentmbx: string;
  /** Supported RPC protocol versions. */
  rpc: number[];
  /** MBXRPC1 revision; revision 1 supports persistent, pipelined connections. */
  rpcRevision: number;
  /** Supported daemon verbs. */
  verbs: MbxRpcVerb[];
}

/** A configured MBXRPC1 client. */
export interface MbxRpcClient {
  /** Invoke one request, using a shared connection when the daemon supports revision 1. */
  call(call: MbxRpcCall): Promise<MbxRpcResult>;
  /** Read and cache supported capabilities; unsupported or unreachable daemons return null. */
  capabilities(): Promise<MbxRpcCapabilities | null>;
  /** Close the pooled connection and reject its outstanding requests. */
  close?(): Promise<void>;
}

/** Options for {@link createMbxRpcClient}. */
export interface MbxRpcClientOptions {
  /** Daemon control socket. Defaults to `$MBX_HOME/mcp.sock` or the AgentMBX default home. */
  socketPath?: string;
  /** Default request deadline in milliseconds. */
  timeoutMs?: number;
  /** Maximum encoded response size; defaults to the CLI runner's 4 MiB output budget. */
  maxResponseBytes?: number;
}

/** A socket failure that records whether the daemon may have received the request. */
export class MbxRpcTransportError extends Error {
  /** True after the client has started sending its request. */
  readonly requestSent: boolean;

  constructor(message: string, requestSent: boolean, cause?: Error) {
    super(message, { cause });
    this.name = 'MbxRpcTransportError';
    this.requestSent = requestSent;
  }
}

const DEFAULT_TIMEOUT_MS = 3_000;
const MAX_TIMEOUT_MS = 8_000;
const RPC_GRACE_MS = 250;
const MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function normalizeTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('AgentMBX RPC timeout must be a positive integer'); // @sync-invariant none:input-shape invalid deadlines are rejected before socket writes
  }
  return Math.min(value, MAX_TIMEOUT_MS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Confirm the project-scoped thread method on this peer before requesting mailbox data. */
export async function supportsMbxTaskThreads(rpc: MbxRpcClient): Promise<boolean> {
  const caps = await rpc.capabilities();
  if (
    !caps ||
    caps.rpcRevision < 3 ||
    !caps.verbs.includes('rpc.methods') ||
    !caps.verbs.includes('task.threads')
  )
    return false;
  const result = await rpc.call({ verb: 'rpc.methods', args: {} });
  if (!result.ok || !isRecord(result.data)) return false;
  const { agentmbx, rpc: protocol, rpc_revision, methods } = result.data;
  return (
    agentmbx === caps.agentmbx &&
    protocol === 1 &&
    rpc_revision === caps.rpcRevision &&
    Array.isArray(methods) &&
    methods.some(
      (method) => isRecord(method) && method['name'] === 'task.threads' && method['version'] === 1,
    )
  );
}

/**
 * Ask a capable peer to corroborate an already verified local binding. `onMismatch` gets the
 * session it names instead, when it names one.
 */
export async function joinMbxSession(
  rpc: MbxRpcClient,
  cli: string,
  harnessId: string,
  sessionId: string,
  onMismatch?: (reported: string) => void,
): Promise<boolean> {
  const report = (id: string) => {
    onMismatch?.(id);
    return false;
  };
  try {
    const caps = await rpc.capabilities();
    if (!caps || caps.rpcRevision < 4 || !caps.verbs.includes('session.join')) return true;
    const result = await rpc.call({
      verb: 'session.join',
      args: { cli, harness_session_id: harnessId, cleo_session_id: sessionId },
    });
    if (!result.ok) {
      // Revision 4 also uses E_SESSION_MISMATCH when this conversation has no MCP server.
      if (result.code !== 'E_SESSION_MISMATCH') return true;
      const other =
        result.cleoSessionId ??
        result.message
          .split(/[^\w-]+/)
          .find((id) => id !== sessionId && id !== harnessId && isValidSessionId(id));
      return !other || other === sessionId || report(other);
    }
    if (!isRecord(result.data)) return true;
    const { harness_session_id: harness, cleo_session_id: cleo } = result.data;
    return (
      (typeof harness !== 'string' || !harness || harness === harnessId) &&
      (typeof cleo !== 'string' || !cleo || cleo === sessionId || report(cleo))
    );
  } catch (error) {
    if (error instanceof MbxRpcTransportError) return true;
    throw error;
  }
}

function isOutcome(value: unknown): value is MbxRpcOutcome {
  return value === 'none' || value === 'unknown' || value === 'committed';
}

function parseCapabilities(data: unknown): MbxRpcCapabilities | null {
  if (!isRecord(data)) return null;
  const { agentmbx, rpc, rpc_revision: rpcRevision = 0, verbs } = data;
  if (
    typeof agentmbx !== 'string' ||
    !Array.isArray(rpc) ||
    !rpc.every((version): version is number => Number.isSafeInteger(version)) ||
    typeof rpcRevision !== 'number' ||
    !Number.isSafeInteger(rpcRevision) ||
    rpcRevision < 0 ||
    !Array.isArray(verbs)
  ) {
    return null;
  }
  const supported = verbs.filter(
    (verb): verb is MbxRpcVerb =>
      typeof verb === 'string' && (MBX_RPC_VERBS as readonly string[]).includes(verb),
  );
  return { agentmbx, rpc, rpcRevision, verbs: supported };
}

function parseStages(value: unknown): Record<string, number> | undefined {
  if (
    !isRecord(value) ||
    Object.values(value).some((ms) => typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0)
  ) {
    return undefined;
  }
  return value as Record<string, number>;
}

function parseMono(value: unknown): { in: number; out: number } | undefined {
  const receivedIn = isRecord(value) ? value['in'] : undefined;
  const receivedOut = isRecord(value) ? value['out'] : undefined;
  if (
    typeof receivedIn !== 'number' ||
    !Number.isFinite(receivedIn) ||
    typeof receivedOut !== 'number' ||
    !Number.isFinite(receivedOut)
  ) {
    return undefined;
  }
  return { in: receivedIn, out: receivedOut };
}

function parseResponse(encoded: string, id: string): MbxRpcResult {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('AgentMBX RPC returned invalid base64'); // @sync-invariant none:input-shape AgentMBX response validation does not mutate CLEO state
  }
  const value: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  if (!isRecord(value) || value['v'] !== 1 || value['id'] !== id) {
    throw new Error('AgentMBX RPC returned a version or correlation mismatch'); // @sync-invariant none:input-shape correlation validation does not mutate CLEO state
  }
  if (value['ok'] === true && 'data' in value) {
    const stages = parseStages(value['stages']);
    const mono = parseMono(value['mono']);
    return { ok: true, data: value['data'], ...(stages && { stages }), ...(mono && { mono }) };
  }
  if (value['ok'] === false && isRecord(value['error'])) {
    const error = value['error'];
    if (
      typeof error['code'] === 'string' &&
      typeof error['message'] === 'string' &&
      isOutcome(error['outcome'])
    ) {
      const details = error['details'];
      return {
        ok: false,
        code: error['code'],
        message: error['message'],
        outcome: error['outcome'],
        ...(isRecord(details) &&
          typeof details['cleo_session_id'] === 'string' && {
            cleoSessionId: details['cleo_session_id'],
          }),
        ...(typeof error['fix'] === 'string' ? { fix: error['fix'] } : {}),
        ...(details !== undefined && {
          receiptId:
            isRecord(details) && typeof details['receipt_id'] === 'string'
              ? details['receipt_id']
              : null,
        }),
      };
    }
  }
  throw new Error('AgentMBX RPC returned a malformed response'); // @sync-invariant none:input-shape malformed responses do not mutate CLEO state
}

/**
 * Create a client for the AgentMBX daemon's MBXRPC1 socket.
 *
 * @param options - Socket path, default deadline, and response budget.
 * @returns A client that pools revision-1 connections and safely falls back to one-shot framing.
 */
export function createMbxRpcClient(options: MbxRpcClientOptions = {}): MbxRpcClient {
  const socketPath =
    options.socketPath ??
    join(process.env['MBX_HOME'] || join(homedir(), '.local', 'share', 'agentmbx'), 'mcp.sock');
  const defaultTimeout = normalizeTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  let cached: Promise<MbxRpcCapabilities | null> | null = null;

  const prepare = (input: MbxRpcCall) => {
    const deadline = normalizeTimeout(input.timeoutMs ?? defaultTimeout);
    const id = randomUUID();
    const request = Buffer.from(
      JSON.stringify({ v: 1, id, verb: input.verb, args: input.args, deadline_ms: deadline }),
      'utf8',
    );
    const line = Buffer.from(`MBXRPC1 ${request.toString('base64')}\n`, 'utf8');
    if (line.byteLength > MAX_REQUEST_BYTES) {
      throw new Error('AgentMBX RPC request exceeds the 1 MiB protocol limit'); // @sync-invariant none:input-shape oversized requests are refused before socket writes
    }
    return { deadline, id, line };
  };

  const callOneShot = async (
    input: MbxRpcCall,
    prepared: ReturnType<typeof prepare> = prepare(input),
  ): Promise<MbxRpcResult> => {
    const { deadline, id, line } = prepared;
    return new Promise<MbxRpcResult>((resolve, reject) => {
      const socket = connect(socketPath);
      let response = Buffer.alloc(0);
      let settled = false;
      let requestSent = false;
      const transportError = (message: string, cause?: Error) =>
        new MbxRpcTransportError(`AgentMBX RPC ${input.verb} ${message}`, requestSent, cause); // @sync-invariant none:local-only transport evidence does not mutate CLEO state
      const finish = (error?: Error, result?: MbxRpcResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else if (result) resolve(result);
      };
      const onTimeout = () => {
        finish(transportError('timed out')); // @sync-invariant none:local-only socket timeout handling does not mutate CLEO state
      };
      let timer = setTimeout(onTimeout, deadline);
      socket.once('connect', () => {
        requestSent = true;
        socket.end(line);
        clearTimeout(timer);
        timer = setTimeout(onTimeout, deadline + RPC_GRACE_MS);
      });
      socket.on('data', (chunk: Buffer) => {
        if (settled) return;
        response = Buffer.concat([response, chunk]);
        if (response.byteLength > maxResponseBytes) {
          finish(transportError('response exceeded the output budget')); // @sync-invariant none:input-shape oversized responses are discarded before parsing
          return;
        }
        const end = response.indexOf(0x0a);
        if (end < 0) return;
        const encoded = response.subarray(0, end).toString('utf8').trim();
        try {
          finish(undefined, parseResponse(encoded, id));
        } catch (error) {
          finish(transportError(error instanceof Error ? error.message : String(error))); // @sync-invariant none:input-shape parser failures are converted before any CLEO mutation
        }
      });
      socket.once('error', (error) =>
        finish(transportError(`transport failed: ${error.message}`, error)),
      );
      socket.once('end', () => {
        if (!settled) finish(transportError('returned no response')); // @sync-invariant none:local-only socket EOF handling does not mutate CLEO state
      });
      socket.once('close', () => {
        if (!settled) finish(transportError('closed before a complete response')); // @sync-invariant none:local-only socket close handling does not mutate CLEO state
      });
    });
  };

  interface Pending {
    input: MbxRpcCall;
    id: string;
    line: Buffer;
    deadline: number;
    requestSent: boolean;
    timer: NodeJS.Timeout | undefined;
    resolve: (result: MbxRpcResult) => void;
    reject: (error: Error) => void;
  }
  interface Pool {
    socket: ReturnType<typeof connect>;
    pending: Map<string, Pending>;
    queue: Pending[];
    expired: Set<string>;
    input: Buffer;
    connected: boolean;
    connectTimer: NodeJS.Timeout | undefined;
    connectTimeoutMs: number | undefined;
    blocked: boolean;
    blockedTimer: NodeJS.Timeout | undefined;
    invalidating: boolean;
    closed: boolean;
  }
  let pooled: Pool | null = null;

  const startTimer = (pool: Pool, pending: Pending) => {
    pending.timer = setTimeout(() => {
      pool.expired.add(pending.id);
      if (pool.expired.size > 64) {
        const oldest = pool.expired.values().next().value;
        if (typeof oldest === 'string') pool.expired.delete(oldest);
      }
      finish(
        pool,
        pending,
        new MbxRpcTransportError(`AgentMBX RPC ${pending.input.verb} timed out`, true),
      ); // @sync-invariant none:local-only socket timeout handling does not mutate CLEO state
    }, pending.deadline + RPC_GRACE_MS);
  };
  const pump = (pool: Pool) => {
    while (
      pool.connected &&
      !pool.closed &&
      !pool.invalidating &&
      !pool.blocked &&
      pool.pending.size < 16 &&
      pool.queue.length > 0
    ) {
      const pending = pool.queue.shift();
      if (!pending) return;
      pool.pending.set(pending.id, pending);
      pending.requestSent = true;
      startTimer(pool, pending);
      if (!pool.socket.write(pending.line)) {
        pool.blocked = true;
        pool.blockedTimer ??= setTimeout(
          () => failPool(pool, 'socket write drain timed out'),
          pending.deadline + RPC_GRACE_MS,
        );
      }
    }
  };
  const finish = (pool: Pool, pending: Pending, error?: Error, result?: MbxRpcResult) => {
    clearTimeout(pending.timer);
    pool.pending.delete(pending.id);
    const queued = pool.queue.indexOf(pending);
    if (queued >= 0) pool.queue.splice(queued, 1);
    if (error) pending.reject(error);
    else if (result) pending.resolve(result);
    pump(pool);
  };
  const failPool = (pool: Pool, message: string, cause?: Error) => {
    if (pool.closed) return;
    pool.closed = true;
    clearTimeout(pool.connectTimer);
    clearTimeout(pool.blockedTimer);
    if (pooled === pool) pooled = null;
    for (const pending of [...pool.pending.values(), ...pool.queue]) {
      clearTimeout(pending.timer);
      pending.reject(
        new MbxRpcTransportError(
          `AgentMBX RPC ${pending.input.verb} ${message}`,
          pending.requestSent,
          cause,
        ), // @sync-invariant none:local-only connection invalidation does not mutate CLEO state
      );
    }
    pool.pending.clear();
    pool.queue.length = 0;
    pool.socket.destroy();
  };
  const openPool = (): Pool => {
    const pool: Pool = {
      socket: connect(socketPath),
      pending: new Map(),
      queue: [],
      expired: new Set(),
      input: Buffer.alloc(0),
      connected: false,
      connectTimer: undefined,
      connectTimeoutMs: defaultTimeout,
      blocked: false,
      blockedTimer: undefined,
      invalidating: false,
      closed: false,
    };
    pooled = pool;
    pool.connectTimer = setTimeout(
      () => failPool(pool, 'connection timed out'),
      defaultTimeout + RPC_GRACE_MS,
    );
    pool.socket.unref();
    pool.socket.once('connect', () => {
      clearTimeout(pool.connectTimer);
      pool.socket.unref();
      pool.connected = true;
      pool.connectTimeoutMs = undefined;
      pump(pool);
    });
    pool.socket.on('drain', () => {
      clearTimeout(pool.blockedTimer);
      pool.blockedTimer = undefined;
      pool.blocked = false;
      pump(pool);
    });
    pool.socket.on('data', (chunk: Buffer) => {
      if (pool.closed) return;
      pool.input = Buffer.concat([pool.input, chunk]);
      for (;;) {
        const end = pool.input.indexOf(0x0a);
        if (end < 0) {
          if (pool.invalidating) {
            failPool(pool, 'peer binding was invalidated');
            return;
          }
          if (pool.input.byteLength > maxResponseBytes) {
            failPool(pool, 'response exceeded the output budget');
          }
          return;
        }
        const encoded = pool.input.subarray(0, end).toString('utf8').trim();
        pool.input = pool.input.subarray(end + 1);
        try {
          if (Buffer.byteLength(encoded) > maxResponseBytes) {
            throw new Error('response exceeded the output budget'); // @sync-invariant none:input-shape oversized pooled responses are discarded before parsing
          }
          const value: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
          if (!isRecord(value) || typeof value['id'] !== 'string') {
            throw new Error('AgentMBX RPC returned an invalid correlation id'); // @sync-invariant none:input-shape invalid pooled correlation ids are refused before dispatch
          }
          const pending = pool.pending.get(value['id']);
          if (!pending) {
            if (pool.expired.delete(value['id'])) {
              parseResponse(encoded, value['id']);
              continue;
            }
            throw new Error('AgentMBX RPC returned an unknown correlation id'); // @sync-invariant none:input-shape unknown pooled correlation ids invalidate the connection without a CLEO mutation
          }
          const result = parseResponse(encoded, pending.id);
          if (!result.ok && result.code === 'E_RPC_PEER') pool.invalidating = true;
          finish(pool, pending, undefined, result);
        } catch (error) {
          failPool(pool, error instanceof Error ? error.message : String(error));
          return;
        }
      }
    });
    pool.socket.once('error', (error) =>
      failPool(pool, `transport failed: ${error.message}`, error),
    );
    pool.socket.once('end', () => failPool(pool, 'returned no response'));
    pool.socket.once('close', () => failPool(pool, 'closed before outstanding responses'));
    return pool;
  };
  const callPooled = async (
    input: MbxRpcCall,
    prepared: ReturnType<typeof prepare> = prepare(input),
  ): Promise<MbxRpcResult> => {
    const { deadline, id, line } = prepared;
    const pool = pooled ?? openPool();
    if (pool.queue.length >= 64) {
      throw new MbxRpcTransportError(`AgentMBX RPC ${input.verb} connection queue is full`, false); // @sync-invariant none:local-only unsent backpressure refusal cannot duplicate a write
    }
    return new Promise<MbxRpcResult>((resolve, reject) => {
      const pending: Pending = {
        input,
        id,
        line,
        deadline,
        requestSent: false,
        timer: undefined,
        resolve,
        reject,
      };
      if (!pool.connected && deadline < (pool.connectTimeoutMs ?? defaultTimeout)) {
        pool.connectTimeoutMs = deadline;
        clearTimeout(pool.connectTimer);
        pool.connectTimer = setTimeout(
          () => failPool(pool, 'connection timed out'),
          deadline + RPC_GRACE_MS,
        );
      }
      pool.queue.push(pending);
      pump(pool);
    });
  };

  const capabilities = (): Promise<MbxRpcCapabilities | null> => {
    cached ??= callOneShot({ verb: 'version', args: {} })
      .then((result) => {
        if (!result.ok) return null;
        const parsed = parseCapabilities(result.data);
        return parsed?.rpc.includes(1) ? parsed : null;
      })
      .catch(() => {
        cached = null;
        return null;
      });
    return cached;
  };
  const call = async (input: MbxRpcCall): Promise<MbxRpcResult> => {
    const prepared = prepare(input);
    const supported = await capabilities();
    return supported && supported.rpcRevision >= 1
      ? callPooled(input, prepared)
      : callOneShot(input, prepared);
  };
  const close = async (): Promise<void> => {
    if (pooled) failPool(pooled, 'client closed');
  };

  return { call, capabilities, close };
}
