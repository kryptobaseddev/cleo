/**
 * Makes one file of a test's child script and the sources it imports, so that a plain
 * `node` can run it in a process of its own.
 *
 * @task T16181
 * @epic T14723
 */

import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { resolveWorkspaceSource } from '../../../../../../vitest-workspace-resolver.js';

/**
 * Bundle a child script.
 *
 * @param contents - The script. Its relative imports start from this folder.
 * @param outfile - The `.mjs` file to write.
 */
export async function bundleChild(contents: string, outfile: string): Promise<void> {
  const resolveDir = dirname(fileURLToPath(import.meta.url));
  await build({
    stdin: { contents, resolveDir, loader: 'js' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'error',
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    plugins: [
      {
        name: 'workspace-source',
        setup(b) {
          b.onResolve({ filter: /^@cleocode\// }, ({ path }) => {
            const source = resolveWorkspaceSource(path, new Set([path.split('/')[1] ?? '']));
            return source ? { path: source } : { path, external: true };
          });
          b.onResolve({ filter: /^[^./]/ }, ({ path, kind }) =>
            kind === 'dynamic-import' ? { path, external: true } : undefined,
          );
          // The loader finds the engine from the place of its own source.
          b.onLoad({ filter: /\.ts$/ }, ({ path }) => ({
            contents: readFileSync(path, 'utf8').replaceAll(
              'import.meta.url',
              JSON.stringify(pathToFileURL(path).href),
            ),
            loader: 'ts',
          }));
        },
      },
    ],
  });
}
