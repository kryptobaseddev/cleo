//! Edges over whole projects: the same for every run, and true in the code.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use common::*;
use nexus_core::{
    Cache, EdgeKind, Graph, Node, ResolveOptions, ScanError, ScanOptions, ScanResult, resolve, scan,
};

fn with_threads(root: &Path, scan: &ScanResult, threads: usize) -> Graph {
    let options = ResolveOptions {
        threads,
        ..ResolveOptions::default()
    };
    resolve(root, scan, &options).unwrap()
}

const FILES: &[(&str, &str)] = &[
    (
        "a.ts",
        "import { b } from './b';\nexport function a() { b(); [1].map(() => b()); }\n",
    ),
    (
        "b.ts",
        "export function b() {}\nexport class B { m() { this.m(); } }\n",
    ),
    (
        "c.ts",
        "import { B } from './b';\nexport class C extends B { m() { gone(); } }\n",
    ),
    (
        "s.sql",
        "CREATE TABLE t (id INT);\nCREATE INDEX i ON t (id);\n",
    ),
];

#[test]
fn two_builds_and_any_number_of_threads_give_the_same() {
    let folder = project(FILES);
    let first = scan_all(folder.path());
    let one = with_threads(folder.path(), &first, 1);
    let again = scan_all(folder.path());
    assert_eq!(one, with_threads(folder.path(), &again, 8));
    // An edge has one place in the list, by its ends and kind.
    let ends: Vec<_> = one
        .edges
        .iter()
        .map(|edge| (edge.source, edge.kind, edge.target))
        .collect();
    assert!(ends.windows(2).all(|two| two[0] < two[1]));
}

#[test]
fn a_changed_file_gives_what_a_full_build_gives() {
    let folder = project(FILES);
    let mut cache = Cache::default();
    cache.update(scan_all(folder.path()).cache_update);
    // The new name makes the one in `c.ts` a question, though that file is the
    // same as before.
    put(
        folder.path(),
        "b.ts",
        b"export function b() {}\nexport class B {}\nexport function gone() {}\n",
    );
    let options = ScanOptions {
        cache: Some(&cache),
        ..ScanOptions::default()
    };
    let changed = scan(folder.path(), &options).unwrap();
    assert_eq!(changed.summary.parsed, 1);
    let graph = with_threads(folder.path(), &changed, 0);
    let full = scan_all(folder.path());
    assert_eq!(graph, with_threads(folder.path(), &full, 0));
    assert_eq!(graph.open.len(), 1);
}

#[test]
fn settings_that_changed_since_the_scan_are_not_used() {
    let folder = project(&[
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"paths":{"own":["a.ts"]}}}"#,
        ),
        ("a.ts", "export const a = 1;\n"),
        ("b.ts", "import { a } from 'own';\na;\n"),
    ]);
    let scan = scan_all(folder.path());
    assert!(with_threads(folder.path(), &scan, 0).gaps.is_empty());
    put(folder.path(), "tsconfig.json", b"{}");
    let graph = with_threads(folder.path(), &scan, 0);
    assert_eq!(graph.gaps.len(), 1);
    assert_eq!(graph.gaps[0].path, "tsconfig.json");
}

#[test]
fn a_run_can_be_stopped() {
    let folder = project(FILES);
    let scan = scan_all(folder.path());
    let cancel = AtomicBool::new(true);
    let options = ResolveOptions {
        cancel: Some(&cancel),
        ..ResolveOptions::default()
    };
    let stopped = resolve(folder.path(), &scan, &options);
    assert_eq!(stopped, Err(ScanError::Cancelled));
    let options = ResolveOptions {
        deadline: Some(Instant::now()),
        ..ResolveOptions::default()
    };
    let stopped = resolve(folder.path(), &scan, &options);
    assert_eq!(stopped, Err(ScanError::Deadline));
}

#[cfg(unix)]
#[test]
fn imports_lead_through_links() {
    let folder = project(&[
        ("real/src/a.ts", "export function a() {}\n"),
        ("app/main.ts", "import { a } from '../linked/a';\na();\n"),
    ]);
    std::os::unix::fs::symlink("real/src", folder.path().join("linked")).unwrap();
    let scan = scan_all(folder.path());
    let graph = with_threads(folder.path(), &scan, 0);
    let target = graph.node(&scan, "real/src/a.ts::a").unwrap();
    let calls = graph
        .edges
        .iter()
        .filter(|edge| edge.kind == EdgeKind::Calls);
    assert_eq!(calls.map(|edge| edge.target).collect::<Vec<_>>(), [target]);
}

/// Text of a place, which counts in UTF-16 units.
fn text_at(units: &[u16], start: u32, end: u32) -> String {
    let part = units.get(start as usize..end as usize).unwrap_or_default();
    String::from_utf16_lossy(part)
}

/// Where the code is sure of an edge, the name of the target has to stand.
#[test]
fn sure_edges_of_this_repository_stand_in_the_code() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let options = ScanOptions {
        parse_timeout_ms: 30_000,
        ..ScanOptions::default()
    };
    let scan = scan(&root, &options).unwrap();
    let start = Instant::now();
    let graph = with_threads(&root, &scan, 0);
    println!("resolved in {:?}", start.elapsed());
    let mut texts: BTreeMap<u32, Vec<u16>> = BTreeMap::new();
    let (mut checked, mut wrong) = (0, Vec::new());
    let sure = graph.edges.iter().filter(|edge| {
        let is_use = matches!(
            edge.kind,
            EdgeKind::Calls | EdgeKind::Accesses | EdgeKind::Extends | EdgeKind::Implements
        );
        let target = &graph.nodes[edge.target as usize];
        is_use && matches!(target, Node::Symbol(..)) && edge.evidence.confidence() >= 90
    });
    // Every seventh is enough to see a fault of any rule.
    for edge in sure.step_by(7) {
        let file = &scan.files[edge.file as usize];
        let units = texts.entry(edge.file).or_insert_with(|| {
            let text = fs::read_to_string(root.join(&file.path)).unwrap_or_default();
            text.encode_utf16().collect()
        });
        let found = text_at(units, edge.place.start, edge.place.end);
        let names = graph.names_of(&scan, edge.target);
        let facts = facts(file);
        let as_local = facts.imports.iter().filter(|import| {
            let imported = import.imported.map_or("", |name| facts.name(name));
            imported == "*" || names.iter().any(|name| name == imported)
        });
        let as_local = as_local.filter_map(|import| import.local);
        let is_there = names.iter().any(|name| found.contains(name.as_str()))
            || as_local
                .into_iter()
                .any(|name| found.contains(facts.name(name)))
            || found.contains("Self")
            // `function again() {}` as a value has a name only for itself.
            || names.iter().any(|name| name.starts_with("<anon#"));
        checked += 1;
        if !is_there {
            // Only the place: some files of this repository are not to be shown.
            wrong.push(format!("{}:{} {:?}", file.path, edge.place.line, names));
        }
    }
    println!("{checked} edges checked, {} wrong", wrong.len());
    assert!(checked > 10_000, "{checked}");
    wrong.truncate(20);
    assert!(wrong.is_empty(), "{wrong:#?}");
}
