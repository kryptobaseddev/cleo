//! Third reading: can a file that was not parsed hide the use of a name?

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used, clippy::all)]

mod common;

use common::*;
use nexus_core::{FileStatus, ScanOptions, ScannedFile, Words, scan};

fn scan_one(path: &str, bytes: &[u8]) -> ScannedFile {
    let folder = project(&[]);
    put(folder.path(), path, bytes);
    let options = ScanOptions {
        parse_timeout_ms: 30_000,
        ..ScanOptions::default()
    };
    scan(folder.path(), &options).unwrap().files.remove(0)
}

/// Makes a file too large to be parsed.
fn large(head: &str, filler: &str) -> Vec<u8> {
    format!("{head}\n{}", filler.repeat(600_000 / filler.len())).into_bytes()
}

#[test]
fn third_words_at_every_border_are_whole() {
    // Pieces are 256 KiB. The word moves over the border byte by byte.
    let border = 256 * 1024;
    for word in [
        "borderline",
        "gr\u{F6}\u{DF}enwahl",
        "\u{8CC7}\u{6599}\u{5EAB}",
    ] {
        for shift in 0..=word.len() + 1 {
            for (left, right) in [(";", ";"), ("\u{3000}", "\u{3000}"), ("(", "\r\n")] {
                let mut text = "a;".repeat(border / 2 - 40);
                while text.len() + left.len() + shift < border {
                    text.push(';');
                }
                text.push_str(left);
                text.push_str(word);
                text.push_str(right);
                text.push_str(&"b;".repeat(200_000));
                let file = scan_one("big.js", text.as_bytes());
                assert_eq!(file.status, FileStatus::Oversized);
                let Words::Listed(words) = &file.words else {
                    panic!("{word} {shift}: not known");
                };
                let found: Vec<&str> = words.iter().map(AsRef::as_ref).collect();
                let mut expected = vec!["a", "b", word];
                expected.sort_unstable();
                assert_eq!(found, expected, "{word} {shift}");
            }
        }
    }
}

#[test]
fn third_minified_code_keeps_its_names() {
    let head = "!function(e,t){var n=t.exportedName,r={keyName:1,\"quoted\":2};e[\"viaText\"](n?.chained??r),n`t${inTemplate}u`}(this,self);";
    let file = scan_one("big.min.js", &large(head, "a(b),"));
    for name in [
        "exportedName",
        "keyName",
        "quoted",
        "viaText",
        "chained",
        "inTemplate",
    ] {
        assert!(file.words.may_hold(name), "{name}");
    }
    assert!(!file.words.may_hold("absent"));
}

#[test]
fn third_more_words_than_memory_allows_are_unknown() {
    let mut text = String::with_capacity(40 * 1024 * 1024);
    let mut at = 0_u32;
    while text.len() < 38 * 1024 * 1024 {
        text.push_str(&format!("w{at:030};"));
        at += 1;
    }
    let file = scan_one("big.js", text.as_bytes());
    assert_eq!(file.words, Words::Unknown);
}

#[test]
fn third_names_with_signs_are_found() {
    let mut hidden = Vec::new();
    for (path, head, name) in [
        ("a.rb", "def a; b.valid?; end", "valid?"),
        ("a.rb", "def a; b.save!; end", "save!"),
        (
            "a.js",
            "class A { #secret = 1; b() { return this.#secret; } }",
            "#secret",
        ),
        ("a.js", "a['content-type']();", "content-type"),
        ("a.js", "a['2fa']();", "2fa"),
        ("a.rs", "fn a() { b.r#type(); }", "r#type"),
        (
            "a.cpp",
            "struct A { ~A(); }; void f(A* a) { a->~A(); }",
            "~A",
        ),
        (
            "a.js",
            "let a = b.\u{928}\u{92E}\u{938}\u{94D}\u{924}\u{947};",
            "\u{928}\u{92E}\u{938}\u{94D}\u{924}\u{947}",
        ),
    ] {
        // The name is really one that the reader gives to a symbol or a use.
        let whole = scan_one(path, head.as_bytes());
        let is_name = whole
            .facts
            .as_ref()
            .is_some_and(|facts| facts.names.iter().any(|one| one.as_ref() == name));
        let file = scan_one(path, &large(head, "a(b);\n"));
        assert_eq!(file.status, FileStatus::Oversized);
        if !file.words.may_hold(name) {
            hidden.push(format!("{path}: {name} (a name in the facts: {is_name})"));
        }
    }
    assert!(
        hidden.is_empty(),
        "used, and may_hold says no:\n{}",
        hidden.join("\n")
    );
}

#[test]
fn third_a_name_with_signs_is_found_in_a_broken_file() {
    let file = scan_one("a.rb", b"def ok; end\ndef a(\n  b.valid?\nclass )\n");
    println!("{:?} {:?} {:?}", file.status, file.reason, file.words);
    assert_ne!(file.status, FileStatus::Analyzed);
    assert!(file.words.may_hold("valid?"));
}

#[test]
fn third_sql_names_ignore_case() {
    let file = scan_one("a.sql", &large("SELECT * FROM USERS;", "SELECT 1;\n"));
    assert!(
        file.words.may_hold("users"),
        "SQL does not tell USERS and users apart"
    );
}

#[test]
fn third_other_encodings_hide_no_name() {
    let mut hidden = Vec::new();
    let latin: Vec<u8> = large("int gr\u{F6}\u{DF}e = 1;", "a(b);\n")
        .iter()
        .copied()
        .collect();
    let latin: Vec<u8> = String::from_utf8(latin)
        .unwrap()
        .chars()
        .map(|one| one as u8)
        .collect();
    if !scan_one("A.java", &latin).words.may_hold("gr\u{F6}\u{DF}e") {
        hidden.push("Latin-1, large");
    }
    if !scan_one(
        "A.java",
        "int gr\u{F6}\u{DF}e = 1;"
            .chars()
            .map(|one| one as u8)
            .collect::<Vec<u8>>()
            .as_slice(),
    )
    .words
    .may_hold("gr\u{F6}\u{DF}e")
    {
        hidden.push("Latin-1, small");
    }
    let wide = |text: &str| -> Vec<u8> { text.encode_utf16().flat_map(u16::to_le_bytes).collect() };
    if !scan_one("a.sql", &wide("SELECT * FROM orders;"))
        .words
        .may_hold("orders")
    {
        hidden.push("UTF-16 without a mark, small");
    }
    if !scan_one("a.sql", &wide(&("SELECT * FROM orders;\n".repeat(20_000))))
        .words
        .may_hold("orders")
    {
        hidden.push("UTF-16 without a mark, large");
    }
    assert!(hidden.is_empty(), "{hidden:?}");
}
