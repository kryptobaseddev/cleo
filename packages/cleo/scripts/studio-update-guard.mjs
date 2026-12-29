import { statSync } from 'node:fs';

function updated(res) {
  if (res.destroyed || res.writableEnded) return;
  // Mid-response failures cannot replace the status or leave a cacheable partial response.
  if (res.headersSent) return res.destroy();
  res.writeHead(503, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('CLEO was updated, restart Studio');
}

/** Retire the entire running adapter when npm replaces the bundle under it. */
export function guardStudio(handler, url) {
  const initial = statSync(url);
  return (req, res, next) => {
    let current;
    try {
      current = statSync(url);
    } catch {
      return updated(res);
    }
    if (current.dev !== initial.dev || current.ino !== initial.ino ||
        current.mtimeMs !== initial.mtimeMs || current.size !== initial.size) return updated(res);
    return handler(req, res, next);
  };
}

/** sirv caches file paths at startup. Delay success until this request opens the file. */
export function sendStudioFile(stream, res, code, headers) {
  stream.once('error', () => updated(res));
  res.once('close', () => stream.destroy());
  stream.once('open', () => {
    if (res.destroyed) return stream.destroy();
    res.writeHead(code, headers);
    stream.pipe(res);
  });
}
