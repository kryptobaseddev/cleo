/** Opt-in release projection of the package's public protocol reference (T15831). */
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { isBriefingRecoverySection } from '../dist/sessions/briefing-recovery.js';
import {
  checkedReferenceReader,
  CLEO_REFERENCE_TEMPLATE,
  listInjectionSections,
  publicReferenceSections,
  REFERENCE_PACKAGE_VERSION,
  REFERENCE_READER_SHA256,
  verifiedReferenceHit,
} from '../dist/templates/injection-sections.js';

/** Trusted SHA-256 pins, kept away from the files they guard so that both cannot change together. */
const VENDORED = {
  LICENSE: 'a5374df24f9d702c33a6f9faf7c8c6a0c98302dd047ad53ce0e55e5e2e8ddcb1',
  'build-reference.js': '249f0d1ef4b9a2b54c639f3b98139d1eb26f68376e4a15d4d68ba6169062f026',
  'reference.js': REFERENCE_READER_SHA256,
};

/** Stage only the vendored AKB reader, its license and the data its builder derives (T16048). */
export async function packageReference() {
  const template = new URL(`../templates/${CLEO_REFERENCE_TEMPLATE}`, import.meta.url);
  const bytes = readFileSync(template);
  const source = hash('sha256', bytes);
  const sections = Object.freeze(publicReferenceSections(bytes).map(Object.freeze));
  const core = readFileSync(new URL('../templates/CLEO-INJECTION.md', import.meta.url), 'utf8');
  const reserved = new Set(listInjectionSections(core));
  for (const { id } of sections) {
    assert(!reserved.has(id) && !isBriefingRecoverySection(id), `Reserved reference id ${id}`);
  }

  // Check every vendored byte before loading or copying any of it.
  const vendor = new URL('../vendor/akb/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', vendor), 'utf8'));
  assert.equal(manifest.name, '@cleocode/akb-core');
  assert.equal(manifest.version, REFERENCE_PACKAGE_VERSION);
  const pinned = (name) => {
    const file = readFileSync(new URL(name, vendor));
    assert.equal(hash('sha256', file), VENDORED[name], `Vendored ${name} failed its SHA-256`);
    return file;
  };
  const license = pinned('LICENSE');
  const reader = pinned('reference.js');
  const code = pinned('build-reference.js');

  // Run the checked bytes themselves: a plain import would read the file again.
  const builder = new URL('build-reference.js', vendor).href;
  const loading = registerHooks({
    load(url, context, nextLoad) {
      if (url !== builder) return nextLoad(url, context);
      return { format: 'module', source: code, shortCircuit: true };
    },
  });
  let buildReference;
  try {
    ({ buildReference } = await import(builder));
  } finally {
    loading.deregister();
  }
  const { content, digest } = buildReference(sections, source);
  assert.equal(typeof content, 'string');
  assert.equal(digest, hash('sha256', content));
  const staged = new URL('../dist/akb-reference-reader.mjs', import.meta.url);
  const artifact = new URL('../dist/cleo-reference.akb', import.meta.url);
  writeFileSync(staged, reader, { flag: 'wx' });
  writeFileSync(new URL('../dist/akb-reference-LICENSE', import.meta.url), license, { flag: 'wx' });
  writeFileSync(artifact, content, { flag: 'wx' });

  // Exercise the CLI's checked loader on the staged reader before publishing its stamp.
  const { openReference } = checkedReferenceReader();
  const currentSource = () => hash('sha256', readFileSync(template));
  const opened = openReference(readFileSync(artifact), digest, currentSource);
  assert.deepEqual(opened.ids, sections.map(({ id }) => id).sort());
  for (const { id, text } of sections) verifiedReferenceHit(opened.get(id), source, id, text);
  assert.equal(currentSource(), source, 'Public reference changed while packaging');
  return { version: manifest.version, source, digest, readerDigest: REFERENCE_READER_SHA256 };
}
