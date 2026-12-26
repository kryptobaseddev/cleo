/**
 * Gate: every skill a spawn prompt or stage guidance names must resolve.
 *
 * `ct-lead` and several LOOM-stage skills are never installed to the data
 * dir, and `resolveSkillPath` / `findSkill` used to search only installed
 * locations — so tier-1 lead spawns printed "Skills not installed" and stage
 * guidance fell back to a stub. Install selection must not decide whether a
 * spawn prompt can read a protocol it names (T12646).
 *
 * Each test starts with an empty skills root and project. Stale copies
 * are installed only inside that test's sandbox.
 *
 * @task T12646
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../../__tests__/test-cleanup.js';
import {
  buildStageGuidance,
  STAGE_SKILL_MAP,
  TIER_0_SKILLS,
} from '../../lifecycle/stage-guidance.js';
import type { Stage } from '../../lifecycle/stages.js';
import { findSkill } from '../../skills/discovery.js';
import { resolveSkillLocation, resolveSkillPath } from '../../skills/skill-paths.js';
import { resolveBundledSkillsDir } from '../../skills/skill-root.js';
import { buildTierSkillExcerpts } from '../spawn-prompt.js';

const SPAWN_PROMPT_SOURCE = fileURLToPath(new URL('../spawn-prompt.ts', import.meta.url));

/** Skill names spawn-prompt.ts passes to a resolver as string literals. */
function spawnPromptSkillLiterals(): string[] {
  const source = readFileSync(SPAWN_PROMPT_SOURCE, 'utf-8');
  const names = new Set<string>();
  for (const m of source.matchAll(/(?:loadSkillExcerpt|resolveSkillPath)\(\s*'([a-z0-9-]+)'/g)) {
    names.add(m[1] as string);
  }
  return [...names];
}

let home: string;
let emptyProject: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'skill-resolution-home-'));
  emptyProject = join(home, 'project');
  mkdirSync(emptyProject);
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_SKILL_SOURCE', undefined);
  vi.stubEnv('CLEO_SKILL_PATH', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDirSync(home);
});

function installSkill(name: string, content: string) {
  const dir = join(home, 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), content);
}

