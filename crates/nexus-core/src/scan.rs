//! Reads every file of a project once, on all cores.

use std::cell::RefCell;
use std::fs::File;
use std::io::{self, Read};
use std::ops::ControlFlow;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tree_sitter::{ParseOptions, ParseState, Parser, Point, Tree};

use crate::cache::{self, Cache, CacheEntry, Reading};
use crate::context::{Context, Extract, first_error, walk as walk_tree};
use crate::evidence::{self, Assessment, Capabilities, FileStatus};
use crate::facts::FileFacts;
use crate::grammar::Grammar;
use crate::walk::{Found, WalkOptions, walk};
use crate::{LeftOut, ScanError, languages, sql};

/// Largest file that is read. Code of people is smaller; what is larger is
/// generated or data.
pub const DEFAULT_MAX_SOURCE_BYTES: u64 = 512 * 1024;
/// Time for one file. A normal one takes a few milliseconds.
pub const DEFAULT_PARSE_TIMEOUT_MS: u64 = 1_000;
/// A run that is killed loses at most the work of this time.
const SAVE_INTERVAL: Duration = Duration::from_secs(2);

/// Called with the number of files that are done, of all, and the path.
pub type OnProgress<'a> = &'a (dyn Fn(usize, usize, &str) + Sync);
/// Called with readings that can be stored already.
pub type OnCache<'a> = &'a (dyn Fn(Vec<CacheEntry>) + Sync);

/// Limits and helpers of a scan.
#[derive(Clone)]
pub struct ScanOptions<'a> {
    /// Nested repositories that belong to the project, relative to the root.
    pub included_repositories: Vec<String>,
    /// Larger files are listed but not read.
    pub max_source_bytes: u64,
    /// Time for one file.
    pub parse_timeout_ms: u64,
    /// Time for one call of Git. Grows with the work when it is not set.
    pub git_timeout_ms: Option<u64>,
    /// Number of threads, 0 for one per core.
    pub threads: usize,
    /// Readings of earlier runs.
    pub cache: Option<&'a Cache>,
    /// Takes size and time of a file as proof that it did not change, so that
    /// it is not even opened. An edit can keep both: a build leaves this off.
    pub trust_times: bool,
    /// Stops the run when it becomes true.
    pub cancel: Option<&'a AtomicBool>,
    /// Stops the run at this time.
    pub deadline: Option<Instant>,
    /// Reports progress.
    pub on_progress: Option<OnProgress<'a>>,
    /// Takes new readings every two seconds and at the end. Without it they
    /// are in [`ScanResult::cache_update`].
    pub on_cache: Option<OnCache<'a>>,
}

impl Default for ScanOptions<'_> {
    fn default() -> Self {
        Self {
            included_repositories: Vec::new(),
            max_source_bytes: DEFAULT_MAX_SOURCE_BYTES,
            parse_timeout_ms: DEFAULT_PARSE_TIMEOUT_MS,
            git_timeout_ms: None,
            threads: 0,
            cache: None,
            trust_times: false,
            cancel: None,
            deadline: None,
            on_progress: None,
            on_cache: None,
        }
    }
}

/// One file of the project.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedFile {
    /// Path relative to the root, with `/`.
    pub path: String,
    /// Size in bytes.
    pub size: u64,
    /// Time of the last change.
    pub mtime_ms: i64,
    /// Language, or `None` when no rule knows the file.
    pub language: Option<String>,
    /// SHA-256 of the content in small letters. `None` when it was not read.
    pub content_hash: Option<String>,
    /// Status.
    pub status: FileStatus,
    /// Why the status is not `analyzed`.
    pub reason: Option<String>,
    /// What was asked for and what was done.
    pub capabilities: Capabilities,
    /// The facts do not cover the whole file. An answer that rests on it is
    /// partial, even when it names symbols of this file.
    pub partly_read: bool,
    /// Symbols and references. With a syntax error they are those outside of
    /// the broken part.
    pub facts: Option<FileFacts>,
}

