/**
 * Global provider instruction delivery — the ONE regenerator and its cheap
 * staleness check.
 *
 * Every global provider instruction file (`~/.claude/CLAUDE.md`,
 * `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.pi/agent/AGENTS.md`, …)
 * carries a CAAMP block that EMBEDS the global hub `~/.agents/AGENTS.md` and
 * everything it references, stamped with one `CAAMP:SOURCE` line per source.
 *
 * Before T12377 there were two regenerators. `cleo install-global` resolved the
 * hub into an embedded delivery; `caamp instructions update --global` wrote a
 * generic "CAAMP Managed Configuration" stub, and only to the default target
 * provider (Pi when installed), so it destroyed Pi's embedded protocol and never
 * touched the stale Claude/Codex/Gemini files. Both now call
 * {@link syncGlobalInstructions}.
 *
 * Code placed in `packages/caamp/` per Package-Boundary Check — verified against
 * AGENTS.md: `@cleocode/core` already reaches CAAMP through
 * `await import('@cleocode/caamp')`, and CAAMP cannot import core's bootstrap.
 *
 * @task T12377
 * @task T12378
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import {
  CAAMP_MARKER_END,
  CAAMP_MARKER_START,
  CAAMP_SOURCE_STAMP_PATTERN_SOURCE,
  GLOBAL_INSTRUCTION_HUB_REFERENCE,
  type GlobalInstructionFileStatus,
  type GlobalInstructionStalenessReport,
  type GlobalInstructionSyncFile,
  type GlobalInstructionSyncResult,
  type InstructionDelivery,
  type InstructionDeliveryForm,
} from '@cleocode/contracts/caamp-markers';
import * as jsonc from 'jsonc-parser';
import type { Provider } from '../../types.js';
import { assertNotTornRead } from '../fs/atomic.js';
import { getInstalledProviders } from '../registry/detection.js';
import { examineBlock, sha256, stampBody } from './block-proof.js';
import { resolveGlobalInstructionPath } from './injector.js';
import {
  applyWrite,
  closeReceipt,
  LeaveAloneError,
  openReceipt,
  type PlannedWrite,
  readExact,
  readOrNull,
} from './instruction-receipts.js';
import {
  assertBalancedMarkers,
  blockPattern,
  buildBlock,
  normalizeMarkers,
  parseBlocks,
  reconcile,
} from './markers.js';
import { resolveInstructionDelivery } from './templates.js';

/** The protocol template, as a harness config lists it. */
const TEMPLATE_PATH = '~/.cleo/templates/CLEO-INJECTION.md';

/** Legacy pre-CAAMP block, bare or versioned (`<!-- CLEO:START v0.53.4 -->`). */
const LEGACY_CLEO_BLOCK = /\n?<!-- CLEO:START[^>]*-->[\s\S]*?<!-- CLEO:END -->\n?/g;

/** Minimum trimmed length for a line to count as managed-content evidence. */
const DUPLICATE_LINE_MIN_LENGTH = 24;

/** Matching outside lines needed before a hand-appended copy is reported. */
const DUPLICATE_LINE_THRESHOLD = 2;

/**
 * Options for {@link syncGlobalInstructions} and {@link checkGlobalInstructionStaleness}.
 *
 * @public
 */
export interface GlobalInstructionOptions {
  /** Providers to target. @defaultValue every installed provider */
  providers?: Provider[];
  /** Managed reference resolved into the delivery. @defaultValue `@~/.agents/AGENTS.md` */
  hubReference?: string;
  /** Directory relative references resolve against. @defaultValue the user's home */
  baseDir?: string;
}

/**
 * Options for {@link syncGlobalInstructions}.
 *
 * @public
 */
export interface SyncGlobalInstructionsOptions extends GlobalInstructionOptions {
  /** Plan the targets without writing. @defaultValue false */
  dryRun?: boolean;
  /**
   * The user ran a command whose whole purpose is to write these files
   * (`cleo doctor global-delivery --repair`). Without it, or
   * {@link SyncGlobalInstructionsOptions.consentAt}, nothing is written and the
   * result is `refused`: the files are the owner's (T13409). @defaultValue false
   */
  userRequested?: boolean;
  /**
   * When the user agreed at setup that CLEO keeps its own blocks current
   * (D11314): lets an install or `cleo upgrade` refresh them. It covers only
   * what is there: no file is created, and a file or harness config without a
   * CLEO block or entry is left alone. @defaultValue none
   */
  consentAt?: string;
  /**
   * Leave legacy `CLEO:START` blocks in place, so every byte outside the CAAMP
   * block stays as it is (`cleo doctor global-delivery --repair`, T14304).
   * @defaultValue false
   */
  keepLegacyBlocks?: boolean;
}

