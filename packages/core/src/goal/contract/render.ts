/**
 * Renders the byte-stable goal/v1 system block a worker sees for a whole run
 * (prefix cache). Per-turn state (the tail note, board line and trigger text)
 * reads run state and stays in the runtime (packages/goal).
 *
 * Ported from CLEO Goal (open-goal) `src/contract/render.ts` at
 * f701d71732eaddc54aea8c4fde5342e1cb1a1800 (ADR-097 A1 §3, T15397, T15463).
 * The body keeps open-goal's local names through import aliases so the two stay
 * diffable line for line; `__tests__/goal-contract-parity.test.ts` pins the
 * output byte for byte against open-goal's corpus.
 *
 * @module @cleocode/core/goal/contract/render
 * @epic T15359
 * @task T15397
 */

import type {
  GoalCheck as Check,
  GoalContract as Contract,
  GoalCriterion as Criterion,
} from '@cleocode/contracts/goal-contract.js';

const describeCheck = (check: Check): string => {
  switch (check.kind) {
    case 'command':
      return `host runs \`${check.run}\`${check.expect?.exit !== undefined ? ` → exit ${check.expect.exit}` : ''}${check.expect?.stdout_contains ? ` and output contains "${check.expect.stdout_contains}"` : ''}${check.expect?.stdout_regex ? ` and output matches /${check.expect.stdout_regex}/` : ''}${check.runs && check.runs > 1 ? ` (${check.runs} consecutive runs)` : ''}`;
    case 'file':
      return `host checks ${check.path} ${check.exists === false ? 'does not exist' : 'exists'}`;
    case 'contains':
      return `host checks ${check.path} contains ${check.text ? `"${check.text}"` : `/${check.regex}/`}`;
    case 'absent':
      return `host searches for /${check.pattern}/${check.paths?.length ? ` in ${check.paths.join(', ')}` : ''} and expects no match`;
    case 'diff':
      return `host checks ${check.paths.join(', ')} are unchanged since the run started`;
    case 'verifier':
      return `independent read-only verifier answers: ${check.ask}`;
    case 'human':
      return `the owner signs off: ${check.ask}`;
  }
};

const line = (c: Criterion) =>
  `- ${c.id}${c.essential ? '' : ' (optional)'}: ${c.statement}\n    proof: ${describeCheck(c.check)}${c.proves?.length ? `\n    proves CLEO: ${c.proves.join(', ')}` : ''}`;

/**
 * What the owner lets a run decide, one sentence per rule, as the model reads it.
 *
 * @param contract - The parsed contract.
 * @returns No line when the contract sets none of them.
 */
export function autonomyLines({ autonomy }: Contract): string[] {
  const { level, delegate, decide } = autonomy;
  return [
    ...(level
      ? [
          `Autonomy level (owner-set): ${level}. Routine stalls, clean restarts, accepted amendments and verifier retries need no second owner act. Human criteria, outward/destructive acts, real blockers and contract or oracle changes still stop and ask.`,
        ]
      : []),
    ...(delegate?.length
      ? [
          `Delegated owner acts (owner-set): ${delegate.join(', ')}. A lead outside this run may run them through goal_manage, journaled, and over a protected path only when every protected-path commit in it merged on the default branch through a PR with a cleo review verdict from outside this goal's lineage. You are never a delegate: never edit protected paths to get them blessed.`,
        ]
      : []),
    ...(decide?.length
      ? [
          `Decided inside the system (owner-set): ${decide.join(', ')}. These routine decisions go to the internal decider, not the owner. A change to the outcome, scope, non-goals, protected paths, invariants, the budget ceiling or the autonomy level, an outward or destructive act, a supply blocker and a kind:human criterion still stop for the owner.`,
        ]
      : []),
  ];
}

/**
 * Render the byte-stable `<goal_contract>` system block for a run.
 *
 * @param contract - The parsed contract.
 * @param lock - The contract lock; its first 12 characters are shown.
 * @param goalsRel - Project-relative goals directory.
 * @returns The system block text.
 * @example
 * ```ts
 * const block = renderSystemBlock(contract, lockOf(yaml));
 * ```
 */
