//! Python and Ruby for `nexus-core`, with scanners that cannot end the process.
//!
//! The scanners of `tree-sitter-python` and `tree-sitter-ruby` write their state
//! into a buffer of 1,024 bytes, and numbers into single bytes, without asking
//! whether they fit. A file can make them fail a check in C, which ends the
//! process. The changed ones refuse such a state and say so here.

// The scanners are C, and a language is a pointer to it.
#![allow(unsafe_code)]

use std::sync::LazyLock;

use tree_sitter_language::LanguageFn;

unsafe extern "C" {
    fn nexus_python_language(upstream: *const ()) -> *const ();
    fn nexus_ruby_language(upstream: *const ()) -> *const ();
    fn nexus_grammar_take_refusal() -> bool;
}

/// A pointer to a language, which never changes once it is made.
struct Made(*const ());

// SAFETY: the language is a constant table, and nobody writes to it after it was
// made under the lock.
unsafe impl Send for Made {}
// SAFETY: as above.
unsafe impl Sync for Made {}

static PYTHON: LazyLock<Made> = LazyLock::new(|| {
    // SAFETY: the grammar gives its own static language, and the C function copies
    // it with the header of the same version. The lock calls it once.
    Made(unsafe { nexus_python_language(tree_sitter_python::LANGUAGE.into_raw()()) })
});

static RUBY: LazyLock<Made> = LazyLock::new(|| {
    // SAFETY: as above.
    Made(unsafe { nexus_ruby_language(tree_sitter_ruby::LANGUAGE.into_raw()()) })
});

extern "C" fn python() -> *const () {
    PYTHON.0
}

extern "C" fn ruby() -> *const () {
    RUBY.0
}

/// Python.
// SAFETY: the function gives a language that lives as long as the process.
pub const LANGUAGE_PYTHON: LanguageFn = unsafe { LanguageFn::from_raw(python) };

/// Ruby.
// SAFETY: as above.
pub const LANGUAGE_RUBY: LanguageFn = unsafe { LanguageFn::from_raw(ruby) };

/// Says whether a scanner has refused a state in this thread since the last
/// call. Then the tree does not show what the file says.
#[must_use]
pub fn take_refusal() -> bool {
    // SAFETY: the function only reads and clears a mark of this thread.
    unsafe { nexus_grammar_take_refusal() }
}
