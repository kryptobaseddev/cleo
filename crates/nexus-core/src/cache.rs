//! Readings of earlier runs.
//!
//! An entry is used only when path, content, limits and the build of this
//! crate are the same, and only after its checksum and every number in it were
//! checked. Anything else is read again: a cache may be lost, never trusted.

use std::fs;
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use flate2::Compression;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::evidence::{Capabilities, FileStatus};
use crate::facts::FileFacts;
use crate::words::Words;

/// Hash of the source of this crate and of its pinned grammars.
pub(crate) const BUILD: &str = env!("NEXUS_CORE_FINGERPRINT");

/// Form of the payload. Raise it when the bytes around the data change.
const VERSION: u8 = 2;
const CHECKSUM_LENGTH: usize = 8;
/// Windows refuses to replace a file that another process is replacing right
/// now. So many times it is tried again, this long after.
const REPLACE_TRIES: u32 = 100;
const REPLACE_PAUSE: Duration = Duration::from_millis(2);
/// Number of the next temporary file of this process.
static NEXT_FILE: AtomicU64 = AtomicU64::new(0);
/// More than any reading of a file within the limits can be.
const MAX_UNPACKED: u64 = 256 * 1024 * 1024;

/// One stored reading.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntry {
    /// Path of the file.
    pub path: String,
    /// SHA-256 of its content.
    pub content_hash: String,
    /// Build of the extractor and limits it ran with.
    pub fingerprint: String,
    /// Size of the file.
    pub size: u64,
    /// Time of its last change.
    pub mtime_ms: i64,
    /// Private to this crate.
    pub payload: Vec<u8>,
}

/// Readings of earlier runs by path.
#[derive(Clone, Debug, Default)]
pub struct Cache {
    entries: FxHashMap<String, CacheEntry>,
}

impl Cache {
    /// Takes entries. A later one replaces an earlier one of the same path.
    pub fn update(&mut self, entries: impl IntoIterator<Item = CacheEntry>) {
        self.entries
            .extend(entries.into_iter().map(|entry| (entry.path.clone(), entry)));
    }

    /// Forgets entries, such as those of files that are gone:
    /// [`ScanResult::forgotten`](crate::ScanResult::forgotten).
    pub fn remove<'p>(&mut self, paths: impl IntoIterator<Item = &'p String>) {
        for path in paths {
            self.entries.remove(path);
        }
    }

    /// Paths of all entries, in no order.
    pub fn paths(&self) -> impl Iterator<Item = &str> {
        self.entries.keys().map(String::as_str)
    }

    /// Number of entries.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Says whether there is no entry.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Finds the entry of a path.
    #[must_use]
    pub fn get(&self, path: &str) -> Option<&CacheEntry> {
        self.entries.get(path)
    }

    /// Reads a cache file. One that is missing or damaged gives an empty cache.
    #[must_use]
    pub fn load(file: &Path) -> Self {
        let mut cache = Self::default();
        if let Ok(bytes) = fs::read(file)
            && let Ok(entries) = postcard::from_bytes::<Vec<CacheEntry>>(&bytes)
        {
            cache.update(entries);
        }
        cache
    }

    /// Writes a cache file in one step: a reader sees the old one or the new.
    /// Several runs can save at once, and the last one stays.
    ///
    /// # Errors
    ///
    /// Gives the error of the file system.
    pub fn save(&self, file: &Path) -> io::Result<()> {
        let mut entries: Vec<&CacheEntry> = self.entries.values().collect();
        entries.sort_by(|one, other| one.path.cmp(&other.path));
        let bytes = postcard::to_stdvec(&entries).map_err(io::Error::other)?;
        let number = NEXT_FILE.fetch_add(1, Ordering::Relaxed);
        let temporary = file.with_extension(format!("{}.{number}.tmp", std::process::id()));
        let saved = fs::write(&temporary, bytes).and_then(|()| replace(&temporary, file));
        if saved.is_err() {
            // The first error is the one to tell.
            let _ = fs::remove_file(&temporary);
        }
        saved
    }
}

