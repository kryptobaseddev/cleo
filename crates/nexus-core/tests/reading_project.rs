//! Findings of the second reader: each test states what should hold.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used, clippy::all)]

mod common;

use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use common::*;
use nexus_core::{Cache, FileStatus, ScanOptions, ScanResult, scan};

fn paths(result: &ScanResult) -> Vec<&str> {
    result.files.iter().map(|file| file.path.as_str()).collect()
}

fn filled(result: &ScanResult) -> Cache {
    let mut cache = Cache::default();
    cache.update(result.cache_update.clone());
    cache
}

fn with_cache(cache: &Cache) -> ScanOptions<'_> {
    ScanOptions {
        cache: Some(cache),
        ..ScanOptions::default()
    }
}

// ---- links and names

#[cfg(unix)]
#[test]
fn a_link_does_not_bring_in_what_stands_outside_the_root() {
    use std::os::unix::fs::symlink;
    let outside = project(&[("secret.ts", "export const password = 'x';")]);
    let folder = project(&[("a.ts", "")]);
    symlink(
        outside.path().join("secret.ts"),
        folder.path().join("link.ts"),
    )
    .unwrap();
    assert_eq!(paths(&scan_all(folder.path())), ["a.ts"]);
}

#[cfg(unix)]
#[test]
fn a_link_does_not_bring_in_what_the_rules_leave_out() {
    use std::os::unix::fs::symlink;
    let folder = project(&[
        ("a.ts", ""),
        (".env.ts", "x"),
        ("private/b.ts", "y"),
        (".gitignore", "private/\n"),
    ]);
    symlink(".env.ts", folder.path().join("one.ts")).unwrap();
    symlink("private/b.ts", folder.path().join("two.ts")).unwrap();
    assert_eq!(paths(&scan_all(folder.path())), ["a.ts"]);
}

#[cfg(unix)]
#[test]
fn a_root_that_is_a_link_into_a_repository_keeps_its_rules() {
    use std::os::unix::fs::symlink;
    let folder = project(&[
        ("repo/app/a.ts", ""),
        ("repo/app/no.ts", ""),
        ("repo/.gitignore", "no.ts\n"),
    ]);
    git(&folder.path().join("repo"), &["init", "--quiet"]);
    symlink(folder.path().join("repo/app"), folder.path().join("link")).unwrap();
    assert_eq!(paths(&scan_all(&folder.path().join("repo/app"))), ["a.ts"]);
    assert_eq!(paths(&scan_all(&folder.path().join("link"))), ["a.ts"]);
}

#[cfg(target_os = "linux")]
#[test]
fn names_that_are_not_unicode_are_reported() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let folder = project(&[("a.ts", "")]);
    for name in [&b"b\xFF.ts"[..], b"b\xFE.ts"] {
        fs::write(folder.path().join(OsStr::from_bytes(name)), "x").unwrap();
    }
    let result = scan_all(folder.path());
    assert_eq!(paths(&result), ["a.ts"]);
    assert_eq!(result.left_out.len(), 2);
    assert_ne!(
        result.left_out[0].path, result.left_out[1].path,
        "both gaps have one path"
    );
}

// ---- rules of Git

#[test]
fn braces_in_an_ignore_rule_are_plain_signs() {
    let folder = project(&[(".gitignore", "*.{ts,js}\n"), ("a.ts", ""), ("b.js", "")]);
    git(folder.path(), &["init", "--quiet"]);
    assert_eq!(paths(&scan_all(folder.path())), ["a.ts", "b.js"]);
}

