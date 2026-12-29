import { statSync } from 'node:fs';

function unavailable(res, error) {
  if (res.destroyed || res.writableEnded) return;
  // An interrupted response cannot be replaced with a new HTTP status.
  if (res.headersSent) return res.destroy();
  const missing = !error || error.code === 'ENOENT' || error.code === 'ENOTDIR';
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
  return (req, res, next) => {
    let current;
    try {
      current = statSync(file);
    } catch (error) {
      return unavailable(res, error);
    }
    if (
      current.dev !== initial.dev ||
      current.ino !== initial.ino ||
      current.mtimeMs !== initial.mtimeMs ||
      current.size !== initial.size
    ) return unavailable(res);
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
