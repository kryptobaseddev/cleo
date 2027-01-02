//! Files to languages, and languages to readers.

mod c;
mod go;
mod java;
mod javascript;
mod python;
mod ruby;
mod rust;

use crate::context::Extract;
use crate::grammar::GrammarId;

/// Endings and the name of their language. The names go to the graph store.
const ENDINGS: &[(&str, &str)] = &[
    ("ts", "typescript"),
    ("mts", "typescript"),
    ("cts", "typescript"),
    ("tsx", "typescript"),
    ("js", "javascript"),
    ("jsx", "javascript"),
    ("mjs", "javascript"),
    ("cjs", "javascript"),
    ("py", "python"),
    ("pyi", "python"),
    ("go", "go"),
    ("rs", "rust"),
    ("java", "java"),
    ("sql", "sql"),
    ("c", "c"),
    ("h", "c"),
    ("cpp", "cpp"),
    ("cc", "cpp"),
    ("cxx", "cpp"),
    ("hpp", "cpp"),
    ("hh", "cpp"),
    ("rb", "ruby"),
    ("svelte", "svelte"),
    ("md", "markdown"),
    ("markdown", "markdown"),
    ("mdx", "markdown"),
    ("json", "json"),
    ("jsonc", "json"),
    ("yaml", "yaml"),
    ("yml", "yaml"),
    ("sh", "shell"),
    ("bash", "shell"),
    ("zsh", "shell"),
    ("toml", "toml"),
    ("html", "html"),
    ("htm", "html"),
    ("css", "css"),
    ("xml", "xml"),
    ("proto", "proto"),
];

/// Interpreters in a first line `#!` and the language they run.
const INTERPRETERS: &[(&str, &str)] = &[
    ("node", "javascript"),
    ("bun", "typescript"),
    ("deno", "typescript"),
    ("tsx", "typescript"),
    ("ts-node", "typescript"),
    ("python", "python"),
    ("ruby", "ruby"),
    ("sh", "shell"),
    ("bash", "shell"),
    ("zsh", "shell"),
    ("dash", "shell"),
    ("ksh", "shell"),
];

/// Ending of a file name in small letters, empty when it has none.
pub(crate) fn ending(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((stem, ending)) if !stem.is_empty() => ending.to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// Names the language of a file by its ending. `None` when no rule knows it.
#[must_use]
pub fn language_of_path(path: &str) -> Option<&'static str> {
    let ending = ending(path);
    ENDINGS
        .iter()
        .find(|(known, _)| *known == ending)
        .map(|(_, language)| *language)
}

/// Names the language of a file without an ending by its first line.
pub(crate) fn language_of_first_line(source: &str) -> Option<&'static str> {
    let line = source.strip_prefix("#!")?.lines().next()?;
    let mut words = line
        .split_whitespace()
        .map(|word| word.rsplit('/').next().unwrap_or(word));
    let first = words.next()?;
    let command = if first == "env" {
        words.find(|word| !word.starts_with('-') && !word.contains('='))?
    } else {
        first
    };
    let command = command.trim_end_matches(|one: char| one.is_ascii_digit() || one == '.');
    INTERPRETERS
        .iter()
        .find(|(known, _)| *known == command)
        .map(|(_, language)| *language)
}

/// Gives the grammar and the reader of a language. `None` when it has none.
pub(crate) fn reader(language: &str, path: &str) -> Option<(GrammarId, &'static dyn Extract)> {
    let reader: (GrammarId, &'static dyn Extract) = match language {
        "typescript" if ending(path) == "tsx" => (GrammarId::Tsx, &javascript::JavaScript),
        "typescript" => (GrammarId::TypeScript, &javascript::JavaScript),
        "javascript" => (GrammarId::JavaScript, &javascript::JavaScript),
        "python" => (GrammarId::Python, &python::Python),
        "go" => (GrammarId::Go, &go::Go),
        "rust" => (GrammarId::Rust, &rust::Rust),
        "java" => (GrammarId::Java, &java::Java),
        "c" => (GrammarId::C, &c::C),
        "cpp" => (GrammarId::Cpp, &c::Cpp),
        "ruby" => (GrammarId::Ruby, &ruby::Ruby),
        _ => return None,
    };
    Some(reader)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endings_ignore_case() {
        assert_eq!(language_of_path("src/Foo.TS"), Some("typescript"));
        assert_eq!(language_of_path("a/b.MDX"), Some("markdown"));
        assert_eq!(language_of_path("Makefile"), None);
        assert_eq!(language_of_path("a.b/c"), None);
        assert_eq!(language_of_path(".ts"), None);
    }

    #[test]
    fn first_lines_name_the_interpreter() {
        assert_eq!(
            language_of_first_line("#!/usr/bin/env python3.12\n"),
            Some("python")
        );
        assert_eq!(
            language_of_first_line("#!/usr/bin/env -S node --x\n"),
            Some("javascript")
        );
        assert_eq!(language_of_first_line("#!/bin/sh\necho"), Some("shell"));
        assert_eq!(language_of_first_line("#!/opt/strange\n"), None);
        assert_eq!(language_of_first_line("echo"), None);
    }
}