describe('spawn-prompt / stage-guidance skill resolution (T12646)', () => {
  it('finds the bundled @cleocode/skills directory', () => {
    expect(resolveBundledSkillsDir()).not.toBeNull();
  });

  it('extracts the skill literals spawn-prompt.ts resolves', () => {
    // Guards the extractor itself: an empty list would make the gate vacuous.
    expect(spawnPromptSkillLiterals()).toEqual(
      expect.arrayContaining(['ct-cleo', 'ct-lead', 'ct-orchestrator']),
    );
  });

  it('every skill spawn-prompt.ts names resolves with nothing installed', () => {
    const unresolved = spawnPromptSkillLiterals().filter(
      (name) => resolveSkillPath(name, emptyProject) === null,
    );
    expect(unresolved).toEqual([]);
  });

  it('every stage-guidance skill resolves with nothing installed', () => {
    const names = [...new Set([...Object.values(STAGE_SKILL_MAP), ...TIER_0_SKILLS])];
    const unresolved = names.filter(
      (name) => findSkill(name, emptyProject, { includeBundled: true }) === null,
    );
    expect(unresolved).toEqual([]);
  });

  it('stage guidance loads real skill content for every stage', () => {
    const fallbacks = (Object.keys(STAGE_SKILL_MAP) as Stage[]).filter(
      (stage) => buildStageGuidance(stage, emptyProject).source !== 'skills',
    );
    expect(fallbacks).toEqual([]);
  });

  it('tier-1 lead and tier-2 excerpts carry their skills, not the not-installed notice', () => {
    const lead = buildTierSkillExcerpts(1, 'lead', emptyProject);
    expect(lead).not.toContain('Skills not installed');
    expect(lead).toContain('### ct-lead');
    expect(lead).toContain('### ct-orchestrator (review and handoff)');
    expect(lead).not.toContain('### ct-cleo');

    const orchestrator = buildTierSkillExcerpts(2, 'orchestrator', emptyProject);
    expect(orchestrator).toContain('### ct-cleo');
    expect(orchestrator).toContain('### ct-orchestrator');
  });

  it('selects complete no-hands lead sections within the shared byte budget (T15670)', () => {
    const lead = buildTierSkillExcerpts(1, 'lead', emptyProject);

    expect(Buffer.byteLength(lead, 'utf8')).toBeLessThanOrEqual(6000);
    expect(lead).toContain('#### Operational Rules');
    expect(lead).toContain('Name your mailbox BEFORE spawn');
    expect(lead).toContain('Parallel fanout');
    expect(lead).toContain('Convergence over polling');
    expect(lead).toContain(`cleo orchestrate roll-up "\${EPIC}" --wave "\${WAVE}" --json`);
    expect(lead).toContain('#### PR review');
    expect(lead).toContain('cleo review verdict');
    expect(lead).toMatch(/^### ct-orchestrator [\s\S]+^#### Handoff Chain Protocol$/m);
    expect(lead).not.toMatch(/^## (?!Skill Excerpts)|references\//m);
    expect(lead).not.toMatch(/signing broker|broker\.sock/i);
    expect(lead).not.toContain('excerpt — full skill at');
    expect(lead).not.toMatch(/pnpm (biome|run build)|cleo complete/);
  });

  it('replaces stale installed skills with the matching bundled sections (T15670)', () => {
    installSkill('ct-lead', '## Operational Rules\nOld rules');
    installSkill('ct-orchestrator', '## Handoff Chain Protocol\nOld handoff');
    expect(resolveSkillLocation('ct-lead', emptyProject)?.origin).toBe('caamp');
    const lead = buildTierSkillExcerpts(1, 'lead', emptyProject);
    expect(lead).toContain('Name your mailbox BEFORE spawn');
    expect(lead).toContain('#### Completion drain');
    expect(lead).toContain('cleo review verdict');
    expect(lead).toContain('manifest-mediated handoffs');
    expect(lead).toContain('@cleocode/skills');
    expect(lead).not.toMatch(/not installed|Old rules|Old handoff/i);
    expect(Buffer.byteLength(lead)).toBeLessThanOrEqual(6000);
  });

  it('keeps available sections and names the renamed heading when fallback is disabled', () => {
    vi.stubEnv('CLEO_SKILL_SOURCE', 'caamp');
    installSkill(
      'ct-orchestrator',
      '#### Review PRs\nOld review\n## Handoff Chain Protocol\nLocal handoff',
    );
    const lead = buildTierSkillExcerpts(1, 'lead', emptyProject);
    expect(lead).toContain('Local handoff');
    expect(lead).toMatch(/missing.*PR review/i);
    expect(lead).not.toMatch(/Old review|@cleocode\/skills|not installed/i);
  });

  it('matches CRLF headings with trailing spaces and ignores headings inside indented fences', () => {
    // One renamed heading in ct-lead must not replace a complete local ct-orchestrator.
    installSkill(
      'ct-lead',
      '## Core Identity (IMMUTABLE)\n## Operational Rules\n### 2. Parallel Fanout (one batch)\n#### Old drain',
    );
    installSkill(
      'ct-orchestrator',
      [
        '  ~~~md',
        '#### PR review',
        'Decoy',
        '  ~~~',
        '#### PR review  ',
        'Local review',
        '  ````md',
        '  ```',
        '## Example',
        '  ````',
        'Still review',
        '#### No-PR completion',
        'Worker ritual',
        '## Handoff Chain Protocol  ',
        'Local handoff',
        '> Details: `references/handoff.md`',
      ].join('\r\n'),
    );
    const lead = buildTierSkillExcerpts(1, 'lead', emptyProject);
    expect(lead).toContain('#### Completion drain');
    expect(lead).not.toContain('Old drain');
    expect(lead).toContain('#### PR review\nLocal review');
    expect(lead).toContain('Still review');
    expect(lead).toContain('#### Handoff Chain Protocol\nLocal handoff');
    expect(lead).not.toMatch(/Decoy|Worker ritual|references\/|\r/);
  });

  it('omits an oversized section whole and counts the notice against the UTF-8 cap', () => {
    installSkill(
      'ct-orchestrator',
      `#### PR review\nStart ${'界'.repeat(2100)} End\n## Handoff Chain Protocol\nSmall handoff`,
    );
    const lead = buildTierSkillExcerpts(1, 'lead', emptyProject);
    expect(Buffer.byteLength(lead)).toBeLessThanOrEqual(6000);
    expect(lead).toMatch(/omitted.*6,000.byte/i);
    expect(lead).not.toMatch(/#### PR review|界/);
    expect(lead).toContain('Small handoff');
    expect(lead).toContain('Name your mailbox BEFORE spawn');
  });

  it('says when it used the bundled copy', () => {
    expect(resolveSkillLocation('ct-lead', emptyProject)?.origin).toBe('bundled');
    expect(findSkill('ct-lead', emptyProject, { includeBundled: true })?.source).toBe('bundled');

    const guidance = buildStageGuidance('implementation', emptyProject);
    expect(guidance.bundledSkills).toEqual(['ct-task-executor', 'ct-cleo', 'ct-orchestrator']);
    expect(guidance.prompt).toContain('Not installed in this environment');

    expect(buildTierSkillExcerpts(1, 'lead', emptyProject)).toContain('@cleocode/skills');
  });

  it('findSkill without includeBundled still finds installed skills only (playbook routing)', () => {
    expect(findSkill('ct-lead', emptyProject)).toBeNull();
  });

  it.each(['caamp', 'embedded'])('CLEO_SKILL_SOURCE=%s disables the bundled fallback', (mode) => {
    vi.stubEnv('CLEO_SKILL_SOURCE', mode);
    expect(resolveSkillPath('ct-lead', emptyProject)).toBeNull();
    expect(findSkill('ct-lead', emptyProject, { includeBundled: true })).toBeNull();
    expect(buildStageGuidance('implementation', emptyProject).source).toBe('fallback');
    expect(buildTierSkillExcerpts(1, 'lead', emptyProject)).not.toMatch(/not installed/i);
  });
});
