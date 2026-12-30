/**
 * Memory supersede-repair jobs in `cleo doctor knowledge` (T15660).
 *
 * Covers:
 * - AC1: dry run, receipt and rollback through the durable knowledge-repair lifecycle
 * - AC2: structural link defects (D11208) repaired automatically; the intact D11157 link
 *   removed only on a sourced review and then not proposed again; declared pairs listed
 * - AC3: wording never changes a link: low-overlap, similarity-only and extractor-inferred
 *   pairs are listed with `proposedAction: null`
 * - AC4: session summaries that say nothing merged with a receipt and exact rollback, and
 *   summaries with content of their own kept
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KnowledgeRepairProposal } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../../__tests__/test-cleanup.js';
import { memoryDecisionStore } from '../../memory/engine-compat.js';
import {
  repairObservationLinks,
  rollbackObservationSupersede,
} from '../../memory/observation-supersede.js';
import {
  decodeObservationMergeLinks,
  encodeObservationMergeLinks,
  MAX_LISTED_UNDATED,
  parseObservationLinkChoices,
  scanBrokenDecisionLinks,
  scanDeclaredDecisionReplacements,
  scanObservationSupersedeEdges,
  scanQuestionableDecisionLinks,
  scanSimilarityOnlyDecisionPairs,
} from '../../memory/supersede-repair.js';
import { generateProjectHash } from '../../nexus/hash.js';
import { computeBriefing } from '../../sessions/briefing.js';
import { getDualScopeNativeDb, openDualScopeDb } from '../../store/dual-scope-db.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { getBrainDb, getBrainNativeDb } from '../../store/memory-sqlite.js';
import { getNexusDb } from '../../store/nexus-sqlite.js';
import { closeAllDatabases, getDb } from '../../store/sqlite.js';
import {
  applyPreparedKnowledgeRepair,
  createKnowledgeRepairInvocation,
  fixKnowledge,
  inspectPreparedKnowledgeRepair,
  prepareKnowledgeRepair,
  prepareKnowledgeRollback,
  runKnowledgeDoctor,
} from '../knowledge.js';

let root: string;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function insertDecision(
  id: string,
  decision: string,
  rationale: string,
  opts: {
    supersededBy?: string | null;
    supersedes?: string | null;
    invalidAt?: string | null;
    confirmationState?: 'proposed' | 'accepted' | 'superseded';
    outcome?: string;
  } = {},
): void {
  const db = getBrainNativeDb(root);
  if (!db) throw new Error('Missing fixture database');
  db.prepare(
    `INSERT INTO main.brain_decisions
       (id, type, decision, rationale, confidence, superseded_by, supersedes, invalid_at, confirmation_state, outcome)
     VALUES (?, 'architecture', ?, ?, 'high', ?, ?, ?, ?, ?)`,
  ).run(
    id,
    decision,
    rationale,
    opts.supersededBy ?? null,
    opts.supersedes ?? null,
    opts.invalidAt ?? null,
    opts.confirmationState ?? 'accepted',
    opts.outcome ?? 'pending',
  );
}

function insertObservation(
  id: string,
  title: string,
  narrative: string,
  opts: {
    type?: string;
    verified?: number;
    citationCount?: number;
    createdAt?: string;
    updatedAt?: string | null;
  } = {},
): void {
  const db = getBrainNativeDb(root);
  if (!db) throw new Error('Missing fixture database');
  db.prepare(
    `INSERT INTO main.brain_observations
       (id, type, title, narrative, verified, citation_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    opts.type ?? 'session-summary',
    title,
    narrative,
    opts.verified ?? 1,
    opts.citationCount ?? 0,
    opts.createdAt ?? '2026-12-15 07:56:39',
    opts.updatedAt ?? null,
  );
}

/** Complete decision rows, for exact before and after comparisons. */
function decisionRows() {
  return getBrainNativeDb(root)!.prepare('SELECT * FROM main.brain_decisions ORDER BY id').all();
}

/** Current supersession columns of one decision. */
function links(id: string) {
  return getBrainNativeDb(root)!
    .prepare(
      'SELECT superseded_by, supersedes, invalid_at, outcome, confirmation_state FROM main.brain_decisions WHERE id = ?',
    )
    .get(id);
}

const assess = () => runKnowledgeDoctor(root, { dryRun: true, budgetMs: 10000 });

/** Prepare and apply one proposal through the durable job. */
async function applyJob(proposal: KnowledgeRepairProposal) {
  const ctx = await createKnowledgeRepairInvocation(
    root,
    'supersede-repair-worker',
    proposal.id,
    Date.now() + 10000,
  );
  try {
    const prepared = await prepareKnowledgeRepair(ctx, proposal);
    return {
      jobId: prepared.jobId,
      receipt: await applyPreparedKnowledgeRepair(ctx, prepared.jobId),
    };
  } finally {
    ctx.close();
  }
}

/** Roll one receipt back through the durable job. */
async function rollbackJob(receiptId: string, id: string) {
  const ctx = await createKnowledgeRepairInvocation(
    root,
    'supersede-repair-worker',
    id,
    Date.now() + 10000,
  );
  try {
    const prepared = await prepareKnowledgeRollback(ctx, receiptId);
    return await applyPreparedKnowledgeRepair(ctx, prepared.jobId);
  } finally {
    ctx.close();
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cleo-supersede-repair-'));
  mkdirSync(join(root, '.cleo'));
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
  vi.stubEnv('CLEO_HOME', join(root, 'home'));
  writeFileSync(
    join(root, '.cleo/project-info.json'),
    JSON.stringify({
      projectId: 'supersede-repair-test',
      projectHash: generateProjectHash(root),
      projectRoot: root,
    }),
  );
  await getDb(root);
  await getBrainDb(root);
  await getNexusDb(root);
});

afterEach(async () => {
  await closeAllDatabases();
  vi.unstubAllEnvs();
  removeTempDirSync(root);
});

