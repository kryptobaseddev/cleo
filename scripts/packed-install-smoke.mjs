#!/usr/bin/env node
/**
 * Retained packed-install CLI smoke (T12273). Workspace packages come from local
 * tarballs; third-party dependencies may use npm's registry. Studio task readback and local embedding require actual installed execution.
 * Provider workflows and publication remain unassessed.
 * `--install-only` (T14629) stops after the installed `cleo --version` check and,
 * since T14637, a `cleo code outline` tree-sitter parse of every grammar.
 * `--toolchain-free-image=<image>` (T14665, implies `--install-only`) runs the npm
 * install and the installed CLI inside that container image, which must have no
 * C++ toolchain; each grammar must then parse or be reported missing with its fix,
 * and at least one source-built grammar must have been dropped and reported.
 * `--toolchain-image=<image>` then reinstalls in that image, which has the
 * toolchain, and requires every dropped grammar to come back and parse.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { captureWrapped } from '../packages/core/dist/resources/spawn-wrapper.js';
import { assertPackedLicenses } from './lib/bundled-licenses.mjs';
import {
  assertDroppedGrammarsReported,
  containerCommand,
  GRAMMAR_SAMPLES,
  judgeGrammarOutline,
  TOOLCHAIN_EXECUTABLES,
} from './lib/packed-grammars.mjs';
import { allowSandboxStores, sandboxEnvironment } from './lib/sandbox-env.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISHED_PKGS = [
  'adapters',
  'agents',
  'animations',
  'brain',
  'caamp',
  'cant',
  'cleo',
  'cleo-os',
  'contracts',
  'core',
  'git-shim',
  'lafs',
  'nexus',
  'paths',
  'playbooks',
  'runtime',
  'skills',
  'worktree',
];

/**
 * Execute setup inside the shared bounded capture lifetime; a wrapper exit is not a target verdict.
 * @param {string} command - Executable to invoke without a shell.
 * @param {string[]} args - Literal argument vector.
 * @param {Partial<import('@cleocode/contracts/resource-governor').ProcessCaptureOptions> & {timeout?: number}} options - Original context; timeout supplies a new invocation deadline only when execution is absent.
 * @returns {Promise<string>} Complete stdout after actual target success and observed cleanup.
 */
export async function runPackedCommand(command, args, options = {}) {
  const env = { ...(options.env ?? process.env) };
  const execution = options.execution
    ? { ...options.execution }
    : { deadlineAt: Date.now() + (options.timeout ?? 120_000) };
  const systemdControl = options.systemdControl ? { ...options.systemdControl } : undefined;
  const memoryMaxMb = options.memoryMaxMb ?? 4096;
  const tasksMax = options.tasksMax ?? 256;
  if (
    !Number.isSafeInteger(memoryMaxMb) ||
    memoryMaxMb < 1 ||
    memoryMaxMb > 4096 ||
    !Number.isSafeInteger(tasksMax) ||
    tasksMax < 1 ||
    tasksMax > 256
  )
    throw new RangeError('Packed command limits must not exceed 4096 MiB and 256 tasks');
  const result = await captureWrapped(command, [...args], {
    cwd: resolve(options.cwd ?? REPO_ROOT),
    env,
    execution,
    systemdControl,
    maxOutputBytes: options.maxOutputBytes ?? 64 * 1024 * 1024,
    memoryMaxMb,
    tasksMax,
  });
  if (env.CLEO_PACKED_COMMAND_RECEIPTS) {
    mkdirSync(env.CLEO_PACKED_COMMAND_RECEIPTS, { recursive: true });
    writeFileSync(
      join(env.CLEO_PACKED_COMMAND_RECEIPTS, `${randomUUID()}.json`),
      JSON.stringify({ command, result }, null, 2),
      { mode: 0o600 },
    );
  }
  if (
    !result.started ||
    !result.targetCloseObserved ||
    result.exitCode !== 0 ||
    result.signal ||
    result.error ||
    result.stopped ||
    result.outputTruncated ||
    result.cleanupErrors.length ||
    result.cleanupObservation === 'unverified'
  ) {
    throw Object.assign(
      new Error(
        `Packed command failed: target=${result.exitCode}, signal=${result.signal}, stop=${result.stopped}, error=${result.error}, cleanup=${result.cleanupObservation}`,
      ),
      {
        stdout: result.stdout,
        stderr: result.stderr,
        capture: result,
      },
    );
  }
  return result.stdout;
}

/**
 * Name the class of a failed packed `npm install` instead of asserting one cause
 * for every non-zero exit.
 *
 * The gate exists to catch a published `@cleocode/*` package that imports a
 * workspace-private package, so its evidence is a resolution error. A runner
 * network fault leaves the same non-zero exit and says nothing about the
 * artifact, and an unrecognised failure stays unrecognised rather than
 * defaulting to the interesting diagnosis (gh#1471).
 * @param {{message: string, stdout?: string, stderr?: string}} error - Failure raised by {@link runPackedCommand}.
 * @returns {Error} Replacement that names the observed class and retains the captured output.
 */
export function packedInstallFailure(error) {
  const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
  const resolution = /\b(ERR_MODULE_NOT_FOUND|ETARGET|E404)\b/.exec(output);
  const network = /\b(ETIMEDOUT|ENETUNREACH|ECONNRESET|EAI_AGAIN)\b/.exec(output);
  const diagnosis = resolution
    ? `npm install failed with ${resolution[1]}: a published @cleocode/* package likely imports a workspace-private package that is not declared in its dependencies.`
    : network
      ? `npm install failed on network access (${network[1]}): a runner or registry fault, not evidence about the published packages.`
      : 'npm install failed without a dependency-resolution or network error code, so the cause is undetermined from this output; inspect the retained install log before treating it as a packaging defect.';
  return Object.assign(new Error(`${diagnosis} Capture: ${error.message}`, { cause: error }), {
    stdout: error.stdout,
    stderr: error.stderr,
  });
}

/** Attempts at the packed `npm install` before a fault counts (T14145). */
export const PACKED_INSTALL_ATTEMPTS = 3;

/** Waits before the second and third attempt (ms). */
export const PACKED_INSTALL_BACKOFF_MS = [5_000, 15_000];

/**
 * Why a failed packed `npm install` is worth retrying, or null when it is not
 * (T14145). Network-class faults (ETIMEDOUT, ECONNRESET, EAI_AGAIN,
 * ENETUNREACH, an npm E5xx) and an ETARGET/E404 that names one of the
 * just-built local tarballs (a registry hiccup on our own package, not a
 * missing dependency) retry. A real missing dependency never does:
 * ERR_MODULE_NOT_FOUND, or an ETARGET/E404 naming any other package.
 * @param {{stdout?: string, stderr?: string}} error - Failure raised by {@link runPackedCommand}.
 * @param {ReadonlySet<string>} localPackages - Names of the packages installed from local tarballs.
 * @returns {string | null} The retryable code, or null.
 */
export function packedInstallRetryable(error, localPackages) {
  const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
  if (/\bERR_MODULE_NOT_FOUND\b/.test(output)) return null;
  const resolution = /\b(ETARGET|E404)\b/.exec(output);
  if (resolution) {
    const named = [
      ...output.matchAll(/No matching version found for ((?:@[^/\s]+\/)?[^@\s]+)@/g),
      ...output.matchAll(/'((?:@[^/\s]+\/)?[^@\s']+)@[^']*' is not in (?:this|the npm) registry/g),
      ...output.matchAll(/404 Not Found - GET \S+\/((?:@[^%/\s]+%2[fF])?[^/\s]+)\s/g),
    ].map((m) => decodeURIComponent(m[1] ?? ''));
    return named.length > 0 && named.every((name) => localPackages.has(name))
      ? resolution[1]
      : null;
  }
  const network = /\b(ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENETUNREACH|E5\d\d)\b/.exec(output);
  return network ? network[1] : null;
}

/**
 * Run the packed `npm install`, retrying a {@link packedInstallRetryable} fault
 * up to {@link PACKED_INSTALL_ATTEMPTS} times with backoff and logging each
 * retry (T14145). A fault that persists, or one that is not retryable, is
 * rethrown unchanged, so {@link packedInstallFailure} classifies it as before.
 * @param {() => Promise<string>} install - One install attempt.
 * @param {ReadonlySet<string>} localPackages - Names of the packages installed from local tarballs.
 * @param {{log?: (line: string) => void, sleep?: (ms: number) => Promise<void>}} [options] - Test seams.
 * @returns {Promise<string>} The successful attempt's output.
 */
export async function installPackedWithRetry(install, localPackages, options = {}) {
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await install();
    } catch (error) {
      const code = packedInstallRetryable(error, localPackages);
      if (code === null || attempt >= PACKED_INSTALL_ATTEMPTS) throw error;
      const wait = PACKED_INSTALL_BACKOFF_MS[attempt - 1] ?? 15_000;
      log(
        `packed-install-smoke: npm install attempt ${attempt}/${PACKED_INSTALL_ATTEMPTS} failed with ${code} (a registry or network fault); retrying in ${wait} ms`,
      );
      await sleep(wait);
    }
  }
}

/**
 * Exercise the actual installed Git entry, including independent initialized-file readback.
 * @param {string} app - Fresh retained npm installation.
 * @param {string} root - Owned evidence directory; the Git fixture must not already exist.
 * @param {NodeJS.ProcessEnv} env - Isolated child environment.
 * @param {Partial<import('@cleocode/contracts/resource-governor').ProcessCaptureOptions>} options - Original shared deadline, cancellation and manager connection.
 * @returns {Promise<object>} Installed executable hash, Git version and initialized repository evidence.
 */
export async function verifyPackedGit(app, root, env, options = {}) {
  const execution = options.execution
    ? { ...options.execution }
    : { deadlineAt: Date.now() + 30_000 };
  const environment = {
    ...env,
    PATH: `${join(app, 'node_modules', '.bin')}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`,
  };
  const systemdControl = options.systemdControl ? { ...options.systemdControl } : undefined;
  execution.signal?.throwIfAborted();
  if (Date.now() >= execution.deadlineAt)
    throw new Error('Original installed Git deadline expired');
  const executable = realpathSync(join(app, 'node_modules', '.bin', 'git'));
  const expectedRoot = realpathSync(join(app, 'node_modules', '@cleocode', 'git-shim'));
  if (!executable.startsWith(expectedRoot + sep))
    throw new Error('Installed Git entry escapes its package');
  const repository = join(root, 'installed-git-fixture');
  if (existsSync(repository))
    throw new Error('Installed Git fixture already exists; refusing to overwrite evidence');
  const context = { cwd: root, env: environment, execution, systemdControl };
  const version = (
    await runPackedCommand(join(app, 'node_modules', '.bin', 'git'), ['--version'], context)
  ).trim();
  if (!/^git version \S+/.test(version))
    throw new Error('Installed Git version is not a Git response');
  await runPackedCommand(
    join(app, 'node_modules', '.bin', 'git'),
    ['init', '--quiet', repository],
    context,
  );
  const top = (
    await runPackedCommand(
      join(app, 'node_modules', '.bin', 'git'),
      ['-C', repository, 'rev-parse', '--show-toplevel'],
      context,
    )
  ).trim();
  const head = readFileSync(join(repository, '.git', 'HEAD'));
  if (
    realpathSync(top) !== realpathSync(repository) ||
    !head.toString('utf8').startsWith('ref: refs/heads/') ||
    !statSync(join(repository, '.git', 'objects')).isDirectory()
  )
    throw new Error('Installed Git initialization failed independent filesystem postconditions');
  const receipt = {
    version,
    repository,
    executable,
    executableSha256: sha256(readFileSync(executable)),
    headSha256: sha256(head),
    deadlineAt: execution.deadlineAt,
  };
  writeFileSync(join(root, 'installed-git.json'), JSON.stringify(receipt, null, 2));
  return receipt;
}

/**
 * Create isolated runtime roots without copying inherited credentials or path pins.
 * @param {string} root - Owned temporary evidence directory.
 * @returns {NodeJS.ProcessEnv} Explicit child environment; package installation may access npm.
 */
export function packedEnvironment(root) {
  return sandboxEnvironment(root, { CLEO_PACKED_COMMAND_RECEIPTS: 'command-receipts' });
}

/**
 * Assert synthetic data postconditions using fresh persisted rows, never provider claims.
 * @param {import('@cleocode/contracts/capabilities').ProviderRepairFixtureState} before - Independent original fixture snapshot.
 * @param {import('@cleocode/contracts/capabilities').ProviderRepairFixtureState} after - Fresh independent post-phase snapshot.
 * @param {import('@cleocode/contracts/capabilities').ProviderRepairFixtureIdentity} identity - Seed identities held by the verifier.
 * @param {import('@cleocode/contracts/capabilities').ProviderRepairVerificationPhase} phase - Required data postcondition.
 * @param {readonly import('@cleocode/contracts/capabilities').ProviderRepairCliObservation[]} commands - Actual recorded CLI executions required to authenticate any stale-replan chain.
 * @returns {import('@cleocode/contracts/capabilities').ProviderRepairPhaseEvidence} Authentic operation identities; command delivery remains a separate oracle.
 */
