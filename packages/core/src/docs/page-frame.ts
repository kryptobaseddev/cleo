/**
 * Optional bundles start with an inert manifest, followed by the original HTML.
 * Example: <!--cleo-assets-v1 {"rows.json":"data:application/json;base64,W10="}-->
 * Entries are relative names. Nothing here reads files or requests network URLs.
 */
function unpack(source: string) {
  const start = '<!--cleo-assets-v1 ';
  if (!source.startsWith(start)) return { body: source, bridge: '' };
  const end = source.indexOf('-->', start.length);
  const invalid = { body: '<p>Invalid Cleo Page assets.</p>', bridge: '' };
  if (end < 0 || end > 16 * 1024 * 1024) return invalid;
  const files = new Map<string, string>();
  try {
    const parsed = JSON.parse(source.slice(start.length, end));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalid;
    for (const [name, value] of Object.entries(parsed)) {
      if (
        files.size >= 1024 ||
        name.length > 512 ||
        !/^[\w-][\w./-]*$/.test(name) ||
        name.split('/').some((part) => !part || part === '..' || part === '.') ||
        typeof value !== 'string' ||
        !/^data:(?:image\/(?:png|jpeg|gif|webp|avif)|text\/(?:css|javascript|plain|csv)|application\/(?:json|javascript)|font\/woff2?);base64,[A-Za-z0-9+/]*={0,2}$/.test(
          value,
        )
      )
        return invalid;
      files.set(name, value);
    }
  } catch {
    return invalid;
  }
  // A small manifest can reference the same large file thousands of times.
  let remaining = 32 * 1024 * 1024;
  const body = source
    .slice(end + 3)
    .replace(
      /\b(src|href|poster)\s*=\s*(["'])(?:\.\/)?([\w./-]+)\2/gi,
      (raw: string, attribute: string, quote: string, name: string) => {
        const file = files.get(name);
        if (file) remaining -= file.length;
        if (remaining < 0) return raw;
        return file ? attribute + '=' + quote + file + quote : raw;
      },
    );
  if (remaining < 0) return invalid;
  // The script runs only inside an opted-in opaque frame. Even a miss cannot fall through to the host.
  const bridge = `<script>(() => {
    const files = new Map(${JSON.stringify([...files]).replaceAll('<', '\\u003c')});
    window.fetch = async (path, options) => {
      const file = typeof path === 'string' && files.get(path.startsWith('./') ? path.slice(2) : path);
      if (!file || (options?.method && options.method !== 'GET')) throw new TypeError('Unavailable Page asset');
      const bytes = Uint8Array.from(atob(file.slice(file.indexOf(',') + 1)), c => c.charCodeAt(0));
      return new Response(bytes, { headers: { 'Content-Type': file.slice(5, file.indexOf(';')) } });
    };
  })()</script>`;
  return { body, bridge };
}

/**
 * Produce srcdoc for a sandboxed frame without same-origin access. The caller must
 * replace the frame on every run/stop and require fresh consent for a changed version.
 */
export function pageFrame(source: string, run: boolean): string {
  const { body, bridge } = unpack(source);
  const scripts = run ? "'unsafe-inline' data:" : "'none'";
  return `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; script-src ${scripts}; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'">
    <meta name="referrer" content="no-referrer">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    ${run ? bridge : ''}${body}`;
}
