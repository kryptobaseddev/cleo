// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Worktree-aware project root and store resolution for `cleo-store`
//! (ADR-101 Stage 1 slice 2, T15414).
//!
//! Mirrors the provable read-only paths of `packages/core/src/project-scope.ts`
//! (`getProjectRoot`, `validateProjectRoot`, `isGitLinkedCheckout`,
//! `_resolveMainRepoFromGitlink`, `resolveStoreOwnerRoot`),
//! `packages/core/src/paths.ts` (`resolveCleoDir`, `runWithWorktreeScopeFromEnv`),
//! and `packages/core/src/store/worktree-build-guard.ts` (`linkedWorktreeRootOf`).
//!
//! Any wrong-project, ambiguous, or override case (`CLEO_DIR`, `CLEO_ROOT`,
//! `CLEO_PROJECT_ROOT`, bare repositories, bare-repo worktrees, submodules,
//! `.cleo-moved.json` tombstones, invalid roots, or mismatched parent `.cleo/`
//! directories) returns `None` so the native front door falls back to Node
//! before emitting any stdout bytes.

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

/// Resolved store directory, display root, and linked worktree identity for
/// native read-only commands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectPaths {
    /// Absolute path to the owning project's `.cleo` directory (`<mainRepo>/.cleo`).
    pub cleo_dir: PathBuf,
    /// Absolute project root (`getProjectRoot()` in Node; matches `wt_path` under
    /// `CLEO_WORKTREE_ROOT`, else `<mainRepo>` for linked worktrees or checkout root).
    pub project_root: PathBuf,
    /// Display `meta.projectRoot` string (home-collapsed as `~/...`), matching
    /// Node's `createCliMeta` (`packages/core/src/output.ts`).
    pub display_root: Option<String>,
    /// Canonical linked git worktree root containing the caller's `cwd`, if
    /// any (`linkedWorktreeRootOf(process.cwd())` in `worktree-build-guard.ts`),
    /// used to construct the `worktree:<realpath>` terminal binding key.
    pub caller_worktree_root: Option<PathBuf>,
}

/// Classification of `<dir>/.git`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum GitEntry {
    None,
    Directory,
    Symlink,
    Gitlink(PathBuf),
    UnparseableFile,
}

/// Lexically resolve `target` against `base`, matching Node's `path.resolve`.
#[must_use]
pub fn resolve_path_lexical(base: &Path, target: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    let iter = if target.is_absolute() {
        target.components().collect::<Vec<_>>()
    } else {
        base.components().chain(target.components()).collect()
    };
    for comp in iter {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                // Pop a normal component if present; never pop past RootDir.
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

/// Collapse `root` against `home` as `~/...`, matching `createCliMeta` in
/// `packages/core/src/output.ts`.
#[must_use]
pub fn collapse_home(root: &Path, home: Option<&Path>) -> Option<String> {
    let root_str = root.to_str()?;
    if let Some(home) = home
        && let Some(home_str) = home.to_str()
        && !home_str.is_empty()
        && let Some(rest) = root_str.strip_prefix(home_str)
        && rest.starts_with('/')
    {
        return Some(format!("~{rest}"));
    }
    Some(root_str.to_owned())
}

/// Inspect `<dir>/.git` without following symlinks on the `.git` entry itself.
fn inspect_git_entry(dir: &Path) -> GitEntry {
    let git_path = dir.join(".git");
    let Ok(meta) = std::fs::symlink_metadata(&git_path) else {
        return GitEntry::None;
    };
    if meta.file_type().is_symlink() {
        return GitEntry::Symlink;
    }
    if meta.is_dir() {
        return GitEntry::Directory;
    }
    if !meta.is_file() {
        return GitEntry::UnparseableFile;
    }
    let Ok(raw) = std::fs::read_to_string(&git_path) else {
        return GitEntry::UnparseableFile;
    };
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("gitdir:") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                return GitEntry::Gitlink(resolve_path_lexical(dir, Path::new(trimmed)));
            }
        }
    }
    GitEntry::UnparseableFile
}

/// Whether a git config file at `<git_dir>/config` sets `bare = true` inside
/// its `[core]` section (matching `bareRepositoryOfWorktree` in
/// `packages/core/src/project-scope.ts`).
fn is_bare_git_config(git_dir: &Path) -> bool {
    let Ok(cfg) = std::fs::read_to_string(git_dir.join("config")) else {
        return false;
    };
    let mut in_core = false;
    for line in cfg.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_core = trimmed.eq_ignore_ascii_case("[core]");
            continue;
        }
        if in_core
            && let Some((k, v)) = trimmed.split_once('=')
            && k.trim().eq_ignore_ascii_case("bare")
            && v.trim().eq_ignore_ascii_case("true")
        {
            return true;
        }
    }
    false
}

