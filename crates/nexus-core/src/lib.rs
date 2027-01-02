//! Code mapping core: finds the files of a project, parses them and lists their
//! symbols and references.
//!
//! [`scan`] comes first. It reads the ignore rules of Git, hashes every
//! file, parses the code with grammars that are compiled into the crate, and
//! gives plain data: [`ScanResult`]. It opens no database, uses no network and
//! starts no process but `git`.
//!
//! How a file is read:
//!
//! 1. `walk` lists it, or says why it is left out.
//! 2. `scan` reads and hashes it. A reading in the [`Cache`] is used again when
//!    nothing that went into it has changed.
//! 3. A tree is parsed and walked once. The reader of the language says what
//!    each node means; scopes, ids and places are the same for all languages.
//! 4. Names are bound by the scopes of the file. What another file declares is
//!    left open.
//!
//! [`resolve()`] looks at all files together and gives the [`Graph`]: what uses
//! what, how sure that is, and every reference that stays open with the reason.

mod cache;
mod context;
mod evidence;
mod facts;
mod git;
mod grammar;
mod languages;
mod resolve;
mod rules;
mod scan;
mod sql;
mod text;
mod walk;
mod words;

pub use cache::{Cache, CacheEntry};
pub use evidence::{Basis, Capabilities, Capability, Classification, FileStatus, Role};
pub use facts::{
    Access, AccessMode, Binding, Call, CallForm, DynamicKind, DynamicUse, Export, FileFacts,
    Heritage, HeritageKind, Import, ImportIndex, ImportKind, LocalKind, NameId, Param, Place,
    Receiver, Symbol, SymbolIndex, SymbolKind, TypeHint, TypeOrigin, TypeUse, TypeUseKind,
};
pub use languages::language_of_path;
pub use resolve::{
    Asker, Counts, Doubts, Dynamic, DynamicReason, Edge, EdgeKind, Evidence, Gap, Graph, Node,
    OpenKind, OpenReason, OpenReference, Reach, ResolveOptions, resolve,
};
pub use scan::{
    DEFAULT_MAX_SOURCE_BYTES, DEFAULT_PARSE_TIMEOUT_MS, OnCache, OnProgress, ScanOptions,
    ScanResult, ScanSummary, ScannedFile, scan,
};
pub use sql::{
    SqlConstraint, SqlConstraintKind, SqlFacts, SqlKind, SqlObject, SqlReference, SqlRename,
    SqlTarget,
};
pub use words::Words;

use serde::{Deserialize, Serialize};

/// A path that is not in the list of files, with the reason.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftOut {
    /// Path relative to the root, with `/`.
    pub path: String,
    /// `excluded`, or `failed` when it could not be listed.
    pub status: FileStatus,
    /// Reason, for people.
    pub reason: String,
    /// For a symbolic link: the path of the project it leads to, where the file
    /// or folder is read. `None` when it leads to something that is not read.
    pub target: Option<String>,
}

/// Why a scan gave no result.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ScanError {
    /// The root is missing or no folder.
    #[error("{message}")]
    Root {
        /// What went wrong.
        message: String,
    },
    /// Git did not say what it tracks. Without that, an ignored file could be
    /// taken for source.
    #[error("{message}")]
    Git {
        /// The call, and what went wrong.
        message: String,
    },
    /// The threads could not be started.
    #[error("{message}")]
    Threads {
        /// What went wrong.
        message: String,
    },
    /// The host cancelled the run.
    #[error("the run was cancelled")]
    Cancelled,
    /// The time the host gave was over.
    #[error("the run did not end in its time")]
    Deadline,
}

impl ScanError {
    /// Stable code of the error.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::Root { .. } => "E_SCAN_ROOT",
            Self::Git { .. } => "E_SCAN_GIT",
            Self::Threads { .. } => "E_SCAN_THREADS",
            Self::Cancelled => "E_CANCELLED",
            Self::Deadline => "E_DEADLINE",
        }
    }

    /// What to do about it, for people.
    #[must_use]
    pub fn fix(&self) -> &'static str {
        match self {
            Self::Root { .. } => "Name a folder that exists and that you may read",
            Self::Git { .. } => {
                "Run the named git command in the folder to see what is wrong. If it is only slow, \
                 set CLEO_NEXUS_GIT_TIMEOUT_MS to a higher number of milliseconds"
            }
            Self::Threads { .. } => "Ask for fewer threads, or end other programs",
            Self::Cancelled => "Start the run again. What was read is in the cache",
            Self::Deadline => "Allow more time, or start again: what was read is in the cache",
        }
    }
}
