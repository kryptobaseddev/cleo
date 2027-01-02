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
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tree_sitter::{ParseOptions, ParseState, Parser, Point, Tree};

use crate::cache::{self, Cache, CacheEntry, Reading};
use crate::context::{Context, Extract, first_error, walk as walk_tree};
use crate::evidence::{self, Assessment, Capabilities, FileStatus, Role};
use crate::facts::FileFacts;
use crate::grammar::Grammar;
use crate::walk::{Found, WalkOptions, walk};
use crate::{LeftOut, ScanError, languages, sql};

/// What is known about the words of a file that was not read whole. A name that
/// stands in such a file may be used there without anyone seeing how.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Words {
    /// The facts cover the file, or it is no code.
    Complete,
    /// Nothing is known: the file could use any name. Its words could not be
    /// read, or nobody knows what the file is.
    Unknown,
    /// Every word of the file once, sorted.
    Listed(Vec<Box<str>>),
}

fn is_part_of_word(one: char) -> bool {
    one.is_alphanumeric() || matches!(one, '_' | '$')
}

fn words_in(text: &str) -> impl Iterator<Item = &str> {
    text.split(|one: char| !is_part_of_word(one))
        .filter(|word| !word.is_empty() && !word.starts_with(|one: char| one.is_ascii_digit()))
}

/// Says whether a text was made from UTF-16: its first two bytes, which say so,
/// are no UTF-8. All words in it would be torn apart.
fn is_wide(text: &str) -> bool {
    text.starts_with("\u{FFFD}\u{FFFD}")
}

impl Words {
    fn of(text: &str) -> Self {
        if is_wide(text) {
            return Self::Unknown;
        }
        let mut words: Vec<&str> = words_in(text).collect();
        words.sort_unstable();
        words.dedup();
        Self::Listed(words.into_iter().map(Into::into).collect())
    }

    /// Words of a file that is too large to be parsed, read piece by piece.
    /// Unknown when it cannot be read, when the time is over, or when the words
    /// themselves would take too much memory.
    fn of_large(path: &Path, is_over: &dyn Fn() -> bool) -> Self {
        Self::collect_large(path, is_over).unwrap_or(Self::Unknown)
    }

    fn collect_large(path: &Path, is_over: &dyn Fn() -> bool) -> Option<Self> {
        let mut file = File::open(path).ok()?;
        let mut words: FxHashSet<Box<str>> = FxHashSet::default();
        let mut held = 0;
        // What was read and not looked at: a word may go on in the next piece.
        let mut open = Vec::new();
        let mut is_first = true;
        loop {
            if is_over() || held + open.len() > MAX_WORD_BYTES {
                return None;
            }
            let before = open.len();
            let count = file
                .by_ref()
                .take(PIECE_BYTES)
                .read_to_end(&mut open)
                .ok()?;
            let is_end = |byte: &u8| byte.is_ascii() && !is_part_of_word(char::from(*byte));
            let length = if count == 0 {
                open.len()
            } else {
                let last = open[before..].iter().rposition(is_end);
                last.map_or(0, |at| before + at + 1)
            };
            let text = String::from_utf8_lossy(&open[..length]);
            if std::mem::take(&mut is_first) && is_wide(&text) {
                return None;
            }
            for word in words_in(&text) {
                if !words.contains(word) {
                    held += word.len() + size_of::<Box<str>>();
                    words.insert(word.into());
                }
            }
            if count == 0 {
                break;
            }
            open.drain(..length);
        }
        let mut words: Vec<Box<str>> = words.into_iter().collect();
        words.sort_unstable();
        Some(Self::Listed(words))
    }

    /// Words of a file with this result, from its text if there is one.
    fn of_gap(assessment: &Assessment, text: Option<&str>) -> Self {
        match assessment.capabilities.role {
            _ if assessment.status == FileStatus::Analyzed => Self::Complete,
            Role::Executable | Role::Sql => text.map_or(Self::Unknown, Self::of),
            Role::Unknown => Self::Unknown,
            _ => Self::Complete,
        }
    }

