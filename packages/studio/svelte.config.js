import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import adapter from '@sveltejs/adapter-node';
import { LICENSES_FILE, writeBundledLicenses } from '../../scripts/lib/bundled-licenses.mjs';

const out = 'build';
const nodeAdapter = adapter({
  out,
  precompress: false,
  // adapter-node bundles devDependencies and leaves dependencies external.
  // Studio is staged inside the CLI package, so its framework and visual
  // imports must be bundled. llmtxt/loro-crdt remain runtime dependencies
  // because their WASM assets must resolve through the installed packages.
});

/** @type {import('@sveltejs/kit').Config} */
const config = {
  kit: {
    adapter: {
      ...nodeAdapter,
      /** The adapter empties `build` first, so the licence texts go in after it (T16790). */
      async adapt(builder) {
        await nodeAdapter.adapt(builder);
        /** @param {string} name - Vite environment, as recorded by vite.config.ts. */
        const modules = (name) =>
          JSON.parse(
            readFileSync(join(builder.getBuildDirectory('bundled-licenses'), `${name}.json`), 'utf8'),
          ).modules;
        writeBundledLicenses(join(out, LICENSES_FILE), {
          client: modules('client'),
          server: [
            ...modules('ssr'),
            // Copied into the build, not bundled, so no module graph names it.
            fileURLToPath(import.meta.resolve('@sveltejs/adapter-node')),
          ],
        });
      },
    },
  },
};

export default config;