/// Totals of a scan.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanSummary {
    /// Files of the project.
    pub files: usize,
    /// Bytes of these files.
    pub bytes: u64,
    /// Symbols and schema objects.
    pub symbols: usize,
    /// Imports, parents, calls and accesses.
    pub references: usize,
    /// Files whose facts do not cover all of them.
    pub partly_read: usize,
    /// Files that were read anew.
    pub parsed: usize,
    /// Files whose reading came from the cache.
    pub reused: usize,
}

/// Everything a scan found.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    /// Files, sorted by path.
    pub files: Vec<ScannedFile>,
    /// Paths that do not belong to the project or could not be listed, sorted.
    /// A folder is one entry.
    pub left_out: Vec<LeftOut>,
    /// Totals.
    pub summary: ScanSummary,
    /// Build of the extractor and limits of this run.
    pub fingerprint: String,
    /// New readings for the cache, sorted by path.
    #[serde(skip)]
    pub cache_update: Vec<CacheEntry>,
}

/// Finds the files below `root`, reads them and lists symbols and references.
///
/// The same files give the same result, whatever the number of threads. No
/// file can stop the run: one that is broken, too large or unreadable is in the
/// result with its reason.
///
/// # Errors
///
/// [`ScanError::Root`] when the root is no readable folder, [`ScanError::Git`]
/// when Git does not say what it tracks, [`ScanError::Cancelled`] and
/// [`ScanError::Deadline`] when the host ends the run.
pub fn scan(root: &Path, options: &ScanOptions<'_>) -> Result<ScanResult, ScanError> {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(options.threads)
        .build()
        .map_err(|error| ScanError::Threads {
            message: error.to_string(),
        })?;
    pool.install(|| scan_in_pool(root, options))
}

fn scan_in_pool(root: &Path, options: &ScanOptions<'_>) -> Result<ScanResult, ScanError> {
    let is_over = || stop_reason(options).is_some();
    let (found, left_out) = walk(
        root,
        &WalkOptions {
            included: &options.included_repositories,
            git_timeout: options.git_timeout_ms.map(Duration::from_millis),
            known_files: options.cache.map(Cache::len).filter(|files| *files > 0),
            is_over: &is_over,
        },
    )?;
    let run = Run {
        options,
        fingerprint: cache::fingerprint(options.max_source_bytes, options.parse_timeout_ms),
        is_over: &is_over,
        done: AtomicUsize::new(0),
        total: found.len(),
        pending: Mutex::new(Pending {
            entries: Vec::new(),
            saved: Instant::now(),
        }),
    };
    let files: Vec<(ScannedFile, bool)> = found
        .into_par_iter()
        .with_max_len(4)
        .map(|file| run.file(file))
        .collect();
    if let Some(error) = stop_reason(options) {
        return Err(error);
    }
    let mut summary = ScanSummary {
        files: files.len(),
        ..ScanSummary::default()
    };
    for (file, reused) in &files {
        summary.bytes += file.size;
        summary.partly_read += usize::from(file.partly_read);
        if *reused {
            summary.reused += 1;
        } else if file.content_hash.is_some() {
            summary.parsed += 1;
        }
        if let Some(facts) = &file.facts {
            let sql = facts.sql.as_ref();
            summary.symbols += facts.symbols.len() + sql.map_or(0, |sql| sql.objects.len());
            summary.references += facts.imports.len()
                + facts.heritage.len()
                + facts.calls.len()
                + facts.accesses.len()
                + sql.map_or(0, |sql| sql.references.len());
        }
    }
    let Run {
        fingerprint,
        pending,
        ..
    } = run;
    let mut cache_update = pending
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner)
        .entries;
    cache_update.sort_by(|one, other| one.path.cmp(&other.path));
    if let Some(on_cache) = options.on_cache
        && !cache_update.is_empty()
    {
        on_cache(std::mem::take(&mut cache_update));
    }
    let files = files.into_iter().map(|(file, _)| file).collect();
    Ok(ScanResult {
        files,
        left_out,
        summary,
        fingerprint,
        cache_update,
    })
}

fn stop_reason(options: &ScanOptions<'_>) -> Option<ScanError> {
    if options
        .cancel
        .is_some_and(|cancel| cancel.load(Ordering::Relaxed))
    {
        return Some(ScanError::Cancelled);
    }
    options
        .deadline
        .filter(|deadline| Instant::now() >= *deadline)
        .map(|_| ScanError::Deadline)
}

