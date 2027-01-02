//! The key of the cache follows everything that changes how a file is read.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::{project, put};

#[path = "../fingerprint.rs"]
mod fingerprint;

const LOCK: &str = "version = 4\n\n[[package]]\nname = \"rayon\"\nversion = \"1.0.0\"\n\n[[package]]\nname = \"tree-sitter-ruby\"\nversion = \"0.23.1\"\n";

const FILES: &[(&str, &str)] = &[
    ("Cargo.toml", "tree-sitter = \"=0.27.3\"\n"),
    ("src/lib.rs", "fn a() {}\n"),
    (
        "grammars/scanners/Cargo.toml",
        "tree-sitter-ruby = \"=0.23.1\"\n",
    ),
    ("grammars/scanners/ruby/scanner.c", "int a;\n"),
    ("grammars/scanners/ruby/scanner.patch", "-int b;\n+int a;\n"),
    ("grammars/scanners/ruby/LICENSE", "text\n"),
    ("Cargo.lock", LOCK),
];

#[test]
fn a_changed_version_gives_a_new_key() {
    let folder = project(FILES);
    let root = folder.path();
    let key = || fingerprint::of(root, &root.join("Cargo.lock")).unwrap();
    let first = key();
    assert_eq!(first.len(), 32);
    for (path, text) in FILES {
        let changed = text.replace("0.23.1", "0.23.2").replace("0.27.3", "0.27.4");
        let changed = if changed == *text {
            text.replace('a', "c")
        } else {
            changed
        };
        put(root, path, changed.as_bytes());
        let changes_nothing = path.ends_with("LICENSE");
        assert_eq!(key() == first, changes_nothing, "{path}");
        put(root, path, text.as_bytes());
        assert_eq!(key(), first, "{path}");
    }
    // A package that reads no files, and other line ends.
    put(
        root,
        "Cargo.lock",
        LOCK.replace("1.0.0", "1.1.0").as_bytes(),
    );
    assert_eq!(key(), first);
    put(root, "src/lib.rs", b"fn a() {}\r\n");
    assert_eq!(key(), first);
}
