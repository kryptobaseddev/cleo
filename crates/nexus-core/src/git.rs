//! The little that only Git knows: which files it tracks.

use std::io::{ErrorKind, Read};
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

/// How a call of Git is run.
#[derive(Clone, Copy)]
pub(crate) struct Call<'a> {
    pub(crate) root: &'a Path,
    pub(crate) limit: Duration,
    /// The host has ended the run.
    pub(crate) is_over: &'a (dyn Fn() -> bool + Sync),
}

/// Lists what Git tracks below the root. `None` when Git is not installed.
pub(crate) fn tracked(call: Call<'_>) -> Result<Option<Tracked>, ScanError> {
    let list = run(call, &["ls-files", "-z", "--cached"])?;
    Ok(list.map(|list| Tracked::from_list(&list)))
}

/// Settings of Git that decide what is ignored.
#[derive(Default)]
pub(crate) struct Settings {
    /// File with the ignore rules of the user.
    pub(crate) excludes: Option<PathBuf>,
    /// Rules do not tell capital and small letters apart.
    pub(crate) ignore_case: bool,
}

/// Asks Git for its settings, in one call. Without Git they are what Git takes
/// when nothing is set.
pub(crate) fn settings(call: Call<'_>) -> Result<Settings, ScanError> {
    let names = "^core\\.(excludesfile|ignorecase)$";
    let args = ["config", "--path", "--null", "--get-regexp", names];
    let text = run(call, &args)?.unwrap_or_default();
    let mut excludes = None;
    let mut ignore_case = false;
    // The last value of a name counts.
    for entry in String::from_utf8_lossy(&text).split('\0') {
        let (name, value) = entry.split_once('\n').unwrap_or((entry, "true"));
        match name {
            "core.excludesfile" => excludes = Some(call.root.join(value)),
            "core.ignorecase" => {
                let value = value.to_ascii_lowercase();
                ignore_case = matches!(value.as_str(), "true" | "yes" | "on" | "1");
            }
            _ => {}
        }
    }
    let excludes = excludes.or_else(|| {
        let home = std::env::home_dir().map(|home| home.join(".config"));
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or(home);
        base.map(|base| base.join("git").join("ignore"))
    });
    Ok(Settings {
        excludes,
        ignore_case,
    })
}

/// How one call ended.
enum Answer {
    Text(Vec<u8>),
    Late,
    NoGit,
}

/// Asks Git, and once more with more time when it was late. `None` when Git is
/// not installed.
fn run(call: Call<'_>, args: &[&str]) -> Result<Option<Vec<u8>>, ScanError> {
    let limit = call.limit;
    let retry = limit.saturating_mul(RETRY_FACTOR);
    for limit in [limit, retry] {
        match attempt(Call { limit, ..call }, args)? {
            Answer::Text(output) => return Ok(Some(output)),
            Answer::NoGit => return Ok(None),
            Answer::Late => {}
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

/// Runs Git once.
fn attempt(call: Call<'_>, args: &[&str]) -> Result<Answer, ScanError> {
    let failed = |what: String| ScanError::Git {
        message: format!("`git {}` failed: {what}", args.join(" ")),
    };
    let mut command = Command::new("git");
    // A monitor that a repository names is a program of its own. Nothing here
    // needs it, and a scan must not run it.
    command.arg("-C").arg(call.root);
    command.args(["-c", "core.fsmonitor=false"]).args(args);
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
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Answer::NoGit),
        Err(error) => return Err(failed(error.to_string())),
    };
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
            Ok(None) if start.elapsed() >= call.limit || (call.is_over)() => {
                // The readers end with the pipes; a child of Git may hold
                // them, so nobody waits for them here.
                let _ = child.kill();
                let _ = child.wait();
                if (call.is_over)() {
                    return Err(ScanError::Cancelled);
                }
                return Ok(Answer::Late);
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
        // `git config` ends with 1 when the setting is not there.
        if status.code() == Some(1) && text.is_empty() {
            return Ok(Answer::Text(Vec::new()));
        }
        return Err(failed(String::from_utf8_lossy(&text).trim().to_owned()));
    }
    match output.join() {
        Ok(Ok(bytes)) => Ok(Answer::Text(bytes)),
        Ok(Err(error)) => Err(failed(error.to_string())),
        Err(_) => Err(failed("its output could not be read".to_owned())),
    }
}