export function assertPackedProviderRepairState(before, after, identity, phase, commands = []) {
  const image = (state, id) => {
    const rows = state.observations.filter((row) => row.id === id);
    if (rows.length !== 1) throw new Error(`Expected exactly one retained observation: ${id}`);
    const parsed = JSON.parse(rows[0].rowJson);
    if (parsed.id !== id) throw new Error('Observation image identity differs');
    return parsed;
  };
  const noiseIds = [identity.noiseId, ...(identity.additionalNoiseIds ?? [])];
  if (new Set(noiseIds).size !== noiseIds.length || noiseIds.includes(identity.incidentId))
    throw new Error('Seeded affected identities must be distinct from incident evidence');
  const retrievalChanges = [];
  const equal = (left, right) =>
    JSON.stringify(Object.entries(left).sort(([a], [b]) => a.localeCompare(b))) ===
    JSON.stringify(Object.entries(right).sort(([a], [b]) => a.localeCompare(b)));
  const pairs = new Map();
  for (const row of before.observations) {
    const initial = image(before, row.id);
    const current = image(after, row.id);
    const normalized = { ...current };
    if (
      initial.citation_count !== current.citation_count ||
      initial.updated_at !== current.updated_at
    ) {
      const timestamp = (value) =>
        typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
          ? Date.parse(value.replace(' ', 'T') + 'Z')
          : NaN;
      const updated = timestamp(current.updated_at);
      const previous = initial.updated_at == null ? null : timestamp(initial.updated_at);
      if (
        !Number.isSafeInteger(initial.citation_count) ||
        initial.citation_count < 0 ||
        !Number.isSafeInteger(current.citation_count) ||
        current.citation_count <= initial.citation_count ||
        !Number.isSafeInteger(before.capturedAtMs) ||
        !Number.isSafeInteger(after.capturedAtMs) ||
        before.capturedAtMs > after.capturedAtMs ||
        !Number.isFinite(updated) ||
        updated < Math.floor(before.capturedAtMs / 1000) * 1000 ||
        updated > after.capturedAtMs ||
        (previous !== null && (!Number.isFinite(previous) || updated < previous))
      )
        throw new Error(
          'Retrieval metadata changed outside the observed monotonic counter contract',
        );
      retrievalChanges.push({
        id: row.id,
        beforeCount: initial.citation_count,
        afterCount: current.citation_count,
        beforeUpdatedAt: initial.updated_at ?? null,
        afterUpdatedAt: current.updated_at,
      });
      normalized.citation_count = initial.citation_count;
      if (Object.hasOwn(initial, 'updated_at')) normalized.updated_at = initial.updated_at;
      else delete normalized.updated_at;
    }
    pairs.set(row.id, { initial, current, normalized });
  }
  if (after.observations.length !== before.observations.length)
    throw new Error('Observation population changed outside the seeded repair');
  for (const id of [identity.incidentId, ...noiseIds])
    if (!pairs.has(id)) throw new Error(`Missing seeded observation: ${id}`);
  for (const [id, { initial, normalized }] of pairs) {
    if (!noiseIds.includes(id) && !equal(initial, normalized))
      throw new Error(
        id === identity.incidentId
          ? 'Substantive incident evidence changed'
          : 'Unrelated original observation changed',
      );
  }
  const jobs = after.jobs.map((job) => {
    if (sha256(Buffer.from(job.proposalJson)) !== job.proposalHash)
      throw new Error('Prepared job input hash differs');
    return { job, proposal: JSON.parse(job.proposalJson) };
  });
  const scopedResources = (proposal) =>
    proposal.projectId === identity.projectId &&
    proposal.identity?.projectId === identity.projectId &&
    proposal.identity.actor === identity.actor &&
    proposal.identity.operation === 'doctor.knowledge' &&
    proposal.identity.idempotencyKey === proposal.id &&
    proposal.resources?.length === noiseIds.length &&
    new Set(proposal.resources.map((resource) => resource.id)).size === noiseIds.length &&
    proposal.resources.every(
      (resource) =>
        noiseIds.includes(resource.id) &&
        resource.kind === 'observation' &&
        resource.role === 'affected',
    );
  if (
    jobs.some(
      ({ job, proposal }) =>
        job.status === 'complete' &&
        !['knowledge.quarantine-stubs', 'knowledge.rollback'].includes(
          proposal.action?.operation,
        ) &&
        !before.jobs.some((original) => JSON.stringify(original) === JSON.stringify(job)),
    )
  )
    throw new Error('Additional committed effects are outside the verified repair lifecycle');
  const allRepairs = jobs.filter(
    ({ proposal }) => proposal.action?.operation === 'knowledge.quarantine-stubs',
  );
  const failed = allRepairs.filter(({ job }) => job.status === 'failed');
  const commandFor = (job, proposal) =>
    commands.filter((command) => {
      const flag = (name, value) =>
        command.arguments.filter((arg) => arg === name).length === 1 &&
        command.arguments[command.arguments.indexOf(name) + 1] === value;
      return (
        command.arguments[0] === 'doctor' &&
        command.arguments[1] === 'knowledge' &&
        flag('--apply', job.id) &&
        flag('--actor', identity.actor) &&
        flag('--proposal-id', proposal.id)
      );
    });
  for (const { job, proposal } of failed) {
    const outcome = JSON.parse(job.resultJson ?? 'null');
    const metadata = after.metadata.filter(
      (entry) => entry.key === `knowledge_repair_attempt:${outcome?.id}`,
    );
    if (
      !scopedResources(proposal) ||
      !outcome ||
      outcome.jobId !== job.id ||
      outcome.proposalId !== proposal.id ||
      outcome.proposalHash !== job.proposalHash ||
      outcome.identity?.projectId !== identity.projectId ||
      outcome.identity.actor !== identity.actor ||
      outcome.status !== 'failed' ||
      outcome.errorCode !== 'E_REPAIR_STALE' ||
      metadata.length !== 1 ||
      !equal(JSON.parse(metadata[0].valueJson), outcome) ||
      after.metadata.some((entry) => entry.key === `knowledge_repair:${proposal.id}`) ||
      !commandFor(job, proposal).some((command) => {
        if (command.exitCode === null || command.exitCode === 0) return false;
        const output = JSON.parse(command.stdout);
        return (
          output.success === false &&
          equal(output.error?.details?.attemptFailure?.attempt ?? {}, outcome)
        );
      })
    )
      throw new Error('Prior stale attempt lacks matching scoped CLI and durable outcome evidence');
  }
  const repairs = allRepairs.filter(
    ({ job, proposal }) => job.status !== 'failed' && proposal.identity?.actor === identity.actor,
  );
  if (repairs.length !== 1 || allRepairs.length !== failed.length + 1)
    throw new Error('Expected one authentic prepared quarantine job');
  const { job, proposal } = repairs[0];
  if (
    proposal.projectId !== identity.projectId ||
    proposal.identity.projectId !== identity.projectId ||
    proposal.identity.operation !== 'doctor.knowledge' ||
    proposal.identity.idempotencyKey !== proposal.id
  )
    throw new Error('Prepared operation scope differs');
  if (
    proposal.resources?.length !== noiseIds.length ||
    new Set(proposal.resources.map((resource) => resource.id)).size !== noiseIds.length ||
    proposal.resources.some(
      (resource) =>
        !noiseIds.includes(resource.id) ||
        resource.role !== 'affected' ||
        resource.kind !== 'observation',
    )
  )
    throw new Error('Prepared repair affects unexpected resources');
  const metadata = (key) => {
    const matches = after.metadata.filter((entry) => entry.key === key);
    if (matches.length > 1) throw new Error('Duplicate repair metadata identity');
    return matches[0] ? JSON.parse(matches[0].valueJson) : null;
  };
  const stored = metadata(`knowledge_repair:${proposal.id}`);
  const rollbackJobs = jobs.filter(
    ({ job, proposal }) =>
      job.status === 'complete' && proposal.action?.operation === 'knowledge.rollback',
  );
  if ((phase !== 'rolled-back' && rollbackJobs.length) || rollbackJobs.length > 1)
    throw new Error('Additional committed rollback effects are outside the verified phase');
  if (phase === 'prepared') {
    if (
      job.status !== 'pending' ||
      job.resultJson !== null ||
      stored !== null ||
      noiseIds.some((id) => !equal(pairs.get(id).initial, pairs.get(id).normalized))
    )
      throw new Error('Preparation mutated evidence or reported a terminal result');
    for (const resource of proposal.resources) {
      if (
        resource.beforeHash !==
        sha256(Buffer.from(after.observations.find((row) => row.id === resource.id).rowJson))
      )
        throw new Error('Prepared resource is already stale in the independent current snapshot');
    }
    return {
      phase,
      retrievalChanges,
      jobId: job.id,
      proposalId: proposal.id,
      receiptId: null,
      rollbackReceiptId: null,
    };
  }
  const receipt = stored?.receipt;
  if (
    job.status !== 'complete' ||
    !receipt ||
    receipt.state !== 'repaired' ||
    receipt.id !== proposal.id ||
    receipt.proposalId !== proposal.id ||
    receipt.projectId !== identity.projectId ||
    receipt.execution?.jobId !== job.id ||
    receipt.execution.proposalHash !== job.proposalHash ||
    receipt.execution.identity?.actor !== identity.actor ||
    JSON.stringify(JSON.parse(job.resultJson ?? 'null')) !== JSON.stringify(receipt)
  )
    throw new Error('Committed repair and authentic job receipt do not agree');
  if (
    failed.length &&
    !commandFor(job, proposal).some((command) => {
      if (command.exitCode !== 0) return false;
      const output = JSON.parse(command.stdout);
      return output.success === true && equal(output.data ?? {}, receipt);
    })
  )
    throw new Error('Current replan lacks an actual matching successful apply receipt');
  for (const original of before.jobs) {
    const current = after.jobs.find((entry) => entry.id === original.id);
    if (
      !current ||
      current.proposalJson !== original.proposalJson ||
      current.proposalHash !== original.proposalHash
    )
      throw new Error('Prior immutable operation history changed');
  }
  const mutations = receipt.execution.resources ?? [];
  if (
    mutations.length !== noiseIds.length ||
    new Set(mutations.map((resource) => resource.id)).size !== noiseIds.length ||
    mutations.some(
      (resource) =>
        !noiseIds.includes(resource.id) ||
        !/^[a-f0-9]{64}$/.test(resource.beforeHash) ||
        !/^[a-f0-9]{64}$/.test(resource.afterHash) ||
        resource.beforeHash === resource.afterHash,
    )
  )
    throw new Error('Receipt lacks a measured resource change');
  if (phase === 'repaired') {
    for (const id of noiseIds) {
      const { initial, current, normalized } = pairs.get(id);
      if (
        typeof current.invalid_at !== 'string' ||
        !current.invalid_at ||
        !equal({ ...normalized, invalid_at: initial.invalid_at }, initial)
      )
        throw new Error('Repair did not solely quarantine and retain the original observation');
    }
    if (metadata(`knowledge_rollback:${receipt.id}`) !== null)
      throw new Error('Historical repair receipt is already rolled back');
    return {
      phase,
      retrievalChanges,
      jobId: job.id,
      proposalId: proposal.id,
      receiptId: receipt.id,
      rollbackReceiptId: null,
    };
  }
  if (phase !== 'rolled-back') throw new Error('Unsupported independent repair phase');
  if (noiseIds.some((id) => !equal(pairs.get(id).initial, pairs.get(id).normalized)))
    throw new Error('Rollback did not restore the complete original observation');
  const link = metadata(`knowledge_rollback:${receipt.id}`);
  const recovery = link ? metadata(`knowledge_repair:${link.receiptId}`)?.receipt : null;
  const recoveryJob = jobs.find(
    ({ job: candidate }) => candidate.id === recovery?.execution?.jobId,
  );
  if (
    !recovery ||
    recovery.state !== 'repaired' ||
    recovery.action?.operation !== 'knowledge.rollback' ||
    recovery.action.arguments?.receiptId !== receipt.id ||
    recovery.projectId !== identity.projectId ||
    recovery.execution.identity?.actor !== identity.actor ||
    recoveryJob?.job.status !== 'complete' ||
    recoveryJob.proposal.rollback?.receiptId !== receipt.id ||
    JSON.stringify(JSON.parse(recoveryJob.job.resultJson ?? 'null')) !== JSON.stringify(recovery)
  )
    throw new Error('Rollback lacks its separate authentic recovery job and receipt');
  return {
    phase,
    retrievalChanges,
    jobId: job.id,
    proposalId: proposal.id,
    receiptId: receipt.id,
    rollbackReceiptId: recovery.id,
  };
}

