#!/usr/bin/env bun
// Regenerates golden.json from open-goal's own goal/v1 parser and renderer
// (cleocode T15397, ADR-097 A1 section 3). Run with Bun from this directory:
//
//   OPEN_GOAL=~/projects/open-goal bun generate-golden.mjs
//
// Bun matches open-goal's runtime: its parser reads YAML with Bun.YAML there.
// Hashes keep the file small; print a full render with
//   bun -e "..." against open-goal to diff a mismatch.
// The parity test re-derives every value with core/goal/contract on Node
// (the portable yaml package) and compares byte for byte.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.OPEN_GOAL;
if (!root) throw new Error('set OPEN_GOAL to an open-goal checkout');
const { parseContract } = await import(join(root, 'src/contract/parse.ts'));
const { renderSystemBlock } = await import(join(root, 'src/contract/render.ts'));
const here = import.meta.dir;
const corpus = join(here, 'corpus');
const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const sha = (text) => createHash('sha256').update(text).digest('hex');

const entries = readdirSync(corpus)
  .filter((name) => name.endsWith('.goal.yaml'))
  .sort()
  .map((name) => {
    const text = readFileSync(join(corpus, name), 'utf8');
    const parsed = parseContract(text, { decisions: [] });
    const entry = { file: name, lock: parsed.lock, issues: parsed.issues };
    if (!parsed.contract) return entry;
    const render = renderSystemBlock(parsed.contract, parsed.lock, '.opencode/goals');
    const renderCleo = renderSystemBlock(parsed.contract, parsed.lock, '.cleo/goals');
    return {
      ...entry,
      // sha256 of JSON.stringify(contract): pins every value AND the key order.
      contractSha256: sha(JSON.stringify(parsed.contract)),
      renderSha256: sha(render),
      renderCleoSha256: sha(renderCleo),
    };
  });

const golden = { source: { repo: 'open-goal', commit, runtime: `bun ${Bun.version}` }, entries };
writeFileSync(join(here, 'golden.json'), `${JSON.stringify(golden, null, 2)}\n`);
console.log(`golden.json: ${entries.length} contracts from open-goal ${commit}`);
