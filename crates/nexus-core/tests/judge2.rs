//! The judge's second look at T16828. Not meant for main: it reads what a runner
//! has on its disk, and hostile files made of the tokens of each grammar.

#![allow(
    missing_docs,
    clippy::all,
    clippy::pedantic,
    clippy::unwrap_used,
    clippy::expect_used
)]

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use common::*;
use nexus_core::{FileStatus, ScanOptions, scan};
use tree_sitter::Language;

const MOST: usize = 480_000;

fn languages() -> Vec<(&'static str, Language)> {
    vec![
        ("a.ts", nexus_grammar_typescript::LANGUAGE_TYPESCRIPT.into()),
        ("a.tsx", nexus_grammar_typescript::LANGUAGE_TSX.into()),
        ("a.js", tree_sitter_javascript::LANGUAGE.into()),
        ("a.py", nexus_grammar_scanners::LANGUAGE_PYTHON.into()),
        ("a.go", tree_sitter_go::LANGUAGE.into()),
        ("a.rs", tree_sitter_rust::LANGUAGE.into()),
        ("A.java", tree_sitter_java::LANGUAGE.into()),
        ("a.c", tree_sitter_c::LANGUAGE.into()),
        ("a.cpp", tree_sitter_cpp::LANGUAGE.into()),
        ("a.rb", nexus_grammar_scanners::LANGUAGE_RUBY.into()),
    ]
}

struct Chance(u64);
impl Chance {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) as usize) % limit.max(1)
    }
}

fn peak_kb() -> u64 {
    fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|text| {
            let line = text
                .lines()
                .find(|line| line.starts_with("VmHWM"))?
                .to_owned();
            line.split_whitespace().nth(1)?.parse().ok()
        })
        .unwrap_or(0)
}

#[test]
#[ignore = "started by the others"]
fn j2_child() {
    let root = PathBuf::from(std::env::var_os("SCAN_ROOT").unwrap());
    let start = Instant::now();
    let options = ScanOptions {
        threads: 4,
        ..ScanOptions::default()
    };
    let result = scan(&root, &options).unwrap();
    let mut codes: BTreeMap<String, usize> = BTreeMap::new();
    for file in &result.files {
        let reason = file.reason.as_deref().unwrap_or("read whole");
        *codes
            .entry(reason.split(':').next().unwrap().to_owned())
            .or_default() += 1;
    }
    println!(
        "TOLD {} files {:?} peak {} MB {codes:?}",
        result.files.len(),
        start.elapsed(),
        peak_kb() / 1024
    );
    for one in result
        .left_out
        .iter()
        .filter(|one| one.status == FileStatus::Failed)
        .take(3)
    {
        println!("TOLD left out {}: {}", one.path, one.reason);
    }
    for file in &result.files {
        let reason = file.reason.as_deref().unwrap_or("");
        assert!(!reason.starts_with("E_EXTRACT"), "{}: {reason}", file.path);
    }
}

fn child(root: &Path) -> (bool, String) {
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "j2_child", "--ignored", "--nocapture"])
        .env("SCAN_ROOT", root)
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout).into_owned()
        + &String::from_utf8_lossy(&output.stderr);
    for line in text.lines().filter(|line| line.contains("TOLD ")) {
        println!("  {line}");
    }
    (
        output.status.success(),
        format!("{}\n{}", output.status, &text[..text.len().min(1500)]),
    )
}

fn read_all(path: &str, files: &[Vec<u8>]) -> Option<String> {
    let folder = project(&[]);
    for (at, bytes) in files.iter().enumerate() {
        put(folder.path(), &format!("{at}/{path}"), bytes);
    }
    let (fine, told) = child(folder.path());
    (!fine).then_some(told)
}

