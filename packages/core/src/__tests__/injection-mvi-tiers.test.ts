/**
 * Test CLEO-INJECTION.md template structure and size budgets.
 *
 * Validates the template:
 * 1. Has the current version, equal to the ct-cleo skill and the reference
 * 2. Carries every rule an agent needs on every turn, once
 * 3. Uses `cleo` prefix exclusively (no `ct` prefix, no MCP syntax)
 * 4. Points at a role card for worker, reviewer and lead
 * 5. Stays within 1,100 tokens, each card within 350 (T16506)
 * 6. Splits into an always-loaded core (CLEO-INJECTION.md) and an on-demand
 *    reference (CLEO-REFERENCE.md) whose sections every core pointer resolves
 *
 * @task T5096
 * @task T16506 (short text and role cards)
 * @task T12580 (core/on-demand split; retention clauses judged over core + reference)
 * @task T882 (v2.6.0 bumped cap to 250 lines to accommodate the "Spawn Prompt Contents" section)
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEncoding } from 'js-tiktoken';
import { describe, expect, it } from 'vitest';

const thisFile = fileURLToPath(import.meta.url);
const corePackageRoot = resolve(dirname(thisFile), '..', '..');
const injectionPath = join(corePackageRoot, 'templates', 'CLEO-INJECTION.md');
const referencePath = join(corePackageRoot, 'templates', 'CLEO-REFERENCE.md');

const templateExists = existsSync(injectionPath);

/** Section anchor names declared in a template, in order. */
function sectionNames(text: string): string[] {
  return [...text.matchAll(/<!-- CLEO-INJECTION:section=([a-z0-9-]+) -->/g)].map(
    (m) => m[1] as string,
  );
}

