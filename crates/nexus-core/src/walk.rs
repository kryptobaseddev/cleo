//! Finds the files that belong to a project, and says what it left out.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use rayon::prelude::*;

use crate::evidence::FileStatus;
use crate::git::{self, Tracked};
use crate::{LeftOut, ScanError};

/// Folders that hold output or copies of other projects by custom. One that
/// Git tracks is source all the same.
const OUTPUT_FOLDERS: &[&str] = &[
    "dist",
    "build",
    "out",
    "target",
    "coverage",
    "vendor",
    "__pycache__",
    ".venv",
    "venv",
];

const NESTED: &str = "Nested repository requires explicit inclusion";
const COPY: &str = "Untracked project copy requires explicit inclusion";
const HIDDEN: &str = "Names that start with a dot are left out";
const DEPENDENCIES: &str = "Installed dependencies are left out";
const OUTPUT: &str = "Folder of build output that Git does not track";
const BY_GIT: &str = "Ignored by a Git rule";
const NO_GIT: &str = "Git was not found: a tracked file that an ignore rule names is left out";
const BY_CLEO: &str = "Ignored by .cleoignore";

/// A file that belongs to the project.
pub(crate) struct Found {
    pub(crate) path: String,
    pub(crate) absolute: PathBuf,
    pub(crate) size: u64,
    pub(crate) mtime_ms: i64,
}

/// What the walk needs to know.
pub(crate) struct WalkOptions<'a> {
    pub(crate) included: &'a [String],
    pub(crate) git_timeout: Option<Duration>,
    /// Number of files of the last run.
    pub(crate) known_files: Option<usize>,
    pub(crate) is_over: &'a (dyn Fn() -> bool + Sync),
}

/// Ignore files from the top down to a folder.
struct Layer {
    above: Option<Arc<Layer>>,
    rules: Gitignore,
}

/// A repository, or a folder without one.
struct Repository {
    /// Path of the repository below the root, with a final slash.
    prefix: String,
    tracked: Tracked,
    /// Git is not installed, so nothing is known to be tracked.
    without_git: bool,
    /// `.git/info/exclude`, then the global file.
    general: Vec<Gitignore>,
}

struct Folder {
    path: String,
    absolute: PathBuf,
    repository: Arc<Repository>,
    git: Option<Arc<Layer>>,
    cleo: Option<Arc<Layer>>,
    /// The folder is ignored, but Git tracks something in it.
    only_tracked: bool,
    /// The folder is left out, but an included repository stands below it.
    only_included: bool,
}

#[derive(Default)]
struct Listing {
    files: Vec<Found>,
    left_out: Vec<LeftOut>,
    folders: Vec<Folder>,
}

impl Listing {
    fn leave_out(&mut self, path: String, status: FileStatus, reason: impl Into<String>) {
        self.left_out.push(LeftOut {
            path,
            status,
            reason: reason.into(),
        });
    }
}

/// Lists files and gaps, each sorted by path.
pub(crate) fn walk(
    root: &Path,
    options: &WalkOptions<'_>,
) -> Result<(Vec<Found>, Vec<LeftOut>), ScanError> {
    let unusable = |error| ScanError::Root {
        message: format!("{} cannot be read as a folder: {error}", root.display()),
    };
    // The folders above are asked for a repository, so they need their names.
    let absolute = std::path::absolute(root).map_err(unusable)?;
    fs::read_dir(&absolute).map_err(unusable)?;
    let root = absolute.as_path();
    let mut all = Listing {
        folders: vec![top_folder(root, options)?],
        ..Listing::default()
    };
    let mut reached: Vec<String> = Vec::new();
    while !all.folders.is_empty() {
        let folders = std::mem::take(&mut all.folders);
        reached.extend(
            folders
                .iter()
                .filter(|folder| options.included.contains(&folder.path))
                .map(|folder| folder.path.clone()),
        );
        let listings: Vec<Listing> = folders
            .par_iter()
            .map(|folder| {
                if (options.is_over)() {
                    Ok(Listing::default())
                } else {
                    list(folder, options)
                }
            })
            .collect::<Result<_, _>>()?;
        for listing in listings {
            all.files.extend(listing.files);
            all.left_out.extend(listing.left_out);
            all.folders.extend(listing.folders);
        }
    }
    for path in options.included {
        if !reached.contains(path) {
            let reason = "Included repository was not found";
            all.leave_out(path.clone(), FileStatus::Failed, reason);
        }
    }
    all.files
        .sort_unstable_by(|one, other| one.path.cmp(&other.path));
    all.left_out.sort_by(|one, other| one.path.cmp(&other.path));
    Ok((all.files, all.left_out))
}

/// The root with the rules of the repository around it.
fn top_folder(root: &Path, options: &WalkOptions<'_>) -> Result<Folder, ScanError> {
    let top = root.ancestors().find(|folder| git::is_repository(folder));
    let mut rules = None;
    if let Some(top) = top {
        let mut between: Vec<&Path> = root
            .ancestors()
            .skip(1)
            .take_while(|folder| folder.starts_with(top))
            .collect();
        between.reverse();
        for folder in between {
            rules = with_rules(rules, folder, ".gitignore");
        }
    }
    Ok(Folder {
        path: String::new(),
        absolute: root.to_path_buf(),
        repository: Arc::new(open_repository(root, top, String::new(), options)?),
        git: rules,
        cleo: None,
        only_tracked: false,
        only_included: false,
    })
}

