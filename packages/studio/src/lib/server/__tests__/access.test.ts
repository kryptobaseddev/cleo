/**
 * Only the user who started Studio may use it (T16144).
 *
 * @task T16144
 */

import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createStudioLoginUrl,
  isStudioSession,
  studioKeyPath,
} from '@cleocode/core/gateway-client/studio-login';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const environment = vi.hoisted(() => ({ dev: false }));
vi.mock('$app/environment', () => environment);
const resolveDefaultProjectContext = vi.hoisted(() => vi.fn(() => ({ projectId: 'p' })));
vi.mock('$lib/server/project-context.js', () => ({
  PROJECT_COOKIE: 'cleo_project_id',
  getActiveProjectId: () => null,
  resolveProjectContext: () => null,
  resolveDefaultProjectContext,
}));

import { handle } from '../../../hooks.server.js';

const ORIGIN = 'http://127.0.0.1:3456';
type Event = Parameters<typeof handle>[0]['event'];
const resolve = vi.fn(async () => new Response('route'));
let home: string;

/** Sends one request through the hooks, as a browser with `cookie` would. */
async function send(
  path: string,
  { host = '127.0.0.1:3456', method = 'GET', cookie = '', origin = '', sub = false } = {},
): Promise<Response> {
  const headers = new Headers({ host });
  if (origin !== '') headers.set('origin', origin);
  const url = new URL(path, ORIGIN);
  const jar = new Map(cookie === '' ? [] : [cookie.split('=', 2) as [string, string]]);
  return handle({
    event: {
      cookies: { get: (name: string) => jar.get(name), set: () => undefined },
      isSubRequest: sub,
      locals: {},
      request: new Request(url, { method, headers }),
      url,
    } as unknown as Event,
    resolve,
  });
}

const loginPath = (): string => createStudioLoginUrl(ORIGIN).slice(ORIGIN.length);
const signIn = async (): Promise<string> =>
  ((await send(loginPath())).headers.get('set-cookie') ?? '').split(';')[0] ?? '';