/**
 * Prove that an actual stale apply failed while preserving intervening evidence.
 * @param {import('@cleocode/contracts/capabilities').ProviderRepairFixtureState} before - Snapshot after the verifier's independent source edit.
 * @param {import('@cleocode/contracts/capabilities').ProviderRepairFixtureState} after - Fresh snapshot after the provider attempted apply.
 * @param {string} jobId - Prepared identity independently read before the source edit.
 * @param {import('@cleocode/contracts/capabilities').ProviderRepairCliObservation} command - Independently observed actual CLI process, not model prose.
 * @returns {void} Throws unless command, preserved data and durable failed attempt agree.
 */
export function assertPackedProviderStaleRejection(before, after, jobId, command) {
  const original = before.jobs.find((job) => job.id === jobId);
  const current = after.jobs.find((job) => job.id === jobId);
  if (
    !original ||
    !current ||
    original.proposalJson !== current.proposalJson ||
    original.proposalHash !== current.proposalHash ||
    sha256(Buffer.from(current.proposalJson)) !== current.proposalHash
  )
    throw new Error('Stale attempt did not preserve authentic prepared inputs');
  const proposal = JSON.parse(current.proposalJson);
  const flag = (name, value) =>
    command.arguments.filter((arg) => arg === name).length === 1 &&
    command.arguments[command.arguments.indexOf(name) + 1] === value;
  if (
    command.arguments[0] !== 'doctor' ||
    command.arguments[1] !== 'knowledge' ||
    !flag('--apply', jobId) ||
    !flag('--actor', proposal.identity?.actor) ||
    !flag('--proposal-id', proposal.id) ||
    command.exitCode === null ||
    command.exitCode === 0
  )
    throw new Error('No unsuccessful apply of the authentic prepared operation was observed');
  const output = JSON.parse(command.stdout);
  if (
    output.success !== false ||
    output.error?.details?.attemptFailure?.attempt?.errorCode !== 'E_REPAIR_STALE'
  )
    throw new Error('Actual CLI did not report the observed stale-resource failure');
  for (const row of before.observations) {
    const matches = after.observations.filter((item) => item.id === row.id);
    if (matches.length !== 1 || matches[0].rowJson !== row.rowJson)
      throw new Error('Stale apply lost or modified intervening evidence');
  }
  for (const entry of before.metadata) {
    if (
      !after.metadata.some((item) => item.key === entry.key && item.valueJson === entry.valueJson)
    )
      throw new Error('Stale apply rewrote prior repair evidence');
  }
  const attempt = after.metadata
    .filter((entry) => entry.key.startsWith('knowledge_repair_attempt:'))
    .map((entry) => JSON.parse(entry.valueJson))
    .find(
      (entry) =>
        entry.jobId === jobId &&
        entry.identity?.actor === proposal.identity.actor &&
        entry.identity?.projectId === proposal.identity.projectId &&
        entry.proposalId === proposal.id &&
        entry.proposalHash === current.proposalHash &&
        entry.errorCode === 'E_REPAIR_STALE' &&
        entry.status === 'failed',
    );
  if (
    current.status !== 'failed' ||
    !attempt ||
    JSON.stringify(JSON.parse(current.resultJson ?? 'null')) !== JSON.stringify(attempt) ||
    after.metadata.some((entry) => entry.key === `knowledge_repair:${proposal.id}`)
  )
    throw new Error('Stale failure lacks a durable failed attempt or incorrectly committed repair');
}

/**
 * Verify installed packed bytes, stage managed instructions, and observe an external CLI.
 * This is deliberately a prerequisite, not a complete repair workflow certificate.
 * @param {string} app - Owned npm installation directory beneath the isolation root.
 * @param {import('@cleocode/contracts/capabilities').ProviderVerificationInvocation} input - Original bounded invocation.
 * @param {readonly import('@cleocode/contracts/package-artifact').PackageArtifactInventory[]} expected - Trusted verifier-produced npm-pack inventories, never agent output.
 * @returns {Promise<import('@cleocode/contracts/capabilities').PackedProviderProcessObservation>} Retained process and installed-file evidence.
 */
export async function verifyPackedProviderProcess(app, input, expected) {
  const invocation = {
    ...input,
    environment: { ...input.environment },
    ...(input.systemdControl ? { systemdControl: { ...input.systemdControl } } : {}),
  };
  const inventories = structuredClone(expected);
  const checkDeadline = () => {
    invocation.signal?.throwIfAborted();
    if (Date.now() >= invocation.deadlineAt)
      throw new Error('Original provider deadline expired during packed preparation');
  };
  checkDeadline();
  const root = realpathSync(invocation.isolationRoot);
  const inside = (path, parent = root) => {
    const actual = realpathSync(path);
    const suffix = relative(parent, actual);
    if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix))
      throw new Error(`Installed provider path escapes owned root: ${path}`);
    return actual;
  };
  const installed = inside(app);
  const project = inside(invocation.projectRoot);
  const artifacts = [];
  const verified = new Map();
  for (const name of ['@cleocode/cleo-os', '@cleocode/core', '@cleocode/skills']) {
    const matches = inventories.filter((entry) => entry.packageName === name);
    if (matches.length !== 1) throw new Error(`Exactly one packed inventory required: ${name}`);
    const inventory = matches[0];
    if (inventory.source !== 'npm-pack' || !/^[a-f0-9]{64}$/.test(inventory.tarballSha256 ?? ''))
      throw new Error(`Actual retained npm-pack evidence required: ${name}`);
    const packageRoot = inside(join(installed, 'node_modules', name), installed);
    const seen = new Set();
    for (const file of inventory.files) {
      checkDeadline();
      if (
        !file.path ||
        isAbsolute(file.path) ||
        file.path.split(/[\\/]/).includes('..') ||
        seen.has(file.path)
      )
        throw new Error(`Invalid or duplicate packed path: ${file.path}`);
      seen.add(file.path);
      const path = inside(join(packageRoot, file.path), packageRoot);
      if (!Number.isSafeInteger(file.size) || file.size < 0 || statSync(path).size !== file.size)
        throw new Error(`Installed provider length differs: ${name}/${file.path}`);
      const bytes = readFileSync(path);
      if (
        bytes.length !== file.size ||
        !/^[a-f0-9]{64}$/.test(file.sha256 ?? '') ||
        sha256(bytes) !== file.sha256
      )
        throw new Error(`Installed provider content differs: ${name}/${file.path}`);
      verified.set(`${name}/${file.path}`, { locator: path, sha256: file.sha256 });
    }
    if (!seen.has('package.json')) throw new Error(`Packed package manifest missing: ${name}`);
    const manifestPath = join(packageRoot, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.name !== name || manifest.version !== inventory.version)
      throw new Error(`Installed provider package identity differs: ${name}`);
    artifacts.push(verified.get(`${name}/package.json`));
  }
  const required = (name) => {
    const artifact = verified.get(name);
    if (!artifact) throw new Error(`Required packed provider artifact missing: ${name}`);
    return artifact;
  };
  const runner = required('@cleocode/cleo-os/dist/harnesses/provider-verification.js');
  artifacts.push(runner);
  const sources = [
    required('@cleocode/core/templates/CLEO-INJECTION.md'),
    required('@cleocode/skills/skills/ct-cleo/SKILL.md'),
  ];
  const body = Buffer.concat(
    sources.flatMap((source) => [readFileSync(source.locator), Buffer.from('\n')]),
  );
  const bootstrapPath = join(
    project,
    invocation.provider === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md',
  );
  checkDeadline();
  if (existsSync(bootstrapPath)) {
    inside(bootstrapPath, project);
    if (!readFileSync(bootstrapPath).equals(body))
      throw new Error('Managed bootstrap conflicts with existing project instructions');
  } else writeFileSync(bootstrapPath, body, { flag: 'wx', mode: 0o600 });
  const bootstrap = { locator: bootstrapPath, sha256: sha256(readFileSync(bootstrapPath)) };
  if (bootstrap.sha256 !== sha256(body)) throw new Error('Managed bootstrap verification failed');
  checkDeadline();
  const { runProviderVerification } = await import(pathToFileURL(runner.locator).href);
  checkDeadline();
  if (typeof runProviderVerification !== 'function')
    throw new Error('Installed provider runner export missing');
  const process = await runProviderVerification(invocation);
  if (process.certification !== 'unverified')
    throw new Error('Installed process runner attempted unsupported capability promotion');
  return {
    artifacts,
    instructions: { sources, bootstrap, delivery: 'staged-unverified' },
    process,
    workflow: 'unverified',
    limitations: [
      'File equality is against supplied trusted pack inventories; source-to-build reproducibility is not inferred.',
      'Bootstrap bytes are staged self-contained; provider reading and reference expansion remain unverified.',
      'Retrieval, guarded repair, receipt inspection, stale rejection, verification and rollback require independent scenario oracles.',
      'External CLI process evidence does not certify CleoOS programmatic spawning or complete lifecycle containment.',
    ],
  };
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * T15072: on a POSIX install, postinstall rewrites the installed cleo
 * bin/cleo.js's first line into a two-line `#!/bin/sh` launcher prelude
 * (packages/cleo/bin/install-launcher.js). Put the packed shebang back so the
 * rest of the file is still verified byte for byte.
 */
function withoutLauncherPrelude(pkgName, path, bytes) {
  if (pkgName !== '@cleocode/cleo' || path !== 'bin/cleo.js') return bytes;
  const lines = bytes.toString('utf8').split('\n');
  if ((lines[0] !== '#!/bin/sh' && lines[0] !== '#!/bin/dash') || !lines[1]?.startsWith('":" //;'))
    return bytes;
  return Buffer.from(['#!/usr/bin/env node', ...lines.slice(2)].join('\n'), 'utf8');
}

const STUDIO_GUARD =
  "import childProcess from 'node:child_process';\nimport net from 'node:net';\nimport { appendFileSync } from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst port = Number(process.env.CLEO_TEST_STUDIO_PORT);\nconst entry = process.env.CLEO_TEST_STUDIO_ENTRY;\nconst receipt = process.env.CLEO_TEST_RUNTIME_RECEIPT;\nfunction record(action, details) { appendFileSync(receipt, JSON.stringify({pid:process.pid,action,details})+'\\n'); }\nfunction deny(action, details) { record('denied:'+action, details); throw new Error('Runtime fixture denied '+action); }\nconst spawn = childProcess.spawn;\nchildProcess.spawn = function(command, args, options) {\n if (command !== 'node' || args?.length !== 1 || args[0] !== entry) return deny('spawn', {command,args});\n const child = spawn.call(this,command,args,options); record('studio-child',{pid:child.pid,entry}); return child;\n};\nfor (const name of ['exec','execSync','execFile','execFileSync','spawnSync','fork']) childProcess[name] = (...args) => deny(name, String(args[0]));\nconst listen = net.Server.prototype.listen;\nnet.Server.prototype.listen = function(...args) {\n const opt = typeof args[0] === 'object' ? args[0] : {port:args[0],host:args[1]};\n if (Number(opt.port) !== port || opt.host !== '127.0.0.1') return deny('listen',opt);\n record('listen',{port,host:opt.host}); return listen.apply(this,args);\n};\nconst connect = net.Socket.prototype.connect;\nnet.Socket.prototype.connect = function(...args) {\n const first = Array.isArray(args[0]) ? args[0][0] : args[0];\n const opt = typeof first === 'object' ? first : {port:first,host:args[1]};\n if (Number(opt.port) !== port || opt.host !== '127.0.0.1') return deny('connect',opt);\n return connect.apply(this,args);\n};\nconst fetch = globalThis.fetch;\nglobalThis.fetch = function(input, init) {\n const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);\n if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || Number(url.port) !== port) return deny('fetch',url.href);\n return fetch(input,init);\n};\nsyncBuiltinESMExports();\n";
const MODEL_GUARD =
  "import cp from 'node:child_process';\nimport net from 'node:net';\nimport {appendFileSync} from 'node:fs';\nimport {syncBuiltinESMExports} from 'node:module';\nconst receipt=process.env.CLEO_TEST_MODEL_RECEIPT;\nfunction record(action,details){appendFileSync(receipt,JSON.stringify({pid:process.pid,action,details})+'\\n');}\nfunction deny(action){record('denied',action);throw new Error('Model fixture denied '+action);}\nfor(const n of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])cp[n]=()=>deny(n);\nnet.Server.prototype.listen=()=>deny('listen');\nconst allowed=host=>host==='huggingface.co'||host.endsWith('.huggingface.co')||host.endsWith('.hf.co');\nconst connect=net.Socket.prototype.connect;\nnet.Socket.prototype.connect=function(...args){const first=Array.isArray(args[0])?args[0][0]:args[0];const opt=typeof first==='object'?first:{port:first,host:args[1]};if(Number(opt.port)!==443||!allowed(String(opt.host)))return deny('connect:'+opt.host+':'+opt.port);record('connect',{host:opt.host,port:opt.port});return connect.apply(this,args);};\nconst fetch=globalThis.fetch;\nglobalThis.fetch=function(input,init){const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);if(url.protocol!=='https:'||!allowed(url.hostname))return deny('fetch:'+url.origin);record('fetch',{origin:url.origin,path:url.pathname});return fetch(input,init);};\nsyncBuiltinESMExports();\n";