fn open_repository(
    folder: &Path,
    top: Option<&Path>,
    prefix: String,
    options: &WalkOptions<'_>,
) -> Result<Repository, ScanError> {
    let Some(top) = top else {
        return Ok(Repository {
            prefix,
            tracked: Tracked::default(),
            without_git: false,
            general: Vec::new(),
        });
    };
    let tracked = git::tracked(
        folder,
        git::time_limit(options.git_timeout, options.known_files),
    )?;
    let without_git = tracked.is_none();
    let limit = git::time_limit(options.git_timeout, Some(0));
    let global = git::global_excludes(folder, limit)?;
    let own = common_folder(top).join("info").join("exclude");
    let general = [Some(own), global]
        .into_iter()
        .flatten()
        .filter(|file| file.is_file())
        .map(|file| read_rules(top, &file))
        .collect();
    Ok(Repository {
        prefix,
        tracked: tracked.unwrap_or_default(),
        without_git,
        general,
    })
}

/// The `.git` folder that a repository shares with its linked worktrees.
fn common_folder(top: &Path) -> PathBuf {
    let git = top.join(".git");
    let own = fs::read_to_string(&git)
        .ok()
        .and_then(|text| {
            text.strip_prefix("gitdir:")
                .map(|path| top.join(path.trim()))
        })
        .unwrap_or(git);
    fs::read_to_string(own.join("commondir")).map_or(own.clone(), |path| own.join(path.trim()))
}

/// Reads an ignore file. Patterns that Git would not understand are skipped.
fn read_rules(folder: &Path, file: &Path) -> Gitignore {
    let mut builder = GitignoreBuilder::new(folder);
    let _ = builder.add(file);
    builder.build().unwrap_or_else(|_| Gitignore::empty())
}

fn with_rules(above: Option<Arc<Layer>>, folder: &Path, name: &str) -> Option<Arc<Layer>> {
    let file = folder.join(name);
    if !file.is_file() {
        return above;
    }
    let rules = read_rules(folder, &file);
    Some(Arc::new(Layer { above, rules }))
}

/// Asks the ignore files from the nearest to the farthest. The first that
/// knows the path decides: `Some(true)` ignores it, `Some(false)` keeps it.
fn decide(mut layer: Option<&Arc<Layer>>, path: &Path, is_folder: bool) -> Option<bool> {
    while let Some(one) = layer {
        if let Some(decision) = decision(&one.rules, path, is_folder) {
            return Some(decision);
        }
        layer = one.above.as_ref();
    }
    None
}

fn decision(rules: &Gitignore, path: &Path, is_folder: bool) -> Option<bool> {
    match rules.matched(path, is_folder) {
        Match::None => None,
        Match::Ignore(_) => Some(true),
        Match::Whitelist(_) => Some(false),
    }
}

struct Verdict {
    by_cleo: bool,
    by_git: bool,
}

impl Folder {
    fn verdict(&self, path: &Path, is_folder: bool) -> Verdict {
        let cleo = decide(self.cleo.as_ref(), path, is_folder);
        let git = || {
            decide(self.git.as_ref(), path, is_folder)
                .or_else(|| {
                    self.repository
                        .general
                        .iter()
                        .find_map(|one| decision(one, path, is_folder))
                })
                .unwrap_or(false)
        };
        // `!name` in .cleoignore takes back what a Git rule ignores.
        Verdict {
            by_cleo: cleo == Some(true),
            by_git: cleo.is_none() && git(),
        }
    }

    fn is_tracked(&self, path: &str, is_folder: bool) -> bool {
        let Some(path) = path.strip_prefix(&self.repository.prefix) else {
            return false;
        };
        let tracked = &self.repository.tracked;
        if is_folder {
            tracked.has_folder(path)
        } else {
            tracked.has_file(path)
        }
    }
}

