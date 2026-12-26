/**
 * Parity of core/goal/contract with CLEO Goal (open-goal) #69.
 *
 * `fixtures/corpus/` holds every tracked goal.yaml of open-goal at
 * f701d71732eaddc54aea8c4fde5342e1cb1a1800 (bytes unchanged) plus synthetic
 * contracts for workstreams, autonomy.level, autonomy.delegate and CLEO rollup.
 * `fixtures/golden.json` is open-goal's own output for each one, generated
 * with `fixtures/generate-golden.mjs`: the lock, every issue, the sha256 of
 * the parsed contract's JSON (values and key order) and of both renders.
 *
 * @task T15397
 * @task T15463
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { goalContractSchema } from '@cleocode/contracts/goal-contract-schema.js';
import { describe, expect, it } from 'vitest';
import { parseContract } from '../parse.js';
import { renderSystemBlock } from '../render.js';

interface GoldenEntry {
  file: string;
  lock: string;
  issues: { level: string; path: string; message: string }[];
  contractSha256?: string;
  renderSha256?: string;
  renderCleoSha256?: string;
}

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const corpus = join(fixtures, 'corpus');
const golden: { source: { repo: string; commit: string }; entries: GoldenEntry[] } = JSON.parse(
  readFileSync(join(fixtures, 'golden.json'), 'utf8'),
);
const manifest: { source: { commit: string }; files: { file: string }[] } = JSON.parse(
  readFileSync(join(fixtures, 'corpus.manifest.json'), 'utf8'),
);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('goal/v1 parity with open-goal #69 (T15397, T15463)', () => {
  it('golden values come from the recorded open-goal commit and cover the whole corpus', () => {
    expect(golden.source.repo).toBe('open-goal');
    expect(golden.source.commit).toBe('f701d71732eaddc54aea8c4fde5342e1cb1a1800');
    expect(manifest.source.commit).toBe(golden.source.commit);
    const files = readdirSync(corpus)
      .filter((name) => name.endsWith('.goal.yaml'))
      .sort();
    expect(golden.entries.map((e) => e.file)).toEqual(files);
    expect(manifest.files.map((e) => e.file)).toEqual(files);
    expect(golden.entries.filter((e) => e.contractSha256).length).toBeGreaterThanOrEqual(30);
  });

  for (const entry of golden.entries) {
    it(`${entry.file}: lock, issues, contract and render are byte-identical`, () => {
      const text = readFileSync(join(corpus, entry.file), 'utf8');
      const parsed = parseContract(text, { decisions: [] });
      expect(parsed.lock).toBe(entry.lock);
      expect(parsed.issues).toEqual(entry.issues);
      if (!entry.contractSha256) {
        expect(parsed.contract).toBeUndefined();
        return;
      }
      const contract = parsed.contract!;
      expect(sha(JSON.stringify(contract))).toBe(entry.contractSha256);
      expect(sha(renderSystemBlock(contract, parsed.lock))).toBe(entry.renderSha256);
      expect(sha(renderSystemBlock(contract, parsed.lock, '.cleo/goals'))).toBe(
        entry.renderCleoSha256,
      );
      // The published schema accepts every field the parser emits (strict objects).
      const checked = goalContractSchema.safeParse(contract);
      expect(checked.error?.issues ?? []).toEqual([]);
    });
  }

  it('T15877: mirrors open-goal #224 (T407) autonomous unblock instructions for tick harnesses ({ tools: false }) while keeping default renders byte-identical', () => {
    const yaml = readFileSync(join(corpus, 'synthetic__autonomy-standard.goal.yaml'), 'utf8');
    const parsed = parseContract(yaml, { decisions: [] });
    expect(parsed.contract).toBeDefined();
    if (!parsed.contract) return;

    const withTools = renderSystemBlock(parsed.contract, parsed.lock, '.cleo/goals');
    const explicitTools = renderSystemBlock(parsed.contract, parsed.lock, '.cleo/goals', {
      tools: true,
    });
    expect(explicitTools).toBe(withTools);

    const tickRender = renderSystemBlock(parsed.contract, parsed.lock, '.cleo/goals', {
      tools: false,
    });
    expect(tickRender).toContain(
      '- If you are blocked: do NOT stop the goal. Try a workaround and independent work first, and ask the lead or another agent for help (AgentMBX, a worker/subagent, or a CLEO task). Record the blocker with `ocg block --key "<key>" --reason "<what is missing>"`: the goal stays live and the host schedules unblock turns; clear it with `ocg unblock` when resolved. Hard, slow or uncertain work is not blocked.',
    );
    expect(tickRender).toContain(
      '- Do not ask the owner questions during the run. Make the most reasonable reversible choice and record the assumption in your progress summary; if it truly needs an owner decision, record the blocker and keep working around it while the goal stays live.',
    );
    expect(tickRender).not.toContain('call goal_block');

    const delegateYaml = readFileSync(join(corpus, 'synthetic__delegate-rebase.goal.yaml'), 'utf8');
    const delegateParsed = parseContract(delegateYaml, { decisions: [] });
    expect(delegateParsed.contract).toBeDefined();
    if (!delegateParsed.contract) return;
    const delegateTick = renderSystemBlock(
      delegateParsed.contract,
      delegateParsed.lock,
      '.cleo/goals',
      { tools: false },
    );
    expect(delegateTick).toContain('may run them through the owner surface, journaled');
  });
});
