/**
 * `cleo docs fetch <ref> --content` (T14872): a slug `docs list` shows from
 * the blob store only prints its body, and a miss refuses with the nearest
 * slugs and a fix that keeps `--content`.
 *
 * Seeds the vitest fork's sandbox store (its pinned project root).
 *
 * @task T14872
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const cliErrorMock = vi.fn();
vi.mock('../../renderers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../renderers/index.js')>()),
  cliError: (...a: unknown[]) => cliErrorMock(...a),
}));

const { docsCommand } = await import('../docs.js');

const MANIFEST_SLUG = 'SPEC-CLI-T14872-manifest-only-doc';
const MANIFEST_BODY = '# Manifest-only doc\n\ncli content body.\n';

type RunFn = (ctx: { args: Record<string, unknown>; rawArgs: string[] }) => Promise<void>;

function fetchRun(): RunFn {
  const subs = docsCommand.subCommands as Record<string, { run?: RunFn }>;
  const run = subs['fetch']?.run;
  if (!run) throw new Error('docs fetch has no run function');
  return run;
}

beforeAll(async () => {
  const { CleoBlobStore, createAttachmentStore, getProjectRoot } = await import(
    '@cleocode/core/internal'
  );
  const root = getProjectRoot();
  const body = '# Payments runbook\n';
  await createAttachmentStore().put(
    Buffer.from(body, 'utf-8'),
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: body.length },
    'task',
    'T901',
    'cli-fetch-content-test',
    root,
    { slug: 'payments-runbook-t14872', type: 'note' },
  );
  const blobs = new CleoBlobStore({ projectRoot: root });
  await blobs.open();
  try {
    await blobs.attach(
      'T901',
      `${MANIFEST_SLUG}.md`,
      new TextEncoder().encode(MANIFEST_BODY),
      'text/markdown',
    );
  } finally {
    await blobs.close();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  cliErrorMock.mockReset();
});

describe('docs fetch --content resolves every listed slug (T14872)', () => {
  it('prints the body of a manifest-only doc by its listed slug', async () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    await fetchRun()({ args: { 'attachment-ref': MANIFEST_SLUG, content: true }, rawArgs: [] });
    expect(cliErrorMock).not.toHaveBeenCalled();
    expect(writes.join('')).toContain('cli content body.');
  });

  it('a miss names the nearest slugs and keeps --content in the fix', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
      throw new Error(`exit ${String(code)}`);
    });
    await expect(
      fetchRun()({ args: { 'attachment-ref': 'payments-runbook', content: true }, rawArgs: [] }),
    ).rejects.toThrow('exit');
    expect(cliErrorMock).toHaveBeenCalledTimes(1);
    const [message, , details] = cliErrorMock.mock.calls[0] as [
      string,
      number,
      { name: string; fix: string; details: { candidates: string[] } },
    ];
    expect(message).toContain('payments-runbook-t14872');
    expect(details.name).toBe('E_NOT_FOUND');
    expect(details.fix).toBe('cleo docs fetch payments-runbook-t14872 --content');
    expect(details.details.candidates[0]).toBe('payments-runbook-t14872');
  });
});
