/**
 * CAAMP injection management — manages agent instruction file injection.
 *
 * Extracted from init.ts to enable shared use across init, upgrade, and doctor.
 *
 * Handles:
 *   1. Injecting @AGENTS.md into provider instruction files (CLAUDE.md, GEMINI.md, etc.)
 *   2. Injecting CLEO protocol content into AGENTS.md itself
 *   3. Installing CLEO-INJECTION.md to global templates directory
 *   4. Creating global ~/.agents/AGENTS.md hub
 *   5. Stripping legacy CLEO blocks and removing deprecated files
 *   6. Checking injection health (CAAMP markers, @ reference resolution)
 *
 * @task T4682
 */

import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import type { Provider } from '@cleocode/caamp';
import { boundedExecOptions, findOnPath, resolveInstructionSource } from '@cleocode/paths';
import { loadEsmSync } from './lib/load-esm-sync.js';
import { getAgentsHome, getCleoHome } from './paths.js';
import {
  CLEO_REFERENCE_TEMPLATE,
  extractInjectionSection,
  listInjectionSections,
} from './scaffold/init.js';
import type { UpgradeFileJournal } from './scaffold/upgrade-file-journal.js';
import { getPackageRoot, stripCLEOBlocks } from './scaffold.js';
import { resolveBridgeMode } from './system/bridge-mode.js';
import { CANONICAL_HUB_TEMPLATE_REF, resolveGlobalHubContent } from './system/cleo-link.js';
import type * as InjectionSections from './templates/injection-sections.js';

// ── Types ────────────────────────────────────────────────────────────
//
// ScaffoldResult is now sourced from `@cleocode/contracts/scaffold-diagnostics`
// (SG-ARCH-SOLID T9831 · E-CONTRACTS-FOUNDATION T9832 Phase 0a). Re-exported
// here to preserve the public surface of `@cleocode/core/injection`.
//
// InjectionCheckResult remains a locally-scoped distinct type — it is
// structurally identical to CheckResult, but the `cleo doctor` consumer
// addresses it by its narrower name. Consolidation with CheckResult is
// deferred to a follow-up cleanup task.

import {
  CAAMP_DAMAGED_END_PATTERN_SOURCE,
  CAAMP_DAMAGED_START_PATTERN_SOURCE,
  CAAMP_SOURCE_STAMP_PATTERN_SOURCE,
  GLOBAL_INSTRUCTION_REFRESH_COMMAND,
  type GlobalInstructionRefreshReport,
  type GlobalInstructionStalenessReport,
} from '@cleocode/contracts/caamp-markers';
import type { ScaffoldResult } from '@cleocode/contracts/scaffold-diagnostics';

export type { ScaffoldResult } from '@cleocode/contracts/scaffold-diagnostics';
export { CLEO_REFERENCE_TEMPLATE, extractInjectionSection, listInjectionSections };

/** Structural alias of {@link CheckResult} used by injection health checks. */
export interface InjectionCheckResult {
  id: string;
  category: string;
  status: 'passed' | 'failed' | 'warning' | 'info';
  message: string;
  details: Record<string, unknown>;
  fix: string | null;
}

// ── Template content ─────────────────────────────────────────────────

/**
 * Get the CLEO-INJECTION.md template content from the package templates/ directory.
 * Returns null if the template file is not found.
 */
export function getInjectionTemplateContent(): string | null {
  const packageRoot = getPackageRoot();
  const packageTemplatePath = join(packageRoot, 'templates', 'CLEO-INJECTION.md');
  if (existsSync(packageTemplatePath)) {
    return readFileSync(packageTemplatePath, 'utf-8');
  }
  return null;
}

/**
 * File name of a project's own on-demand reference, beside its `AGENTS.md`.
 *
 * It uses the same section anchors as {@link CLEO_REFERENCE_TEMPLATE} and is
 * never `@`-referenced, so project detail costs nothing until an agent asks
 * for it with `cleo briefing inject --section <name>`.
 *
 * @task T15669
 */
export const PROJECT_REFERENCE_FILE = 'AGENTS-REFERENCE.md';

/**
 * Public names reserved even if this release's template is missing (T16046).
 * Valid new markers are discovered from the file. A parity test catches drift.
 * @internal
 */
export const BUNDLED_REFERENCE_IDS = Object.freeze([
  'knowledge-repair',
  'projection',
  'task-creation',
  'task-discovery',
  'task-relationships',
  'memory',
  'memory-jit',
  'data-location',
  'nexus',
  'orchestration',
  'playbooks',
  'documents',
  'human-render',
  'spawn-tiers',
  'evidence',
]);

type UnavailableReason =
  | 'SOURCE_MISSING'
  | 'SOURCE_UNREADABLE'
  | 'SOURCE_INVALID'
  | 'SECTION_MISSING'
  | 'SECTION_EMPTY';

/** Result of {@link readInjectionSection}. */
export interface InjectionSectionLookup {
  /** Requested section name. */
  section: string;
  /** Section body, or null when no source declares it. */
  content: string | null;
  /** Absolute path of the file the section came from, or null when not found. */
  source: string | null;
  /** Every section name the searched sources declare (core first, project last). */
  available: string[];
  /** Provenance only for opted-in reads of the bundled protocol reference. */
  reference?:
    | ReturnType<typeof InjectionSections.lookupReferenceSection>['reference']
    | { via: 'unavailable'; reason: UnavailableReason };
}

/** Load the opt-in lookup on demand. An install without it keeps the canonical text. */
function pilotReference(bytes: Buffer, id: string, text: string) {
  try {
    const leaf = loadEsmSync<typeof InjectionSections>(
      '@cleocode/core/templates/injection-sections',
    );
    return leaf.lookupReferenceSection(bytes, id, text);
  } catch {
    return { content: text, reference: { via: 'canonical' as const, reason: 'READER_ERROR' } };
  }
}

/** Validate the requested pair even when the optional reader is not installed. */
function publicSectionIssue(
  bytes: Buffer,
  text: string,
  name: string,
  body: string | null,
): UnavailableReason | null {
  if (!isUtf8(bytes) || !/^[a-z0-9-]+$/.test(name)) return 'SOURCE_INVALID';
  const tag = `CLEO-INJECTION:section=${name} `;
  const markers = text.split(/\r?\n/).filter((line) => line.includes(tag));
  if (markers.length === 0) return 'SECTION_MISSING';
  if (
    body === null ||
    markers.length !== 2 ||
    markers[0] !== `<!-- ${tag}-->` ||
    markers[1] !== `<!-- /${tag}-->` ||
    /<!--\s*\/?\s*CLEO-INJECTION/i.test(body)
  ) {
    return 'SOURCE_INVALID';
  }
  return body === '' ? 'SECTION_EMPTY' : null;
}

/**
 * Resolve one protocol section across the always-loaded core and the
 * on-demand reference.
 *
 * Sources, in order: the package-bundled `CLEO-INJECTION.md` and
 * {@link CLEO_REFERENCE_TEMPLATE} (version-matched with the running CLI), then
 * the installed `<cleoHome>/templates/CLEO-INJECTION.md` as a fallback for a
 * layout whose package templates are missing, then the project's own
 * {@link PROJECT_REFERENCE_FILE} when `checkoutRoot` is given. The project
 * comes last, so it can add sections but never replace a protocol one.
 *
 * @param sectionName - Section anchor name, e.g. `task-creation`.
 * @param templatesDir - Package templates directory; defaults to the bundled one.
 * @param checkoutRoot - Checkout whose {@link PROJECT_REFERENCE_FILE} is searched too.
 * @returns The section content with its source, plus every available name.
 * @task T12580
 * @task T15669
 */
