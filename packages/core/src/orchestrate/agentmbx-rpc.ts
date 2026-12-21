import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** AgentMBX daemon verbs supported by MBXRPC1. */
export const MBX_RPC_VERBS = [
  'version',
  'send',
  'inbox',
  'status',
  'identity.list',
  'identity.claim',
  'identity.release',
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
}

/** Validated result of an MBXRPC1 call. */
export type MbxRpcResult = MbxRpcSuccess | MbxRpcFailure;

/** AgentMBX version and supported RPC verbs returned by the `version` verb. */
export interface MbxRpcCapabilities {
  /** Installed AgentMBX version. */
  agentmbx: string;
  /** Supported RPC protocol versions. */
  rpc: number[];
  /** Supported daemon verbs. */
  verbs: MbxRpcVerb[];
}

/** A configured MBXRPC1 client. */
export interface MbxRpcClient {
  /** Invoke one request on a new socket connection. */
  call(call: MbxRpcCall): Promise<MbxRpcResult>;
  /** Read and cache supported capabilities; unsupported or unreachable daemons return null. */
  capabilities(): Promise<MbxRpcCapabilities | null>;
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

function isOutcome(value: unknown): value is MbxRpcOutcome {
  return value === 'none' || value === 'unknown' || value === 'committed';
}

function parseCapabilities(data: unknown): MbxRpcCapabilities | null {
  if (!isRecord(data)) return null;
  const { agentmbx, rpc, verbs } = data;
  if (
    typeof agentmbx !== 'string' ||
    !Array.isArray(rpc) ||
    !rpc.every((version): version is number => Number.isSafeInteger(version)) ||
    !Array.isArray(verbs)
  ) {
    return null;
  }
  const supported = verbs.filter(
    (verb): verb is MbxRpcVerb =>
      typeof verb === 'string' && (MBX_RPC_VERBS as readonly string[]).includes(verb),
  );
  return { agentmbx, rpc, verbs: supported };
}

function parseResponse(encoded: string, id: string): MbxRpcResult {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('AgentMBX RPC returned invalid base64'); // @sync-invariant none:input-shape AgentMBX response validation does not mutate CLEO state
  }
  const value: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  if (!isRecord(value) || value['v'] !== 1 || value['id'] !== id) {
    throw new Error('AgentMBX RPC returned a version or correlation mismatch'); // @sync-invariant none:input-shape correlation validation does not mutate CLEO state
  }
  if (value['ok'] === true && 'data' in value) return { ok: true, data: value['data'] };
  if (value['ok'] === false && isRecord(value['error'])) {
    const error = value['error'];
    if (
      typeof error['code'] === 'string' &&
      typeof error['message'] === 'string' &&
      isOutcome(error['outcome'])
    ) {
      return {
        ok: false,
        code: error['code'],
        message: error['message'],
        outcome: error['outcome'],
        ...(typeof error['fix'] === 'string' ? { fix: error['fix'] } : {}),
      };
    }
  }
  throw new Error('AgentMBX RPC returned a malformed response'); // @sync-invariant none:input-shape malformed responses do not mutate CLEO state
}

/**
 * Create a client for the AgentMBX daemon's one-request-per-connection MBXRPC1 socket.
 *
 * @param options - Socket path, default deadline, and response budget.
 * @returns A client that validates responses and records whether transport failures may have sent a write.
 */
export function createMbxRpcClient(options: MbxRpcClientOptions = {}): MbxRpcClient {
  const socketPath =
    options.socketPath ??
    join(process.env['MBX_HOME'] || join(homedir(), '.local', 'share', 'agentmbx'), 'mcp.sock');
  const defaultTimeout = normalizeTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  let cached: Promise<MbxRpcCapabilities | null> | null = null;

  const call = async (input: MbxRpcCall): Promise<MbxRpcResult> => {
    const deadline = normalizeTimeout(input.timeoutMs ?? defaultTimeout);
    const id = randomUUID();
    const request = Buffer.from(
      JSON.stringify({
        v: 1,
        id,
        verb: input.verb,
        args: input.args,
        deadline_ms: deadline,
      }),
      'utf8',
    );
    const line = Buffer.from(`MBXRPC1 ${request.toString('base64')}\n`, 'utf8');
    if (line.byteLength > MAX_REQUEST_BYTES) {
      throw new Error('AgentMBX RPC request exceeds the 1 MiB protocol limit'); // @sync-invariant none:input-shape oversized requests are refused before socket writes
    }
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
      socket.once('error', (error) => finish(transportError('transport failed', error)));
      socket.once('end', () => {
        if (!settled) finish(transportError('returned no response')); // @sync-invariant none:local-only socket EOF handling does not mutate CLEO state
      });
      socket.once('close', () => {
        if (!settled) finish(transportError('closed before a complete response')); // @sync-invariant none:local-only socket close handling does not mutate CLEO state
      });
    });
  };

  const capabilities = (): Promise<MbxRpcCapabilities | null> => {
    cached ??= call({ verb: 'version', args: {} })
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

  return { call, capabilities };
}
