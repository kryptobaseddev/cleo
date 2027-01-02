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

/// What is switched off for every call. A repository can name programs in its
/// own settings, and a scan must never start one. Only two commands are called,
/// `ls-files` and `config`; what they can reach is marked with *.
///
/// The names hold no `=`, so `-c` is safe, and every version of Git knows it.
const SWITCHED_OFF: &[&str] = &[
    // * Asked for changed files whenever the index is read.
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    // * A clone that left out objects fetches them when they are needed, through
    // whatever program the address names.
    "protocol.allow=never",
    "core.sshCommand=false",
    "core.gitProxy=",
    "core.alternateRefsCommand=",
    "credential.helper=",
    "core.askPass=",
    "core.pager=cat",
    "gc.auto=0",
    "maintenance.auto=false",
    "submodule.recurse=false",
];

/// Variables for every call, for what no setting can switch off.
const ENVIRONMENT: &[(&str, &str)] = &[
    // This list wins over `protocol.<name>.allow` of a repository, and there is
    // no transport of this name. Nothing here needs the network.
    ("GIT_ALLOW_PROTOCOL", "none"),
    ("GIT_NO_LAZY_FETCH", "1"),
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("GIT_ASKPASS", ""),
    ("SSH_ASKPASS", ""),
    ("SSH_ASKPASS_REQUIRE", "never"),
    ("GCM_INTERACTIVE", "never"),
    ("LC_ALL", "C"),
];

/// The only variables of Git that are passed on. All others could name another
/// repository, other settings or a program.
const PASSED_ON: &[&str] = &[
    "GIT_EXEC_PATH",
    // The settings of the user hold their ignore rules. Programs they name are
    // not started: what is switched off above wins over every file.
    USER_SETTINGS,
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CEILING_DIRECTORIES",
];

/// Names the file with the settings of the user.
const USER_SETTINGS: &str = "GIT_CONFIG_GLOBAL";

/// Git ends with this when it does not know an option.
const UNKNOWN_OPTION: i32 = 129;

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
    // With `--sparse` a folder that is not checked out stays one entry. Without
    // it Git reads its objects, which a partial clone may not have.
    let sparse = ["ls-files", "-z", "--cached", "--sparse"];
    let mut reply = run(call, &sparse)?;
    if matches!(reply, Reply::UnknownOption) {
        reply = run(call, &sparse[..3])?;
    }
    Ok(match reply {
        Reply::Text(list) => Some(Tracked::from_list(&list)),
        Reply::UnknownOption | Reply::NoGit => None,
    })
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
    let text = match run(call, &args)? {
        Reply::Text(text) => text,
        Reply::UnknownOption | Reply::NoGit => Vec::new(),
    };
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

/// What Git said.
enum Reply {
    Text(Vec<u8>),
    /// This version does not know an option.
    UnknownOption,
    /// Git is not installed.
    NoGit,
}

/// Asks Git, and once more with more time when it was late.
fn run(call: Call<'_>, args: &[&str]) -> Result<Reply, ScanError> {
    let limit = call.limit;
    let retry = limit.saturating_mul(RETRY_FACTOR);
    for limit in [limit, retry] {
        if let Some(reply) = attempt(Call { limit, ..call }, args)? {
            return Ok(reply);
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

/// Finds Git in the folders that `PATH` names in full. An entry such as `.`, or
/// an empty one, means the folder the host stands in, which may be the scanned
/// one: a `git` in there is part of the repository.
fn program() -> Option<PathBuf> {
    let name = format!("git{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|folder| folder.is_absolute())
        .map(|folder| folder.join(&name))
        .find(|file| can_be_started(file))
}

#[cfg(unix)]
fn can_be_started(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(file).is_ok_and(|one| one.is_file() && one.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn can_be_started(file: &Path) -> bool {
    file.is_file()
}

/// Runs Git once. `None` when the time was over. Every call goes through here.
fn attempt(call: Call<'_>, args: &[&str]) -> Result<Option<Reply>, ScanError> {
    let failed = |what: String| ScanError::Git {
        message: format!("`git {}` failed: {what}", args.join(" ")),
    };
    let Some(program) = program() else {
        return Ok(Some(Reply::NoGit));
    };
    let mut command = Command::new(program);
    command.arg("--no-pager").arg("-C").arg(call.root);
    for setting in SWITCHED_OFF {
        command.args(["-c", setting]);
    }
    command.args(args);
    for (name, _) in std::env::vars_os() {
        let text = name.to_string_lossy().to_ascii_uppercase();
        if text.starts_with("GIT_") && !PASSED_ON.contains(&text.as_str()) {
            command.env_remove(&name);
        }
    }
    // Git is started in the scanned folder. A path that is meant from here must
    // not lead to a file of the repository.
    if let Some(file) = std::env::var_os(USER_SETTINGS).map(PathBuf::from)
        && !file.has_root()
        && let Ok(file) = std::path::absolute(file)
    {
        command.env(USER_SETTINGS, file);
    }
    command.envs(ENVIRONMENT.iter().copied());
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Some(Reply::NoGit)),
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
        // `git config` ends with 1 when the setting is not there.
        if status.code() == Some(1) && text.is_empty() {
            return Ok(Some(Reply::Text(Vec::new())));
        }
        if status.code() == Some(UNKNOWN_OPTION) {
            return Ok(Some(Reply::UnknownOption));
        }
        return Err(failed(String::from_utf8_lossy(&text).trim().to_owned()));
    }
    match output.join() {
        Ok(Ok(bytes)) => Ok(Some(Reply::Text(bytes))),
        Ok(Err(error)) => Err(failed(error.to_string())),
        Err(_) => Err(failed("its output could not be read".to_owned())),
    }
}
