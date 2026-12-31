/** Real subprocesses, fake goal answers: T16778 AC4 only. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { awaitEngineStart, completeGoalAnswer, oneGoalLine } from '../start-child.js';

const receipt = { ok: true, slug: 'fixture', lock: 'expected', harness: 'codex' };
const usage = { ok: false, code: 'E_USAGE', reason: 'unknown flags' };
const reply = (data: unknown) =>
  `process.stdout.write(${JSON.stringify(`${JSON.stringify(data)}\n`)});`;
const validate = (line: string) => {
  try {
    const body = JSON.parse(line);
    if (
      body?.ok === true &&
      body.slug === receipt.slug &&
      body.lock === receipt.lock &&
      body.harness === receipt.harness
    )
      return { ok: true };
    if (body?.ok === false && body.code === usage.code && body.reason === usage.reason)
      return { ok: false };
    return null;
  } catch {
    return null;
  }
};
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function run(script: string) {
  const messages: string[] = [];
  const stopped: number[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'goal-start-child-'));
  dirs.push(dir);
  const trace = join(dir, 'launches');
  // The subprocess itself has a fixture-only upper bound, even if the tested
  // helper regresses. This is not the production rehearsal deadline.
  const code = `require('node:fs').appendFileSync(${JSON.stringify(trace)},'launch\\n'); setTimeout(()=>process.exit(77),3000); ${script}`;
  const start = Date.now();
  const promise = awaitEngineStart({
    bin: process.execPath,
    args: ['-e', code],
    slug: 'fixture',
    spawnOptions: { cwd: dir },
    validateAnswer: validate,
    stopDescendants: (pid) => stopped.push(pid),
    timing: { sayEveryMs: 40, exitGraceMs: 100, stopGraceMs: 150 },
    say: (line) => messages.push(line),
  });
  return { promise, messages, stopped, trace, elapsed: () => Date.now() - start };
}
const naturalExit = (ms = 300, code = 0) => `setTimeout(()=>process.exit(${code}),${ms});`;

describe('single complete correlated engine answer and owned exit grace', () => {
  it('requires exactly one terminated line before arming grace', () => {
    const line = JSON.stringify(receipt);
    expect(completeGoalAnswer(`${line}\n`, validate)).toEqual({ ok: true });
    expect(completeGoalAnswer(`${line}\r\n`, validate)).toEqual({ ok: true });
    for (const text of [
      line,
      `${line}\n\n`,
      `\n${line}\n`,
      `${JSON.stringify(receipt, null, 2)}\n`,
      `${line}\n${line}\n`,
      '{"ok":true}\n',
    ]) {
      expect(completeGoalAnswer(text, validate)).toBeNull();
    }
    expect(oneGoalLine(line)).toBe(line); // normal EOF may terminate a line
    expect(oneGoalLine(`${line}\n\n`)).toBeNull();
  });

  it('ends its own unresponsive child after a valid receipt, preserving one launch', async () => {
    const f = run(`process.on('SIGTERM',()=>{}); ${reply(receipt)} setInterval(()=>{},1000);`);
    const result = await f.promise;
    expect(result).toMatchObject({ status: 0, canRetryUsage: false, spawnCode: null });
    expect(f.elapsed()).toBeLessThan(2000);
    expect(readFileSync(f.trace, 'utf8')).toBe('launch\n');
    expect(f.stopped).toEqual([]);
    expect(completeGoalAnswer(result.stdout, validate)).toEqual({ ok: true });
  });

  it.each([
    { name: 'wrong slug', data: { ...receipt, slug: 'other' } },
    { name: 'wrong lock', data: { ...receipt, lock: 'wrong' } },
    { name: 'wrong harness', data: { ...receipt, harness: 'claude' } },
    { name: 'shape only', data: { ok: true } },
  ])('does not arm exit grace for $name, even though it is JSON', async ({ data }) => {
    const f = run(`${reply(data)} ${naturalExit(300, 9)}`);
    const result = await f.promise;
    expect(result.status).toBe(9);
    expect(f.messages.length).toBeGreaterThan(0);
    expect(completeGoalAnswer(result.stdout, validate)).toBeNull();
    expect(readFileSync(f.trace, 'utf8')).toBe('launch\n');
  });

  it.each([
    '{not json}\n',
    JSON.stringify(receipt, null, 2) + '\n',
    JSON.stringify(receipt),
  ])('does not arm exit grace for malformed, multiline or unterminated output', async (text) => {
    const f = run(`process.stdout.write(${JSON.stringify(text)}); ${naturalExit(300, 9)}`);
    const result = await f.promise;
    expect(result.status).toBe(9);
    expect(f.messages.length).toBeGreaterThan(0);
    expect(completeGoalAnswer(result.stdout, validate)).toBeNull();
  });

  it('cancels the receipt timer if a second line arrives during grace', async () => {
    const f = run(
      `${reply(receipt)} setTimeout(()=>{${reply(receipt)}},25); ${naturalExit(300, 9)}`,
    );
    const result = await f.promise;
    expect(result.status).toBe(9);
    expect(completeGoalAnswer(result.stdout, validate)).toBeNull();
    expect(f.messages.length).toBeGreaterThan(0);
  });

  it('does not infer success from a child externally signaled after printing a valid receipt', async () => {
    const f = run(`${reply(receipt)} setTimeout(()=>process.kill(process.pid,'SIGKILL'),25);`);
    expect(await f.promise).toMatchObject({ status: null, canRetryUsage: false });
    expect(readFileSync(f.trace, 'utf8')).toBe('launch\n');
  });

  it('never authorizes a second launch from a force-ended E_USAGE receipt', async () => {
    const f = run(`${reply(usage)} setInterval(()=>{},1000);`);
    expect(await f.promise).toMatchObject({ status: 1, canRetryUsage: false });
    const normal = run(`${reply(usage)} process.exitCode=2; ${naturalExit(40, 2)}`);
    expect(await normal.promise).toMatchObject({ status: 2, canRetryUsage: true });
  });

  it('preserves wait/progress for a rehearsal longer than exit grace', async () => {
    const f = run(`setTimeout(()=>{${reply(receipt)} process.exit(0)},300);`);
    expect(await f.promise).toMatchObject({ status: 0, canRetryUsage: true });
    expect(f.messages.length).toBeGreaterThan(1);
    expect(f.messages[0]).toContain('It may be rehearsing');
  });

  it('reports stdout overflow unknown and retains only marked stderr tail', async () => {
    const f = run(
      `process.stdout.write('x'.repeat(70*1024)); process.stderr.write('y'.repeat(20*1024)+'TAIL'); ${reply(receipt)} ${naturalExit(300)}`,
    );
    const result = await f.promise;
    expect(result).toMatchObject({
      status: null,
      canRetryUsage: false,
      stdout: '',
      spawnCode: 'E_GOAL_RUNTIME_OUTPUT_LIMIT',
    });
    expect(result.stderr).toContain('[truncated to the last 8192 bytes]');
    expect(result.stderr.endsWith('TAIL')).toBe(true);
    expect(Buffer.byteLength(result.stderr)).toBeLessThan(8300);
    expect(f.messages.length).toBeGreaterThan(0);
  });

  it('does not retry an interrupted engine even when it exits naturally with E_USAGE', async () => {
    const f = run(
      `process.on('SIGINT',()=>{${reply(usage)} process.exit(2)}); setInterval(()=>{},1000);`,
    );
    // Emit only the local handler in the fixture, not a terminal signal to the runner.
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    process.emit('SIGINT');
    expect(await f.promise).toMatchObject({ status: 2, canRetryUsage: false });
    expect(readFileSync(f.trace, 'utf8')).toBe('launch\n');
  });
});