export function readInjectionSection(
  sectionName: string,
  templatesDir?: string,
  checkoutRoot?: string,
): InjectionSectionLookup {
  const dir = templatesDir ?? join(getPackageRoot(), 'templates');
  const bundled = join(dir, CLEO_REFERENCE_TEMPLATE);
  const candidates = [
    join(dir, 'CLEO-INJECTION.md'),
    bundled,
    join(getCleoHome(), 'templates', 'CLEO-INJECTION.md'),
    ...(checkoutRoot === undefined ? [] : [join(checkoutRoot, PROJECT_REFERENCE_FILE)]),
  ];
  const available: string[] = [];
  const result: InjectionSectionLookup = {
    section: sectionName,
    content: null,
    source: null,
    available,
  };
  const pilot = templatesDir === undefined && process.env['CLEO_AKB_REFERENCE'] === '1';
  const reserved = pilot && BUNDLED_REFERENCE_IDS.includes(sectionName);
  for (const path of candidates) {
    const isPublic = pilot && path === bundled;
    if (!isPublic && !existsSync(path)) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      // @sync-invariant none:local-only preserve ordinary template read errors outside the pilot
      if (!isPublic) throw error;
      if (reserved && result.source === null) {
        const missing =
          typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
        result.reference = {
          via: 'unavailable',
          reason: missing ? 'SOURCE_MISSING' : 'SOURCE_UNREADABLE',
        };
      }
      continue;
    }
    const text = bytes.toString('utf8');
    const names = listInjectionSections(text);
    for (const name of names) {
      if (!available.includes(name)) available.push(name);
    }
    // A blocked protocol procedure still owns its name. Other project names remain discoverable.
    if (result.source !== null || result.reference) continue;
    const section = extractInjectionSection(text, sectionName);
    if (isPublic && (reserved || section !== null || names.includes(sectionName))) {
      const reason = publicSectionIssue(bytes, text, sectionName, section);
      if (reason) {
        result.reference = { via: 'unavailable', reason };
        continue;
      }
    }
    if (section === null) continue;
    result.source = path;
    result.content = section;
    if (isPublic) Object.assign(result, pilotReference(bytes, sectionName, section));
  }
  if (result.reference?.via === 'unavailable') {
    result.available = available.filter((name) => name !== sectionName);
  }
  return result;
}

// ── Legacy cleanup ───────────────────────────────────────────────────

/**
 * Remove deprecated .cleo/templates/AGENT-INJECTION.md if it exists.
 * This file was replaced by the global ~/.cleo/templates/CLEO-INJECTION.md
 * pattern in v0.75.0. Auto-cleaned during init and upgrade.
 */
async function removeStaleAgentInjection(projectRoot: string): Promise<boolean> {
  const stalePath = join(projectRoot, '.cleo', 'templates', 'AGENT-INJECTION.md');
  if (!existsSync(stalePath)) return false;
  await rm(stalePath, { force: true });
  return true;
}

/**
 * Strip hardcoded `<!-- gitnexus:start -->...<!-- gitnexus:end -->` blocks
 * from AGENTS.md. These blocks are replaced by the `@.cleo/nexus-bridge.md`
 * reference which contains auto-generated code intelligence content (T552).
 *
 * Also strips any other known vendor marker blocks using the same pattern
 * (e.g. `<!-- gitnexus:start -->...<!-- gitnexus:end -->`).
 *
 * @param filePath - Absolute path to the file to strip
 * @returns True if the file was modified, false otherwise
 */
export async function stripGitNexusBlocks(filePath: string): Promise<boolean> {
  if (!existsSync(filePath)) return false;
  const content = await readFile(filePath, 'utf8');
  // Strip <!-- gitnexus:start --> ... <!-- gitnexus:end --> blocks (case-insensitive markers)
  const stripped = content.replace(
    /\n?<!--\s*gitnexus:start\s*-->[\s\S]*?<!--\s*gitnexus:end\s*-->\n?/gi,
    '',
  );
  if (stripped !== content) {
    await writeFile(filePath, stripped, 'utf8');
    return true;
  }
  return false;
}

// ── Ensure injection ─────────────────────────────────────────────────

/**
 * Full injection refresh: strip legacy blocks, inject CAAMP content,
 * install global template, create hub.
 *
 * Replaces initInjection from init.ts with a ScaffoldResult return type.
 *
 * Target architecture:
 *   CLAUDE.md/GEMINI.md -> @AGENTS.md (via injectAll)
 *   AGENTS.md -> @~/.agents/AGENTS.md + @.cleo/project-context.json + @.cleo/memory-bridge.md + @.cleo/nexus-bridge.md
 *
 * In `upgrade` mode (T13409) the files the project owns are refreshed only
 * inside an existing CAAMP block (references in a git-tracked file, embedded
 * otherwise; `injection.delivery` overrides), a file without markers is left alone, an
 * absent provider file is not created, the existing `~/.agents/AGENTS.md` hub is
 * never rewritten, and every changed file is backed up through `options.journal`.
 *
 * @param projectRoot - Absolute project root.
 * @param options - Mode and backup journal.
 * @returns What was refreshed, created or skipped.
 *
 * @task T4682
 * @task T13409
 */