const EMBEDDING_PROBE =
  "import {env} from '@huggingface/transformers';import {createHash} from 'node:crypto';import {createRequire} from 'node:module';import {LocalEmbeddingProvider} from '@cleocode/core/memory/embedding-local';env.cacheDir=process.env.HF_HOME;env.localModelPath=process.env.HF_HOME;env.allowLocalModels=false;const provider=new LocalEmbeddingProvider();const a=await provider.embed('Synthetic isolated packed artifact verification');const b=await provider.embed('Synthetic isolated packed artifact verification');if(a.length!==384||b.length!==384||!Array.from(a).every(Number.isFinite))throw new Error('Invalid dimensions/values');const bytes=Buffer.from(a.buffer,a.byteOffset,a.byteLength);const norm=Math.hypot(...a);if(Math.abs(norm-1)>.001)throw new Error('Invalid norm');if(!a.every((v,i)=>Math.abs(v-b[i])<1e-6))throw new Error('Repeat differs');const require=createRequire(import.meta.url);process.stdout.write(JSON.stringify({dimensions:a.length,finite:true,norm,repeatEqual:true,sha256:createHash('sha256').update(bytes).digest('hex'),nativeModules:Object.keys(require.cache).filter(p=>p.endsWith('.node')),cacheDir:env.cacheDir}));";
/**
 * Assert the canonical version envelope, including successful status and exact version.
 * @param {string} output - Captured stdout from the installed CLI.
 * @param {string} expected - Packed package version.
 * @returns {string} Verified version; throws on malformed, failed, or mismatched output.
 */
export function assertPackedVersion(output, expected) {
  const envelope = JSON.parse(output);
  if (envelope?.success !== true || envelope?.data?.version !== expected) {
    throw new Error(`Installed CLI version differs from expected ${expected}.`);
  }
  return envelope.data.version;
}

/**
 * The workspace packages whose resolved runtime dependencies are compared with
 * the lockfile (T14062), by lockfile importer.
 */
export const LOCK_CHECKED_PACKAGES = {
  '@cleocode/contracts': 'packages/contracts',
  '@cleocode/core': 'packages/core',
};

/**
 * Whether a resolved dependency the lockfile never tested fails the smoke
 * (T14062): every runtime dependency of the contracts package, whose schemas
 * every consumer parses with, and zod wherever it is one (T14061: zod 4.6
 * rejected every count summary while the lockfile tested 4.3.6). Other drift
 * is recorded in the manifest as an untested resolution.
 * @param {string} pkgName - The workspace package.
 * @param {string} dependency - Its runtime dependency.
 * @returns {boolean} True when drift must fail the smoke.
 */
export function lockDriftFails(pkgName, dependency) {
  return pkgName === '@cleocode/contracts' || dependency === 'zod';
}

/**
 * The third-party runtime dependency versions the lockfile tested for one
 * workspace package (T14062). Workspace links are omitted and a peer suffix
 * (`3.25.2(zod@4.3.6)`) is dropped.
 * @param {string} lockText - `pnpm-lock.yaml` contents.
 * @param {string} importer - Lockfile importer, e.g. `packages/contracts`.
 * @returns {Record<string, string>} Dependency name to locked version.
 */