/** One global instruction file and the form its harness takes. */
interface GlobalTarget {
  path: string;
  /** The file behind it, symlinks resolved. */
  real: string;
  providers: string[];
  form: InstructionDeliveryForm;
  /** Reference resolved into an embedded block. */
  reference: string;
  /** Harness config that lists instruction files, for `config-list`. */
  configPath: string | null;
}

/** The config file a `config-list` harness reads: an existing `.jsonc` before the `.json`. */
function instructionConfigPath(provider: Provider): string | null {
  const json = provider.capabilities.mcp?.configPathGlobal;
  if (!json) return null;
  return existsSync(`${json}c`) ? `${json}c` : json;
}

/** The file behind a path, symlinks resolved, also when it does not exist yet. */
async function realFile(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const dir = dirname(path);
    return join(await realpath(dir).catch(() => dir), basename(path));
  }
}

/**
 * Group providers by the real file behind their global instruction path.
 * Providers that share a file but take different forms get the embedded one,
 * which each can read.
 *
 * @returns One target per file, plus the providers with no global file.
 */
async function groupGlobalTargets(
  providers: Provider[],
  hubReference: string,
): Promise<{ targets: GlobalTarget[]; skipped: string[] }> {
  const targets = new Map<string, GlobalTarget>();
  const skipped: string[] = [];
  for (const provider of providers) {
    const path = resolveGlobalInstructionPath(provider);
    if (path === null) {
      skipped.push(provider.id);
      continue;
    }
    const configPath = instructionConfigPath(provider);
    let form = provider.instructionDelivery ?? 'embed';
    if (form === 'config-list' && configPath === null) form = 'embed';
    const reference = provider.readsGlobalHub ? `@${TEMPLATE_PATH}` : hubReference;
    const real = await realFile(path);
    const known = targets.get(real);
    if (known === undefined) {
      targets.set(real, { path, real, providers: [provider.id], form, reference, configPath });
      continue;
    }
    known.providers.push(provider.id);
    if (known.form !== form) known.form = 'embed';
    if (known.reference !== reference) known.reference = hubReference;
  }
  return { targets: [...targets.values()], skipped };
}

/** What every target of one run is written from. */
interface DeliverySources {
  /** Resolved delivery per reference. */
  deliveries: Map<string, InstructionDelivery>;
  /** Files a `config-list` harness must list. */
  listed: string[];
  /** Real paths of every source: read, never written. */
  files: Set<string>;
  /** Current text of every source, to tell delivered text from an owner's. */
  texts: string[];
}

async function resolveSources(
  targets: GlobalTarget[],
  hubReference: string,
  baseDir: string,
): Promise<DeliverySources> {
  const deliveries = new Map<string, InstructionDelivery>();
  for (const reference of new Set([hubReference, ...targets.map((target) => target.reference)])) {
    deliveries.set(reference, await resolveInstructionDelivery(reference, baseDir));
  }
  const paths = new Set([...deliveries.values()].flatMap((delivery) => delivery.sources));
  const hub = deliveries.get(hubReference);
  return {
    deliveries,
    // A hub that embeds the protocol itself is the only file to list.
    listed: [hubReference.slice(1), ...((hub?.sources.length ?? 0) > 1 ? [TEMPLATE_PATH] : [])],
    files: new Set(await Promise.all([...paths].map(realFile))),
    texts: await Promise.all([...paths].map((path) => readFile(path, 'utf8'))),
  };
}

/** Body the managed block of a target should hold, or null for no block. */
function desiredBody(target: GlobalTarget, sources: DeliverySources): string | null {
  if (target.form === 'config-list') return null;
  if (target.form === 'link') return target.reference;
  return stampBody(sources.deliveries.get(target.reference)?.content ?? '');
}

/** The new text of an instruction file, or why it must stay as it is. */
interface BlockPlan {
  after: string | null;
  action: GlobalInstructionSyncFile['action'];
  movedOut: string[];
  doubt: string | null;
}

