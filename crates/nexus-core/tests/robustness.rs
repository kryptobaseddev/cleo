//! No input may stop a run, and nothing but the input decides the result.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;
use nexus_core::{FileStatus, ScanOptions, scan};

/// A small text in every language that has a reader.
const SAMPLES: &[(&str, &str)] = &[
    (
        "a.ts",
        "/** Doc \u{8CC7}. */\n@dec export class A<T> extends B implements C {\n  x: Map<string, T> = \
         new Map();\n  get y() { return this.x['k']; }\n  z = async ({ a, ...b }, [c] = []) => \
         `${a}`;\n}\nexport * from './q';\nconst { d: e } = require('f');\nfor (const g of h) g?.i!();\n",
    ),
    (
        "a.tsx",
        "export const P = (p: Q) => <R.S t={p.u} {...v}><w>x</w></R.S>;\n",
    ),
    (
        "a.js",
        "module.exports = { a, b: c };\nA.prototype.b = function () { super.c(); };\nvar d = class \
         extends E { #f = 1; static { g(); } };\n",
    ),
    (
        "a.py",
        "from .a import (b as c, d)\n@e.f(g)\nclass H(I[J], k=L):\n    \"\"\"Doc.\"\"\"\n    def \
         __init__(self, *m, **n) -> 'O':\n        self.p: Q = [r for r in s if (t := r)]\n        \
         match u:\n            case V(w=x): yield lambda y: y.z\n",
    ),
    (
        "a.sql",
        "CREATE TABLE \"a\" (b TEXT DEFAULT 'c;''d', CONSTRAINT e FOREIGN KEY (b) REFERENCES f.g \
         (h));\nCREATE TRIGGER i AFTER UPDATE OF b ON a BEGIN UPDATE j SET k = CASE WHEN 1 THEN 2 \
         END; END;\nALTER TABLE a ADD COLUMN l INT, RENAME TO m;\nDO $x$ nothing; $x$;\n",
    ),
];

/// A small generator, so that a failure can be repeated.
struct Chance(u64);

impl Chance {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, limit: usize) -> usize {
        (self.next() % limit.max(1) as u64) as usize
    }
}

#[test]
fn every_sample_is_read_whole() {
    for (path, source) in SAMPLES {
        let file = read(path, source);
        if *path == "a.sql" {
            assert_eq!(file.status, FileStatus::Unsupported);
        } else {
            assert_eq!(
                file.status,
                FileStatus::Analyzed,
                "{path}: {:?}",
                file.reason
            );
        }
        assert!(file.facts.is_some());
    }
}

#[test]
fn cut_and_changed_and_random_bytes_are_survived() {
    let folder = project(&[]);
    let mut chance = Chance(0x5EED);
    for (path, source) in SAMPLES {
        let bytes = source.as_bytes();
        for cut in 0..bytes.len() {
            put(folder.path(), &format!("cut/{cut}/{path}"), &bytes[..cut]);
        }
        for round in 0..150 {
            let mut changed = bytes.to_vec();
            for _ in 0..=chance.below(6) {
                let at = chance.below(changed.len());
                match chance.below(3) {
                    // A character that can stand in the text.
                    0 => changed[at] = b' ' + chance.below(95) as u8,
                    1 => {
                        changed.remove(at);
                    }
                    _ => {
                        let from = chance.below(changed.len());
                        let part = changed[from.min(at)..from.max(at)].to_vec();
                        drop(changed.splice(at..at, part));
                    }
                }
            }
            put(folder.path(), &format!("changed/{round}/{path}"), &changed);
            let length = chance.below(600);
            let noise: Vec<u8> = (0..length).map(|_| chance.next() as u8).collect();
            put(folder.path(), &format!("noise/{round}/{path}"), &noise);
            let text: Vec<u8> = (0..length).map(|_| b' ' + chance.below(95) as u8).collect();
            put(folder.path(), &format!("text/{round}/{path}"), &text);
        }
    }
    let result = scan_all(folder.path());
    let expected: usize = SAMPLES.iter().map(|(_, source)| source.len() + 450).sum();
    assert_eq!(result.files.len(), expected);
    for file in &result.files {
        let reason = file.reason.as_deref().unwrap_or("");
        assert!(!reason.starts_with("E_EXTRACT"), "{}: {reason}", file.path);
        assert!(
            !reason.starts_with("E_PARSE_TIMEOUT"),
            "{}: {reason}",
            file.path
        );
    }
}

#[test]
fn deep_nesting_does_not_overflow_the_stack() {
    for (path, open, close) in [
        ("a.ts", "(", ")"),
        ("b.ts", "[", "]"),
        ("c.ts", "a(", ")"),
        ("d.ts", "{", "}"),
        ("e.js", "function f() {", "}"),
        ("f.ts", "a.b(", ").c"),
        ("g.py", "(", ")"),
        ("h.py", "f(", ").g"),
        ("i.sql", "SELECT (", ")"),
    ] {
        let depth = 20_000;
        let source = format!("{}1{}", open.repeat(depth), close.repeat(depth));
        let folder = project(&[(path, &source)]);
        let options = ScanOptions {
            parse_timeout_ms: 20_000,
            ..ScanOptions::default()
        };
        let result = scan(folder.path(), &options).unwrap();
        let file = &result.files[0];
        assert!(file.facts.is_some(), "{path}: {:?}", file.reason);
    }
}

#[test]
fn threads_do_not_change_the_result() {
    let folder = project(&[]);
    for round in 0..40 {
        for (path, source) in SAMPLES {
            let source = format!("{source}\n{source}");
            put(folder.path(), &format!("{round}/{path}"), source.as_bytes());
        }
    }
    let bytes = |threads| {
        let options = ScanOptions {
            threads,
            ..ScanOptions::default()
        };
        let result = scan(folder.path(), &options).unwrap();
        (serde_json::to_vec(&result).unwrap(), result.cache_update)
    };
    let one = bytes(1);
    assert_eq!(one, bytes(8));
    assert_eq!(one, bytes(0));
}

#[test]
fn a_result_survives_json() {
    let folder = project(SAMPLES);
    let mut result = scan_all(folder.path());
    let text = serde_json::to_string(&result).unwrap();
    result.cache_update.clear();
    assert_eq!(
        serde_json::from_str::<nexus_core::ScanResult>(&text).unwrap(),
        result
    );
}
