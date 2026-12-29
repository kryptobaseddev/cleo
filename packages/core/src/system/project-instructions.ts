/**
 * Does every registered project load the current CLEO text, once? (T16507)
 *
 * A project file holds CLEO as links (always current), as an embedded copy
 * (old after the next release), or as text someone wrote by hand. The check
 * lists all of them; the repair turns copies into links, or refreshes them where
 * a harness needs one, and never touches a handwritten line.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T16507
 */

import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import type {
  GlobalInstructionSyncFile,
  GlobalInstructionSyncResult,
  HandwrittenInstruction,
  InstructionFileReport,
  ProjectInstructionReport,
} from '@cleocode/contracts/caamp-markers';
import {
  getInjectionTemplateContent,
  globalFilesDeliver,
  globalInstructionFiles,
  type InjectionCheckResult,
  projectInstructionReference,
  projectLinkPolicy,
  providerFileReference,
  staleEmbeddedSources,
} from '../injection.js';
import { getCleoHome } from '../paths.js';

/** The one command that repairs global files and every registered project. */
export const PROJECT_INSTRUCTION_REMEDY = 'cleo doctor global-delivery --projects --repair';

/** Shortest line that counts as a copied one, as in CAAMP's duplicate scan. */
const COPIED_LINE_MIN_LENGTH = 24;

