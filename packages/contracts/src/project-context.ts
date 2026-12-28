/**
 * Project context — canonical ecosystem detection types.
 *
 * Defines the shape of `.cleo/project-context.json` and the smaller hint
 * envelope consumed by release-flow / spawn-engine / codebase-map analyzers.
 *
 * Type-only: the detector implementation lives in `@cleocode/core/store/
 * project-detect.ts`. Centralising the types here lets any package (release,
 * studio, agents, …) reason about ecosystem signals without importing core.
 *
 * @adr ADR-013
 */

import type { VerificationGate } from './task.js';

/** Detected project ecosystem. Matches the writer in `detectProjectType`. */
export type ProjectType =
  | 'node'
  | 'python'
  | 'rust'
  | 'go'
  | 'ruby'
  | 'java'
  | 'dotnet'
  | 'bash'
  | 'elixir'
  | 'php'
  | 'deno'
  | 'bun'
  | 'unknown';

/** Detected test framework. */
export type TestFramework =
  | 'jest'
  | 'vitest'
  | 'mocha'
  | 'pytest'
  | 'bats'
  | 'cargo'
  | 'go'
  | 'rspec'
  | 'junit'
  | 'playwright'
  | 'cypress'
  | 'ava'
  | 'uvu'
  | 'tap'
  | 'node:test'
  | 'deno'
  | 'bun'
  | 'custom'
  | 'unknown';

/** File-naming convention detected from source files. */
export type FileNamingConvention = 'kebab-case' | 'snake_case' | 'camelCase' | 'PascalCase';

/** Module import style. */
export type ImportStyle = 'esm' | 'commonjs' | 'mixed';

/** Job globs shared by both events, or required separately on the PR head and main. */
export type CiJobRequirements =
  | string[]
  | {
      /** Jobs required on the final PR head's `pull_request` runs. */
      pullRequest: string[];
      /** Jobs required on the merge commit's or a permitted stand-in's `push` runs. */
      push: string[];
    };

/** Required checks and jobs attesting the gates of a `ci:<pr>` atom. */
export interface CiChecksConfig {
  /** Required checks attesting testsPassed. */
  tests?: string[];
  /** Required checks attesting qaPassed. */
  qa?: string[];
  /** Each glob must match jobs that ran and succeeded in the gate's pinned workflows. */
  jobs?: { tests?: CiJobRequirements; qa?: CiJobRequirements };
}

/**
 * Pinned always-running CI scope gate configuration (D11295, T15241).
 *
 * Only a completed `success` run posted by the pinned app and workflow file
 * whose uploaded manifest binds the repository, PR, SHAs, workflow definition
 * SHA, and exact changed paths may emit an explicit `not-applicable` verdict
 * for docs-only diffs outside every code root. Missing, failed, cancelled,
 * pending, unreadable, or classifier-error results stay fail-closed.
 *
 * @task T15241
 */
export interface CiScopeGateConfig {
  /** Check-run (job) name of the always-running scope gate. */
  name: string;
  /** GitHub App slug (e.g. `github-actions`) or numeric app id that MUST post it. */
  app: string | number;
  /** Workflow file path (e.g. `.github/workflows/ci-scope-gate.yml`). */
  workflow: string;
  /** Uploaded artifact name holding `ci-scope-manifest.json` (defaults to `ci-scope-manifest`). */
  artifact?: string;
  /** Optional extra code-root path prefixes (beyond built-in code roots) that never count as docs-only. */
  codeRoots?: string[];
  /** Allow pinned default-branch `workflow_dispatch` historical-SHA backfill runs (defaults to `true`). */
  allowBackfill?: boolean;
}

/**
 * Evidence execution configured per project.
 *
 * @task T12308
 */
