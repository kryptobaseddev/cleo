/**
 * Regression tests for CLEO-INJECTION.md content (T778).
 *
 * Asserts that the CLEO protocol template file contains required content
 * and uses correct command forms, protecting against accidental simplification
 * or command-form drift.
 *
 * Checks:
 * - Contains `cleo memory observe` (not bare `cleo observe`)
 * - Sends agents to no RCASD/IVTR verb (`cleo orchestrate start`,
 *   `cleo lifecycle complete`, `cleo orchestrate ivtr`) (T13942)
 * - Delivers moved detail (T12580, T16506) on demand, by a section the reference declares
 * - Holds the five blocks of the short text
 * - At least 6 distinct `cleo <verb>` command patterns
 *
 * @task T778
 * @injectable-file /home/keatonhoskins/.local/share/cleo/templates/CLEO-INJECTION.md
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/**
 * Resolve the CLEO-INJECTION.md template from the in-repo source of truth.
 * The template is authored at `packages/core/templates/` and mirrored by
 * `cleo init` into `~/.local/share/cleo/templates/` + `~/.cleo/templates/`.
 * We test the in-repo source directly — portable across dev machines and
 * CI runners without any filesystem provisioning.
 */
const thisDir = dirname(fileURLToPath(import.meta.url));
const injectionPath = resolve(
  thisDir,
  '../../../../core/templates/CLEO-INJECTION.md',
);

/** Read once — all assertions operate on this string */
const injectionContent = readFileSync(injectionPath, 'utf-8');

/**
 * T12580: CLEO-INJECTION.md is the always-loaded core; reference sections
 * moved to CLEO-REFERENCE.md and are printed on demand with
 * `cleo briefing inject --section <name>`. Content that moved is asserted
 * where it now lives AND through the core's pointer table, so the test still
 * proves an agent can reach it. T16506 moved the pointer table itself above the
 * first section of the reference; a wrong section name lists every section.
 */
const referenceContent = readFileSync(
  resolve(thisDir, '../../../../core/templates/CLEO-REFERENCE.md'),
  'utf-8',
);

/** Body of one on-demand section in the reference, or '' when absent. */
function referenceSection(name: string): string {
  const open = `<!-- CLEO-INJECTION:section=${name} -->`;
  const start = referenceContent.indexOf(open);
  if (start === -1) return '';
  const end = referenceContent.indexOf(`<!-- /CLEO-INJECTION:section=${name} -->`, start);
  return end === -1 ? '' : referenceContent.slice(start + open.length, end);
}

/** Section names the routing table above the first reference section lists (first column). */
function pointers(): Set<string> {
  const table = referenceContent.slice(0, referenceContent.indexOf('<!-- CLEO-INJECTION:section='));
  return new Set(
    table
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .flatMap((line) => [...(line.split('|')[1] ?? '').matchAll(/`([a-z][a-z0-9-]+)`/g)])
      .map((m) => m[1] as string),
  );
}

/** Assert `name` is listed in the routing table AND declared in the reference; return its body. */
function onDemand(name: string): string {
  expect(injectionContent).toContain('cleo briefing inject --section <name>');
  expect(pointers()).toContain(name);
  const body = referenceSection(name);
  expect(body, `reference section ${name}`).not.toBe('');
  return body;
}

// ---------------------------------------------------------------------------
// Required section markers
// ---------------------------------------------------------------------------

