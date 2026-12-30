#!/usr/bin/env node
/**
 * lint-worktree-location.mjs — CI gate for worktree location hygiene.
 *
 * Enforces three rules (Saga T9800 SG-WORKTREE-CANON; root of T14803):
 *
 * RULE-1: Every git worktree (excluding the primary work tree) MUST live under
 *   `~/Worktrees.noindex/<project>/<taskId>/`; one that already lies in the
 *   legacy root `<cleoHome>/worktrees/<projectHash>/` stays valid. Worktrees found at the
 *   project root, sibling `/mnt/projects/*` paths, or nested inside another
 *   worktree are rejected.
 *
 * RULE-2: No directory named `worktrees` may exist under `<repo>/.cleo/`.
 *   Only the sentinel file `<repo>/.cleo/worktrees.json` is allowed; an actual
 *   directory at that path violates the in-project sentinel pattern from D009.
 *
 * RULE-3 (T16744): shipped texts and rules name the place the code uses.
 *   The folder name is read from packages/paths/src/worktree-paths.ts. Every
 *   path with a worktrees folder is compared with it. A line that names the
 *   old root must call it legacy, and the texts every agent
 *   reads for the place must name the current one.
 *
 * Report-only (T12725): this lint reads `git worktree list` and the
 * filesystem; it never unlocks, moves or removes a worktree.
 *
 * Usage:
 *   node scripts/lint-worktree-location.mjs
 *   node scripts/lint-worktree-location.mjs --warn   # exit 0 even on violations
 *   node scripts/lint-worktree-location.mjs --texts [--root <dir>]   # RULE-3 only
 *
 * @task T9809
 * @task T16744
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve the CLEO XDG home directory (mirrors getCleoHome() at runtime). */
function getCleoHome() {
  if (process.env['CLEO_HOME']) return process.env['CLEO_HOME'];
  // XDG_DATA_HOME override (Linux standard).
  const xdgData = process.env['XDG_DATA_HOME'];
  if (xdgData) return join(xdgData, 'cleo');
  // Platform defaults.
  const home = homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'cleo');
  if (process.platform === 'win32') {
    const localAppData = process.env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local');
    return join(localAppData, 'cleo', 'Data');
  }
  return join(home, '.local', 'share', 'cleo');
}

/** Canonical worktrees root — `<cleoHome>/worktrees/`. */
function getCanonicalWorktreesRoot() {
  return join(getCleoHome(), 'worktrees');
}

/**
 * The new base for worktrees (T14803, superseding the D009 root):
 * CLEO_WORKTREE_BASE, else <CLEO_HOME>/Worktrees.noindex when CLEO_HOME is
 * set, else ~/Worktrees.noindex. Mirrors getNoindexWorktreesBase in
 * packages/paths.
 */
function getNoindexWorktreesBase() {
  if (process.env.CLEO_WORKTREE_BASE) return process.env.CLEO_WORKTREE_BASE;
  if (process.env.CLEO_HOME) return join(process.env.CLEO_HOME, 'Worktrees.noindex');
  return join(homedir(), 'Worktrees.noindex');
}

/**
 * Run `git worktree list --porcelain` and return parsed entries.
 * Each entry: { worktree: string, bare: boolean, head?: string }
 */
function listWorktrees(cwd) {
  let raw;
  try {
    raw = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    console.error(`[lint-worktree-location] git worktree list failed: ${err.message}`);
    process.exit(1);
  }

  const entries = [];
  let current = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { worktree: line.slice('worktree '.length).trim(), bare: false };
    } else if (line === 'bare') {
      if (current) current.bare = true;
    } else if (line.startsWith('HEAD ')) {
      if (current) current.head = line.slice('HEAD '.length).trim();
    }
  }
  if (current) entries.push(current);
  return entries;
}