fn list(folder: &Folder, options: &WalkOptions<'_>) -> Result<Listing, ScanError> {
    let mut listing = Listing::default();
    let prefix = folder.repository.prefix.trim_end_matches('/');
    if folder.repository.without_git && folder.path == prefix {
        // Files are only left out by this, never taken in by mistake.
        let path = if prefix.is_empty() { "." } else { prefix };
        listing.leave_out(path.to_owned(), FileStatus::Failed, NO_GIT);
    }
    let entries = match fs::read_dir(&folder.absolute) {
        Ok(entries) => entries,
        Err(error) => {
            let reason = format!("The folder cannot be read: {error}");
            listing.leave_out(folder.path.clone(), FileStatus::Failed, reason);
            return Ok(listing);
        }
    };
    let here = Folder {
        path: folder.path.clone(),
        absolute: folder.absolute.clone(),
        repository: Arc::clone(&folder.repository),
        git: with_rules(folder.git.clone(), &folder.absolute, ".gitignore"),
        cleo: with_rules(folder.cleo.clone(), &folder.absolute, ".cleoignore"),
        ..*folder
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                let reason = format!("The folder was not read to its end: {error}");
                listing.leave_out(folder.path.clone(), FileStatus::Failed, reason);
                break;
            }
        };
        let name = entry.file_name();
        let path = |name: &str| {
            if folder.path.is_empty() {
                name.to_owned()
            } else {
                format!("{}/{name}", folder.path)
            }
        };
        let Some(name) = name.to_str() else {
            let reason = "The name is not valid Unicode";
            listing.leave_out(path(&name.to_string_lossy()), FileStatus::Failed, reason);
            continue;
        };
        let path = path(name);
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => {
                list_folder(&here, name, path, entry.path(), options, &mut listing)?;
            }
            Ok(kind) => list_file(
                &here,
                name,
                path,
                entry.path(),
                kind.is_symlink(),
                &mut listing,
            ),
            Err(error) => {
                let reason = format!("The entry cannot be read: {error}");
                listing.leave_out(path, FileStatus::Failed, reason);
            }
        }
    }
    Ok(listing)
}

fn list_folder(
    parent: &Folder,
    name: &str,
    path: String,
    absolute: PathBuf,
    options: &WalkOptions<'_>,
    listing: &mut Listing,
) -> Result<(), ScanError> {
    let child = |only_tracked, only_included| Folder {
        path: path.clone(),
        absolute: absolute.clone(),
        repository: Arc::clone(&parent.repository),
        git: parent.git.clone(),
        cleo: parent.cleo.clone(),
        only_tracked,
        only_included,
    };
    if options.included.contains(&path) {
        let mut folder = child(false, false);
        if git::is_repository(&absolute) {
            let prefix = format!("{path}/");
            let repository = open_repository(&absolute, Some(&absolute), prefix, options)?;
            folder.repository = Arc::new(repository);
            folder.git = None;
        }
        listing.folders.push(folder);
        return Ok(());
    }
    let leads_on = options.included.iter().any(|one| {
        one.strip_prefix(&path)
            .is_some_and(|rest| rest.starts_with('/'))
    });
    if parent.only_included {
        listing.folders.extend(leads_on.then(|| child(false, true)));
        return Ok(());
    }
    let is_tracked = parent.is_tracked(&path, true);
    let verdict = parent.verdict(&absolute, true);
    let reason = if name == "node_modules" {
        Some(DEPENDENCIES)
    } else if name.starts_with('.') {
        Some(HIDDEN)
    } else if absolute.join(".git").symlink_metadata().is_ok() {
        Some(NESTED)
    } else if verdict.by_cleo {
        Some(BY_CLEO)
    } else if is_tracked {
        None
    } else if OUTPUT_FOLDERS.contains(&name) {
        Some(OUTPUT)
    } else if verdict.by_git || parent.only_tracked {
        Some(BY_GIT)
    } else if absolute.join(".cleo").is_dir() {
        Some(COPY)
    } else {
        None
    };
    if let Some(reason) = reason {
        listing.folders.extend(leads_on.then(|| child(false, true)));
        listing.leave_out(path, FileStatus::Excluded, reason);
        return Ok(());
    }
    let only_tracked = parent.only_tracked || verdict.by_git;
    let folder = child(only_tracked, false);
    listing.folders.push(folder);
    Ok(())
}

fn list_file(
    parent: &Folder,
    name: &str,
    path: String,
    absolute: PathBuf,
    is_link: bool,
    listing: &mut Listing,
) {
    if parent.only_included {
        return;
    }
    let verdict = parent.verdict(&absolute, false);
    let reason = if name.starts_with('.') {
        Some(HIDDEN)
    } else if verdict.by_cleo {
        Some(BY_CLEO)
    } else if (verdict.by_git || parent.only_tracked) && !parent.is_tracked(&path, false) {
        Some(BY_GIT)
    } else {
        None
    };
    if let Some(reason) = reason {
        return listing.leave_out(path, FileStatus::Excluded, reason);
    }
    let data = match fs::metadata(&absolute) {
        Ok(data) => data,
        Err(_) if is_link => {
            return listing.leave_out(path, FileStatus::Excluded, "Dangling symbolic link");
        }
        Err(error) => {
            let reason = format!("The file cannot be read: {error}");
            return listing.leave_out(path, FileStatus::Failed, reason);
        }
    };
    if data.is_dir() {
        let reason = "Symbolic link to a folder is not followed";
        return listing.leave_out(path, FileStatus::Excluded, reason);
    }
    if !data.is_file() {
        // Reading a pipe or device could wait for ever.
        return listing.leave_out(path, FileStatus::Excluded, "Not a regular file");
    }
    let mtime_ms = data
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|time| i64::try_from(time.as_millis()).ok())
        .unwrap_or(0);
    listing.files.push(Found {
        path,
        absolute,
        size: data.len(),
        mtime_ms,
    });
}
