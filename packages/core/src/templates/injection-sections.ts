/**
 * Shared by the public reference packager and injection lookup (T15831).
 * This leaf is emitted before the build stamp and depends only on Node.
 */
import { isUtf8 } from 'node:buffer';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/**
 * File name of the on-demand protocol reference shipped beside
 * `CLEO-INJECTION.md` in the package `templates/` directory.
 *
 * `CLEO-INJECTION.md` is the always-loaded core that every session and
 * tier-1 spawn prompt carries. Reference sections (task creation, sagas,
 * nexus, orchestration, docs, evidence detail, …) live in this file, which is
 * never `@`-referenced — agents print one section on demand with
 * `cleo briefing inject --section <name>`, and tier-2 spawn prompts embed it.
 *
 * @task T12580
 */
export const CLEO_REFERENCE_TEMPLATE = 'CLEO-REFERENCE.md';

/**
 * Extract a named section delimited by
 * `<!-- CLEO-INJECTION:section=NAME -->` … `<!-- /CLEO-INJECTION:section=NAME -->`.
 *
 * @param content - Template text (core or reference).
 * @param sectionName - Section anchor name.
 * @returns The trimmed content between the anchors, or null when absent.
 */
export function extractInjectionSection(content: string, sectionName: string): string | null {
  const openTag = `<!-- CLEO-INJECTION:section=${sectionName} -->`;
  const closeTag = `<!-- /CLEO-INJECTION:section=${sectionName} -->`;
  const start = content.indexOf(openTag);
  if (start === -1) return null;
  const contentStart = start + openTag.length;
  const end = content.indexOf(closeTag, contentStart);
  if (end === -1) return null;
  return content.slice(contentStart, end).trim();
}

/**
 * List every section anchor name declared in a template, in document order.
 *
 * @param content - Template text (core or reference).
 * @returns Section names; duplicates are dropped.
 */
export function listInjectionSections(content: string): string[] {
  const names = [...content.matchAll(/<!-- CLEO-INJECTION:section=([a-z0-9-]+) -->/g)].map(
    (m) => m[1] as string,
  );
  return [...new Set(names)];
}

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

function fail(code: string): never {
  // @sync-invariant none:local-only reads the packaged reference and writes no row
  throw Object.assign(new Error(code), { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Open only this installation's pinned artifact. The reader rechecks the source at every access,
 * including repeated lookups in the offline scorer. No paths come from the caller or the stamp.
 * @internal
 */
export function openBundledReference() {
  // A build may inline this leaf into another entry at any depth. The package
  // self-reference always names dist/index.js and never uses a caller's cwd.
  const entry = import.meta.resolve('@cleocode/core');
  const stamp: unknown = JSON.parse(readFileSync(new URL('build-provenance.json', entry), 'utf8'));
  const pin = isRecord(stamp) && stamp.schema === 1 ? stamp.reference : null;
  if (!isRecord(pin) || pin.version !== REFERENCE_PACKAGE_VERSION) fail('INVALID');
  const template = new URL(`../templates/${CLEO_REFERENCE_TEMPLATE}`, entry);
  const currentSource = () => hash('sha256', readFileSync(template));
  if (pin.source !== currentSource()) fail('STALE_BASE');
  const bytes = readFileSync(new URL('cleo-reference.akb', entry));
  if (hash('sha256', bytes) !== pin.digest) fail('BAD_DIGEST');
  const reader = fileURLToPath(new URL('akb-reference-reader.mjs', entry));
  if (hash('sha256', readFileSync(reader)) !== pin.readerDigest) fail('BAD_DIGEST');
  const api: unknown = createRequire(import.meta.url)(reader);
  if (!isRecord(api) || typeof api.openReference !== 'function') fail('INVALID');
  const opened: unknown = api.openReference(bytes, pin.digest, currentSource);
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
