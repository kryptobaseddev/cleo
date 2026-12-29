/**
 * Shared global bootstrap logic for CLEO.
 *
 * Contains the shared functions used by BOTH:
 *   - `bin/postinstall.js` (npm postinstall hook)
 *   - `cleo install-global` CLI command
 *
 * This is the single source of truth for global setup operations.
 * This is the SSoT — postinstall and self-update both delegate here.
 *
 * @task T5267
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdir, readFile, readlink, rename, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, normalize } from 'node:path';
import {
  CAAMP_DAMAGED_END_PATTERN_SOURCE,
  CAAMP_DAMAGED_START_PATTERN_SOURCE,
  CAAMP_MARKER_END,
  CAAMP_MARKER_START,
  GLOBAL_INSTRUCTION_REFRESH_COMMAND,
  type GlobalInstructionStalenessReport,
} from '@cleocode/contracts/caamp-markers';
import { resolveLegacyCleoDir } from '@cleocode/paths';
import {
  getAgentsHome,
  getCanonicalTemplatesTildePath,
  getCleoHome,
  getCleoTemplatesTildePath,
} from './paths.js';
import { ensureGlobalHome, getPackageRoot } from './scaffold.js';
import {
  auditCleoLink,
  CANONICAL_HUB_TEMPLATE_REF,
  CLEO_LINK_REPAIR_COMMAND,
  repairCleoLink,
  resolveGlobalHubContent,
} from './system/cleo-link.js';
import { getTemplateById } from './templates/registry.js';
import { writeFileAtomic } from './tools/fs.js';

/**
 * Resolve the absolute path to the installed `CLEO-INJECTION.md` under the
 * global CLEO home (`<cleoHome>/<entry.installPath>`).
 *
 * Routes through the SSoT registry's `cleo-injection` entry (T9879) so the
 * install target lives next to the entry's `sourcePath`/`updateStrategy`
 * declaration rather than in a parallel constant.
 */
function getInjectionInstallPath(): string {
  const entry = getTemplateById('cleo-injection');
  if (entry === undefined) {
    throw new Error('SSoT registry missing cleo-injection template entry');
  }
  return join(getCleoHome(), entry.installPath);
}

/**
 * Resolve the absolute path to the global templates directory.
 *
 * Derived as the parent directory of the resolved `cleo-injection`
 * `installPath` so a single registry entry continues to drive both the
 * file and the containing directory.
 */
function getInjectionInstallDir(): string {
  return join(getCleoHome(), 'templates');
}

// ── Types ────────────────────────────────────────────────────────────

/** Result tracking arrays passed through each bootstrap step. */
export interface BootstrapContext {
  created: string[];
  warnings: string[];
  isDryRun: boolean;
  /**
   * The user ran the bootstrap themselves (`cleo install-global`). Only then may
   * it rewrite an existing `~/.agents/AGENTS.md` hub block or link skills into
   * provider skill dirs under HOME (T13409). The npm postinstall (and so
   * `cleo self-update`) never does.
   */
  userRequested: boolean;
}

/** Options for bootstrapGlobalCleo. */
export interface BootstrapOptions {
  /** Preview changes without applying. */
  dryRun?: boolean;
  /** Override package root for template/skill discovery. */
  packageRoot?: string;
  /**
   * Set by `cleo install-global`: the user asked for the global bootstrap, so
   * it may refresh the hub block and link core skills into provider skill dirs.
   * @defaultValue false (npm postinstall, self-update)
   */
  userRequested?: boolean;
}

// ── Step 1: Create ~/.cleo/ and install templates ────────────────────

/**
 * Bootstrap the global CLEO directory structure and install templates.
 *
 * Creates:
 *   - ~/.local/share/cleo/templates/CLEO-INJECTION.md (XDG primary)
 *   - ~/.cleo/templates/CLEO-INJECTION.md (legacy sync)
 *   - ~/.agents/AGENTS.md with CAAMP injection block
 *
 * This is idempotent — safe to call multiple times.
 */