describe('memory supersede-repair job via cleo doctor knowledge (T15660)', () => {
  /** The D11157 link as the cleocode store holds it: D11159 only narrows D11157. */
  function insertNarrowedPair() {
    insertDecision(
      'D11159',
      "System One integration enforces a monthly spend ceiling with console key limits, keeps decide CLI naming, and splits stale skill verdicts from generative findings (narrows D11157's routing).",
      'Owner answers for System One integration.',
    );
    insertDecision(
      'D11157',
      'Skills curation policy defines six core skills, eleven on-demand skills, two internal skills, retires legacy lookup skills, and rejects drift trailers on core skills.',
      'Owner answers for skills curation.',
      { supersededBy: 'D11159', invalidAt: '2026-09-28 22:21:02', outcome: 'superseded' },
    );
    getBrainNativeDb(root)!
      .prepare("UPDATE main.brain_decisions SET supersedes = 'D11157' WHERE id = 'D11159'")
      .run();
  }

  it('repairs only structural link defects, once, with a receipt and an exact rollback', async () => {
    insertDecision(
      'D11208',
      'Deploy evidence trusts only a live probe.',
      'Supersedes D11208, which wrongly recorded the owner as decider.',
      { supersededBy: 'D11208', invalidAt: '2026-10-28 03:33:01', outcome: 'superseded' },
    );
    // The predecessor records its successor, which lacks the backlink.
    insertDecision('D11189', 'Quarantine applies at the updated counts.', 'Recount.');
    insertDecision('D11182', 'Quarantine applies at the first counts.', 'First count.', {
      supersededBy: 'D11189',
      invalidAt: '2026-10-25 04:14:20',
    });
    insertNarrowedPair();
    const before = decisionRows();

    const dryRun = await assess();
    expect(dryRun.receipts).toEqual([]);
    expect(decisionRows()).toEqual(before);
    expect(dryRun.proposals.map((proposal) => proposal.action)).toMatchObject([
      {
        operation: 'knowledge.repair-supersede-links',
        arguments: { decisionIds: ['D11189', 'D11208'] },
      },
    ]);

    const { jobId, receipt } = await applyJob(dryRun.proposals[0]!);
    expect(receipt.state).toBe('repaired');
    expect(links('D11208')).toEqual({
      superseded_by: null,
      supersedes: null,
      invalid_at: null,
      outcome: 'pending',
      confirmation_state: 'accepted',
    });
    expect(links('D11189')).toMatchObject({ supersedes: 'D11182', superseded_by: null });
    expect(links('D11182')).toMatchObject({ superseded_by: 'D11189', outcome: 'pending' });
    // Narrowing wording is not a structural defect, so the link stays.
    expect(links('D11157')).toMatchObject({ superseded_by: 'D11159', outcome: 'superseded' });

    // The second run has nothing left to repair.
    const repaired = decisionRows();
    const second = await runKnowledgeDoctor(root, { fix: true, budgetMs: 10000 });
    expect(second.proposals).toEqual([]);
    expect(second.receipts).toEqual([]);
    expect(decisionRows()).toEqual(repaired);

    const rolledBack = await rollbackJob(receipt.id, 'rollback-broken-links');
    expect(rolledBack.execution?.rollback?.receiptId).toBe(receipt.id);
    expect(decisionRows()).toEqual(before);

    const inspectCtx = await createKnowledgeRepairInvocation(
      root,
      'supersede-repair-worker',
      receipt.id,
      Date.now() + 10000,
    );
    try {
      const inspected = await inspectPreparedKnowledgeRepair(inspectCtx, jobId);
      expect(inspected.receipt?.id).toBe(receipt.id);
      expect(inspected.rollbackReceipt?.id).toBe('rollback-broken-links');
    } finally {
      inspectCtx.close();
    }
  });

  it('restores the outcome when --rollback undoes --fix', async () => {
    insertDecision('D1', 'Probe the deployed commit.', 'Self-linked by mistake.', {
      supersededBy: 'D1',
      invalidAt: '2026-10-28 03:33:01',
      outcome: 'superseded',
    });
    const before = decisionRows();
    const fixed = await runKnowledgeDoctor(root, { fix: true, budgetMs: 10000 });
    expect(links('D1')).toMatchObject({ superseded_by: null, outcome: 'pending' });
    await runKnowledgeDoctor(root, { rollback: fixed.receipts[0]!.id, budgetMs: 10000 });
    expect(decisionRows()).toEqual(before);
  });

  it('keeps a real replacement that shares few words with the old decision through --fix', async () => {
    const store = async (params: { decision: string; supersedes?: string }) => {
      const result = await memoryDecisionStore(
        {
          rationale: 'Owner answer.',
          confirmationState: 'accepted',
          decidedBy: 'owner',
          ...params,
        },
        root,
      );
      expect(result.error).toBeUndefined();
      return (result.data as { id: string }).id;
    };
    const old = await store({
      decision:
        'Nightly builds publish canary packages through Jenkins agents hosted inside the Frankfurt datacenter.',
    });
    const successor = await store({
      decision:
        'GitHub Actions runners produce every prerelease artifact after merge, using provenance attestations and trusted publishing.',
      supersedes: old,
    });
    const before = decisionRows();

    const fixed = await runKnowledgeDoctor(root, { fix: true, budgetMs: 10000 });

    expect(fixed.proposals).toEqual([]);
    expect(fixed.receipts).toEqual([]);
    expect(decisionRows()).toEqual(before);
    expect(links(old)).toMatchObject({ superseded_by: successor });
    expect(
      fixed.health.findings.find(
        (finding) => finding.id === `supersede-questionable-link:${old}:${successor}`,
      ),
    ).toMatchObject({
      repairClass: 'agent-resolvable',
      state: 'unresolved',
      proposedAction: null,
    });
  });

  it('removes an intact link only on a sourced review, and does not propose the pair again', async () => {
    insertNarrowedPair();
    const before = decisionRows();
    const report = await assess();
    expect(report.proposals).toEqual([]);
    expect(
      report.health.findings.find(
        (finding) => finding.id === 'supersede-questionable-link:D11157:D11159',
      )?.proposedAction,
    ).toBeNull();

    const { projectId, assessedRevision } = report.health.coverage;
    const [previous, successor] = ['D11157', 'D11159'].map((id) =>
      String(before.find((row) => row.id === id)?.decision),
    ) as [string, string];
    const statement = "narrows D11157's routing";
    const proposal: KnowledgeRepairProposal = {
      id: 'agent-release-d11157-d11159',
      findingId: 'supersede-questionable-link:D11157:D11159',
      projectId,
      expectedRevision: assessedRevision,
      expectedStateHash: report.stateHash,
      action: {
        operation: 'knowledge.repair-supersede-links',
        arguments: {
          previousId: 'D11157',
          successorId: 'D11159',
          authorityResolution: 'caller-reviewed',
          scope: projectId,
          previousContentHash: sha256(previous),
          successorContentHash: sha256(successor),
          sourceId: 'D11159',
          sourcePolicyStatement: statement,
          rationale: 'D11159 narrows one clause; the curation policy still holds.',
        },
        prerequisites: [],
      },
      evidence: [
        {
          id: 'D11159',
          projectId,
          source: 'memory',
          revision: assessedRevision,
          precision: 'record',
          contentHash: sha256(successor),
          excerpt: statement,
        },
      ],
    };

    // Naming the row without a source, or a link without a rationale, is refused.
    const unsourced: KnowledgeRepairProposal['action']['arguments'][] = [
      { decisionIds: ['D11157'] },
      { ...proposal.action.arguments, rationale: '' },
    ];
    for (const args of unsourced) {
      await expect(
        runKnowledgeDoctor(root, {
          proposal: { ...proposal, action: { ...proposal.action, arguments: args } },
          budgetMs: 10000,
        }),
      ).rejects.toMatchObject({ code: 'E_REPAIR_SOURCE' });
    }
    expect(decisionRows()).toEqual(before);

    const { receipt } = await applyJob(proposal);
    expect(links('D11157')).toMatchObject({
      superseded_by: null,
      invalid_at: null,
      outcome: 'pending',
    });
    expect(links('D11159')).toMatchObject({ supersedes: null });

    // The reviewed pair is settled: neither listed nor proposed, and --fix is a no-op.
    const released = decisionRows();
    const second = await runKnowledgeDoctor(root, { fix: true, budgetMs: 10000 });
    expect(second.receipts).toEqual([]);
    expect(
      second.health.findings.filter((finding) => finding.affectedRecordIds.includes('D11157')),
    ).toEqual([]);
    expect(decisionRows()).toEqual(released);

    await rollbackJob(receipt.id, 'rollback-release');
    expect(decisionRows()).toEqual(before);
    expect((await assess()).health.findings.map((finding) => finding.id)).toContain(
      'supersede-questionable-link:D11157:D11159',
    );
  });

  it('lists declared replacement pairs for agent resolution without applying them automatically, and accepts sourced resolution', async () => {
    insertDecision(
      'D11258',
      'AgentMBX ships as a regular npm dependency rather than vendored inside CLEO.',
      'Initial adoption.',
      { confirmationState: 'accepted' },
    );
    insertDecision(
      'D11305',
      'CLEO ships and owns AgentMBX and the goal runtime in lockstep. This updates ADR-100 / D11258, which adopted the host install.',
      'Owner wants one install that never drifts.',
      { confirmationState: 'accepted' },
    );
    insertDecision(
      'D11212',
      'Release cut requires --yes with an owner password-signed standing grant at a TTY.',
      'Original release guard.',
      { confirmationState: 'proposed' },
    );
    insertDecision(
      'D11215',
      'Standing release authorization grants last up to 30 days and are signed at a TTY.',
      'Standing grant extension.',
      { confirmationState: 'proposed' },
    );
    insertDecision(
      'D11221',
      'Release cut authorization moves to an agent-settable CLEO setting with no TTY step.',
      'Owner via ask tool. Supersedes the TTY/password requirement of D11212/D11215 for cut --yes.',
      { confirmationState: 'proposed' },
    );

    const report = await runKnowledgeDoctor(root, { dryRun: true, budgetMs: 10000 });
    const declaredFindings = report.health.findings.filter((f) =>
      f.id.startsWith('supersede-declared:'),
    );
    expect(declaredFindings.map((f) => f.id)).toEqual([
      'supersede-declared:D11212:D11221',
      'supersede-declared:D11215:D11221',
      'supersede-declared:D11258:D11305',
    ]);
    for (const finding of declaredFindings) {
      expect(finding.repairClass).toBe('agent-resolvable');
      expect(finding.state).toBe('unresolved');
      expect(finding.proposedAction?.operation).toBe('knowledge.supersede-decision');
    }
    // Never auto-queued in deterministic proposals
    expect(report.proposals).toEqual([]);

    // --fix must never automatically replace declared pairs
    const fixAttempt = await runKnowledgeDoctor(root, { fix: true, budgetMs: 10000 });
    expect(fixAttempt.receipts).toEqual([]);
    const accessor = await getBrainAccessor(root);
    expect((await accessor.getDecision('D11258'))?.supersededBy).toBeNull();

    // Calling agent supplies verified source evidence and applies knowledge.supersede-decision
    const policyStatement = 'This updates ADR-100 / D11258, which adopted the host install.';
    const d11305Text = (await accessor.getDecision('D11305'))!.decision;
    const d11258Text = (await accessor.getDecision('D11258'))!.decision;
    const sourcedProposal: KnowledgeRepairProposal = {
      id: 'agent-resolve-d11258-d11305',
      findingId: 'supersede-declared:D11258:D11305',
      projectId: report.health.coverage.projectId,
      expectedRevision: report.health.coverage.assessedRevision,
      expectedStateHash: report.stateHash,
      action: {
        operation: 'knowledge.supersede-decision',
        arguments: {
          previousId: 'D11258',
          successorId: 'D11305',
          authorityResolution: 'caller-reviewed',
          scope: report.health.coverage.projectId,
          previousContentHash: sha256(d11258Text),
          successorContentHash: sha256(d11305Text),
          sourceId: 'D11305',
          sourcePolicyStatement: policyStatement,
          rationale: 'Owner bundling decision explicitly updates D11258.',
        },
        prerequisites: [],
      },
      evidence: [
        {
          id: 'D11305',
          projectId: report.health.coverage.projectId,
          source: 'memory',
          revision: report.health.coverage.assessedRevision,
          precision: 'record',
          contentHash: sha256(d11305Text),
          excerpt: policyStatement,
        },
      ],
    };

    const ctx = await createKnowledgeRepairInvocation(
      root,
      'lead-agent',
      sourcedProposal.id,
      Date.now() + 10000,
    );
    try {
      const prepared = await prepareKnowledgeRepair(ctx, sourcedProposal);
      const receipt = await applyPreparedKnowledgeRepair(ctx, prepared.jobId);
      expect(receipt.state).toBe('repaired');
    } finally {
      ctx.close();
    }

    expect((await accessor.getDecision('D11258'))?.supersededBy).toBe('D11305');
    // A sourced replacement is settled, whatever its wording.
    const postCheck = await assess();
    expect(postCheck.proposals).toEqual([]);
    expect(postCheck.health.findings.filter((f) => f.affectedRecordIds.includes('D11258'))).toEqual(
      [],
    );
  });

  it('flags similarity-only decision pairs and extractor-inferred observation edges without ever auto-replacing them', async () => {
    insertDecision(
      'D11285',
      'Owner question on gc: Scheduled GC found 8 worktrees of finished tasks holding work that is not proven preserved in main.',
      'Pending owner response.',
    );
    insertDecision(
      'D11291',
      'Owner question on gc: Scheduled GC found 7 worktrees of finished tasks holding work that is not proven preserved in main.',
      'Pending owner response.',
    );
    insertObservation('O-old', 'Older note', 'Substantive older observation', {
      type: 'discovery',
    });
    insertObservation('O-new', 'Newer note', 'Substantive newer observation', {
      type: 'discovery',
    });
    const db = getBrainNativeDb(root)!;
    db.prepare(
      `INSERT INTO main.brain_page_edges (from_id, to_id, edge_type, weight, provenance)
       VALUES ('observation:O-new', 'observation:O-old', 'supersedes', 0.9, 'observer-reflector')`,
    ).run();

    const dryRun = await runKnowledgeDoctor(root, { dryRun: true, budgetMs: 10000 });
    const simFinding = dryRun.health.findings.find(
      (f) => f.id === 'supersede-similarity:D11285:D11291',
    );
    expect(simFinding).toBeDefined();
    expect(simFinding?.repairClass).toBe('agent-resolvable');
    expect(simFinding?.proposedAction).toBeNull();

    const edgeFinding = dryRun.health.findings.find((f) =>
      f.id.startsWith('supersede-observation-edges:'),
    );
    expect(edgeFinding).toBeDefined();
    expect(edgeFinding?.repairClass).toBe('agent-resolvable');
    expect(edgeFinding?.proposedAction).toBeNull();
    expect(edgeFinding?.affectedRecordIds).toEqual(['O-old']);

    // Zero automatic proposals for similarity-only items
    expect(dryRun.proposals).toEqual([]);

    // --fix changes neither similarity-only decisions nor observation supersedes edges
    const fixed = await runKnowledgeDoctor(root, { fix: true, budgetMs: 10000 });
    expect(fixed.receipts).toEqual([]);
    const accessor = await getBrainAccessor(root);
    expect((await accessor.getDecision('D11285'))?.supersededBy).toBeNull();
    expect((await accessor.getDecision('D11291'))?.supersededBy).toBeNull();
    const obsRow = db
      .prepare("SELECT invalid_at, superseded_by FROM main.brain_observations WHERE id = 'O-old'")
      .get();
    expect(obsRow).toEqual({ invalid_at: null, superseded_by: null });
  });

  it('lists hidden observations whose replacements loop or go missing, and changes nothing (T14732)', async () => {
    for (const id of ['O-self', 'O-lost', 'O-loop-a', 'O-loop-b', 'O-replaced', 'O-current'])
      insertObservation(id, `Note ${id}`, `Content of ${id}`, { type: 'discovery' });
    const db = getBrainNativeDb(root)!;
    const replace = db.prepare('UPDATE main.brain_observations SET superseded_by = ? WHERE id = ?');
    replace.run('O-self', 'O-self');
    replace.run('O-gone', 'O-lost');
    replace.run('O-loop-b', 'O-loop-a');
    replace.run('O-loop-a', 'O-loop-b');
    replace.run('O-current', 'O-replaced');

    const { health, proposals } = await runKnowledgeDoctor(root, { dryRun: true, budgetMs: 10000 });
    const finding = health.findings.find((f) =>
      f.id.startsWith('supersede-broken-observation-links:'),
    );
    expect(finding).toMatchObject({
      affectedRecordIds: ['O-loop-a', 'O-loop-b', 'O-lost', 'O-self'],
      repairClass: 'agent-resolvable',
      proposedAction: null,
    });
    expect(finding?.description).toContain('O-lost -> O-gone, O-self -> O-self');
    expect(proposals).toEqual([]);
  });

  it.each([
    'project',
    'global',
  ] as const)('repairs broken links of the %s store as chosen, and takes it back (T16390)', async (store) => {
    const db =
      store === 'project'
        ? getBrainNativeDb(root)!
        : getDualScopeNativeDb(await openDualScopeDb('global'));
    const add = db.prepare(
      `INSERT INTO main.brain_observations (id, type, title, narrative, superseded_by, invalid_at)
       VALUES (?, 'discovery', ?, 'Content', ?, ?)`,
    );
    const ended = '2026-12-01 00:00:00';
    for (const [id, next, end] of [
      ['O-now', null, null],
      ['O-valid', 'O-now', ended],
      ['O-self', 'O-self', null],
      ['O-lost', 'O-gone', ended],
      ['O-behind', 'O-lost', ended],
      ['O-ring-a', 'O-ring-b', null],
      ['O-ring-b', 'O-ring-a', null],
    ] as const)
      add.run(id, id, next, end);
    const rows = () => db.prepare('SELECT * FROM main.brain_observations ORDER BY id').all();
    const linksNow = () =>
      Object.fromEntries(rows().map((row) => [row.id, [row.superseded_by, row.invalid_at]]));
    const before = rows();
    const choose = (text: string, actor?: string) => {
      const parsed = parseObservationLinkChoices(text);
      if (!parsed.ok) throw new Error(parsed.reason);
      return repairObservationLinks(root, { store, choices: parsed.choices, actor });
    };

    // A valid replacement is never undone, not even behind a broken one or beside a good choice.
    for (const [text, reason] of [
      ['O-self=restore,O-valid=restore', 'O-valid was replaced by O-now, which exists'],
      ['O-self=restore,O-behind=end', 'O-behind was replaced by O-lost, which exists'],
      ['O-now=end', 'O-now names no successor'],
      ['O-none=restore', 'O-none is not an observation'],
      ['O-self=O-self', 'O-self cannot replace O-self'],
      ['O-self=O-valid', 'O-valid cannot replace O-self'],
      ['O-self=O-gone', 'O-gone cannot replace O-self'],
    ] as const)
      await expect(choose(text, 'tester'), text).rejects.toThrow(reason);
    expect(rows()).toEqual(before);

    const text = 'O-self=restore,O-lost=end,O-ring-a=end,O-ring-b=O-now';
    const preview = await choose(text);
    expect(preview).toMatchObject({ dryRun: true, store });
    expect(preview.receipt).toBeUndefined();
    expect(rows()).toEqual(before);

    const applied = await choose(text, 'tester');
    expect(applied.changes.map(({ id }) => id)).toEqual([
      'O-self',
      'O-lost',
      'O-ring-a',
      'O-ring-b',
    ]);
    expect(linksNow()).toEqual({
      'O-now': [null, null],
      'O-valid': ['O-now', ended],
      'O-self': [null, null],
      'O-lost': [null, ended],
      'O-behind': ['O-lost', ended],
      'O-ring-a': [null, expect.any(String)],
      'O-ring-b': ['O-now', expect.any(String)],
    });
    // Nothing but the two columns changed, on the rows it names alone.
    const rest = (all: typeof before) =>
      all.map((row) => ({ ...row, superseded_by: null, invalid_at: null }));
    expect(rest(rows())).toEqual(rest(before));
    const { health } = await assess();
    expect(health.findings.filter((f) => f.id.includes('broken-observation-links'))).toEqual([]);

    // Undo leaves a row alone that was replaced since, and names it.
    const replace = db.prepare('UPDATE main.brain_observations SET superseded_by = ? WHERE id = ?');
    replace.run('O-now', 'O-self');
    expect(await rollbackObservationSupersede(root, applied.receipt!)).toEqual({
      restored: 3,
      deleted: 0,
      skipped: ['O-self'],
    });
    replace.run('O-self', 'O-self');
    expect(rows()).toEqual(before);
    await expect(rollbackObservationSupersede(root, applied.receipt!)).rejects.toThrow(
      'Nothing was taken back: no row still is as the repair left it (O-self, O-lost, O-ring-a, O-ring-b)',
    );
    expect(rows()).toEqual(before);
  });

  it('repairs a loop of three, and refuses once the missing successor has arrived (T16390)', async () => {
    const db = getBrainNativeDb(root)!;
    for (const id of ['O-1', 'O-2', 'O-3', 'O-lost'])
      insertObservation(id, id, `Content of ${id}`, { type: 'discovery' });
    const replace = db.prepare('UPDATE main.brain_observations SET superseded_by = ? WHERE id = ?');
    for (const [id, next] of [
      ['O-1', 'O-2'],
      ['O-2', 'O-3'],
      ['O-3', 'O-1'],
      ['O-lost', 'O-late'],
    ] as const)
      replace.run(next, id);
    const repair = (id: string, actor?: string) =>
      repairObservationLinks(root, {
        store: 'project',
        choices: [{ id, choice: 'restore' }],
        actor,
      });

    // Bringing one back opens the loop: the other two are replaced by it again.
    expect((await repair('O-3', 'tester')).changes[0]?.warning).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT superseded_by FROM main.brain_observations WHERE id LIKE 'O-_' ORDER BY id",
        )
        .all(),
    ).toEqual([{ superseded_by: 'O-2' }, { superseded_by: 'O-3' }, { superseded_by: null }]);
    await expect(repair('O-1', 'tester')).rejects.toThrow('O-1 was replaced by O-2, which exists');

    const { health } = await assess();
    const finding = health.findings.find((f) => f.id.includes('broken-observation-links'));
    expect(finding).toMatchObject({ affectedRecordIds: ['O-lost'] });
    expect(finding?.description).toContain('cleo cloud status');
    const { changes } = await repair('O-lost');
    expect(changes[0]?.warning).toContain('O-late is missing here. It may not have synced yet');
    insertObservation('O-late', 'O-late', 'Arrived', { type: 'discovery' });
    await expect(repair('O-lost', 'tester')).rejects.toThrow(
      'O-lost was replaced by O-late, which exists',
    );
    expect(
      db.prepare("SELECT superseded_by FROM main.brain_observations WHERE id = 'O-lost'").get(),
    ).toEqual({ superseded_by: 'O-late' });
  });

  it.each([
    'project',
    'global',
  ] as const)('dates replaced observations of the %s store from stored data, and takes it back (T16458)', async (store) => {
    const db =
      store === 'project'
        ? getBrainNativeDb(root)!
        : getDualScopeNativeDb(await openDualScopeDb('global'));
    const add = db.prepare(
      `INSERT INTO main.brain_observations (id, type, title, narrative, created_at, valid_at, superseded_by, invalid_at)
       VALUES (?, 'discovery', ?, 'Content', ?, ?, ?, ?)`,
    );
    const ended = '2026-05-01T00:00:00.000Z';
    for (const [id, created, next, end] of [
      ['O-now', '2026-03-02 10:00:00', null, null],
      ['O-old', '2026-03-01 10:00:00', 'O-now', null],
      ['O-late', '2026-03-03T10:00:00.5Z', 'O-now', null],
      // Imported: created long ago, valid since the import.
      ['O-import', '2026-03-01 10:00:00', 'O-now', null],
      ['O-dated', '2026-03-01 10:00:00', 'O-now', ended],
      ['O-odd', 'long ago', 'O-now', null],
      ['O-lost', '2026-03-01 10:00:00', 'O-gone', null],
    ] as const)
      add.run(
        id,
        id,
        created,
        id === 'O-import' ? '2026-04-01 10:00:00' : '2026-03-01 09:00:00',
        next,
        end,
      );
    const rows = () => db.prepare('SELECT * FROM main.brain_observations ORDER BY id').all();
    const before = rows();
    const undated = async () =>
      (await assess()).health.findings.find((f) => f.id.startsWith('supersede-undated-'));

    const finding = await undated();
    expect(finding?.affectedRecordIds).toEqual(['O-import', 'O-late', 'O-odd', 'O-old']);
    expect(finding?.description).toContain(`4 observation(s) of the ${store} store`);
    expect(finding?.description).toContain('another device may show them as current');
    expect(finding?.description).toContain('1 of them cannot be dated');
    expect(finding?.verification.join()).toContain('--links "O-odd=O-now"');

    const parsed = parseObservationLinkChoices('all=end-date');
    if (!parsed.ok) throw new Error(parsed.reason);
    const repair = (actor?: string) =>
      repairObservationLinks(root, { store, choices: parsed.choices, actor });
    expect((await repair()).changes.map(({ id, after }) => [id, after])).toEqual([
      ['O-import', { supersededBy: 'O-now', invalidAt: '2026-04-01T10:00:00.000Z' }],
      ['O-late', { supersededBy: 'O-now', invalidAt: '2026-03-03T10:00:00.500Z' }],
      ['O-old', { supersededBy: 'O-now', invalidAt: '2026-03-02T10:00:00.000Z' }],
    ]);
    expect(rows()).toEqual(before);

    const { receipt } = await repair('tester');
    const dates: Record<string, string> = {
      'O-import': '2026-04-01T10:00:00.000Z',
      'O-late': '2026-03-03T10:00:00.500Z',
      'O-old': '2026-03-02T10:00:00.000Z',
    };
    expect(rows()).toEqual(
      before.map((row) => ({ ...row, invalid_at: dates[String(row.id)] ?? row.invalid_at })),
    );
    expect((await undated())?.affectedRecordIds).toEqual(['O-odd']);
    await expect(repair('tester')).rejects.toThrow('No observation of this store lacks only');

    // Naming the successor it already has ends the row that cannot be dated.
    const confirm = (id: string) =>
      repairObservationLinks(root, {
        store,
        choices: [{ id, choice: 'replace', successorId: 'O-now' }],
        actor: 'tester',
      });
    await expect(confirm('O-old')).rejects.toThrow('O-old was replaced by O-now, which exists');
    const confirmed = await confirm('O-odd');
    expect(confirmed.changes[0]?.after).toEqual({
      supersededBy: 'O-now',
      invalidAt: expect.any(String),
    });
    expect(await undated()).toBeUndefined();
    await rollbackObservationSupersede(root, confirmed.receipt!);
    await rollbackObservationSupersede(root, receipt!);
    expect(rows()).toEqual(before);
  });

  it('shows the first rows of a large repair and their total; the receipt keeps all (T16458)', async () => {
    const db = getBrainNativeDb(root)!;
    insertObservation('O-now', 'Now', 'Content', { type: 'discovery' });
    const total = MAX_LISTED_UNDATED + 2;
    for (let i = 0; i < total; i++)
      insertObservation(`O-many-${i}`, `Note ${i}`, `Content ${i}`, { type: 'discovery' });
    db.exec("UPDATE main.brain_observations SET superseded_by = 'O-now' WHERE id LIKE 'O-many-%'");
    const undatedCount = () =>
      db
        .prepare(
          "SELECT count(*) AS n FROM main.brain_observations WHERE id LIKE 'O-many-%' AND invalid_at IS NULL",
        )
        .get()?.n;
    const repair = (actor?: string) =>
      repairObservationLinks(root, { store: 'project', choices: 'end-date', actor });

    const preview = await repair();
    expect(preview).toMatchObject({ total, note: expect.stringContaining('receipt') });
    expect(preview.changes).toHaveLength(MAX_LISTED_UNDATED);
    const applied = await repair('tester');
    expect(applied).toMatchObject({ total, note: expect.stringContaining('receipt') });
    expect(applied.changes).toHaveLength(MAX_LISTED_UNDATED);
    expect(undatedCount()).toBe(0);
    expect(JSON.parse(readFileSync(applied.receipt!, 'utf8')).changes).toHaveLength(total);
    await rollbackObservationSupersede(root, applied.receipt!);
    expect(undatedCount()).toBe(total);
  });

  it('refuses choices it cannot read (T16390)', () => {
    for (const text of ['', 'O-1', 'O-1=', '=end', 'O-1=end=O-2', 'O-1=end,O-1=restore'])
      expect(parseObservationLinkChoices(text), text).toMatchObject({ ok: false });
  });

  it('lists broken replacements of the global store and leaves the store unchanged (T14732)', async () => {
    const globalDb = getDualScopeNativeDb(await openDualScopeDb('global'));
    globalDb.exec(`INSERT INTO main.brain_observations (id, type, title, narrative, superseded_by) VALUES
      ('O-main-lost', 'discovery', 'Lost', 'Content', 'O-gone'),
      ('O-main-old', 'discovery', 'Old', 'Content', 'O-main-new'),
      ('O-main-new', 'discovery', 'New', 'Content', NULL)`);
    const rows = () => globalDb.prepare('SELECT * FROM main.brain_observations ORDER BY id').all();
    const before = rows();

    const { health, proposals } = await assess();
    const findings = health.findings.filter((f) =>
      f.id.startsWith('supersede-broken-observation-links:'),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: 'supersede-broken-observation-links:global',
      affectedRecordIds: ['O-main-lost'],
      proposedAction: null,
    });
    expect(findings[0]?.description).toContain('another device may show the row as current');
    expect(proposals).toEqual([]);
    expect(rows()).toEqual(before);
  });

  it('merges only session summaries that say nothing or are exact copies, with an exact rollback', async () => {
    const title = 'Session summary: 0 completed, 0 created (global)';
    const nothing = (session: string) =>
      `Session ${session} ended after 12 min (scope: global). Tasks completed: none. Tasks created: none.`;
    const add = (id: string, narrative: string, citationCount: number, createdAt: string) =>
      insertObservation(id, title, narrative, { citationCount, createdAt });
    add('O-empty-1', `[ARCHIVED] ${nothing('ses_1')}`, 2, '2026-05-06 01:07:51');
    add('O-empty-2', nothing('ses_2'), 3, '2026-12-16 09:00:00');
    // Each note is content of its own, even though the summary counts are zero.
    add('O-note-1', `${nothing('ses_3')} \n\nNote: task T14965 merged`, 1, '2026-12-15 07:56:39');
    add('O-note-2', `${nothing('ses_4')} \n\nNote: task T14959 merged`, 1, '2026-12-15 07:57:39');
    // Exact copies.
    add('O-copy-1', `${nothing('ses_5')} \n\nNote: task T1 merged`, 1, '2026-12-15 08:00:00');
    add('O-copy-2', `${nothing('ses_5')} \n\nNote: task T1 merged`, 1, '2026-12-15 08:00:01');
    // The narrative says nothing, but the row records a fact.
    add('O-fact', nothing('ses_6'), 1, '2026-12-14 08:00:00');
    const db = getBrainNativeDb(root)!;
    db.prepare(
      `UPDATE main.brain_observations SET facts_json = '["Main is red"]' WHERE id = 'O-fact'`,
    ).run();
    const rows = () => db.prepare('SELECT * FROM main.brain_observations ORDER BY id').all();
    const before = rows();

    const dryRun = await assess();
    expect(dryRun.proposals.map((proposal) => proposal.action)).toMatchObject([
      {
        operation: 'knowledge.merge-empty-session-summaries',
        arguments: { links: ['O-copy-1->O-copy-2', 'O-empty-1->O-empty-2'] },
      },
    ]);
    const proposal = dryRun.proposals[0]!;

    // A proposal cannot merge a row with content of its own.
    await expect(
      runKnowledgeDoctor(root, {
        proposal: {
          ...proposal,
          id: 'merge-note',
          action: { ...proposal.action, arguments: { links: ['O-note-1->O-empty-2'] } },
        },
        budgetMs: 10000,
      }),
    ).rejects.toMatchObject({ code: 'E_REPAIR_SOURCE' });
    expect(rows()).toEqual(before);

    const { receipt } = await applyJob(proposal);
    const current = db
      .prepare(
        'SELECT id, citation_count FROM main.brain_observations WHERE invalid_at IS NULL AND superseded_by IS NULL ORDER BY id',
      )
      .all();
    // Survivors absorb the citations of the rows they replace.
    expect(current).toEqual([
      { id: 'O-copy-2', citation_count: 2 },
      { id: 'O-empty-2', citation_count: 5 },
      { id: 'O-fact', citation_count: 1 },
      { id: 'O-note-1', citation_count: 1 },
      { id: 'O-note-2', citation_count: 1 },
    ]);
    expect((await assess()).proposals).toEqual([]);

    await rollbackJob(receipt.id, 'rollback-empty-summaries');
    expect(rows()).toEqual(before);
  });

  /** Two retired decisions with structural defects, and two empty session summaries. */
  function insertTwoRepairs() {
    const retired = { invalidAt: '2026-10-28 03:33:01', outcome: 'superseded' };
    insertDecision('D1', 'Probe the deployed commit.', 'Self-linked.', {
      supersededBy: 'D1',
      ...retired,
    });
    insertDecision('D2', 'Cut releases weekly.', 'Self-linked too.', {
      supersededBy: 'D2',
      ...retired,
    });
    for (const [id, session] of [
      ['O-1', 'ses_1'],
      ['O-2', 'ses_2'],
    ] as const)
      insertObservation(
        id,
        'Session summary: 0 completed, 0 created (global)',
        `Session ${session} ended after 12 min (scope: global). Tasks completed: none. Tasks created: none.`,
      );
  }
  /** Every memory row and every retained repair record. */
  const memoryRows = () => [
    decisionRows(),
    getBrainNativeDb(root)!.prepare('SELECT * FROM main.brain_observations ORDER BY id').all(),
    getBrainNativeDb(root)!
      .prepare("SELECT * FROM main._nexus_meta WHERE key LIKE 'knowledge%' ORDER BY key")
      .all(),
  ];

  it('changes no row on a briefing, before or after a rollback, and names the repair command', async () => {
    insertTwoRepairs();
    const before = memoryRows();
    const briefing = await computeBriefing(root);
    expect(memoryRows()).toEqual(before);
    expect(briefing.knowledgeHealth?.pendingRepairs).toEqual({
      count: 2,
      command: 'cleo doctor knowledge --fix --actor <agent>',
    });

    const fixed = await fixKnowledge(root, 'supersede-repair-worker', Date.now() + 30000);
    await rollbackJob(fixed.receipts.at(-1)!.id, 'rollback-before-briefing');
    const rolledBack = memoryRows();
    const later = await computeBriefing(root);
    expect(later.knowledgeHealth?.structure.status).not.toBe('failed');
    expect(memoryRows()).toEqual(rolledBack);
  });

  it('applies every automatic repair in one durable run, each with its own receipt and rollback', async () => {
    insertTwoRepairs();
    const before = memoryRows().slice(0, 2);
    const fixed = await fixKnowledge(root, 'supersede-repair-worker', Date.now() + 30000);
    expect(fixed.receipts.map((receipt) => [receipt.action?.operation, receipt.state])).toEqual([
      ['knowledge.repair-supersede-links', 'repaired'],
      ['knowledge.merge-empty-session-summaries', 'repaired'],
    ]);
    expect(fixed.withheld).toEqual([]);
    expect((await assess()).proposals).toEqual([]);
    // Oldest first: each durable rollback guards only the rows its own repair changed.
    for (const [index, receipt] of fixed.receipts.entries())
      await rollbackJob(receipt.id, `rollback-each-${index}`);
    expect(memoryRows().slice(0, 2)).toEqual(before);
  });

  it('skips a rolled-back repair, lists its receipt and still applies the others', async () => {
    insertTwoRepairs();
    const [links] = (await assess()).proposals;
    const { receipt } = await applyJob(links!);
    await rollbackJob(receipt.id, 'rollback-links');
    const retired = decisionRows();

    for (const fix of [
      () => fixKnowledge(root, 'supersede-repair-worker', Date.now() + 30000),
      // The merge changed the store, so the withheld proposal now has a new id.
      () => runKnowledgeDoctor(root, { fix: true, budgetMs: 10000 }),
    ]) {
      const report = await fix();
      expect(report.withheld).toMatchObject([
        { receipt: { id: receipt.id }, reason: expect.stringContaining('was rolled back') },
      ]);
      expect(decisionRows()).toEqual(retired);
    }
    // A defect found later is repaired; the rolled-back rows stay as the caller left them.
    insertDecision('D3', 'Sign every tag.', 'Self-linked.', { supersededBy: 'D3' });
    const later = await fixKnowledge(root, 'supersede-repair-worker', Date.now() + 30000);
    expect(later.receipts.map((entry) => entry.action?.arguments.decisionIds)).toEqual([['D3']]);
    expect(decisionRows().slice(0, 2)).toEqual(retired);
  });

  it('says how many repairs remain when the budget ends between two of them', async () => {
    insertTwoRepairs();
    const now = Date.now.bind(Date);
    const applied = getBrainNativeDb(root)!.prepare(
      "SELECT COUNT(*) AS n FROM main._nexus_meta WHERE key LIKE 'knowledge_repair:%'",
    );
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => now() + (applied.get()?.n ? 60000 : 0));
    try {
      const report = await runKnowledgeDoctor(root, { fix: true, budgetMs: 10000 });
      expect(report.receipts).toHaveLength(1);
      expect(report.health.coverage.maintenanceState).toBe('pending');
      expect(report.health.coverage.reasons.join(' ')).toContain(
        '1 automatic repair(s) remain; run cleo doctor knowledge --fix --actor <agent>',
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a repair the deadline interrupted in the remaining count, and the next run applies it', async () => {
    insertTwoRepairs();
    const db = getBrainNativeDb(root)!;
    const now = Date.now.bind(Date);
    const jobs = db.prepare(
      "SELECT COUNT(*) AS n FROM main.background_jobs WHERE operation = 'doctor.knowledge'",
    );
    // Time runs out once the first repair is prepared and committed, before it is applied.
    let late = false;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
      late ||= !db.isTransaction && Boolean(jobs.get()?.n);
      return now() + (late ? 60000 : 0);
    });
    try {
      const report = await fixKnowledge(root, 'supersede-repair-worker', now() + 30000);
      expect(report.receipts).toEqual([]);
      expect(report.withheld).toEqual([]);
      expect(report.health.coverage).toMatchObject({
        maintenanceState: 'pending',
        nextAction: 'cleo doctor knowledge --fix --actor <agent> --budget-ms 30000',
      });
      expect(report.health.coverage.reasons.join(' ')).toContain('2 automatic repair(s) remain;');
    } finally {
      clock.mockRestore();
    }
    const next = await fixKnowledge(root, 'supersede-repair-worker', Date.now() + 30000);
    expect(next.receipts.map((receipt) => receipt.state)).toEqual(['repaired', 'repaired']);
  });

  it('applies its repairs in a large store when less than the default budget is left', async () => {
    insertTwoRepairs();
    const db = getBrainNativeDb(root)!;
    db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2099)
      INSERT INTO main.brain_observations (id, type, title, narrative)
        SELECT printf('O-%05d', i), 'discovery', 'Note ' || i, 'Finding ' || i FROM n`);
    const start = Date.now();
    const jobs = db.prepare(
      "SELECT COUNT(*) AS n FROM main.background_jobs WHERE operation = 'doctor.knowledge'",
    );
    // A stopped clock with 30 s left at first, and 1.9 s once a repair is prepared.
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => start + (jobs.get()?.n ? 28100 : 0));
    try {
      const report = await fixKnowledge(root, 'supersede-repair-worker', start + 30000);
      expect(report.withheld).toEqual([]);
      expect(report.receipts.map((receipt) => receipt.state)).toEqual(['repaired', 'repaired']);
    } finally {
      clock.mockRestore();
    }
  }, 60000);

  it('stays within its budget with thousands of supersedes edges', async () => {
    const db = getBrainNativeDb(root)!;
    // 6000 current observations; 8000 edges end at the last 1200 of them.
    db.exec(`
      BEGIN;
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 5999)
      INSERT INTO main.brain_observations (id, type, title, narrative)
        SELECT printf('O-%05d', i), 'discovery', 'Note ' || i, 'Finding ' || i FROM n;
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 7999)
      INSERT INTO main.brain_page_edges (from_id, to_id, edge_type, weight, provenance)
        SELECT 'observation:source-' || i, printf('observation:O-%05d', 4800 + i % 1200),
               'supersedes', 0.9, 'observer-reflector' FROM n;
      COMMIT;`);
    const budgetMs = 2500;
    const startedAt = performance.now();
    const { health } = await runKnowledgeDoctor(root, { dryRun: true, budgetMs });
    const elapsedMs = performance.now() - startedAt;
    const finding = health.findings.find((entry) =>
      entry.id.startsWith('supersede-observation-edges:'),
    );
    expect(finding?.description).toMatch(/^1200 current observation/);
    expect(finding?.affectedRecordIds).toHaveLength(25);
    expect(finding?.affectedRecordIds[0]).toBe('O-04800');
    expect(elapsedMs).toBeLessThan(budgetMs + 500);

    let tick = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => tick++);
    try {
      expect(scanObservationSupersedeEdges(db, 10)).toMatchObject({
        totalCurrentObservations: 10,
        scanned: 10,
        total: 1200,
      });
    } finally {
      clock.mockRestore();
    }
  }, 60000);

  it('lists the 100 most similar pairs and reports the full count', async () => {
    for (let index = 0; index < 16; index++)
      insertDecision(
        `D${200 + index}`,
        `Scheduled garbage collection found worktrees holding commits batch${index < 2 ? 0 : index}`,
        'Why',
      );
    const { health } = await assess();
    const listed = health.findings.filter((finding) =>
      finding.id.startsWith('supersede-similarity:'),
    );
    expect(listed).toHaveLength(100);
    // The one pair with identical wording ranks first.
    expect(listed[0]?.affectedRecordIds).toEqual(['D200', 'D201']);
    expect(health.semantics.reasons).toContainEqual(
      expect.stringMatching(/^120 similarity-only .* Only the 100 most similar are listed\.$/),
    );
  });

  it('stops the similarity scan at its deadline and reports what it covered', async () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({
      id: `D${100 + index}`,
      decision: `Scheduled garbage collection found worktrees holding unmerged commits batch${index}`,
      rationale: 'Why',
      invalid_at: null,
      superseded_by: null,
      supersedes: null,
      confirmation_state: 'accepted',
    }));
    expect(scanSimilarityOnlyDecisionPairs(rows)).toMatchObject({ scanned: 40, total: 40 });
    expect(scanSimilarityOnlyDecisionPairs(rows).pairs).toHaveLength((40 * 39) / 2);
    let tick = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => tick++);
    try {
      const partial = scanSimilarityOnlyDecisionPairs(rows, [], 10);
      expect(partial).toMatchObject({ scanned: 10, total: 40 });
      expect(partial.pairs).toHaveLength((10 * 9) / 2);
    } finally {
      clock.mockRestore();
    }
  });

  it('validates pure scanner and link-codec edge cases deterministically', () => {
    expect(encodeObservationMergeLinks([{ id: 'O-2', survivorId: 'O-3' }])).toEqual(['O-2->O-3']);
    expect(decodeObservationMergeLinks(['O-1->O-1']).ok).toBe(false);
    expect(decodeObservationMergeLinks(['O-1->O-2', 'O-2->O-3']).ok).toBe(false);
    expect(decodeObservationMergeLinks([]).ok).toBe(false);

    const row = (
      id: string,
      fields: Partial<Parameters<typeof scanBrokenDecisionLinks>[0][number]> = {},
    ) => ({
      id,
      decision: `Rule ${id}`,
      rationale: 'Why',
      invalid_at: null,
      superseded_by: null,
      supersedes: null,
      confirmation_state: 'accepted',
      ...fields,
    });
    const repairs = (rows: Parameters<typeof scanBrokenDecisionLinks>[0]) =>
      scanBrokenDecisionLinks(rows).map((item) => [item.kind, item.repair]);
    expect(repairs([row('D1', { superseded_by: 'D9', invalid_at: '2026-10-01' })])).toEqual([
      ['dangling-link', { decisionId: 'D1', clearSupersededBy: true }],
    ]);
    // A broken `supersedes` never clears the row's real successor.
    expect(
      repairs([
        row('D1', { supersedes: 'D1', superseded_by: 'D2', invalid_at: '2026-10-01' }),
        row('D2', { supersedes: 'D1' }),
      ]),
    ).toEqual([['self-link', { decisionId: 'D1', clearSupersededBy: false, supersedes: null }]]);
    // Two predecessors leave the backlink ambiguous, so it is not guessed.
    expect(
      repairs([row('D1', { superseded_by: 'D3' }), row('D2', { superseded_by: 'D3' }), row('D3')]),
    ).toEqual([]);
    // Settling a one-way `supersedes` would retire a current decision: list it instead.
    const oneWay = [row('D1'), row('D2', { supersedes: 'D1' })];
    expect(repairs(oneWay)).toEqual([]);
    expect(scanQuestionableDecisionLinks(oneWay)).toMatchObject([
      { previousId: 'D1', successorId: 'D2', kind: 'not-retired' },
    ]);
    // A proposed successor holds its replacement on purpose (T15658).
    expect(
      scanQuestionableDecisionLinks([
        row('D1'),
        row('D2', { supersedes: 'D1', confirmation_state: 'proposed' }),
      ]),
    ).toEqual([]);

    const declared = scanDeclaredDecisionReplacements([
      {
        id: 'D1',
        decision: 'Original rule',
        rationale: 'Initial',
        invalid_at: null,
        superseded_by: null,
        supersedes: null,
        confirmation_state: 'accepted',
      },
      {
        id: 'D2',
        decision: 'Amend D1 to tighten verification scope',
        rationale: 'Updated',
        invalid_at: null,
        superseded_by: null,
        supersedes: null,
        confirmation_state: 'accepted',
      },
    ]);
    expect(declared).toHaveLength(1);
    expect(declared[0]).toMatchObject({ previousId: 'D1', successorId: 'D2', verb: 'amend' });

    const sim = scanSimilarityOnlyDecisionPairs(
      [
        {
          id: 'D1',
          decision: 'Scheduled garbage collection found seven worktrees with unmerged commits',
          rationale: 'First',
          invalid_at: null,
          superseded_by: null,
          supersedes: null,
          confirmation_state: 'accepted',
        },
        {
          id: 'D2',
          decision: 'Scheduled garbage collection found eight worktrees with unmerged commits',
          rationale: 'Second',
          invalid_at: null,
          superseded_by: null,
          supersedes: null,
          confirmation_state: 'accepted',
        },
      ],
      [],
    ).pairs;
    expect(sim).toHaveLength(1);
    expect(sim[0]?.olderId).toBe('D1');
    expect(sim[0]?.newerId).toBe('D2');
  });
});
