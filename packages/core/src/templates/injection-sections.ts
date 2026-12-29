/**
 * Shared by the public reference packager and injection lookup (T15831).
 * It is emitted before the build stamp, so it and its one import use only Node.
 * `injection.ts` loads it on demand: no command pays for it at start-up (gate 39).
 */
import { isUtf8 } from 'node:buffer';
import { hash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire, isBuiltin, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  CLEO_REFERENCE_TEMPLATE,
  extractInjectionSection,
  listInjectionSections,
} from '../scaffold/init.js';

export { CLEO_REFERENCE_TEMPLATE, listInjectionSections };

/** Reject malformed, nested or duplicate pairs before the public list can deduplicate them. */
export function publicReferenceSections(bytes: Buffer) {
  // @sync-invariant none:local-only reads the packaged reference and writes no row
  if (!isUtf8(bytes)) throw new Error('Invalid UTF-8 in CLEO-REFERENCE.md');
  const text = bytes.toString('utf8');
  const names = listInjectionSections(text);
  const markers = text
    .split(/\r?\n/)
    .filter((line) => /<!--\s*\/?\s*CLEO-INJECTION|CLEO-INJECTION\s*:\s*section\s*=/i.test(line));
  const expected = names.flatMap((name) => [
    `<!-- CLEO-INJECTION:section=${name} -->`,
    `<!-- /CLEO-INJECTION:section=${name} -->`,
  ]);
  if (
    names.length === 0 ||
    expected.length !== markers.length ||
    markers.some((m, i) => m !== expected[i])
  ) {
    // @sync-invariant none:local-only reads the packaged reference and writes no row
    throw new Error('Missing, duplicate or malformed public reference markers');
  }
  return names.map((id) => {
    const textBody = extractInjectionSection(text, id);
    // @sync-invariant none:local-only reads the packaged reference and writes no row
    if (!textBody) throw new Error(`Empty public reference section ${id}`);
    return { id, text: textBody };
  });
}

/** The sole vendored AKB version (`vendor/akb/manifest.json`) this projection accepts. */
export const REFERENCE_PACKAGE_VERSION = '0.12.0';

/** Independently pin executable code, even if a damaged installation also replaces its stamp. */
export const REFERENCE_READER_SHA256 =
  'c945a31bf96969a1e4b6d8cb21d81f1e1e786f527d23a71cf9aaf55169ddcbf0';

function fail(code: string): never {
  // @sync-invariant none:local-only reads the packaged reference and writes no row
  throw Object.assign(new Error(code), { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Bundling can move this leaf. Resolve the package only when the reader is requested.
function bundledFile(relative: string) {
  return new URL(relative, import.meta.resolve('@cleocode/core'));
}

let checkedApi: Record<string, unknown> | undefined;

/**
 * Synchronously load only pinned reader bytes. Recheck the file before reusing our own
 * instance, and refuse a module already cached by Node without our load hook.
 * @internal
 */
export function checkedReferenceReader() {
  const file = realpathSync(bundledFile('akb-reference-reader.mjs'));
  const code = readFileSync(file);
  if (hash('sha256', code) !== REFERENCE_READER_SHA256) fail('BAD_DIGEST');
  if (checkedApi) return checkedApi;

  const url = pathToFileURL(file).href;
  let served = false;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === url && !isBuiltin(specifier)) fail('INVALID');
      return nextResolve(specifier, context);
    },
    load(wanted, context, nextLoad) {
      if (isBuiltin(wanted)) return nextLoad(wanted, context);
      if (wanted !== url) fail('INVALID');
      served = true;
      return { format: 'module', source: code.toString('utf8'), shortCircuit: true };
    },
  });
  try {
    const api: unknown = createRequire(import.meta.url)(file);
    if (!served || !isRecord(api) || typeof api.openReference !== 'function') fail('INVALID');
    checkedApi = api;
    return api;
  } finally {
    hooks.deregister();
  }
}

function referenceSnapshot() {
  const stamp: unknown = JSON.parse(readFileSync(bundledFile('build-provenance.json'), 'utf8'));
  const pin = isRecord(stamp) && stamp.schema === 1 ? stamp.reference : null;
  if (!isRecord(pin) || pin.version !== REFERENCE_PACKAGE_VERSION) fail('INVALID');
  const template = bundledFile(`../templates/${CLEO_REFERENCE_TEMPLATE}`);
  const source = hash('sha256', readFileSync(template));
  if (pin.source !== source) fail('STALE_BASE');
  const bytes = readFileSync(bundledFile('cleo-reference.akb'));
  const digest = hash('sha256', bytes);
  if (digest !== pin.digest || pin.readerDigest !== REFERENCE_READER_SHA256) fail('BAD_DIGEST');
  return { source, bytes, digest, api: checkedReferenceReader() };
}

/**
 * A retained reader must also fail closed after replacement of its stamp, reader or payload,
 * including rebuilds whose source did not change.
 * @internal
 */
export function openBundledReference() {
  const { api, bytes, digest } = referenceSnapshot();
  if (typeof api.openReference !== 'function') fail('INVALID');
  const opened: unknown = api.openReference(bytes, digest, () => {
    const current = referenceSnapshot();
    return current.digest === digest ? current.source : null;
  });
  if (!isRecord(opened)) fail('INVALID');
  return opened;
}

/** Verify the title-free record and citation against the original section, also at build time. */
export function verifiedReferenceHit(hit: unknown, source: string, id: string, text: string) {
  const citation = `${id}@${hash('sha256', JSON.stringify({ id, text }))}`;
  if (
    !isRecord(hit) ||
    hit.id !== id ||
    hit.text !== text ||
    hit.title !== undefined ||
    hit.source !== source ||
    hit.citation !== citation
  ) {
    fail('MISMATCH');
  }
  return { content: hit.text, reference: { via: 'akb' as const, citation, source } };
}

/** An optional exact read can only reproduce the canonical body, never replace it. */
export function lookupReferenceSection(bytes: Buffer, id: string, text: string) {
  try {
    const reader = openBundledReference();
    if (typeof reader.get !== 'function') fail('INVALID');
    return verifiedReferenceHit(reader.get(id), hash('sha256', bytes), id, text);
  } catch (error) {
    const code = error instanceof SyntaxError ? 'INVALID' : isRecord(error) && error.code;
    const known = [
      'INVALID',
      'DUPLICATE',
      'STORE_FORMAT',
      'BAD_DIGEST',
      'STALE_BASE',
      'NOT_FOUND',
      'ENOENT',
      'MISMATCH',
    ];
    const reason = typeof code === 'string' && known.includes(code) ? code : 'READER_ERROR';
    return { content: text, reference: { via: 'canonical' as const, reason } };
  }
}