export async function bootstrapGlobalCleo(options?: BootstrapOptions): Promise<BootstrapContext> {
  const ctx: BootstrapContext = {
    created: [],
    warnings: [],
    isDryRun: options?.dryRun ?? false,
    userRequested: options?.userRequested ?? false,
  };

  // Step 0: Ensure global home structure and clean stale artifacts
  try {
    await ensureGlobalHome();
  } catch {
    // Best-effort — don't fail bootstrap if cleanup fails
  }

  // Step 0.5: Install the ~/.cleo symlink that makes @~/.cleo/* references
  // resolve to the canonical OS-appropriate data dir on Linux/macOS/Windows.
  await ensureCleoSymlink(ctx);

  // Step 1: Ensure global templates at the canonical XDG data dir
  await ensureGlobalTemplatesBootstrap(ctx, options?.packageRoot);

  // Step 2: CAAMP injection into ~/.agents/AGENTS.md
  await injectAgentsHub(ctx);

  // Step 3: (removed)

  // Step 4: Install core skills globally
  await installSkillsGlobally(ctx);

  // Steps 5 / 5b (removed, T12380): the global `cleo-subagent` symlink and the
  // global seed-agent copy read `@cleocode/agents/cleo-subagent/` and
  // `@cleocode/agents/seed-agents/`, both deleted in T1210 / T1932 (ADR-068:
  // the universal base is `cleo-subagent.cant`, worker templates install at
  // PROJECT tier via `cleo init`). Neither step could ever succeed again, so
  // they only ever emitted a warning on every install.

  // Step 5c (T1386): Populate the nexus.db sigils table from the canonical
  // CANT agents we just installed.  Without this step, `fetchIdentity()` and
  // `cleo orchestrate spawn` see an empty sigils table and fall back to
  // null peer cards — defeating Wave 8's enriched-spawn promise.
  await syncCanonicalSigilsStep(ctx);

  // Step 5d (T15166): register the system-tier Cleo orchestrator, once.
  await registerOrchestratorStep(ctx);

  // Step 6 (removed, T13128): provider adapter installation. Its discovery
  // read `<packageRoot>/packages/adapters/<dir>/manifest.json`, which exists in
  // no installed package and no project, so it never found an adapter. Had it
  // run, the Claude Code adapter would have written the user-global
  // `~/.claude/settings.json`, which CLEO must not touch. Provider hooks are
  // delivered per project by `cleo init` / `cleo upgrade` (T13124).

  // Step 7: Verify injection chain health
  await verifyBootstrapHealth(ctx);

  return ctx;
}

// ── Step 5d: system-tier orchestrator ───────────────────────────────

/**
 * Register the system-tier Cleo orchestrator (T15166). Idempotent: creates
 * `<cleoHome>/orchestrator.json` on first install and leaves an existing one
 * unchanged; an unreadable record is reported, never replaced. Never fails the
 * bootstrap.
 *
 * @param ctx - Bootstrap context to record the outcome in.
 */
