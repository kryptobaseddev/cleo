/** @task T15480 */
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { callTool } from '@cleocode/runtime/gateway/mcp';
import { runCommand } from 'citty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adapterCommand } from '../../../cli/commands/adapter.js';
import { getFormatContext, setFormatContext } from '../../../cli/format-context.js';
import * as cli from '../../adapters/cli.js';
import { ToolsHandler } from '../tools.js';

describe('T15480 host capability reports', () => {
  const format = getFormatContext();
  afterEach(() => {
    setFormatContext(format);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps human rendering and the default CLI contract, forwarding explicit compact JSON only', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    const rawArgs = ['capabilities', 'orca'];
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    await runCommand(adapterCommand, { rawArgs: [...rawArgs] });
    await runCommand(adapterCommand, { rawArgs: [...rawArgs, '--compact'] });
    setFormatContext({ format: 'human', source: 'flag', quiet: false });
    await runCommand(adapterCommand, { rawArgs: [...rawArgs, '--compact'] });
    expect(dispatch.mock.calls.map((args) => args.slice(0, 4))).toEqual([
      ['query', 'tools', 'adapter.capabilities', { id: 'orca' }],
      ['query', 'tools', 'adapter.capabilities', { id: 'orca', compact: true }],
      ['query', 'tools', 'adapter.capabilities', { id: 'orca' }],
    ]);
  });

  it('dispatches local MCP through the real gateway and tools handler', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const gateway = createGatewayHandler({ handlers: new Map([['tools', new ToolsHandler()]]) });
    const read = async (params: Record<string, unknown>) => {
      const reply = await callTool(gateway, 'cleo_tools_adapter_capabilities', params);
      const envelope = JSON.parse(reply.content[0]!.text);
      expect(Boolean(reply.isError)).toBe(!envelope.success);
      return envelope;
    };

    const full = await read({ id: 'orca' });
    expect(full).toMatchObject({
      success: true,
      data: { report: { hostId: 'orca' }, text: expect.any(String) },
    });
    const compact = await read({ id: 'orca', compact: true });
    expect(compact.success).toBe(true);
    expect(compact.data).toEqual({ report: full.data.report });
    expect(await read({ id: 'unknown-host', compact: true })).toMatchObject({
      success: false,
      error: { code: 'E_NOT_FOUND' },
    });
    expect(await read({ id: 'orca', compact: 'false' })).toMatchObject({
      success: false,
      error: { code: 'E_INVALID_INPUT' },
    });
  });

  it('omits only duplicate display text and retains the entire negotiation report', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const handler = new ToolsHandler();
    const original = await handler.query('adapter.capabilities', { id: 'orca' });
    expect(original).toMatchObject({
      success: true,
      data: {
        report: { hostId: 'orca', capabilities: expect.any(Object) },
        text: expect.any(String),
      },
    });
    const compact = await handler.query('adapter.capabilities', { id: 'orca', compact: true });
    expect(compact.success).toBe(true);
    const { text, ...report } = original.data as { text: string; report: unknown };
    expect(text.length).toBeGreaterThan(0);
    expect(compact.data).toEqual(report);
    const explicit = await handler.query('adapter.capabilities', { id: 'orca', compact: false });
    expect(explicit.data).toEqual(original.data);
  });

  it.each([
    {},
    { id: ' ' },
    { id: 5 },
    { id: 'orca', compact: 'false' },
    { id: 'orca', compact: null },
  ])('rejects malformed input %j', async (params) => {
    expect(await new ToolsHandler().query('adapter.capabilities', params)).toMatchObject({
      success: false,
      error: { code: 'E_INVALID_INPUT' },
    });
  });

  it('retains unknown-host diagnostics in compact mode', async () => {
    const result = await new ToolsHandler().query('adapter.capabilities', {
      id: 'nonexistent-host',
      compact: true,
    });
    expect(result).toMatchObject({ success: false, error: { code: 'E_NOT_FOUND' } });
  });
});
