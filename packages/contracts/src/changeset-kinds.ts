/**
 * The changeset `kind` values, in a module without zod so the provenance
 * schema can declare its CHECK constraint without loading the changeset
 * schemas (T15077).
 *
 * @module changeset-kinds
 * @task T9738
 */

/**
 * Discriminator for the type of change recorded by a changeset entry.
 *
 * Mirrors the conventional-commit semantic prefix set used elsewhere in the
 * CLEO repo (`feat`, `fix`, `refactor`, `docs`, `test`, `chore`) plus
 * `perf` for performance work and `breaking` for entries that introduce a
 * breaking change requiring migration notes.
 */
export const CHANGESET_KINDS = [
  'feat',
  'fix',
  'perf',
  'refactor',
  'docs',
  'test',
  'chore',
  'breaking',
] as const;

/** Allowed values of {@link ChangesetEntry.kind}. */
export type ChangesetKind = (typeof CHANGESET_KINDS)[number];