/// Every token of a grammar repeated alone and with others, up to the largest file.
fn soups(language: &Language, chance: &mut Chance) -> Vec<Vec<u8>> {
    let tokens: Vec<String> = (0..language.node_kind_count() as u16)
        .filter(|id| !language.node_kind_is_named(*id))
        .filter_map(|id| language.node_kind_for_id(id))
        .filter(|kind| !kind.is_empty() && *kind != "end")
        .map(|kind| {
            let is_word = kind.chars().all(|one| one.is_alphanumeric() || one == '_');
            if is_word {
                format!("{kind} ")
            } else {
                kind.to_owned()
            }
        })
        .collect();
    let repeat = |piece: &str| piece.repeat(MOST / piece.len().max(1)).into_bytes();
    let mut files: Vec<Vec<u8>> = tokens.iter().map(|one| repeat(one)).collect();
    for _ in 0..160 {
        let count = 2 + chance.below(4);
        let piece: String = (0..count)
            .map(|_| {
                if chance.below(4) == 0 {
                    ["a", "1", "\n", " ", "'b'", "a.b"][chance.below(6)].to_owned()
                } else {
                    tokens[chance.below(tokens.len())].clone()
                }
            })
            .collect();
        files.push(repeat(&piece));
    }
    // No order at all.
    for _ in 0..40 {
        let mut text = String::new();
        while text.len() < 60_000 {
            text.push_str(&tokens[chance.below(tokens.len())]);
            text.push_str(["", " ", "\n", "a"][chance.below(4)]);
        }
        files.push(text.into_bytes());
    }
    files
}

#[test]
fn j2_soups_of_tokens_are_survived() {
    let mut found = Vec::new();
    for (number, (path, language)) in languages().into_iter().enumerate() {
        let mut chance = Chance(77 + number as u64);
        let files = soups(&language, &mut chance);
        println!("{path}: {} files", files.len());
        let Some(mut problem) = read_all(path, &files) else {
            continue;
        };
        let mut rest = files.as_slice();
        while rest.len() > 1 {
            let (one, two) = rest.split_at(rest.len() / 2);
            let Some((half, same)) = [one, two]
                .into_iter()
                .find_map(|half| Some((half, read_all(path, half)?)))
            else {
                break;
            };
            (rest, problem) = (half, same);
        }
        let text = String::from_utf8_lossy(&rest[0]);
        found.push(format!(
            "{path}: {} file(s) {:?}\n{problem}",
            rest.len(),
            text.chars().take(80).collect::<String>()
        ));
    }
    assert!(found.is_empty(), "{}", found.join("\n\n"));
}

/// Real code of a runner: toolchains, libraries and headers.
#[test]
fn j2_real_code_is_not_refused() {
    let mut roots: Vec<PathBuf> = [
        "/opt/hostedtoolcache/go",
        "/opt/hostedtoolcache/Python",
        "/opt/hostedtoolcache/Ruby",
        "/opt/hostedtoolcache/node",
        "/usr/include",
        "/usr/lib/python3",
    ]
    .iter()
    .map(PathBuf::from)
    .filter(|path| path.is_dir())
    .collect();
    if let Some(home) = std::env::home_dir() {
        roots.extend(
            [home.join(".cargo/registry/src")]
                .into_iter()
                .filter(|path| path.is_dir()),
        );
    }
    let mut refused = Vec::new();
    for root in &roots {
        let start = Instant::now();
        let options = ScanOptions {
            parse_timeout_ms: 10_000,
            ..ScanOptions::default()
        };
        let Ok(result) = scan(root, &options) else {
            println!("{}: no scan", root.display());
            continue;
        };
        let mut codes: BTreeMap<String, usize> = BTreeMap::new();
        for file in result.files.iter().filter(|file| file.language.is_some()) {
            let reason = file.reason.as_deref().unwrap_or("read whole");
            let code = reason.split(':').next().unwrap();
            let code = if code.len() > 40 { "other" } else { code };
            let language = file.language.as_deref().unwrap_or("-");
            *codes.entry(format!("{language} {code}")).or_default() += 1;
            if [
                "E_PARSE_STATE",
                "E_PARSE_MEMORY",
                "E_PARSE_TIMEOUT",
                "E_EXTRACT",
            ]
            .contains(&code)
            {
                refused.push(format!(
                    "{code} {} bytes {}/{}",
                    file.size,
                    root.display(),
                    file.path
                ));
            }
        }
        println!(
            "{} {:?} {:?}\n  {codes:#?}",
            root.display(),
            result.summary,
            start.elapsed()
        );
    }
    println!("REFUSED {}\n{}", refused.len(), refused.join("\n"));
}

