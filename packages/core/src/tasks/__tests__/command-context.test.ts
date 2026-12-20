import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTaskCommandContext } from '../command-context.js';

let base: string;
let storeRoot: string;
let executionRoot: string;
let managedWorktree: string;
let record: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cleo-command-context-'));
  storeRoot = join(base, "hub store 'quoted'");
  executionRoot = join(base, "raw worktree 'quoted'");
  managedWorktree = join(base, 'managed worktree');
  for (const dir of [storeRoot, executionRoot, managedWorktree]) mkdirSync(dir);
  record = join(base, 'calls.jsonl');
  const bin = join(base, 'bin');
  mkdirSync(bin);
  const recorder = [
    '#!/bin/sh',
    'printf \'{"command":"%s","cwd":"%s","store":"%s","evidence":"%s"}\\n\' "$0" "$PWD" "$CLEO_PROJECT_ROOT" "$CLEO_EVIDENCE_GIT_ROOT" >> "$COMMAND_CONTEXT_RECORD"',
  ].join('\n');
  for (const name of ['cleo', 'context-tool']) {
    writeFileSync(join(bin, name), recorder);
    chmodSync(join(bin, name), 0o755);
  }
  env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    COMMAND_CONTEXT_RECORD: record,
  };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function calls(): Array<{ command: string; cwd: string; store: string; evidence: string }> {
  return readFileSync(record, 'utf-8')
    .trim()
    .split('\n')
    .map(
      (line) =>
        JSON.parse(line) as { command: string; cwd: string; store: string; evidence: string },
    );
}

describe('task command context (T15244)', () => {
  it('runs every printed CLEO command from the store, raw worktree, and managed worktree with quoted paths', () => {
    const context = createTaskCommandContext(storeRoot, executionRoot);
    const printed = context.cleo('cleo verify T215 --run', 'cleo done T215 --plan');

    for (const cwd of [storeRoot, executionRoot, managedWorktree]) {
      const result = spawnSync('/bin/sh', ['-c', printed], { cwd, env, encoding: 'utf-8' });
      expect(result.status, result.stderr).toBe(0);
    }

    const observed = calls();
    expect(observed).toHaveLength(6);
    for (const call of observed) {
      expect(call).toMatchObject({
        cwd: executionRoot,
        store: storeRoot,
        evidence: executionRoot,
      });
    }
    for (const call of observed) expect(call.command.endsWith('/cleo')).toBe(true);
  });

  it('retains the execution-root cwd for tool commands and supplies structured process options', () => {
    const context = createTaskCommandContext(storeRoot, executionRoot);
    const result = spawnSync('/bin/sh', ['-c', context.tool('context-tool')], {
      cwd: storeRoot,
      env,
      encoding: 'utf-8',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(calls()[0]?.cwd).toBe(executionRoot);
    expect(context.process({ PATH: '/test/bin', CLEO_PROJECT_ROOT: '/wrong' })).toEqual({
      cwd: executionRoot,
      env: {
        PATH: '/test/bin',
        CLEO_PROJECT_ROOT: storeRoot,
        CLEO_EVIDENCE_GIT_ROOT: executionRoot,
      },
    });
  });

  it('binds single-line bare cleo remedies and leaves prose or already-bound remedies verbatim', () => {
    const context = createTaskCommandContext(storeRoot, executionRoot);
    expect(context.remedy('cleo done T215 --plan')).toBe(context.cleo('cleo done T215 --plan'));
    const multiLineProse = [
      "Gate 'implemented' requires programmatic evidence. Use ONE of:",
      "  - cleo verify T#### --gate implemented --evidence 'commit:<sha>;files:path/a.ts'",
    ].join('\n');
    expect(context.remedy(multiLineProse)).toBe(multiLineProse);
    expect(context.remedy('Run cleo verify first.')).toBe('Run cleo verify first.');
    const alreadyBound = context.cleoHere('cleo done T215 --plan');
    expect(context.remedy(alreadyBound)).toBe(alreadyBound);
  });

  it('expands a shell-evaluated checkout directory for CLEO_EVIDENCE_GIT_ROOT in cleoInShellDir', () => {
    const context = createTaskCommandContext(storeRoot, executionRoot);
    const script =
      `cleo_gate_checkout=${JSON.stringify(managedWorktree)}; ` +
      `cd "$cleo_gate_checkout" && ${context.cleoInShellDir('"$cleo_gate_checkout"', 'cleo verify T215 --run')}`;
    const result = spawnSync('/bin/sh', ['-c', script], { cwd: storeRoot, env, encoding: 'utf-8' });
    expect(result.status, result.stderr).toBe(0);
    expect(calls()[0]).toMatchObject({
      cwd: managedWorktree,
      store: storeRoot,
      evidence: managedWorktree,
    });
  });
});