/**
 * Plan the managed block of one file: ours is replaced, anyone else's text
 * inside it moves below it unchanged, and a doubt leaves the file alone. Every
 * byte outside the block is copied as it is.
 */
function planBlock(before: string | null, body: string | null, texts: string[]): BlockPlan {
  const plan = (after: string | null, action: BlockPlan['action'], movedOut: string[] = []) => ({
    after,
    action: after === before ? ('intact' as const) : action,
    movedOut,
    doubt: null,
  });
  if (before === null) {
    return body === null ? plan(null, 'intact') : plan(`${buildBlock(body)}\n`, 'created');
  }
  const { content: healed, repaired } = normalizeMarkers(before);
  assertBalancedMarkers(healed);
  const blocks = parseBlocks(healed);
  if (blocks.length === 0) {
    return body === null ? plan(before, 'intact') : plan(reconcile(before, body).content, 'added');
  }

  const movedOut: string[] = [];
  for (const block of blocks) {
    // Not block.content: that is trimmed, and moved text keeps its indentation.
    const inner = healed
      .slice(block.startIndex, block.endIndex)
      .replace(CAAMP_MARKER_START, '')
      .replace(CAAMP_MARKER_END, '');
    const { foreign, doubt } = examineBlock(inner, texts);
    if (doubt !== null) return { after: before, action: 'needs-review', movedOut: [], doubt };
    movedOut.push(...foreign);
  }
  let after = '';
  let cursor = 0;
  for (const [index, block] of blocks.entries()) {
    after += healed.slice(cursor, block.startIndex);
    cursor = block.endIndex;
    if (index === 0) {
      after += [...(body === null ? [] : [buildBlock(body)]), ...movedOut].join('\n\n');
    }
  }
  after += healed.slice(cursor);
  if (body === null) return plan(after.trim() === '' ? null : after, 'removed', movedOut);
  if (repaired > 0) return plan(after, 'repaired', movedOut);
  return plan(after, blocks.length > 1 ? 'consolidated' : 'updated', movedOut);
}

/** The `instructions` array of a harness config; null when it has another shape. */
function listedInstructions(config: string | null): string[] | null {
  const errors: jsonc.ParseError[] = [];
  const parsed: { instructions?: string[] } | undefined = config?.trim()
    ? jsonc.parse(config, errors, { allowTrailingComma: true })
    : {};
  if (errors.length > 0 || typeof parsed !== 'object' || parsed === null) return null;
  const listed = parsed.instructions ?? [];
  return Array.isArray(listed) ? listed : null;
}

/**
 * The local files a `config-list` harness loads through its config.
 *
 * @param provider - Provider whose config is read.
 * @returns Absolute paths; globs and URLs are left out.
 * @public
 */
export async function listedInstructionFiles(provider: Provider): Promise<string[]> {
  const path = instructionConfigPath(provider);
  const listed = path === null ? [] : (listedInstructions(await readOrNull(path)) ?? []);
  return listed
    .map((entry) => (entry.startsWith('~/') ? join(homedir(), entry.slice(2)) : entry))
    .filter((entry) => isAbsolute(entry) && !entry.includes('*'));
}

/** Add the missing instruction files to a harness config, keeping comments and order. */
function planConfig(before: string | null, listed: string[]): string | null {
  const present = listedInstructions(before);
  if (present === null) return null;
  const missing = listed.filter((path) => !present.includes(path));
  if (missing.length === 0) return before;
  const text = before?.trim() ? before : '{}\n';
  const edits = jsonc.modify(text, ['instructions'], [...present, ...missing], {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
  });
  return jsonc.applyEdits(text, edits);
}

/** Read a file for planning; a torn read must not look like an empty file. */
async function readTarget(path: string): Promise<{ path: string; text: string | null }> {
  if (!existsSync(path)) return { path, text: await readExact(path) };
  // Write through a symlink (dotfiles, shared account homes), never over it.
  const real = await realpath(path);
  const text = await readExact(real);
  if (text === '') assertNotTornRead(real, text, (await stat(real)).size);
  return { path: real, text };
}