/// The largest files that are allowed, made of real code.
#[test]
fn j2_large_real_files_fit_into_the_limits() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let list = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["ls-files", "-z"])
        .output()
        .unwrap();
    let list = String::from_utf8(list.stdout).unwrap();
    let mut texts: BTreeMap<String, String> = BTreeMap::new();
    for path in list.split('\0') {
        let Some((_, ending)) = path.rsplit_once('.') else {
            continue;
        };
        if ![
            "ts", "tsx", "js", "mjs", "py", "go", "rs", "java", "c", "cpp", "rb", "sql",
        ]
        .contains(&ending)
        {
            continue;
        }
        let text = texts.entry(ending.to_owned()).or_default();
        let Ok(more) = fs::read_to_string(root.join(path)) else {
            continue;
        };
        if text.len() + more.len() < 510_000 {
            text.push_str(&more);
            text.push('\n');
        }
    }
    let folder = project(&[]);
    for (ending, text) in &texts {
        let times = (510_000 / text.len().max(1)).max(1);
        put(
            folder.path(),
            &format!("big.{ending}"),
            text.repeat(times).as_bytes(),
        );
    }
    let options = ScanOptions {
        parse_timeout_ms: 60_000,
        ..ScanOptions::default()
    };
    let result = scan(folder.path(), &options).unwrap();
    for file in &result.files {
        println!(
            "{} {} {:?} {:?}",
            file.path, file.size, file.status, file.reason
        );
        let reason = file.reason.as_deref().unwrap_or("");
        assert!(
            !reason.starts_with("E_PARSE_MEMORY") && !reason.starts_with("E_PARSE_STATE"),
            "{}",
            file.path
        );
    }
}

#[test]
fn j2_hostile_ignore_files_stay_within_memory_and_time() {
    for (name, rule) in [
        ("stars", "a*b{}?c*d*e\n"),
        ("classes", "[a-z]*{}[!x]*[[:alpha:]]?*\n"),
        ("deep", "**/a{}/**/b*/**/c?\n"),
        ("plain", "name{}.ts\n"),
    ] {
        let mut rules = String::new();
        let mut at = 0;
        while rules.len() < 4_100_000 {
            rules.push_str(&rule.replace("{}", &at.to_string()));
            at += 1;
        }
        let folder = project(&[("secret.ts", ""), ("keep.ts", "")]);
        rules.push_str("secret.ts\n");
        put(folder.path(), ".gitignore", rules.as_bytes());
        for at in 0..400 {
            put(
                folder.path(),
                &format!("f{}/a{at}b{at}xcyydze.ts", at % 20),
                b"",
            );
        }
        let start = Instant::now();
        println!("{name}: {at} rules");
        let (fine, told) = child(folder.path());
        println!("{name}: {:?}", start.elapsed());
        assert!(fine, "{name}: {told}");
        let result = scan_all(folder.path());
        assert!(
            !result.files.iter().any(|file| file.path == "secret.ts"),
            "{name}: secret.ts is read"
        );
    }
}

#[test]
fn j2_no_use_is_denied() {
    let mut denied = Vec::new();
    for (path, text, name) in [
        // The same setting in its usual form in a file of settings.
        (
            "application.yaml",
            "pool:\n  max-pool-size: 5\n",
            "maxPoolSize",
        ),
        (
            "application.properties",
            "pool.max-pool-size=5\n",
            "setMaxPoolSize",
        ),
        ("config.toml", "dry-run = true\n", "dry_run"),
        ("config.json", "{\"dry-run\": true}", "dryRun"),
        ("run.sh", "tool --dry-run\n", "dryRun"),
        // Other ways to write a name that the language itself has.
        ("a.sh", "us$'er's\n", "users"),
        ("a.sh", "us$\"er\"s\n", "users"),
        ("a.c", "#define A(x) us %:%: ers\n", "users"),
        ("a.c", "#define A us%:%:ers\n", "users"),
        ("a.c", "void f() { us\\ \ners(); }\n", "users"),
        ("a.cs", "sa\u{2066}ve();", "save"),
        ("a.lua", "_G[\"us\\z  ers\"]()", "users"),
        ("a.hs", "call \"us\\&ers\"", "users"),
        ("a.ps1", "us\u{201C}er\u{201D}s", "users"),
    ] {
        let folder = project(&[(path, text)]);
        let options = ScanOptions {
            max_source_bytes: 0,
            ..ScanOptions::default()
        };
        let file = scan(folder.path(), &options).unwrap().files.remove(0);
        if !file.words.may_hold(name) {
            denied.push(format!("{path}: {name} in {text:?}"));
        }
    }
    assert!(denied.is_empty(), "{}", denied.join("\n"));
}