#[test]
fn many_ignore_files_give_what_git_gives() {
    let parts = [
        "a", "b", "ab", "a b", "#c", "!d", "x.ts", "y.ts", "a.b.ts", "[z].ts", "q?.ts", "K.ts",
    ];
    let rules = [
        "a",
        "/a",
        "a/",
        "a/*",
        "!a/b",
        "**/b",
        "b/**",
        "a/**/x.ts",
        "*.ts",
        "!x.ts",
        "!/x.ts",
        "?.ts",
        "[xy].ts",
        "[!x].ts",
        "[^x].ts",
        "\\#c",
        "\\!d",
        "#c",
        "a\\ b",
        "a b  ",
        "x.ts ",
        "!*/",
        "/*",
        "!/b",
        "ab/",
        "!ab/x.ts",
        "**",
        "a**b",
        "*b*",
        "\\[z\\].ts",
        "[z].ts",
        "q\\?.ts",
        "a/b/",
        "/a/b",
        "./a",
        "a//b",
        "k.ts",
        "[[:alpha:]].ts",
        "!",
        "/",
        "**/",
        "a/**",
        "!a/**",
        "[",
        "x\\",
        "\\x.ts",
        "*.",
        "{a,b}",
    ];
    let mut seed = 0x5EED_u64;
    let mut below = |limit: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % limit as u64) as usize
    };
    let mut wrong = Vec::new();
    for round in 0..250 {
        let folder = project(&[]);
        let root = folder.path();
        git(root, &["init", "--quiet"]);
        git(root, &["config", "core.excludesFile", "/dev/null"]);
        for _ in 0..14 {
            let depth = 1 + below(3);
            let path: Vec<&str> = (0..depth).map(|_| parts[below(parts.len())]).collect();
            let file = root.join(path.join("/"));
            if fs::create_dir_all(file.parent().unwrap()).is_ok() && !file.exists() {
                let _ = fs::write(file, "");
            }
        }
        let mut told = String::new();
        for place in ["", "a/", "b/"] {
            if !place.is_empty() && (!root.join(place).is_dir() || below(2) == 0) {
                continue;
            }
            let lines: Vec<&str> = (0..1 + below(4))
                .map(|_| rules[below(rules.len())])
                .collect();
            fs::write(root.join(place).join(".gitignore"), lines.join("\n")).unwrap();
            told.push_str(&format!("{place}: {lines:?} "));
        }
        let output = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["ls-files", "-z", "--others", "--exclude-standard"])
            .output()
            .unwrap();
        let mut expected: Vec<String> = String::from_utf8(output.stdout)
            .unwrap()
            .split('\0')
            .filter(|path| !path.is_empty() && !path.ends_with(".gitignore"))
            .map(str::to_owned)
            .collect();
        expected.sort();
        let found: Vec<String> = paths(&scan_all(root))
            .into_iter()
            .map(str::to_owned)
            .collect();
        if found != expected {
            let more: Vec<_> = found.iter().filter(|one| !expected.contains(one)).collect();
            let less: Vec<_> = expected.iter().filter(|one| !found.contains(one)).collect();
            wrong.push(format!(
                "{round}: {told} too many {more:?} missing {less:?}"
            ));
        }
    }
    println!("{} of 250 differ\n{}", wrong.len(), wrong.join("\n"));
    assert!(wrong.is_empty());
}

#[cfg(unix)]
#[test]
fn listing_files_runs_no_program_that_the_repository_names() {
    use std::os::unix::fs::PermissionsExt;
    let folder = project(&[("a.ts", "")]);
    git(folder.path(), &["init", "--quiet"]);
    git(folder.path(), &["add", "a.ts"]);
    let hook = folder.path().join(".git/hook");
    let mark = folder.path().join(".git/was-run");
    fs::write(&hook, format!("#!/bin/sh\ntouch '{}'\n", mark.display())).unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    git(
        folder.path(),
        &["config", "core.fsmonitor", hook.to_str().unwrap()],
    );
    scan_all(folder.path());
    assert!(!mark.exists(), "the scan ran the program in core.fsmonitor");
}