fn replace(from: &Path, to: &Path) -> io::Result<()> {
    let mut tries = 0;
    loop {
        match fs::rename(from, to) {
            Err(error)
                if cfg!(windows)
                    && error.kind() == io::ErrorKind::PermissionDenied
                    && tries < REPLACE_TRIES =>
            {
                tries += 1;
                thread::sleep(REPLACE_PAUSE);
            }
            result => return result,
        }
    }
}

/// What is stored of a file: all that follows from its path and content.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Reading {
    pub(crate) language: Option<String>,
    pub(crate) status: FileStatus,
    pub(crate) reason: Option<String>,
    pub(crate) capabilities: Capabilities,
    pub(crate) facts: Option<FileFacts>,
    pub(crate) words: Words,
}

/// The identity of a run: entries of another one are not used.
pub(crate) fn fingerprint(max_source_bytes: u64, parse_timeout_ms: u64) -> String {
    format!("{BUILD}-{max_source_bytes}-{parse_timeout_ms}")
}

/// Covers all of an entry: a wrong size or time would be taken for a file that
/// did not change.
fn checksum(entry: &CacheEntry, packed: &[u8]) -> [u8; CHECKSUM_LENGTH] {
    let mut sum = Sha256::new();
    sum.update(entry.size.to_le_bytes());
    sum.update(entry.mtime_ms.to_le_bytes());
    for part in [
        entry.path.as_bytes(),
        entry.content_hash.as_bytes(),
        entry.fingerprint.as_bytes(),
        packed,
    ] {
        sum.update((part.len() as u64).to_le_bytes());
        sum.update(part);
    }
    let mut short = [0; CHECKSUM_LENGTH];
    for (to, from) in short.iter_mut().zip(sum.finalize()) {
        *to = from;
    }
    short
}

/// Packs a reading. `None` if it cannot be packed: then it is not stored.
pub(crate) fn pack(
    path: &str,
    hash: &str,
    fingerprint: &str,
    (size, mtime_ms): (u64, i64),
    reading: &Reading,
) -> Option<CacheEntry> {
    let bytes = postcard::to_stdvec(reading).ok()?;
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(&bytes).ok()?;
    let packed = encoder.finish().ok()?;
    let mut entry = CacheEntry {
        path: path.to_owned(),
        content_hash: hash.to_owned(),
        fingerprint: fingerprint.to_owned(),
        size,
        mtime_ms,
        payload: Vec::new(),
    };
    seal(&mut entry, &packed);
    Some(entry)
}

fn seal(entry: &mut CacheEntry, packed: &[u8]) {
    let mut payload = Vec::with_capacity(packed.len() + CHECKSUM_LENGTH + 1);
    payload.push(VERSION);
    payload.extend(checksum(entry, packed));
    payload.extend(packed);
    entry.payload = payload;
}

/// Gives an entry that was just unpacked another size and time.
pub(crate) fn retimed(entry: &CacheEntry, (size, mtime_ms): (u64, i64)) -> CacheEntry {
    let mut entry = CacheEntry {
        size,
        mtime_ms,
        ..entry.clone()
    };
    let packed = entry.payload.split_off(CHECKSUM_LENGTH + 1);
    seal(&mut entry, &packed);
    entry
}

/// Unpacks an entry. `None` for one that is damaged or not ours.
pub(crate) fn unpack(entry: &CacheEntry, fingerprint: &str) -> Option<Reading> {
    if entry.fingerprint != fingerprint {
        return None;
    }
    let (version, rest) = entry.payload.split_first()?;
    let (sum, packed) = rest.split_at_checked(CHECKSUM_LENGTH)?;
    if *version != VERSION || sum != checksum(entry, packed) {
        return None;
    }
    let mut bytes = Vec::new();
    DeflateDecoder::new(packed)
        .take(MAX_UNPACKED)
        .read_to_end(&mut bytes)
        .ok()?;
    let mut reading: Reading = postcard::from_bytes(&bytes).ok()?;
    let is_sound = reading.facts.as_mut().is_none_or(FileFacts::is_sound);
    is_sound.then_some(reading)
}
