/**
 * Unit tests for the first-open upgrade budget CI gate (T15691 AC4).
 *
 * Verifies the evaluator's budget, suspect-table, migration-count and error
 * checks without requiring a built CLI in the unit-test shards, and pins that
 * all rolled-back migrations exist on disk and that CI runs the gate.
 *
 * @task T15691
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  evaluateFirstOpenResult,
  FIRST_OPEN_BUDGET_MS,
  ROLLED_BACK_MIGRATIONS,
  SEEDED_UNTOUCHED_ROWS,
  UNTOUCHED_SYNC_TABLE,
} from '../smoke-first-open-budget.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const OK_ENVELOPE = JSON.stringify({ success: true, data: { active: null } });

describe('smoke-first-open-budget (T15691 AC4)', () => {
  it('passes when the first open succeeds within budget and leaves untouched tables clean', () => {
    const verdict = evaluateFirstOpenResult({
      exit: 0,
      ms: 2_400,
      budgetMs: FIRST_OPEN_BUDGET_MS,
      stdout: OK_ENVELOPE,
      stderr: '',
      expectedMigrations: ROLLED_BACK_MIGRATIONS.length,
      appliedMigrations: ROLLED_BACK_MIGRATIONS.length,
      suspectUntouchedTables: [],
    });
    expect(verdict).toEqual({ ok: true, error: null });
  });

  it('fails on wall-clock budget alone when the first open exceeds its time budget', () => {
    const verdict = evaluateFirstOpenResult({
      exit: 0,
      ms: FIRST_OPEN_BUDGET_MS + 1,
      budgetMs: FIRST_OPEN_BUDGET_MS,
      stdout: OK_ENVELOPE,
      stderr: '',
      expectedMigrations: ROLLED_BACK_MIGRATIONS.length,
      appliedMigrations: ROLLED_BACK_MIGRATIONS.length,
      suspectUntouchedTables: [],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.error).toMatch(
      new RegExp(`over its ${(FIRST_OPEN_BUDGET_MS / 1000).toFixed(1)}s budget`),
    );
  });

  it('fails when any untouched synced table is marked suspect during migration', () => {
    const verdict = evaluateFirstOpenResult({
      exit: 0,
      ms: 1_200,
      budgetMs: FIRST_OPEN_BUDGET_MS,
      stdout: OK_ENVELOPE,
      stderr: '',
      expectedMigrations: ROLLED_BACK_MIGRATIONS.length,
      appliedMigrations: ROLLED_BACK_MIGRATIONS.length,
      suspectUntouchedTables: [UNTOUCHED_SYNC_TABLE, 'tasks_audit_log', 'tasks_tasks'],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.error).toContain(UNTOUCHED_SYNC_TABLE);
    expect(verdict.error).toContain('tasks_audit_log');
    expect(verdict.error).toContain('tasks_tasks');
  });

  it('fails when rolled-back migrations did not actually apply', () => {
    const verdict = evaluateFirstOpenResult({
      exit: 0,
      ms: 800,
      budgetMs: FIRST_OPEN_BUDGET_MS,
      stdout: OK_ENVELOPE,
      stderr: '',
      expectedMigrations: 9,
      appliedMigrations: 0,
      suspectUntouchedTables: [],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.error).toMatch(/expected at least 9 pending migrations/);
  });

  it('fails on timeout, non-zero exit, store failure stderr, or bad envelope', () => {
    expect(
      evaluateFirstOpenResult({
        exit: 'signal SIGTERM',
        timedOut: true,
        timeoutMs: 60_000,
        ms: 60_000,
        stdout: '',
        stderr: '',
        expectedMigrations: 9,
        appliedMigrations: 0,
        suspectUntouchedTables: [],
      }).error,
    ).toMatch(/timed out/);

    expect(
      evaluateFirstOpenResult({
        exit: 1,
        ms: 500,
        stdout: OK_ENVELOPE,
        stderr: '',
        expectedMigrations: 9,
        appliedMigrations: 9,
        suspectUntouchedTables: [],
      }).error,
    ).toMatch(/exited 1/);

    expect(
      evaluateFirstOpenResult({
        exit: 0,
        ms: 500,
        stdout: OK_ENVELOPE,
        stderr: 'no such table: tasks_lead_records',
        expectedMigrations: 9,
        appliedMigrations: 9,
        suspectUntouchedTables: [],
      }).error,
    ).toMatch(/store error on stderr/);

    expect(
      evaluateFirstOpenResult({
        exit: 0,
        ms: 500,
        stdout: JSON.stringify({ success: false, error: { message: 'boom' } }),
        stderr: '',
        expectedMigrations: 9,
        appliedMigrations: 9,
        suspectUntouchedTables: [],
      }).error,
    ).toBe('boom');
  });

  it('pins real shipped project migrations, meaningful row count, and CI wiring', () => {
    expect(SEEDED_UNTOUCHED_ROWS).toBeGreaterThanOrEqual(20_000);
    expect(FIRST_OPEN_BUDGET_MS).toBeLessThanOrEqual(10_000);
    for (const folder of ROLLED_BACK_MIGRATIONS) {
      const sqlPath = join(
        REPO_ROOT,
        'packages/core/migrations/drizzle-cleo-project',
        folder,
        'migration.sql',
      );
      expect(existsSync(sqlPath), `missing migration ${folder}`).toBe(true);
    }
    const ciWorkflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ciWorkflow).toContain('node scripts/smoke-first-open-budget.mjs');
  });
});