/// Whether `dir` is a bare git repository (`HEAD` + `config` + `objects/`), a
/// bare-worktree hub (`.bare`), or has a `.git/` directory configured with
/// `core.bare = true`.
#[must_use]
pub fn is_bare_git_dir(dir: &Path) -> bool {
    if std::fs::symlink_metadata(dir.join(".bare")).is_ok() {
        return true;
    }
    if dir.join("HEAD").is_file() && dir.join("config").is_file() && dir.join("objects").is_dir() {
        return true;
    }
    matches!(inspect_git_entry(dir), GitEntry::Directory) && is_bare_git_config(&dir.join(".git"))
}

/// Report whether `dir` is the root of a linked git worktree.
///
/// Matches `isGitLinkedCheckout` in `packages/core/src/project-scope.ts`:
/// returns `true` when `.git` is a gitlink file whose `gitdir` lies under
/// `<common>/worktrees/`, or conservatively when `.git` is an unparseable file.
#[must_use]
pub fn is_git_linked_checkout(dir: &Path) -> bool {
    match inspect_git_entry(dir) {
        GitEntry::Gitlink(gitdir) => {
            gitdir.parent().and_then(Path::file_name) == Some(OsStr::new("worktrees"))
        }
        GitEntry::UnparseableFile => true,
        GitEntry::None | GitEntry::Directory | GitEntry::Symlink => false,
    }
}

/// Canonical root of the linked git worktree containing `path`, or `None` when
/// the nearest enclosing checkout is a main checkout or there is none.
///
/// Mirrors `linkedWorktreeRootOf` in
/// `packages/core/src/store/worktree-build-guard.ts` so `worktree:<root>`
/// binding keys match Node byte-for-byte (including symlink canonicalization
/// such as `/var` -> `/private/var` on macOS).
#[must_use]
pub fn linked_worktree_root_of(path: &Path) -> Option<PathBuf> {
    let mut dir =
        std::fs::canonicalize(path).unwrap_or_else(|_| resolve_path_lexical(Path::new("/"), path));
    loop {
        if is_git_linked_checkout(&dir) {
            return Some(dir);
        }
        if std::fs::symlink_metadata(dir.join(".git")).is_ok() {
            return None;
        }
        let parent = dir.parent()?;
        if parent == dir {
            return None;
        }
        dir = parent.to_path_buf();
    }
}

/// Return `true` when `dir` holds a `.cleo-moved.json` relocation tombstone.
///
/// Any presence — valid or invalid — forces a fallback to Node so
/// `E_PROJECT_MOVED` or `W_TOMBSTONE_IGNORED` is emitted identically (T12558).
#[must_use]
pub fn has_project_tombstone(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir.join(".cleo-moved.json")).is_ok()
}

/// Validate `candidate` identically to `validateProjectRoot` in
/// `packages/core/src/project-scope.ts`:
///
/// - `.cleo/` must exist as a directory.
/// - `candidate` must not be a bare repo, a `.git` symlink, or a linked
///   worktree gitlink.
/// - Primary path: `.cleo/project-info.json` parses as a JSON object with a
///   non-empty string `projectId`.
/// - Tracked/legacy path: `candidate/.git` is a real directory (and `CLEO_DEBUG`
///   is unset so no legacy fallback stderr warning is ever suppressed).
#[must_use]
pub fn validate_project_root(candidate: &Path, cleo_debug: bool) -> bool {
    let cleo_dir = candidate.join(".cleo");
    if !cleo_dir.is_dir() {
        return false;
    }
    if is_bare_git_dir(candidate) {
        return false;
    }
    let git_entry = inspect_git_entry(candidate);
    if matches!(
        git_entry,
        GitEntry::Gitlink(_) | GitEntry::UnparseableFile | GitEntry::Symlink
    ) {
        return false;
    }

    // Primary path: `.cleo/project-info.json` with a non-empty string `projectId`.
    let info_path = cleo_dir.join("project-info.json");
    if let Ok(raw) = std::fs::read_to_string(&info_path)
        && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw)
        && parsed
            .get("projectId")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|s| !s.is_empty())
    {
        return true;
    }

    // Tracked-id / legacy fallback path requires a real `.git/` directory.
    // When `CLEO_DEBUG` is set, bail out to Node so the legacy fallback debug
    // warning is never suppressed.
    if cleo_debug {
        return false;
    }
    matches!(git_entry, GitEntry::Directory)
}

