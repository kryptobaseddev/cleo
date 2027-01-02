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
        "a.go",
        "package a\nimport b \"c/d\"\ntype (\n\tE[T any] struct {\n\t\t*b.F\n\t\tg, h map[T]func(i int) `j`\n\t}\n\
         \tK interface{ ~int | string; L(m ...int) (n error) }\n)\nfunc (o *E[T]) P() (q int, r error) {\n\t\
         for s := range o.g { switch t := s.(type) { case int: go func() { o.h[1]++ }(); _ = t } }\n\treturn E[int]{g: nil}.U(1)\n}\n",
    ),
    (
        "a.rs",
        "/// Doc.\n#[a(b)]\npub(crate) struct C<'d, T: E>(pub T);\nuse f::{self, g::{H as I, *}};\nimpl<'d, T> J<K> \
         for C<'d, T> where T: L { const M: u8 = 1; fn n(&mut self, (o, p): (u8, Q)) -> Self { let Some(r) = s?.t::<U>() \
         else { return v!(self.w(1), x::y(2)) }; move |z| Self { ..z } } }\n",
    ),
    (
        "A.java",
        "package a.b;\nimport static c.D.*;\n@E(f = 1) public sealed class G<T extends H> extends I<T>.J implements K \
         permits L {\n  int m[] = {1}, n; static { o(); }\n  <P> G(final Q... r) throws S { this(r[0]); }\n  Object t() \
         { return switch (u) { case V v when v.w() -> x::y; default -> new Z() { }; }; }\n}\n",
    ),
    (
        "a.c",
        "#include <a.h>\n#define B(c) c\ntypedef struct { int d : 1; } *e_t;\nstatic inline int *f(const char g[], int \
         (*h)(void)) { struct i j = { .k = 1 }; l: goto l; return &j.k[0]; }\n",
    ),
    (
        "a.cpp",
        "namespace a::b { template <class T> struct C final : D<T>, virtual E { C() = default; operator bool() const; \
         T& operator[](int f) { return this->g[f]; } }; }\nauto h = [i = 1](auto&& j) -> int { return k::l<int>(j); };\n",
    ),
    (
        "a.rb",
        "class A::B < C\n  D = { e: 1 }.freeze\n  def f=(g, h = 1, *i, **j, &k) ; @l ||= m&.n(*i) { |(o, p), q| yield o } \
         ; end\n  private def r; \"#{s}\"; end\n  class << self; attr_reader :t; end\nend\n",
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
                    0 if chance.below(8) == 0 => changed[at] = 0,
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
        ("j.go", "f(", ").g"),
        ("k.rs", "a!(", ")"),
        ("l.rs", "fn f() {", "}"),
        ("M.java", "f(", ").g()"),
        ("n.c", "(", ")"),
        ("o.cpp", "namespace a {", "}"),
        ("p.rb", "f(", ").g"),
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