/** Plan one target: the report entry and the files it changes, config first. */
async function planTarget(
  target: GlobalTarget,
  sources: DeliverySources,
  options: SyncGlobalInstructionsOptions,
): Promise<{ entry: GlobalInstructionSyncFile; writes: PlannedWrite[] }> {
  const entry: GlobalInstructionSyncFile = {
    path: target.path,
    providers: target.providers,
    action: 'intact',
  };
  const writes: PlannedWrite[] = [];
  const { path, text } = await readTarget(target.path);
  const isSource = sources.files.has(target.real);
  if (isSource && target.form !== 'config-list') {
    // Its block is what every other harness is written from: never touch it.
    entry.reason = 'the file is a link to the CLEO hub itself';
    if (target.form === 'embed') {
      entry.action = 'needs-review';
      entry.reason +=
        ', which holds a reference this harness does not follow; give the harness a file of its own';
    }
    return { entry, writes };
  }
  const config =
    target.form === 'config-list' && target.configPath !== null
      ? await readTarget(target.configPath)
      : null;
  if (options.consentAt && options.userRequested !== true) {
    // The consent covers what CLEO already put there, nothing new.
    const listed = listedInstructions(config?.text ?? null) ?? [];
    const present =
      (text !== null && parseBlocks(text).length > 0) ||
      listed.some((file) => sources.listed.includes(file));
    if (!present) {
      entry.reason = 'no CLEO block here; only a command you run adds one';
      return { entry, writes };
    }
    if (config !== null && config.text === null) {
      entry.action = 'needs-review';
      entry.reason =
        `${target.configPath} does not exist, and the consent creates no file; to create it: ` +
        'cleo doctor global-delivery --repair';
      return { entry, writes };
    }
  }
  const stripped =
    options.keepLegacyBlocks === true || isSource
      ? text
      : (text?.replace(LEGACY_CLEO_BLOCK, '') ?? null);
  const block = isSource
    ? { after: text, action: 'intact' as const, movedOut: [], doubt: null }
    : planBlock(stripped, desiredBody(target, sources), sources.texts);
  entry.action = block.action;
  if (block.doubt !== null) {
    entry.reason = `${block.doubt}; move your text below the block, then run the command again`;
    return { entry, writes };
  }
  if (block.movedOut.length > 0) entry.movedOut = block.movedOut;

  if (config !== null) {
    const after = planConfig(config.text, sources.listed);
    if (after === null) {
      entry.action = 'needs-review';
      entry.reason = `${target.configPath} has no readable "instructions" list`;
      return { entry, writes };
    }
    if (after !== config.text) {
      if (entry.action === 'intact') entry.action = 'updated';
      writes.push({ path: config.path, before: config.text, after, movedOut: [] });
    }
  }
  if (block.after !== text) {
    if (entry.action === 'intact') entry.action = 'updated';
    // Removing the file behind a link would leave the owner's link dangling.
    const linked = (await lstat(target.path).catch(() => null))?.isSymbolicLink() === true;
    const after = block.after ?? (linked ? '' : null);
    if (after !== text) writes.push({ path, before: text, after, movedOut: block.movedOut });
  }
  return { entry, writes };
}

/**
 * Refresh CLEO's own part of every global provider instruction file.
 *
 * @remarks
 * The single global regenerator (T12377). It writes only for a user-run
 * command (`userRequested`) or under the consent given at setup
 * (`consentAt`, D11314); every other caller gets `refused` with the planned
 * targets (T13409).
 *
 * 1. Resolves the hub. Any defect other than a benign duplicate stops the run
 *    before a byte is written: a partial delivery must never replace a usable one.
 * 2. Plans every file in the form its harness can read: one `@` link, entries
 *    in the harness config, or an embedded, stamped copy.
 * 3. Never writes the hub or another source, also when a harness file is a link
 *    to it, nor a file that is not UTF-8 or a link whose target is missing.
 * 4. Text inside a block that is not CLEO's moves below it unchanged; when that
 *    cannot be decided the file is `needs-review` and stays as it is.
 * 5. Stores the backups and the receipt, then writes. Text outside the block is
 *    kept byte for byte. {@link undoGlobalInstructions} takes the run back.
 *
 * Providers without an absolute global path are skipped and reported (T12379).
 * One failing file does not stop the others; it is reported as `failed`.
 *
 * @param options - Targets, hub reference, authority and dry-run switch.
 * @returns What was written, or why nothing was.
 *
 * @example
 * ```typescript
 * const result = await syncGlobalInstructions({ userRequested: true });
 * if (result.status === 'unresolved') console.error(result.findings);
 * ```
 *
 * @public
 */
