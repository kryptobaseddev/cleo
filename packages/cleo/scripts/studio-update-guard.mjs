import { statSync } from 'node:fs';

function missingFile(error) {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

function unavailable(res, error) {
  if (res.destroyed || res.writableEnded) return;
  // An interrupted response cannot be replaced with a new HTTP status.
  if (res.headersSent) return res.destroy();
  const missing = !error || missingFile(error);
  res.writeHead(missing ? 503 : 500, {
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8',
  });
  res.end(missing ? 'CLEO was updated, restart Studio' : 'Unable to read Studio file');
}

/** Retire the running adapter when npm replaces the bundle under it. */
export function guardStudio(handler, moduleUrl) {
  const file = new URL(moduleUrl);
  const initial = statSync(file);
  const origin = process.env.ORIGIN;
  const authority = origin && URL.canParse(origin) ? new URL(origin).host : undefined;
  const run = process.env.CLEO_STUDIO_RUN;
  // The replaced bundle may no longer have its hooks. Answer only the managed
  // launcher's exact probe at our bound address, without reading project data.
  function outdated(req, res) {
    if (run && authority && req.method === 'GET' && req.url === '/api/health' && req.headers.host === authority) {
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, run, state: 'outdated' }));
    }
    return unavailable(res);
  }
  return (req, res, next) => {
    let current;
    try {
      current = statSync(file);
    } catch (error) {
      if (missingFile(error)) return outdated(req, res);
      return unavailable(res, error);
    }
    if (
      current.dev !== initial.dev ||
      current.ino !== initial.ino ||
      current.mtimeMs !== initial.mtimeMs ||
      current.size !== initial.size
    ) return outdated(req, res);
    return handler(req, res, next);
  };
}

/** sirv caches file paths at startup. Delay success until this request opens the file. */
export function sendStudioFile(stream, res, code, headers) {
  stream.once('error', (error) => unavailable(res, error));
  res.once('close', () => stream.destroy());
  stream.once('open', () => {
    if (res.destroyed) return stream.destroy();
    res.writeHead(code, headers);
    stream.pipe(res);
  });
}