export interface ProjectEvidenceContext {
  /**
   * Checkout that `git`/`gh` evidence tools must run in, relative to the CLEO
   * store root (an absolute path is also accepted).
   *
   * Needed only when the store root is not itself a git work tree AND parents
   * more than one repository — CLEO resolves a single nested checkout, and a
   * `commit:` atom whose SHA exists in exactly one sibling, without help.
   */
  gitRoot?: string;
  /**
   * Accept required CI green on a merged PR's merge commit as `testsPassed` /
   * `qaPassed` evidence (`ci:<pr>` atom, owner decision D11149). Only `true`
   * enables it.
   *
   * @task T12634
   */
  ciSatisfies?: boolean;
  /**
   * Gates a probed `deploy:` atom satisfies (T14083). No default: unset or
   * empty, a deploy atom satisfies nothing, and never `testsPassed` unless
   * listed here.
   *
   * @task T14083
   */
  deploySatisfies?: VerificationGate[];
  /**
   * Which required checks attest each gate for `ci:<pr>`. Each list must be a
   * subset of the required-check list; a gate without a list refuses `ci:`.
   *
   * @task T12634
   */
  ciChecks?: CiChecksConfig;
  /**
   * Pinned always-running CI scope gate whose signed-by-run manifest issues
   * explicit `not-applicable` verdicts for docs-only PRs (D11295, T15241).
   *
   * @task T15241
   */
  ciScopeGate?: CiScopeGateConfig;
  /**
   * Repo-relative paths or globs (`path.matchesGlob`, `**` crosses directories)
   * that never count as part of a change when evidence decides its scope —
   * runtime state a tool writes into the checkout, e.g. `.opencode/goals/**`.
   * CLEO's own installed hook files are always excluded (T13135, gh#1805).
   */
  scopeExcludes?: string[];
  /**
   * Globs of TRACKED files a harness rewrites while a run executes (a goal
   * runtime's `run.json`, its ledger), left out of the evidence tree hash so
   * the run cannot stale its own receipt; they stay tracked for history
   * (T13554). Read from the default branch only. A glob that matches the
   * project context, a `goal.yaml`, an oracle or a typed gate's input is
   * refused (E_EVIDENCE_RUNTIME_PATH_PROTECTED). Default: none.
   */
  runtimePaths?: string[];
  /**
   * Further git repositories this project's evidence may come from (an SDK in
   * a separate repository, T14078). A typed gate names one by `repo`; any
   * repository not declared here is refused.
   */
  repositories?: EvidenceRepositoryDeclaration[];
}

/**
 * A git repository outside the project that typed gates may run in (T14078).
 */
export interface EvidenceRepositoryDeclaration {
  /** Name a typed gate's `repo` field uses. */
  name: string;
  /** The checkout's root, relative to the CLEO store root or absolute. */
  path: string;
  /** Why the project's evidence comes from it. */
  purpose: string;
}

/**
 * A required check named in `release.prRequiredWorkflows`, optionally pinned to
 * the GitHub App that must post it and (for a workflow) its workflow file, so a
 * same-named check from another app never counts (T12634).
 */
export interface RequiredCheckPin {
  /** Check-run (job) or workflow name. */
  name: string;
  /** GitHub App slug (e.g. `github-actions`) or numeric app id. */
  app?: string | number;
  /** Workflow file path (e.g. `.github/workflows/ci.yml`). */
  workflow?: string;
  /** Require the final PR head's pull_request run or main's push run; omitted keeps legacy semantics. */
  event?: 'pull_request' | 'push';
}