/** Find the repo root by walking up from cwd until we find .git. */
function findGitRoot(startDir) {
  let dir = resolve(startDir);
  while (true) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = resolve(dir, '..');
    if (parent === dir) throw new Error('Not inside a git repository');
    dir = parent;
  }
}

/** Shipped texts and rules that may name a worktree root (RULE-3). Folders are walked. */
const TEXT_ROOTS = [
  'AGENTS.md',
  'AGENTS-REFERENCE.md',
  '.claude/commands',
  'docs/guide',
  'docs/spec',
  'packages/agents',
  'packages/cant/src',
  'packages/core/templates',
  'packages/skills/skills',
  'packages/contracts/src',
  'packages/cleo/src/cli/commands',
];

/** Texts that tell an agent where worktrees go: each must name the current place. */
const PLACE_TEXTS = [
  'AGENTS.md',
  'AGENTS-REFERENCE.md',
  'docs/spec/worktree-lifecycle.md',
  'packages/core/templates/CLEO-REFERENCE.md',
  'packages/contracts/src/invariants/adr-070-orchestration.ts',
];

/** The old root in any of its spellings; `.git/worktrees` and `locks/worktrees` are other things. */
const OLD_ROOT =
  /(?:<cleoHome>|\$CLEO_HOME|\.local\/share\/cleo|XDG_DATA_HOME\/cleo|Application Support\/cleo)\/worktrees\b/;

/** A path with a folder named like *worktrees; what stands before it decides whose it is. */
const ANY_PLACE = /[^\s`"'()|,;[\]]*worktrees[^\s`"'()|,;[\]/]*(?:\/[^\s`"'()|,;[\]]*)?/gi;

/**
 * Paths that are no place for a CLEO worktree: a harness's own folder, git's
 * admin entries, CLEO's locks and index, and paths relative to nothing.
 */
const OTHER_PLACE =
  /(?:^|\/)\.claude\/worktrees|^(?:<projectRoot>\/|<repo>\/)?\.cleo\/worktrees|\/locks\/worktrees|\.git\/worktrees|^<(?:admin|common|gitCommonDir|main-gitdir)>/i;

/** Worktree places on one line that are not the one the code computes. */
function foreignPlaces(line, dir) {
  return (line.match(ANY_PLACE) ?? []).filter(
    (path) =>
      /^[~$<]|^\/(?:Users|home)\//.test(path) &&
      /\/[^/]*worktrees/i.test(path) &&
      !OTHER_PLACE.test(path) &&
      !new RegExp(`^~/${dir.replaceAll('.', '\\.')}(?:$|/$|/<project>(?:-<hash8>)?(?:/|$))`).test(
        path,
      ) &&
      !path.startsWith(`<CLEO_HOME>/${dir}`),
  );
}

/** Every text file below a path; test folders are no shipped text. */
function textFiles(root, rel) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return [];
  if (!statSync(abs).isDirectory()) return [rel];
  return readdirSync(abs, { withFileTypes: true }).flatMap((entry) => {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      return ['__tests__', 'node_modules', 'dist'].includes(entry.name)
        ? []
        : textFiles(root, child);
    }
    return /\.(?:md|ts|mdx|cant|json)$/.test(entry.name) ? [child] : [];
  });
}