export async function syncGlobalInstructions(
  options: SyncGlobalInstructionsOptions = {},
): Promise<GlobalInstructionSyncResult> {
  const hubReference = options.hubReference ?? GLOBAL_INSTRUCTION_HUB_REFERENCE;
  const { targets, skipped } = await groupGlobalTargets(
    options.providers ?? getInstalledProviders(),
    hubReference,
  );
  const result: GlobalInstructionSyncResult = {
    status: 'synced',
    files: [],
    findings: [],
    legacyStripped: [],
    skippedProviders: skipped,
  };

  if (targets.length === 0) {
    result.status = 'no-providers';
    return result;
  }

  if (!options.dryRun && options.userRequested !== true && !options.consentAt) {
    // T13409: the chokepoint. Without a command or a consent nothing is written.
    result.status = 'refused';
    result.files = targets.map(({ path, providers }) => ({ path, providers, action: 'planned' }));
    return result;
  }

  const sources = await resolveSources(targets, hubReference, options.baseDir ?? homedir());
  result.findings = [...sources.deliveries.values()]
    .flatMap((delivery) => delivery.findings)
    .filter((finding) => finding.kind !== 'duplicate');
  if (result.findings.length > 0) {
    result.status = 'unresolved';
    return result;
  }

  return writePlanned(
    result,
    await planAll(targets, (target) => planTarget(target, sources, options)),
    options,
  );
}

/** The report entry of one file and the files it changes. */
interface FilePlan {
  entry: GlobalInstructionSyncFile;
  writes: PlannedWrite[];
}

/** Plan every file; one that cannot be planned is reported and stops no other. */
async function planAll<T extends { path: string; providers: string[] }>(
  targets: T[],
  plan: (target: T) => Promise<FilePlan>,
): Promise<FilePlan[]> {
  const planned: FilePlan[] = [];
  for (const target of targets) {
    try {
      planned.push(await plan(target));
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const { path, providers } = target;
      planned.push({
        entry:
          err instanceof LeaveAloneError
            ? { path, providers, action: 'needs-review', reason: error }
            : { path, providers, action: 'failed', error },
        writes: [],
      });
    }
  }
  return planned;
}

/** Store backups and the receipt, then write what was planned; a dry run only reports it. */
async function writePlanned(
  result: GlobalInstructionSyncResult,
  planned: FilePlan[],
  options: SyncGlobalInstructionsOptions,
): Promise<GlobalInstructionSyncResult> {
  result.files = planned.map(({ entry }) => entry);
  const writes = planned.flatMap((plan) => plan.writes);

  if (options.dryRun) {
    result.status = 'dry-run';
    for (const plan of planned) if (plan.writes.length > 0) plan.entry.action = 'planned';
    return result;
  }
  if (writes.length === 0) return result;

  const receipt = await openReceipt(
    writes,
    options.userRequested === true
      ? { authority: 'user-command', consentAt: null }
      : { authority: 'setup-consent', consentAt: options.consentAt ?? null },
  );
  result.receiptId = receipt.id;
  for (const { entry, writes: files } of planned) {
    try {
      // The config entry lands before the block goes, so a crash never leaves neither.
      for (const write of files) {
        await applyWrite(write);
        if (write.before?.match(LEGACY_CLEO_BLOCK) && options.keepLegacyBlocks !== true) {
          result.legacyStripped.push(entry.path);
        }
      }
    } catch (err) {
      entry.action = 'failed';
      entry.error = err instanceof Error ? err.message : String(err);
    }
  }
  await closeReceipt(receipt);
  return result;
}

/**
 * An instruction file whose managed block should hold `body`.
 *
 * @public
 */
export interface InstructionFileTarget {
  /** Absolute path of an existing file that already has a managed block. */
  path: string;
  /** New block body. */
  body: string;
  /** Text CLEO delivers or delivered here, to tell it from an owner's. */
  known: string[];
}

/**
 * Replace the managed block of project instruction files, for a command the
 * user ran or under the consent given at setup. The rules are those of {@link syncGlobalInstructions}: text that is
 * not CLEO's moves below the block, a doubt leaves the file alone, all other
 * bytes stay, one receipt covers the run and {@link undoGlobalInstructions}
 * takes it back. No file and no block is created.
 *
 * @param targets - Files and their new block body.
 * @param options - `dryRun` reports without writing; `consentAt` names the
 *   consent in the receipt when no command asked for the run.
 * @returns One entry per file, and the receipt id when something was written.
 * @example
 * ```typescript
 * await syncInstructionFiles([{ path, body: '@AGENTS.md', known: [] }], { dryRun: true });
 * ```
 * @public
 */
