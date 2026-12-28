/**
 * T16080: a graph projection that failed after `cleo docs update` is on the printed reply.
 *
 * @task T16080
 */
import { getNativeDb } from '@cleocode/core/store/sqlite';
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createTestDb,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { DocsHandler } from '../../../dispatch/domains/docs.js';
import { setFormatContext } from '../../format-context.js';
import { docsCommand } from '../docs.js';

let env: TestDbEnv;
let stdout: string[];

beforeEach(async () => {
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_PROJECT_ROOT', env.tempDir);
  vi.stubEnv('CLEO_ROOT', env.tempDir);
  vi.stubEnv('CLEO_IDENTITY_SEED', 'ab'.repeat(32));
  vi.stubEnv('CLEO_SESSION_GRADE', 'true');
  vi.stubEnv('CLEO_BRAIN_BYPASS_WRITER_THREAD', '1');
  resetCliDispatcher();
  setFormatContext({ format: 'json', source: 'flag', quiet: false });
  stdout = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  });
});

afterEach(async () => {
  resetCliDispatcher();
  setFormatContext({ format: 'json', source: 'default', quiet: false });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

it('a failed projection is a warning on a successful docs update reply', async () => {
  const added = await new DocsHandler().mutate('add', {
    ownerId: 'T100',
    content: '# Spec\n\none\n',
    slug: 'spec',
    type: 'note',
  });
  expect(added.success, JSON.stringify(added)).toBe(true);
  getNativeDb(env.tempDir)!.exec(`CREATE TRIGGER refuse_edges BEFORE INSERT ON brain_page_edges
    BEGIN SELECT RAISE(ABORT, 'edge fault'); END`);

  await runCommand(docsCommand, {
    rawArgs: ['update', 'spec', '--content', '# Spec\n\ntwo\n'],
  });

  const line =
    stdout
      .join('')
      .split('\n')
      .find((text) => text.startsWith('{')) ?? '{}';
  const reply = JSON.parse(line) as {
    success?: boolean;
    data?: { changed?: boolean };
    meta?: { warnings?: Array<{ code: string; message: string }> };
  };
  expect(reply.success).toBe(true);
  expect(reply.data?.changed).toBe(true);
  const warning = reply.meta?.warnings?.find((w) => w.code === 'W_DOC_GRAPH_PROJECTION_FAILED');
  expect(warning?.message).toContain('edge fault');
});
