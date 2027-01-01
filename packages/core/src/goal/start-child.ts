/** Process boundary for a goal-engine start: an unanswered rehearsal has no fixed deadline. */
import { type SpawnOptions, spawn } from 'node:child_process';

const STDOUT_MAX = 64 * 1024;
const STDERR_MAX = 8 * 1024;
const TIMING = { sayEveryMs: 10_000, exitGraceMs: 2_000, stopGraceMs: 5_000 };

type Answer = { readonly ok: boolean };

/** A single stdout line, terminated by LF/CRLF or by the natural end of the stream. */
export function oneGoalLine(stdout: string): string | null {
  const line = stdout.endsWith('\n') ? stdout.slice(0, -1).replace(/\r$/, '') : stdout;
  return !line || /[\r\n]/.test(line) ? null : line;
}

/** Before exit, only a terminated line can be a complete answer. */
export function completeGoalAnswer(
  stdout: string,
  validate: (line: string) => Answer | null,
): Answer | null {
  if (!stdout.endsWith('\n')) return null;
  const line = oneGoalLine(stdout);
  return line === null ? null : validate(line);
}

export interface EngineStart {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly spawnCode: string | null;
  /** Only a natural, un-interrupted process exit can authorize a second start. */
  readonly canRetryUsage: boolean;
}

interface EngineStartOptions {
  readonly bin: string;
  readonly args: readonly string[];
  readonly slug: string;
  readonly spawnOptions: SpawnOptions;
  readonly validateAnswer: (line: string) => Answer | null;
  /** Existing best-effort stop helper, called only for this child's interrupt grace. */
  readonly stopDescendants: (pid: number) => void;
  readonly timing?: Partial<typeof TIMING>;
  readonly say?: (message: string) => void;
}

/**
 * Wait for the validated answer (including long rehearsals), then for a bounded exit.
 * Do not infer success from an arbitrary signal, and do not retry a killed engine.
 */
export function awaitEngineStart(opts: EngineStartOptions): Promise<EngineStart> {
  const timing = { ...TIMING, ...opts.timing };
  return new Promise((resolve) => {
    const child = spawn(opts.bin, opts.args, {
      ...opts.spawnOptions,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let stderrTruncated = false;
    let outputError: string | null = null;
    let spawnError: string | null = null;
    let interrupted = false;
    let graceKillSent = false;
    let answered: NodeJS.Timeout | undefined;
    let stopTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let saying: NodeJS.Timeout | undefined;
    const begun = Date.now();
    const say = opts.say ?? ((message: string) => process.stderr.write(message));
    const running = () =>
      child.pid !== undefined && child.exitCode === null && child.signalCode === null;
    const answer = () =>
      outputError === null ? completeGoalAnswer(stdout, opts.validateAnswer) : null;
    const quiet = () => {
      clearInterval(saying);
      saying = undefined;
    };
    const progress = () => {
      if (saying !== undefined || interrupted || !running()) return;
      saying = setInterval(() => {
        const seconds = Math.round((Date.now() - begun) / 1000);
        say(
          `cleo waits for the goal engine to start ${opts.slug} (${seconds} s). It may be rehearsing the checks of the goal. Ctrl-C ends it.\n`,
        );
      }, timing.sayEveryMs);
    };
    const clearAnswer = () => {
      clearTimeout(answered);
      answered = undefined;
    };
    const updateAnswer = () => {
      if (interrupted || graceKillSent || !running()) return;
      if (!answer()) {
        clearAnswer();
        progress();
        return;
      }
      quiet();
      answered ??= setTimeout(() => {
        answered = undefined;
        // More output can invalidate a previously valid receipt. Recheck before signaling.
        if (interrupted || !running() || !answer()) {
          progress();
          return;
        }
        // Only this direct child, and only a verified completed answer. Descendants
        // such as a detached hint may finish, as before; no claim of group cleanup.
        graceKillSent = child.kill('SIGKILL');
        if (!graceKillSent) progress();
      }, timing.exitGraceMs);
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    const stops = signals.map((signal) => {
      const stop = () => {
        interrupted = true;
        clearAnswer();
        quiet();
        if (running()) child.kill(signal);
        stopTimer ??= setTimeout(() => {
          if (running() && child.pid !== undefined) {
            opts.stopDescendants(child.pid);
            child.kill('SIGKILL');
          }
        }, timing.stopGraceMs);
      };
      process.on(signal, stop);
      return () => process.off(signal, stop);
    });
    child.stdout?.setEncoding('utf8').on('data', (text: string) => {
      if (outputError === null) {
        if (Buffer.byteLength(stdout) + Buffer.byteLength(text) > STDOUT_MAX) {
          // Never parse a shortened transcript as a receipt. Keep waiting for exit
          // or operator interruption; an unanswered rehearsal has no deadline.
          outputError = 'E_GOAL_RUNTIME_OUTPUT_LIMIT';
          stdout = '';
        } else {
          stdout += text;
        }
      }
      updateAnswer();
    });
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      const bytes = Buffer.from(stderr + text);
      if (bytes.length > STDERR_MAX) {
        stderrTruncated = true;
        stderr = bytes
          .subarray(-STDERR_MAX)
          .toString()
          .replace(/^\uFFFD+/, '');
      } else {
        stderr = bytes.toString();
      }
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      spawnError = error.code ?? error.name;
    });
    child.on('exit', () => {
      quiet();
      clearAnswer();
      clearTimeout(stopTimer);
      // An inherited pipe must not keep us waiting indefinitely after the engine
      // exits. If stdout is still open, its transcript is incomplete, not evidence.
      drainTimer = setTimeout(() => {
        if (child.stdout && !child.stdout.readableEnded) {
          outputError ??= 'E_GOAL_RUNTIME_OUTPUT_INCOMPLETE';
          stdout = '';
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, timing.exitGraceMs);
    });
    child.on('close', (code, signal) => {
      quiet();
      clearAnswer();
      clearTimeout(stopTimer);
      clearTimeout(drainTimer);
      for (const off of stops) off();
      const complete = answer();
      const spawnCode = spawnError ?? outputError;
      // A real exit code stays real. Only synthesize it for our own post-answer
      // SIGKILL, never an operator signal or an externally signaled child.
      const status =
        spawnCode !== null
          ? null
          : (code ??
            (graceKillSent && !interrupted && signal === 'SIGKILL' && complete
              ? complete.ok
                ? 0
                : 1
              : null));
      resolve({
        status,
        stdout,
        stderr: stderrTruncated ? `[truncated to the last ${STDERR_MAX} bytes]\n${stderr}` : stderr,
        spawnCode,
        canRetryUsage: spawnCode === null && code !== null && !interrupted && !graceKillSent,
      });
    });
    progress();
  });
}