/// Resolve the owning main repository root from a linked git worktree.
///
/// Mirrors `_resolveMainRepoFromGitlink` in `packages/core/src/project-scope.ts`
/// on the provable non-bare `.git` layout. Rejects bare repositories
/// (`<bare>.git/worktrees/<name>` and `.bare`), submodules
/// (`<super>/.git/modules/<name>`), unparseable gitlinks, tombstoned main
/// repos, and main repos that fail `validate_project_root` or lack
/// `.cleo/cleo.db`.
#[must_use]
pub fn resolve_main_repo_from_gitlink(gitlink_dir: &Path, cleo_debug: bool) -> Option<PathBuf> {
    let GitEntry::Gitlink(gitdir) = inspect_git_entry(gitlink_dir) else {
        return None;
    };
    let worktrees_dir = gitdir.parent()?;
    if worktrees_dir.file_name() != Some(OsStr::new("worktrees")) {
        return None;
    }
    let common_dir = worktrees_dir.parent()?;
    // Only `<main>/.git/worktrees/<name>` (non-bare) is proven natively; bare
    // repos (`app.git`, `.bare`) and submodule worktrees fall back to Node.
    if common_dir.file_name() != Some(OsStr::new(".git")) || is_bare_git_config(common_dir) {
        return None;
    }
    let main_repo = common_dir.parent()?;
    if has_project_tombstone(main_repo) {
        return None;
    }
    if !validate_project_root(main_repo, cleo_debug) {
        return None;
    }
    if !main_repo.join(".cleo").join("cleo.db").is_file() {
        return None;
    }
    Some(main_repo.to_path_buf())
}

