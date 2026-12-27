/** Opt-in release projection of the package's public protocol reference (T15831). */
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin, registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBriefingRecoverySection } from '../dist/sessions/briefing-recovery.js';
import {
  CLEO_REFERENCE_TEMPLATE,
  listInjectionSections,
  publicReferenceSections,
  REFERENCE_PACKAGE_VERSION,
  verifiedReferenceHit,
} from '../dist/templates/injection-sections.js';

/** Stage only the pinned SDK's standalone reader, its license and the derived data. */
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

  // Resolve the two published entry points to the SAME SDK before loading it.
  const vendor = fileURLToPath(import.meta.resolve('@cleocode/akb-core/reference'));
  const sdk = resolve(dirname(vendor), '..');
  assert.equal(vendor, resolve(sdk, 'dist/reference.js'));
  const main = fileURLToPath(import.meta.resolve('@cleocode/akb-core'));
  assert.equal(dirname(main), resolve(sdk, 'dist'));
  const manifest = JSON.parse(readFileSync(resolve(sdk, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@cleocode/akb-core');
  assert.equal(manifest.version, REFERENCE_PACKAGE_VERSION);
  assert.equal(manifest.license, 'MIT');
  const license = readFileSync(resolve(sdk, 'LICENSE'));
  assert.match(license.toString('utf8'), /Permission is hereby granted, free of charge/);

  const { buildReference } = await import('@cleocode/akb-core');
  const { content, digest } = buildReference(sections, source);
  assert.equal(typeof content, 'string');
  assert.equal(digest, hash('sha256', content));
  const reader = readFileSync(vendor);
  const staged = new URL('../dist/akb-reference-reader.mjs', import.meta.url);
  const artifact = new URL('../dist/cleo-reference.akb', import.meta.url);
  writeFileSync(staged, reader, { flag: 'wx' });
  writeFileSync(new URL('../dist/akb-reference-LICENSE', import.meta.url), license, { flag: 'wx' });
  writeFileSync(artifact, content, { flag: 'wx' });

  // Exercise the exact synchronous entry shipped to the CLI, without letting
  // SDK or workspace dependencies silently satisfy a non-standalone reader.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === staged.href) {
        assert(isBuiltin(specifier), `Unexpected reader import ${specifier}`);
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { openReference } = createRequire(import.meta.url)(fileURLToPath(staged));
    const currentSource = () => hash('sha256', readFileSync(template));
    const opened = openReference(readFileSync(artifact), digest, currentSource);
    assert.deepEqual(opened.ids, sections.map(({ id }) => id).sort());
    for (const { id, text } of sections) verifiedReferenceHit(opened.get(id), source, id, text);
    assert.equal(currentSource(), source, 'Public reference changed while packaging');
  } finally {
    hooks.deregister();
  }
  return { version: manifest.version, source, digest, readerDigest: hash('sha256', reader) };
}