/** Release and evidence behavior configured per project. */
export interface ProjectReleaseContext {
  /** Branches whose reachable commits may satisfy `commit:` evidence atoms. */
  integrationBranches?: string[];
  /** Required successful checks for `pr:` / `ci:` evidence atoms; an entry may pin its app/workflow. */
  prRequiredWorkflows?: Array<string | RequiredCheckPin>;
  /**
   * The command that deploys main to each environment (T14877), keyed by the
   * environment (`<provider>:<probe host>`, as `cleo doctor` names it) or by
   * provider. `cleo doctor` names it when a deployed SHA trails `origin/main`,
   * and reports a listed environment with no recorded deployment as unknown.
   */
  deployCommands?: Record<string, string>;
  /**
   * A stable `cleo release cut` needs a full test run of the commit's tree at
   * most this many hours old (T16074); a pull request run main took over
   * counts. The jobs are `evidence.ciChecks.jobs.tests`. Unset: no age limit.
   */
  stableFullRunMaxAgeHours?: number;
}

/** Schema-compliant project context for LLM agent consumption. */
export interface ProjectContext {
  schemaVersion: string;
  detectedAt: string;
  projectTypes: ProjectType[];
  primaryType?: ProjectType;
  monorepo: boolean;
  testing?: {
    framework?: TestFramework;
    command?: string;
    /**
     * Affected-scope test command template for `tool:test-affected` (D11150,
     * T12635) and a scope-aware `tool:test` (T12959): `{projects}`,
     * `{filters}`, `{workspaces}` and `{packages}` expand per affected
     * package, e.g. `pnpm exec vitest run {projects}`. When absent, one is
     * derived from a workspace-wide `command` where that is mechanical
     * (`pnpm -r … test`, `npm … test --workspaces`, `turbo run test`; T13125).
     */
    affectedCommand?: string;
    /**
     * `false` makes `tool:test` always run the full suite instead of the
     * affected scope (T12959).
     */
    preferAffected?: boolean;
    testFilePatterns?: string[];
    directories?: {
      unit?: string;
      integration?: string;
    };
  };
  build?: {
    command?: string;
    outputDir?: string;
    /**
     * Globs, relative to the project root, of scripts that run heavy tools:
     * `cleo run` charges them as heavy whatever their content shows (T14162).
     */
    heavyScripts?: string[];
    /**
     * Globs (`path.matchesGlob`), relative to the project root, of build
     * output beyond the built-in `dist/`, `.turbo/`, `coverage/` and
     * `*.tsbuildinfo`: ignored content at or under a match never blocks a
     * worktree's disposal by itself, while any other ignored content still
     * does (T14627). Read from the main checkout. Only plain globs that start
     * with a literal segment count: a wildcard first segment, a segment
     * starting with `.`, braces, brackets and extglobs are refused.
     */
    outputPaths?: string[];
  };
  directories?: {
    source?: string;
    tests?: string;
    docs?: string;
  };
  conventions?: {
    fileNaming?: FileNamingConvention;
    importStyle?: ImportStyle;
    typeSystem?: string;
  };
  llmHints?: {
    preferredTestStyle?: string;
    typeSystem?: string;
    commonPatterns?: string[];
    avoidPatterns?: string[];
  };
  /** Lint command override (T12026). */
  lint?: {
    /** Command to run static analysis / lint checks. */
    command?: string;
  };
  /** Type-check command override (T12026). */
  typecheck?: {
    /** Command to run type checking. */
    command?: string;
  };
  /** Audit command override (T12026). */
  audit?: {
    /** Command to run dependency/module audit checks. */
    command?: string;
  };
  /** Security-scan command override (T12026). JSON key is `security-scan`. */
  'security-scan'?: {
    /** Command to run security vulnerability scanning. */
    command?: string;
  };
  /** Release and evidence behavior for this project. */
  release?: ProjectReleaseContext;
  /** Evidence execution overrides for this project (T12308). */
  evidence?: ProjectEvidenceContext;
}

/**
 * Narrow subset of {@link ProjectContext} consumed by the release engine's
 * workspace discovery and other ecosystem-aware flows. Avoid passing the
 * full {@link ProjectContext} when only the three discriminating fields are
 * needed.
 */
export interface EcosystemHint {
  primaryType?: ProjectType;
  projectTypes?: ProjectType[];
  monorepo?: boolean;
}