struct Pending {
    entries: Vec<CacheEntry>,
    saved: Instant,
}

struct Run<'a> {
    options: &'a ScanOptions<'a>,
    fingerprint: String,
    is_over: &'a (dyn Fn() -> bool + Sync),
    done: AtomicUsize,
    total: usize,
    pending: Mutex<Pending>,
}

impl Run<'_> {
    /// Reads one file. The second value says that the cache had it.
    fn file(&self, found: Found) -> (ScannedFile, bool) {
        let (hash, reading, reused) = self.reading(&found);
        if let Some(report) = self.options.on_progress {
            let done = self.done.fetch_add(1, Ordering::Relaxed) + 1;
            report(done, self.total, &found.path);
        }
        let Reading {
            language,
            status,
            reason,
            capabilities,
            facts,
        } = reading;
        let file = ScannedFile {
            path: found.path,
            size: found.size,
            mtime_ms: found.mtime_ms,
            language,
            content_hash: hash,
            status,
            reason,
            capabilities,
            partly_read: facts.is_some() && status != FileStatus::Analyzed,
            facts,
        };
        (file, reused)
    }

    fn reading(&self, found: &Found) -> (Option<String>, Reading, bool) {
        let path = found.path.as_str();
        let unread = |status, reason| {
            let language = languages::language_of_path(path).map(str::to_owned);
            (
                None,
                reading(language, evidence::unread(path, status, reason), None),
                false,
            )
        };
        if (self.is_over)() {
            return unread(FileStatus::Failed, "The run was stopped".to_owned());
        }
        let limit = self.options.max_source_bytes;
        let too_large = || format!("Larger than the limit of {limit} bytes");
        if found.size > limit {
            return unread(FileStatus::Oversized, too_large());
        }
        let stored = self.options.cache.and_then(|cache| cache.get(path));
        if let Some(entry) = stored.filter(|entry| {
            self.options.trust_times && entry.size == found.size && entry.mtime_ms == found.mtime_ms
        }) && let Some(reading) = cache::unpack(entry, &self.fingerprint)
        {
            return (Some(entry.content_hash.clone()), reading, true);
        }
        let bytes = match read_up_to(&found.absolute, found.size, limit) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return unread(FileStatus::Oversized, too_large()),
            Err(error) => {
                let reason = format!("E_READ: the file cannot be read: {error}");
                return unread(FileStatus::Failed, reason);
            }
        };
        let hash = hex(&Sha256::digest(&bytes));
        if let Some(entry) = stored.filter(|entry| entry.content_hash == hash)
            && let Some(reading) = cache::unpack(entry, &self.fingerprint)
        {
            if entry.size != found.size || entry.mtime_ms != found.mtime_ms {
                let entry = CacheEntry {
                    size: found.size,
                    mtime_ms: found.mtime_ms,
                    ..entry.clone()
                };
                self.store(entry);
            }
            return (Some(hash), reading, true);
        }
        let (reading, can_store) = self.read(path, &bytes);
        if can_store {
            let state = (found.size, found.mtime_ms);
            if let Some(entry) = cache::pack(path, &hash, &self.fingerprint, state, &reading) {
                self.store(entry);
            }
        }
        (Some(hash), reading, false)
    }

    fn store(&self, entry: CacheEntry) {
        let mut pending = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
        pending.entries.push(entry);
        if let Some(on_cache) = self.options.on_cache
            && pending.saved.elapsed() >= SAVE_INTERVAL
        {
            let entries = std::mem::take(&mut pending.entries);
            pending.saved = Instant::now();
            drop(pending);
            on_cache(entries);
        }
    }

    /// Reads the content. The second value is false when the result depends on
    /// more than the content, such as the time it took.
    fn read(&self, path: &str, bytes: &[u8]) -> (Reading, bool) {
        let text = std::str::from_utf8(bytes);
        let language = languages::language_of_path(path).or_else(|| {
            let has_ending = !languages::ending(path).is_empty();
            text.ok()
                .filter(|_| !has_ending)
                .and_then(languages::language_of_first_line)
        });
        let name = language.map(str::to_owned);
        let reader = language.and_then(|language| languages::reader(language, path));
        if reader.is_none() && language != Some("sql") {
            return (reading(name, evidence::other(path, bytes), None), true);
        }
        let text = match text {
            // Zero bytes are left in: some real sources hold them in texts.
            Ok(text) => text,
            Err(error) => {
                let at = error.valid_up_to();
                let reason = format!("E_ENCODING: the content is not valid UTF-8 at byte {at}");
                return (
                    reading(name, evidence::undecodable(path, reason), None),
                    true,
                );
            }
        };
        let Some((grammar, language)) = reader else {
            let found = sql::read(text);
            let assessment = evidence::sql(&found.problems);
            let facts = FileFacts {
                sql: Some(found),
                ..FileFacts::default()
            };
            return (reading(name, assessment, Some(facts)), true);
        };
        let limit = self.options.parse_timeout_ms;
        let start = Instant::now();
        let is_over = || start.elapsed() >= Duration::from_millis(limit) || (self.is_over)();
        // The last line of defence: nothing in here is meant to panic, but a
        // fault in one file must not end the host.
        let result = catch_unwind(AssertUnwindSafe(|| {
            extract(text, Grammar::get(grammar), language, &is_over)
        }));
        let reason = match result {
            Ok(Some(facts)) => {
                let assessment = match facts.syntax_error {
                    None => evidence::code(FileStatus::Analyzed, None),
                    Some(line) => evidence::failed_code(format!(
                        "E_PARSE_SYNTAX: syntax error at line {line}; only the code outside of \
                         the broken part was read"
                    )),
                };
                return (reading(name, assessment, Some(facts)), true);
            }
            Ok(None) => format!("E_PARSE_TIMEOUT: not read within {limit} ms"),
            Err(_) => "E_EXTRACT: a fault in the reader of this language".to_owned(),
        };
        (reading(name, evidence::failed_code(reason), None), false)
    }
}

