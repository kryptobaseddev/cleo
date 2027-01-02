//! The TypeScript and TSX grammars that `nexus-core` reads code with.

// The parsers are C. Naming their two entries is all that is unsafe here.
#![allow(unsafe_code)]

use tree_sitter_language::LanguageFn;

unsafe extern "C" {
    fn tree_sitter_typescript() -> *const ();
    fn tree_sitter_tsx() -> *const ();
}

/// TypeScript without JSX.
// SAFETY: the generated function takes nothing and gives a static language.
pub const LANGUAGE_TYPESCRIPT: LanguageFn = unsafe { LanguageFn::from_raw(tree_sitter_typescript) };

/// TypeScript with JSX.
// SAFETY: as above.
pub const LANGUAGE_TSX: LanguageFn = unsafe { LanguageFn::from_raw(tree_sitter_tsx) };
