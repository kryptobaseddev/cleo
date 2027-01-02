/**
 * Only the terminal may name a file outside the project. The path rules have their own tests in core
 * (remote-paths.test.ts); this one proves that the dispatcher applies them to every other source.
 *
 * @task T16144
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { GATEWAY_SOURCES } from '../../types.js';
import { createSanitizer } from '../sanitizer.js';

describe('createSanitizer', () => {
  let base: string;
  let root: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-sanitizer-')));
    root = join(base, 'project');
    mkdirSync(root);
    writeFileSync(join(base, 'outside.md'), 'x');
    writeFileSync(join(root, 'inside.md'), 'x');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  async function send(
    source: DispatchRequest['source'],
    file: string,
    params: Record<string, unknown> = { file, allowExternal: true },
  ) {
    const request: DispatchRequest = {
      gateway: 'mutate',
      domain: 'docs',
      operation: 'add',
      params,
      source,
      requestId: 'req-1',
    };
    const next = vi.fn(
      async (): Promise<DispatchResponse> => ({
        meta: {
          gateway: 'mutate',
          domain: 'docs',
          operation: 'add',
          timestamp: '2026-12-28T00:00:00.000Z',
          duration_ms: 1,
          source,
          requestId: 'req-1',
        },
        success: true,
      }),
    );
    const response = await createSanitizer(() => root)(request, next);
    return { response, next, file: request.params?.file };
  }

  const remote = GATEWAY_SOURCES.filter((source) => source !== 'cli');

  it('knows sources other than the terminal', () => {
    expect(remote).toEqual(expect.arrayContaining(['http', 'rpc', 'mcp']));
  });

  it.each(remote)('keeps a caller over %s inside the project', async (source) => {
    for (const file of ['../outside.md', join(base, 'outside.md')]) {
      const refused = await send(source, file);
      expect(refused.response.success, file).toBe(false);
      expect(refused.response.error?.code, file).toBe('E_VALIDATION_FAILED');
      expect(refused.next, file).not.toHaveBeenCalled();
    }
    const taken = await send(source, 'inside.md');
    expect(taken.next).toHaveBeenCalledOnce();
    expect(taken.file).toBe(join(root, 'inside.md'));
  });

  it.each(remote)('reads the files in the evidence of a caller over %s', async (source) => {
    const refused = await send(source, '', { evidence: 'note:done;test-run:../outside.md' });
    expect(refused.response.success).toBe(false);
    expect(refused.response.error?.message).toMatch(/outside project root/);
    expect(refused.next).not.toHaveBeenCalled();
    const taken = await send(source, '', { evidence: 'test-run:inside.md' });
    expect(taken.next).toHaveBeenCalledOnce();
  });

  it('lets the terminal name a file anywhere', async () => {
    const { response, next } = await send('cli', join(base, 'outside.md'));
    expect(response.success).toBe(true);
    expect(next).toHaveBeenCalledOnce();
  });
});