/** A `cleo` command as written: in backticks, or a line of its own. */
const CLEO_COMMAND = /(?:`|^\s*(?:\$ )?)cleo [a-z][a-z-]+/;

/** A link to the hub or to the installed template. */
const OWN_REFERENCE = /^\s*@\S*(?:\.agents\/AGENTS\.md|templates\/CLEO-INJECTION\.md)\s*$/;

/** Block lines earlier releases wrote into project files. */
const EARLIER_BLOCK_LINES = [
  '@AGENTS.md',
  '@.cleo/project-context.json',
  '@.cleo/memory-bridge.md',
  '@.cleo/nexus-bridge.md',
  '# Run: cleo memory digest',
  '# Run: cleo memory digest --brief',
];

/** Which wins when one section shows several signs. */
const KINDS: Array<HandwrittenInstruction['kind']> = [
  'legacy-block',
  'copy',
  'reference',
  'commands',
];

/** The CLEO text outside the managed blocks, one entry per markdown section. */
function findHandwritten(
  text: string,
  block: RegExp,
  protocol: ReadonlySet<string>,
): HandwrittenInstruction[] {
  // Blank the blocks but keep their line breaks, so line numbers stay true.
  const lines = text.replace(block, (raw) => raw.replace(/[^\n]/g, '')).split('\n');
  const found: HandwrittenInstruction[] = [];
  let heading = '';
  let current: HandwrittenInstruction | null = null;
  let fence = false;
  let legacy = false;
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) fence = !fence;
    if (!fence && !legacy && /^#{1,6} /.test(line)) {
      heading = line.trim();
      current = null;
    }
    const starts = line.includes('<!-- CLEO:START');
    if (starts) {
      // Without its end marker only this line is known to be the old block.
      legacy = lines.slice(index).some((later) => later.includes('<!-- CLEO:END'));
      current = null;
    }
    const copied = line.trim().length >= COPIED_LINE_MIN_LENGTH && protocol.has(line.trim());
    const kind = starts
      ? 'legacy-block'
      : legacy
        ? null
        : copied
          ? 'copy'
          : !fence && OWN_REFERENCE.test(line)
            ? 'reference'
            : CLEO_COMMAND.test(line)
              ? 'commands'
              : null;
    if (line.includes('<!-- CLEO:END')) legacy = false;
    if (kind === null) continue;
    if (current === null) {
      current = { line: index + 1, text: (heading || line.trim()).slice(0, 100), kind };
      found.push(current);
    } else if (KINDS.indexOf(kind) < KINDS.indexOf(current.kind)) {
      current.kind = kind;
      current.line = index + 1;
    }
  }
  return found;
}

/** Read one instruction file; null when it does not exist. */
function inspectFile(
  path: string,
  caamp: typeof import('@cleocode/caamp'),
  protocol: ReadonlySet<string>,
): InstructionFileReport | null {
  if (!existsSync(path)) return null;
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return { path, state: 'unreadable', versions: [], handwritten: [] };
  }
  const { content, repaired } = caamp.normalizeMarkers(text);
  const blocks = caamp.parseBlocks(content);
  const markers = content.match(/^\s*<!-- CAAMP:(?:START|END) -->\s*$/gm)?.length ?? 0;
  const inner = blocks.map((block) => block.content).join('\n');
  let state: InstructionFileReport['state'] = 'linked';
  if (repaired > 0 || blocks.length > 1 || markers !== blocks.length * 2) state = 'damaged';
  else if (blocks.length === 0) state = 'none';
  else if (staleEmbeddedSources(content).length > 0) state = 'old';
  else if (caamp.isEmbeddedDelivery(inner)) state = 'copy';
  return {
    path,
    state,
    versions: [...inner.matchAll(/^Version: (\S+)/gm)].map((match) => match[1] ?? ''),
    handwritten: findHandwritten(content, caamp.blockPattern(), protocol),
  };
}

/** A registered project whose folder is on this machine. */
interface LocalProject {
  name: string;
  path: string;
}

/** How long all registered projects together get to answer. */
const PROBE_TIMEOUT_MS = 5000;

/** Reads the files of every project at once; prints the index and state of each that answers. */
const PROBE = `
const { readFile, stat } = require('node:fs/promises');
let input = '';
process.stdin.on('data', (chunk) => (input += chunk)).on('end', () => {
  const { paths, names } = JSON.parse(input);
  paths.forEach(async (path, index) => {
    const there = await stat(path).then(() => true, () => false);
    if (there) await Promise.all(names.map((name) => readFile(path + '/' + name).catch(() => null)));
    process.stdout.write(index + (there ? ' there' : ' gone') + '\\n');
  });
});`;

/**
 * Which folders are there. A read on a disconnected network disk can block
 * forever and cannot be cancelled, so another process does it (T16507).
 *
 * @returns The state per path; a path that did not answer in time has none.
 */
async function probeFolders(
  paths: string[],
  names: string[],
): Promise<Map<string, 'there' | 'gone'>> {
  if (paths.length === 0) return new Map();
  const child = spawn(process.execPath, ['-e', PROBE], {
    // A blocked read holds a thread; the default four would starve the others.
    env: { ...process.env, UV_THREADPOOL_SIZE: '64' },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  let output = '';
  await new Promise<void>((done, fail) => {
    const timer = setTimeout(done, PROBE_TIMEOUT_MS);
    const settle = (then: () => void) => () => {
      clearTimeout(timer);
      then();
    };
    child.on('error', (error) => settle(() => fail(error))());
    child.on('close', settle(done));
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ paths, names }));
  });
  // A process stuck in the kernel may outlive the kill: never wait for it.
  child.kill('SIGKILL');
  child.stdout.destroy();
  child.unref();
  const states = new Map<string, 'there' | 'gone'>();
  for (const [, index, state] of output.matchAll(/^(\d+) (there|gone)$/gm)) {
    const path = paths[Number(index)];
    if (path !== undefined) states.set(path, state === 'there' ? 'there' : 'gone');
  }
  return states;
}

/** The instruction file names of every harness CLEO knows. */
function instructionFileNames(caamp: typeof import('@cleocode/caamp')): Set<string> {
  return new Set([
    'AGENTS.md',
    ...caamp.getAllProviders().map((provider) => provider.instructFile),
  ]);
}

/** Registered projects, one row per real folder; the home directory is never one. */
async function localProjects(
  caamp: typeof import('@cleocode/caamp'),
): Promise<{ found: LocalProject[]; unreachable: number; silent: string[] }> {
  const { nexusList } = await import('../nexus/registry.js');
  const found = new Map<string, LocalProject>();
  const silent: string[] = [];
  let unreachable = 0;
  const rows = (await nexusList()).filter((row) => !row.remote);
  const states = await probeFolders(
    rows.map((row) => row.path),
    [...instructionFileNames(caamp)],
  );
  for (const row of rows) {
    const state = states.get(row.path);
    if (state === undefined) silent.push(row.path);
    if (state !== 'there') {
      unreachable++;
      continue;
    }
    if (!caamp.isHomeProject(row.path)) {
      found.set(realpathSync(row.path), { name: row.name, path: row.path });
    }
  }
  return { found: [...found.values()], unreachable, silent };
}

/** Options for {@link checkProjectInstructions}. */
export interface ProjectInstructionOptions {
  /** Projects to look at. @defaultValue every registered project on this machine */
  projects?: LocalProject[];
  /** Whether links suffice here. @defaultValue {@link globalFilesDeliver} */
  delivered?: boolean;
}

/**
 * List how every registered project loads CLEO. Reads only.
 *
 * @param options - Projects to look at.
 * @returns Every instruction file with its state and handwritten CLEO text.
 * @example
 * ```typescript
 * const { needsRepair } = await checkProjectInstructions();
 * ```
 */
export async function checkProjectInstructions(
  options: ProjectInstructionOptions = {},
): Promise<ProjectInstructionReport> {
  const caamp = await import('@cleocode/caamp');
  const { found, unreachable } = options.projects
    ? { found: options.projects, unreachable: 0 }
    : await localProjects(caamp);
  const protocol = new Set(
    (getInjectionTemplateContent() ?? '').split('\n').map((line) => line.trim()),
  );
  const names = instructionFileNames(caamp);
  const inspect = (paths: Iterable<string>, leaveOut?: Set<string>): InstructionFileReport[] => {
    const seen = new Set(leaveOut);
    const reports: InstructionFileReport[] = [];
    for (const path of paths) {
      const report = inspectFile(path, caamp, protocol);
      if (report === null) continue;
      // One file behind two names (CLAUDE.md -> AGENTS.md) is one file.
      const real = realpathSync(path);
      if (!seen.has(real)) reports.push(report);
      seen.add(real);
    }
    return reports;
  };
  // A project may be a harness's home or the dotfiles behind it: those files are
  // global ones, in another form.
  const globals = globalInstructionFiles(caamp);
  const projects = found.map((project) => ({
    ...project,
    files: inspect(
      [...names].map((name) => join(project.path, name)),
      globals,
    ),
  }));
  const global = inspect([
    join(homedir(), '.agents', 'AGENTS.md'),
    ...caamp
      .getInstalledProviders()
      .flatMap((provider) => caamp.resolveGlobalInstructionPath(provider) ?? []),
  ]).filter((file) => file.handwritten.length > 0);
  const needsRepair: string[] = [];
  let delivered = options.delivered;
  for (const { path: root, files } of projects) {
    // A current copy is right where a harness needs one.
    const copies = files.some((file) => file.state === 'copy');
    if (copies) delivered ??= await globalFilesDeliver();
    const linked = copies ? await projectLinkPolicy(root, delivered) : () => false;
    for (const { path, state } of files) {
      if (state === 'old' || state === 'damaged' || (state === 'copy' && linked(path))) {
        needsRepair.push(path);
      }
    }
  }
  return {
    projects,
    unreachable,
    global,
    needsRepair,
    remedy: needsRepair.length > 0 ? PROJECT_INSTRUCTION_REMEDY : null,
    repair: null,
  };
}

/**
 * Doctor check: do the registered projects hold copies that get old, or CLEO
 * text someone wrote by hand?
 *
 * @returns One result; handwritten text alone is `info`.
 */
export async function projectInstructionCheck(): Promise<InjectionCheckResult> {
  const result = (
    status: InjectionCheckResult['status'],
    message: string,
    fix: string | null,
    details: InjectionCheckResult['details'] = {},
  ): InjectionCheckResult => ({
    id: 'project_instructions',
    category: 'configuration',
    status,
    message,
    details,
    fix,
  });
  try {
    const report = await checkProjectInstructions();
    const files = report.projects.flatMap((project) => project.files);
    const byHand = [...files, ...report.global].filter((file) => file.handwritten.length > 0);
    const note =
      byHand.length > 0
        ? `; ${byHand.length} file(s) hold handwritten CLEO text (list: cleo doctor global-delivery --projects)`
        : '';
    const details = {
      needsRepair: report.needsRepair,
      handwritten: byHand.map(({ path, handwritten }) => ({ path, lines: handwritten })),
    };
    if (report.needsRepair.length > 0) {
      return result(
        'warning',
        `${report.needsRepair.length} instruction file(s) in registered projects hold an old or damaged copy of the CLEO text, or a copy where links suffice${note}`,
        `${PROJECT_INSTRUCTION_REMEDY} (preview: add --dry-run)`,
        details,
      );
    }
    const summary = `Instruction files of ${report.projects.length} registered project(s) load the current CLEO text`;
    return result(byHand.length > 0 ? 'info' : 'passed', summary + note, null, details);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return result('info', `Registered projects could not be checked: ${why}`, null);
  }
}

/** Whether a file can be replaced; that takes a new file beside it. */
function isWritable(path: string): boolean {
  try {
    const real = realpathSync(path);
    accessSync(real, constants.W_OK);
    accessSync(dirname(real), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Turn every embedded copy in the registered projects into links, for a command
 * the user ran or, with `consentAt`, after an install. Where an installed harness
 * needs a copy, an old one becomes a current one. Text that is not CLEO's moves
 * below the block, a doubt or a link that leads nowhere leaves the file alone, no
 * file is created, and one receipt undoes the run
 * (`cleo doctor global-delivery --undo`). A project that is missing, read-only or
 * on a disk that does not answer never stops the others.
 *
 * @param options - Projects, whether links suffice, dry run, the dry run of the
 *   global refresh that would come first, and the consent when no command asked.
 * @returns The state after the run (before it, for a dry run) and the outcome per file.
 * @example
 * ```typescript
 * const { repair } = await repairProjectInstructions({ dryRun: true });
 * ```
 */
export async function repairProjectInstructions(
  options: ProjectInstructionOptions & {
    dryRun?: boolean;
    planned?: GlobalInstructionSyncResult | null;
    consentAt?: string;
  } = {},
): Promise<ProjectInstructionReport> {
  const caamp = await import('@cleocode/caamp');
  const delivered = options.delivered ?? (await globalFilesDeliver(options.planned));
  const local = options.projects ? null : await localProjects(caamp);
  const projects = local?.found ?? options.projects;
  const before = await checkProjectInstructions({ projects, delivered });
  before.unreachable = local?.unreachable ?? 0;
  const needed = new Set(before.needsRepair);
  const left: GlobalInstructionSyncFile[] = (local?.silent ?? []).map((path) => ({
    path,
    providers: [],
    action: 'needs-review',
    reason: `the project did not answer in ${PROBE_TIMEOUT_MS / 1000} seconds (a disconnected disk?) and was skipped`,
  }));
  const targets: Parameters<typeof caamp.syncInstructionFiles>[0] = [];
  const read = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf-8') : '');
  const hub = [
    read(join(homedir(), '.agents', 'AGENTS.md')),
    read(join(getCleoHome(), 'templates', 'CLEO-INJECTION.md')),
  ];
  const plan = async (project: ProjectInstructionReport['projects'][number]): Promise<void> => {
    const files = project.files.filter((file) => needed.has(file.path));
    if (files.length === 0) return;
    const linked = await projectLinkPolicy(project.path, delivered);
    const reference = await projectInstructionReference(project.path);
    const agentsMd = join(project.path, 'AGENTS.md');
    const root = realpathSync(project.path) + sep;
    const ownRules = read(agentsMd).replace(caamp.blockPattern(), '');
    for (const { path } of files) {
      const own = path === agentsMd;
      const useLinks = linked(path);
      const delivery = await caamp.resolveInstructionDelivery(
        own || useLinks ? reference : `${reference}\n\n${ownRules}`,
        project.path,
      );
      // Links to nothing, or half a copy, must not replace a usable copy.
      const broken = delivery.findings.filter((finding) => finding.kind !== 'duplicate');
      const reason = !realpathSync(path).startsWith(root)
        ? 'a link to a file outside the project'
        : !isWritable(path)
          ? 'the file or its folder is read-only'
          : broken.length > 0
            ? `CLEO's text cannot be loaded from here: ${broken.map(({ kind, path: source }) => `${kind}: ${source}`).join('; ')}`
            : null;
      if (reason !== null) {
        left.push({ path, providers: [], action: 'needs-review', reason });
        continue;
      }
      const links = own ? reference : providerFileReference(read(agentsMd), reference);
      targets.push({
        path,
        body: useLinks ? links : delivery.content,
        known: [
          reference,
          ...EARLIER_BLOCK_LINES,
          ...hub,
          read(join(project.path, '.cleo', 'project-context.json')),
          // A copy in CLAUDE.md also holds the project's own AGENTS.md rules.
          ...(own ? [] : [ownRules]),
        ],
      });
    }
  };
  for (const project of before.projects) {
    try {
      await plan(project);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      left.push({ path: project.path, providers: [], action: 'needs-review', reason });
    }
  }
  const repair: GlobalInstructionSyncResult = await caamp.syncInstructionFiles(targets, {
    dryRun: options.dryRun === true,
    consentAt: options.consentAt,
  });
  const linkedPaths = new Set(
    targets.filter(({ body }) => !caamp.isEmbeddedDelivery(body)).map(({ path }) => path),
  );
  for (const file of repair.files) {
    const notes = [
      ...(file.movedOut && !file.path.endsWith(`${sep}AGENTS.md`)
        ? ['the moved text may hold rules since deleted from AGENTS.md']
        : []),
      ...(!delivered && linkedPaths.has(file.path)
        ? [
            'a harness here may not follow these links: not every global file is proven to bring CLEO',
          ]
        : []),
    ];
    if (file.reason === undefined && notes.length > 0) file.reason = notes.join('; ');
  }
  repair.files.push(...left);
  const report =
    options.dryRun === true ? before : await checkProjectInstructions({ projects, delivered });
  return { ...report, unreachable: before.unreachable, repair };
}