export async function registerOrchestratorStep(ctx: BootstrapContext): Promise<void> {
  try {
    const { registerOrchestrator } = await import('./system/orchestrator.js');
    const result = await registerOrchestrator({ trigger: 'install', dryRun: ctx.isDryRun });
    if (result.outcome === 'created' || result.outcome === 'would-create') {
      ctx.created.push(
        `orchestrator '${result.record?.name}' ${ctx.isDryRun ? 'would be ' : ''}registered (${result.path})`,
      );
    } else if (result.outcome === 'invalid') {
      ctx.warnings.push(
        `orchestrator record ${result.path} left unchanged: ${result.reason}; inspect it, then run: cleo orchestrator status`,
      );
    }
  } catch (err) {
    ctx.warnings.push(
      `orchestrator registration: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ── Step 0.5: ~/.cleo canonical symlink ──────────────────────────────

/**
 * Ensure `~/.cleo` is a symlink (or junction on Windows) pointing to the
 * canonical OS-appropriate CLEO data directory (`getCleoHome()`).
 *
 * This is the keystone of CLEO's cross-OS layout:
 *
 *   Physical canonical storage (OS-specific via env-paths):
 *     Linux   → `~/.local/share/cleo/`
 *     macOS   → `~/Library/Application Support/cleo/`
 *     Windows → `%LOCALAPPDATA%\cleo\Data\`
 *
 *   Universal reference path (identical on every OS):
 *     `~/.cleo/`  (symlink / junction)
 *
 * With this symlink in place, an injection reference like
 * `@~/.cleo/templates/CLEO-INJECTION.md` resolves correctly on every OS
 * without the caller having to know the OS-specific canonical path. All
 * internal code writing to `join(homedir(), '.cleo', …)` also transparently
 * routes to the canonical location.
 *
 * Behaviour:
 *   - If `~/.cleo` does not exist           → create the symlink.
 *   - If it is already the correct symlink  → no-op.
 *   - If it is a DANGLING symlink            → replace it (T12596: nothing is
 *                                             reachable through it, so the
 *                                             repair is lossless; receipt kept).
 *   - If it is a symlink to a live wrong dir → warn with the repair command;
 *                                             do not modify.
 *   - If it is a real directory with files  → move to `~/.cleo.bak-<ts>`
 *                                             and create the symlink (user
 *                                             informed via ctx.created).
 *   - Errors are non-fatal — bootstrap continues with a warning.
 */
export async function ensureCleoSymlink(ctx: BootstrapContext): Promise<void> {
  if (ctx.isDryRun) return;

  const legacyPath = resolveLegacyCleoDir();
  const canonicalTarget = getCleoHome();
  const linkType: 'dir' | 'junction' = process.platform === 'win32' ? 'junction' : 'dir';

  // Guard: if a user (or test) has set CLEO_HOME=~/.cleo, the canonical path
  // IS the legacy path — no symlink needed, it would self-reference.
  if (canonicalTarget === legacyPath) return;

  try {
    // Ensure the canonical target exists so the symlink is never dangling
    await mkdir(canonicalTarget, { recursive: true });

    // T12596: a dangling link (e.g. a Linux target carried to macOS by
    // dotfiles) reads as ABSENT through `existsSync`, and creating a link over
    // it failed with EEXIST — so the hub reference never resolved. Replace it.
    const audit = auditCleoLink({ path: legacyPath, canonicalTarget });
    if (audit.state === 'dangling') {
      const { receipt } = await repairCleoLink({
        path: legacyPath,
        canonicalTarget,
        states: ['dangling'],
      });
      if (receipt.action === 'relinked') {
        ctx.created.push(
          `~/.cleo relinked: dangling target ${receipt.before.target} → ${canonicalTarget} (receipt ${receipt.receiptId})`,
        );
      } else {
        ctx.warnings.push(`~/.cleo is a dangling link: ${receipt.reason ?? 'not repaired'}`);
      }
      return;
    }

    // If nothing at ~/.cleo, just create the symlink
    if (!existsSync(legacyPath)) {
      await symlink(canonicalTarget, legacyPath, linkType);
      ctx.created.push(`~/.cleo → ${canonicalTarget} (${linkType} link)`);
      return;
    }

    const stat = lstatSync(legacyPath);

    // Already a symlink — check where it points
    if (stat.isSymbolicLink()) {
      const currentTarget = await readlink(legacyPath);
      const normalizedCurrentTarget = normalize(currentTarget.replace(/^\\\\\?\\/, ''));
      if (normalizedCurrentTarget === normalize(canonicalTarget)) {
        return; // no-op, already correct
      }
      ctx.warnings.push(
        `~/.cleo is a symlink pointing to ${currentTarget}, expected ${canonicalTarget}. Leaving untouched — run \`${CLEO_LINK_REPAIR_COMMAND}\` to relink it (the old link is preserved).`,
      );
      return;
    }

    // Real directory — migrate contents and replace with symlink
    if (stat.isDirectory()) {
      const backupPath = `${legacyPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      await rename(legacyPath, backupPath);
      await symlink(canonicalTarget, legacyPath, linkType);
      ctx.created.push(
        `~/.cleo backed up to ${backupPath} and replaced with symlink → ${canonicalTarget}`,
      );
      ctx.warnings.push(
        `Legacy ~/.cleo directory migrated to ${backupPath}. Review its contents — any project data you need has been preserved there. You can remove the backup once satisfied.`,
      );
      return;
    }

    // Some other file type (regular file, etc.)
    ctx.warnings.push(
      `~/.cleo exists but is not a directory or symlink. Leaving untouched — resolve manually.`,
    );
  } catch (err) {
    // Windows unprivileged users may lack symlink permission. Junction type
    // should succeed without admin, but report any failure so the user knows.
    ctx.warnings.push(
      `Could not ensure ~/.cleo symlink: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ── Step 1: Global templates ─────────────────────────────────────────

/**
 * Write template content to a destination path, creating parent dirs as needed.
 * Returns true if written, false if dry-run.
 */
async function writeTemplateTo(
  content: string,
  destPath: string,
  isDryRun: boolean,
): Promise<boolean> {
  if (isDryRun) return false;
  const { dirname } = await import('node:path');
  await mkdir(dirname(destPath), { recursive: true });
  await writeFile(destPath, content);
  return true;
}

async function ensureGlobalTemplatesBootstrap(
  ctx: BootstrapContext,
  packageRootOverride?: string,
): Promise<void> {
  const globalTemplatesDir = getInjectionInstallDir();

  if (!ctx.isDryRun) {
    await mkdir(globalTemplatesDir, { recursive: true });
  }

  // Resolve template content from bundled file or embedded fallback
  let templateContent: string | null = null;

  try {
    const pkgRoot = packageRootOverride ?? getPackageRoot();
    const templatePath = join(pkgRoot, 'templates', 'CLEO-INJECTION.md');
    if (existsSync(templatePath)) {
      templateContent = readFileSync(templatePath, 'utf-8');
    }
  } catch {
    // Fall through to embedded fallback
  }

  if (!templateContent) {
    try {
      const { getInjectionTemplateContent } = await import('./injection.js');
      templateContent = getInjectionTemplateContent() ?? null;
    } catch {
      ctx.warnings.push('Could not refresh CLEO-INJECTION.md template');
      return;
    }
  }

  if (!templateContent) {
    ctx.warnings.push('Could not refresh CLEO-INJECTION.md template');
    return;
  }

  const xdgDest = getInjectionInstallPath();
  const xdgWritten = await writeTemplateTo(templateContent, xdgDest, ctx.isDryRun);
  ctx.created.push(
    `${getCleoTemplatesTildePath()}/CLEO-INJECTION.md (${xdgWritten ? 'refreshed' : 'would refresh'})`,
  );
}

// ── Step 2: CAAMP injection into ~/.agents/AGENTS.md ─────────────────

/**
 * Normalise a CAAMP-managed file so the injector that runs next sees a
 * well-formed document.
 *
 * Scope is deliberately narrow: heal damaged marker delimiters, drop a
 * repeated closing marker, collapse runs of blank lines. **Nothing outside the
 * CAAMP markers is removed.**
 *
 * @remarks
 * This function used to also delete "orphaned reference fragments" with two
 * heuristics — `/^[A-Z][A-Za-z-]*\.md\s*$/gm` and a variant anchored after an
 * END marker. Both were unsound: they matched *any* line consisting of a
 * capitalised filename, so a user whose `~/.agents/AGENTS.md` contained a line
 * reading `CONTRIBUTING.md` had it silently deleted on every bootstrap and
 * every `npm postinstall`. Because `\s*$` under `/m` also consumes the
 * following blank lines, the deletion ran wider than the matched line.
 *
 * They were also solving a problem that no longer exists. The fragments came
 * from partially-completed block rewrites; CAAMP now writes through
 * `writeFileAtomic` (tmp-then-rename) under a cross-process lock, so a partial
 * rewrite cannot be observed. Healing the markers — which is what actually
 * fixes the corruption seen in the wild — makes the guesswork unnecessary.
 *
 * @param content - Raw file contents
 * @returns Normalised contents with exactly one trailing newline
 *
 * @task T12051
 */
function sanitizeCaampFile(content: string): string {
  // Heal damaged marker delimiters FIRST. A marker that lost a character is
  // invisible to the injector, which then prepends a duplicate block instead
  // of replacing the damaged one.
  let cleaned = content
    .replace(new RegExp(CAAMP_DAMAGED_START_PATTERN_SOURCE, 'gmi'), CAAMP_MARKER_START)
    .replace(new RegExp(CAAMP_DAMAGED_END_PATTERN_SOURCE, 'gmi'), CAAMP_MARKER_END);

  // Collapse a doubled closing marker into one.
  cleaned = cleaned.replace(/(<!-- CAAMP:END -->)\s*(?:<!-- CAAMP:END -->)+/g, '$1');

  // Collapse multiple blank lines
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');

  return `${cleaned.trim()}\n`;
}

/**
 * Report stale or unembedded user-global provider instruction files without
 * writing them (T13409).
 *
 * @param ctx - Bootstrap context receiving warning entries.
 * @param report - Read-only staleness scan.
 */
function reportGlobalInstructionStaleness(
  ctx: BootstrapContext,
  report: GlobalInstructionStalenessReport,
): void {
  for (const path of report.needsSync) {
    ctx.warnings.push(
      `${path.replace(homedir(), '~')} is stale. Refresh it: ${GLOBAL_INSTRUCTION_REFRESH_COMMAND} (add --keep-current on to let every install do it)`,
    );
  }
}

async function injectAgentsHub(ctx: BootstrapContext): Promise<void> {
  const globalAgentsDir = getAgentsHome();
  const globalAgentsMd = join(globalAgentsDir, 'AGENTS.md');

  try {
    const { checkGlobalInstructionStaleness, inject, withFileLock } = await import(
      '@cleocode/caamp'
    );

    // T13409: only a user-run bootstrap rewrites an existing hub; the npm
    // postinstall (self-update) creates a missing one and leaves it at that.
    if (!ctx.isDryRun && existsSync(globalAgentsMd) && !ctx.userRequested) {
      ctx.created.push('~/.agents/AGENTS.md (exists; left unchanged — run: cleo install-global)');
    } else if (!ctx.isDryRun) {
      await mkdir(globalAgentsDir, { recursive: true });

      // Strip legacy CLEO blocks (versioned markers from pre-CAAMP era) and
      // normalise CAAMP markers.
      //
      // This runs under the SAME cross-process lock and through the same
      // atomic write that `inject()` uses. Previously it was a bare
      // read-modify-writeFile on the single most contended path in the system
      // — every project's bootstrap and every npm postinstall targets it — so
      // it raced `inject()` and could be observed half-written (T12051).
      if (existsSync(globalAgentsMd)) {
        await withFileLock(globalAgentsMd, async () => {
          const content = await readFile(globalAgentsMd, 'utf8');

          // Step A: Remove legacy <!-- CLEO:START -->...<!-- CLEO:END --> blocks
          const stripped = content.replace(
            /\n?<!-- CLEO:START[^>]*-->[\s\S]*?<!-- CLEO:END -->\n?/g,
            '',
          );

          // Step B: Heal damaged CAAMP markers and collapse doubled ENDs
          const sanitized = sanitizeCaampFile(stripped);

          if (sanitized !== content) {
            // T10368-audit-ok: bootstrap.global-agents-md
            await writeFileAtomic({ path: globalAgentsMd, content: sanitized });
            ctx.created.push('~/.agents/AGENTS.md (healed CAAMP markers)');
          }
        });
      }

      // Use the canonical symlink path (@~/.cleo/templates) rather than the
      // CLEO_HOME-derived path. CLEO_HOME may be a temp directory in test
      // environments, which would write a stale temp-path block into the real
      // ~/.agents/AGENTS.md on every test run (T9020 / T1929).
      //
      // T12596: a reference that does not resolve delivers NOTHING, silently.
      // When ~/.cleo/templates is unreachable (a link Step 0.5 could not
      // repair), embed the protocol instead and name the repair command.
      const installed = getInjectionInstallPath();
      const hub = resolveGlobalHubContent(
        existsSync(installed) ? readFileSync(installed, 'utf-8') : null,
      );
      const action = await inject(globalAgentsMd, hub.content);
      ctx.created.push(
        `~/.agents/AGENTS.md (${action}${hub.mode === 'embedded' ? ', protocol embedded' : ''})`,
      );
      if (hub.mode === 'embedded') {
        ctx.warnings.push(
          `~/.agents/AGENTS.md: ${CANONICAL_HUB_TEMPLATE_REF} does not resolve (~/.cleo is ${hub.audit.state}); embedded the protocol instead. Run: ${CLEO_LINK_REPAIR_COMMAND}`,
        );
      }

      // Post-inject validation: verify the file is clean
      const postContent = await readFile(globalAgentsMd, 'utf8');
      const caampBlocks = postContent.match(/<!-- CAAMP:START -->/g);
      const caampEnds = postContent.match(/<!-- CAAMP:END -->/g);
      if (caampBlocks && caampEnds && caampBlocks.length !== caampEnds.length) {
        ctx.warnings.push(
          `~/.agents/AGENTS.md has mismatched CAAMP markers (${caampBlocks.length} START vs ${caampEnds.length} END)`,
        );
      }
    } else {
      ctx.created.push('~/.agents/AGENTS.md (would create/update CAAMP block)');
    }

    // T13409, narrowed by D11314: CLEO refreshes its own block in the
    // user-global provider files only with the consent given at setup;
    // otherwise it reports the stale ones and names the command.
    const { describeInstructionRefresh, refreshInstructionsWithConsent } = await import(
      './injection.js'
    );
    const refreshed = ctx.isDryRun ? null : await refreshInstructionsWithConsent();
    if (refreshed === null) {
      reportGlobalInstructionStaleness(ctx, await checkGlobalInstructionStaleness());
    } else {
      const { changed, attention } = describeInstructionRefresh(refreshed);
      ctx.created.push(...changed);
      ctx.warnings.push(...attention);
    }
  } catch (err) {
    ctx.warnings.push(`CAAMP injection: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ── Step 3: (removed) ───────────────────────────────────────────────

/**
 * No-op. Kept for API compatibility.
 */
export async function installMcpToProviders(_ctx: BootstrapContext): Promise<void> {
  // No-op: removed
}

// ── Step 4: Core skills installation ─────────────────────────────────

/**
 * Install CLEO core skills globally via CAAMP.
 */
export async function installSkillsGlobally(ctx: BootstrapContext): Promise<void> {
  try {
    if (!ctx.isDryRun) {
      const { initCoreSkills } = await import('./init.js');
      await initCoreSkills(ctx.created, ctx.warnings);
    } else {
      ctx.created.push('core skills (would install/update)');
      // T12678: show what an install would prune, deleting nothing.
      const { previewBundledSkillPrune } = await import('./skills/prune-bundled.js');
      for (const line of await previewBundledSkillPrune()) ctx.created.push(line);
    }
  } catch (err) {
    ctx.warnings.push(
      `Core skills installation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ── Step 5c (T1386): Canonical sigil population ──────────────────────

/**
 * Populate the nexus.db `sigils` table with one row per canonical CANT agent.
 *
 * Reads the canonical `.cant` files shipped in `@cleocode/agents`. Idempotent —
 * re-running the bootstrap will
 * upsert in place.  Failures are reported as warnings rather than aborting
 * the bootstrap, because a missing sigils table is recoverable: callers can
 * always run `cleo nexus sigil sync` later.
 *
 * Skipped during dry-run because the sync touches the live nexus.db.
 *
 * @param ctx - Bootstrap context for recording created/warnings entries.
 *
 * @task T1386
 * @epic T1148
 */
export async function syncCanonicalSigilsStep(ctx: BootstrapContext): Promise<void> {
  if (ctx.isDryRun) {
    ctx.created.push('sigils (global): would sync canonical CANT agent sigils');
    return;
  }

  try {
    const { syncCanonicalSigils } = await import('./nexus/sigil-sync.js');
    const result = await syncCanonicalSigils();

    if (result.count > 0) {
      ctx.created.push(
        `sigils: ${result.count} canonical sigils synced (${result.peerIds.join(', ')})`,
      );
    } else {
      ctx.warnings.push('sigils: no canonical .cant files resolvable; sigils table left untouched');
    }

    for (const w of result.warnings) {
      ctx.warnings.push(`sigils: ${w}`);
    }
  } catch (err) {
    ctx.warnings.push(
      `sigils (global) sync failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ── Step 7: Post-bootstrap health verification ───────────────────────

/**
 * Combined bootstrap health + dependency verification result.
 *
 * Produced by {@link verifyBootstrapComplete} and intended for consumers
 * such as `postinstall.js` and `cleo install-global` that need a single
 * aggregated view of system readiness after bootstrap completes.
 */
export interface BootstrapVerificationResult {
  /** `true` when both bootstrap injection-chain health and all required dependencies are healthy. */
  complete: boolean;
  /** `true` when the injection-chain health checks (template files, AGENTS.md) all pass. */
  bootstrapHealthy: boolean;
  /** `true` when every `required` dependency is healthy (see {@link DependencyReport.allRequiredMet}). */
  dependenciesHealthy: boolean;
  /** Human-readable failure descriptions from both the injection-chain and dependency checks. */
  failures: string[];
  /** Non-fatal advisory messages (optional deps missing, template version skew, etc.). */
  warnings: string[];
}

/**
 * Run both injection-chain health verification and full dependency checks after bootstrap.
 *
 * Combines:
 *   1. Injection-chain health (XDG template, legacy template version sync, AGENTS.md reference,
 *      orphaned content detection) — delegated to the internal {@link verifyBootstrapHealth}.
 *   2. All registered runtime dependencies — delegated to {@link checkAllDependencies} from
 *      `./system/dependencies.js`.
 *
 * This function is intentionally non-throwing. Every error is captured and surfaced through
 * the returned {@link BootstrapVerificationResult} so callers (postinstall, CLI commands) can
 * decide how to present failures without crashing the install process.
 *
 * @returns A {@link BootstrapVerificationResult} aggregating both checks.
 */
export async function verifyBootstrapComplete(): Promise<BootstrapVerificationResult> {
  const failures: string[] = [];
  const warnings: string[] = [];

  // ── Part 1: Injection-chain health ──────────────────────────────────────────
  let bootstrapHealthy = true;

  try {
    const healthCtx: BootstrapContext = {
      created: [],
      warnings: [],
      isDryRun: false,
      userRequested: false,
    };

    await verifyBootstrapHealth(healthCtx);

    // verifyBootstrapHealth appends to ctx.warnings on issues — treat all as warnings.
    // There is no way to distinguish bootstrap-fatal from advisory in the current impl,
    // so we surface them all as warnings (consistent with the existing non-blocking design).
    for (const w of healthCtx.warnings) {
      warnings.push(w);
    }

    // If any warnings were produced by the health check, mark bootstrap as degraded
    // but not outright failed (health check is advisory-only by design).
    if (healthCtx.warnings.length > 0) {
      bootstrapHealthy = false;
    }
  } catch (err) {
    bootstrapHealthy = false;
    failures.push(
      `Bootstrap health check failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ── Part 2: Dependency checks ────────────────────────────────────────────────
  let dependenciesHealthy = false;

  try {
    const { checkAllDependencies } = await import('./system/dependencies.js');
    const depReport = await checkAllDependencies();

    dependenciesHealthy = depReport.allRequiredMet;

    for (const result of depReport.results) {
      if (result.category === 'required' && !result.healthy) {
        const msg = result.error
          ? `Required dependency '${result.name}' unhealthy: ${result.error}`
          : `Required dependency '${result.name}' is not healthy`;
        failures.push(msg);
      }
    }

    // Surface dependency warnings (optional / feature deps missing)
    for (const w of depReport.warnings) {
      warnings.push(w);
    }
  } catch (err) {
    // Dependency check failure is non-fatal — mark as unknown (default false)
    warnings.push(`Dependency check deferred: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    complete: bootstrapHealthy && dependenciesHealthy,
    bootstrapHealthy,
    dependenciesHealthy,
    failures,
    warnings,
  };
}

/**
 * Verify the injection chain is intact after bootstrap.
 *
 * This function serves a DIFFERENT purpose than `startupHealthCheck()` in
 * `packages/core/src/system/health.ts` (T511 — documented separation):
 *
 * - `verifyBootstrapHealth()` — checks global CAAMP injection-chain state:
 *   XDG template existence + version, AGENTS.md reference correctness, and
 *   orphaned CAAMP block fragments. Called ONLY after `bootstrapGlobalCleo()`
 *   completes (post-install, self-update). NOT called on every startup.
 *
 * - `startupHealthCheck()` — checks project and global *scaffold* health:
 *   .cleo/ directory structure, tasks.db, config.json, global ~/.cleo/ dirs.
 *   Called on every CLI startup to detect drift.
 *
 * These are complementary, not duplicates. Neither delegates to the other
 * because their scopes and lifecycles differ:
 *   - Bootstrap health only makes sense after bootstrap completes.
 *   - Startup health must be ultra-fast (no CAAMP parsing) and runs unconditionally.
 *
 * Checks:
 *   1. XDG template exists and has a version header
 *   2. `~/.cleo` symlink is installed and points to the canonical data dir
 *   3. ~/.agents/AGENTS.md references the correct template path
 *   4. No orphaned content in AGENTS.md
 */
async function verifyBootstrapHealth(ctx: BootstrapContext): Promise<void> {
  if (ctx.isDryRun) return;

  try {
    const xdgTemplatePath = getInjectionInstallPath();
    const agentsMd = join(getAgentsHome(), 'AGENTS.md');

    if (!existsSync(xdgTemplatePath)) {
      ctx.warnings.push('Health: XDG template missing after bootstrap');
      return;
    }

    // Check 2: ~/.cleo symlink integrity. On fresh installs Step 0.5 created
    // the link; here we verify it stayed intact (user didn't replace it).
    // T12596: classify with lstat — a dangling link used to read as "missing".
    const link = auditCleoLink();
    if (link.state !== 'canonical') {
      ctx.warnings.push(
        `Health: ~/.cleo is ${link.state}${link.target ? ` (→ ${link.target})` : ''}, expected a link to ${link.canonicalTarget}` +
          (link.remedy ? `. Run: ${link.remedy}` : '. Resolve it manually.'),
      );
    }

    // Check 3: AGENTS.md references the correct path
    if (existsSync(agentsMd)) {
      const agentsContent = await readFile(agentsMd, 'utf8');
      // The hub deliberately references the canonical symlink path
      // `@~/.cleo/templates/…` (T9020 / T1929); the XDG path it resolves to is
      // equally valid. Accept either — warning about the canonical reference
      // made every healthy install report a broken injection chain (T12380).
      const acceptedRefs = [
        `@${getCanonicalTemplatesTildePath()}/CLEO-INJECTION.md`,
        `@${getCleoTemplatesTildePath()}/CLEO-INJECTION.md`,
      ];
      if (!acceptedRefs.some((ref) => agentsContent.includes(ref))) {
        ctx.warnings.push(
          `Health: ~/.agents/AGENTS.md does not reference ${acceptedRefs[0]} — run: cleo install-global`,
        );
      }

      // Check 4: No orphaned .md fragments outside CAAMP blocks
      const outsideCaamp = agentsContent.replace(
        /<!-- CAAMP:START -->[\s\S]*?<!-- CAAMP:END -->/g,
        '',
      );
      if (/[A-Z][A-Za-z-]*\.md/.test(outsideCaamp)) {
        ctx.warnings.push('Health: ~/.agents/AGENTS.md has orphaned content outside CAAMP blocks');
      }
    }
  } catch {
    // Health check is non-critical — don't fail bootstrap
  }
}
