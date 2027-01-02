//! Does a changed scanner read real files as the original one does? (T16828)

#![allow(missing_docs, clippy::all, clippy::pedantic, clippy::unwrap_used)]

use std::fs;
use std::path::{Path, PathBuf};

use tree_sitter::{Language, Parser};

fn collect(folder: &Path, ending: &str, files: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            collect(&path, ending, files);
        } else if kind.is_file() && path.extension().is_some_and(|one| one == ending) {
            files.push(path);
        }
    }
}

#[test]
fn j2_real_files_give_the_same_tree() {
    for (ending, new, old) in [
        (
            "py",
            nexus_grammar_scanners::LANGUAGE_PYTHON,
            tree_sitter_python::LANGUAGE,
        ),
        (
            "rb",
            nexus_grammar_scanners::LANGUAGE_RUBY,
            tree_sitter_ruby::LANGUAGE,
        ),
    ] {
        let mut files = Vec::new();
        for root in [
            "/opt/hostedtoolcache",
            "/usr/lib",
            "/var/lib/gems",
            "/usr/share",
        ] {
            collect(Path::new(root), ending, &mut files);
        }
        files.sort();
        let (new, old): (Language, Language) = (new.into(), old.into());
        let mut parsers = [Parser::new(), Parser::new()];
        parsers[0].set_language(&new).unwrap();
        parsers[1].set_language(&old).unwrap();
        let (mut same, mut refused, mut other) = (0, Vec::new(), Vec::new());
        for path in files.iter().take(25_000) {
            let Ok(text) = fs::read_to_string(path) else {
                continue;
            };
            if text.len() > 512 * 1024 {
                continue;
            }
            let _ = nexus_grammar_scanners::take_refusal();
            let one = parsers[0].parse(&text, None).unwrap();
            let was_refused = nexus_grammar_scanners::take_refusal();
            let two = parsers[1].parse(&text, None).unwrap();
            if was_refused {
                refused.push(path.display().to_string());
            } else if one.root_node().to_sexp() == two.root_node().to_sexp() {
                same += 1;
            } else {
                other.push(path.display().to_string());
            }
        }
        println!(
            "{ending}: same {same}, refused {} {refused:#?}, other {} {other:#?}",
            refused.len(),
            other.len()
        );
        assert!(other.is_empty());
    }
}
