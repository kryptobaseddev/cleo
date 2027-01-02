//! Reads every file of a project once, on all cores.

use std::cell::RefCell;
use std::fs::File;
use std::io::{self, Read};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use nexus_grammar_scanners::{BoundedParser, Unfinished, take_refusal};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::cache::{self, Cache, CacheEntry, Reading};
use crate::context::{Context, Extract, Stopped, first_error, walk as walk_tree};
use crate::evidence::{self, Assessment, Capabilities, FileStatus, Role};
use crate::facts::FileFacts;
use crate::grammar::Grammar;
use crate::walk::{Found, WalkOptions, walk};
use crate::words::{Words, is_torn};
use crate::{LeftOut, ScanError, languages, sql};

/// Largest file that is parsed. Code of people is smaller; what is larger is
/// generated or data.
pub const DEFAULT_MAX_SOURCE_BYTES: u64 = 512 * 1024;
/// Time for one file. A normal one takes a few milliseconds.
pub const DEFAULT_PARSE_TIMEOUT_MS: u64 = 1_000;
/// The parser calls itself once for each level of code that it can read in two
/// ways, such as `<a>(<a>(`, and a full stack ends the process. No file has more
/// levels than bytes, so each thread gets this much for each byte of the largest
/// file. A system only uses memory for the part that was reached.
const STACK_PER_BYTE: usize = 512;
/// Stack for everything else.
const LEAST_STACK: usize = 16 * 1024 * 1024;
/// Memory for the parser while it reads one file. Code of people takes a tenth of
/// it, but the ways to read some texts grow faster than the texts.
const MAX_PARSE_BYTES: usize = 512 * 1024 * 1024;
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
    let largest = usize::try_from(options.max_source_bytes).unwrap_or(usize::MAX);
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(options.threads)
        .stack_size(largest.saturating_mul(STACK_PER_BYTE).max(LEAST_STACK))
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
    let has = |language| {
        let mut languages = found.iter().map(|file| {
            let is_header = languages::ending(&file.path) == "h";
            languages::language_of_path(&file.path).filter(|_| !is_header)
        });
        languages.any(|one| one == Some(language))
    };
    let headers_are_cpp = has("cpp") && !has("c");
    let run = Run {
        options,
        fingerprint: {
            let limits = cache::fingerprint(options.max_source_bytes, options.parse_timeout_ms);
            if headers_are_cpp {
                format!("{limits}-cpp-headers")
            } else {
                limits
            }
        },
        headers_are_cpp,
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
    /// The project has C++ and no C, so its `.h` files are C++ too.
    headers_are_cpp: bool,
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
            let language = self.language_of(path).map(str::to_owned);
            (
                None,
                reading(
                    path,
                    language,
                    evidence::unread(path, status, reason),
                    None,
                    None,
                ),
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
            if reading.words == Words::Unknown {
                reading.words =
                    self.within_time(|is_over| Words::of_large(path, &found.absolute, is_over));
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

    fn language_of(&self, path: &str) -> Option<&'static str> {
        if self.headers_are_cpp && languages::ending(path) == "h" {
            return Some("cpp");
        }
        languages::language_of_path(path)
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
        let language = self.language_of(path).or_else(|| {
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
                reading(path, name, evidence::other(path, bytes), None, Some(&text)),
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
                return (reading(path, name, assessment, None, Some(&text)), true);
            }
        };
        // A reader of code meets a syntax error there. SQL is read past anything,
        // and a file of zero bytes must not count as read.
        let has_many_zeros = || text.bytes().filter(|byte| *byte == 0).count() > text.len() / 3;
        if is_torn(text) && (reader.is_none() || has_many_zeros()) {
            let reason = "E_ENCODING: zero bytes stand inside of words, as in UTF-16".to_owned();
            let assessment = evidence::undecodable(path, reason);
            return (reading(path, name, assessment, None, Some(text)), true);
        }
        let language = language.unwrap_or_default();
        let limit = self.options.parse_timeout_ms;
        // The last line of defence: nothing in here is meant to panic, but a
        // fault in one file must not end the host.
        let result = catch_unwind(AssertUnwindSafe(|| {
            self.within_time(|is_over| match reader {
                Some((grammar, reader)) => extract(text, Grammar::get(grammar), reader, is_over),
                None => sql::read(text, is_over)
                    .map(|found| {
                        let facts = FileFacts {
                            sql: Some(found),
                            ..FileFacts::default()
                        };
                        (facts, false)
                    })
                    .map_err(|Stopped| Unfinished::Stopped),
            })
        }));
        let reason = match result {
            Ok(Ok((facts, was_refused))) => {
                let assessment = if was_refused {
                    let reason = "E_PARSE_STATE: blocks, texts or a word in this file are deeper \
                                  or longer than the parser can keep; it was not read whole";
                    evidence::failed(language, reason.to_owned())
                } else {
                    assess(language, &facts)
                };
                return (
                    reading(path, name, assessment, Some(facts), Some(text)),
                    true,
                );
            }
            Ok(Err(Unfinished::Stopped)) => format!("E_PARSE_TIMEOUT: not read within {limit} ms"),
            Ok(Err(Unfinished::Language)) => {
                "E_EXTRACT: the grammar was made for another parser".to_owned()
            }
            Ok(Err(Unfinished::Memory)) => {
                let most = MAX_PARSE_BYTES / 1024 / 1024;
                format!("E_PARSE_MEMORY: the parser needs more than {most} MB for this file")
            }
            Err(_) => "E_EXTRACT: a fault in the reader of this language".to_owned(),
        };
        let assessment = evidence::failed(language, reason);
        (reading(path, name, assessment, None, Some(text)), false)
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

/// Words of a file with this result, from its text if there is one. Without them
/// a file says "no" only when its facts cover all that a reader looks for, or
/// when it is a picture, a table of values or made by a program.
fn words_of_gap(path: &str, assessment: &Assessment, text: Option<&str>) -> Words {
    let capabilities = &assessment.capabilities;
    let is_whole = assessment.status == FileStatus::Analyzed
        && capabilities.completed.len() == capabilities.requested.len();
    match capabilities.role {
        Role::Executable | Role::Sql if is_whole => Words::Complete,
        role if evidence::holds_no_names(path, role) => Words::Complete,
        _ => text.map_or(Words::Unknown, |text| Words::of(path, text)),
    }
}

fn reading(
    path: &str,
    language: Option<String>,
    assessment: Assessment,
    facts: Option<FileFacts>,
    text: Option<&str>,
) -> Reading {
    let words = words_of_gap(path, &assessment, text);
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

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let digit = |value: u8| char::from(DIGITS[usize::from(value & 15)]);
    bytes
        .iter()
        .flat_map(|byte| [digit(byte >> 4), digit(*byte)])
        .collect()
}

thread_local! {
    static PARSER: RefCell<BoundedParser> = RefCell::default();
}

/// Parses a text and reads the tree. The second value is true when a scanner met
/// a state that it cannot keep: then the tree may look whole and is not.
fn extract(
    text: &str,
    grammar: &'static Grammar,
    language: &dyn Extract,
    is_over: &dyn Fn() -> bool,
) -> Result<(FileFacts, bool), Unfinished> {
    PARSER.with_borrow_mut(|parser| {
        // What a stopped run left behind says nothing about this text.
        let _ = take_refusal();
        let tree = parser.parse(grammar.language(), text, MAX_PARSE_BYTES, is_over)?;
        let was_refused = take_refusal();
        let root = tree.root_node();
        let mut context = Context::new(text, grammar);
        context.facts.syntax_error = first_error(root).map(|line| line as u32);
        let facts = walk_tree(language, &mut context, root, is_over)
            .and_then(|()| context.finish(language, is_over))
            .map_err(|Stopped| Unfinished::Stopped)?;
        Ok((facts, was_refused))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grammar::GrammarId;

    #[test]
    fn every_grammar_loads() {
        let mut parser = BoundedParser::default();
        for id in GrammarId::ALL {
            let language = Grammar::get(*id).language();
            let tree = parser.parse(language, "", MAX_PARSE_BYTES, &|| false);
            assert!(tree.is_ok(), "{id:?}");
        }
    }

    #[test]
    fn a_parser_that_was_left_reads_the_next_text() {
        let mut parser = BoundedParser::default();
        let language = Grammar::get(GrammarId::Java).language();
        let text = "class A { int a = b(c); }\n".repeat(200);
        for _ in 0..3 {
            let full = parser.parse(language, &text, 50_000, &|| false).err();
            assert_eq!(full, Some(Unfinished::Memory));
            let stopped = parser.parse(language, &text, MAX_PARSE_BYTES, &|| true);
            assert_eq!(stopped.err(), Some(Unfinished::Stopped));
            let tree = parser.parse(language, &text, MAX_PARSE_BYTES, &|| false);
            let whole = tree.is_ok_and(|tree| {
                tree.root_node().named_child_count() == 200 && !tree.root_node().has_error()
            });
            assert!(whole);
        }
    }
}