export async function syncInstructionFiles(
  targets: InstructionFileTarget[],
  options: { dryRun?: boolean; consentAt?: string } = {},
): Promise<GlobalInstructionSyncResult> {
  const plan = async (target: InstructionFileTarget): Promise<FilePlan> => {
    const { path, text } = await readTarget(target.path);
    const entry: GlobalInstructionSyncFile = { path: target.path, providers: [], action: 'intact' };
    if (text === null || parseBlocks(normalizeMarkers(text).content).length === 0) {
      return { entry, writes: [] };
    }
    const block = planBlock(text, target.body, target.known);
    entry.action = block.action;
    if (block.doubt !== null) {
      entry.reason = `${block.doubt}; move your text below the block, then run the command again`;
      return { entry, writes: [] };
    }
    if (block.movedOut.length > 0) entry.movedOut = block.movedOut;
    const { after, movedOut } = block;
    return { entry, writes: after === text ? [] : [{ path, before: text, after, movedOut }] };
  };
  return writePlanned(
    { status: 'synced', files: [], findings: [], legacyStripped: [], skippedProviders: [] },
    await planAll(
      targets.map((target) => ({ ...target, providers: [] })),
      plan,
    ),
    { ...options, userRequested: options.consentAt === undefined, keepLegacyBlocks: true },
  );
}

/** Hash of a source file, or `null` when it cannot be read. Text kept for duplicate matching. */
interface SourceSnapshot {
  digest: string | null;
  lines: string[];
}

async function snapshotSource(path: string): Promise<SourceSnapshot> {
  try {
    const bytes = await readFile(path);
    return {
      digest: createHash('sha256').update(bytes).digest('hex'),
      lines: bytes.toString('utf8').split('\n'),
    };
  } catch {
    return { digest: null, lines: [] };
  }
}

