import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFormatContext } from '../../format-context.js';
import { cliOutput } from '../index.js';

function capture(stream: NodeJS.WriteStream, run: () => void): string {
  let out = '';
  const spy = vi.spyOn(stream, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return out;
}

afterEach(() => {
  setFormatContext({ format: 'json', source: 'default', quiet: false });
  vi.restoreAllMocks();
});

describe('adapter capability human output', () => {
  it('prints the formatted negotiation instead of nested object shorthand', () => {
    setFormatContext({ format: 'human', source: 'flag', quiet: false });
    const text = 'Host opencode (version unverified)\ntasks: degraded (contract 1)';
    const stdout = capture(process.stdout, () => {
      cliOutput(
        { report: { hostId: 'opencode' }, text },
        { command: 'adapter', operation: 'tools.adapter.capabilities' },
      );
    });
    expect(stdout).toContain(text);
    expect(stdout).not.toContain('[object Object]');
  });

  it('keeps existing adapter subcommands readable when no formatted text is present', () => {
    setFormatContext({ format: 'human', source: 'flag', quiet: false });
    const stdout = capture(process.stdout, () => {
      cliOutput(
        { adapters: [{ id: 'opencode', name: 'OpenCode' }] },
        { command: 'adapter', operation: 'tools.adapter.list' },
      );
    });
    expect(stdout).not.toBe('');
    expect(stdout).toContain('opencode');
  });
});