export async function ensureInjection(
  projectRoot: string,
  options: EnsureInjectionOptions = {},
): Promise<ScaffoldResult> {
  const upgrade = options.mode === 'upgrade';
  // Dynamic import — @cleocode/caamp may not be installed
  let caamp: typeof import('@cleocode/caamp');
  try {
    caamp = await import('@cleocode/caamp');
  } catch {
    return {
      action: 'skipped',
      path: join(projectRoot, 'AGENTS.md'),
      details: '@cleocode/caamp not installed, skipping injection',
    };
  }

  // T13257: a project rooted at the home directory gets no instruction files:
  // providers load them from every ancestor directory, so ~/AGENTS.md or
  // ~/CLAUDE.md would reach every session under $HOME. Reported, not failed,
  // so `cleo init` / `cleo upgrade` say why.
  if (caamp.isHomeProject(projectRoot)) {
    return {
      action: 'skipped',
      path: join(projectRoot, 'AGENTS.md'),
      details:
        'injection skipped: the project is your home directory, and providers load instruction ' +
        'files (AGENTS.md, CLAUDE.md, ...) from every ancestor directory, so they would apply to ' +
        'every project under it. Run cleo init inside a project directory.',
    };
  }
  const { getInstalledProviders, inject, injectAll, resolveInstructionDelivery } = caamp;

  const providers = getInstalledProviders();
  const actions: string[] = [];

  if (providers.length === 0) {
    if (!upgrade)
      actions.push('No providers detected (AGENTS.md created without provider injection)');
  } else if (!upgrade) {
    // Step 0: Strip legacy CLEO blocks and remove deprecated AGENT-INJECTION.md
    for (const provider of providers) {
      const instructFile = join(projectRoot, provider.pathProject, provider.instructFile);
      await stripCLEOBlocks(instructFile);
    }
    await stripCLEOBlocks(join(projectRoot, 'AGENTS.md'));
    const removedStale = await removeStaleAgentInjection(projectRoot);
    if (removedStale) {
      actions.push('removed deprecated AGENT-INJECTION.md');
    }

    // Step 0b: Strip hardcoded gitnexus blocks from AGENTS.md (T552)
    // These are replaced by the @.cleo/nexus-bridge.md reference.
    const removedGitNexus = await stripGitNexusBlocks(join(projectRoot, 'AGENTS.md'));
    if (removedGitNexus) {
      actions.push('removed hardcoded gitnexus block from AGENTS.md');
    }
  }

  // Step 2: Inject CLEO protocol content into AGENTS.md itself
  // Project AGENTS.md references the global hub, which loads CLEO-INJECTION.md
  const agentsMdPath = join(projectRoot, 'AGENTS.md');
  const agentsMdLines = ['@~/.agents/AGENTS.md'];

  const projectContextPath = join(projectRoot, '.cleo', 'project-context.json');
  if (existsSync(projectContextPath)) {
    agentsMdLines.push('@.cleo/project-context.json');
  }

  // Memory bridge + nexus bridge: gated by brain.memoryBridge.mode (T999 · T9425)
  // mode='cli' (default): inject a CLI directive so agents query brain.db live
  // mode='file': legacy @-inject of auto-generated markdown files (backcompat)
  // mode='disabled': suppress BRAIN-driven AGENTS.md augmentation entirely
  const bridgeMode = await resolveBridgeMode(projectRoot);
  if (bridgeMode === 'file') {
    const memoryBridgePath = join(projectRoot, '.cleo', 'memory-bridge.md');
    if (existsSync(memoryBridgePath)) {
      agentsMdLines.push('@.cleo/memory-bridge.md');
    }

    const nexusBridgePath = join(projectRoot, '.cleo', 'nexus-bridge.md');
    if (existsSync(nexusBridgePath)) {
      agentsMdLines.push('@.cleo/nexus-bridge.md');
    }
  } else if (bridgeMode === 'cli') {
    // cli mode: inject a directive instructing agents to query live context.
    //
    // gh#1373: the directive used to read `cleo memory digest --brief`.
    // `digest` declares no `--brief` — its flags are `--hygiene`, `--limit`,
    // `--json` — and citty parses non-strictly, so the flag was absorbed and
    // discarded. The command still produced a digest because a digest is what
    // it does by default, which is precisely why nothing ever reported it:
    // this line wrote a nonexistent flag into the AGENTS.md of every project
    // using cli bridge mode, and the output looked correct every time.
    agentsMdLines.push('# Run: cleo memory digest');
  }
  // 'disabled' mode: no bridge injection at all (T9425).

  // Contributor project warning (ADR-029): inject dev-channel guidance when
  // this project IS the CLEO source repo, so agents use cleo-dev not @latest.
  const contributorBlock = buildContributorInjectionBlock(projectRoot);
  if (contributorBlock) {
    agentsMdLines.push(contributorBlock);
  }

  const agentsMdContent = agentsMdLines.join('\n');

  // Step 3: Install CLEO-INJECTION.md to global templates dir
  const content = getInjectionTemplateContent();
  if (content) {
    const globalTemplatesDir = join(getCleoHome(), 'templates');
    await mkdir(globalTemplatesDir, { recursive: true });
    const globalPath = join(globalTemplatesDir, 'CLEO-INJECTION.md');
    if (!existsSync(globalPath) || (await readFile(globalPath, 'utf8')) !== content) {
      // Package-owned template: refresh stale installed versions before resolving bootstrap.
      // T10368-audit-ok: injection.global-cleo-injection
      await writeFile(globalPath, content);
      actions.push('refreshed global CLEO-INJECTION.md');
    }
  }

  // Step 4: Create global ~/.agents/AGENTS.md hub (idempotent)
  try {
    const globalAgentsDir = getAgentsHome();
    const globalAgentsMd = join(globalAgentsDir, 'AGENTS.md');
    // Use the canonical symlink path (@~/.cleo/templates) rather than the
    // CLEO_HOME-derived path. CLEO_HOME may be a temp directory in test
    // environments, which would write a stale temp-path block into the real
    // ~/.agents/AGENTS.md on every test run (T9020 / T1929).
    //
    // T12596: when ~/.cleo/templates does not resolve, the reference would
    // deliver nothing — embed the installed protocol instead.
    const installedTemplate = join(getCleoHome(), 'templates', 'CLEO-INJECTION.md');
    const globalHubContent = resolveGlobalHubContent(
      existsSync(installedTemplate) ? readFileSync(installedTemplate, 'utf-8') : content,
    ).content;
    // T13409: upgrade creates a missing hub but never rewrites an existing one.
    if (!upgrade || !existsSync(globalAgentsMd)) {
      await mkdir(globalAgentsDir, { recursive: true });
      // Direct call — CAAMP 1.8.0 handles idempotency
      await inject(globalAgentsMd, globalHubContent);
    }
  } catch {
    // Best-effort — don't fail if global hub creation fails
  }

  // Resolve before writing project/provider files. Provider reference expansion is
  // not guaranteed; failed resolution must not replace a previously usable block.
  const delivery = await resolveInstructionDelivery(agentsMdContent, projectRoot);
  const failures = delivery.findings.filter((finding) => finding.kind !== 'duplicate');
  if (failures.length > 0) {
    return {
      action: 'skipped',
      path: agentsMdPath,
      details: `Instruction delivery failed: ${failures.map((finding) => `${finding.kind}: ${finding.path}`).join('; ')}`,
    };
  }
  if (upgrade) {
    return refreshManagedProjectFiles(projectRoot, providers, caamp, {
      agentsMdPath,
      agentsReference: agentsMdContent,
      agentsEmbedded: delivery.content,
      agentsProtocol: protocolBody(agentsMdContent),
      journal: options.journal,
      actions,
    });
  }
  // T13489: in a git checkout the files init writes get committed, so they carry
  // no absolute path of this machine and no text of the user's own hub. AGENTS.md
  // holds CLEO's protocol itself, since Codex and others expand no `@path` line
  // (T16622); `injection.delivery: reference` keeps the references.
  const optIn = readDeliveryOptIn(projectRoot);
  if (optIn !== null ? optIn === 'reference' : isInsideGitWorkTree(projectRoot)) {
    return injectReferences(projectRoot, providers, caamp, {
      agentsMdPath,
      agentsReference: agentsMdContent,
      agentsEmbedded: delivery.content,
      agentsProtocol: optIn === 'reference' ? null : protocolBody(agentsMdContent),
      actions,
    });
  }
  const agentsAction = await inject(agentsMdPath, delivery.content);
  actions.push(`AGENTS.md self-contained CLEO content (${agentsAction})`);
  // Other native instruction files embed the complete project rules as well.
  const projectInstructions = await readFile(agentsMdPath, 'utf8');
  const providerDelivery = await resolveInstructionDelivery(projectInstructions, projectRoot);
  const providerFailures = providerDelivery.findings.filter(
    (finding) => finding.kind !== 'duplicate',
  );
  if (providerFailures.length > 0) {
    actions.push(
      `provider delivery unresolved: ${providerFailures.map((finding) => `${finding.kind}: ${finding.path}`).join('; ')}`,
    );
  } else {
    const results = await injectAll(
      providers.filter((provider) => provider.instructFile !== 'AGENTS.md'),
      projectRoot,
      'project',
      providerDelivery.content,
    );
    for (const [filePath, action] of results) actions.push(`${basename(filePath)} (${action})`);
  }

  return {
    action: actions.length > 0 ? 'repaired' : 'created',
    path: agentsMdPath,
    details: actions.join('; '),
  };
}

/** Options for {@link ensureInjection}. */
export interface EnsureInjectionOptions {
  /**
   * `init` writes every provider file and the hub; `upgrade` refreshes only
   * existing CLEO-managed blocks and backs up what it changes (T13409).
   * @defaultValue 'init'
   */
  mode?: 'init' | 'upgrade';
  /** Journal receiving backups of the files an upgrade changes. */
  journal?: UpgradeFileJournal;
}