/** Normalise a line for duplicate matching; `null` when it is too weak to count. */
function evidenceLine(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length < DUPLICATE_LINE_MIN_LENGTH) return null;
  if (trimmed.startsWith('@') || trimmed.startsWith('<!--')) return null;
  if (/^(`{3,}|~{3,}|[-|: ]+)$/.test(trimmed)) return null;
  return trimmed;
}

/** State of a file whose harness needs no embedded copy, or null for an embedded one. */
async function unembeddedFormState(
  target: GlobalTarget,
  content: string | null,
  sources: DeliverySources,
): Promise<GlobalInstructionFileStatus['state'] | null> {
  if (target.form === 'embed') return null;
  const isSource = sources.files.has(target.real);
  if (isSource && target.form === 'link') return 'current';
  const blocks = content === null ? [] : parseBlocks(content);
  if (target.form === 'link') {
    if (blocks.length === 0) return content === null ? 'absent' : 'no-block';
    return blocks.length === 1 && blocks[0]?.content.trim() === target.reference
      ? 'current'
      : 'stale';
  }
  if (blocks.length > 0 && !isSource) return 'stale';
  const config = target.configPath === null ? null : await readOrNull(target.configPath);
  const listed = listedInstructions(config) ?? [];
  if (sources.listed.every((path) => listed.includes(path))) return 'current';
  return content === null ? 'absent' : 'no-block';
}

/**
 * Cheap staleness scan over every global provider instruction file.
 *
 * @remarks
 * Reads each distinct provider file once, hashes each distinct stamped source
 * once, and resolves the hub once for the body a sync would write. No writes.
 * A file is:
 *
 * - `stale` when its block is not in the form its harness takes (T16507), a
 *   `CAAMP:SOURCE` stamp's sha256 no longer matches its source (or the source
 *   is gone), or the block's body hash differs from the body a sync would write
 *   now (T14304);
 * - `unembedded` when its harness needs the text itself but the managed block
 *   carries no stamp at all (a reference-only block or the generic stub).
 *
 * It also reports a hand-appended copy of managed content OUTSIDE the managed
 * block as a duplicate: at least two substantial lines outside the block that
 * also occur in a source. Duplicates are reported only — user text is never
 * deleted automatically.
 *
 * @param options - Targets to scan.
 * @returns Per-file verdicts plus the files a sync would repair.
 *
 * @example
 * ```typescript
 * const report = await checkGlobalInstructionStaleness();
 * console.log(report.needsSync);
 * ```
 *
 * @public
 */
export async function checkGlobalInstructionStaleness(
  options: GlobalInstructionOptions = {},
): Promise<GlobalInstructionStalenessReport> {
  const hubReference = options.hubReference ?? GLOBAL_INSTRUCTION_HUB_REFERENCE;
  const { targets } = await groupGlobalTargets(
    options.providers ?? getInstalledProviders(),
    hubReference,
  );
  const stamped = new Map<string, SourceSnapshot>();
  const outsideByFile = new Map<string, string>();
  const files: GlobalInstructionFileStatus[] = [];
  const sources = await resolveSources(targets, hubReference, options.baseDir ?? homedir());
  const resolves = [...sources.deliveries.values()].every((delivery) =>
    delivery.findings.every((finding) => finding.kind === 'duplicate'),
  );

  for (const target of targets) {
    const { path, providers } = target;
    // T14304: the body a sync would write now. A block that differs is stale
    // even when every source stamp still matches.
    const body = desiredBody(target, sources);
    const expectedSha256 = resolves && body !== null ? sha256(body.trim()) : null;
    const status: GlobalInstructionFileStatus = {
      path,
      providers,
      state: 'current',
      staleSources: [],
      duplicateLines: 0,
      blockSha256: null,
      expectedSha256,
    };
    files.push(status);

    let content: string | null;
    try {
      content = await readOrNull(path);
    } catch {
      status.state = 'absent';
      continue;
    }
    const blocks = content === null ? [] : parseBlocks(content);
    if (content !== null && blocks.length > 0) {
      outsideByFile.set(path, content.replace(blockPattern(), ''));
      status.blockSha256 = sha256(blocks.map((block) => block.content).join('\n'));
    }
    const formState = await unembeddedFormState(target, content, sources);
    if (formState !== null) {
      status.state = formState;
      continue;
    }
    if (blocks.length === 0) {
      status.state = content === null ? 'absent' : 'no-block';
      continue;
    }

    const stamps = blocks.flatMap((block) => [
      ...block.content.matchAll(new RegExp(CAAMP_SOURCE_STAMP_PATTERN_SOURCE, 'gm')),
    ]);
    if (stamps.length === 0) {
      status.state = 'unembedded';
      continue;
    }

    for (const stamp of stamps) {
      const encoded = stamp[1];
      const expected = stamp[2];
      if (!encoded || !expected) continue;
      let source: string;
      try {
        source = decodeURIComponent(encoded);
      } catch {
        source = encoded;
      }
      let snapshot = stamped.get(source);
      if (!snapshot) {
        snapshot = await snapshotSource(source);
        stamped.set(source, snapshot);
      }
      if (snapshot.digest !== expected && !status.staleSources.includes(source)) {
        status.staleSources.push(source);
      }
    }
    if (status.staleSources.length > 0) status.state = 'stale';
    else if (expectedSha256 !== null && status.blockSha256 !== expectedSha256)
      status.state = 'stale';
  }

  // Duplicate detection runs after every source is known, so a file whose own
  // block embeds nothing is still checked against the sources it delivers.
  const managedLines = new Set<string>();
  const texts = sources.texts.flatMap((text) => text.split('\n'));
  for (const line of [...texts, ...[...stamped.values()].flatMap((source) => source.lines)]) {
    const evidence = evidenceLine(line);
    if (evidence !== null) managedLines.add(evidence);
  }
  for (const status of files) {
    const outside = outsideByFile.get(status.path);
    if (outside === undefined) continue;
    let matched = 0;
    for (const line of outside.split('\n')) {
      const evidence = evidenceLine(line);
      if (evidence !== null && managedLines.has(evidence)) matched++;
    }
    status.duplicateLines = matched >= DUPLICATE_LINE_THRESHOLD ? matched : 0;
  }

  return {
    files,
    needsSync: files
      .filter((file) => file.state === 'stale' || file.state === 'unembedded')
      .map((file) => file.path),
    duplicates: files.filter((file) => file.duplicateLines > 0).map((file) => file.path),
  };
}