/** RULE-3: texts that name another default than the code. */
function textViolations(root) {
  const source = 'packages/paths/src/worktree-paths.ts';
  const dir = /NOINDEX_WORKTREES_DIR = '([^']+)'/.exec(
    readFileSync(join(root, source), 'utf8'),
  )?.[1];
  if (dir === undefined) return [`RULE-3: ${source} no longer names NOINDEX_WORKTREES_DIR`];
  const place = `~/${dir}/<project>/<taskId>`;
  const found = [];
  for (const file of TEXT_ROOTS.flatMap((rel) => textFiles(root, rel))) {
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/legacy/i.test(line)) return;
        if (OLD_ROOT.test(line) || foreignPlaces(line, dir).length > 0) {
          found.push(
            `RULE-3: ${file}:${i + 1} names another worktree place than the code.\n` +
              `  New worktrees go to ${place}/; call the old root legacy on the same line.`,
          );
        }
      });
  }
  for (const file of PLACE_TEXTS) {
    const abs = join(root, file);
    if (!existsSync(abs) || !readFileSync(abs, 'utf8').includes(place)) {
      found.push(`RULE-3: ${file} does not name ${place}/, the place ${source} uses.`);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const rootFlag = process.argv.indexOf('--root');
if (process.argv.includes('--texts')) {
  const root = rootFlag > 0 ? resolve(process.argv[rootFlag + 1]) : findGitRoot(process.cwd());
  const found = textViolations(root);
  for (const v of found) console.error(`[lint-worktree-location] ${v}`);
  if (found.length === 0)
    console.log('[lint-worktree-location] PASS: texts name the current place.');
  process.exit(found.length === 0 ? 0 : 1);
}

const warnMode = process.argv.includes('--warn');
const repoRoot = findGitRoot(process.cwd());
const canonicalRoot = getCanonicalWorktreesRoot();
// Normalise: always ends with separator for prefix-matching.
const canonicalRootNorm = (
  canonicalRoot.endsWith('/') ? canonicalRoot : `${canonicalRoot}/`
).replaceAll('\\', '/');
// T14803: new worktrees live under ~/Worktrees.noindex/<project>/; the legacy
// root stays valid for existing ones.
const noindexBase = getNoindexWorktreesBase();
const noindexBaseNorm = (noindexBase.endsWith('/') ? noindexBase : noindexBase + '/').replaceAll(
  '\\',
  '/',
);

const violations = textViolations(repoRoot);

// RULE-1: Check git worktree paths.
const entries = listWorktrees(repoRoot);
// First entry is always the primary worktree — it is allowed to be anywhere.
for (let i = 1; i < entries.length; i++) {
  const { worktree } = entries[i];
  const norm = worktree.replaceAll('\\', '/');
  if (!norm.startsWith(canonicalRootNorm) && !norm.startsWith(noindexBaseNorm)) {
    violations.push(
      `RULE-1: git worktree at non-canonical path: "${worktree}"\n` +
        `  Expected prefix: ${noindexBase} (or an existing worktree under ${canonicalRoot})\n` +
        `  Fix (owner, manual): preview with \`node scripts/migrate-rogue-worktrees.mjs --dry-run\`,\n` +
        `  then move with \`--apply\` once no agent is using it. This lint never moves anything.`,
    );
  }
}

// RULE-2: No directory named `worktrees` under `<repo>/.cleo/`.
const cleoDirWorktrees = join(repoRoot, '.cleo', 'worktrees');
if (existsSync(cleoDirWorktrees)) {
  const stat = statSync(cleoDirWorktrees);
  if (stat.isDirectory()) {
    violations.push(
      `RULE-2: directory "${cleoDirWorktrees}" exists.\n` +
        `  Only the sentinel file \`.cleo/worktrees.json\` is allowed here.\n` +
        `  An actual "worktrees" directory violates the in-project sentinel pattern (D009).\n` +
        `  Fix: remove or rename the directory and migrate worktrees to the XDG location.`,
    );
  }
}

// Output results.
if (violations.length === 0) {
  console.log('[lint-worktree-location] OK — all worktrees are in canonical XDG location.');
  process.exit(0);
} else {
  const prefix = warnMode ? 'WARNING' : 'ERROR';
  console.error(`[lint-worktree-location] ${prefix}: ${violations.length} violation(s) found:\n`);
  for (const v of violations) {
    const tag = warnMode ? '::warning ::' : '::error ::';
    if (process.env['GITHUB_ACTIONS']) {
      console.error(`${tag}${v}`);
    } else {
      console.error(`  ${v}\n`);
    }
  }
  process.exit(warnMode ? 0 : 1);
}