describe('CLEO-INJECTION CLI-only template', () => {
  /** Always-loaded core: every session and every tier-1 spawn prompt pays for it. */
  const content = templateExists ? readFileSync(injectionPath, 'utf-8') : '';
  /** On-demand reference: `cleo briefing inject --section <name>`, tier-2 embed. */
  const reference = existsSync(referencePath) ? readFileSync(referencePath, 'utf-8') : '';
  /** Everything an agent can reach: facts may move to the reference, never vanish. */
  const reachable = `${content}\n${reference}`;

  it('template file exists at templates/CLEO-INJECTION.md', () => {
    expect(templateExists).toBe(true);
  });

  describe('Version and identity', () => {
    it('declares a release version matching the packaged protocol skill', () => {
      const version = /^Version: ((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)) \|/m.exec(
        content,
      )?.[1];
      expect(version).toBeDefined();
      const skill = readFileSync(
        join(corePackageRoot, '..', 'skills', 'skills', 'ct-cleo', 'SKILL.md'),
        'utf-8',
      );
      expect(/^ {2}version: (.+)$/m.exec(skill)?.[1]).toBe(version);
      expect(/^Version: (\S+) \|/m.exec(reference)?.[1]).toBe(version);
    });

    it('shows the command form and where the flags are', () => {
      expect(content).toContain('cleo <command> [args]');
      expect(content).toContain('cleo <command> --help');
    });
  });

  describe('Contains essential sections', () => {
    it.each([
      [
        'work loop',
        '## Work loop',
        [
          'cleo briefing',
          'cleo resume',
          'cleo next',
          'cleo show <id> --full',
          'cleo claim <id>',
          'cleo find',
          'cleo complete <id>',
        ],
      ],
      [
        'where a record goes',
        '## Record it in CLEO',
        [
          '--note',
          '--waiting-on',
          'cleo review add',
          'cleo memory observe',
          'cleo docs update <slug>',
          'cleo docs fetch <slug>',
        ],
      ],
      [
        'ask or decide',
        '## Ask or decide',
        ['cleo ask <id> --request', '--take-over', '--force-claim'],
      ],
      [
        'never',
        '## Never',
        ['.cleo/*.db', 'lifecycle.stageGate', '`cleo init` in a known project', 'may have moved'],
      ],
      ['output', '## Output and replies', ['--field /data/', '`fix`']],
    ])('includes %s', (_name, heading, parts) => {
      const from = content.indexOf(heading);
      expect(from).toBeGreaterThan(-1);
      const end = content.indexOf('\n## ', from + 1);
      const body = content.slice(from, end === -1 ? undefined : end);
      for (const part of parts) expect(body).toContain(part);
    });

    it('keeps the moved detail on demand', () => {
      for (const heading of [
        '## Task Discovery',
        '## Session Commands',
        '## CLI Output Contract',
        '## Error Handling',
        '## Pre-Complete Gate Ritual',
        '### New, restored or migrated computer',
      ]) {
        expect(reference).toContain(heading);
      }
    });

    it('includes Memory (BRAIN)', () => {
      expect(reference).toContain('## Memory (BRAIN)');
      expect(reference).toContain('cleo memory find');
      expect(reference).toContain('cleo memory timeline');
      expect(reference).toContain('cleo memory fetch');
      // v2.4.1: corrected from bare `cleo observe` to actual CLI command
      expect(content).toContain('cleo memory observe');
    });

    it('sizes work without time estimates', () => {
      expect(content).toContain('Size small, medium or large; no time estimates');
    });
  });

  describe('CLI-only — no legacy MCP or ct syntax', () => {
    it('does not use ct prefix for commands', () => {
      expect(content).not.toMatch(/`ct /);
    });

    it('does not contain MCP query/mutate syntax', () => {
      expect(content).not.toContain('query({');
      expect(content).not.toContain('mutate({');
      expect(content).not.toContain('orchestrate.bootstrap');
    });

    it('does not contain TIER markers', () => {
      expect(content).not.toMatch(/<!-- TIER:\w+ -->/);
    });

    it('does not contain removed standard/orchestrator content', () => {
      expect(content).not.toContain('## RCASD-IVTR+C');
      expect(content).not.toContain('ORC-001');
      expect(content).not.toContain('## Spawn Pipeline');
    });
  });

  describe('Role cards (T16506)', () => {
    it.each([
      'card-worker',
      'card-reviewer',
      'card-lead',
    ])('names %s, which the reference holds', (card) => {
      expect(content).toContain(card);
      expect(sectionNames(reference)).toContain(card);
    });
  });

  describe('Mandatory protocol semantics survive compact delivery', () => {
    it.each([
      injectionPath,
      referencePath,
      ...[
        'ct-cleo/SKILL.md',
        'ct-lead/SKILL.md',
        'ct-orchestrator/SKILL.md',
        'ct-orchestrator/references/autonomous-operation.md',
        'ct-orchestrator/references/SUBAGENT-PROTOCOL-BLOCK.md',
      ].map((path) => join(corePackageRoot, '..', 'skills', 'skills', path)),
    ])('reserves only live force-claims for the owner in %s (T15810)', (path) => {
      const text = readFileSync(path, 'utf8').replace(/\s+/g, ' ');
      expect(text).not.toContain('force/takeOver');
      expect(text).toContain('cleo claim <id> --take-over');
      expect(text).toMatch(/expired lease.*ended or provably dead/i);
      expect(text).toMatch(/record why.*without asking the owner/i);
      expect(text).toMatch(/--force-claim.*live lease.*live (holder|session).*owner decision/i);
    });

    it.each([
      {
        rule: 'authority and static-analysis limitations',
        clauses: [
          /Recency or similarity alone does not establish authority/,
          /`UNKNOWN` means assessment is incomplete; `NONE` means no impact detected/,
          /Static analysis cannot prove all runtime callers/,
          /Preserve historical handoffs and present corrections separately/,
        ],
      },
      {
        rule: 'projection and population disclosure',
        clauses: [
          /`_withheld` maps omitted fields to UTF-8 content bytes/,
          /Budgeting preserves coverage, diagnostic failures, authority corrections and pending repair facts before examples/,
          /List\/find default to excluding archived rows/,
          /`data.population` separates matched\/returned counts and archive scope/,
        ],
      },
      {
        rule: 'mutation outcomes and safe retry',
        clauses: [
          /An impossible internal mutation budget rejects before execution/,
          /`_budgetEnforcement.withinBudget: false`; overflow does not mean rollback/,
          /Never retry a killed mutation blindly/,
          /a MISS proves nothing until (?:the writer|it) exits/,
          /Deletion is a soft archive/,
          /`--force` alone (?:preserves them as orphaned tasks|orphans children) and permits dependents/,
        ],
      },
      {
        rule: 'canonical acceptance and transactional control evidence',
        clauses: [
          /Array entries preserve literal pipes and quoted unions/,
          /nonstring entries or malformed explicit JSON arrays reject the whole mutation/,
          /never split historical records without original-input provenance and a guarded repair receipt/,
          /failed writes leave no committed receipt/,
        ],
      },
      {
        rule: 'gate evidence and parent protection',
        clauses: [
          /Documentation-only PRs cannot implement a code-fix task/,
          /Record `testsPassed` and `qaPassed` separately with actual verification results and explicit criterion links/,
          /changed criteria require fresh evidence/,
          /a child waiver does not waive parent criteria/,
        ],
      },
      {
        rule: 'guarded repair and model-independent learning',
        clauses: [
          /Automatic repairs must be bounded and reversible/,
          /owner decisions stay explicit/,
          /No background LLM is required for repair/,
          /Lessons default to global\. Use `--type lesson --scope project` for project rules/,
          /Avoid empty completion traces/,
        ],
      },
      {
        rule: 'agents decide routine choices; closed-list owner questions use the ask tool (T12481, T15553)',
        clauses: [
          /Decide routine choices yourself \(non-author review, `ct-council`\), record why and proceed/,
          /Ask ONLY for: money or spend; irreversible harm or data loss on ANY data, the owner's own included \(force or destructive operations, [^)]*\); secrets or credentials; owner-reserved items: branch-protection or deploy bypasses/,
          /then the ask tool with 2-4 options, recommended first, each with its trade-off/,
          /Never ask in prose/,
          /Subagents never ask the human; they return the question and options to their orchestrator/,
          /park it with `cleo ask <id> --request '<question JSON>'`, then the ask tool/,
          /No reply: `cleo next`/,
          /cleo ask answer <decisionId> --option <label> --via ask-tool/,
        ],
      },
    ])('retains $rule', ({ clauses }) => {
      const text = reachable.replace(/\s+/g, ' ');
      for (const clause of clauses) expect(text).toMatch(clause);
    });

    // Rules an agent needs on EVERY turn must not be one command away.
    it.each([
      /\*\*Ask the owner\.\*\*/,
      /ANY data, the owner's own included/,
      /Never ask in prose/,
      // T13421: the answer-first reply rule governs every reply.
      /\*\*Reply lean\.\*\* Answer first, then needed evidence and what is unverified/,
      /Report when done or when you need an owner decision/,
      /an old record as current without checking/,
      /Retry a killed write .* blindly/,
      /A miss proves nothing until the writer exits/,
      /Claim proof you did not run, review your own work/,
      /`UNKNOWN` or empty is not "no impact"/,
      // T16351: which mail reaches another agent; the full rule is in `orchestration`.
      /your harness's own tool for subagents and teammates; project AgentMBX \(`mbx_\*`\) for other agents, not Orca mail/,
    ])('keeps %s in the always-loaded core', (clause) => {
      expect(content.replace(/\s+/g, ' ')).toMatch(clause);
    });
  });

  it('the reference keeps the full message rule (T16351)', () => {
    expect(reference).toMatch(
      /Subagents and teammates of one harness: built-in tool or return the result\. Other agents: project AgentMBX \(`mbx_\*`\) first; no mailbox: read the task result, then assign a newly named agent/,
    );
    expect(reference).toContain("Orca workers' final report: CLEO bridge only");
  });

  it('the ct-cleo description matches a request to message another agent (T16351)', () => {
    const skill = readFileSync(
      join(corePackageRoot, '..', 'skills', 'skills', 'ct-cleo', 'SKILL.md'),
      'utf-8',
    );
    const description = /^description: (.*)$/m.exec(skill)?.[1] ?? '';
    expect(description).toMatch(/ask, tell, message.*another agent.*project AgentMBX first/);
    expect(skill).toMatch(
      /subagents and teammates of one harness session .* built-in message tool or return the result/,
    );
    expect(skill).toMatch(/Orca workers still hand their final report to the CLEO bridge/);
  });

  describe('Core / on-demand split (T12580)', () => {
    it('ships the on-demand reference beside the core', () => {
      expect(reference.length).toBeGreaterThan(0);
    });

    it('every section the core names and every row of the routing table resolves', () => {
      const referenceSections = new Set(sectionNames(reference));
      const line = /^- More, by .*: ([a-z, -]+)\./m.exec(content)?.[1] ?? '';
      const named = [
        ...line.split(', '),
        ...[...content.matchAll(/--section ([a-z][a-z-]+)/g)].map((m) => m[1] as string),
      ];
      expect(named).toEqual(
        expect.arrayContaining(['task-creation', 'card-worker', 'data-location']),
      );
      for (const name of named) expect(referenceSections, name).toContain(name);
      // The error for a moved project names `cleo init`, which would make an empty store.
      expect(content).toMatch(/no `--force`\. Known project not found, .*--section data-location/);
      expect(reference).toMatch(
        /In a known project never run `cleo init`, even when the error names it/,
      );
      // The table stands above the first section: first column names, second says when.
      const table = reference
        .slice(0, reference.indexOf('<!-- CLEO-INJECTION:section='))
        .split('\n')
        .filter((row) => row.startsWith('| `'))
        .flatMap((row) =>
          [...(row.split('|')[1] ?? '').matchAll(/`([a-z][a-z0-9-]+)`/g)].map(
            (m) => m[1] as string,
          ),
        );
      expect(table.sort()).toEqual([...referenceSections].sort());
    });

    it('no section name is declared in both files', () => {
      const core = new Set(sectionNames(content));
      for (const name of sectionNames(reference)) expect(core, name).not.toContain(name);
    });

    it('the pointer command is the one documented in the core', () => {
      expect(content).toContain('cleo briefing inject --section <name>');
    });

    it('the reference is never @-referenced, so no harness auto-loads it', () => {
      expect(reachable).not.toMatch(/^@.*CLEO-REFERENCE\.md/m);
    });
  });

  describe('Template size', () => {
    const tokens = (text: string): number => getEncoding('cl100k_base').encode(text).length;

    it('the always-loaded text stays within 1,100 cl100k tokens (T16506)', () => {
      const count = tokens(content);
      expect(
        count,
        `CLEO-INJECTION.md has ${count} tokens against a cap of 1,100. Every session and every ` +
          'tier-1 spawn prompt pays for it. It holds only what an agent needs on every turn; ' +
          'steps of one role belong in a card, detail in a section of CLEO-REFERENCE.md, and a ' +
          'rule the tool can state in its error belongs in that error. Shorten something before ' +
          'you add a line.',
      ).toBeLessThanOrEqual(1100);
      expect(count).toBeGreaterThan(500);
    });

    it('ct-cleo SKILL.md stays within 2,000 tokens (T16547)', () => {
      const skill = readFileSync(
        join(corePackageRoot, '..', 'skills', 'skills', 'ct-cleo', 'SKILL.md'),
        'utf-8',
      );
      // 9,744 on 2026-12-29. Detail belongs in CLEO-REFERENCE.md or the skill's references/.
      expect(tokens(skill)).toBeLessThanOrEqual(2000);
    });

    it.each(['card-worker', 'card-reviewer', 'card-lead'])('%s stays within 350 tokens', (card) => {
      const open = `<!-- CLEO-INJECTION:section=${card} -->`;
      const body = reference.slice(
        reference.indexOf(open) + open.length,
        reference.indexOf(`<!-- /CLEO-INJECTION:section=${card} -->`),
      );
      expect(tokens(body)).toBeGreaterThan(100);
      expect(tokens(body)).toBeLessThanOrEqual(350);
    });
  });

  describe('Spawn Prompt Contents (T882 / v2.6.0)', () => {
    it('documents the spawn prompt tier system', () => {
      expect(reference).toContain('Spawn Prompt Contents');
      expect(reference).toContain('tier 0');
      expect(reference).toContain('tier 1');
      expect(reference).toContain('tier 2');
    });

    it('lists the required sections every spawn prompt contains', () => {
      expect(reference).toContain('## Task Identity');
      expect(reference).toContain('## File Paths');
      expect(reference).toContain('## Session Linkage');
      expect(reference).toContain('## Stage-Specific Guidance');
      expect(reference).toContain('## Evidence-Based Gate Ritual');
      expect(reference).toContain('## Quality Gates');
      expect(reference).toContain('## Return Format Contract');
    });
  });
});