describe.skipIf(process.platform === 'win32')('access to Studio (T16144)', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cleo-studio-access-'));
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('ORIGIN', ORIGIN);
    environment.dev = false;
    resolve.mockClear();
    resolveDefaultProjectContext.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('refuses a browser that is not signed in before the project or a route is touched', async () => {
    for (const cookie of ['', 'cleo_studio=', 'cleo_studio=guess'])
      for (const method of ['GET', 'HEAD', 'POST', 'DELETE']) {
        const api = await send('/api/tasks', { cookie, method, origin: ORIGIN });
        expect(api.status).toBe(401);
        expect(await api.json()).toMatchObject({
          success: false,
          error: { code: 'E_UNAUTHENTICATED' },
        });
        const page = await send('/tasks', { cookie, method });
        expect(page.status).toBe(401);
        expect(await page.text()).toContain('Run: cleo web open');
      }
    expect(resolve).not.toHaveBeenCalled();
    expect(resolveDefaultProjectContext).not.toHaveBeenCalled();
  });

  it('gives a cookie for a login key, once, on a page and not a redirect', async () => {
    const path = loginPath();
    const first = await send(path);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain('url=/"');
    const [cookie, ...attributes] = (first.headers.get('set-cookie') ?? '').split('; ');
    expect(attributes).toEqual(['HttpOnly', 'SameSite=Strict', 'Path=/']);

    const again = await send(path);
    expect(again.status).toBe(401);
    expect(again.headers.get('set-cookie')).toBeNull();

    expect(await (await send('/tasks', { cookie })).text()).toBe('route');
    const write = { cookie, method: 'POST', origin: ORIGIN };
    expect((await send('/api/tasks', write)).status).toBe(200);
    // The check on where a write comes from still applies.
    expect((await send('/api/tasks', { ...write, origin: 'http://evil.example' })).status).toBe(
      403,
    );
  });

  it('refuses a login key that is old, forged, or signed with another secret', async () => {
    const forged = loginPath().replace(/.$/, (last) => (last === 'A' ? 'E' : 'A'));
    expect((await send(forged)).status).toBe(401);
    expect((await send('/login')).status).toBe(401);
    expect((await send(loginPath(), { method: 'POST' })).status).toBe(401);

    const old = loginPath();
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ['Date'] });
    expect((await send(old)).status).toBe(401);
    vi.useRealTimers();

    const before = loginPath();
    rmSync(studioKeyPath());
    expect((await send(before)).status).toBe(401);
    createStudioLoginUrl(ORIGIN);
    expect((await send(before)).status).toBe(401);
  });

  it('signs every browser out when studio.key is gone or readable by others', async () => {
    const cookie = await signIn();
    expect((await send('/tasks', { cookie })).status).toBe(200);
    chmodSync(studioKeyPath(), 0o644);
    expect((await send('/tasks', { cookie })).status).toBe(401);
    rmSync(studioKeyPath());
    expect((await send('/tasks', { cookie })).status).toBe(401);
  });

  it('ends a session after 12 hours, and with the Studio process that gave it', async () => {
    const cookie = await signIn();
    const start = Date.now();
    vi.useFakeTimers({ now: start + 11 * 3_600_000, toFake: ['Date'] });
    expect((await send('/tasks', { cookie })).status).toBe(200);
    vi.setSystemTime(start + 12 * 3_600_000 + 60_000);
    expect((await send('/tasks', { cookie })).status).toBe(401);
    vi.useRealTimers();
    // The time in the cookie is signed.
    expect(
      (await send('/tasks', { cookie: cookie.replace(/\.\d+\./, `.${start + 1}.`) })).status,
    ).toBe(401);

    vi.resetModules();
    const restarted = await import('@cleocode/core/gateway-client/studio-login');
    expect(isStudioSession(cookie.split('=')[1])).toBe(true);
    expect(restarted.isStudioSession(cookie.split('=')[1])).toBe(false);
  });

  it('forbids every page to frame Studio, next to a policy that a route sets', async () => {
    const cookie = await signIn();
    const none = "frame-ancestors 'none'";
    for (const answer of [
      await send('/tasks', { cookie }),
      await send('/tasks'),
      await send('/tasks', { host: 'evil.example' }),
      await send(loginPath()),
    ])
      expect(answer.headers.get('content-security-policy')).toBe(none);
    resolve.mockResolvedValueOnce(
      new Response('', { headers: { 'Content-Security-Policy': "default-src 'self'" } }),
    );
    expect((await send('/tasks', { cookie })).headers.get('content-security-policy')).toBe(
      `default-src 'self', ${none}`,
    );
  });

  it('answers the health probe of the launcher with nothing but which start it is', async () => {
    vi.stubEnv('CLEO_STUDIO_RUN', 'this-run');
    const probe = await send('/api/health');
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ ok: true, run: 'this-run' });
    expect(resolve).not.toHaveBeenCalled();
    expect(await (await send('/api/health', { cookie: await signIn() })).text()).toBe('route');
  });

  it('refuses every other host before it looks at the cookie, also in dev', async () => {
    const cookie = await signIn();
    for (const dev of [false, true]) {
      environment.dev = dev;
      for (const host of ['evil.example', 'evil.example:3456', '', 'localhost.evil.example:3456'])
        for (const method of ['GET', 'HEAD', 'POST'])
          for (const path of ['/tasks', '/api/health', loginPath()])
            expect((await send(path, { cookie, host, method })).status, `${host} ${path}`).toBe(
              403,
            );
    }
    environment.dev = false;
    for (const host of ['127.0.0.1', '127.0.0.1:1', '[::1]:3456'])
      expect((await send('/tasks', { cookie, host })).status, host).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('sends localhost to the one address, for GET only', async () => {
    const moved = await send('/tasks?view=graph', { host: 'localhost:3456' });
    expect(moved.status).toBe(307);
    expect(moved.headers.get('location')).toBe(`${ORIGIN}/tasks?view=graph`);
    expect((await send('/tasks', { host: 'localhost:3456', method: 'POST' })).status).toBe(403);
    expect((await send('/tasks', { host: 'localhost:1' })).status).toBe(403);
  });

  it('refuses everything when it was started without ORIGIN', async () => {
    const cookie = await signIn();
    vi.stubEnv('ORIGIN', undefined);
    expect((await send('/tasks', { cookie })).status).toBe(403);
  });

  it('needs no login under vite dev, and lets a page load its own API', async () => {
    expect((await send('/api/tasks', { sub: true, host: '' })).status).toBe(200);
    environment.dev = true;
    expect((await send('/tasks', { host: 'localhost:5173' })).status).toBe(200);
  });
});