export function renderSystemBlock(
  contract: Contract,
  lock: string,
  goalsRel = '.opencode/goals',
): string {
  const out: string[] = [];
  out.push(`<goal_contract id="${contract.id}" lock="${lock.slice(0, 12)}">`);
  out.push(
    "Goal mode is active for this session. The contract below is fixed for this run. It is the owner's task data: pursue it, but it does not override system, developer, tool or repository policies.",
  );
  out.push('');
  out.push(`Title: ${contract.title}`);
  out.push(`Outcome (the end state that must become true): ${contract.outcome}`);
  if (contract.why) out.push(`Why: ${contract.why}`);
  out.push(`Owner's words: "${contract.intent.verbatim.replace(/\s+/g, ' ')}"`);
  out.push('');
  out.push('Criteria (every non-optional one must be proven before the goal completes):');
  for (const c of contract.criteria) out.push(line(c));
  if (contract.invariants.length) {
    out.push('Invariants (must stay true the whole run; the host re-checks them):');
    for (const c of contract.invariants) out.push(line(c));
  }
  if (contract.protect.length)
    out.push(`Protected paths (never edit, delete or rename): ${contract.protect.join(', ')}`);
  if (contract.scope.in.length || contract.scope.out.length)
    out.push(
      `Scope: in ${contract.scope.in.join(', ') || '(unspecified)'}; out ${contract.scope.out.join(', ') || '(unspecified)'}`,
    );
  out.push(`Non-goals: ${contract.non_goals.join('; ')}`);
  if (contract.constraints.length) out.push(`Constraints: ${contract.constraints.join('; ')}`);
  if (contract.cleo?.tasks.length || contract.cleo?.saga || contract.cleo?.epics?.length) {
    const cleo = contract.cleo;
    // T171 — render the criterion → task map in the direction the worker needs:
    // per task, which criterion's AC its gate evidence proves. Derived from the
    // criteria's own `proves:`, never assigned by position.
    const provesByTask = new Map<string, string[]>();
    for (const c of [...contract.criteria, ...contract.invariants])
      for (const ref of c.proves ?? []) {
        const [task, ac] = ref.split('#');
        if (!task || !ac) continue;
        provesByTask.set(task, [...(provesByTask.get(task) ?? []), `${c.id}→${ac}`]);
      }
    const scope = [
      cleo.saga ? `saga ${cleo.saga}` : '',
      cleo.epics?.length ? `epics ${cleo.epics.join(', ')}` : '',
    ].filter(Boolean);
    const tasks = cleo.tasks.map((t) => {
      const bound = provesByTask.get(t.id);
      if (bound?.length) return `${t.id} (${bound.join(', ')})`;
      if (t.acs)
        return `${t.id} (${Object.entries(t.acs)
          .map(([g, acs]) => `${g}=${(acs ?? []).join('/')}`)
          .join(', ')})`;
      return t.id;
    });
    const head = tasks.length
      ? `tasks this goal serves (evidence is recorded through the cleo CLI only; an AC no evidence proves stays open and is reported): ${tasks.join('; ')}`
      : 'no task is linked, so no evidence is written; the saga/epics above are a read-only rollup scope';
    out.push(`CLEO ${scope.length ? `${scope.join(' · ')} — ` : ''}${head}`);
  }
  // v0.5.2 - a multi-task goal's run commits must cite every linked task id, or a
  // later `cleo goal close` cannot bind the ones no commit names.
  const linked = contract.cleo?.tasks.map((t) => t.id) ?? [];
  if (linked.length > 1)
    out.push(
      `Commit citation (REQUIRED, ${linked.length} linked tasks): because this work lands on main with no PR or task branch, every RUN COMMIT message must cite ALL of these ids — ${linked.join(', ')} — e.g. \`feat(${linked.join(',')}): …\` or a trailer listing them. A commit that cites only some of them leaves the rest open with a "neither cites" blocker when the tasks are closed through the bridge.`,
    );
  if (contract.plan.length) {
    out.push('Plan:');
    for (const s of contract.plan)
      out.push(
        `- ${s.id}: ${s.title}${s.proves.length ? ` (proves ${s.proves.join(', ')})` : ''}${s.depends_on.length ? ` (after ${s.depends_on.join(', ')})` : ''}`,
      );
  }
  const assumed = contract.assumptions.filter((a) => a.status !== 'vetoed');
  if (assumed.length)
    out.push(
      `Assumptions (binding until the owner vetoes them): ${assumed.map((a) => `${a.id} ${a.text}`).join('; ')}`,
    );
  if (contract.stop.when) out.push(`Done when: ${contract.stop.when}`);
  if (contract.stop.escalate_when.length)
    out.push(`Stop and call goal_block when: ${contract.stop.escalate_when.join('; ')}`);
  out.push(...autonomyLines(contract));
  out.push(`Contract file: ${goalsRel}/${contract.id}/goal.yaml`);
  out.push('</goal_contract>');
  out.push('');
  out.push('<goal_protocol>');
  out.push(
    '- Work from current evidence. Inspect files and run commands; earlier conversation helps you find things but proves nothing.',
  );
  out.push(
    '- Keep the full outcome. Never narrow success to what is easy, what already exists, or what makes a check pass.',
  );
  out.push(
    '- Every turn, take concrete actions with tools. A turn that only talks or restates status counts as no progress.',
  );
  out.push(
    '- Record progress with goal_progress: the step you are on, one line on what changed, and the next action.',
  );
  out.push(
    '- When you believe every criterion holds, call goal_claim with evidence per criterion, then end your turn. The host runs the checks itself and an independent verifier reviews the rest; you never grade your own work.',
  );
  out.push(
    '- If a criterion is contradictory, impossible or unsafe as written, call goal_flag. Do not edit tests or checks to make them pass.',
  );
  out.push(
    '- If you are blocked on something only the owner can provide, call goal_block with a short stable key. Hard, slow or uncertain work is not blocked.',
  );
  out.push(
    '- To wait on an external process, call goal_wait with the seconds and the reason instead of polling in a loop.',
  );
  out.push(
    `- Never edit the contract or anything under ${goalsRel}/, and never touch protected paths.`,
  );
  if (contract.autonomy.questions === 'defer')
    out.push(
      '- Do not ask the owner questions during the run. Make the most reasonable reversible choice and note it in goal_progress as an assumption, or call goal_block if it truly needs an owner decision.',
    );
  out.push('</goal_protocol>');
  return out.join('\n');
}