describe('CLEO-INJECTION.md — required section markers', () => {
  it('delivers "Memory Protocol (JIT)" on demand (core pointer → reference section)', () => {
    expect(onDemand('memory-jit')).toMatch(/^## Memory Protocol \(JIT\)/m);
  });

  it('contains the five blocks of the short text (T16506)', () => {
    for (const heading of ['Work loop', 'Record it in CLEO, not in a side file', 'Ask or decide', 'Never', 'Output and replies']) {
      expect(injectionContent).toContain(`\n## ${heading}\n`);
    }
  });

  it('delivers the evidence and repair rules on demand', () => {
    expect(onDemand('knowledge-repair')).toContain('Automatic repairs must be bounded and reversible');
    expect(onDemand('memory')).toContain('does not establish authority');
    expect(onDemand('nexus')).toContain('`UNKNOWN` means assessment is incomplete');
  });

  it('delivers "Task Discovery" on demand, with the discovery quick form in the core', () => {
    expect(onDemand('task-discovery')).toMatch(/^## Task Discovery/m);
    expect(injectionContent).toContain('cleo find "words"');
    expect(onDemand('task-discovery')).toContain('cleo list --parent <id>');
  });
});

// ---------------------------------------------------------------------------
// Command correctness
// ---------------------------------------------------------------------------

describe('CLEO-INJECTION.md — command correctness', () => {
  it('contains "cleo memory observe" (not bare "cleo observe")', () => {
    // Must contain the correct form
    expect(injectionContent).toContain('cleo memory observe');

    // The bare `cleo observe` form should NOT appear as an active command
    // (it may appear historically in comments, but check context)
    const lines = injectionContent.split('\n');
    const bareObserveInstructions = lines.filter((line) => {
      // Skip table rows and markdown formatting
      if (/^\s*\|/.test(line)) return false;
      if (line.trim().startsWith('-')) return false;
      // Check for bare `cleo observe` in code examples or instructions
      return (
        /\bcleo observe\b/.test(line) &&
        !line.includes('cleo memory observe')
      );
    });

    // Should be zero or only in legacy/comment context
    expect(bareObserveInstructions).toHaveLength(0);
  });

  it('sends agents to no RCASD or IVTR verb (T13942)', () => {
    expect(injectionContent).not.toMatch(/cleo orchestrate start/);
    expect(injectionContent).not.toMatch(/cleo lifecycle complete/);
    expect(injectionContent).not.toMatch(/cleo orchestrate ivtr/);
  });

  it('delivers the session commands on demand', () => {
    expect(onDemand('session-commands')).toContain('cleo session status');
  });

  it('contains "cleo show" command', () => {
    expect(injectionContent).toContain('cleo show');
  });

  it('contains "cleo find" command', () => {
    expect(injectionContent).toContain('cleo find');
  });

  it('documents add-batch array input and dry-run count fields (task-creation, on demand)', () => {
    const section = onDemand('task-creation');
    expect(section).toContain('top-level JSON array of task objects');
    expect(section).toContain('/data/wouldCreate');
    expect(section).toContain('/data/insertedCount');
  });

  it('documents docs path policy, strict preflight, and runtime doc kinds (documents, on demand)', () => {
    const section = onDemand('documents');
    expect(section).toContain('repo-relative paths');
    expect(section).toContain('arbitrary external absolute paths');
    expect(section).toContain('cleo docs list-types');
    expect(section).toContain('DocKindRegistry');
    // The canonical-doc write/read triggers stay in the core.
    expect(injectionContent).toContain('cleo docs add <id> <file> --type <kind> --slug <name>');
    expect(injectionContent).toContain('cleo docs fetch <slug>');
  });

  it('uses contract-backed mutate field paths', () => {
    const contract = onDemand('output-contract');
    expect(contract).toContain('/data/created/0');
    expect(contract).toContain('/data/updated/0');
    expect(contract).toContain('/data/deleted/0');
    expect(contract).not.toContain('--field /data/task/id');
    expect(injectionContent).not.toContain('--field /data/task/id');
  });
});

// ---------------------------------------------------------------------------
// Command diversity — at least 6 distinct cleo <verb> patterns
// ---------------------------------------------------------------------------

describe('CLEO-INJECTION.md — command diversity', () => {
  it('contains at least 6 distinct "cleo <verb>" command patterns', () => {
    // Extract all `cleo <word>` patterns (first word after cleo)
    const verbs = new Set<string>();
    const pattern = /\bcleo\s+([a-z][a-z0-9-]*)/g;
    let match: RegExpExecArray | null;

    // eslint-disable-next-line no-cond-assign
    while ((match = pattern.exec(injectionContent)) !== null) {
      verbs.add(match[1]);
    }

    // List them for debugging if needed
    const verbsArray = Array.from(verbs).sort();
    expect(verbs.size).toBeGreaterThanOrEqual(6);
    expect(verbsArray).toContain('show');
    expect(verbsArray).toContain('find');
    expect(verbsArray).toContain('memory');
  });
});

// ---------------------------------------------------------------------------
// Content completeness
// ---------------------------------------------------------------------------

describe('CLEO-INJECTION.md — content completeness', () => {
  it('references Protocol version in header', () => {
    expect(injectionContent).toMatch(/Version:\s*[\d.]+/);
  });

  it('delivers the error table on demand', () => {
    expect(onDemand('error-handling')).toMatch(/^## Error Handling/m);
  });

  it('mentions worktree or isolation pattern', () => {
    // T16506: the worker card carries it; a worker is the one who edits.
    expect(onDemand('card-worker')).toContain("the task's own worktree and branch");
  });
});
