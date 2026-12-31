/**
 * The embedding model for benchmarks (T16150): checked against this list, and then the only
 * one that a process can load. Nothing here downloads anything.
 *
 * With BENCH_MODEL_CACHE set, whoever imports it is limited to the cache named there. So
 * {@link onlyCacheEnv} limits a process and all Node processes that it starts, as far as they
 * pass their environment on.
 *
 * @task T16150
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, mkdirSync, readdirSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { Socket } from 'node:net';
import { dirname, join, sep } from 'node:path';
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
 * Copy the model into a new cache, as transformers.js looks for it there, and check the copy.
 *
 * @param {string} folder - Holds the files of the list under their names, and no other file.
 * @param {string} cache - The new cache folder.
 * @param {typeof MODEL.files} [files] - Another list, for tests.
 * @returns {Promise<string>} The cache. Nothing uses the folder afterwards.
 */
export async function copyModel(folder, cache, files = MODEL.files) {
  assert(statSync(folder, { throwIfNoEntry: false })?.isDirectory(), 'there is no model folder');
  const found = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(join(folder, sep).length));
  assert.deepEqual(
    found.map((name) => name.replaceAll(sep, '/')).sort(),
    files.map(({ name }) => name).sort(),
    'the model folder must hold the listed files and no other',
  );
  for (const { name, size, sha256 } of files) {
    const copy = join(cache, MODEL.name, name);
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(join(folder, name), copy);
    assert.equal(statSync(copy).size, size, `${name} has another size than at ${MODEL.commit}`);
    const hash = createHash('sha256');
    await pipeline(createReadStream(copy), hash);
    assert.equal(hash.digest('hex'), sha256, `${name} is not the file of ${MODEL.commit}`);
  }
  return cache;
}

const SHIM = 'bench-transformers:';

/**
 * Let this process load a model from this cache only, and open no network connection. The
 * library itself is still loaded only when core asks for it.
 *
 * @param {string} cache - A cache folder; an empty one stands for a machine without the model.
 */
export function useOnlyCache(cache) {
  const refusal = () => new Error('this benchmark uses no network');
  // The library keeps the fetch that it finds when it is loaded.
  globalThis.fetch = async () => {
    throw refusal();
  };
  // Everything else in Node connects through a socket. One to a file on this machine may.
  const { connect } = Socket.prototype;
  Socket.prototype.connect = function (...args) {
    const [first] = Array.isArray(args[0]) ? args[0] : args;
    const local =
      typeof first === 'object' ? first?.path && !first.port : Number.isNaN(Number(first));
    if (!local) throw refusal();
    return Reflect.apply(connect, this, args);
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

/**
 * What limits a process started with this environment, and the Node processes that it starts.
 *
 * @param {NodeJS.ProcessEnv} env - Its environment.
 * @param {string} cache - As for {@link useOnlyCache}.
 * @returns {NodeJS.ProcessEnv} A copy with the limit.
 */
export const onlyCacheEnv = (env, cache) => ({
  ...env,
  BENCH_MODEL_CACHE: cache,
  NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --import ${import.meta.url}`.trim(),
});

if (process.env.BENCH_MODEL_CACHE) useOnlyCache(process.env.BENCH_MODEL_CACHE);