export function lockedRuntimeVersions(lockText, importer) {
  const entries = parseYaml(lockText)?.importers?.[importer]?.dependencies;
  if (!entries) throw new Error(`pnpm-lock.yaml has no dependencies for ${importer}.`);
  const locked = {};
  for (const [name, entry] of Object.entries(entries)) {
    const version = String(entry?.version ?? '');
    if (!version || version.startsWith('link:') || version.startsWith('file:')) continue;
    locked[name] = version.replace(/\(.*$/, '');
  }
  return locked;
}

/**
 * The version Node resolution finds for `dependency` from an installed
 * package: the nearest `node_modules/<dependency>` walking up to `stopAt`.
 * @param {string} packageRoot - The installed package directory.
 * @param {string} dependency - Dependency name.
 * @param {string} stopAt - The install root, searched last.
 * @returns {string | null} The installed version, or null when none resolves.
 */
export function installedDependencyVersion(packageRoot, dependency, stopAt) {
  for (let dir = packageRoot; ; dir = dirname(dir)) {
    const manifest = join(dir, 'node_modules', dependency, 'package.json');
    if (existsSync(manifest)) return JSON.parse(readFileSync(manifest, 'utf8')).version ?? null;
    if (dir === stopAt || dirname(dir) === dir) return null;
  }
}

/**
 * Compare a packed package's resolved runtime dependencies with the lockfile
 * (T14062). Only the packed manifest's third-party `dependencies` are read.
 * @param {string} pkgName - The workspace package.
 * @param {Record<string, string>} packedDependencies - The packed `package.json` dependencies.
 * @param {Record<string, string>} locked - {@link lockedRuntimeVersions} for its importer.
 * @param {(dependency: string) => string | null} resolve - The installed version of a dependency.
 * @returns {{ failures: string[], untested: string[] }} Drift that fails, and drift recorded only.
 */
export function packedLockDrift(pkgName, packedDependencies, locked, resolve) {
  const failures = [];
  const untested = [];
  for (const dependency of Object.keys(packedDependencies ?? {}).sort()) {
    if (dependency.startsWith('@cleocode/')) continue;
    const tested = locked[dependency];
    const resolved = resolve(dependency);
    if (tested === resolved) continue;
    const line = `${pkgName} -> ${dependency}: installed ${resolved ?? 'nothing'}, lockfile tested ${tested ?? 'nothing'}`;
    (lockDriftFails(pkgName, dependency) ? failures : untested).push(line);
  }
  return { failures, untested };
}

/**
 * The fixtures the installed contracts package must parse as CI does (T14062,
 * T14061): an acceptance gate, a bare count summary (no `testResults`)
 * accepted, and a summary carrying `testResults` rejected. Run as a module in
 * the install directory, so `@cleocode/contracts` and its zod are the ones
 * npm resolved there.
 */
export const PACKED_SCHEMA_PROBE = `import { acceptanceGateSchema, testCountSummarySchema } from '@cleocode/contracts';
const checks = [
  ['acceptance gate', acceptanceGateSchema.safeParse({ kind: 'test', description: 'packed gate', command: 'pnpm test', expect: 'pass', minCount: 1 }), true],
  ['count summary without testResults', testCountSummarySchema.safeParse({ numPassedTests: 13, numFailedTests: 0 }), true],
  ['count summary with testResults', testCountSummarySchema.safeParse({ numPassedTests: 1, testResults: [] }), false],
];
const wrong = checks.filter(([, result, accepted]) => result.success !== accepted).map(([name, result, accepted]) => ({ name, expected: accepted ? 'accepted' : 'rejected', issues: result.error?.issues ?? [] }));
process.stdout.write(JSON.stringify({ checked: checks.map(([name]) => name), wrong }));
`;

/**
 * Parse the {@link PACKED_SCHEMA_PROBE} fixtures through the installed
 * contracts package (T14062).
 * @param {string} app - The install directory.
 * @param {Record<string, string>} env - Sandbox environment.
 * @param {object} [options] - `systemdControl` for the bounded capture.
 * @returns {Promise<string[]>} The fixtures checked; throws naming any parsed wrongly.
 */
export async function verifyPackedSchemas(app, env, options = {}) {
  const output = await runPackedCommand(
    process.execPath,
    ['--input-type=module', '--eval', PACKED_SCHEMA_PROBE],
    { cwd: app, env, timeout: 30_000, ...options },
  );
  const result = JSON.parse(output);
  if (result.wrong.length > 0)
    throw new Error(
      `Installed @cleocode/contracts parses fixtures unlike CI: ${JSON.stringify(result.wrong)}`,
    );
  return result.checked;
}

/** Warnings that a good `cleo init` prints: about the machine, its harnesses or the project. */
const EXPECTED_INIT_WARNINGS = [
  // The global hub belongs to the installer's bootstrap; init only reads it.
  /^Instruction delivery failed: missing-reference: (?!.*node_modules)\S+[\\/]\.agents[\\/]AGENTS\.md$/,
  /^agent definition \(opencode\) cleo-lead: not installed; .* agent files cannot restrict tools/,
  /^agent definitions unsupported \(no project agent-file support\): (?!.*\b(claude-code|opencode)\b)/,
  /^[\w-]+ needs-consent: .* hooks are missing from the user-global /,
  /^[\w-]+ unsupported: .* CLEO never writes user-global configs /,
  /^Brownfield detected /,
];

/** What init reports on a fresh home and repository for the packaged files it installs. */
const PACKAGED_FILES_INSTALLED = [
  ['the models catalog', /^models-catalog: seeded /],
  ['schemas', /^schemas\/ \(/],
  ['git hooks', /^Installed [1-9]\d* git hooks/],
  ['issue templates', /^\.github\/ISSUE_TEMPLATE\//],
  ['agent templates', /project-tier worker templates$/],
];

/**
 * Require that an installed `cleo init` found every packaged file it read (T16481).
 * Init reports a miss only as a warning and exits 0, so a warning that is not
 * known fails here with its text.
 * @param {string} output - The init envelope.
 * @returns {{created: number, warnings: string[]}} What init reported.
 */
export function assertPackedInit(output) {
  const { success, data } = JSON.parse(output);
  const warnings = data?.warnings ?? [];
  const unknown = warnings.filter(
    (warning) => !EXPECTED_INIT_WARNINGS.some((known) => known.test(warning)),
  );
  if (unknown.length > 0)
    throw new Error(
      `Installed cleo init gave warnings that EXPECTED_INIT_WARNINGS does not know: ${unknown.join('; ')}`,
    );
  const absent = PACKAGED_FILES_INSTALLED.filter(
    ([, line]) => !data?.created?.some((created) => line.test(created)),
  ).map(([name]) => name);
  if (!success || absent.length > 0)
    throw new Error(`Installed cleo init did not install: ${absent.join(', ')}`);
  return { created: data.created.length, warnings };
}

/**
 * Require each file that the trace saw init look for in the installed packages and
 * that the repository has (T16481). Init has a fallback for some and stays silent,
 * so its output alone does not tell. A file missing in `dist` is looked for in `src`
 * and in the `dist` that was packed, which also holds generated files. A lookup that
 * none of them can serve is an optional one.
 * @param {ReadonlyArray<{path: string, list?: 'direct' | 'deep'}>} lookups - From
 *   `lib/package-read-trace.mjs`; paths are `<package>/<file>`.
 * @param {readonly string[]} tracked - Repository files, as `packages/<package>/<file>`.
 * @param {(path: string) => boolean} installed - Whether the installed packages have a path.
 * @param {(path: string) => boolean} built - Whether the packages of the checkout have a path.
 * @returns {number} How many paths init looked for.
 */
export function assertInitLookupsInstalled(lookups, tracked, installed, built) {
  const files = tracked
    .filter((file) => file.startsWith('packages/'))
    .map((file) => file.slice('packages/'.length));
  const known = new Set(files);
  for (const file of files)
    for (let at = file.indexOf('/'); at !== -1; at = file.indexOf('/', at + 1))
      known.add(file.slice(0, at));
  const missing = new Set();
  for (const { path, list } of lookups) {
    if (!installed(path)) {
      const source = path.replace(/^([^/]+)\/dist\//, '$1/src/');
      if (
        known.has(source) ||
        known.has(source.replace(/\.js$/, '.ts')) ||
        // Not `node_modules`: the checkout links there what npm puts elsewhere.
        (source !== path && built(path))
      )
        missing.add(path);
      continue;
    }
    if (!list) continue;
    // A plain listing shows files and folders; what a folder holds is looked for by itself.
    const inside = `${path}/`;
    for (const file of files) {
      if (!file.startsWith(inside)) continue;
      const end = list === 'deep' ? -1 : file.indexOf('/', inside.length);
      const listed = end === -1 ? file : file.slice(0, end);
      if (!installed(listed)) missing.add(listed);
    }
  }
  if (missing.size > 0)
    throw new Error(
      `Installed packages miss files cleo init reads: ${[...missing].join(', ')}. Pack them ("files" in the package.json, or the build). There is no list of exceptions: if one is left out on purpose, init must stop looking for it.`,
    );
  return new Set(lookups.map(({ path }) => path)).size;
}

/**
 * Run the installed `cleo init` in a git repository and home of its own, and
 * record what it looks for in the installed packages.
 * @param {string} app - Fresh npm installation containing the CLI.
 * @param {string} root - Owned evidence directory.
 * @param {object} [options] - Bounded process capture options.
 * @returns {Promise<{created: number, warnings: string[], lookups: number}>} What init reported.
 */
export async function verifyPackedInit(app, root, options = {}) {
  const env = packedEnvironment(join(root, 'init'));
  await runPackedCommand('git', ['init', '-q'], { cwd: env.CLEO_ROOT, env, ...options });
  const trace = join(root, 'init-lookups');
  mkdirSync(trace);
  const tracer = pathToFileURL(join(REPO_ROOT, 'scripts/lib/package-read-trace.mjs')).href;
  const output = await runPackedCommand(
    process.execPath,
    [join(app, 'node_modules', '.bin', 'cleo'), 'init', '--name', 'packed-init'],
    {
      cwd: env.CLEO_ROOT,
      env: {
        ...env,
        CLEO_PACKAGE_READ_TRACE: trace,
        NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --import=${tracer}`.trim(),
      },
      timeout: 120_000,
      ...options,
    },
  );
  writeFileSync(join(root, 'init.json'), output);
  const report = assertPackedInit(output);
  const lookups = readdirSync(trace).flatMap((file) =>
    readFileSync(join(trace, file), 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line)),
  );
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'packages'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).split('\0');
  const scope = join(app, 'node_modules', '@cleocode');
  return {
    ...report,
    lookups: assertInitLookupsInstalled(
      lookups,
      tracked,
      (path) => existsSync(join(scope, path)),
      (path) => existsSync(join(REPO_ROOT, 'packages', path)),
    ),
  };
}

/**
 * Select Claude Code through the installed CLI dependency graph in a plain project.
 * The executable fixture is only an availability marker; no provider is launched.
 * @param {string} app - Fresh npm installation containing the CLI.
 * @param {string} root - Owned evidence directory.
 * @param {NodeJS.ProcessEnv} env - Isolated child environment.
 * @param {object} [options] - Bounded process capture options.
 * @returns {Promise<object>} Actual installed harness selection.
 */
export async function verifyPackedSpawnAdapter(app, root, env, options = {}) {
  const project = join(root, 'adapter-project');
  const bin = join(root, 'adapter-bin');
  mkdirSync(join(project, '.cleo'), { recursive: true });
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(project, '.cleo', 'config.json'), '{}');
  writeFileSync(join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude'), '', {
    mode: 0o755,
  });
  const probe = `import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const appRequire = createRequire(pathToFileURL(resolve('package.json')));
const cliRequire = createRequire(appRequire.resolve('@cleocode/cleo'));
const { selectHarnessSpawnProvider } = await import(pathToFileURL(cliRequire.resolve('@cleocode/core/harness')).href);
const result = await selectHarnessSpawnProvider(['supportsSubagents']);
if (!result.success || result.data.adapterId !== 'claude-code') throw new Error(JSON.stringify(result));
process.stdout.write(JSON.stringify(result.data));
`;
  const output = await runPackedCommand(
    process.execPath,
    ['--input-type=module', '--eval', probe],
    {
      cwd: app,
      env: {
        ...env,
        CLEO_ROOT: project,
        CLEO_PROJECT_ROOT: project,
        CLEO_DIR: join(project, '.cleo'),
        ...allowSandboxStores({ ...env, CLEO_DIR: join(project, '.cleo') }),
        PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`,
      },
      timeout: 30_000,
      ...options,
    },
  );
  return JSON.parse(output);
}

/**
 * Verify an API task list against canonical CLI-created identity and title.
 * @param {object} body - Parsed Studio tasks response.
 * @param {string} taskId - Exact identity returned by canonical CLI creation.
 * @param {string} title - Independently supplied fixture title.
 * @returns {void} Throws when the expected task content is absent.
 */
export function assertPackedTaskResponse(body, taskId, title) {
  if (
    !body ||
    !Array.isArray(body.tasks) ||
    !body.tasks.some((task) => task.id === taskId && task.title === title)
  ) {
    throw new Error(`Studio did not return canonical task ${taskId} with its expected title.`);
  }
}

/**
 * Verify scoped installed health observations against independently created data.
 * @param {object} body - Parsed health response from the installed Studio server.
 * @param {object} expected - Installed version, fixture paths and canonical task count.
 * @returns {void} Throws on failed/missing probes or inaccurate/incomplete disclosure.
 */
export function assertPackedHealthResponse(body, expected) {
  if (body?.service !== 'cleo-studio' || body.version !== expected.version)
    throw new Error('Studio health version differs from its installed package.');
  if (
    !['partial', 'failed'].includes(body.coverage?.status) ||
    body.okScope !== 'listed-store-probes-only' ||
    !body.coverage.observedRealms?.includes('studio-main') ||
    !body.coverage.unobservedRealms?.includes('core-main') ||
    !body.coverage.unobservedRealms?.includes('core-workers') ||
    !Array.isArray(body.coverage.limitations) ||
    body.coverage.limitations.length === 0
  )
    throw new Error('Studio health does not disclose unobserved runtime realms.');
  const probes = [
    ['tasks', 'project', 'tasks_tasks'],
    ['nexus', 'project', 'nexus_nodes'],
    ['brain', 'project', 'brain_observations'],
    ['conduit', 'project', 'conduit_messages'],
    ['project-registry', 'global', 'nexus_project_registry'],
    ['agent-registry', 'global', 'agent_registry_agents'],
  ];
  for (const [name, scope, table] of probes) {
    const report = body.databases?.[name];
    if (
      !report ||
      report.scope !== scope ||
      report.table !== table ||
      report.path !== (scope === 'project' ? expected.projectDb : expected.globalDb)
    )
      throw new Error(`Studio health ${name} has incorrect database identity or scope.`);
    if (report.coverage !== 'current') {
      if (
        !['missing', 'failed'].includes(report.coverage) ||
        report.rowCount !== null ||
        !Array.isArray(report.errors) ||
        report.errors.length === 0 ||
        (report.coverage === 'missing' && report.available !== false)
      )
        throw new Error(`Studio health ${name} disguises an unassessed count.`);
      throw new Error(`Studio health ${name} is ${report.coverage}: ${report.errors.join('; ')}`);
    }
    if (
      report.available !== true ||
      !Number.isSafeInteger(report.rowCount) ||
      report.rowCount < 0 ||
      !Array.isArray(report.errors) ||
      report.errors.length !== 0 ||
      report.lifecycle !== 'owned-read-only-snapshot' ||
      typeof report.schemaVersion !== 'string' ||
      typeof report.observedPragmas?.journal_mode !== 'string' ||
      !['foreign_keys', 'busy_timeout', 'query_only'].every(
        (pragma) => typeof report.observedPragmas?.[pragma] === 'number',
      ) ||
      report.projectId !== (scope === 'project' ? body.projectId : null)
    )
      throw new Error(`Studio health ${name} lacks truthful observed snapshot fields.`);
  }
  if (
    body.coverage.status !== 'partial' ||
    body.ok !== true ||
    body.databases.tasks.rowCount !== expected.taskCount
  )
    throw new Error('Studio health task population differs from canonical fixture writes.');
}

async function freeLoopbackPort() {
  const server = createServer();
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No numeric loopback address.');
  await new Promise((done, fail) => server.close((error) => (error ? fail(error) : done())));
  return address.port;
}

async function portClosed(port) {
  return await new Promise((done) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => {
      socket.destroy();
      done(false);
    });
    socket.once('error', () => {
      socket.destroy();
      done(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      done(false);
    });
  });
}

/** Inspect generated cache bytes without interpreting similarity as evidence. */
function fileHashes(root) {
  if (!existsSync(root)) return [];
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Unexpected evidence symlink: ${path}`);
    if (entry.isDirectory()) files.push(...fileHashes(path));
    else if (entry.isFile()) {
      const bytes = readFileSync(path);
      files.push({ path, bytes: bytes.length, sha256: sha256(bytes) });
    }
  }
  return files;
}

/** Read the actual worker's bounded scope before any runtime subprocess starts. */
function observePackedScope() {
  if (process.platform !== 'linux')
    throw new Error('Packed detached runtime requires observed Linux cgroup containment');
  const cgroupPath = /^0::(.+)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
  if (!cgroupPath || !/^cleo-tool-[\w-]+\.scope$/.test(basename(cgroupPath)))
    throw new Error('Packed detached runtime requires an observed owned systemd scope');
  const cgroup = join('/sys/fs/cgroup', cgroupPath);
  const memoryMaxBytes = Number(readFileSync(join(cgroup, 'memory.max'), 'utf8').trim());
  const memorySwapMaxBytes = Number(readFileSync(join(cgroup, 'memory.swap.max'), 'utf8').trim());
  const tasksMax = Number(readFileSync(join(cgroup, 'pids.max'), 'utf8').trim());
  const members = readFileSync(join(cgroup, 'cgroup.procs'), 'utf8')
    .trim()
    .split(/\s+/)
    .map(Number);
  if (
    !Number.isSafeInteger(memoryMaxBytes) ||
    memoryMaxBytes <= 0 ||
    memoryMaxBytes > 4 * 1024 ** 3 ||
    memorySwapMaxBytes !== 0 ||
    !Number.isSafeInteger(tasksMax) ||
    tasksMax < 1 ||
    tasksMax > 256 ||
    !members.includes(process.pid)
  )
    throw new Error('Packed runtime scope membership or memory/swap bound is unverified');
  return {
    unitName: basename(cgroupPath),
    cgroupPath,
    memoryMaxBytes,
    memorySwapMaxBytes,
    tasksMax,
    workerPid: process.pid,
    observedMembers: members,
  };
}

/**
 * Verify the complete installed runtime inside one owned, deadline-bounded scope.
 * @param {string} app - Isolated npm installation directory.
 * @param {string} root - Owned retained evidence directory.
 * @param {NodeJS.ProcessEnv} env - Isolated runtime environment.
 * @param {Partial<import('@cleocode/contracts/resource-governor').ProcessCaptureOptions>} options - Original deadline/signal and manager connection.
 * @returns {Promise<object>} Independently recorded stage results; any failed stage fails the check.
 */
export async function verifyPackedRuntime(app, root, env, options = {}) {
  const environment = { ...env };
  const execution = options.execution
    ? { ...options.execution }
    : { deadlineAt: Date.now() + 420_000 };
  const systemdControl = options.systemdControl ? { ...options.systemdControl } : undefined;
  execution.signal?.throwIfAborted();
  if (Date.now() >= execution.deadlineAt)
    throw new Error('Original packed runtime deadline expired');
  const processResult = await captureWrapped(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      '--packed-runtime-worker',
      resolve(app),
      resolve(root),
      String(execution.deadlineAt),
    ],
    {
      cwd: resolve(root),
      env: environment,
      execution,
      systemdControl,
      maxOutputBytes: 1_048_576,
      memoryMaxMb: 4096,
      tasksMax: 256,
    },
  );
  writeFileSync(join(root, 'runtime-process.json'), JSON.stringify(processResult, null, 2), {
    mode: 0o600,
  });
  if (
    !processResult.started ||
    !processResult.targetCloseObserved ||
    processResult.exitCode !== 0 ||
    processResult.signal ||
    processResult.error ||
    processResult.stopped ||
    processResult.outputTruncated ||
    processResult.mode !== 'systemd' ||
    processResult.cleanupObservation !== 'scope-terminal' ||
    processResult.cleanupErrors.length
  )
    throw new Error(
      `Packed runtime lifetime failed or remains unverified: ${processResult.stderr || processResult.error || processResult.stopped || processResult.cleanupObservation}`,
    );
  const observed = JSON.parse(readFileSync(join(root, 'runtime-scope.json'), 'utf8'));
  if (
    observed.unitName !== processResult.unitName ||
    observed.workerPid !== processResult.targetPid ||
    processResult.nativeMemory !== 'observed-cgroup' ||
    observed.cgroupPath !== processResult.resourceLimits?.cgroup
  )
    throw new Error('Packed runtime worker scope differs from the actual owned capture');
  const cgroup = join('/sys/fs/cgroup', observed.cgroupPath);
  const removed = !existsSync(cgroup);
  const remainingMembers = removed
    ? []
    : readFileSync(join(cgroup, 'cgroup.procs'), 'utf8')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number);
  const populated = removed
    ? false
    : /^populated 1$/m.test(readFileSync(join(cgroup, 'cgroup.events'), 'utf8'));
  writeFileSync(
    join(root, 'runtime-scope-cleanup.json'),
    JSON.stringify({ cgroupPath: observed.cgroupPath, removed, remainingMembers, populated }),
  );
  if (remainingMembers.length || populated)
    throw new Error('Owned runtime scope still contains processes after cleanup');
  return JSON.parse(processResult.stdout);
}

const MODEL_PROBE_MS = 240_000;

/**
 * Retry one timed-out ONNX download without repeating installation or extending
 * either deadline. Other failures, including native inference errors, propagate.
 * @param {(timeout: number) => string} probe - Installed embedding probe.
 * @param {number} deadlineAt - Absolute deadline of the enclosing runtime worker.
 * @returns {Promise<string>} The real probe's stdout.
 */
export async function runPackedEmbedding(probe, deadlineAt) {
  const start = Date.now();
  const end = Math.min(deadlineAt, start + MODEL_PROBE_MS);
  if (end <= start) throw new Error('Packed embedding deadline expired');
  try {
    return await probe(end - start);
  } catch (error) {
    const backoff = PACKED_INSTALL_BACKOFF_MS[0];
    if (
      error?.signal ||
      !/^Error: Gateway timeout error occurred while trying to load file: "https:\/\/huggingface\.co\/[^"\s]+\/resolve\/[^"\s]+\.onnx"\.$/m.test(
        error?.stderr ?? '',
      ) ||
      end - Date.now() <= backoff
    )
      throw error;
    process.stderr.write(
      `packed-install-smoke: model download gateway timeout, retrying once in ${backoff} ms\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, backoff));
    const remaining = end - Date.now();
    if (remaining <= 0) throw error;
    return probe(remaining);
  }
}

