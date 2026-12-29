import { afterEach, expect, it, vi } from 'vitest';
import { GET } from '../subscribe/+server.js';

const { open, close } = vi.hoisted(() => {
  const close = vi.fn();
  return { close, open: vi.fn(() => ({ changes: () => [], close })) };
});
vi.mock('../_dispatch.js', () => ({ resolveGatewayBaseUrl: () => 'http://gateway' }));
vi.mock('@cleocode/core/store/project-events', () => ({
  createProjectEvents: () => ({
    projectId: 'local',
    open,
    matchesProject: (id: string) => ['legacy', 'local'].includes(id),
  }),
}));
vi.mock('$lib/server/cleo-home.js', () => ({
  withStudioProjectScope: (_path: string, fn: () => unknown) => fn(),
}));

const subscribe = (request: Request, projectId = 'local') =>
  GET({
    locals: { projectCtx: { projectId, projectPath: '/fixture' } },
    url: new URL(request.url),
    request,
  } as Parameters<typeof GET>[0]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('T15007 keeps project and root on fallback and closes the local cursor', async () => {
  const fetch = vi.fn(async () => new Response('wrong project', { status: 400 }));
  vi.stubGlobal('fetch', fetch);
  const request = new Request('http://studio/api/tasks/subscribe?root=SG-1');
  expect((await subscribe(request, 'unrelated')).status).toBe(409);
  expect(fetch).not.toHaveBeenCalled();
  const response = await subscribe(request, 'legacy');
  expect(fetch).toHaveBeenCalledWith(
    'http://gateway/v1/tasks/subscribe?projectId=local&root=SG-1',
    expect.anything(),
  );
  expect(open).toHaveBeenCalledWith('tasks', 'SG-1', undefined);
  await response.body?.cancel();
  expect(close).toHaveBeenCalledOnce();
});

it('T15007 client abort reaches the proxy after it has connected', async () => {
  const controller = new AbortController();
  let signal: AbortSignal | undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { signal: AbortSignal }) => {
      signal = init.signal;
      return new Response('ok', { headers: { 'content-type': 'text/event-stream' } });
    }),
  );
  const result = await subscribe(
    new Request('http://studio/api/tasks/subscribe', { signal: controller.signal }),
  );
  expect(open).not.toHaveBeenCalled();
  expect(await result.text()).toBe('ok');
  controller.abort();
  expect(signal?.aborted).toBe(true);
});
