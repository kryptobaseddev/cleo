//! Tests of the judge of T16828: what can still end a run, or hide a use.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::path::Path;
use std::process::Command;

use common::*;
use nexus_core::{FileStatus, ScanOptions, ScanResult, scan};

fn paths(result: &ScanResult) -> Vec<&str> {
    result.files.iter().map(|file| file.path.as_str()).collect()
}

/// Runs in a process of its own, because a failed check in C ends the process.
#[test]
#[ignore = "started by the tests below"]
fn judge_scan_in_a_process_of_its_own() {
    let root = std::env::var_os("SCAN_ROOT").unwrap();
    let options = ScanOptions {
        parse_timeout_ms: 30_000,
        ..ScanOptions::default()
    };
    let result = scan(Path::new(&root), &options).unwrap();
    assert!(paths(&result).contains(&"other.ts"));
}

fn survives(path: &str, source: &str) {
    assert!(source.len() < 512 * 1024);
    let folder = project(&[(path, source), ("other.ts", "const a = 1;")]);
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "judge_scan_in_a_process_of_its_own",
            "--ignored",
            "--nocapture",
        ])
        .env("SCAN_ROOT", folder.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{path} ended the process: {}\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
}

fn heredoc(length: usize) -> String {
    let word = "A".repeat(length);
    format!("a = <<{word}\ntext\n{word}\nb = 1\n")
}

#[test]
fn judge_a_short_heredoc_word_is_survived() {
    survives("a.rb", &heredoc(200));
}

#[test]
fn judge_a_long_heredoc_word_does_not_end_the_run() {
    survives("a.rb", &heredoc(300));
}

fn nested_blocks(depth: usize) -> String {
    let mut source = String::new();
    for level in 0..depth {
        source.push_str(&format!("{}if a:\n", " ".repeat(level)));
    }
    source + &format!("{}b = 'c'\n", " ".repeat(depth))
}

#[test]
fn judge_some_nested_blocks_are_survived() {
    survives("a.py", &nested_blocks(400));
}

#[test]
fn judge_many_nested_blocks_do_not_end_the_run() {
    survives("a.py", &nested_blocks(600));
}

#[test]
fn judge_many_ignore_rules_still_hold() {
    let mut rules: String = (0..30_000).map(|at| format!("a*b{at}?c*d\n")).collect();
    rules.push_str("secret.ts\n");
    let folder = project(&[(".gitignore", &rules), ("secret.ts", ""), ("a.ts", "")]);
    assert_eq!(paths(&scan_all(folder.path())), ["a.ts"]);
}

#[test]
fn judge_no_use_is_denied() {
    let mut denied = Vec::new();
    for (path, text, name) in [
        // Python takes both signs for one letter: NFKC.
        ("a.py", "a.\u{3BC}s_total()", "\u{B5}s_total"),
        ("a.py", "a.\u{B5}s_total()", "\u{3BC}s_total"),
        ("a.py", "a.x\u{2C7C}()", "xj"),
        ("a.ps1", "Sql \"SELECT *`nFROM`nusers\"", "users"),
        ("a.rb", "send(\"\\u{75 73 65 72 73}\")", "users"),
    ] {
        let folder = project(&[(path, text)]);
        let options = ScanOptions {
            max_source_bytes: 0,
            ..ScanOptions::default()
        };
        let file = scan(folder.path(), &options).unwrap().files.remove(0);
        assert_eq!(file.status, FileStatus::Oversized);
        if !file.words.may_hold(name) {
            denied.push(format!("{path}: {name} in {text}"));
        }
    }
    assert!(denied.is_empty(), "{}", denied.join("\n"));
}

#[test]
fn judge_code_in_a_page_without_a_script_tag_is_not_denied() {
    let mut denied = Vec::new();
    for text in [
        "<button onclick=\"save()\">a</button>",
        "<button (click)=\"save()\">a</button>",
        "<p>{{ save() }}</p>",
        "<SCRIPT>save()</SCRIPT>",
    ] {
        let file = read("page.html", text);
        if !file.words.may_hold("save") {
            denied.push(format!(
                "{:?} {:?}: {text}",
                file.status, file.capabilities.role
            ));
        }
    }
    assert!(denied.is_empty(), "{}", denied.join("\n"));
}