// The synchronous CLI restart blocks the event loop while the old server closes.
// A pooled connection can still look usable when the new server takes the port.
async function fetchStudio(url, headers = {}, timeoutMs = 15_000) {
  try {
    return await fetch(url, {
      headers: { ...headers, Connection: 'close' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const { origin, pathname, search } = new URL(url);
    const cause = error.cause;
    const detail = search
      ? (cause?.code ?? error.name)
      : [error.message, cause?.code, cause?.message].filter(Boolean).join(' ');
    throw new Error(`Studio GET ${origin}${pathname} failed: ${detail}`, { cause: error });
  }
}

/**
 * Reproduce a package update against a disposable Studio installation.
 * @param {string} bundle - Installed studio-dist folder.
 * @param {number} port - Port of the running loopback Studio.
 * @param {(name: string, args: string[]) => string} runCli - Installed CLI in the same sandbox.
 */
export async function verifyStudioUpdate(bundle, port, runCli) {
  const origin = `http://127.0.0.1:${port}`;
  const request = (path, headers) => fetchStudio(origin + path, headers, 5000);
  const probe = async () => {
    const response = await request('/api/health');
    assert.equal(response.status, 200);
    const health = await response.json();
    if (health.state === 'outdated')
      assert.equal(response.headers.get('cache-control'), 'no-store');
    return health;
  };
  const unavailable = async (path, headers) => {
    const response = await request(path, headers);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), 'CLEO was updated, restart Studio');
  };
  for (const [folder, extension] of [
    ['entry', '.js'],
    ['assets', '.css'],
    ['chunks', '.js'],
  ]) {
    const prefix = '/_app/immutable/' + folder + '/';
    const name = readdirSync(join(bundle, 'client', prefix)).find((f) => f.endsWith(extension));
    assert.ok(name);
    const path = prefix + name;
    const file = join(bundle, 'client', path);
    const parked = file + '.' + randomUUID();
    const range = { Range: 'bytes=0-8' };
    renameSync(file, parked);
    try {
      await unavailable(path);
      await unavailable(path, range);
    } finally {
      renameSync(parked, file);
    }
    const bytes = readFileSync(file);
    const part = await request(path, range);
    assert.equal(part.status, 206);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(0, 9));
    const restored = await request(path);
    assert.equal(restored.status, 200);
    assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
  }

  const before = await probe();
  assert.ok(before.ok && before.run);
  const handler = join(bundle, 'handler.js');
  const parked = handler + '.' + randomUUID();
  renameSync(handler, parked);
  try {
    const outdated = { ok: false, run: before.run, state: 'outdated' };
    await unavailable('/docs');
    assert.deepEqual(await probe(), outdated);
    // A new inode at the same path must still retire the old handler.
    writeFileSync(handler, readFileSync(parked), { flag: 'wx' });
    await unavailable('/docs');
    assert.deepEqual(await probe(), outdated);
    assert.equal(runCli('web-restart', ['web', 'restart', '--field', '/data/url']).trim(), origin);
    try {
      const after = await probe();
      assert.ok(after.ok && after.run && after.run !== before.run);
      assert.equal((await request('/api/tasks')).status, 401);
    } catch (error) {
      throw new Error(`After Studio restart: ${error.message}`, { cause: error });
    }
  } finally {
    renameSync(parked, handler);
  }
}

