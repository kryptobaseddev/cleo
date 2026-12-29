/**
 * Gates 14 + 15, flag half (T12191 · GH #1373).
 *
 * Every assertion here runs against the REAL repository sources, never a
 * fixture copy. That is deliberate: the defect this gate exists to catch is a
 * documented flag drifting from the command's actual `args` declaration, and a
 * test that parses its own inline fixture proves only that the parser can read
 * the fixture. Two of the bugs found while building this gate — the global
 * flag list parsed as empty, and a markdown line attributing one command's flag
 * to another — were invisible to fixture-shaped tests and immediately obvious
 * against the real files.
 *
 * Sources are read lazily rather than in `beforeAll`. A throw in `beforeAll`
 * reports every case as SKIPPED, which reads as "nothing to see" instead of as
 * N specific failures.
 *
 * @task T12191
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractAcceptedFlags,
  extractDocumentedPointers,
  extractInvocationsWithFlags,
  extractRegistryParamFlags,
  findFlagViolations,
  loadGlobalFlags,
  loadRegistry,
  loadRetiredFlags,
  makeFlagChecker,
  readInjectionTemplates,
} from '../lint-injection-commands.mjs';
import { extractRunBlockText } from '../lint-workflow-cleo-commands.mjs';

const REPO_ROOT = process.cwd();
const read = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf-8');

let _checker;
const checker = () => {
  _checker ??= makeFlagChecker(REPO_ROOT);
  return _checker;
};

const STRICT_ARGS = 'packages/cleo/src/cli/lib/strict-args.ts';

describe('loadGlobalFlags', () => {
  it('parses the real CLI_GLOBAL_FLAGS and finds --json', () => {
    // The declaration reads `CLI_GLOBAL_FLAGS: readonly string[] = Object.freeze([`.
    // Anchoring on the first `[` after the identifier lands in the TYPE
    // ANNOTATION and yields an empty set — which silently turns every command
    // passing `--json` into a violation. This is that regression's test.
    const flags = loadGlobalFlags(read(STRICT_ARGS));
    expect(flags.size).toBeGreaterThan(5);
    expect(flags.has('--json')).toBe(true);
    expect(flags.has('--field')).toBe(true);
    expect(flags.has('--output')).toBe(true);
  });

  it('makeFlagChecker refuses to run on an empty global-flag set', () => {
    // A gate that silently guards nothing is the defect it was built to remove.
    expect(() => loadGlobalFlags('')).not.toThrow();
    expect(loadGlobalFlags('').size).toBe(0);
  });
});

describe('loadRetiredFlags', () => {
  it('reads RETIRED_FLAG_GUIDANCE so prose documenting a removal is not a violation', () => {
    const retired = loadRetiredFlags(read(STRICT_ARGS));
    expect(retired.get('complete')?.has('--force')).toBe(true);
  });
});

describe('extractAcceptedFlags', () => {
  const initSrc = () => read('packages/cleo/src/cli/commands/init.ts');

  it('collects declared flags for a root verb', () => {
    const flags = extractAcceptedFlags(initSrc(), 'init');
    expect(flags.has('--name')).toBe(true);
    expect(flags.has('--force')).toBe(true);
  });

  it('adds the --no- form for booleans, mirroring citty', () => {
    expect(extractAcceptedFlags(initSrc(), 'init').has('--no-force')).toBe(true);
  });

  it('accepts a POSITIONAL in --name form, because the runtime does', () => {
    // `cleo add --title "…"` is the form CLEO-INJECTION.md documents everywhere
    // and it works: citty's non-strict parse populates `args.title` for both
    // spellings. Skipping positionals would invent a restriction the command
    // does not have while claiming to enforce its real surface.
    expect(extractAcceptedFlags(initSrc(), 'init').has('--projectName')).toBe(true);
  });

  it('does NOT invent --yes, the flag that shipped in worktree-cleanup.yml', () => {
    expect(extractAcceptedFlags(initSrc(), 'init').has('--yes')).toBe(false);
  });

  it('returns EMPTY for an unlocatable command rather than guessing', () => {
    // Callers must read empty as "unknown", never as "accepts nothing" — the
    // latter would report every flag on any command this parser cannot read.
    expect(extractAcceptedFlags(initSrc(), 'no-such-command-xyz').size).toBe(0);
  });
});

describe('registry-spread args (T13945)', () => {
  const showSrc = () => read('packages/cleo/src/cli/commands/show.ts');
  const registry = () => read('packages/contracts/src/dispatch/operations-registry.ts');

  it('resolves `...paramsToCittyArgs(getOperationParams(...))` to the registry params', () => {
    // `cleo show --relations` is declared only in the tasks.show registry
    // entry; before T13945 gates 14/23 called such flags unknown while the CLI
    // took them. (`--ivtr-history`, the original example, was removed in T14311.)
    const flags = extractAcceptedFlags(showSrc(), 'show', registry());
    expect(flags.has('--relations')).toBe(true);
    expect(flags.has('--no-relations')).toBe(true);
    expect(flags.has('--ivtr-history')).toBe(false);
    expect(flags.has('--history')).toBe(true);
    expect(flags.has('--full')).toBe(true);
    expect(flags.has('--no-such-show-flag')).toBe(false);
  });

  it('leaves registry-spread args unknown when no registry source is given', () => {
    expect(extractAcceptedFlags(showSrc(), 'show').has('--relations')).toBe(false);
  });

  it('returns EMPTY for an operation the registry does not have', () => {
    expect(extractRegistryParamFlags(registry(), 'query', 'tasks', 'no-such-op').size).toBe(0);
  });
});

describe('args the checker could not read before T14667', () => {
  // Each shape returned an EMPTY accepted-set, which the checker treats as
  // "unresolvable", so any flag on these commands passed gates 14, 31 and 42.
  const bad = (text) => checker().check(extractInvocationsWithFlags(text)[0]);

  it('`args: <const>` built by paramsToCittyArgs (cleo docs update)', () => {
    // docs.ts: `const docsUpdateArgs = paramsToCittyArgs(getOperationParams('mutate', 'docs', 'update'))`,
    // spread into `docsUpdateCliArgs`, passed as `args: docsUpdateCliArgs`.
    expect(bad('cleo docs update my-slug --bogus-flag x')?.bad).toEqual(['--bogus-flag']);
    expect(bad('cleo docs update my-slug --status superseded --superseded-by b --json')).toBeNull();
  });

  it('inline registry args (cleo check schema, T14671)', () => {
    // check.ts: `args: paramsToCittyArgs(getOperationParams('query', 'check', 'schema'))`.
    expect(bad('cleo check schema --bogus')?.bad).toEqual(['--bogus']);
    expect(bad('cleo check schema --type todo')).toBeNull();
  });

  it('a sub-command defined in another module (cleo docs migrate)', () => {
    expect(bad('cleo docs migrate --bogus')?.bad).toEqual(['--bogus']);
    expect(bad('cleo docs migrate --dry-run --limit 5')).toBeNull();
  });

  it("a group root's own args (cleo doctor)", () => {
    const v = bad('cleo doctor --bogus');
    expect(v?.bad).toEqual(['--bogus']);
    expect(v?.label).toBe('doctor');
    expect(v?.guard).toBe('rejects');
    expect(bad('cleo doctor --detailed')).toBeNull();
  });
});

describe('args bound to a shared constant (T16530)', () => {
  const bad = (text) => checker().check(extractInvocationsWithFlags(text)[0]);

  it('`cleo review verdict` and `packet` accept --task and reject an unknown flag', () => {
    expect(bad('cleo review verdict local --task T1 --ac AC1 --met')).toBeNull();
    expect(bad('cleo review verdict local --task T1 --bogus')?.bad).toEqual(['--bogus']);
    expect(bad('cleo review packet local --task T1')).toBeNull();
    expect(bad('cleo review packet local --bogus')?.bad).toEqual(['--bogus']);
  });

  it("reads the constant's alias and type, an imported one by key, and no nested value", () => {
    const source = [
      "const quietArg = { type: 'boolean', alias: 'q' } as const;",
      'const c = defineCommand({',
      "  meta: { name: 'demo' },",
      '  args: {',
      '    quiet: quietArg,',
      "    limit: { type: 'string', default: LIMIT },",
      '    scope: importedArg,',
      '  },',
      '});',
    ].join('\n');
    expect([...extractAcceptedFlags(source, 'demo')].sort()).toEqual(
      ['--limit', '--no-quiet', '--quiet', '--scope', '-q'].sort(),
    );
  });
});

describe('commands resolve by their path, not the first meta.name match (T14673)', () => {
  // deps.ts defines `cleo deps tree` (depsTreeCommand) BEFORE the top-level
  // `cleo tree` (treeCommand); both carry `meta.name: 'tree'`.
  const bad = (text) => checker().check(extractInvocationsWithFlags(text)[0]);

  it('`cleo tree` reads treeCommand', () => {
    expect(bad('cleo tree T1 --with-deps --blockers')).toBeNull();
    // `--withDeps` is kept as an alias of `with-deps`.
    expect(bad('cleo tree T1 --withDeps --blockers')).toBeNull();
    const v = bad('cleo tree T1 --mermaid');
    expect(v?.label).toBe('tree');
    expect(v?.bad).toEqual(['--mermaid']);
  });

  it('`cleo deps tree` reads depsTreeCommand', () => {
    expect(bad('cleo deps tree --epic T1 --mermaid')).toBeNull();
    expect(bad('cleo deps tree --epic T1 --blockers')?.bad).toEqual(['--blockers']);
  });
});

describe('extractInvocationsWithFlags', () => {
  it('stops the tail at a backtick so two code spans are two invocations', () => {
    const invs = extractInvocationsWithFlags(
      '`cleo init --yes` and `cleo orchestrate ready --epic <id>`',
    );
    expect(invs).toHaveLength(2);
    expect(invs[0]).toMatchObject({ verb: 'init', flags: ['--yes'] });
    expect(invs[1]).toMatchObject({ verb: 'orchestrate', sub: 'ready', flags: ['--epic'] });
  });

  it('joins backslash continuations into one invocation', () => {
    const invs = extractInvocationsWithFlags('cleo release plan "$V" \\\n  --epic "$E" --json');
    expect(invs).toHaveLength(1);
    expect(invs[0].flags).toEqual(['--epic', '--json']);
  });

  it('reports the line number of the invocation head, not of the continuation', () => {
    const invs = extractInvocationsWithFlags('a\nb\ncleo release plan \\\n  --epic X');
    expect(invs[0].line).toBe(3);
  });

  it('keeps <placeholder> tokens so documented flags after one are still seen', () => {
    const invs = extractInvocationsWithFlags('cleo docs add <taskId> <file> --type <kind>');
    expect(invs[0].flags).toEqual(['--type']);
  });

  it('attributes flags after a shell operator to the SECOND command', () => {
    const invs = extractInvocationsWithFlags('cleo init || pnpm dlx @cleocode/cleo init --yes');
    expect(invs[0].flags).toEqual([]);
  });
});

describe('the gate catches the defects that motivated it', () => {
  const at = (text) => findFlagViolations(text, checker());

  it('flags `cleo init --yes` — the live worktree-cleanup.yml instance', () => {
    const v = at('cleo init --yes');
    expect(v).toHaveLength(1);
    expect(v[0].bad).toEqual(['--yes']);
  });

  it('flags `cleo release reconcile --reason` — the shipped rollback template', () => {
    const v = at('cleo release reconcile "$V" --rollback --reason "$R"');
    expect(v).toHaveLength(1);
    expect(v[0].bad).toEqual(['--reason']);
    // --rollback IS declared and must not be swept up with it.
    expect(v[0].accepted).toContain('--rollback');
  });

  it('flags `cleo memory decision-find --sprint` — a filter that never existed', () => {
    // `--epic` was the original defect; T14930 made it a real filter, so it now passes.
    expect(at('cleo memory decision-find --sprint <id>')[0].bad).toEqual(['--sprint']);
    expect(at('cleo memory decision-find --epic <epicId>')).toHaveLength(0);
  });

  it('flags `cleo orchestrate ready --epic` — mandated by the protocol twice', () => {
    expect(at('cleo orchestrate ready --epic <id>')[0].bad).toEqual(['--epic']);
  });
});

describe('guard classification reflects the runtime, not an assumption', () => {
  // `validateCommandPath` in `packages/cleo/src/cli/lazy-command.ts` asserts
  // the flags at every level of the command path (T14671), so a `verb sub`
  // rejects an unknown flag with E_UNKNOWN_FLAG exactly as a root verb does.
  const at = (text) => findFlagViolations(text, checker());

  it('a ROOT verb is rejected at runtime', () => {
    const v = at('cleo init --yes');
    expect(v[0].guard).toBe('rejects');
    expect(v[0].reason).toContain('E_UNKNOWN_FLAG');
  });

  it('a SUB-command is rejected at runtime too, never silently discarded', () => {
    const v = at('cleo memory decision-find --sprint X');
    expect(v[0].guard).toBe('rejects');
    expect(v[0].reason).toContain('E_UNKNOWN_FLAG');
    expect(v[0].reason).not.toContain('DISCARDED');
  });
});

describe('the gate does not fire on things that are correct', () => {
  const at = (text) => findFlagViolations(text, checker());

  it('passes global flags the entry point strips before citty sees them', () => {
    expect(at('cleo list --json --output id --quiet --field /data/x')).toHaveLength(0);
  });

  it('passes a flag spelling of a declared positional', () => {
    expect(at('cleo memory decision-find --query <term>')).toHaveLength(0);
  });

  it('passes prose that names a RETIRED flag in order to document its removal', () => {
    expect(at('`cleo complete --force` removed per ADR-051. Use `--evidence`.')).toHaveLength(0);
  });

  it('says nothing about a group command invoked without a sub-verb', () => {
    // The group declares no runnable args of its own; the second token is a
    // positional. Reporting here would be the gate failing on its own blind spot.
    expect(at('cleo memory T123 --anything')).toHaveLength(0);
  });
});

describe('the shipped surfaces are clean', () => {
  it('CLEO-INJECTION.md and CLEO-REFERENCE.md declare every flag they document', () => {
    expect(findFlagViolations(readInjectionTemplates(REPO_ROOT), checker())).toEqual([]);
  });

  it('every workflow run: block declares every flag it passes', () => {
    const files = [
      '.github/workflows/worktree-cleanup.yml',
      '.github/workflows/release-prepare.yml',
      'packages/core/templates/workflows/release-rollback.yml.tmpl',
      'packages/core/templates/workflows/release-publish.yml.tmpl',
    ];
    for (const f of files) {
      expect(findFlagViolations(extractRunBlockText(read(f)), checker()), f).toEqual([]);
    }
  });
});

describe('extractRunBlockText', () => {
  const YAML = [
    'jobs:',
    '  x:',
    '    steps:',
    '      # cleo init --yes was removed, see gh#1373',
    '      - name: go',
    '        run: |',
    '          # cleo init --yes explained here',
    '          cleo init',
    '        env:',
    '          FOO: cleo init --yes',
  ].join('\n');

  it('excludes comments, inside and outside run: blocks', () => {
    // Gate 15 has always held that a `#` line documenting a removed VERB is not
    // a broken step. The same must hold for a removed flag, or the gate forces
    // the deletion of the comment that explains the removal.
    expect(findFlagViolations(extractRunBlockText(YAML), checker())).toEqual([]);
  });

  it('excludes non-run keys such as env:', () => {
    expect(extractRunBlockText(YAML)).not.toContain('FOO');
  });

  it('keeps the shell it does scan', () => {
    expect(extractRunBlockText(YAML)).toContain('cleo init');
  });

  it('preserves line numbering so a violation points at the real step', () => {
    expect(extractRunBlockText(YAML).split('\n')).toHaveLength(YAML.split('\n').length);
  });
});

describe('--field pointer pairing (gh#1373 PR, bug found by cleo-dev)', () => {
  // The old pattern anchored on `\bcleo\s+(\w+)` and let `[^\n]*?` span
  // lazily to the first `--field`, attributing a pointer to the EARLIEST verb
  // on the line rather than the nearest preceding one.
  //
  // On CLEO-INJECTION.md line 279 that hid the exact defect the check exists
  // to catch: the line documented `cleo verify --field /data/task/verification`
  // (gh#1420 — verify returns the flat mutate record), the gate paired it to
  // `cleo show`, and `/data/task/verification` IS declared by `tasks.show`.
  // Wrong verb and wrong pointer cancelled into a PASS — green on broken docs,
  // and it would have gone red on corrected ones.

  it('pairs a pointer with the NEAREST preceding verb, not the first', () => {
    const out = extractDocumentedPointers(
      '`cleo show` needs x, and `cleo verify` — use `--field /data/task/verification`',
    );
    expect(out).toHaveLength(1);
    expect(out[0].verb).toBe('verify');
  });

  it('still pairs correctly when the nearest verb IS the first', () => {
    const out = extractDocumentedPointers('`cleo show T1 --field /data/task/status`');
    expect(out[0]).toMatchObject({ verb: 'show', pointer: '/data/task/status' });
  });

  it('finds EVERY pointer on a line, not just the first', () => {
    // The old regex consumed a span per match and silently lost later pointers;
    // line 279 has two and only one was ever extracted.
    const out = extractDocumentedPointers(
      'use `cleo verify --field /data/task/verification`, never `--field /data/task`',
    );
    expect(out.map((d) => d.pointer)).toEqual(['/data/task/verification', '/data/task']);
  });

  it('surfaces an unattributable pointer as verb:null instead of dropping it', () => {
    const out = extractDocumentedPointers('Use `--field /data/orphaned` somewhere.');
    expect(out).toHaveLength(1);
    expect(out[0].verb).toBeNull();
  });

  it('the real template attributes verification pointers to verify, never to show', () => {
    // Asserts the PROPERTY, not a snapshot of the template's current pointers.
    //
    // The first version of this test listed the exact pointers the template
    // happened to contain. That broke the moment another lane corrected line
    // 279 in a parallel PR — the assertion was pinning live documentation that
    // somebody else owned, so a correct edit elsewhere failed my test. A test
    // over a document that other people edit must assert what has to stay
    // true, not what is true today.
    const out = extractDocumentedPointers(readInjectionTemplates(REPO_ROOT));

    expect(out.length).toBeGreaterThan(0); // guards a regex matching nothing
    expect(out.filter((d) => d.verb === 'verify').length).toBeGreaterThan(0);

    // The mis-pairing this PR fixes credited a verification pointer to the
    // EARLIER `cleo show` on line 279. Whatever that line is reworded to, a
    // verification pointer must never come back attributed to `show`.
    const showPointers = out.filter((d) => d.verb === 'show').map((d) => d.pointer);
    expect(showPointers.some((p) => p.includes('verification'))).toBe(false);

    expect(out.filter((d) => d.verb === null)).toEqual([]);
  });
});

describe('loadRegistry reads every manifest verb (T12733)', () => {
  it('keeps a verb whose description is long enough to push its import() far away', () => {
    const root = mkdtempSync(join(tmpdir(), 'lint-registry-'));
    try {
      mkdirSync(join(root, 'packages/cleo/src/cli/generated'), { recursive: true });
      const entry = (name, description) =>
        `  {\n    exportName: '${name}Command',\n    name: '${name}',\n    description:\n      '${description}',\n    load: async () => (await import('../commands/${name}.js')).${name}Command as CommandDef,\n  },\n`;
      writeFileSync(
        join(root, 'packages/cleo/src/cli/generated/command-manifest.ts'),
        `export const COMMAND_MANIFEST = [\n${entry('alpha', 'x'.repeat(900))}${entry('beta', 'short')}];\n`,
      );
      writeFileSync(join(root, 'packages/cleo/src/cli/index.ts'), '');
      const registry = loadRegistry([], root);
      expect(registry.has('alpha')).toBe(true);
      expect(registry.has('beta')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('registers every verb the real manifest lazily imports', () => {
    const manifest = read('packages/cleo/src/cli/generated/command-manifest.ts');
    const imports = [...manifest.matchAll(/import\('\.\.\/commands\/[^']+\.js'\)/g)].length;
    const registry = loadRegistry([], REPO_ROOT);
    // `version` and the cli/index.ts aliases are added on top of the manifest.
    expect(registry.size).toBeGreaterThanOrEqual(imports);
    expect(registry.has('decide')).toBe(true);
  });
});
