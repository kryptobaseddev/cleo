//! The little that only Git knows: which files it tracks.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use rustc_hash::FxHashSet;

use crate::ScanError;

/// Time for one call without work, in milliseconds.
const BASE_MS: u64 = 5_000;
/// A call gets one more millisecond for each path, up to this many.
const MAX_PATHS: u64 = 10_000;
/// The one retry gets this many times as long: a slow disk or a busy machine.
const RETRY_FACTOR: u32 = 4;
/// Name of the setting, for the message. The host reads it, not this crate.
const SETTING: &str = "CLEO_NEXUS_GIT_TIMEOUT_MS";

/// Paths that Git tracks below a folder.
#[derive(Default)]
pub(crate) struct Tracked {
    files: FxHashSet<Box<str>>,
    folders: FxHashSet<Box<str>>,
}

impl Tracked {
    fn from_list(list: &[u8]) -> Self {
        let mut tracked = Self::default();
        for path in list
            .split(|byte| *byte == 0)
            .filter_map(|path| std::str::from_utf8(path).ok())
        {
            if path.is_empty() {
                continue;
            }
            tracked.files.insert(path.into());
            let mut folder = path;
            while let Some((above, _)) = folder.rsplit_once('/') {
                if !tracked.folders.insert(above.into()) {
                    break;
                }
                folder = above;
            }
        }
        tracked
    }

    pub(crate) fn has_file(&self, path: &str) -> bool {
        self.files.contains(path)
    }

    /// Says whether any tracked file stands below a folder.
    pub(crate) fn has_folder(&self, path: &str) -> bool {
        self.folders.contains(path)
    }
}

/// Time for a call that covers so many paths.
pub(crate) fn time_limit(setting: Option<Duration>, paths: Option<usize>) -> Duration {
    setting.unwrap_or_else(|| {
        let paths = paths.map_or(MAX_PATHS, |paths| (paths as u64).min(MAX_PATHS));
        Duration::from_millis(BASE_MS + paths)
    })
}

/// Says whether a folder is the top of a repository or linked worktree.
pub(crate) fn is_repository(folder: &Path) -> bool {
    let git = folder.join(".git");
    git.is_file() || git.join("HEAD").exists()
}

/// Lists what Git tracks below `root`.
pub(crate) fn tracked(root: &Path, limit: Duration) -> Result<Tracked, ScanError> {
    run(root, &["ls-files", "-z", "--cached"], limit).map(|list| Tracked::from_list(&list))
}

/// File with the ignore rules of the user, wherever the settings name it.
pub(crate) fn global_excludes(root: &Path, limit: Duration) -> Result<Option<PathBuf>, ScanError> {
    let args = [
        "config",
        "--path",
        "--default",
        "",
        "--get",
        "core.excludesFile",
    ];
    let text = run(root, &args, limit)?;
    let text = String::from_utf8_lossy(&text);
    let text = text.trim();
    if !text.is_empty() {
        return Ok(Some(root.join(text)));
    }
    // Git's own default when nothing is set.
    let home = std::env::home_dir().map(|home| home.join(".config"));
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or(home);
    Ok(base.map(|base| base.join("git").join("ignore")))
}

fn run(root: &Path, args: &[&str], limit: Duration) -> Result<Vec<u8>, ScanError> {
    let retry = limit.saturating_mul(RETRY_FACTOR);
    for limit in [limit, retry] {
        if let Some(output) = attempt(root, args, limit)? {
            return Ok(output);
        }
    }
    Err(ScanError::Git {
        message: format!(
            "`git {}` gave no answer in {} ms, and none in {} ms when asked again. \
             Set {SETTING} to allow more time",
            args.join(" "),
            limit.as_millis(),
            retry.as_millis()
        ),
    })
}

/// Runs Git once. `None` when the time was over.
fn attempt(root: &Path, args: &[&str], limit: Duration) -> Result<Option<Vec<u8>>, ScanError> {
    let failed = |what: String| ScanError::Git {
        message: format!("`git {}` failed: {what}", args.join(" ")),
    };
    let mut command = Command::new("git");
    command.arg("-C").arg(root).args(args);
    // A hook sets these for its own repository; here another one is asked.
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_PREFIX",
        "GIT_COMMON_DIR",
    ] {
        command.env_remove(name);
    }
    command.env("GIT_OPTIONAL_LOCKS", "0");
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| failed(error.to_string()))?;
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(failed("its output could not be read".to_owned()));
    };
    // Both pipes are emptied while waiting, or a long list would block Git.
    let output = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let errors = thread::spawn(move || {
        let mut text = Vec::new();
        let _ = stderr.read_to_end(&mut text);
        text
    });
    let start = Instant::now();
    let mut pause = Duration::from_micros(200);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() >= limit => {
                // The readers end with the pipes; a child of Git may hold
                // them, so nobody waits for them here.
                let _ = child.kill();
                let _ = child.wait();
                return Ok(None);
            }
            Ok(None) => {
                thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(5));
            }
            Err(error) => return Err(failed(error.to_string())),
        }
    };
    if !status.success() {
        let text = errors.join().unwrap_or_default();
        return Err(failed(String::from_utf8_lossy(&text).trim().to_owned()));
    }
    match output.join() {
        Ok(Ok(bytes)) => Ok(Some(bytes)),
        Ok(Err(error)) => Err(failed(error.to_string())),
        Err(_) => Err(failed("its output could not be read".to_owned())),
    }
}