/** Legacy pre-CAAMP block, bare or versioned (`<!-- CLEO:START v0.53.4 -->`). */
const LEGACY_CLEO_BLOCK = /\n?<!-- CLEO:START[^>]*-->[\s\S]*?<!-- CLEO:END -->\n?/g;

/**
 * Delivery form the project opted into in `.cleo/config.json`
 * (`injection.delivery`), or null when it chose none.
 */
function readDeliveryOptIn(projectRoot: string): 'embedded' | 'reference' | null {
  try {
    const config = JSON.parse(readFileSync(join(projectRoot, '.cleo', 'config.json'), 'utf-8')) as {
      injection?: { delivery?: string };
    };
    const delivery = config.injection?.delivery;
    return delivery === 'embedded' || delivery === 'reference' ? delivery : null;
  } catch {
    return null;
  }
}

/**
 * Whether `projectRoot` is inside a git work tree. The `.git` may sit above
 * the CLEO root, so this asks git instead of looking for `.git` (T13499).
 */
function isInsideGitWorkTree(projectRoot: string): boolean {
  try {
    execFileSync(
      'git',
      ['rev-parse', '--is-inside-work-tree'],
      boundedExecOptions({
        cwd: projectRoot,
        stdio: 'ignore',
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `path` is tracked by the enclosing git repository, or would be: an
 * absent file in a git work tree counts, since a created AGENTS.md gets
 * committed. False outside git or for an existing untracked file (T13489).
 */
function isGitTracked(projectRoot: string, path: string): boolean {
  if (!isInsideGitWorkTree(projectRoot)) return false;
  if (!existsSync(path)) return true;
  try {
    execFileSync(
      'git',
      ['ls-files', '--error-unmatch', '--', path],
      boundedExecOptions({
        cwd: projectRoot,
        stdio: 'ignore',
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/** The hub line of a project's AGENTS.md block. */
const HUB_REFERENCE = '@~/.agents/AGENTS.md';

/** Start of the stamp of CLEO's own protocol text in a committed file: the same on every machine. */
const PROTOCOL_STAMP = `<!-- CAAMP:SOURCE ${encodeURIComponent(CANONICAL_HUB_TEMPLATE_REF.slice(1))} `;

/**
 * AGENTS.md block body that carries CLEO's protocol text itself, for a file that
 * gets committed (T16622). The hub line stays only when the user's hub holds text of
 * its own; that text is never copied. Null when the packaged protocol is missing.
 */
function protocolBody(reference: string): string | null {
  const protocol = getInjectionTemplateContent();
  if (protocol === null) return null;
  let hub = '';
  try {
    hub = readFileSync(join(getAgentsHome(), 'AGENTS.md'), 'utf-8');
  } catch {
    // No hub, so no text of the user's own.
  }
  const hubHasOwnText =
    hub.replace(/<!-- CAAMP:START -->[\s\S]*?<!-- CAAMP:END -->/g, '').trim() !== '';
  const digest = createHash('sha256').update(protocol).digest('hex');
  const rest = reference.split('\n').filter((line) => hubHasOwnText || line !== HUB_REFERENCE);
  return [`${PROTOCOL_STAMP}${digest} -->`, protocol.trim(), ...rest].join('\n');
}

/**
 * Init-mode delivery in a git work tree (T13489): AGENTS.md gets CLEO's protocol
 * text (T16622; references when the project opted out) and every provider file
 * `@AGENTS.md`, so no machine path is committed. A file whose
 * existing block is already embedded refuses the downgrade and is re-embedded
 * on its own; the other files keep their references (T13499).
 */
async function injectReferences(
  projectRoot: string,
  providers: Provider[],
  caamp: typeof import('@cleocode/caamp'),
  input: Omit<ManagedRefreshInput, 'journal'>,
): Promise<ScaffoldResult> {
  const { EmbeddedDeliveryDowngradeError, inject, resolveInstructionDelivery } = caamp;
  const { actions } = input;
  const injectOrEmbed = async (
    path: string,
    reference: string,
    embedded: () => Promise<string | null>,
  ): Promise<void> => {
    try {
      actions.push(`${basename(path)} references (${await inject(path, reference)})`);
    } catch (err) {
      if (!(err instanceof EmbeddedDeliveryDowngradeError)) throw err;
      const body = await embedded();
      if (body === null) {
        actions.push(`${basename(path)} (embedded delivery unresolved; left unchanged)`);
        return;
      }
      actions.push(`${basename(path)} self-contained CLEO content (${await inject(path, body)})`);
    }
  };
  if (input.agentsProtocol !== null) {
    const action = await inject(input.agentsMdPath, input.agentsProtocol);
    actions.push(`AGENTS.md self-contained CLEO content (${action})`);
  } else {
    await injectOrEmbed(
      input.agentsMdPath,
      input.agentsReference,
      async () => input.agentsEmbedded,
    );
  }
  const embedProjectRules = async (): Promise<string | null> => {
    const rules = readFileSync(input.agentsMdPath, 'utf-8');
    const delivery = await resolveInstructionDelivery(rules, projectRoot);
    return delivery.findings.some((finding) => finding.kind !== 'duplicate')
      ? null
      : delivery.content;
  };
  // Same project paths as caamp injectAll.
  const paths = new Set(
    providers
      .filter((provider) => provider.instructFile !== 'AGENTS.md')
      .map((provider) => join(projectRoot, provider.instructFile)),
  );
  for (const path of paths) await injectOrEmbed(path, '@AGENTS.md', embedProjectRules);
  return { action: 'repaired', path: input.agentsMdPath, details: actions.join('; ') };
}

/** Inputs to {@link refreshManagedProjectFiles}. */
interface ManagedRefreshInput {
  agentsMdPath: string;
  /** AGENTS.md block body in reference form (`@path` lines). */
  agentsReference: string;
  /** AGENTS.md block body with every reference embedded. */
  agentsEmbedded: string;
  /** AGENTS.md block body with CLEO's own protocol text for a committed file, or null for none. */
  agentsProtocol: string | null;
  journal?: UpgradeFileJournal;
  actions: string[];
}

/**
 * Upgrade-mode refresh of the project's instruction files (T13409).
 *
 * Each existing file is rewritten only inside its CAAMP block: `@path`
 * references for a git-tracked file (no machine paths in the repository), the
 * self-contained (embedded) delivery for an untracked one, unless
 * `.cleo/config.json` sets `injection.delivery`. Legacy `CLEO:START` blocks (CLEO-managed)
 * are dropped. User text outside the markers, including the user's own `@path`
 * lines, is byte-identical; a file without markers is skipped, an absent
 * provider file is not created, and a changed file is backed up first.
 * An AGENTS.md that carries CLEO's protocol text the way init writes it in a git
 * work tree keeps that form, tracked or not (T16622).
 */
async function refreshManagedProjectFiles(
  projectRoot: string,
  providers: Provider[],
  caamp: typeof import('@cleocode/caamp'),
  input: ManagedRefreshInput,
): Promise<ScaffoldResult> {
  const { parseCaampBlocks, reconcile, resolveInstructionDelivery } = caamp;
  // Loaded lazily: injection.ts is on the startup path of read commands (gate 39).
  const { writeIfChanged } = await import('./scaffold/upgrade-file-journal.js');
  const optIn = readDeliveryOptIn(projectRoot);
  const { actions, journal } = input;

  /** Block body for an existing file, or null when the file is left alone. */
  const refreshed = async (
    path: string,
    reference: string,
    embedded: () => Promise<string | null>,
    createWhenAbsent: boolean,
  ): Promise<string | null> => {
    const name = basename(path);
    const useReference = optIn !== null ? optIn === 'reference' : isGitTracked(projectRoot, path);
    if (!existsSync(path)) {
      if (!createWhenAbsent) return null;
      const body = useReference ? reference : await embedded();
      if (body === null) return null;
      await writeIfChanged(path, `${caamp.buildBlock(body.trim())}\n`, journal);
      actions.push(`${name} (created)`);
      return body;
    }
    const existing = readFileSync(path, 'utf-8');
    const stripped = existing.replace(LEGACY_CLEO_BLOCK, '');
    const blocks = parseCaampBlocks(stripped);
    if (blocks.length === 0) {
      actions.push(`${name} (no CAAMP markers; left unchanged)`);
      return null;
    }
    // T13489: a git-tracked file keeps `@path` references — an embedded block
    // writes this machine's absolute paths into the repository. An untracked
    // file gets the self-contained delivery. `injection.delivery` overrides both.
    const body = useReference ? reference : await embedded();
    if (body === null) {
      actions.push(`${name} (embedded delivery unresolved; left unchanged)`);
      return null;
    }
    let next: string;
    try {
      // reconcile refuses to turn an embedded block back into references; for a
      // tracked file that is the repair, done in place on its single block.
      const [only] = blocks;
      next =
        useReference && blocks.length === 1 && only
          ? `${stripped.slice(0, only.startIndex)}${caamp.buildBlock(body.trim())}${stripped.slice(only.endIndex)}`
          : reconcile(stripped, body).content;
    } catch (err) {
      actions.push(`${name} (left unchanged: ${err instanceof Error ? err.message : String(err)})`);
      return null;
    }
    if (await writeIfChanged(path, next, journal)) actions.push(`${name} (updated)`);
    return body;
  };

  const protocol = input.agentsProtocol;
  const keepsProtocol =
    protocol !== null &&
    optIn === null &&
    (existsSync(input.agentsMdPath)
      ? readFileSync(input.agentsMdPath, 'utf-8').includes(PROTOCOL_STAMP)
      : isInsideGitWorkTree(projectRoot));
  await refreshed(
    input.agentsMdPath,
    keepsProtocol ? protocol : input.agentsReference,
    async () => (keepsProtocol ? protocol : input.agentsEmbedded),
    true,
  );

  // Each provider file gets its own block embedding AGENTS.md, resolved once.
  let providerEmbedded: string | null | undefined;
  const embedProjectRules = async (): Promise<string | null> => {
    if (providerEmbedded !== undefined) return providerEmbedded;
    const rules = existsSync(input.agentsMdPath) ? readFileSync(input.agentsMdPath, 'utf-8') : '';
    const delivery = await resolveInstructionDelivery(rules, projectRoot);
    const failures = delivery.findings.filter((finding) => finding.kind !== 'duplicate');
    providerEmbedded = failures.length > 0 ? null : delivery.content;
    return providerEmbedded;
  };
  const seen = new Set<string>([input.agentsMdPath]);
  for (const provider of providers) {
    // Same project path as caamp injectAll: the instruction file at the project root.
    const path = join(projectRoot, provider.instructFile);
    if (seen.has(path)) continue;
    seen.add(path);
    await refreshed(path, '@AGENTS.md', embedProjectRules, false);
  }

  return {
    action: actions.length > 0 ? 'repaired' : 'skipped',
    path: input.agentsMdPath,
    details: actions.length > 0 ? actions.join('; ') : 'Project instruction blocks current',
  };
}

// ── Contributor project injection block (ADR-029) ────────────────────

/**
 * Probe whether the dev CLI binary is on PATH and responsive.
 * Returns an object with availability and version (or error details).
 * Non-blocking best-effort: returns { available: false } on any failure.
 */
function probeDevCli(devCli: string): { available: boolean; version?: string; error?: string } {
  if (!findOnPath(devCli)) return { available: false, error: 'not on PATH' };
  try {
    const version = execFileSync(devCli, ['--version'], {
      timeout: 5000,
      // A win32 `.cmd` launcher only runs through cmd.exe (T12605).
      shell: process.platform === 'win32',
    })
      .toString()
      .trim();
    return { available: true, version };
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Build a smart, contextual contributor block for AGENTS.md injection.
 * Returns null if this is not a contributor project.
 *
 * The block is INFORMATIONAL, not prescriptive. It tells agents:
 *   - This is the CLEO source repo (contributor project)
 *   - cleo-dev is available (or not, with reason)
 *   - Prefer cleo-dev for unreleased features, but fall back to cleo if
 *     the dev build is broken or unavailable
 *
 * This avoids the trap where a hardcoded "ALWAYS use cleo-dev" instruction
 * sends agents into a loop when the dev build has compile errors.
 */
export function buildContributorInjectionBlock(projectRoot: string): string | null {
  const configPath = join(projectRoot, '.cleo', 'config.json');
  if (!existsSync(configPath)) return null;
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      contributor?: { isContributorProject?: boolean; devCli?: string };
    };
    if (!config.contributor?.isContributorProject) return null;
    const devCli = config.contributor.devCli ?? 'cleo-dev';

    const probe = probeDevCli(devCli);

    const lines: string[] = [
      '',
      '# CLEO Contributor Project — Dev Channel Available',
      '',
      'This project IS the CLEO source repository. Two CLEO channels are available:',
      '',
      `- **\`${devCli}\`** (local dev build) — reflects the current branch, may include unreleased operations`,
      '- **`cleo`** (production `@cleocode/cleo@latest`) — stable published version',
      '',
    ];

    if (probe.available) {
      lines.push(
        `**Dev channel status**: healthy (\`${devCli} --version\`: ${probe.version})`,
        '',
        `Prefer \`${devCli}\` when working on unreleased features or testing new operations.`,
        'Fall back to `cleo` if the dev build is broken or returns errors.',
      );
    } else {
      lines.push(
        `**Dev channel status**: unavailable (${probe.error})`,
        '',
        'Use `cleo` (production) until the dev build is fixed.',
        `To install the dev channel: \`./install.sh --dev\``,
      );
    }

    return lines.join('\n');
  } catch {
    return null;
  }
}

// ── Check injection health ───────────────────────────────────────────

/** Repairs a stale managed project block: the `injection_health` doctor fixer (T15040). */
const STALE_BLOCK_FIX = 'cleo doctor --fix';

/**
 * Stamped sources of the embedded CAAMP blocks in `content` that changed or no
 * longer exist since delivery (T15040). An embedded block carries a copy of the
 * protocol; once its source moves on, the copy is a second, older protocol
 * version loaded beside the current one. Empty for a reference-only block.
 */
function staleEmbeddedSources(content: string): string[] {
  const stale: string[] = [];
  const blocks = content.match(/<!-- CAAMP:START -->[\s\S]*?<!-- CAAMP:END -->/g) ?? [];
  for (const block of blocks) {
    for (const [, encoded, expected] of block.matchAll(
      new RegExp(CAAMP_SOURCE_STAMP_PATTERN_SOURCE, 'gm'),
    )) {
      if (!encoded || !expected) continue;
      const source = resolveInstructionSource(encoded);
      let digest: string | null = null;
      try {
        digest = createHash('sha256').update(readFileSync(source)).digest('hex');
      } catch {
        // A missing or unreadable source is stale: the block can no longer be refreshed from it.
      }
      if (digest !== expected && !stale.includes(source)) stale.push(source);
    }
  }
  return stale;
}

/** Warning for a managed block whose embedded protocol copy is stale (T15040). */
function staleBlockWarning(file: string, path: string, stale: string[]): InjectionCheckResult {
  return {
    id: 'injection_health',
    category: 'configuration',
    status: 'warning',
    message:
      `${file} has a stale CAAMP-managed protocol block: ${stale.length} embedded source(s) ` +
      `changed or missing since delivery (${stale.join(', ')}), so agents load an older protocol ` +
      'version beside the current one',
    details: { path, file, staleSources: stale },
    fix: STALE_BLOCK_FIX,
  };
}

/**
 * Verify injection health: AGENTS.md exists, has CAAMP markers,
 * markers are balanced, @ references resolve, and no embedded protocol copy
 * in AGENTS.md or CLAUDE.md is stale.
 *
 * Combines logic from doctor/checks.ts checkAgentsMdHub,
 * checkCaampMarkerIntegrity, and checkAtReferenceTargetExists. A stale
 * CLAUDE.md block is reported even when AGENTS.md is missing or fails an
 * earlier check (T15040).
 *
 * @param projectRoot - Project whose instruction files are checked.
 * @returns The first finding, with any stale CLAUDE.md block appended.
 */
export function checkInjection(projectRoot: string): InjectionCheckResult {
  const result = checkProjectInjection(projectRoot);
  if (result.status === 'passed' || result.details['file'] === 'CLAUDE.md') return result;
  const claudeMdPath = join(projectRoot, 'CLAUDE.md');
  let claudeContent: string;
  try {
    claudeContent = readFileSync(claudeMdPath, 'utf-8');
  } catch {
    return result;
  }
  const stale = staleEmbeddedSources(claudeContent);
  if (stale.length === 0) return result;
  return {
    ...result,
    message: `${result.message}; also: ${staleBlockWarning('CLAUDE.md', claudeMdPath, stale).message}`,
    details: { ...result.details, claudeStaleSources: stale },
  };
}

/** {@link checkInjection} without the CLAUDE.md staleness carried past an earlier finding. */
function checkProjectInjection(projectRoot: string): InjectionCheckResult {
  const agentsMdPath = join(projectRoot, 'AGENTS.md');

  // Check 1: AGENTS.md exists
  if (!existsSync(agentsMdPath)) {
    return {
      id: 'injection_health',
      category: 'configuration',
      status: 'warning',
      message: 'AGENTS.md not found in project root',
      details: { path: agentsMdPath, exists: false },
      fix: 'cleo upgrade',
    };
  }

  // Check 2: AGENTS.md is readable
  let content: string;
  try {
    content = readFileSync(agentsMdPath, 'utf-8');
  } catch {
    return {
      id: 'injection_health',
      category: 'configuration',
      status: 'warning',
      message: 'AGENTS.md exists but is not readable',
      details: { path: agentsMdPath, readable: false },
      fix: `chmod +r ${agentsMdPath}`,
    };
  }

  // Check 3: Has CAAMP markers
  const startCount = (content.match(/<!-- CAAMP:START -->/g) || []).length;
  const endCount = (content.match(/<!-- CAAMP:END -->/g) || []).length;

  // Damaged markers (e.g. a lost leading `<`) are invisible to the strict
  // counts above but still delimit a block the injector will duplicate, so
  // they are detected explicitly and repaired rather than re-injected (T12051).
  const tolerantStart = (content.match(new RegExp(CAAMP_DAMAGED_START_PATTERN_SOURCE, 'gmi')) ?? [])
    .length;
  const tolerantEnd = (content.match(new RegExp(CAAMP_DAMAGED_END_PATTERN_SOURCE, 'gmi')) ?? [])
    .length;
  const damagedCount = tolerantStart - startCount + (tolerantEnd - endCount);

  if (damagedCount > 0) {
    return {
      id: 'injection_health',
      category: 'configuration',
      status: 'warning',
      message: `AGENTS.md has ${damagedCount} damaged CAAMP marker(s)`,
      details: { path: agentsMdPath, damagedCount, startCount, endCount },
      fix: 'cleo caamp repair',
    };
  }

  if (tolerantStart === 0) {
    return {
      id: 'injection_health',
      category: 'configuration',
      status: 'warning',
      message: 'AGENTS.md exists but has no CAAMP markers',
      details: { path: agentsMdPath, hasCaampMarker: false },
      fix: 'cleo upgrade',
    };
  }

  // Check 4: Markers are balanced
  if (startCount !== endCount) {
    return {
      id: 'injection_health',
      category: 'configuration',
      status: 'warning',
      message: `CAAMP markers unbalanced: ${startCount} START vs ${endCount} END`,
      details: { path: agentsMdPath, startCount, endCount },
      fix: 'cleo caamp repair',
    };
  }

  // Check 4b: Exactly one block. More than one means the referenced protocol
  // text is loaded into every agent's context more than once.
  if (startCount > 1) {
    return {
      id: 'injection_health',
      category: 'configuration',
      status: 'warning',
      message: `AGENTS.md has ${startCount} CAAMP blocks (expected 1) — protocol injected ${startCount}×`,
      details: { path: agentsMdPath, startCount, endCount },
      fix: 'cleo caamp repair',
    };
  }

  // Check 5: @ references resolve
  const caampMatch = content.match(/<!-- CAAMP:START -->([\s\S]*?)<!-- CAAMP:END -->/);
  if (caampMatch) {
    const block = caampMatch[1];
    const refs = block.match(/^@(.+)$/gm) || [];
    const missing: string[] = [];

    for (const ref of refs) {
      const rawPath = ref.slice(1).trim();
      const resolvedPath =
        rawPath.startsWith('~/') || rawPath.startsWith('~\\')
          ? join(homedir(), rawPath.slice(2))
          : join(projectRoot, rawPath);

      if (!existsSync(resolvedPath)) {
        missing.push(rawPath);
      }
    }

    if (missing.length > 0) {
      return {
        id: 'injection_health',
        category: 'configuration',
        status: 'warning',
        message: `Missing @ reference targets: ${missing.join(', ')}`,
        details: { path: agentsMdPath, missing, totalRefs: refs.length },
        fix: 'cleo upgrade',
      };
    }
  }

  // Check 6: an embedded protocol copy whose sources moved on (T15040).
  const staleAgents = staleEmbeddedSources(content);
  if (staleAgents.length > 0) return staleBlockWarning('AGENTS.md', agentsMdPath, staleAgents);

  // Also check CLAUDE.md CAAMP marker integrity
  const claudeMdPath = join(projectRoot, 'CLAUDE.md');
  if (existsSync(claudeMdPath)) {
    try {
      const claudeContent = readFileSync(claudeMdPath, 'utf-8');
      const cStartCount = (claudeContent.match(/<!-- CAAMP:START -->/g) || []).length;
      const cEndCount = (claudeContent.match(/<!-- CAAMP:END -->/g) || []).length;

      if (cStartCount !== cEndCount) {
        return {
          id: 'injection_health',
          category: 'configuration',
          status: 'warning',
          message: `CLAUDE.md CAAMP markers unbalanced: ${cStartCount} START vs ${cEndCount} END`,
          details: { file: 'CLAUDE.md', startCount: cStartCount, endCount: cEndCount },
          fix: 'cleo caamp repair',
        };
      }

      const staleClaude = staleEmbeddedSources(claudeContent);
      if (staleClaude.length > 0) return staleBlockWarning('CLAUDE.md', claudeMdPath, staleClaude);

      if (cStartCount === 0) {
        return {
          id: 'injection_health',
          category: 'configuration',
          status: 'warning',
          message: 'CLAUDE.md has no CAAMP markers',
          details: { file: 'CLAUDE.md', hasCaampMarker: false },
          fix: 'cleo upgrade',
        };
      }
    } catch {
      // CLAUDE.md not readable — non-fatal
    }
  }

  return {
    id: 'injection_health',
    category: 'configuration',
    status: 'passed',
    message: 'CAAMP injection healthy: markers balanced, references resolve',
    details: { path: agentsMdPath, hasCaampMarker: true, markersBalanced: true },
    fix: null,
  };
}

// ── Global provider instruction freshness (T12378) ───────────────────

/**
 * Exact command that regenerates every global provider instruction file. It is
 * the owner's to run: CLEO never writes those files itself (T13409).
 */
export const GLOBAL_INSTRUCTION_REMEDY = GLOBAL_INSTRUCTION_REFRESH_COMMAND;

/** Exact command that restores a missing or dead `caamp` binary. */
export const CAAMP_BINARY_REMEDY = 'npm install -g @cleocode/caamp';

/** Default wall-clock bound for the automatic refresh. */
const GLOBAL_REFRESH_TIMEOUT_MS = 2000;

/**
 * Options for {@link refreshStaleGlobalInstructions}.
 */
export interface RefreshStaleGlobalInstructionsOptions {
  /** Wall-clock bound in milliseconds. @defaultValue 2000 */
  timeoutMs?: number;
  /** Providers to scan and refresh. @defaultValue every installed provider */
  providers?: Provider[];
  /** Project whose instruction files count for each harness (T16622). @defaultValue none checked */
  projectRoot?: string;
  /** Run even under Vitest (tests pass a temp HOME and explicit providers). @defaultValue false */
  force?: boolean;
}

/** Exact command that gives every installed harness its instructions through the project's files. */
export const PROJECT_INSTRUCTIONS_REMEDY = 'cleo init --update-docs';

/**
 * Bytes of project instructions Codex reads by default (`project_doc_max_bytes`):
 * https://developers.openai.com/codex/guides/agents-md
 */
const CODEX_PROJECT_DOC_MAX_BYTES = 32_768;

/** Which installed harnesses get CLEO's instructions in a project (T16622). */
interface HarnessReach {
  /** Ids of the harnesses that get none. */
  missing: string[];
  /** Sentence naming them, when there are any. */
  reason?: string;
  /** Set when Codex would cut the project's AGENTS.md short. */
  warning?: string;
}

/**
 * Whether `content`, read by a harness from `instructFile`, gives it the protocol:
 * as text, or for the readers of CLAUDE.md and GEMINI.md, which expand `@path`
 * lines, as a reference. No reader of AGENTS.md is known to expand them.
 */
function carriesInstructions(content: string, instructFile: string): boolean {
  if (new RegExp(CAAMP_SOURCE_STAMP_PATTERN_SOURCE, 'm').test(content)) return true;
  return instructFile !== 'AGENTS.md' && /^@\S*(?:AGENTS|CLEO-INJECTION)\.md\s*$/m.test(content);
}

/** Find the installed harnesses that neither their global file nor the project instructs. */
async function scanHarnessReach(
  projectRoot: string,
  scan: GlobalInstructionStalenessReport,
  providers?: Provider[],
): Promise<HarnessReach> {
  const { getInstalledProviders, isHomeProject } = await import('@cleocode/caamp');
  // A project in the home directory gets no instruction files (T13257).
  if (isHomeProject(projectRoot)) return { missing: [] };
  const reads = (path: string, instructFile: string): boolean => {
    try {
      return carriesInstructions(readFileSync(path, 'utf-8'), instructFile);
    } catch {
      return false;
    }
  };
  const installed = providers ?? getInstalledProviders();
  const missing = installed
    .filter(({ id, instructFile }) => {
      const global = scan.files.find((file) => file.providers.includes(id));
      return !(
        (global && reads(global.path, instructFile)) ||
        reads(join(projectRoot, instructFile), instructFile)
      );
    })
    .map(({ id }) => id);
  const reach: HarnessReach = { missing };
  if (missing.length > 0) {
    reach.reason = `No CLEO instructions reach ${missing.join(', ')} in this project${
      readDeliveryOptIn(projectRoot) === 'reference'
        ? '; it opted out of the text with injection.delivery "reference" in .cleo/config.json, so remove that first'
        : ''
    }`;
  }
  const agentsMd = join(projectRoot, 'AGENTS.md');
  const bytes = statSync(agentsMd, { throwIfNoEntry: false })?.size ?? 0;
  if (bytes > CODEX_PROJECT_DOC_MAX_BYTES && installed.some(({ id }) => id === 'codex')) {
    reach.warning = `AGENTS.md has ${bytes} bytes; Codex reads ${CODEX_PROJECT_DOC_MAX_BYTES} bytes of project instructions by default and drops the rest. Shorten it or raise project_doc_max_bytes in the Codex config.`;
  }
  return reach;
}

/**
 * Doctor check: does every installed harness get CLEO's instructions in this
 * project, and does Codex read all of them? Read-only (T16622).
 *
 * @param projectRoot - Project to check.
 * @param providers - Harnesses to check. @defaultValue every installed one
 * @returns A warning naming the harnesses that get none, or that the text is too long.
 *
 * @example
 * ```typescript
 * const check = await checkHarnessInstructions('/path/to/project');
 * if (check.fix) process.stderr.write(`${check.message}: ${check.fix}\n`);
 * ```
 *
 * @task T16622
 */
export async function checkHarnessInstructions(
  projectRoot: string,
  providers?: Provider[],
): Promise<InjectionCheckResult> {
  const base = { id: 'harness_instructions', category: 'configuration' };
  let reach: HarnessReach;
  try {
    const { checkGlobalInstructionStaleness } = await import('@cleocode/caamp');
    const scan = await checkGlobalInstructionStaleness({ providers });
    reach = await scanHarnessReach(projectRoot, scan, providers);
  } catch (err) {
    return {
      ...base,
      status: 'warning',
      message: `Could not check which harnesses get CLEO's instructions: ${err instanceof Error ? err.message : String(err)}`,
      details: {},
      fix: PROJECT_INSTRUCTIONS_REMEDY,
    };
  }
  const { missing, reason, warning } = reach;
  return {
    ...base,
    status: reason || warning ? 'warning' : 'passed',
    message:
      [reason, warning].filter(Boolean).join('. ') ||
      'CLEO instructions reach every installed harness in this project',
    details: { missing },
    fix: reason ? PROJECT_INSTRUCTIONS_REMEDY : null,
  };
}

/** Remedy text for hand-appended copies of managed content. */
function duplicateRemedy(files: string[]): string {
  return `Remove the hand-appended copy of managed content below <!-- CAAMP:END --> in: ${files.join(', ')}`;
}

/** A failed refresh report carrying the regeneration remedy. */
function failedRefresh(reason: string): GlobalInstructionRefreshReport {
  return {
    status: 'failed',
    stale: [],
    duplicates: [],
    updated: [],
    reason,
    remedy: GLOBAL_INSTRUCTION_REMEDY,
  };
}

/**
 * Scan the global provider instruction files and report the stale ones.
 *
 * Never writes (T13409): those files are the owner's, so a stale one is
 * reported as `skipped` with the command that refreshes it.
 */
async function runGlobalRefresh(
  providers?: Provider[],
  projectRoot?: string,
): Promise<GlobalInstructionRefreshReport> {
  const { checkGlobalInstructionStaleness } = await import('@cleocode/caamp');
  const scan = await checkGlobalInstructionStaleness({ providers });
  const reach = projectRoot ? await scanHarnessReach(projectRoot, scan, providers) : null;
  const report: GlobalInstructionRefreshReport = {
    status: 'current',
    stale: scan.needsSync,
    duplicates: scan.duplicates,
    updated: [],
    ...(scan.duplicates.length > 0 ? { remedy: duplicateRemedy(scan.duplicates) } : {}),
    ...(reach?.warning ? { warning: reach.warning } : {}),
  };
  if (reach && reach.missing.length > 0) {
    return {
      ...report,
      status: 'missing',
      missing: reach.missing,
      reason: reach.reason,
      remedy: PROJECT_INSTRUCTIONS_REMEDY,
    };
  }
  if (scan.needsSync.length === 0) return report;
  report.status = 'skipped';
  report.reason =
    'CLEO does not write user-global instruction files; refresh the stale ones yourself';
  report.remedy = GLOBAL_INSTRUCTION_REMEDY;
  return report;
}

/**
 * Report global provider instruction files whose stamped source changed since
 * delivery — the automatic check behind `cleo session start` and `cleo briefing`.
 *
 * @remarks
 * This runs the cheap scan (`checkGlobalInstructionStaleness` — one read per
 * provider file, one hash per stamped source, no reference expansion). Until
 * T13409 it then regenerated the stale files, which rewrote the owner's
 * `~/.claude/CLAUDE.md`; CLEO never writes user-global instruction files, so a
 * stale file is now reported as `skipped` with {@link GLOBAL_INSTRUCTION_REMEDY}.
 * With `projectRoot`, a harness that gets instructions neither from its global file
 * nor from the project is reported as `missing` (T16622).
 *
 * It is bounded (`timeoutMs`), never throws, and writes nothing to stdout: the
 * outcome is returned for the caller to place in its envelope. Set
 * `CLEO_INSTRUCTION_AUTOREFRESH=0` to disable it. Under Vitest it is skipped
 * unless `force` is set, so a test can never rewrite the real provider files.
 *
 * @param options - Bound, targets and test override.
 * @returns What was found and what was refreshed.
 *
 * @example
 * ```typescript
 * const report = await refreshStaleGlobalInstructions();
 * if (report.status === 'failed') process.stderr.write(`${report.remedy}\n`);
 * ```
 *
 * @task T12378
 * @task T13409
 */
export async function refreshStaleGlobalInstructions(
  options: RefreshStaleGlobalInstructionsOptions = {},
): Promise<GlobalInstructionRefreshReport> {
  const skipped = (reason: string): GlobalInstructionRefreshReport => ({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
    reason,
  });
  if (process.env['CLEO_INSTRUCTION_AUTOREFRESH'] === '0') {
    return skipped('disabled by CLEO_INSTRUCTION_AUTOREFRESH=0');
  }
  if (process.env['VITEST'] && !options.force) return skipped('test environment');

  const timeoutMs = options.timeoutMs ?? GLOBAL_REFRESH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<GlobalInstructionRefreshReport>((resolveTimeout) => {
    timer = setTimeout(
      () => resolveTimeout(failedRefresh(`timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([
      runGlobalRefresh(options.providers, options.projectRoot).catch((err: Error) =>
        failedRefresh(err.message),
      ),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Doctor check: are the global provider instruction files current, and does
 * any carry a hand-appended copy of managed content?
 *
 * @remarks
 * Read-only — it runs the cheap staleness scan and never writes.
 *
 * @returns One result for delivery freshness and one for duplicates.
 *
 * @task T12378
 */
export async function checkGlobalInstructionDelivery(): Promise<InjectionCheckResult[]> {
  let scan: GlobalInstructionStalenessReport;
  try {
    const { checkGlobalInstructionStaleness } = await import('@cleocode/caamp');
    scan = await checkGlobalInstructionStaleness();
  } catch (err) {
    return [
      {
        id: 'global_instruction_delivery',
        category: 'configuration',
        status: 'warning',
        message: `Global instruction delivery could not be checked: ${err instanceof Error ? err.message : String(err)}`,
        details: {},
        fix: GLOBAL_INSTRUCTION_REMEDY,
      },
    ];
  }

  const delivery: InjectionCheckResult =
    scan.needsSync.length === 0
      ? {
          id: 'global_instruction_delivery',
          category: 'configuration',
          status: 'passed',
          message: `Global provider instructions current (${scan.files.length} file(s) checked)`,
          details: { files: scan.files.length },
          fix: null,
        }
      : {
          id: 'global_instruction_delivery',
          category: 'configuration',
          status: 'warning',
          message: `Stale global provider instructions: ${scan.needsSync.join(', ')}`,
          details: {
            files: scan.files
              .filter((file) => scan.needsSync.includes(file.path))
              .map((file) => ({ path: file.path, state: file.state, sources: file.staleSources })),
          },
          fix: GLOBAL_INSTRUCTION_REMEDY,
        };

  const duplicates: InjectionCheckResult =
    scan.duplicates.length === 0
      ? {
          id: 'global_instruction_duplicates',
          category: 'configuration',
          status: 'passed',
          message: 'No managed content duplicated outside CAAMP blocks',
          details: {},
          fix: null,
        }
      : {
          id: 'global_instruction_duplicates',
          category: 'configuration',
          status: 'warning',
          message: `Managed content duplicated outside <!-- CAAMP:END --> (not removed automatically): ${scan.duplicates.join(', ')}`,
          details: { files: scan.duplicates },
          fix: duplicateRemedy(scan.duplicates),
        };

  return [delivery, duplicates];
}

/**
 * Doctor check: is a working `caamp` binary on PATH?
 *
 * @remarks
 * A dangling `caamp` symlink (left behind when the package it pointed into was
 * removed or moved) makes every `caamp …` remedy fail with a confusing
 * "No such file or directory". Reports the first working binary, else the dead
 * links found, else that none exists — each with the exact remedy.
 *
 * @param pathEnv - PATH to search. @defaultValue `process.env.PATH`
 * @returns The check result.
 *
 * @example
 * ```typescript
 * const check = checkCaampBinary();
 * if (check.fix) process.stderr.write(`${check.fix}\n`);
 * ```
 *
 * @task T12378
 */
export function checkCaampBinary(
  pathEnv: string = process.env['PATH'] ?? '',
): InjectionCheckResult {
  const names = process.platform === 'win32' ? ['caamp.cmd', 'caamp.exe', 'caamp'] : ['caamp'];
  const dead: string[] = [];
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir, name);
      let isLink: boolean;
      try {
        isLink = lstatSync(candidate).isSymbolicLink();
      } catch {
        continue; // nothing at this path
      }
      if (existsSync(candidate)) {
        return {
          id: 'caamp_binary',
          category: 'dependencies',
          status: 'passed',
          message: `caamp binary: ${candidate}`,
          details: { path: candidate },
          fix: null,
        };
      }
      if (isLink) dead.push(candidate);
    }
  }
  if (dead.length > 0) {
    return {
      id: 'caamp_binary',
      category: 'dependencies',
      status: 'failed',
      message: `caamp symlink is dead (target missing): ${dead.join(', ')}`,
      details: { dead },
      fix: `rm ${dead.join(' ')} && ${CAAMP_BINARY_REMEDY}`,
    };
  }
  return {
    id: 'caamp_binary',
    category: 'dependencies',
    status: 'warning',
    message: 'caamp binary not found on PATH',
    details: {},
    fix: CAAMP_BINARY_REMEDY,
  };
}
