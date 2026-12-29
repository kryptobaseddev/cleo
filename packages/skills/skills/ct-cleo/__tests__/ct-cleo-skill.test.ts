/**
 * Regression tests for ct-cleo/SKILL.md (SKILL-14).
 *
 * Asserts that all required protocol markers are present in the skill file,
 * protecting against content drift as the file evolves.
 *
 * SKILL.md points at the protocol instead of repeating it (T9148, T16547). A
 * rule that lives in CLEO-REFERENCE.md or in one of the skill's own
 * references/ files is checked there, and SKILL.md must name that place.
 *
 * @task T808
 * @task T16547
 * @skill-version SKILL-14
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const thisFile = fileURLToPath(import.meta.url);

/** Absolute path to the ct-cleo skill root directory */
const skillRoot = resolve(dirname(thisFile), '..');

/** Full path to the SKILL.md file under test */
const skillPath = join(skillRoot, 'SKILL.md');

/** Read once — all assertions operate on this string */
const skillContent = readFileSync(skillPath, 'utf-8');

/** Relationships, hierarchy, criteria, sagas and WorkGraph (moved by T16547) */
const taskModel = readFileSync(join(skillRoot, 'references', 'task-model.md'), 'utf-8');

/** The sections `cleo briefing inject --section <name>` prints */
const protocolReference = readFileSync(
  resolve(skillRoot, '../../../core/templates/CLEO-REFERENCE.md'),
  'utf-8',
);

// ---------------------------------------------------------------------------
// Required structural elements (post-T9148 thin-pointer design)
// ---------------------------------------------------------------------------

describe('ct-cleo SKILL.md — thin-pointer structure (post-T9148)', () => {
  it('has a Quick Reference table or section', () => {
    expect(skillContent).toContain('Quick Reference');
  });

  it('points to CLEO-INJECTION.md canonical source', () => {
    expect(skillContent).toContain('CLEO-INJECTION.md');
  });

  it('names every protocol section and every file in references/', () => {
    expect(skillContent).toContain('cleo briefing inject --section <name>');
    const sections = [
      ...protocolReference.matchAll(/^<!-- CLEO-INJECTION:section=([a-z][a-z0-9-]*) -->$/gm),
    ].map((m) => m[1]);
    expect(sections.length).toBeGreaterThan(15);
    for (const name of sections) expect(skillContent, name).toContain(`\`${name}\``);
    for (const name of readdirSync(join(skillRoot, 'references')))
      expect(skillContent, name).toContain(`\`references/${name}\``);
  });

  it('keeps the parts that moved out of it reachable (T16547)', () => {
    const reference = (name: string): string =>
      readFileSync(join(skillRoot, 'references', name), 'utf-8');
    for (const text of ['handoffState=held', 'E_SESSION_UNBOUND', 'cleo session job hold <id>'])
      expect(reference('session-protocol.md')).toContain(text);
    for (const text of ['cleo memory decision-store', 'cleo memory lesson-replace'])
      expect(reference('memory.md')).toContain(text);
    expect(reference('decide.md')).toContain('cleo decide config --provider');
    for (const text of ['--acknowledge-loss', 'E_REPAIR_ACTOR', 'nexus.autoRefresh.maxFiles'])
      expect(protocolReference).toContain(text);
  });
});

// ---------------------------------------------------------------------------
// Command usage correctness (SKILL-11 / SKILL-12)
// ---------------------------------------------------------------------------

describe('ct-cleo SKILL.md — command correctness', () => {
  it('uses "cleo memory observe" not bare "cleo observe" for memory writes', () => {
    // Must contain the correct form
    expect(skillContent).toContain('cleo memory observe');

    // The bare `cleo observe` form should only appear as a deprecated anti-pattern
    // in a table row (prefixed with `| `), never as an instruction to execute.
    const lines = skillContent.split('\n');
    const badLines = lines.filter((line) => {
      if (/^\s*\|/.test(line)) return false;
      return /\bcleo observe\b/.test(line);
    });
    expect(badLines).toHaveLength(0);
  });

  it('references cleo orchestrate spawn (the canonical spawn command)', () => {
    expect(skillContent).toContain('cleo orchestrate spawn');
  });

  it('leaves batch input, receipts and docs paths to the protocol reference', () => {
    expect(protocolReference).toContain('file is a top-level JSON array of task objects');
    for (const pointer of ['created/0', 'updated/0', 'deleted/0', 'wouldCreate'])
      expect(protocolReference).toContain(`/data/${pointer}`);
    expect(protocolReference).toContain('`/data/insertedCount` remains `0`');
    expect(protocolReference).toContain('never arbitrary external absolute paths');
    expect(protocolReference).toContain('cleo docs list-types');
    expect(protocolReference).toContain('DocKindRegistry');
    expect(skillContent).not.toContain('--field /data/task/id');
  });
});

