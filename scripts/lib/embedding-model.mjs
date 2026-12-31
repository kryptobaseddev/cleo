/**
 * The embedding model for benchmarks (T16150): checked against this list, and then the only
 * one that a process can load. Nothing here downloads anything.
 *
 * Preloaded with `--import` and BENCH_MODEL_CACHE set, it limits that process to the folder
 * named there; {@link useOnlyCache} does the same for the process that calls it.
 *
 * @task T16150
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * The files that a load reads, as they are at this commit of the source. The digest of
 * `onnx/model.onnx` is the one that core pins (memory/embedding-local.ts).
 */
export const MODEL = Object.freeze({
  name: 'Xenova/all-MiniLM-L6-v2',
  source: 'https://huggingface.co/Xenova/all-MiniLM-L6-v2',
  commit: '751bff37182d3f1213fa05d7196b954e230abad9',
  files: [
    {
      name: 'config.json',
      size: 650,
      sha256: '7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7',
    },
    {
      name: 'tokenizer.json',
      size: 711_661,
      sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
    },
    {
      name: 'tokenizer_config.json',
      size: 366,
      sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
    },
    {
      name: 'onnx/model.onnx',
      size: 90_387_606,
      sha256: '759c3cd2b7fe7e93933ad23c4c9181b7396442a2ed746ec7c1d46192c469c46e',
    },
  ],
});

/**
 * Refuse a folder that does not hold exactly these files' bytes.
 *
 * @param {string} folder - Holds the files under the names of the list.
 * @param {typeof MODEL.files} [files] - Another list, for tests.
 * @returns {Promise<string>} The real path of the folder.
 */
export async function checkModel(folder, files = MODEL.files) {
  const root = realpathSync(resolve(folder));
  for (const { name, size, sha256 } of files) {
    const path = join(root, name);
    const found = statSync(path, { throwIfNoEntry: false });
    assert(found?.isFile(), `the model folder has no file ${name}`);
    assert.equal(found.size, size, `${name} has another size than at ${MODEL.commit}`);
    const hash = createHash('sha256');
    await pipeline(createReadStream(path), hash);
    assert.equal(hash.digest('hex'), sha256, `${name} is not the file of ${MODEL.commit}`);
  }
  return root;
}

/**
 * Make a cache as transformers.js looks for it.
 *
 * @param {string} at - The new cache folder.
 * @param {string} [model] - What {@link checkModel} returned. Without it the cache stays empty.
 * @returns {string} The cache folder.
 */
export function makeModelCache(at, model) {
  const place = join(at, MODEL.name);
  mkdirSync(model ? dirname(place) : at, { recursive: true });
  if (model) symlinkSync(model, place, 'junction');
  return at;
}

const SHIM = 'bench-transformers:';

/**
 * Let this process load a model from this cache only, and reach no network with `fetch`.
 * The library itself is still loaded only when core asks for it.
 *
 * @param {string} cache - What {@link makeModelCache} returned.
 */
export function useOnlyCache(cache) {
  // The library keeps the fetch that it finds when it is loaded.
  globalThis.fetch = async () => {
    throw new Error('this benchmark uses no network');
  };
  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      if (specifier !== '@huggingface/transformers') return found;
      return { url: SHIM + encodeURIComponent(found.url), format: 'module', shortCircuit: true };
    },
    load(url, context, next) {
      if (!url.startsWith(SHIM)) return next(url, context);
      const real = JSON.stringify(decodeURIComponent(url.slice(SHIM.length)));
      const source = `import { env } from ${real};
        env.cacheDir = ${JSON.stringify(cache)};
        env.allowRemoteModels = false;
        export * from ${real};`;
      return { format: 'module', source, shortCircuit: true };
    },
  });
}

if (process.env.BENCH_MODEL_CACHE) useOnlyCache(process.env.BENCH_MODEL_CACHE);