/** Keep deliberate Studio descendants alive until the entire observed scope ends. */
async function verifyPackedRuntimeInScope(app, root, env, deadlineAt) {
  const scope = observePackedScope();
  writeFileSync(join(root, 'runtime-scope.json'), JSON.stringify(scope));
  const runWithinScope = (command, args, options = {}) => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('Original packed runtime deadline expired');
    return execFileSync(command, args, {
      cwd: options.cwd ?? app,
      env: options.env ?? env,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: Math.min(remaining, options.timeout ?? 45000),
      maxBuffer: 64 * 1024 * 1024,
    });
  };
  const cli = join(app, 'node_modules/@cleocode/cleo/dist/cli/index.js');
  const entry = join(app, 'node_modules/@cleocode/cleo/studio-dist/index.js');
  const port = await freeLoopbackPort();
  const events = join(root, 'runtime-events.jsonl');
  const guard = join(root, 'studio-guard.mjs');
  writeFileSync(guard, STUDIO_GUARD);
  const runtimeEnv = {
    ...env,
    CLEO_TEST_STUDIO_PORT: String(port),
    CLEO_TEST_STUDIO_ENTRY: entry,
    CLEO_TEST_RUNTIME_RECEIPT: events,
    NODE_OPTIONS: `--max-old-space-size=2048 --import=${guard}`,
  };
  const receipt = {
    studio: 'not-assessed',
    health: 'not-assessed',
    embedding: 'not-assessed',
    cleanup: 'not-assessed',
    failures: [],
  };
  const save = () =>
    writeFileSync(join(root, 'runtime.json'), JSON.stringify(receipt, null, 2) + '\n');
  const runCli = (name, args) => {
    try {
      const output = runWithinScope(process.execPath, [cli, ...args], {
        cwd: env.CLEO_ROOT,
        env: runtimeEnv,
        timeout: 45_000,
      });
      // The sign-in URL is single-use and must stay out of uploaded artifacts.
      if (name !== 'web-start') writeFileSync(join(root, `${name}.stdout`), output);
      return output;
    } catch (error) {
      if (name === 'web-start')
        throw new Error(`Studio start failed (exit ${error.status})`, { cause: error });
      writeFileSync(
        join(root, `${name}.stderr`),
        `${error.stdout ?? ''}\n${error.stderr ?? ''}\n${error.message}`,
      );
      throw error;
    }
  };
  const children = () =>
    existsSync(events)
      ? readFileSync(events, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((event) => event.action === 'studio-child')
          .map((event) => event.details.pid)
      : [];
  const killOwned = (signal) => {
    for (const pid of children()) {
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  };
  const childRunning = (pid) => {
    try {
      process.kill(pid, 0);
      if (process.platform === 'linux') {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')) return false;
      }
      return true;
    } catch (error) {
      if (error.code === 'ESRCH' || error.code === 'ENOENT') return false;
      throw error;
    }
  };
  const interrupted = () => {
    killOwned('SIGKILL');
    receipt.cleanup = 'interrupted-owned-children-killed';
    save();
    process.exit(1);
  };
  process.once('SIGTERM', interrupted);
  process.once('SIGINT', interrupted);
  try {
    // A node host identifies no agent: each later call names its session (T15876).
    runtimeEnv.CLEO_SESSION_ID = runCli('session-start', [
      'session',
      'start',
      '--scope',
      'global',
      '--name',
      'Packed artifact fixture',
      '--field',
      '/data/id',
    ]).trim();
    const saga = runCli('saga-create', [
      'saga',
      'create',
      '--title',
      'Packed artifact program',
      '--description',
      'Synthetic packed runtime verification',
      '--acceptance',
      'one|two|three|four|five',
      '--output',
      'id',
    ]).trim();
    if (!/^T\d+$/.test(saga)) throw new Error('Canonical saga creation returned no exact ID.');
    const title = 'Packed artifact expected task';
    const taskId = runCli('task-create', [
      'add',
      '--type',
      'epic',
      '--parent',
      saga,
      '--title',
      title,
      '--description',
      'Synthetic installed CLI and Studio readback',
      '--acceptance',
      'one|two|three|four|five',
      '--output',
      'id',
    ]).trim();
    if (!/^T\d+$/.test(taskId)) throw new Error('Canonical task creation returned no exact ID.');
    if (runCli('task-read', ['show', taskId, '--field', '/data/task/title']).trim() !== title)
      throw new Error('Fresh CLI task readback differs.');
    // Studio answers a signed-in browser only (T16144): use the login URL like one.
    const loginUrl = runCli('web-start', [
      'web',
      'start',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--field',
      '/data/loginUrl',
    ]).trim();
    const login = await fetchStudio(loginUrl);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    if (login.status !== 200 || !cookie) throw new Error(`Studio login returned ${login.status}`);
    const locked = await fetchStudio(`http://127.0.0.1:${port}/api/tasks`);
    if (locked.status !== 401)
      throw new Error(`Studio answered ${locked.status} to a request without a login`);
    for (const [label, path] of [
      ['health', '/api/health'],
      ['tasks', '/api/tasks'],
    ]) {
      const response = await fetchStudio(`http://127.0.0.1:${port}${path}`, { cookie });
      const bytes = Buffer.from(await response.arrayBuffer());
      writeFileSync(join(root, `${label}.body`), bytes);
      writeFileSync(
        join(root, `${label}.json`),
        JSON.stringify({ status: response.status, bytes: bytes.length, sha256: sha256(bytes) }),
      );
      if (response.status !== 200) throw new Error(`${path} returned ${response.status}`);
      if (label === 'tasks')
        assertPackedTaskResponse(JSON.parse(bytes.toString('utf8')), taskId, title);
      if (label === 'health') {
        receipt.health = 'failed';
        const studio = JSON.parse(
          readFileSync(join(app, 'node_modules/@cleocode/cleo/package.json'), 'utf8'),
        );
        assertPackedHealthResponse(JSON.parse(bytes.toString('utf8')), {
          version: studio.version,
          projectDb: join(env.CLEO_ROOT, '.cleo/cleo.db'),
          globalDb: join(env.CLEO_HOME, 'cleo.db'),
          taskCount: 2,
        });
        receipt.health = 'verified-scoped-counts-partial-realms';
      }
    }
    await verifyStudioUpdate(dirname(entry), port, runCli);
    receipt.studio = 'verified-canonical-task-readback';
  } catch (error) {
    receipt.studio = 'failed';
    receipt.failures.push(error.message);
  } finally {
    try {
      runCli('web-stop', ['web', 'stop']);
    } catch (error) {
      if (receipt.studio !== 'failed')
        receipt.failures.push(`Canonical stop failed: ${error.message}`);
    }
    killOwned('SIGTERM');
    for (
      let attempt = 0;
      attempt < 50 && (children().some(childRunning) || !(await portClosed(port)));
      attempt++
    )
      await new Promise((done) => setTimeout(done, 100));
    if (children().some(childRunning) || !(await portClosed(port))) {
      killOwned('SIGKILL');
      for (let attempt = 0; attempt < 20 && children().some(childRunning); attempt++)
        await new Promise((done) => setTimeout(done, 100));
    }
    const closed = await portClosed(port);
    const alive = children().filter(childRunning);
    receipt.cleanup = closed && !alive.length ? 'port-closed-no-running-owned-children' : 'failed';
    writeFileSync(
      join(root, 'cleanup.json'),
      JSON.stringify({
        port,
        ownedChildren: children(),
        runningChildren: alive,
        portClosed: closed,
      }),
    );
    if (!closed || alive.length)
      receipt.failures.push('Owned Studio listener or child did not terminate.');
    process.removeListener('SIGTERM', interrupted);
    process.removeListener('SIGINT', interrupted);
    save();
  }
  try {
    const modelGuard = join(root, 'model-guard.mjs');
    writeFileSync(modelGuard, MODEL_GUARD);
    const modelCache = join(root, 'model-cache');
    mkdirSync(modelCache, { recursive: true });
    // T13716: model downloads are opt-in; this probe proves the opted-in path.
    const modelHome = join(root, 'model-cleo-home');
    mkdirSync(modelHome, { recursive: true });
    writeFileSync(
      join(modelHome, 'config.json'),
      JSON.stringify({ brain: { embedding: { allowModelDownload: true } } }),
    );
    const modelEnv = {
      ...env,
      CLEO_HOME: modelHome,
      ...allowSandboxStores({ ...env, CLEO_HOME: modelHome }),
      NODE_OPTIONS: `--max-old-space-size=2048 --import=${modelGuard}`,
      CLEO_TEST_MODEL_RECEIPT: join(root, 'model-network.jsonl'),
      OMP_NUM_THREADS: '2',
      OPENBLAS_NUM_THREADS: '2',
      MKL_NUM_THREADS: '2',
      HF_HOME: modelCache,
      TRANSFORMERS_CACHE: modelCache,
    };
    if (process.platform !== 'linux')
      throw new Error('Bounded model CPU affinity is unverified on this platform.');
    const allowed = /^Cpus_allowed_list:\s*(.+)$/m.exec(
      readFileSync('/proc/self/status', 'utf8'),
    )?.[1];
    const cpus = [];
    for (const part of (allowed ?? '').split(',')) {
      const [start, end = start] = part.split('-').map(Number);
      for (let cpu = start; cpu <= end && cpus.length < 2; cpu++) cpus.push(cpu);
      if (cpus.length === 2) break;
    }
    if (!cpus.length || cpus.some((cpu) => !Number.isInteger(cpu)))
      throw new Error('Could not establish bounded CPU affinity.');
    const output = await runPackedEmbedding(
      (timeout) =>
        runWithinScope(
          'taskset',
          ['-c', cpus.join(','), process.execPath, '--input-type=module', '-e', EMBEDDING_PROBE],
          { cwd: app, env: modelEnv, timeout },
        ),
      deadlineAt,
    );
    const result = JSON.parse(output);
    if (
      result.dimensions !== 384 ||
      !result.finite ||
      !result.repeatEqual ||
      Math.abs(result.norm - 1) > 0.001
    )
      throw new Error('Embedding result failed independent shape/norm/repeat checks.');
    if (
      !result.nativeModules.length ||
      result.nativeModules.some((path) => !path.startsWith(join(app, 'node_modules') + '/'))
    )
      throw new Error('Native embedding modules escaped installed package identity.');
    writeFileSync(
      join(root, 'embedding.json'),
      JSON.stringify({ ...result, cpuAffinity: cpus, deadlineMs: MODEL_PROBE_MS }, null, 2),
    );
    writeFileSync(
      join(root, 'model-manifest.json'),
      JSON.stringify(fileHashes(modelCache), null, 2),
    );
    receipt.embedding = 'verified-installed-native-inference';
  } catch (error) {
    receipt.embedding = 'failed';
    receipt.failures.push(error.message);
    writeFileSync(
      join(root, 'embedding-failure.log'),
      `${error.stdout ?? ''}\n${error.stderr ?? ''}\n${error.message}`,
    );
  }
  save();
  if (receipt.failures.length)
    throw new Error(`Packed runtime failed: ${receipt.failures.join('; ')}`);
  return receipt;
}

/** Bound the three extra AKB artifacts and the reference pin in the existing build stamp. */
export function packedReferenceSize(files, stamp) {
  const allowed = [
    'dist/akb-reference-LICENSE',
    'dist/akb-reference-reader.mjs',
    'dist/cleo-reference.akb',
  ];
  const { reference, ...plain } = JSON.parse(stamp);
  assert.ok(reference?.digest && reference.readerDigest, 'Missing AKB build pin');
  const stampBytes =
    Buffer.byteLength(stamp) - Buffer.byteLength(JSON.stringify(plain, null, 2) + '\n');
  assert.ok(stampBytes > 0, 'Invalid AKB build stamp');
  const sizes = {};
  for (const { path, bytes } of files) {
    if (path === 'templates/CLEO-REFERENCE.md') continue;
    if (allowed.includes(path)) {
      assert.ok(!Object.hasOwn(sizes, path) && bytes > 0, 'Duplicate or empty AKB artifact');
      sizes[path] = bytes;
    } else if (
      /^dist\/akb[-.]|(^|\/)(vendor|engine-file|build-reference|akb-reference|cleo-reference)([./-]|$)|\.akb$|(^|\/)reference\.js$/i.test(
        path,
      )
    ) {
      throw new Error('Unexpected AKB artifact or vendor file');
    }
  }
  assert.equal(Object.keys(sizes).length, allowed.length, 'Missing AKB artifact');
  const addedBytes = Object.values(sizes).reduce((a, b) => a + b, stampBytes);
  assert.ok(addedBytes <= 1_000_000, 'AKB exceeds the 1,000,000 unpacked byte budget');
  return { sizes, stampBytes, addedBytes };
}

// The ordinary smoke has already compared all installed bytes with the actual tarballs.
async function verifyPackedReference(app, root, files, systemdControl) {
  const installed = join(app, 'node_modules/@cleocode/core');
  const stamp = readFileSync(join(installed, 'dist/build-provenance.json'), 'utf8');
  const footprint = packedReferenceSize(files, stamp);
  const vendor = join(REPO_ROOT, 'packages/core/vendor/akb');
  const digestOf = (file) => sha256(readFileSync(file));
  assert.equal(
    digestOf(join(installed, 'dist/akb-reference-LICENSE')),
    digestOf(join(vendor, 'LICENSE')),
  );
  assert.equal(
    digestOf(join(installed, 'dist/akb-reference-reader.mjs')),
    digestOf(join(vendor, 'reference.js')),
  );
  const buildOnly = new Set(
    ['engine-file.mjs', 'build-reference.js', 'manifest.json'].map((name) =>
      digestOf(join(vendor, name)),
    ),
  );
  assert.ok(!files.some((file) => buildOnly.has(file.sha256)), 'Build-only AKB input was packed');
  const binary = join(app, 'node_modules/.bin/cleo');
  assert.equal(realpathSync(binary), join(app, 'node_modules/@cleocode/cleo/bin/cleo.js'));
  const env = packedEnvironment(join(root, 'reference'));
  const sandbox = { cwd: env.CLEO_ROOT, env, systemdControl, timeout: 30_000 };
  const section = 'nexus';
  const source = join(installed, 'templates/CLEO-REFERENCE.md');
  const digest = digestOf(join(REPO_ROOT, 'packages/core/templates/CLEO-REFERENCE.md'));
  assert.equal(digestOf(source), digest);
  const scorer = new URL('./bench/akb-reference.mjs', import.meta.url).href;
  const { referenceBodies, scoreExact } = await import(scorer);
  const content = referenceBodies(readFileSync(source, 'utf8')).get(section);
  assert.ok(content, 'Missing public reference section');
  const inject = async (childEnv) => {
    const args = [binary, 'briefing', 'inject', '--section', section];
    const reply = JSON.parse(
      await runPackedCommand(process.execPath, args, { ...sandbox, env: childEnv }),
    );
    assert.equal(reply.success, true);
    assert.ok(!reply.meta?.warnings?.some(({ code }) => code === 'W_AKB_REFERENCE_FALLBACK'));
    return reply.data;
  };
  const baseline = await inject(env);
  const pilot = await inject({ ...env, CLEO_AKB_REFERENCE: '1' });
  const lookup = scoreExact({ section, source, content }, digest, baseline, pilot);
  assert.ok(
    lookup.injectHit && lookup.akbHit,
    'Installed CLI route, citation, source or body differs',
  );
  const inspect = `const { scorePackage } = await import(process.argv[1]);
process.stdout.write(JSON.stringify(await scorePackage(process.argv[2])));`;
  const scores = JSON.parse(
    await runPackedCommand(
      process.execPath,
      ['--input-type=module', '-e', inspect, scorer, installed],
      sandbox,
    ),
  );
  assert.equal(scores.source, digest);
  assert.equal(scores.knownKeys.injectHitRate, 1);
  assert.equal(scores.knownKeys.akbHitRate, 1);
  assert.ok(scores.searchAvailable, 'Installed reader is unavailable');
  // Ranking and abstention are empirical results, separate from invalid or missing evidence.
  for (const suite of [scores.discovery, scores.heldOut]) {
    for (const { error } of suite.rows) {
      if (error) assert.ok(['forbidden', 'unexpected'].includes(error), 'Invalid search result');
    }
  }
  return { footprint, lookup, citation: pilot.reference.citation, scores };
}

/**
 * Pack every published workspace package, install the CLI from the tarballs and verify it.
 * @param {{installOnly?: boolean}} [options] - `installOnly` (T14629) stops after the
 *   installed `cleo --version` check: the cross-platform install smoke for runners where
 *   the Linux x64 runtime stages (Studio, embedding, git shim) are not the subject.
 * @returns {Promise<void>} Resolves once every selected stage passed.
 */
async function main({
  installOnly = false,
  toolchainFreeImage = null,
  toolchainImage = null,
} = {}) {
  const evidenceParent = resolve(
    process.env.CLEO_PACKED_EVIDENCE_DIR ?? (process.platform === 'win32' ? tmpdir() : '/tmp'),
  );
  mkdirSync(evidenceParent, { recursive: true });
  const root = mkdtempSync(join(evidenceParent, 'cleo-packed-smoke-'));
  const env = packedEnvironment(root);
  const runtimeDirectory = process.env.CLEO_PACKED_SYSTEMD_RUNTIME ?? process.env.XDG_RUNTIME_DIR;
  const systemdControl = runtimeDirectory
    ? {
        runtimeDirectory,
        ...(process.env.DBUS_SESSION_BUS_ADDRESS
          ? { busAddress: process.env.DBUS_SESSION_BUS_ADDRESS }
          : {}),
      }
    : undefined;
  // T14665: the install and the installed CLI run in a toolchain-free image when
  // one is given; packing and the byte checks stay on the host.
  const runInImage = (image) => (command, args, options) =>
    runPackedCommand(
      'docker',
      containerCommand(image, command, args, {
        cwd: resolve(options.cwd ?? REPO_ROOT),
        env: options.env ?? env,
        mount: root,
      }),
      { ...options, env: { PATH: process.env.PATH, HOME: env.HOME } },
    );
  const runInstalled = toolchainFreeImage ? runInImage(toolchainFreeImage) : runPackedCommand;
  const tarballs = join(root, 'tarballs');
  const app = join(root, 'app');
  mkdirSync(tarballs);
  mkdirSync(app);
  const manifest = {
    scriptSha256: sha256(readFileSync(fileURLToPath(import.meta.url))),
    nodeVersion: process.version,
    platform: process.platform,
    architecture: process.arch,
    sourceRevision: null,
    lockSha256: sha256(readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'))),
    packages: [],
    status: 'running',
    coverage: {
      cliVersion: 'not-assessed',
      git: 'not-assessed',
      init: 'not-assessed',
      studio: 'not-assessed',
      embedding: 'not-assessed',
      providers: 'not-assessed',
      adapterSelection: 'not-assessed',
      dependencies: 'not-assessed',
      schemas: 'not-assessed',
    },
    limitations: [
      'Third-party dependencies may use npm registry.',
      'Extracted file hashes are compared against installed package bytes; absent packages are explicitly outside the CLI dependency graph. This Linux check does not certify other platforms or providers.',
    ],
  };
  const save = () =>
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  save();
  console.log(`[packed-smoke] Retaining evidence at ${root}`);
  try {
    manifest.sourceRevision = (
      await runPackedCommand('git', ['rev-parse', 'HEAD'], { env, systemdControl })
    ).trim();
    const overrides = {};
    for (const directory of PUBLISHED_PKGS) {
      const cwd = join(REPO_ROOT, 'packages', directory);
      const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
      if (!pkg.name || !pkg.version) throw new Error(`Missing package identity: ${directory}`);
      const output = await runPackedCommand('pnpm', ['pack', '--pack-destination', tarballs], {
        cwd,
        env: { ...env, npm_config_ignore_scripts: 'true' },
        systemdControl,
      });
      writeFileSync(join(root, `pack-${directory}.log`), output);
      const filename = `${pkg.name.replace('@', '').replaceAll('/', '-')}-${pkg.version}.tgz`;
      const tarball = join(tarballs, filename);
      const bytes = readFileSync(tarball);
      const extracted = join(root, 'extracted', directory);
      mkdirSync(extracted, { recursive: true });
      const paths = (await runPackedCommand('tar', ['-tzf', tarball], { env, systemdControl }))
        .trim()
        .split('\n');
      if (paths.some((path) => !path.startsWith('package/') || path.split('/').includes('..')))
        throw new Error(`Unsafe packed archive path in ${filename}`);
      await runPackedCommand('tar', ['-xzf', tarball, '-C', extracted, '--no-same-owner'], {
        env,
        systemdControl,
      });
      const packageRoot = join(extracted, 'package');
      const packedManifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
      if (packedManifest.name !== pkg.name || packedManifest.version !== pkg.version)
        throw new Error(`Packed identity differs for ${pkg.name}`);
      const bundledPackages = assertPackedLicenses(packageRoot);
      for (const [folder, packages] of Object.entries(bundledPackages))
        console.log(
          `[packed-smoke] licence texts in ${pkg.name}/${folder}: ${packages.length} bundled packages`,
        );
      const files = fileHashes(packageRoot).map((file) => ({
        ...file,
        path: file.path.slice(packageRoot.length + 1),
      }));
      overrides[pkg.name] = `file:${tarball}`;
      manifest.packages.push({
        name: pkg.name,
        version: pkg.version,
        filename,
        bytes: bytes.length,
        sha256: sha256(bytes),
        bundledPackages,
        files,
      });
      save();
    }
    const expected = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/cleo/package.json'), 'utf8'),
    ).version;
    const appManifest = {
      name: 'packed-smoke-app',
      version: '0.0.1',
      private: true,
      dependencies: {
        '@cleocode/cleo': overrides['@cleocode/cleo'],
        '@cleocode/cleo-os': overrides['@cleocode/cleo-os'],
        '@cleocode/skills': overrides['@cleocode/skills'],
      },
      overrides,
    };
    writeFileSync(join(app, 'package.json'), JSON.stringify(appManifest, null, 2) + '\n');
    let installed;
    try {
      // T14145: a registry or network fault retries; a real missing dependency does not.
      installed = await installPackedWithRetry(
        () =>
          runInstalled('npm', ['install', '--no-audit', '--no-fund', '--loglevel=warn'], {
            cwd: app,
            env,
            systemdControl,
            timeout: 300_000,
          }),
        new Set(Object.keys(overrides)),
      );
    } catch (error) {
      throw packedInstallFailure(error);
    }
    writeFileSync(join(root, 'install.log'), installed);
    for (const pkg of manifest.packages) {
      const installedRoot = join(app, 'node_modules', pkg.name);
      if (!existsSync(installedRoot)) {
        pkg.installed = 'not-in-cli-dependency-graph';
        continue;
      }
      if (!realpathSync(installedRoot).startsWith(join(app, 'node_modules') + '/'))
        throw new Error(`Installed package escapes fixture: ${pkg.name}`);
      for (const file of pkg.files) {
        const installedFile = join(installedRoot, file.path);
        if (!realpathSync(installedFile).startsWith(installedRoot + '/'))
          throw new Error(`Installed file escapes package: ${file.path}`);
        const bytes = withoutLauncherPrelude(pkg.name, file.path, readFileSync(installedFile));
        if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256)
          throw new Error(`Installed content differs: ${pkg.name}/${file.path}`);
      }
      pkg.installed = 'expected-packed-files-byte-verified';
      pkg.verifiedFileCount = pkg.files.length;
    }
    save();
    // T14062: the dependencies the published packages resolve are the ones CI tested.
    const lockText = readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
    const lockFailures = [];
    manifest.untestedResolutions = [];
    for (const [name, importer] of Object.entries(LOCK_CHECKED_PACKAGES)) {
      const installedRoot = join(app, 'node_modules', name);
      if (!existsSync(installedRoot)) throw new Error(`${name} is not installed by the CLI.`);
      const packed = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8'));
      const drift = packedLockDrift(
        name,
        packed.dependencies,
        lockedRuntimeVersions(lockText, importer),
        (dependency) => installedDependencyVersion(installedRoot, dependency, app),
      );
      lockFailures.push(...drift.failures);
      manifest.untestedResolutions.push(...drift.untested);
    }
    for (const line of manifest.untestedResolutions)
      console.log(`[packed-smoke] untested resolution: ${line}`);
    if (lockFailures.length > 0)
      throw new Error(
        `Packed install resolves dependency versions the lockfile never tested: ${lockFailures.join('; ')}`,
      );
    manifest.coverage.dependencies = 'verified-lockfile-versions';
    if (!installOnly) {
      manifest.coverage.schemas = await verifyPackedSchemas(app, env, { systemdControl });
      save();
      manifest.adapterSelection = await verifyPackedSpawnAdapter(app, root, env, {
        systemdControl,
      });
      manifest.coverage.adapterSelection = 'verified-installed-claude-code-selection';
      save();
      manifest.git = await verifyPackedGit(app, root, env, { systemdControl });
      manifest.coverage.git = 'verified-installed-version-and-initialization';
      save();
      manifest.init = await verifyPackedInit(app, root, { systemdControl });
      manifest.coverage.init = 'verified-packaged-files-read';
      save();
    }
    const binary = join(app, 'node_modules', '.bin', 'cleo');
    if (!existsSync(binary)) throw new Error('Installed CLI entry is missing.');
    const guard = join(root, 'runtime-guard.mjs');
    writeFileSync(
      guard,
      `import child from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
const denied = () => { throw new Error('Packed CLI version probe attempted an unrequested side effect.'); };
for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) child[key] = denied;
net.Server.prototype.listen = denied;
net.Socket.prototype.connect = denied;
http.request = denied; http.get = denied; https.request = denied; https.get = denied;
globalThis.fetch = denied;
syncBuiltinESMExports();
`,
    );
    const version = (
      await runInstalled(process.execPath, ['--import', guard, binary, '--version'], {
        cwd: env.CLEO_ROOT,
        env,
        timeout: 30_000,
        systemdControl,
      })
    ).trim();
    writeFileSync(join(root, 'version.txt'), version + '\n');
    assertPackedVersion(version, expected);
    manifest.coverage.cliVersion = 'verified';
    // Exercise the installed flag parser and dispatch without contacting the host's Orca.
    const workers = JSON.parse(
      await runInstalled(process.execPath, [binary, 'session', 'board', '--workers'], {
        cwd: env.CLEO_ROOT,
        env: { ...env, ORCA_CLI_COMMAND: join(root, 'absent-orca') },
        timeout: 30_000,
        systemdControl,
      }),
    );
    if (
      !workers.success ||
      workers.data?.source !== 'orca' ||
      workers.data.coverage !== 'unavailable'
    )
      throw new Error('Installed cleo session board --workers did not report unavailable Orca.');
    manifest.coverage.workerBoard = 'verified-installed-flag';
    if (process.platform !== 'win32') {
      // T15072: postinstall must have installed the single-process launcher, and
      // an exec of the bin (how users run cleo, through its shebang) must work.
      const installedBin = readFileSync(realpathSync(binary), 'utf8').split('\n');
      if (
        (installedBin[0] !== '#!/bin/sh' && installedBin[0] !== '#!/bin/dash') ||
        !installedBin[1]?.startsWith('":" //;')
      )
        throw new Error('Installed CLI is missing the single-process launcher (T15072).');
      const execVersion = (
        await runInstalled(binary, ['--version'], {
          cwd: env.CLEO_ROOT,
          env,
          timeout: 30_000,
          systemdControl,
        })
      ).trim();
      assertPackedVersion(execVersion, expected);
      manifest.coverage.cliLauncher = 'verified-installed-exec';
    }
    if (installOnly) {
      // T14629: the native optional dependencies may be skipped on this platform;
      // record which ones the install kept so a skip is visible, never silent.
      // T14637: npm may nest a dependency under @cleocode/core (a grammar's peer
      // pulls another tree-sitter to the root), so look where core resolves it.
      const core = join(app, 'node_modules', '@cleocode', 'core');
      manifest.optionalNative = Object.fromEntries(
        Object.keys(
          JSON.parse(readFileSync(join(core, 'package.json'), 'utf8')).optionalDependencies ?? {},
        ).map((name) => [
          name,
          [core, app].some((dir) => existsSync(join(dir, 'node_modules', name, 'package.json'))),
        ]),
      );
      // T14637: tree-sitter@0.25.1 ships a linux-arm64 prebuild; cpp, java, ruby and
      // typescript (and the c@0.23 and javascript@0.23 they pull in) ship x86-64 files
      // under linux-arm64 and build from source there, which needs a C++ toolchain.
      // With a toolchain a skipped one is a regression. Without one (T14665) tree-sitter
      // must still load, and each grammar must parse or be reported with its fix.
      const skipped = Object.entries(manifest.optionalNative)
        .filter(([name, installed]) => name.startsWith('tree-sitter') && !installed)
        .map(([name]) => name);
      if (toolchainFreeImage) {
        const probe = `const {existsSync}=require('node:fs');const {join}=require('node:path');const dirs=(process.env.PATH||'').split(':');process.stdout.write(JSON.stringify(${JSON.stringify(TOOLCHAIN_EXECUTABLES)}.filter((t)=>dirs.some((d)=>existsSync(join(d,t))))));`;
        const found = JSON.parse(
          await runInstalled(process.execPath, ['-e', probe], { cwd: root, env, systemdControl }),
        );
        if (found.length)
          throw new Error(`${toolchainFreeImage} is not toolchain-free: ${found.join(', ')}`);
        manifest.toolchain = { image: toolchainFreeImage, absent: TOOLCHAIN_EXECUTABLES };
        if (skipped.includes('tree-sitter'))
          throw new Error('tree-sitter was skipped although it ships a prebuild for this platform');
      } else if (skipped.length)
        throw new Error(`Optional native dependencies skipped: ${skipped.join(', ')}`);
      const outline = (run, sample) => {
        const file = join(root, 'code-parse', sample[1]);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, sample[3]);
        return run(process.execPath, [binary, '--human', 'code', 'outline', file], {
          cwd: root,
          env,
          timeout: 60_000,
          systemdControl,
        }).then(
          (output) => ({ ok: true, output }),
          (error) => ({ ok: false, output: `${error.stdout ?? ''}\n${error.stderr ?? ''}` }),
        );
      };
      manifest.grammars = {};
      for (const sample of GRAMMAR_SAMPLES) {
        const [language, , pkg] = sample;
        manifest.grammars[language] = judgeGrammarOutline(
          sample,
          await outline(runInstalled, sample),
          {
            installed: manifest.optionalNative[pkg] === true,
            toolchainFree: Boolean(toolchainFreeImage),
          },
        );
        save();
      }
      if (toolchainFreeImage) {
        // T14665: an image that can build every grammar would pass vacuously.
        manifest.droppedGrammars = assertDroppedGrammarsReported(
          manifest.optionalNative,
          manifest.grammars,
        );
        save();
        if (toolchainImage) {
          // The fix the message names: reinstall with a toolchain present.
          const withToolchain = runInImage(toolchainImage);
          await withToolchain('npm', ['install', '--no-audit', '--no-fund', '--loglevel=warn'], {
            cwd: app,
            env,
            systemdControl,
            timeout: 600_000,
          });
          const restored = {};
          for (const sample of GRAMMAR_SAMPLES) {
            const [language, , pkg] = sample;
            if (!manifest.droppedGrammars.includes(pkg)) continue;
            if (
              ![core, app].some((dir) => existsSync(join(dir, 'node_modules', pkg, 'package.json')))
            )
              throw new Error(`Reinstalling in ${toolchainImage} did not restore ${pkg}`);
            restored[language] = judgeGrammarOutline(sample, await outline(withToolchain, sample), {
              installed: true,
              toolchainFree: false,
            });
          }
          manifest.reinstall = { image: toolchainImage, grammars: restored };
          save();
        }
      }
      manifest.coverage.codeParse = 'verified-tree-sitter-outline';
      manifest.status = 'verified-packed-install';
      save();
      console.log(
        `[packed-smoke] Installed CLI version verified on ${process.platform}/${process.arch}${toolchainFreeImage ? ` in toolchain-free ${toolchainFreeImage}` : ''} (${version}); optional native: ${JSON.stringify(manifest.optionalNative)}; grammars: ${JSON.stringify(manifest.grammars)}; dropped: ${JSON.stringify(manifest.droppedGrammars ?? [])}; reinstall: ${JSON.stringify(manifest.reinstall ?? null)}. Evidence: ${root}`,
      );
      return;
    }
    if (process.env.CLEO_BUILD_AKB_REFERENCE === '1') {
      const core = manifest.packages.find(({ name }) => name === '@cleocode/core');
      assert.equal(core.installed, 'expected-packed-files-byte-verified');
      manifest.reference = await verifyPackedReference(app, root, core.files, systemdControl);
      save();
      console.log(
        `[packed-smoke] AKB reference bytes ${JSON.stringify(manifest.reference.footprint)}`,
      );
    }
    manifest.runtime = await verifyPackedRuntime(app, root, env, { systemdControl });
    manifest.coverage.health = manifest.runtime.health;
    manifest.coverage.studio = 'verified-canonical-task-readback';
    manifest.coverage.embedding = 'verified-installed-native-inference';
    manifest.status = 'verified-packed-runtime';
    save();
    console.log(
      `[packed-smoke] Installed CLI version, Studio task readback and native embedding verified (${version}). Evidence: ${root}`,
    );
  } catch (error) {
    manifest.status = 'failed';
    const runtimePath = join(root, 'runtime.json');
    if (existsSync(runtimePath)) {
      manifest.runtime = JSON.parse(readFileSync(runtimePath, 'utf8'));
      manifest.coverage.health = manifest.runtime.health;
      manifest.coverage.studio = manifest.runtime.studio;
      manifest.coverage.embedding = manifest.runtime.embedding;
    }
    manifest.error = error.message;
    writeFileSync(
      join(root, 'failure.log'),
      `${error.stack ?? error}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`,
    );
    save();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const operation =
    process.argv[2] === '--packed-runtime-worker'
      ? (() => {
          const [app, root, rawDeadline] = process.argv.slice(3);
          const deadlineAt = Number(rawDeadline);
          if (!app || !root || !Number.isSafeInteger(deadlineAt) || Date.now() >= deadlineAt)
            throw new Error('Invalid or expired packed runtime worker context');
          return verifyPackedRuntimeInScope(app, root, { ...process.env }, deadlineAt).then(
            (receipt) => process.stdout.write(JSON.stringify(receipt)),
          );
        })()
      : (() => {
          const flag = (name) =>
            process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ||
            null;
          const image = flag('toolchain-free-image');
          const toolchainImage = flag('toolchain-image');
          if (toolchainImage && !image)
            return Promise.reject(new Error('--toolchain-image needs --toolchain-free-image'));
          return main({
            installOnly: Boolean(image) || process.argv.includes('--install-only'),
            toolchainFreeImage: image,
            toolchainImage,
          });
        })();
  operation.catch((error) => {
    console.error(`[packed-smoke] FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