// ---------------------------------------------------------------------------
// Command diversity — at least 4 distinct cleo <verb> patterns
// ---------------------------------------------------------------------------

describe('ct-cleo SKILL.md — command diversity', () => {
  it('contains at least 4 distinct "cleo <verb>" command patterns', () => {
    const verbs = new Set<string>();
    const pattern = /\bcleo\s+([a-z][a-z0-9-]*)/g;
    let match: RegExpExecArray | null;

    // eslint-disable-next-line no-cond-assign
    while ((match = pattern.exec(skillContent)) !== null) {
      verbs.add(match[1]);
    }

    expect(verbs.size).toBeGreaterThanOrEqual(4);
  });
});

// ---------------------------------------------------------------------------
// Phase coverage — section names are emittable (post-T9148 pointer design)
// ---------------------------------------------------------------------------

describe('ct-cleo SKILL.md — phase coverage via emittable sections', () => {
  it('mentions pre-complete gate section (emittable via cleo briefing inject)', () => {
    expect(skillContent).toContain('pre-complete-gate');
  });

  it('mentions the role cards (entry point per role, T16506)', () => {
    for (const card of ['card-worker', 'card-reviewer', 'card-lead']) {
      expect(skillContent).toContain(card);
    }
  });

  it('mentions orchestration section (orchestrate commands)', () => {
    expect(skillContent).toContain('orchestration');
  });

  it('mentions task-creation section (task creation guidance)', () => {
    expect(skillContent).toContain('task-creation');
  });

  it('mentions session-commands section (how a session binds)', () => {
    expect(skillContent).toContain('session-commands');
  });

  it('mentions task-relationships section (PM-Core V2 relationship systems)', () => {
    expect(skillContent).toContain('task-relationships');
  });
});

// ---------------------------------------------------------------------------
// PM-Core V2 doctrine coverage (T10645)
// ---------------------------------------------------------------------------

describe('ct-cleo references/task-model.md — PM-Core V2 doctrine (T10645)', () => {
  it('documents PM-Core V2 task hierarchy with type=saga canonical', () => {
    expect(taskModel).toContain('PM-Core V2');
    expect(taskModel).toContain('ADR-088');
    // Table shows `saga` as the type value in the hierarchy table
    expect(taskModel).toMatch(/`saga`/);
    expect(taskModel).toContain('parent_id');
  });

  it('documents I1 containment invariant (parent_id is only containment edge)', () => {
    expect(taskModel).toContain('containment edge');
    expect(taskModel).toContain('I1');
  });

  it('documents I3 non-containment invariant (task_relations is secondary only)', () => {
    expect(taskModel).toContain('I3');
    expect(taskModel).toContain('MUST NOT satisfy containment');
  });

  it('documents Saga operations via parent_id containment', () => {
    expect(taskModel).toContain('cleo orchestrate ready <sagaId>');
    expect(taskModel).toContain('cleo orchestrate waves <sagaId>');
    expect(taskModel).toContain('cleo saga rollup <sagaId>');
  });

  it('does NOT present task_relations.groups as active hierarchy guidance', () => {
    // Migration context references (e.g. "T10638 migration removes legacy groups")
    // are acceptable; active guidance must not recommend groups for hierarchy.
    // Must contain explicit anti-groups guidance.
    expect(taskModel).toMatch(/not.*task_relations\.groups|Do not use.*task_relations\.groups/);
    expect(taskModel).not.toMatch(/^[^#]*use.*task_relations\.groups.*for hierarchy/);
  });

  it('documents Task Context subsystem (T10629/T10630/T10631)', () => {
    expect(taskModel).toContain('Task Context');
    expect(taskModel).toContain('T10629');
    expect(taskModel).toContain('cleo context');
  });

  it('documents WorkGraph scaffold subsystem (T10632/T10633/T10634)', () => {
    expect(taskModel).toContain('WorkGraph');
    expect(taskModel).toContain('T10632');
    expect(taskModel).toContain('cleo workgraph validate');
    expect(taskModel).toContain('cleo workgraph apply');
  });

  it('documents Completion Criteria with typed ACs (child_task / text / evidence_bound)', () => {
    expect(taskModel).toContain('child_task');
    expect(taskModel).toContain('evidence_bound');
    expect(taskModel).toContain('typed acceptance criteria');
    expect(taskModel).toContain('T10639');
  });

  it('indicates T10638 migration removed legacy groups hierarchy reads', () => {
    expect(taskModel).toContain('T10638');
  });

  it('documents epic-level fallback for saga orchestrate', () => {
    expect(taskModel).toContain('cleo saga members');
    expect(taskModel).toMatch(/[Ee]pic-level/);
  });
});