fn reading(language: Option<String>, assessment: Assessment, facts: Option<FileFacts>) -> Reading {
    let Assessment {
        status,
        reason,
        capabilities,
    } = assessment;
    Reading {
        language,
        status,
        reason,
        capabilities,
        facts,
    }
}

/// Reads a file that may grow meanwhile. `None` when it passes the limit.
fn read_up_to(path: &Path, size: u64, limit: u64) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::with_capacity(size as usize + 1);
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() as u64 <= limit).then_some(bytes))
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let digit = |value: u8| char::from(DIGITS[usize::from(value & 15)]);
    bytes
        .iter()
        .flat_map(|byte| [digit(byte >> 4), digit(*byte)])
        .collect()
}

thread_local! {
    static PARSER: RefCell<Option<Parser>> = const { RefCell::new(None) };
}

/// Parses a text and reads the tree. `None` when the time is over.
fn extract(
    text: &str,
    grammar: &'static Grammar,
    language: &dyn Extract,
    is_over: &dyn Fn() -> bool,
) -> Option<FileFacts> {
    let tree = parse(text, grammar, is_over)?;
    let root = tree.root_node();
    let mut context = Context::new(text, grammar);
    context.facts.syntax_error = first_error(root).map(|line| line as u32);
    walk_tree(language, &mut context, root, is_over).ok()?;
    context.finish(language, is_over).ok()
}

fn parse(text: &str, grammar: &Grammar, is_over: &dyn Fn() -> bool) -> Option<Tree> {
    let mut parser = PARSER.take().unwrap_or_default();
    parser.set_language(grammar.language()).ok()?;
    let bytes = text.as_bytes();
    let mut progress = |_: &ParseState| {
        if is_over() {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    };
    let options = ParseOptions::new().progress_callback(&mut progress);
    let mut read = |at: usize, _: Point| bytes.get(at..).unwrap_or_default();
    let tree = parser.parse_with_options(&mut read, None, Some(options));
    if tree.is_none() {
        // Without this the next file would go on where this one stopped.
        parser.reset();
    }
    PARSER.set(Some(parser));
    tree
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grammar::GrammarId;

    #[test]
    fn every_grammar_loads() {
        for id in GrammarId::ALL {
            let tree = parse("", Grammar::get(*id), &|| false);
            assert!(tree.is_some(), "{id:?}");
        }
    }
}
