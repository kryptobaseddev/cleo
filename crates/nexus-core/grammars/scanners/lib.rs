//! Python and Ruby for `nexus-core`, with scanners that cannot end the process.
//!
//! The scanners of `tree-sitter-python` and `tree-sitter-ruby` write their state
//! into a buffer of 1,024 bytes, and numbers into single bytes, without asking
//! whether they fit. A file can make them fail a check in C, which ends the
//! process. The changed ones refuse such a state and say so here.
//!
//! It also runs the parser itself within limits for memory and time, which it does
//! not keep alone.

// The scanners are C, and a language is a pointer to it.
#![allow(unsafe_code)]

use std::ffi::{c_char, c_int, c_void};
use std::marker::PhantomData;
use std::sync::{LazyLock, Once};

use tree_sitter::ffi::{TSLanguage, TSTree};
use tree_sitter::{Language, Node, Tree};
use tree_sitter_language::LanguageFn;

unsafe extern "C" {
    fn nexus_python_language(upstream: *const ()) -> *const ();
    fn nexus_ruby_language(upstream: *const ()) -> *const ();
    fn nexus_grammar_take_refusal() -> bool;
    fn nexus_grammar_malloc(size: usize) -> *mut c_void;
    fn nexus_grammar_calloc(count: usize, size: usize) -> *mut c_void;
    fn nexus_grammar_realloc(memory: *mut c_void, size: usize) -> *mut c_void;
    fn nexus_grammar_free(memory: *mut c_void);
    fn nexus_grammar_parse(
        bounded: *mut c_void,
        language: *const TSLanguage,
        bytes: *const c_char,
        length: u32,
        most: usize,
        is_over: unsafe extern "C" fn(*const c_void) -> bool,
        context: *const c_void,
        outcome: *mut c_int,
    ) -> *mut TSTree;
    fn nexus_grammar_new() -> *mut c_void;
    fn nexus_grammar_delete(bounded: *mut c_void);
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

/// Why a text was not parsed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unfinished {
    /// The caller said that it is over.
    Stopped,
    /// The parser needs more memory than it may have.
    Memory,
    /// The language was made for another version of the parser.
    Language,
}

/// A parser that stays within its memory and time, whatever the text is.
///
/// After a call that did not finish it starts anew with the next one. What a
/// scanner took by itself is lost then: some bytes, or the words of open heredocs.
pub struct BoundedParser {
    /// The C side knows what it holds. It is never null.
    raw: *mut c_void,
}

impl Default for BoundedParser {
    fn default() -> Self {
        Self {
            // SAFETY: the function gives a value of its own.
            raw: unsafe { nexus_grammar_new() },
        }
    }
}

impl BoundedParser {
    /// Parses a text with at most so many bytes of memory. `is_over` is asked
    /// again and again, also within a step of the parser.
    ///
    /// The tree of the last text has to be gone, which the borrow makes sure of.
    ///
    /// # Errors
    ///
    /// Says why there is no tree.
    pub fn parse<'p>(
        &'p mut self,
        language: &Language,
        text: &str,
        most: usize,
        is_over: &dyn Fn() -> bool,
    ) -> Result<BoundedTree<'p>, Unfinished> {
        own_memory();
        let length = u32::try_from(text.len()).map_err(|_| Unfinished::Memory)?;
        let context: *const &dyn Fn() -> bool = &raw const is_over;
        let mut outcome = 0;
        // SAFETY: the text, the language and the question live until the call
        // returns. The parser belongs to this value, which stays in its thread, and
        // no tree of it is alive. The C code leaves no frame of Rust out.
        let tree = unsafe {
            nexus_grammar_parse(
                self.raw,
                language.clone().into_raw(),
                text.as_ptr().cast(),
                length,
                most,
                ask,
                context.cast(),
                &raw mut outcome,
            )
        };
        if tree.is_null() {
            return Err(match outcome {
                2 => Unfinished::Memory,
                3 => Unfinished::Language,
                _ => Unfinished::Stopped,
            });
        }
        Ok(BoundedTree {
            // SAFETY: the pointer is not null and belongs to nobody else.
            tree: unsafe { Tree::from_raw(tree) },
            _parser: PhantomData,
        })
    }
}

impl Drop for BoundedParser {
    fn drop(&mut self) {
        // SAFETY: the parser belongs to this value alone, and its tree is gone.
        unsafe { nexus_grammar_delete(self.raw) };
    }
}

/// A tree that has to go before its parser reads the next text.
pub struct BoundedTree<'p> {
    tree: Tree,
    _parser: PhantomData<&'p mut BoundedParser>,
}

impl BoundedTree<'_> {
    /// The root.
    #[must_use]
    pub fn root_node(&self) -> Node<'_> {
        self.tree.root_node()
    }
}

unsafe extern "C" fn ask(context: *const c_void) -> bool {
    // SAFETY: `parse` passes a pointer to this, which outlives the call.
    let is_over = unsafe { &*context.cast::<&dyn Fn() -> bool>() };
    is_over()
}

/// Lets the parser take its memory from here, before the first one is made.
fn own_memory() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let allocator = tree_sitter::Allocator {
            malloc: nexus_grammar_malloc,
            calloc: nexus_grammar_calloc,
            realloc: nexus_grammar_realloc,
            free: nexus_grammar_free,
        };
        // SAFETY: the four belong together and give no null. Nothing else in this
        // workspace makes a parser, so no piece from before is given back here.
        unsafe { tree_sitter::set_allocator(Some(allocator)) };
    });
}

/// Says whether a scanner has refused a state in this thread since the last
/// call. Then the tree does not show what the file says.
#[must_use]
pub fn take_refusal() -> bool {
    // SAFETY: the function only reads and clears a mark of this thread.
    unsafe { nexus_grammar_take_refusal() }
}