/// Check whether two paths refer to the same directory (canonicalizing when
/// possible so macOS `/var` vs `/private/var` compares equal).
fn same_dir(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

/// Check that no ancestor strictly above `worktree_dir` (below `/` and `home`)
/// holds a `.cleo/` belonging to a DIFFERENT project than `main_repo` or a
/// `.cleo-moved.json` tombstone.
///
/// When a linked worktree has no `.cleo/` of its own, Node's `resolveCleoDir`
/// runs `_findCleoDirRoot` before its gitlink walk: if an unrelated ancestor
/// holds `.cleo/`, `resolveCleoDir` and `getProjectRoot` would diverge. If the
/// nearest ancestor `.cleo/` IS `main_repo` itself (e.g. `<main>/.claude/worktrees/wt1`),
/// both resolvers agree on `main_repo`.
fn ancestors_above_worktree_safe(
    worktree_dir: &Path,
    main_repo: &Path,
    home: Option<&Path>,
) -> bool {
    let mut cur = worktree_dir.parent();
    while let Some(dir) = cur {
        if dir.parent().is_none() || Some(dir) == home {
            break;
        }
        if has_project_tombstone(dir) {
            return false;
        }
        if dir.join(".cleo").is_dir() {
            return same_dir(dir, main_repo);
        }
        cur = dir.parent();
    }
    true
}

/// Resolve the project `.cleo` directory and display root from the live process
/// environment and working directory.
///
/// Returns `None` whenever native resolution cannot be proven identical to
/// Node's `getProjectRoot` + `resolveCleoDir` + `assertStorePathIsNotWorktreeResident`.
#[must_use]
pub fn resolve_project_paths() -> Option<ProjectPaths> {
    let cwd = std::env::current_dir().ok()?;
    let home = std::env::var_os("HOME").map(PathBuf::from);
    resolve_project_paths_with_env(&cwd, home.as_deref(), &|k| std::env::var(k).ok())
}

/// Same as [`resolve_project_paths`], with injectable `cwd`, `home`, and
/// environment reader for deterministic unit and integration tests.
#[must_use]
pub fn resolve_project_paths_with_env<F>(
    cwd: &Path,
    home: Option<&Path>,
    get_env: &F,
) -> Option<ProjectPaths>
where
    F: Fn(&str) -> Option<String>,
{
    // Disallowed overrides always fall back to Node (AC1 / AC4):
    // - `CLEO_DIR` pins the store directly and diverges across resolvers.
    // - `CLEO_ROOT` / `CLEO_PROJECT_ROOT` bypass getProjectRoot walk while
    //   resolveCleoDir does not read them.
    // - `CLEO_ALLOW_WORKTREE_DB_CREATE` emits an audited stderr banner.
    // - `CLEO_PATHS_STRICT=1` enforces strict walk-up refusal.
    for var in [
        "CLEO_DIR",
        "CLEO_ROOT",
        "CLEO_PROJECT_ROOT",
        "CLEO_ALLOW_WORKTREE_DB_CREATE",
    ] {
        if get_env(var).is_some_and(|v| !v.is_empty()) {
            return None;
        }
    }
    if get_env("CLEO_PATHS_STRICT").as_deref() == Some("1") {
        return None;
    }

    let cleo_debug = get_env("CLEO_DEBUG").is_some_and(|v| !v.is_empty());
    let caller_worktree_root = linked_worktree_root_of(cwd);

    // 1. Explicit `CLEO_WORKTREE_ROOT` (Node `runWithWorktreeScopeFromEnv` ->
    //    `worktreeScope.run`): `getProjectRoot()` returns `wt_root` verbatim
    //    for `meta.projectRoot`, while `resolveCleoDir()` maps `wt_root`
    //    through `resolveStoreOwnerRoot(wt_root)` to the owning `.cleo/`.
    if let Some(wt_raw) = get_env("CLEO_WORKTREE_ROOT").filter(|v| !v.is_empty()) {
        let wt_path = Path::new(&wt_raw);
        // Require a canonical/normalized absolute path with no trailing slash
        // or relative segments so `wt_raw` matches `resolve(wt_raw)` verbatim.
        if !wt_path.is_absolute()
            || (wt_raw.len() > 1 && wt_raw.ends_with('/'))
            || resolve_path_lexical(cwd, wt_path) != wt_path
            || !wt_path.is_dir()
        {
            return None;
        }
        if has_project_tombstone(wt_path) || is_bare_git_dir(wt_path) {
            return None;
        }
        if is_git_linked_checkout(wt_path) {
            let main_repo = resolve_main_repo_from_gitlink(wt_path, cleo_debug)?;
            return Some(ProjectPaths {
                cleo_dir: main_repo.join(".cleo"),
                project_root: wt_path.to_path_buf(),
                display_root: collapse_home(wt_path, home),
                caller_worktree_root,
            });
        }
        if !validate_project_root(wt_path, cleo_debug) || !wt_path.join(".cleo/cleo.db").is_file() {
            return None;
        }
        return Some(ProjectPaths {
            cleo_dir: wt_path.join(".cleo"),
            project_root: wt_path.to_path_buf(),
            display_root: collapse_home(wt_path, home),
            caller_worktree_root,
        });
    }

    // 2. Walk ancestors from `cwd` toward `/` (stopping before `/` and `$HOME`).
    let mut found_root: Option<&Path> = None;

    for dir in cwd.ancestors() {
        if dir.parent().is_none() || Some(dir) == home {
            break;
        }
        if has_project_tombstone(dir) || is_bare_git_dir(dir) {
            return None;
        }
        let git_entry = inspect_git_entry(dir);
        if matches!(git_entry, GitEntry::Symlink) {
            return None;
        }

        if let Some(candidate) = found_root {
            // Confirm no enclosing ancestor above a non-.git project root is a
            // linked/bare worktree or submodule gitlink. Stop once we hit a
            // real `.git/` directory boundary.
            if matches!(git_entry, GitEntry::Gitlink(_) | GitEntry::UnparseableFile) {
                return None;
            }
            if matches!(git_entry, GitEntry::Directory) {
                return Some(ProjectPaths {
                    cleo_dir: candidate.join(".cleo"),
                    project_root: candidate.to_path_buf(),
                    display_root: collapse_home(candidate, home),
                    caller_worktree_root,
                });
            }
            continue;
        }

        // Linked git worktree: both `getProjectRoot` and `resolveCleoDir`
        // resolve the gitlink to the owning main repository.
        if is_git_linked_checkout(dir) {
            let main_repo = resolve_main_repo_from_gitlink(dir, cleo_debug)?;
            if !dir.join(".cleo").is_dir() && !ancestors_above_worktree_safe(dir, &main_repo, home)
            {
                return None;
            }
            return Some(ProjectPaths {
                cleo_dir: main_repo.join(".cleo"),
                project_root: main_repo.clone(),
                display_root: collapse_home(&main_repo, home),
                caller_worktree_root,
            });
        }

        // Non-worktree gitlink (e.g. submodule or `--separate-git-dir`): let
        // Node handle its own repository rules.
        if matches!(git_entry, GitEntry::Gitlink(_)) {
            return None;
        }

        if dir.join(".cleo").is_dir() {
            if !validate_project_root(dir, cleo_debug) || !dir.join(".cleo/cleo.db").is_file() {
                return None;
            }
            if matches!(git_entry, GitEntry::Directory) {
                return Some(ProjectPaths {
                    cleo_dir: dir.join(".cleo"),
                    project_root: dir.to_path_buf(),
                    display_root: collapse_home(dir, home),
                    caller_worktree_root,
                });
            }
            found_root = Some(dir);
            continue;
        }

        // Real `.git/` without `.cleo/` stops the walk (Node throws E_NOT_INITIALIZED).
        if matches!(git_entry, GitEntry::Directory) {
            return None;
        }
    }

    found_root.map(|root| ProjectPaths {
        cleo_dir: root.join(".cleo"),
        project_root: root.to_path_buf(),
        display_root: collapse_home(root, home),
        caller_worktree_root,
    })
}