/// Runs in a process of its own, with a Git that is slow.
#[test]
#[ignore = "started by a_cancel_is_heard_while_git_works"]
fn cancel_with_a_slow_git() {
    let root = std::env::var_os("SCAN_ROOT").unwrap();
    let cancel = AtomicBool::new(false);
    let start = Instant::now();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            std::thread::sleep(Duration::from_millis(200));
            cancel.store(true, Ordering::Relaxed);
        });
        let options = ScanOptions {
            cancel: Some(&cancel),
            ..ScanOptions::default()
        };
        let error = scan(Path::new(&root), &options).unwrap_err();
        println!("{error:?} after {:?}", start.elapsed());
    });
    assert!(
        start.elapsed() < Duration::from_secs(1),
        "{:?}",
        start.elapsed()
    );
}

#[cfg(unix)]
#[test]
fn a_cancel_is_heard_while_git_works() {
    use std::os::unix::fs::PermissionsExt;
    let folder = project(&[
        ("repo/a.ts", ""),
        ("bin/git", "#!/bin/sh\nexec /bin/sleep 4\n"),
    ]);
    git(&folder.path().join("repo"), &["init", "--quiet"]);
    fs::set_permissions(
        folder.path().join("bin/git"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "cancel_with_a_slow_git", "--ignored"])
        .env("SCAN_ROOT", folder.path().join("repo"))
        .env("PATH", folder.path().join("bin"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

// ---- cache

#[test]
fn a_cache_forgets_files_that_are_gone() {
    let folder = project(&[("a.ts", "const a = 1;")]);
    let mut cache = filled(&scan_all(folder.path()));
    for round in 0..5 {
        fs::rename(
            folder.path().join(if round == 0 {
                "a.ts".to_owned()
            } else {
                format!("a{}.ts", round - 1)
            }),
            folder.path().join(format!("a{round}.ts")),
        )
        .unwrap();
        let result = scan(folder.path(), &with_cache(&cache)).unwrap();
        cache.update(result.cache_update);
        cache.remove(&result.forgotten);
    }
    assert_eq!(cache.len(), 1, "one file, and entries of its old names");
}

#[test]
fn two_runs_can_save_at_once() {
    let folder = project(&[("a.ts", "const a = 1;"), ("b.ts", "const b = 1;")]);
    let cache = filled(&scan_all(folder.path()));
    let place = project(&[]);
    let file = place.path().join("cache.bin");
    let failed: Vec<String> = std::thread::scope(|scope| {
        let all: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    (0..300)
                        .filter_map(|_| {
                            let saved = cache
                                .save(&file)
                                .err()
                                .map(|error| format!("save: {error}"));
                            saved.or_else(|| {
                                (Cache::load(&file).len() != 2)
                                    .then(|| "load: not whole".to_owned())
                            })
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        all.into_iter()
            .flat_map(|one| one.join().unwrap())
            .collect()
    });
    assert!(
        failed.is_empty(),
        "{} of 1200, first: {}",
        failed.len(),
        failed[0]
    );
}

#[test]
fn a_save_that_fails_leaves_nothing_behind() {
    let folder = project(&[("a.ts", "")]);
    let cache = filled(&scan_all(folder.path()));
    let place = project(&[("cache.bin/x", "")]);
    assert!(cache.save(&place.path().join("cache.bin")).is_err());
    let names: Vec<_> = fs::read_dir(place.path())
        .unwrap()
        .map(|one| one.unwrap().file_name())
        .collect();
    assert_eq!(names, ["cache.bin"]);
}

#[test]
fn a_damaged_time_in_the_cache_is_not_trusted() {
    // Two files of one size change places: with times trusted nobody opens them.
    let folder = project(&[("a.ts", "const a = 1;"), ("b.ts", "const b = 1;")]);
    let first = scan_all(folder.path());
    let mut entries = first.cache_update.clone();
    put(folder.path(), "a.ts", b"const z = 1;");
    let now = scan_all(folder.path()).files[0].mtime_ms;
    entries[0].mtime_ms = now;
    let mut cache = Cache::default();
    cache.update(entries);
    let result = scan(
        folder.path(),
        &ScanOptions {
            trust_times: true,
            ..with_cache(&cache)
        },
    )
    .unwrap();
    assert_eq!(
        symbols(facts(&result.files[0])),
        ["constant z"],
        "the checksum does not cover size and time"
    );
}

// ---- limits

fn time_of(path: &str, source: &str) -> (Duration, FileStatus, String) {
    let folder = project(&[(path, source)]);
    let start = Instant::now();
    let result = scan_all(folder.path());
    let file = &result.files[0];
    (
        start.elapsed(),
        file.status,
        file.reason.clone().unwrap_or_default(),
    )
}

#[test]
fn the_time_for_one_file_holds() {
    let many = |one: &str, size: usize| one.repeat(size / one.len());
    let cases = [
        (
            "same name declared often",
            "a.ts",
            many("function f(){}\n", 440_000) + &many("f();\n", 60_000),
        ),
        ("comments in one line", "b.ts", many("/**/a;", 500_000)),
        (
            "same name assigned often",
            "c.py",
            many("x=1\n", 250_000) + &many("x()\n", 250_000),
        ),
        (
            "locals of one name",
            "d.rs",
            format!(
                "fn f(){{{}{}}}",
                many("let x=1;", 250_000),
                many("x();", 250_000)
            ),
        ),
        (
            "one long chain",
            "e.ts",
            format!("a{};", many(".b()", 500_000)),
        ),
        ("one long sum", "f.ts", format!("a{};", many("+a", 500_000))),
        ("open brackets", "g.ts", many("{[(", 500_000)),
        ("open generics", "h.ts", many("a<b<", 500_000)),
        (
            "parts of a query",
            "i.sql",
            format!(
                "CREATE VIEW v AS WITH {} SELECT 1 {};",
                many("a AS (SELECT 1),", 250_000),
                many("FROM b ", 250_000)
            ),
        ),
        ("tables", "j.sql", many("CREATE TABLE a(b);", 500_000)),
        ("case", "k.sql", many("CASE ", 500_000)),
        (
            "macro words",
            "l.rs",
            format!("fn f(){{m!({});}}", many("a.b(c) ", 500_000)),
        ),
        (
            "go literals",
            "m.go",
            format!("package a\nvar x = []T{{{}}}\n", many("{A: b},", 500_000)),
        ),
    ];
    let mut slow = Vec::new();
    for (name, path, source) in cases {
        let (time, status, reason) = time_of(path, &source);
        println!("{name}: {time:?} {status:?} {reason}");
        // One second is allowed, and this is a build without optimization.
        if time > Duration::from_secs(4) {
            slow.push(format!("{name}: {time:?}"));
        }
    }
    assert!(slow.is_empty(), "{slow:#?}");
}

#[test]
fn nested_json_is_data() {
    let source = format!("{}{}", "[".repeat(200), "]".repeat(200));
    let file = read("a.json", &source);
    assert_eq!(file.status, FileStatus::Analyzed, "{:?}", file.reason);
}

// ---- what a result says about its gaps

#[test]
fn a_file_says_that_uses_of_types_are_not_read() {
    let mut silent = Vec::new();
    for (path, source) in [
        (
            "a.ts",
            "function size(shape: Order[]): number { return 1; }\n",
        ),
        ("A.java", "class A { java.util.List<Order> all; }\n"),
        ("B.java", "@Order class B {}\n"),
        ("a.go", "package a\nvar m map[string]Order\n"),
        ("a.rs", "fn a(x: Vec<Order>) {}\n"),
        ("a.py", "def a(x: list[Order]): pass\n"),
        ("a.cpp", "std::vector<Order> all;\n"),
    ] {
        let file = read(path, source);
        let told = file.capabilities.limitations.join(" ").to_lowercase();
        let names = serde_json::to_string(&file.facts.as_ref().unwrap().names).unwrap();
        println!("{path}: {:?} {names} {told}", file.status);
        if !names.contains("Order") && !told.contains("type") {
            silent.push(path);
        }
    }
    assert!(
        silent.is_empty(),
        "Order is used, and neither facts nor limitations say so: {silent:?}"
    );
}

#[test]
fn a_file_that_was_not_read_asks_for_what_code_asks_for() {
    let file = read("big.ts", &"a;".repeat(300 * 1024));
    let asked = serde_json::to_value(&file.capabilities.requested).unwrap();
    assert!(
        asked
            .as_array()
            .unwrap()
            .iter()
            .any(|one| one == "call-references"),
        "{asked}"
    );
}

#[test]
fn the_totals_count_every_kind_of_gap() {
    let folder = project(&[
        ("big.ts", &"a;".repeat(300 * 1024)),
        ("a.svelte", "<script>a()</script>"),
        ("b.ts", ""),
    ]);
    put(folder.path(), "latin.ts", &[b'/', b'/', 0xE9, b'\n']);
    let summary = serde_json::to_value(scan_all(folder.path()).summary).unwrap();
    println!("{summary}");
    for name in ["oversized", "failed", "unsupported"] {
        assert!(summary.get(name).is_some(), "no count of {name}: {summary}");
    }
}

// ---- ids

#[test]
fn an_unrelated_declaration_changes_no_id() {
    let cases = [
        (
            "a.ts",
            "function unrelated() {}\n",
            "class A { b() {} }\nconst c = { d: () => 1 };\nfunction e() { [1].map(() => 2); }\n",
        ),
        (
            "a.py",
            "def unrelated():\n    pass\n\n",
            "class A:\n    def b(self):\n        self.c = lambda: 1\n\ndef d():\n    return [x for x in y]\n",
        ),
        (
            "a.rs",
            "impl Clone for [u8; 3] { fn e(&self) {} }\n",
            "struct A { b: u8 }\nimpl A { fn c(&self) {} }\nfn e() {}\n",
        ),
        (
            "a.cpp",
            "namespace n { void unrelated(); }\n",
            "namespace n { void f() {} }\nvoid g() {}\n",
        ),
        (
            "A.java",
            "class Unrelated {}\n",
            "class A { void b() {} int c; class D { void e() {} } }\n",
        ),
        (
            "a.rb",
            "module Unrelated; end\n",
            "module M\n  class A\n    def b; end\n  end\nend\n",
        ),
        (
            "a.sql",
            "CREATE TABLE unrelated (a INT);\n",
            "CREATE TABLE a (b INT);\nCREATE INDEX c ON a (b);\n",
        ),
    ];
    let mut lost = Vec::new();
    for (path, above, source) in cases {
        let ids = |source: &str| -> Vec<String> {
            let file = read(path, source);
            let facts = facts(&file);
            let sql = facts
                .sql
                .iter()
                .flat_map(|sql| sql.objects.iter().map(|one| one.part.clone()));
            (0..facts.symbols.len())
                .map(|at| facts.qualified_name(at as u32))
                .chain(sql)
                .collect()
        };
        let after = ids(&format!("{above}{source}"));
        lost.extend(
            ids(source)
                .into_iter()
                .filter(|id| !after.contains(id))
                .map(|id| format!("{path}: {id} in {after:?}")),
        );
        // The same name must still mean the same thing: places are compared by text.
        let before = read(path, source);
        let later = read(path, &format!("{above}{source}"));
        let (one, two) = (facts(&before), facts(&later));
        for at in 0..one.symbols.len() {
            let id = one.qualified_name(at as u32);
            let other = (0..two.symbols.len()).find(|at| two.qualified_name(*at as u32) == id);
            let Some(other) = other else { continue };
            let (a, b) = (&one.symbols[at], &two.symbols[other]);
            // A namespace that is opened twice is one namespace: both blocks are it.
            let is_space = a.kind == nexus_core::SymbolKind::Namespace;
            if !is_space && b.start != a.start + above.len() as u32 {
                lost.push(format!("{path}: {id} now names another symbol"));
            }
        }
    }
    assert!(lost.is_empty(), "{lost:#?}");
}

/// Files that this crate's authors may not look at are only counted.
fn may_be_shown(path: &str) -> bool {
    !path.starts_with("packages/nexus/src/") && path != "packages/contracts/src/graph.ts"
}

#[test]
fn this_repository_has_no_two_symbols_with_one_id() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let options = ScanOptions {
        parse_timeout_ms: 30_000,
        ..ScanOptions::default()
    };
    let start = Instant::now();
    let result = scan(&root, &options).unwrap();
    println!("{:?} in {:?}", result.summary, start.elapsed());
    let (mut twice, mut numbered, mut unclear, mut hidden) = (Vec::new(), 0, Vec::new(), 0);
    for file in &result.files {
        let Some(facts) = &file.facts else { continue };
        let mut names: Vec<String> = (0..facts.symbols.len())
            .map(|at| facts.qualified_name(at as u32))
            .collect();
        numbered += names.iter().filter(|name| name.contains('~')).count();
        names.sort_unstable();
        let same = names
            .windows(2)
            .filter(|two| two[0] == two[1])
            .map(|two| format!("{} {}", file.path, two[0]));
        let vague = calls(facts)
            .into_iter()
            .filter(|line| line.contains("= one of"))
            .map(|line| format!("{} {line}", file.path));
        if may_be_shown(&file.path) {
            twice.extend(same);
            unclear.extend(vague);
        } else {
            hidden += same.count() + vague.count();
        }
    }
    println!(
        "same id {}, numbered {numbered}, unclear calls {}, not shown {hidden}",
        twice.len(),
        unclear.len()
    );
    for one in twice.iter().take(40).chain(unclear.iter().take(40)) {
        println!("  {one}");
    }
    let mut gaps: Vec<String> = result
        .files
        .iter()
        .filter(|file| file.partly_read || file.status == FileStatus::Failed)
        .filter(|file| may_be_shown(&file.path))
        .map(|file| format!("  gap {} {:?}", file.path, file.reason))
        .collect();
    gaps.truncate(40);
    println!("{}", gaps.join("\n"));
    assert!(twice.is_empty(), "{} symbols share an id", twice.len());
}

// ---- syntax

#[test]
fn valid_code_of_today_is_read_whole() {
    let mut wrong = Vec::new();
    for (path, code) in [
        (
            "a.ts",
            "class A { accessor x = 1; static accessor #y = 2; }",
        ),
        (
            "a.ts",
            "function f<const T extends readonly unknown[]>(x: T): asserts x is T {}",
        ),
        ("a.ts", "const f = <T,>(x: T) => x;"),
        (
            "a.ts",
            "import type X = require('x'); export import Y = Z.W;",
        ),
        (
            "a.ts",
            "type T = `a-${string}`; let s: unique symbol; type C = abstract new () => object;",
        ),
        (
            "a.ts",
            "type M<T> = { readonly [K in keyof T as `get${K & string}`]-?: T[K] };",
        ),
        (
            "a.ts",
            "for await (const x of y) { z ??= x?.[0]?.(1) ?? 2; }",
        ),
        (
            "a.ts",
            "class A { #x = 1; has(o: object) { return #x in o; } static { A.y = 1; } declare z: number; override w(): void {} }",
        ),
        ("a.ts", "async function f() { await using a = b(); }"),
        (
            "a.ts",
            "type A = typeof import('x', { with: { 'resolution-mode': 'import' } });",
        ),
        (
            "a.ts",
            "function f(this: Window, ...[a, b]: [number, string]) {}",
        ),
        (
            "a.ts",
            "type F = { <T>(x: T): T; new (x: number): F; readonly [key: string]: unknown; get a(): number; set a(v: number); };",
        ),
        (
            "a.ts",
            "let x = a! + b!; let y = <T>z; label: for (;;) break label;",
        ),
        (
            "a.ts",
            "type I<in out T> = T extends [infer H extends string, ...infer R] ? H : never;",
        ),
        ("a.ts", "export default interface Foo {} "),
        ("a.ts", "const r = /[\\p{L}--[a-z]]/v; const n = 1_000n; "),
        (
            "a.ts",
            "enum E { A = 1 << 2, 'b-c' = A | 1 } declare const enum F { X }",
        ),
        (
            "a.ts",
            "let type = 1, of = 2, get = 3, async = 4, namespace = 5, declare = 6, module = 7; type = of;",
        ),
        (
            "a.tsx",
            "const a = <T extends object>(p: T) => <A.B<T> {...p} x:y='1'>{/* c */}&nbsp;{...[1]}</A.B>;",
        ),
        ("a.tsx", "const a = <div>don't {'{'} x</div>;"),
        (
            "a.js",
            "import { 'a-b' as c } from './x' with { type: 'json' }; export { c as 'd-e' };",
        ),
        ("a.js", "<!-- old\nlet a = b --> c; \n"),
        ("a.js", "#!/usr/bin/env node\nconst { a = 1, ...b } = c; "),
        ("a.py", "print(f'{x!r:>{width}} {y[\"a\"]} {f\"{z}\"}')\n"),
        ("a.py", "def f(a, /, b, *, c): ...\n"),
        ("a.py", "class A[T: int, *Ts, **P]: ...\n"),
        ("a.py", "with (open('a') as a, open('b') as b): pass\n"),
        (
            "a.py",
            "x = *a, *b\nasync def f():\n    return [y async for y in z]\n",
        ),
        ("a.py", "match x:\n    case {'a': [1, *_]} | A.B(): pass\n"),
        ("a.py", "try:\n    pass\nexcept A, B:\n    pass\n"),
        ("a.py", "name = t'hello {x}'\n"),
        (
            "a.rs",
            "fn f() { let x = &raw const y; let c = c\"a\"; if let Some(a) = b && a {} }",
        ),
        (
            "a.rs",
            "trait A { type B<'a> where Self: 'a; fn f() -> impl Sized; async fn g(); }",
        ),
        (
            "a.rs",
            "fn f() -> impl Sized + use<'_> {} const _: () = const { assert!(true) }; fn g(x: impl for<'a> Fn(&'a u8)) {}",
        ),
        (
            "a.rs",
            "fn f(x: u8) { match x { 0..=9 | 20.. => {}, ..5 => {}, _ if let Some(y) = z => {} } }",
        ),
        (
            "a.go",
            "package a\ntype A[T any] = B[T]\nfunc f() { for range 3 {}; for i := range g {} ; clear(m); x := min(1, 2) }\n",
        ),
        (
            "a.go",
            "package a\ntype T interface { ~[]byte | comparable; M() }\nvar x = 0b1_0 + 0o7 + 0x1p-2\n",
        ),
        (
            "A.java",
            "class A { void f(Object o) { if (o instanceof P(var x, _) && x > 1) {} var s = \"\"\"\n  a \"b\"\n  \"\"\"; } }",
        ),
        ("A.java", "void main() { System.out.println(1); }"),
        (
            "A.java",
            "@interface B { int[] value() default {1}; } class C<@N T> { int @N [] a; <T> void f(C<T> this) {} }",
        ),
        (
            "A.java",
            "class A { int f(E e) { return switch (e) { case X, Y -> { yield 1; } case null, default -> 2; }; } }",
        ),
        (
            "a.c",
            "int f(int a[static 3]) { return _Generic(a, int *: 1, default: 2); } [[nodiscard]] static_assert(1);",
        ),
        (
            "a.cpp",
            "template <typename T> concept C = requires(T a) { { a.b() } -> std::same_as<int>; }; auto f(C auto x) requires true { co_return x <=> 1; }",
        ),
        (
            "a.rb",
            "def a = 1\ndef b(*, **, &) = c(*, **, &)\ncase x\nin {a: Integer => n, **nil} if n > 1 then n\nend\n",
        ),
    ] {
        let file = read(path, code);
        if file.status != FileStatus::Analyzed {
            wrong.push(format!(
                "{path} {:?}: {code}",
                file.reason.unwrap_or_default()
            ));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// The pinned grammars do not know these. What counts is that the file says so,
/// and that the code around is read.
#[test]
fn valid_code_that_no_grammar_knows_is_reported() {
    for (path, code) in [
        ("a.js", "import defer * as ns from 'x';"),
        (
            "a.rs",
            "#[unsafe(no_mangle)] pub unsafe extern \"C\" fn f() {} unsafe extern \"C\" { pub safe static X: u8; }",
        ),
        (
            "A.java",
            "import module java.base; class A { A() { int x = 1; super(); } }",
        ),
        (
            "a.cpp",
            "export module a; import std; struct A { A() = default; explicit(true) A(int); auto operator<=>(const A &) const = default; };",
        ),
        ("a.mjs", "const key = (a, b) => `${a}\0${b}`;"),
    ] {
        let around = if path.ends_with(".rs") {
            "fn kept() {}"
        } else {
            ""
        };
        let file = read(path, &format!("{code}\n{around}\n"));
        assert_eq!(
            file.status,
            FileStatus::Failed,
            "{path} is read now: {code}"
        );
        assert!(file.partly_read, "{path}");
        assert!(
            file.words.may_hold("a") || file.words.may_hold("x"),
            "{path}"
        );
    }
}

#[test]
fn the_time_of_sql_grows_with_its_size() {
    for name in ["tables", "parts"] {
        for size in [60_000, 120_000, 240_000, 480_000] {
            let source = if name == "parts" {
                let (parts, uses) = ("a AS (SELECT 1),", "FROM b ");
                format!(
                    "CREATE VIEW v AS WITH {} SELECT 1 {};",
                    parts.repeat(size / 2 / parts.len()),
                    uses.repeat(size / 2 / uses.len())
                )
            } else {
                "CREATE TABLE a(b);".repeat(size / 18)
            };
            println!("{name} {size}: {:?}", time_of("a.sql", &source).0);
        }
    }
    let folder = project(&[("a.sql", &"CREATE TABLE a(b);".repeat(26_000))]);
    let options = ScanOptions {
        deadline: Some(Instant::now() + Duration::from_millis(300)),
        ..ScanOptions::default()
    };
    let start = Instant::now();
    let _ = scan(folder.path(), &options);
    assert!(
        start.elapsed() < Duration::from_millis(1_000),
        "deadline of 300 ms, back after {:?}",
        start.elapsed()
    );
}

#[test]
fn an_ignore_file_with_windows_line_ends_works() {
    let folder = project(&[
        (".gitignore", "no.ts\r\nout.ts\r\n"),
        ("no.ts", ""),
        ("a.ts", ""),
    ]);
    assert_eq!(paths(&scan_all(folder.path())), ["a.ts"]);
}

#[test]
fn upper_and_lower_case_follow_the_setting_of_git() {
    for value in ["true", "false"] {
        let folder = project(&[
            (".gitignore", "Secret.ts\n"),
            ("secret.ts", ""),
            ("a.ts", ""),
        ]);
        git(folder.path(), &["init", "--quiet"]);
        git(folder.path(), &["config", "core.ignorecase", value]);
        let output = Command::new("git")
            .arg("-C")
            .arg(folder.path())
            .args(["ls-files", "--others", "--exclude-standard"])
            .output()
            .unwrap();
        let text = String::from_utf8(output.stdout).unwrap();
        let expected: Vec<&str> = text.lines().filter(|line| *line != ".gitignore").collect();
        assert_eq!(
            paths(&scan_all(folder.path())),
            expected,
            "core.ignorecase={value}"
        );
    }
}
