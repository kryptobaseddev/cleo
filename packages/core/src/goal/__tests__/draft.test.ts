/**
 * `cleo goal draft` (T13793): typed gates become checks never weaker than the
 * gate, each proving its AC by canonical uuid; free text becomes a verifier
 * check, manual gates a human check; writes stay in the project and never
 * overwrite an existing goal.yaml.
 *
 * @task T13793
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcceptanceGate, GoalCommandCheck } from '@cleocode/contracts';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getDb, resetDbState } from '../../store/sqlite.js';
import { taskAcceptanceCriteria } from '../../store/tasks-schema.js';
import { addTask } from '../../tasks/add.js';
import { reqAdd } from '../../tasks/req.js';
import { updateTask } from '../../tasks/update.js';
import { criterionChanges } from '../criterion-changes.js';
import { buildGoalDraft, draftGoal } from '../draft.js';

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  process.env['CLEO_DIR'] = env.cleoDir;
  writeFileSync(
    join(env.cleoDir, 'project-context.json'),
    JSON.stringify({
      primaryType: 'node',
      lint: { command: 'biome check' },
      typecheck: { command: 'tsc -b' },
    }),
  );
});

afterEach(async () => {
  delete process.env['CLEO_DIR'];
  resetDbState();
  await env.cleanup();
});

async function seed(title: string, acceptance: string[], gates: AcceptanceGate[]): Promise<string> {
  const { task } = await addTask(
    {
      title,
      description: `${title} fixture`,
      acceptance,
      skipContainmentInvariant: true,
      size: 'small',
    },
    env.tempDir,
    env.accessor,
  );
  for (const gate of gates) await reqAdd(env.tempDir, task.id, gate, env.accessor);
  return task.id;
}

async function rowIds(id: string): Promise<string[]> {
  return [...(await env.accessor.getAcRows(id))]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((r) => r.id);
}

describe('draftGoal (T13793)', () => {
  it('T16670 follows actual task edits and ignores pre-existing rows outside a partial goal', async () => {
    const id = await seed('Axiom recovery', ['First', 'Second', 'Outside scope', 'Remove'], []);
    const [one, two, , four] = await rowIds(id);
    const locked = [one, two, one, four].map((row) => ({
      statement: 'A custom check',
      proves: [`${id}#${row}`],
    }));
    const before = structuredClone(locked);
    const run = { startedAt: Date.now() };
    const check = () => criterionChanges(env.tempDir, 'ship-a', locked, run);
    const edit = async (acceptance: string[]) =>
      updateTask(
        { taskId: id, acceptance, reason: 'Exercise edits during recovery' },
        env.tempDir,
        env.accessor,
      );
    expect(await check()).toBeUndefined();
    const old = (await env.accessor.getAcRows(id)).find((r) => r.id === two);
    expect(old?.uid).toBeTruthy();
    await edit(['First', 'Revised', 'Outside scope', 'Remove']);
    const revised = (await env.accessor.getAcRows(id)).find((r) => r.uid === old?.uid);
    expect(revised?.id).not.toBe(two);
    expect(revised?.text).toBe('Revised');
    expect(await check()).toContain('0 unlinked, 1 changed, 0 missing');
    await edit(['First', 'Second', 'Outside scope', 'Remove']);
    expect(await check()).toBeUndefined();
    await edit(['First', 'New wording', 'Outside scope']);
    await edit(['First', 'New wording', 'Outside scope', 'Late']);
    const atRead = await rowIds(id);
    const difference = await check();
    expect(difference).toContain('1 unlinked, 1 changed, 1 missing');
    expect(difference).toContain('cleo-goal amend ship-a');
    expect(locked).toEqual(before);
    expect(await rowIds(id)).toEqual(atRead);
    // A migrated row can predate both its assigned UID and the goal.
    const db = await getDb(env.tempDir);
    await db
      .update(taskAcceptanceCriteria)
      .set({ createdAt: '2020-01-01 00:00:00' })
      .where(eq(taskAcceptanceCriteria.id, atRead[3] ?? ''))
      .run();
    expect(await check()).toContain('0 unlinked, 1 changed, 1 missing');
    expect(await criterionChanges(env.tempDir, 'ship-a', [{ proves: ['bad'] }], run)).toContain(
      'could not be compared',
    );
  });

  it('maps expressible gates to host checks, others to the gate itself, proving by uuid', async () => {
    const id = await seed(
      'goal draft fixture',
      ['The error message names the task'],
      [
        {
          kind: 'test',
          command: 'pnpm exec vitest run',
          args: ['a.test.ts'],
          expect: 'pass',
          req: 'R-TEST',
          description: 'a passes',
        },
        { kind: 'command', cmd: 'node', args: ['-e', '0'], description: 'node runs' },
        {
          kind: 'file',
          path: 'src/a.ts',
          assertions: [{ type: 'exists' }, { type: 'contains', value: 'x' }],
          description: 'a.ts has x',
        },
        { kind: 'manual', prompt: 'Does the copy read well?', description: 'copy review' },
      ],
    );
    const other = await seed('second task', ['Docs updated'], []);
    const result = await draftGoal([id, other], { projectRoot: env.tempDir });
    if (!result.success) throw new Error(result.error.message);
    const { contract, path } = result.data;
    expect(
      await criterionChanges(env.tempDir, contract.id, contract.criteria, {
        startedAt: Date.now(),
      }),
    ).toBeUndefined();
    const [ac1, ac2, ac3, ac4, ac5] = await rowIds(id);
    const [otherAc1] = await rowIds(other);

    expect(path.endsWith(join('.cleo', 'goals', `${id}-${other}`.toLowerCase(), 'goal.yaml'))).toBe(
      true,
    );
    expect(existsSync(join(env.tempDir, '.opencode'))).toBe(false);
    expect(contract.cleo).toEqual({ tasks: [{ id }, { id: other }] });
    expect(contract.outcome).toBe(`${id}: goal draft fixture\n${other}: second task`);
    expect(contract.criteria.map((c) => [c.check.kind, c.proves])).toEqual([
      ['verifier', [`${id}#${ac1}`]],
      ['command', [`${id}#${ac2}`]],
      ['command', [`${id}#${ac3}`]],
      ['file', [`${id}#${ac4}`]],
      ['contains', [`${id}#${ac4}`]],
      ['human', [`${id}#${ac5}`]],
      ['verifier', [`${other}#${otherAc1}`]],
    ]);
    // expect:'pass' scans output, which goal/v1 cannot: the gate runs as itself.
    expect(contract.criteria[1]?.check).toEqual({
      kind: 'command',
      run: `cleo verify ${id} --run --req R-TEST --field /data/passed`,
      expect: { exit: 0, stdout_regex: '^true\\s*$' },
      timeout: 1860,
    });
    expect(contract.criteria[2]?.check).toEqual({
      kind: 'command',
      run: 'node -e 0',
      expect: { exit: 0 },
      timeout: 300,
    });
    // Readable statements: the gate description, not its JSON.
    expect(contract.criteria.map((c) => c.statement).slice(1, 4)).toEqual([
      'a passes',
      'node runs',
      'a.ts has x',
    ]);
    expect(contract.invariants.map((i) => i.check.kind === 'command' && i.check.run)).toEqual([
      'biome check',
      'tsc -b',
    ]);
    // CLEO writes in .cleo itself: protected, such a goal could never finish (T16662).
    expect(contract.protect).toEqual([]);
    expect(contract.budget).toEqual({ turns: 20, wallMs: 3_600_000 });

    const yaml = parse(readFileSync(path, 'utf8'));
    expect(yaml.schema).toBe('goal/v1');
    expect(yaml.budget).toEqual({ turns: 20, wall: '60m' });
    expect(yaml.criteria[0].proves).toEqual([`${id}#${ac1}`]);
  });

  it('never weakens a gate: lint defaults, deadline, env, advisory, inexpressible gates', async () => {
    const id = await seed(
      'weakening fixture',
      [],
      [
        { kind: 'lint', tool: 'prettier', expect: 'noErrors', description: ' ' },
        {
          kind: 'lint',
          tool: 'clippy',
          expect: 'clean',
          req: 'R-CLIPPY',
          description: 'clippy clean',
        },
        {
          kind: 'test',
          command: 'node t.js',
          expect: 'exit0',
          timeoutMs: 900_000,
          env: { CI: '1' },
          cwd: 'pkg',
          description: 'slow test',
        },
        { kind: 'command', cmd: 'node', stderrMatches: 'ok', description: 'stderr says ok' },
        {
          kind: 'command',
          cmd: 'node',
          stdoutMatches: '^ok$',
          req: 'R-ANCHOR',
          description: 'stdout is ok',
        },
        {
          kind: 'file',
          path: 'a.ts',
          assertions: [{ type: 'matches', regex: 'x', flags: 'i' }],
          req: 'R-FILE',
          description: 'a.ts matches x/i',
          advisory: true,
        },
      ],
    );
    const result = await draftGoal([id], { projectRoot: env.tempDir });
    if (!result.success) throw new Error(result.error.message);
    const [prettier, clippy, slow, stderr, anchored, file] = result.data.contract.criteria;
    // Full executable + default args from the gate runner, never a bare binary.
    expect((prettier?.check as GoalCommandCheck).run).toBe('prettier --check .');
    expect(prettier?.statement).toBe('prettier reports no errors');
    // clippy 'clean' scans for ^error: goal/v1 cannot, so it runs as the gate.
    expect((clippy?.check as GoalCommandCheck).run).toBe(
      `cleo verify ${id} --run --req R-CLIPPY --field /data/passed`,
    );
    expect(slow?.check).toEqual({
      kind: 'command',
      run: 'cd pkg && env CI=1 node t.js',
      expect: { exit: 0 },
      timeout: 900,
    });
    // No host form and no REQ-ID: a verifier asks, which never satisfies a gate at close.
    expect(stderr?.check.kind).toBe('verifier');
    // OCG adds the m flag, so an anchored stdout regex would be weaker: run the gate itself.
    expect((anchored?.check as GoalCommandCheck).run).toBe(
      `cleo verify ${id} --run --req R-ANCHOR --field /data/passed`,
    );
    expect(file?.check.kind).toBe('command');
    expect(file?.essential).toBe(false);
  });

  it('confines --out to <id>/goal.yaml inside the project', async () => {
    const id = await seed('out fixture', ['Something holds'], []);
    const named = await draftGoal([id], {
      projectRoot: env.tempDir,
      out: 'goals/my-goal/goal.yaml',
    });
    if (!named.success) throw new Error(named.error.message);
    expect(named.data.contract.id).toBe('my-goal');
    for (const out of [
      'goals/my-goal/other.yaml',
      'goals/Bad_Name/goal.yaml',
      '../escape/goal.yaml',
    ]) {
      expect((await draftGoal([id], { projectRoot: env.tempDir, out })).success).toBe(false);
    }
    const outside = mkdtempSync(join(tmpdir(), 'goal-outside-'));
    try {
      symlinkSync(outside, join(env.cleoDir, 'goals'));
      const linked = await draftGoal([id], { projectRoot: env.tempDir });
      expect(linked.success).toBe(false);
      if (!linked.success) expect(linked.error.message).toMatch(/outside the project/);
      expect(existsSync(join(outside, id.toLowerCase()))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    expect((await draftGoal(['t1', id], { projectRoot: env.tempDir })).success).toBe(false);
  });

  it('never cuts a task id in the slug', () => {
    const ids = Array.from({ length: 10 }, (_, i) => `T100000${i}`);
    const tasks = ids.map((id) => ({
      task: { id, title: id, description: '', size: null, acceptance: [] },
      rows: [],
    }));
    const slug = buildGoalDraft(tasks, [], { root: env.tempDir }).id;
    expect(slug.length).toBeLessThanOrEqual(64);
    expect(slug.split('-').every((part) => ids.map((i) => i.toLowerCase()).includes(part))).toBe(
      true,
    );
  });

  it('uses the configured store and rejects an invalid pin without falling back', async () => {
    const id = await seed('pinned', ['Something holds'], []);
    const config = join(env.cleoDir, 'goal-store.json');
    const projectRoot = env.tempDir;
    for (const goalsDir of [
      '../outside',
      '.',
      '.git',
      '.opencode/goals/nested',
      '.cleo/goals-archive',
      'custom/goals/',
    ]) {
      writeFileSync(config, JSON.stringify({ goalsDir }));
      const result = await draftGoal([id], { projectRoot });
      if (goalsDir === 'custom/goals/') {
        expect(result).toMatchObject({
          success: true,
          data: {
            path: expect.stringContaining(join('custom', 'goals', id.toLowerCase(), 'goal.yaml')),
          },
        });
      } else expect(result.success).toBe(false);
    }
    expect(existsSync(join(projectRoot, '.opencode'))).toBe(false);
    expect(existsSync(join(env.cleoDir, 'goals'))).toBe(false);
  });

  it.each(['goal.yaml', 'run.json'])('never shadows a legacy %s', async (name) => {
    const id = await seed('legacy', ['Something holds'], []);
    const slug = id.toLowerCase();
    const dir = join(env.tempDir, '.opencode', 'goals', slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), 'original');
    expect((await draftGoal([id], { projectRoot: env.tempDir })).success).toBe(false);
    expect(readFileSync(join(dir, name), 'utf8')).toBe('original');
    expect(existsSync(join(env.cleoDir, 'goals', slug))).toBe(false);
    if (name === 'run.json') expect(existsSync(join(dir, 'goal.yaml'))).toBe(false);
  });

  const STORES = ['.cleo/goals', '.opencode/goals'] as const;
  it.each(
    STORES.flatMap((to) => ['goal.yaml', 'run.json'].map((name) => ({ to, name }))),
  )('--out into $to refuses an id whose $name lies in the other store', async ({ to, name }) => {
    const id = await seed('two stores', ['Something holds'], []);
    const projectRoot = env.tempDir;
    const slug = id.toLowerCase();
    const from = STORES.find((store) => store !== to) ?? '';
    const held = join(projectRoot, from, slug);
    mkdirSync(held, { recursive: true });
    writeFileSync(join(held, name), 'original');
    // The second way in is a link to the same store.
    mkdirSync(join(projectRoot, to), { recursive: true });
    symlinkSync(join(projectRoot, to), join(projectRoot, 'link'));
    for (const store of [to, 'link']) {
      const out = `${store}/${slug}/goal.yaml`;
      const refused = await draftGoal([id], { projectRoot, out });
      expect(refused).toMatchObject({
        success: false,
        error: {
          message: expect.stringMatching(
            new RegExp(`${join(from, slug)}\\. .*cleo-goal migrate --confirm`),
          ),
          fix: 'cleo goal status --open',
        },
      });
    }
    expect(existsSync(join(projectRoot, to, slug))).toBe(false);
    expect(readFileSync(join(held, name), 'utf8')).toBe('original');
    // Another id is free there, and so is the same one outside both stores.
    for (const out of [`${to}/${slug}-b/goal.yaml`, `drafts/${slug}/goal.yaml`])
      expect((await draftGoal([id], { projectRoot, out })).success).toBe(true);
  });

  it('--out refuses such an id also when the store does not exist yet, through a link or another spelling', async () => {
    const id = await seed('no store yet', ['Something holds'], []);
    const projectRoot = env.tempDir;
    const slug = id.toLowerCase();
    const held = join(projectRoot, '.opencode', 'goals', slug);
    mkdirSync(held, { recursive: true });
    writeFileSync(join(held, 'run.json'), 'original');
    symlinkSync(env.cleoDir, join(projectRoot, 'link'));
    for (const store of ['link/goals', '.CLEO/Goals', '.cleo/Goals']) {
      // Where case matters, .CLEO is another folder, and no session starts a goal from it.
      if (!existsSync(join(projectRoot, store, '..'))) continue;
      const out = `${store}/${slug}/goal.yaml`;
      expect(await draftGoal([id], { projectRoot, out }), store).toMatchObject({
        success: false,
        error: { message: expect.stringContaining(join('.opencode', 'goals', slug)) },
      });
    }
    expect(existsSync(join(env.cleoDir, 'goals'))).toBe(false);
  });

  it('refuses to overwrite an existing goal.yaml and never touches it', async () => {
    const id = await seed('overwrite fixture', ['Something holds'], []);
    const out = join(env.tempDir, 'goals', 'kept', 'goal.yaml');
    mkdirSync(join(env.tempDir, 'goals', 'kept'), { recursive: true });
    writeFileSync(out, 'owner edits\n');
    const result = await draftGoal([id], { projectRoot: env.tempDir, out: 'goals/kept/goal.yaml' });
    expect(result.success).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe('owner edits\n');
  });
});
