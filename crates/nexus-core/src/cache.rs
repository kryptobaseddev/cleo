//! Readings of earlier runs.
//!
//! An entry is used only when path, content, limits and the build of this
//! crate are the same, and only after its checksum and every number in it were
//! checked. Anything else is read again: a cache may be lost, never trusted.

use std::fs;
use std::io::{self, Read, Write};
use std::path::Path;

use flate2::Compression;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::evidence::{Capabilities, FileStatus};
use crate::facts::FileFacts;

/// Hash of the source of this crate and of its pinned grammars.
pub(crate) const BUILD: &str = env!("NEXUS_CORE_FINGERPRINT");

/// Form of the payload. Raise it when the bytes around the data change.
const VERSION: u8 = 1;
const CHECKSUM_LENGTH: usize = 8;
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
    ///
    /// # Errors
    ///
    /// Gives the error of the file system.
    pub fn save(&self, file: &Path) -> io::Result<()> {
        let mut entries: Vec<&CacheEntry> = self.entries.values().collect();
        entries.sort_by(|one, other| one.path.cmp(&other.path));
        let bytes = postcard::to_stdvec(&entries).map_err(io::Error::other)?;
        let temporary = file.with_extension(format!("{}.tmp", std::process::id()));
        fs::write(&temporary, bytes)?;
        fs::rename(&temporary, file)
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
}

/// The identity of a run: entries of another one are not used.
pub(crate) fn fingerprint(max_source_bytes: u64, parse_timeout_ms: u64) -> String {
    format!("{BUILD}-{max_source_bytes}-{parse_timeout_ms}")
}

fn checksum(path: &str, hash: &str, fingerprint: &str, packed: &[u8]) -> [u8; CHECKSUM_LENGTH] {
    let mut sum = Sha256::new();
    for part in [
        path.as_bytes(),
        hash.as_bytes(),
        fingerprint.as_bytes(),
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
    let mut payload = Vec::with_capacity(packed.len() + CHECKSUM_LENGTH + 1);
    payload.push(VERSION);
    payload.extend(checksum(path, hash, fingerprint, &packed));
    payload.extend(packed);
    Some(CacheEntry {
        path: path.to_owned(),
        content_hash: hash.to_owned(),
        fingerprint: fingerprint.to_owned(),
        size,
        mtime_ms,
        payload,
    })
}

/// Unpacks an entry. `None` for one that is damaged or not ours.
pub(crate) fn unpack(entry: &CacheEntry, fingerprint: &str) -> Option<Reading> {
    if entry.fingerprint != fingerprint {
        return None;
    }
    let (version, rest) = entry.payload.split_first()?;
    let (sum, packed) = rest.split_at_checked(CHECKSUM_LENGTH)?;
    if *version != VERSION || sum != checksum(&entry.path, &entry.content_hash, fingerprint, packed)
    {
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
