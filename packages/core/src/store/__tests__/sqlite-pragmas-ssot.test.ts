/**
 * T9053 — SSoT cross-language equivalence test.
 *
 * Asserts that the canonical pragma SQL produced by the TS module
 * `sqlite-pragmas.ts` matches what the Rust crate `signaldock-storage`
 * produces from the same `specs/sqlite-pragmas.json` file at compile
 * time (via `build.rs` + `include_str!` codegen).
 *
 * Both sides apply the documented render rule:
 *   `PRAGMA name = value` per entry, joined with `;\n`.
 *
 * If this test fails, the JSON spec, the TS render path, or the Rust
 * render path diverged — the fix is to re-align with the SSoT, never
 * to weaken the assertion.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  applyPerfPragmas,
  CANONICAL_PRAGMA_SQL,
  CANONICAL_PRAGMAS,
  readJournalMode,
  renderPragmaSql,
} from '../sqlite-pragmas.js';

interface SqlitePragmaSpec {
  readonly version: number;
  readonly pragmas: ReadonlyArray<readonly [string, string]>;
}

function loadSpec(): SqlitePragmaSpec {
  const here = dirname(fileURLToPath(import.meta.url));
  const specPath = resolve(here, '..', '..', '..', '..', '..', 'specs', 'sqlite-pragmas.json');
  return JSON.parse(readFileSync(specPath, 'utf8')) as SqlitePragmaSpec;
}

describe('sqlite-pragmas SSoT (T9053)', () => {
  it('exposes a non-empty canonical pragma list', () => {
    expect(CANONICAL_PRAGMAS.length).toBeGreaterThan(0);
  });

  it('TS export matches the JSON SSoT verbatim (order + values)', () => {
    const spec = loadSpec();
    expect(CANONICAL_PRAGMAS).toEqual(spec.pragmas);
  });

  it('renders each entry as `PRAGMA name = value`', () => {
    for (const entry of CANONICAL_PRAGMAS) {
      const [name, value] = entry;
      expect(renderPragmaSql(entry)).toBe(`PRAGMA ${name} = ${value}`);
    }
  });

  it('CANONICAL_PRAGMA_SQL is the `;\\n`-joined render of all entries', () => {
    const expected = CANONICAL_PRAGMAS.map(renderPragmaSql).join(';\n');
    expect(CANONICAL_PRAGMA_SQL).toBe(expected);
  });

  it('keeps the baseline pragmas required for concurrency/durability', () => {
    const names = CANONICAL_PRAGMAS.map(([n]) => n);
    for (const required of ['journal_mode', 'foreign_keys', 'busy_timeout', 'synchronous']) {
      expect(names).toContain(required);
    }
  });

  it('matches the same render rule the Rust crate applies in build.rs', () => {
    // Rust builds `format!("PRAGMA {name} = {value}")` for each pair and
    // joins with `";\n"`. We mirror that here over the JSON SSoT and
    // require the TS-exposed string to be byte-identical.
    const spec = loadSpec();
    const rustEquivalent = spec.pragmas
      .map(([name, value]) => `PRAGMA ${name} = ${value}`)
      .join(';\n');
    expect(CANONICAL_PRAGMA_SQL).toBe(rustEquivalent);
  });
});

describe('applyPerfPragmas journal_mode (T15080)', () => {
  /** Open `path`, apply the pragmas, and return every SQL string passed to exec. */
  function applyAndRecord(path: string): string[] {
    const db = new DatabaseSync(path);
    const execs: string[] = [];
    const exec = db.exec.bind(db);
    db.exec = (sql: string): void => {
      execs.push(sql);
      exec(sql);
    };
    try {
      applyPerfPragmas(db);
      expect(readJournalMode(db)).toBe('wal');
    } finally {
      db.close();
    }
    return execs;
  }

  it('sets WAL on a new store and issues no journal_mode write once it is WAL', () => {
    const dir = mkdtempSync(join(tmpdir(), 't15080-'));
    try {
      const path = join(dir, 'store.db');
      const isJournalWrite = (sql: string): boolean => /journal_mode\s*=/i.test(sql);
      expect(applyAndRecord(path).filter(isJournalWrite)).toHaveLength(1);
      expect(applyAndRecord(path).filter(isJournalWrite)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initializes a cold non-WAL store, keeps read-only and contended semantics, and never caches mode across connections (T15803)', () => {
    const dir = mkdtempSync(join(tmpdir(), 't15803-'));
    try {
      const path = join(dir, 'store.db');
      // Seed an explicit rollback-journal (DELETE) database.
      const seed = new DatabaseSync(path);
      seed.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (id INTEGER PRIMARY KEY);');
      expect(readJournalMode(seed)).toBe('delete');
      seed.close();

      // Cold non-WAL open transitions cleanly to WAL.
      const writer = new DatabaseSync(path);
      applyPerfPragmas(writer);
      expect(readJournalMode(writer)).toBe('wal');

      // Independent read-only handle retains read-only safety without mutating mode.
      const reader = new DatabaseSync(path, { readOnly: true });
      applyPerfPragmas(reader, { enableWal: false });
      expect(readJournalMode(reader)).toBe('wal');
      expect(() => reader.exec('INSERT INTO t VALUES (1)')).toThrow(/readonly/i);
      reader.close();

      // Contended write surfaces SQLITE_BUSY under busyTimeoutMs rather than hanging or swallowing.
      writer.exec('BEGIN IMMEDIATE');
      const contender = new DatabaseSync(path);
      applyPerfPragmas(contender, { busyTimeoutMs: 50 });
      expect(() => contender.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/i);
      contender.close();
      writer.exec('ROLLBACK');

      // Mode is never cached across independent connections: flipping back to DELETE
      // on connection A is observed fresh by connection B, which re-applies WAL.
      writer.exec('PRAGMA journal_mode = DELETE');
      expect(readJournalMode(writer)).toBe('delete');
      writer.close();

      const isJournalWrite = (sql: string): boolean => /journal_mode\s*=/i.test(sql);
      expect(applyAndRecord(path).filter(isJournalWrite)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
