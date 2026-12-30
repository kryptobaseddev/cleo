/**
 * open-goal's goal/v1 contract tests, run against core/goal/contract (T15397
 * AC2). Each block is the named open-goal file at
 * f2c49d53ef3f1199d4e568f88eab2b0ce84983d1, ported from bun:test to vitest with
 * its assertions unchanged. Left in the runtime: tests that need run state or
 * engine modules (the tail note, loop stops, next-work, policy classification,
 * continuation YAML, workstream dispatch and returns, the registry order).
 *
 * @task T15397
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GoalAutonomy as Autonomy } from '@cleocode/contracts/goal-contract.js';
import {
  GOAL_AUTONOMY_LEVEL_POLICY as AUTONOMY_LEVEL_POLICY,
  GOAL_AUTONOMY_LEVELS as AUTONOMY_LEVELS,
} from '@cleocode/contracts/goal-contract.js';
import { describe, expect, test } from 'vitest';
import { gateForCheck, isHostCheck, priorityWeight } from '../helpers.js';
import { parseContract, parseCount, parseDuration } from '../parse.js';
import { renderSystemBlock } from '../render.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const valid = readFileSync(join(fixtures, 'corpus', 'valid.goal.yaml'), 'utf8');

// open-goal test/unit/priority.fixture.ts
const DEMO_GOAL_BASE = (extra: string) => `schema: goal/v1
id: demo
title: Demo goal
${extra}intent:
  verbatim: "v"
outcome: something is true
non_goals: [x]
criteria:
  - id: C1
    statement: it SHALL hold
    check: {kind: file, path: done.txt}
plan:
  - {id: S1, title: Do it, proves: [C1]}
`;

describe('open-goal test/unit/contract.test.ts', () => {
  const errors = (text: string, slug?: string) =>
    parseContract(text, { slug })
      .issues.filter((i) => i.level === 'error')
      .map((i) => `${i.path}: ${i.message}`);
  const warnings = (text: string) =>
    parseContract(text)
      .issues.filter((i) => i.level === 'warning')
      .map((i) => `${i.path}: ${i.message}`);
  const edit = (from: string | RegExp, to: string) => {
    const out = valid.replace(from, to);
    if (out === valid) throw new Error(`fixture edit did not apply: ${from}`);
    return out;
  };

  describe('goal/v1 contract', () => {
    test('a complete contract parses with no errors and fills defaults', () => {
      const result = parseContract(valid, { slug: 'checkout-latency' });
      expect(result.issues.filter((i) => i.level === 'error')).toEqual([]);
      const c = result.contract!;
      expect(c.criteria.map((x) => x.id)).toEqual(['C1', 'C2', 'C3']);
      expect(c.criteria[2]!.essential).toBe(false);
      expect(c.invariants[0]!.essential).toBe(true);
      expect(c.budget).toEqual({
        turns: 40,
        wallMs: 3 * 3_600_000,
        tokens: 3_000_000,
        cost_usd: 15,
      });
      expect(c.autonomy).toEqual({
        questions: 'defer',
        on_user_message: 'steer',
        on_interrupt: 'pause',
        amend: [],
        on_stall: 'pause',
      });
      expect(c.verification).toEqual({ mode: 'host+verifier', max_rejections: 3, read: [] });
      expect(c.assumptions[0]!.status).toBe('assumed');
      expect(result.lock).toHaveLength(64);
    });

    const cases: Array<[string, string, RegExp]> = [
      [
        'missing non-goals',
        edit(/non_goals:\n {2}- Redesigning the cart schema\n/, ''),
        /non_goals: list at least one non-goal/,
      ],
      [
        'no essential criterion',
        edit(/criteria:\n {2}- id: C1\n/, 'criteria:\n  - id: C1\n    essential: false\n').replace(
          '  - id: C2\n',
          '  - id: C2\n    essential: false\n',
        ),
        /at least one criterion must be essential/,
      ],
      [
        'criterion without a check',
        edit(
          `    check: {kind: command, run: "npm run test:checkout", expect: {exit: 0}, timeout: 300, live: true}\n`,
          '',
        ),
        /check is required/,
      ],
      ['unknown check kind', edit('kind: verifier', 'kind: vibes'), /unknown check kind "vibes"/],
      ['bad criterion id', edit('  - id: C2', '  - id: crit-2'), /id must look like C1/],
      ['duplicate id', edit('  - id: C2', '  - id: C1'), /duplicate id C1/],
      [
        'invariant that is not host-checkable',
        edit(
          `run: "npm test"}`,
          `run: "npm test"}\n  - id: I2\n    statement: Code stays readable\n    check: {kind: verifier, ask: readable?}`,
        ),
        /invariants must be host-checkable/,
      ],
      [
        'plan proves an unknown criterion',
        edit('proves: [C3]', 'proves: [C9]'),
        /unknown criterion C9/,
      ],
      [
        'plan cycle',
        edit(
          '{id: S1, title: Profile the slow path}',
          '{id: S1, title: Profile the slow path, depends_on: [S3]}',
        ),
        /cycle/,
      ],
      ['bad budget', edit('wall: 3h', 'wall: soon'), /wall must be a duration/],
      [
        'unknown budget key',
        edit(
          'budget: {turns: 40, wall: 3h, tokens: 3M, cost_usd: 15}',
          'budget: {max_turns: 100000}',
        ),
        /budget\.max_turns: unknown key; allowed: turns, wall, tokens, cost_usd/,
      ],
      [
        'budget is not a mapping',
        edit('budget: {turns: 40, wall: 3h, tokens: 3M, cost_usd: 15}', 'budget: 100000'),
        /budget must be a mapping/,
      ],
      ['wrong schema', edit('schema: goal/v1', 'schema: goal/v0'), /schema must be "goal\/v1"/],
      ['missing intent', edit(/intent:\n {2}verbatim: .*\n/, ''), /intent\.verbatim/],
      ['command without run', edit(`run: "npm test"`, `run: ""`), /command check needs run/],
      [
        'bad regex',
        edit(`stdout_regex: "p95=(1|2[0-4])\\\\d\\\\dms"`, `stdout_regex: "p95=("`),
        /not a valid regular expression/,
      ],
    ];
    for (const [name, text, pattern] of cases) {
      test(`rejects: ${name}`, () => {
        const found = errors(text);
        expect(found.some((e) => pattern.test(e))).toBe(true);
        expect(parseContract(text).contract).toBeUndefined();
      });
    }

    test('the repair path tolerates unknown budget metadata keys, but nothing else', () => {
      const stale = edit(
        'budget: {turns: 40, wall: 3h, tokens: 3M, cost_usd: 15}',
        "budget: {turns: 40, rationale: 'owner raised the cap'}",
      );
      expect(parseContract(stale).contract).toBeUndefined();
      const repaired = parseContract(stale, { tolerateUnknownBudgetKeys: true });
      expect(repaired.contract?.budget.turns).toBe(40);
      // The tolerance is narrow: a broken budget value is still an error.
      const broken = edit(
        'budget: {turns: 40, wall: 3h, tokens: 3M, cost_usd: 15}',
        'budget: {turns: soon, rationale: x}',
      );
      expect(parseContract(broken, { tolerateUnknownBudgetKeys: true }).contract).toBeUndefined();
    });

    test('rejects a slug that does not match the directory', () => {
      expect(errors(valid, 'other-slug').join('\n')).toMatch(/must match its directory name/);
    });

    test('rejects invalid YAML', () => {
      expect(errors('schema: goal/v1\ncriteria: [unclosed').join('\n')).toMatch(/not valid YAML/);
    });

    test('warns on vague adjectives without a number and on activity outcomes', () => {
      const text = edit(
        'outcome: Checkout API p95 is below 250ms on the documented slow path',
        'outcome: Keep improving checkout so it is fast and robust',
      );
      const found = warnings(text).join('\n');
      expect(found).toMatch(/reads as an activity/);
      expect(found).toMatch(/fast, robust/);
      expect(parseContract(text).contract).toBeDefined();
    });

    test('durations and counts', () => {
      expect(parseDuration('90m')).toBe(5_400_000);
      expect(parseDuration('1h30m')).toBe(5_400_000);
      expect(parseDuration(45)).toBe(2_700_000);
      expect(parseDuration('soon')).toBeUndefined();
      expect(parseCount('3M')).toBe(3_000_000);
      expect(parseCount('400k')).toBe(400_000);
      expect(parseCount('1.5m')).toBe(1_500_000);
      expect(parseCount('lots')).toBeUndefined();
    });

    test('the system block is byte-stable and carries no run state', () => {
      const { contract, lock } = parseContract(valid);
      const a = renderSystemBlock(contract!, lock);
      const b = renderSystemBlock(contract!, lock);
      expect(a).toBe(b);
      expect(a).toContain('<goal_contract id="checkout-latency"');
      expect(a).toContain('C1: WHEN npm run test:checkout runs');
      expect(a).toContain('Protected paths');
      expect(a).not.toMatch(/turn \d|budget:/i);
    });
  });

  describe('yaml errors', () => {
    test('point at an unquoted value that contains a colon', () => {
      const text = `schema: goal/v1\nid: x\ncriteria:\n  - id: C1\n    statement: file SHALL contain "status: ok"\n`;
      expect(errors(text).join('\n')).toMatch(/line 5 has an unquoted value containing ": "/);
    });
  });

  describe('multi-line command checks (T021)', () => {
    // The exact defect class from run 0ffe5ac6e001 C3: a YAML folded scalar (>-)
    // whose more-indented for-body kept literal newlines, so the host shell
    // executed the skill directory as a command. Pinned verbatim.
    const MANGLED = `schema: goal/v1
id: multi-line-command
title: t
intent:
  verbatim: v
outcome: o
non_goals: [x]
criteria:
  - id: C1
    statement: s
    check:
      kind: command
      run: >-
        echo one;
        for s in a b; do
          echo "$s/x.py"
          /tmp || exit 1;
        done
      expect: {exit: 0}
`;
    test('warns when a command check spans lines', () => {
      const { issues } = parseContract(MANGLED, { slug: 'multi-line-command' });
      const warning = issues.find(
        (i) => i.level === 'warning' && i.path.includes('run') && i.message.includes('spans lines'),
      );
      expect(warning).toBeDefined();
      expect(warning!.message).toContain('folded scalars');
    });

    test('no warning for a one-line command', () => {
      const { contract, issues } = parseContract(valid);
      expect(contract).toBeDefined();
      expect(issues.some((i) => i.message.includes('spans lines'))).toBe(false);
    });

    test('the warning is not an error: the contract still parses', () => {
      const { contract } = parseContract(MANGLED, { slug: 'multi-line-command' });
      expect(contract).toBeDefined();
      expect(contract!.criteria[0]!.check.kind).toBe('command');
    });
  });

  // v0.5.0 — the optional CLEO linkage block. A contract without it must behave
  // exactly as before, and the block NEVER carries a positional AC mapping: an AC
  // is stated explicitly against the gate whose evidence proves it.
  describe('cleo.tasks (v0.5.0)', () => {
    const withCleo = (yaml: string) =>
      parseContract(`${valid}\n${yaml}`, { slug: 'checkout-latency' });

    test('absent: no cleo field, byte-for-byte the old behaviour', () => {
      const { contract, issues } = parseContract(valid, { slug: 'checkout-latency' });
      expect(issues.filter((i) => i.level === 'error')).toEqual([]);
      expect(contract!.cleo).toBeUndefined();
      expect(renderSystemBlock(contract!, 'a'.repeat(64))).not.toContain(
        'CLEO tasks this goal serves',
      );
    });

    test('a bare list of task ids links them for reporting with no AC claim', () => {
      const { contract, issues } = withCleo('cleo:\n  tasks: [T080, T082]\n');
      expect(issues.filter((i) => i.level === 'error')).toEqual([]);
      expect(contract!.cleo).toEqual({ tasks: [{ id: 'T080' }, { id: 'T082' }] });
    });

    test('an explicit gate→AC map is parsed verbatim (never positionally inferred)', () => {
      const { contract, issues } = withCleo(
        'cleo:\n  tasks:\n    - id: T081\n      acs:\n        testsPassed: [AC2, AC3]\n        qaPassed: [AC4]\n',
      );
      expect(issues.filter((i) => i.level === 'error')).toEqual([]);
      expect(contract!.cleo).toEqual({
        tasks: [{ id: 'T081', acs: { testsPassed: ['AC2', 'AC3'], qaPassed: ['AC4'] } }],
      });
      expect(renderSystemBlock(contract!, 'a'.repeat(64))).toContain('CLEO tasks this goal serves');
      expect(renderSystemBlock(contract!, 'a'.repeat(64))).toContain('testsPassed=AC2/AC3');
    });

    test('a malformed task id, an unknown gate and a duplicate are each refused', () => {
      const bad = (yaml: string) =>
        parseContract(`${valid}\n${yaml}`).issues.filter((i) => i.level === 'error');
      expect(bad('cleo:\n  tasks: ["not-a-task"]\n').some((i) => i.path === 'cleo.tasks[0]')).toBe(
        true,
      );
      expect(
        bad('cleo:\n  tasks:\n    - id: T081\n      acs:\n        vibes: [AC1]\n').some((i) =>
          i.message.includes('unknown gate'),
        ),
      ).toBe(true);
      expect(
        bad('cleo:\n  tasks: [T080, T080]\n').some((i) => i.message.includes('duplicate task')),
      ).toBe(true);
    });

    test('a MULTI-task goal renders the commit-citation requirement; a single-task goal does not', () => {
      const multi = parseContract(`${valid}\ncleo:\n  tasks: [T123, T124]\n`);
      const block = renderSystemBlock(multi.contract!, 'a'.repeat(64));
      expect(block).toContain('Commit citation (REQUIRED, 2 linked tasks)');
      expect(block).toContain('T123, T124');
      expect(block).toContain('feat(T123,T124)');
      const single = parseContract(`${valid}\ncleo:\n  tasks: [T123]\n`);
      expect(renderSystemBlock(single.contract!, 'a'.repeat(64))).not.toContain('Commit citation');
    });

    test('a criterion may declare a precise proves binding; a malformed one is refused and it renders', () => {
      const text = (extra: string) =>
        `schema: goal/v1\nid: t\ntitle: t\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: command, run: "bun test a.test.ts"}\n${extra}`;
      const ok = parseContract(text('    proves: ["T081#AC2", "T082#AC4"]\n'));
      expect(ok.issues.filter((i) => i.level === 'error')).toEqual([]);
      expect(ok.contract!.criteria[0]!.proves).toEqual(['T081#AC2', 'T082#AC4']);
      expect(renderSystemBlock(ok.contract!, 'a'.repeat(64))).toContain(
        'proves CLEO: T081#AC2, T082#AC4',
      );
      expect(
        parseContract(text('    proves: ["AC2"]\n')).issues.some(
          (i) => i.level === 'error' && i.path === 'criteria[0].proves',
        ),
      ).toBe(true);
    });

    test('a legacy acs map is still read but warned as deprecated', () => {
      const { contract, issues } = parseContract(
        `${valid}\ncleo:\n  tasks:\n    - id: T081\n      acs:\n        testsPassed: [AC2]\n`,
      );
      expect(contract!.cleo!.tasks[0]!.acs).toEqual({ testsPassed: ['AC2'] });
      expect(issues.some((i) => i.level === 'warning' && i.message.includes('deprecated'))).toBe(
        true,
      );
    });

    test('proves accepts all three satisfies AC-reference forms', () => {
      const text = (extra: string) =>
        `schema: goal/v1\nid: t\ntitle: t\nintent:\n  verbatim: "x"\noutcome: y\nnon_goals: [z]\ncriteria:\n  - id: C1\n    statement: s\n    check: {kind: file, path: f}\n${extra}`;
      const forms = [
        'T123#AC2',
        'T123#0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
        'T123#AC2@00000000000001',
      ];
      const ok = parseContract(text(`    proves: [${forms.map((f) => `"${f}"`).join(', ')}]\n`));
      expect(ok.issues.filter((i) => i.level === 'error')).toEqual([]);
      expect(ok.contract!.criteria[0]!.proves?.join(',')).toBe(forms.join(','));
      expect(
        parseContract(text('    proves: ["T123"]\n')).issues.some(
          (i) => i.level === 'error' && i.path === 'criteria[0].proves',
        ),
      ).toBe(true);
    });
  });
});

describe('open-goal test/unit/check-keys.test.ts', () => {
  // v0.8.0 D6 — a check key the engine does not implement is a validation error,
  // never silently dropped. `stderr_contains` used to collapse the criterion to
  // bare `expect: {exit: 0}`: a check that passes while proving nothing.

  const goal = (expectBlock: string) => `schema: goal/v1
id: strict-keys
title: Strict check keys
intent: {verbatim: prove the key is executed}
outcome: the check runs exactly as written
non_goals: [other files]
criteria:
  - id: C1
    statement: the command passes
    check: {kind: command, run: "true", expect: ${expectBlock}}
`;

  test('an unknown expectation key is an error naming the key', () => {
    const parsed = parseContract(goal(`{stderr_contains: "x"}`), { slug: 'strict-keys' });
    expect(parsed.contract).toBeUndefined();
    const issue = parsed.issues.find((i) => i.path.includes('expect.stderr_contains'));
    expect(issue?.level).toBe('error');
    expect(issue?.message).toContain('stderr_contains');
    expect(issue?.message).toContain('stdout_contains');
  });

  test('a typo in a supported key is not silently ignored', () => {
    const parsed = parseContract(goal(`{stdout_contains_text: "x"}`), { slug: 'strict-keys' });
    expect(parsed.contract).toBeUndefined();
    expect(
      parsed.issues.some((i) => i.path.includes('stdout_contains_text') && i.level === 'error'),
    ).toBe(true);
  });

  test('the supported keys still parse and keep their meaning', () => {
    const parsed = parseContract(goal(`{exit: 0, stdout_contains: "ok", stdout_regex: "^ok$"}`), {
      slug: 'strict-keys',
    });
    expect(parsed.contract).toBeDefined();
    expect(parsed.contract!.criteria[0]!.check).toEqual({
      kind: 'command',
      run: 'true',
      expect: { exit: 0, stdout_contains: 'ok', stdout_regex: '^ok$' },
    });
  });

  test('an omitted expect still defaults to exit 0 (documented behaviour, not a dropped key)', () => {
    const parsed = parseContract(goal('{}'), { slug: 'strict-keys' });
    expect(parsed.contract!.criteria[0]!.check).toEqual({
      kind: 'command',
      run: 'true',
      expect: { exit: 0 },
    });
  });
});

describe('open-goal test/unit/autonomy-level.test.ts', () => {
  const withAutonomy = (line: string) => `${valid}\n${line}\n`;
  const autonomyOf = (line: string) => parseContract(withAutonomy(line)).contract!.autonomy;
  const errors = (line: string) =>
    parseContract(withAutonomy(line))
      .issues.filter((i) => i.level === 'error')
      .map((i) => `${i.path}: ${i.message}`);
  const warnings = (line: string) =>
    parseContract(withAutonomy(line))
      .issues.filter((i) => i.level === 'warning')
      .map((i) => `${i.path}: ${i.message}`);

  const LEGACY: Autonomy = {
    questions: 'defer',
    on_user_message: 'steer',
    on_interrupt: 'pause',
    amend: [],
    on_stall: 'pause',
  };

  describe('T170 autonomy.level', () => {
    test("absent keeps today's behaviour byte-for-byte (no level key, stall pauses, no self-amendment)", () => {
      expect(autonomyOf('')).toEqual(LEGACY);
      expect('level' in autonomyOf('')).toBe(false);
    });

    test('standard is the documented no-routine-pause default', () => {
      expect(autonomyOf('autonomy: {level: standard}')).toEqual({
        ...LEGACY,
        level: 'standard',
        on_stall: 'continue',
        amend: ['timeout', 'recover'],
      });
      expect(AUTONOMY_LEVEL_POLICY.standard).toEqual({
        on_stall: 'continue',
        amend: ['timeout', 'recover'],
      });
    });

    test("conservative is exactly today's defaults, named", () => {
      expect(autonomyOf('autonomy: {level: conservative}')).toEqual({
        ...LEGACY,
        level: 'conservative',
      });
    });

    test('full adds only the reversible budget/plan classes; it still cannot touch criteria, checks or the policy', () => {
      expect(autonomyOf('autonomy: {level: full}')).toEqual({
        ...LEGACY,
        level: 'full',
        on_stall: 'continue',
        amend: ['timeout', 'budget', 'plan', 'recover'],
      });
    });

    test('an explicit flag may narrow a level', () => {
      expect(autonomyOf('autonomy: {level: standard, on_stall: pause}').on_stall).toBe('pause');
      expect(autonomyOf('autonomy: {level: standard, amend: [timeout]}').amend).toEqual([
        'timeout',
      ]);
      expect(autonomyOf('autonomy: {level: full, amend: [timeout, recover]}').amend).toEqual([
        'timeout',
        'recover',
      ]);
    });

    test('an explicit flag can never widen a level, and the narrowing is named as a warning', () => {
      const conservative = autonomyOf(
        'autonomy: {level: conservative, on_stall: continue, amend: [timeout]}',
      );
      expect(conservative.on_stall).toBe('pause');
      expect(conservative.amend).toEqual([]);
      const w = warnings(
        'autonomy: {level: conservative, on_stall: continue, amend: [timeout]}',
      ).join('\n');
      expect(w).toContain(`"timeout" is outside autonomy.level conservative`);
      expect(w).toContain(`autonomy.level conservative keeps the stall pause`);

      // A level never adds a class the code does not know is safe (criteria/checks/policy are not classes at all).
      expect(autonomyOf('autonomy: {level: full, amend: [plan]}').amend).toEqual(['plan']);
    });

    // T16639: ported with open-goal's messages, which its provider compares.
    test('keeps decide and its threshold, and refuses what only the owner decides', () => {
      expect(
        autonomyOf('autonomy: {decide: [stuck, resume, stuck], decide_threshold: 0.8}'),
      ).toEqual({ ...LEGACY, decide: ['stuck', 'resume'], decide_threshold: 0.8 });
      expect(errors('autonomy: {decide: [scope, wild], decide_threshold: 1}')).toEqual([
        expect.stringContaining('"scope" is a core-direction class (the scope): only the owner'),
        expect.stringContaining('unknown decision class "wild"'),
        expect.stringContaining('from 0.5 (inclusive) to below 1 (got 1)'),
      ]);
    });

    test('names each key it does not know, and none that it reads or that is empty', () => {
      const unread = (line: string) => parseContract(withAutonomy(line)).unread;
      expect(unread('autonomy: {level: full, visit_new_projects: false}')).toBeUndefined();
      expect(unread('autonomy: {launch: {decision: D1}}\nreview_by: {who: me}\nnote: ""')).toEqual([
        'autonomy.launch',
        'review_by',
      ]);
    });

    test('reads a rule with a colon back as the owner wrote it, and names what it cannot', () => {
      const parse = (from: string, to: string) => {
        expect(valid).toContain(from);
        return parseContract(valid.replace(from, () => to));
      };
      const rule = '  - No new runtime dependencies';
      const colon = 'Never change the API: other teams use it';
      const read = parse(rule, `${rule}\n  - ${colon}\n  - Node version: 24.0 # for now`);
      expect(read.contract?.constraints).toEqual([
        'No new runtime dependencies',
        colon,
        'Node version: 24.0',
      ]);
      expect(read.unread).toBeUndefined();
      const stops = parse('escalate_when: [A fix', `escalate_when: [{${colon}}, A fix`);
      expect(stops.contract?.stop.escalate_when[0]).toBe(colon);
      // Two lines of one entry are no sentence: it is named, and the next one is still read.
      const two = parse(rule, `  - Never: this\n    nor: that\n  - ${colon}`);
      expect(two.contract?.constraints).toEqual([colon]);
      expect(two.unread).toEqual(['constraints[0]']);
      // Also beside an entry that starts with the same word.
      const alike = parse(rule, '  - Never: this\n    nor: that\n  - Never: change the API');
      expect(alike.contract?.constraints).toEqual(['Never: change the API']);
      expect(alike.unread).toEqual(['constraints[0]']);
    });

    test('names an assumption or a step written as plain text, and what follows by its own place', () => {
      const plan = /^plan:\n(?: .*\n)+/m.exec(valid)?.[0] ?? '?';
      const assumptions = /^assumptions:\n(?: .*\n)+/m.exec(valid)?.[0] ?? '?';
      const text = valid
        .replace(
          assumptions,
          () => 'assumptions:\n  - Everybody has an account\n  - {id: A1, text: t, since: May}\n',
        )
        .replace(plan, () => 'plan:\n  - Measure first\n  - {id: S1, title: Do it, by: me}\n');
      const { contract, unread } = parseContract(text);
      expect(contract?.assumptions).toHaveLength(1);
      expect(contract?.plan).toHaveLength(1);
      expect(unread?.toSorted()).toEqual([
        'assumptions[0]',
        'assumptions[1].since',
        'plan[0]',
        'plan[1].by',
      ]);
    });

    test('names a block written as plain text, and nothing that may be one', () => {
      const unread = (from: string, to: string) => {
        expect(valid).toContain(from);
        return parseContract(valid.replace(from, () => to)).unread;
      };
      const scope = /^scope:\n(?: .*\n)+/m.exec(valid)?.[0] ?? '?';
      expect(unread(scope, 'scope: only the shop\n')).toEqual(['scope']);
      const intent = /^intent:\n(?: .*\n)+/m.exec(valid)?.[0] ?? '?';
      expect(unread(intent, 'intent: Make checkout fast\n')).toBeUndefined();
      const constraints = 'constraints:\n  - No new runtime dependencies';
      expect(unread(constraints, 'constraints: No new dependencies')).toBeUndefined();
      expect(unread('invariants:', 'cleo: {tasks: [T1]}\ninvariants:')).toBeUndefined();
    });

    test('an unknown level is an error, not a silent fallback', () => {
      expect(errors('autonomy: {level: wild}')).toEqual([
        `autonomy.level: must be one of ${AUTONOMY_LEVELS.join(', ')}`,
      ]);
    });

    test('the level is rendered for the worker; a legacy contract renders exactly as before', () => {
      const legacy = parseContract(valid).contract!;
      const standard = parseContract(withAutonomy('autonomy: {level: standard}')).contract!;
      const lock = 'a'.repeat(64);
      expect(renderSystemBlock(legacy, lock)).not.toContain('Autonomy level');
      const rendered = renderSystemBlock(standard, lock);
      expect(rendered).toContain('Autonomy level (owner-set): standard');
      expect(rendered).toContain(
        'Human criteria, outward/destructive acts, real blockers and contract or oracle changes still stop and ask',
      );
      expect(rendered).toBe(renderSystemBlock(standard, lock)); // byte-stable within a run
    });
  });
});

describe('open-goal test/unit/workstreams.test.ts', () => {
  const GOAL = `schema: goal/v1
id: demo
title: demo goal
intent:
  verbatim: "x"
outcome: the engine reports T169 evidence
non_goals: [z]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    check: {kind: file, path: proof.txt}
cleo:
  tasks:
    - id: T169
      acs: {implemented: [AC1], testsPassed: [AC2]}
workstreams:
  - id: engine
    title: the engine work
    task: T169
    worker: builder@macbook
    done_when: T169 evidence is returned with atoms
  - id: docs
    title: the docs work
    task: T169
    worker: writer@macbook
    done_when: the note carries the new block
`;

  describe('declared workstreams (T169)', () => {
    test('the parser refuses a wildcard, an unlinked task, a duplicate id and a missing return', () => {
      const base = GOAL;
      const issuesFor = (replacement: string) =>
        parseContract(base.replace(/workstreams:[\s\S]*$/, replacement), { slug: 'demo' }).issues;
      expect(
        issuesFor(
          'workstreams:\n  - {id: a, title: t, task: T169, worker: "*", done_when: d}\n',
        ).some((i) => /wildcard/.test(i.message)),
      ).toBe(true);
      expect(
        issuesFor(
          'workstreams:\n  - {id: a, title: t, task: T999, worker: a@b, done_when: d}\n',
        ).some((i) => /cleo.tasks/.test(i.message)),
      ).toBe(true);
      expect(
        issuesFor(
          'workstreams:\n  - {id: a, title: t, task: T169, worker: a@b, done_when: d}\n  - {id: a, title: u, task: T169, worker: c@d, done_when: e}\n',
        ).some((i) => /duplicate workstream id/.test(i.message)),
      ).toBe(true);
      expect(
        issuesFor('workstreams:\n  - {id: a, title: t, task: T169, worker: a@b}\n').some((i) =>
          /done_when/.test(i.message),
        ),
      ).toBe(true);
    });
  });
});

describe('open-goal test/unit/priority.test.ts', () => {
  const contract = (extra: string) => parseContract(DEMO_GOAL_BASE(extra), { slug: 'demo' });

  describe('priority in the contract (T061)', () => {
    test('optional low|medium|high are valid; anything else is an error; absent is valid', () => {
      for (const priority of ['low', 'medium', 'high'] as const) {
        const read = contract(`priority: ${priority}\n`);
        expect(read.issues.filter((i) => i.level === 'error')).toHaveLength(0);
        expect(read.contract?.priority).toBe(priority);
      }
      expect(
        contract('priority: urgent\n').issues.some(
          (i) => i.level === 'error' && i.path.includes('priority'),
        ),
      ).toBe(true);
      expect(
        contract('priority: 1\n').issues.some(
          (i) => i.level === 'error' && i.path.includes('priority'),
        ),
      ).toBe(true);
      const absent = contract('');
      expect(absent.issues.filter((i) => i.level === 'error')).toHaveLength(0);
      expect(absent.contract?.priority).toBeUndefined();
    });
  });
});

describe('helpers kept beside the open-goal types', () => {
  test('priorityWeight orders high > medium > low > absent', () => {
    expect((['low', undefined, 'high', 'medium'] as const).map((p) => priorityWeight(p))).toEqual([
      1, 0, 3, 2,
    ]);
  });

  test('gateForCheck decides the gate from the check itself; isHostCheck names host kinds', () => {
    expect(gateForCheck({ kind: 'command', run: 'pnpm run typecheck' })).toBe('qaPassed');
    expect(gateForCheck({ kind: 'command', run: 'biome lint .' })).toBe('qaPassed');
    expect(gateForCheck({ kind: 'command', run: 'vitest run a.test.ts' })).toBe('testsPassed');
    expect(gateForCheck({ kind: 'contains', path: 'a', text: 'b' })).toBe('implemented');
    expect(gateForCheck({ kind: 'diff', paths: ['a'] })).toBeUndefined();
    expect(gateForCheck({ kind: 'verifier', ask: 'q' })).toBeUndefined();
    expect(isHostCheck({ kind: 'absent', pattern: 'x' })).toBe(true);
    expect(isHostCheck({ kind: 'human', ask: 'q' })).toBe(false);
  });
});