    /// Says whether the file could use a name in a way that no fact shows.
    #[must_use]
    pub fn may_hold(&self, name: &str) -> bool {
        match self {
            Self::Complete => false,
            Self::Unknown => true,
            Self::Listed(words) => words
                .binary_search_by(|word| word.as_ref().cmp(name))
                .is_ok(),
        }
    }
}

/// Largest file that is parsed. Code of people is smaller; what is larger is
/// generated or data.
pub const DEFAULT_MAX_SOURCE_BYTES: u64 = 512 * 1024;
/// Time for one file. A normal one takes a few milliseconds.
pub const DEFAULT_PARSE_TIMEOUT_MS: u64 = 1_000;
/// A file that is too large is read in pieces of this size.
const PIECE_BYTES: u64 = 256 * 1024;
/// Memory for the words of one such file. Code holds far fewer.
const MAX_WORD_BYTES: usize = 32 * 1024 * 1024;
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
    /// Larger files are listed but not parsed. Of code only the words are read.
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
    /// Words of the file, when the facts do not cover it.
    pub words: Words,
}

/// Totals of a scan. Each file counts once as analyzed, partly read, failed,
/// oversized or unsupported.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanSummary {
    /// Files of the project.
    pub files: usize,
    /// Bytes of these files.
    pub bytes: u64,
    /// Symbols and schema objects.
    pub symbols: usize,
    /// Imports, parents, calls, accesses and uses of types.
    pub references: usize,
    /// Files that were read whole.
    pub analyzed: usize,
    /// Files whose facts do not cover all of them.
    pub partly_read: usize,
    /// Files that gave no facts because they are broken or unreadable.
    pub failed: usize,
    /// Files larger than the limit.
    pub oversized: usize,
    /// Files that no reader knows.
    pub unsupported: usize,
    /// Entries of [`ScanResult::left_out`].
    pub left_out: usize,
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
    /// Paths that the cache holds and the project does not any more, sorted.
    #[serde(skip)]
    pub forgotten: Vec<String>,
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
    )
    .map_err(|error| stop_reason(options).unwrap_or(error))?;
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
        // What was read so far need not be read again.
        let pending = run
            .pending
            .into_inner()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(on_cache) = options.on_cache.filter(|_| !pending.entries.is_empty()) {
            on_cache(pending.entries);
        }
        return Err(error);
    }
    let mut summary = ScanSummary {
        files: files.len(),
        left_out: left_out.len(),
        ..ScanSummary::default()
    };
    for (file, reused) in &files {
        summary.bytes += file.size;
        let count = match file.status {
            _ if file.partly_read => &mut summary.partly_read,
            FileStatus::Analyzed => &mut summary.analyzed,
            FileStatus::Oversized => &mut summary.oversized,
            FileStatus::Unsupported => &mut summary.unsupported,
            FileStatus::Failed | FileStatus::Excluded => &mut summary.failed,
        };
        *count += 1;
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
                + facts.type_uses.len()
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
    let files: Vec<ScannedFile> = files.into_iter().map(|(file, _)| file).collect();
    let is_gone = |path: &&str| {
        files
            .binary_search_by(|file| file.path.as_str().cmp(path))
            .is_err()
    };
    let known = options.cache.into_iter().flat_map(Cache::paths);
    let mut forgotten: Vec<String> = known.filter(is_gone).map(str::to_owned).collect();
    forgotten.sort_unstable();
    Ok(ScanResult {
        files,
        left_out,
        summary,
        fingerprint,
        cache_update,
        forgotten,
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
            words,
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
            words,
        };
        (file, reused)
    }

    fn reading(&self, found: &Found) -> (Option<String>, Reading, bool) {
        let path = found.path.as_str();
        let unread = |status, reason| {
            let language = languages::language_of_path(path).map(str::to_owned);
            (
                None,
                reading(language, evidence::unread(path, status, reason), None, None),
                false,
            )
        };
        if (self.is_over)() {
            return unread(FileStatus::Failed, "The run was stopped".to_owned());
        }
        let limit = self.options.max_source_bytes;
        let too_large = || {
            let reason = format!("Larger than the limit of {limit} bytes");
            let mut result = unread(FileStatus::Oversized, reason);
            let reading = &mut result.1;
            let is_code = matches!(reading.capabilities.role, Role::Executable | Role::Sql);
            if is_code {
                reading.words =
                    self.within_time(|is_over| Words::of_large(&found.absolute, is_over));
            }
            result
        };
        if found.size > limit {
            return too_large();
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
            Ok(None) => return too_large(),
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
                self.store(cache::retimed(entry, (found.size, found.mtime_ms)));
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

    /// Does work that can ask whether the time for one file is over.
    fn within_time<T>(&self, work: impl FnOnce(&dyn Fn() -> bool) -> T) -> T {
        let limit = Duration::from_millis(self.options.parse_timeout_ms);
        let start = Instant::now();
        work(&|| start.elapsed() >= limit || (self.is_over)())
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
            let text = String::from_utf8_lossy(bytes);
            return (
                reading(name, evidence::other(path, bytes), None, Some(&text)),
                true,
            );
        }
        let text = match text {
            // Zero bytes are left in: some real sources hold them in texts.
            Ok(text) => text,
            Err(error) => {
                let at = error.valid_up_to();
                let reason = format!("E_ENCODING: the content is not valid UTF-8 at byte {at}");
                let assessment = evidence::undecodable(path, reason);
                let text = String::from_utf8_lossy(bytes);
                return (reading(name, assessment, None, Some(&text)), true);
            }
        };
        let language = language.unwrap_or_default();
        let limit = self.options.parse_timeout_ms;
        // The last line of defence: nothing in here is meant to panic, but a
        // fault in one file must not end the host.
        let result = catch_unwind(AssertUnwindSafe(|| {
            self.within_time(|is_over| match reader {
                Some((grammar, reader)) => extract(text, Grammar::get(grammar), reader, is_over),
                None => sql::read(text, is_over).ok().map(|found| FileFacts {
                    sql: Some(found),
                    ..FileFacts::default()
                }),
            })
        }));
        let reason = match result {
            Ok(Some(facts)) => {
                let assessment = assess(language, &facts);
                return (reading(name, assessment, Some(facts), Some(text)), true);
            }
            Ok(None) => format!("E_PARSE_TIMEOUT: not read within {limit} ms"),
            Err(_) => "E_EXTRACT: a fault in the reader of this language".to_owned(),
        };
        let assessment = evidence::failed(language, reason);
        (reading(name, assessment, None, Some(text)), false)
    }
}

/// Says how far facts can be trusted.
fn assess(language: &str, facts: &FileFacts) -> Assessment {
    let repeated = facts
        .repeated_ids()
        .first()
        .map(|at| facts.qualified_name(*at));
    let repeated = repeated.or_else(|| {
        let objects = facts.sql.iter().flat_map(|sql| &sql.objects);
        let mut parts: Vec<&str> = objects.map(|one| one.part.as_str()).collect();
        parts.sort_unstable();
        let two = parts.windows(2).find(|two| two[0] == two[1])?;
        Some(two[0].to_owned())
    });
    if let Some(id) = repeated {
        let reason = format!("E_DUPLICATE_ID: two symbols have the id `{id}`");
        return evidence::failed(language, reason);
    }
    match (&facts.sql, facts.syntax_error) {
        (Some(sql), _) => evidence::sql(&sql.problems),
        (None, None) => evidence::code(language, FileStatus::Analyzed, None),
        (None, Some(line)) => evidence::failed(
            language,
            format!(
                "E_PARSE_SYNTAX: syntax error at line {line}; only the code outside of the broken \
                 part was read"
            ),
        ),
    }
}

fn reading(
    language: Option<String>,
    assessment: Assessment,
    facts: Option<FileFacts>,
    text: Option<&str>,
) -> Reading {
    let words = Words::of_gap(&assessment, text);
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
        words,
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
