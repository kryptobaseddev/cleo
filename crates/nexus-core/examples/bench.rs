//! Scans a folder, resolves its references, and prints one JSON object with
//! sizes, times and memory.
//!
//! `cargo run --release -p nexus-core --example bench -- <folder> [threads] [seed]`
//!
//! It scans three times without a cache. The first time also pays for files the
//! system has not in memory yet, so speeds are taken from the fastest. Two more
//! scans use the cache and show what a run costs when nothing changed.
//!
//! With a seed it only shows some of the symbols that nobody uses, chosen by it,
//! and where else their name stands, so that a person can check them.

use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::path::Path;
use std::time::Instant;

use nexus_core::{
    Asker, Cache, DynamicReason, EdgeKind, FileStatus, Graph, Node, OpenKind, ResolveOptions,
    ScanOptions, ScanResult, SymbolKind, Words, resolve, scan,
};

type Counts = BTreeMap<String, usize>;

fn main() -> Result<(), Box<dyn Error>> {
    let mut arguments = std::env::args().skip(1);
    let root = arguments.next().ok_or("usage: bench <folder> [threads]")?;
    let threads = arguments.next().map_or(Ok(0), |text| text.parse())?;
    let root = Path::new(&root);
    if let Some(seed) = arguments.next() {
        return sample(root, seed.parse()?);
    }

    let options = ScanOptions {
        threads,
        ..ScanOptions::default()
    };
    let (mut first, first_ms) = timed(root, &options)?;
    let peak = peak_memory();
    let (edges, peak_with_edges) = resolved(root, &first, threads)?;
    let mut full_ms = vec![first_ms];
    for _ in 0..2 {
        full_ms.push(timed(root, &options)?.1);
    }
    let best_ms = full_ms.iter().copied().fold(f64::INFINITY, f64::min);
    let parsed = first.files.iter().filter(|file| file.facts.is_some());
    let source_bytes: u64 = parsed.map(|file| file.size).sum();
    let per_second = |bytes: u64| (bytes as f64 / best_ms * 1000.0).round();
    let mut cache = Cache::default();
    let entries = std::mem::take(&mut first.cache_update);
    let cache_bytes: usize = entries.iter().map(|entry| entry.payload.len()).sum();
    cache.update(entries);

    let options = ScanOptions {
        cache: Some(&cache),
        ..options
    };
    let (second, second_ms) = timed(root, &options)?;
    let trusting = ScanOptions {
        trust_times: true,
        ..options
    };
    let (_, trusting_ms) = timed(root, &trusting)?;

    let count = |status| {
        first
            .files
            .iter()
            .filter(|file| file.status == status)
            .count()
    };
    let failures: Vec<String> = first
        .files
        .iter()
        .filter(|file| file.status == FileStatus::Failed)
        .map(|file| format!("{}: {}", file.path, file.reason.as_deref().unwrap_or("")))
        .collect();
    let cores = std::thread::available_parallelism()?.get();
    let (references, symbols) = by_kind(&first)?;
    let answers = answers(&first);
    let report = serde_json::json!({
        "files": first.summary.files,
        "bytes": first.summary.bytes,
        "symbols": first.summary.symbols,
        "references": first.summary.references,
                "referencesByKind": references,
        "symbolsByKind": symbols,
        "answersByRole": answers,
        "leftOut": first.left_out.len(),
        "analyzed": count(FileStatus::Analyzed),
        "unsupported": count(FileStatus::Unsupported),
        "oversized": count(FileStatus::Oversized),
        "failed": count(FileStatus::Failed),
        "failures": failures,
        "partlyRead": first.summary.partly_read,
        "fullMs": full_ms,
        "sourceBytes": source_bytes,
        "bytesPerSecond": per_second(first.summary.bytes),
        "sourceBytesPerSecond": per_second(source_bytes),
        "unchangedMs": second_ms,
        "unchangedTrustingTimesMs": trusting_ms,
        "reused": second.summary.reused,
        "sameResult": first.files == second.files,
        "cacheBytes": cache_bytes,
        "peakMemoryBytes": peak,
        "resolve": edges,
        "peakMemoryBytesWithEdges": peak_with_edges,
        "threads": if threads == 0 { cores } else { threads },
        "cores": cores,
    });
    println!("{report:#}");
    Ok(())
}

/// Resolves three times and describes the edges.
fn resolved(
    root: &Path,
    scan: &ScanResult,
    threads: usize,
) -> Result<(serde_json::Value, Option<u64>), Box<dyn Error>> {
    let options = ResolveOptions {
        threads,
        ..ResolveOptions::default()
    };
    let (mut times, mut graph) = (Vec::new(), Graph::default());
    let mut peak = None;
    for _ in 0..3 {
        drop(std::mem::take(&mut graph));
        let start = Instant::now();
        graph = resolve(root, scan, &options)?;
        times.push(start.elapsed().as_secs_f64() * 1000.0);
        peak = peak.or_else(peak_memory);
    }
    let mut edges: BTreeMap<String, BTreeMap<u8, usize>> = BTreeMap::new();
    for edge in &graph.edges {
        let of_kind = edges.entry(text_of(&edge.kind)?).or_default();
        *of_kind.entry(edge.evidence.confidence()).or_default() += 1;
    }
    let mut open = Counts::new();
    for one in &graph.open {
        *open.entry(text_of(&one.reason)?).or_default() += 1;
    }
    let of_kind = |kind| {
        let same = graph.open.iter().filter(|one| one.reason.kind() == kind);
        same.count()
    };
    let sum = |count: fn(&nexus_core::Counts) -> u32| -> u64 {
        graph.counts.iter().map(|one| u64::from(count(one))).sum()
    };
    let (functions, unsure) = named_functions(scan, &graph);
    let report = serde_json::json!({
        "ms": times,
        "nodes": graph.nodes.len(),
        "edges": graph.edges.len(),
        "edgesByKindAndConfidence": edges,
        "open": graph.open.len(),
        "openByReason": open,
        "ambiguous": of_kind(OpenKind::Ambiguous),
        "unresolved": of_kind(OpenKind::Unresolved),
        "unmodeledSource": of_kind(OpenKind::UnmodeledSource),
        "candidateLists": graph.candidates.len(),
        "candidates": graph.candidates.iter().map(Vec::len).sum::<usize>(),
        "external": sum(|one| one.external),
        "shadowed": sum(|one| one.shadowed),
        "dynamic": sum(|one| one.dynamic),
        "unknown": sum(|one| one.unknown),
        "gaps": graph.gaps,
        "exportedFunctions": functions,
        "exportedFunctionsWithOpenName": unsure,
        "dynamicUses": graph.dynamic.len(),
        "nobody": nobody(scan, &graph)?.0,
    });
    Ok((report, peak))
}

/// Counts functions that other files can use, and how many of them have a name
/// that an open reference has too. Only for the others can "nobody" be said.
fn named_functions(scan: &ScanResult, graph: &Graph) -> (usize, usize) {
    let open: BTreeSet<&str> = graph
        .open
        .iter()
        .map(|one| &*graph.names[one.name as usize])
        .collect();
    let facts = scan.files.iter().filter_map(|file| file.facts.as_ref());
    let names = facts.flat_map(|facts| {
        let all = facts.symbols.iter();
        let functions = all.filter(|one| one.exported && one.kind == SymbolKind::Function);
        functions.map(|one| facts.name(one.name))
    });
    names.fold((0, 0), |(all, unsure), name| {
        (all + 1, unsure + usize::from(open.contains(name)))
    })
}

/// Counts symbols that nobody uses, and what keeps an answer from saying so.
/// Gives those where nothing does but files that could hold any name.
fn nobody(
    scan: &ScanResult,
    graph: &Graph,
) -> Result<(serde_json::Value, Vec<u32>), Box<dyn Error>> {
    let start = Instant::now();
    let asker = Asker::new(graph, scan);
    let prepared = start.elapsed();
    let mut is_used = vec![false; graph.nodes.len()];
    for edge in &graph.edges {
        let says_place = matches!(
            edge.kind,
            EdgeKind::Contains | EdgeKind::Defines | EdgeKind::HasMethod | EdgeKind::HasProperty
        );
        is_used[edge.target as usize] |= !says_place && edge.source != edge.target;
    }
    let (mut symbols, mut unused, mut causes, mut kinds) = (0, 0, Counts::new(), Counts::new());
    let (mut clear, mut alone) = (Vec::new(), Counts::new());
    for (at, node) in (0..).zip(&graph.nodes) {
        let Node::Symbol(file, symbol) = node else {
            continue;
        };
        let facts = scan.files[*file as usize].facts.as_ref();
        let Some((facts, one)) = facts.map(|facts| (facts, &facts.symbols[*symbol as usize]))
        else {
            continue;
        };
        // Nobody asks about a function without a name.
        if facts.name(one.name).starts_with('<') {
            continue;
        }
        symbols += 1;
        if is_used[at as usize] {
            continue;
        }
        unused += 1;
        let doubts = asker.doubts(at);
        let mut found = vec![
            ("open references", !doubts.open.is_empty()),
            ("words of files", !doubts.files.is_empty()),
            ("name in a text", !doubts.texts.is_empty()),
            ("decorator", doubts.is_decorated),
            ("parents and interfaces", !doubts.through.is_empty()),
            ("parent from outside", doubts.has_outside_parent),
            ("not read", !doubts.unread.is_empty()),
        ];
        for reason in [
            DynamicReason::ComputedMember,
            DynamicReason::WholeModule,
            DynamicReason::UnknownModule,
            DynamicReason::Reflection,
        ] {
            let mut uses = doubts.dynamic.iter();
            let is_one = uses.any(|at| graph.dynamic[*at as usize].reason == reason);
            found.push((text_of_reason(reason), is_one));
        }
        let found: Vec<&str> = found
            .into_iter()
            .filter(|one| one.1)
            .map(|one| one.0)
            .collect();
        for cause in &found {
            *causes.entry((*cause).to_owned()).or_default() += 1;
        }
        if let [only] = found.as_slice() {
            *alone.entry((*only).to_owned()).or_default() += 1;
        }
        if doubts.is_clear_but_for_unknown_files() {
            *kinds.entry(text_of(&one.kind)?).or_default() += 1;
            clear.push(at);
        }
    }
    let files = scan
        .files
        .iter()
        .filter(|file| file.words == Words::Unknown);
    let unknown: Vec<String> = files
        .map(|file| {
            let reason = file
                .reason
                .as_deref()
                .unwrap_or("read, but its words are not certain");
            format!("{}: {:?}, {reason}", file.path, file.capabilities.role)
        })
        .collect();
    let report = serde_json::json!({
        "namedSymbols": symbols,
        "withoutUser": unused,
        "keptBackBy": causes,
        "keptBackOnlyBy": alone,
        "nobodyButForUnknownFiles": clear.len(),
        "nobodyByKind": kinds,
        "unknownFiles": unknown,
        "prepareMs": prepared.as_secs_f64() * 1000.0,
        "askMs": (start.elapsed() - prepared).as_secs_f64() * 1000.0,
    });
    Ok((report, clear))
}

fn text_of_reason(reason: DynamicReason) -> &'static str {
    match reason {
        DynamicReason::ComputedMember => "member by a computed name",
        DynamicReason::WholeModule => "module given on as a whole",
        DynamicReason::UnknownModule => "module by a computed path",
        DynamicReason::Reflection => "reflection",
    }
}

/// Number of symbols that a person checks.
const SAMPLE: usize = 60;

/// Says whether a symbol is a test or stands in a file of tests.
fn is_test(root: &Path, scan: &ScanResult, graph: &Graph, node: u32) -> bool {
    let Some(Node::Symbol(file, symbol)) = graph.nodes.get(node as usize) else {
        return false;
    };
    let file = &scan.files[*file as usize];
    let in_tests = file.path.split('/').any(|step| {
        matches!(step, "test" | "tests" | "__tests__" | "tests.rs")
            || step.starts_with("test_")
            || step.ends_with("_tests.rs")
            || step.contains(".test.")
    });
    let line = file
        .facts
        .as_ref()
        .map_or(1, |facts| facts.symbols[*symbol as usize].start_line);
    let text = std::fs::read_to_string(root.join(&file.path)).unwrap_or_default();
    let first = (line as usize).saturating_sub(7);
    let mut above = text.lines().take(line as usize).skip(first);
    in_tests || above.any(|line| line.contains("#[test]") || line.contains("::test"))
}

/// Shows symbols that nobody uses, and every other place of their name.
fn sample(root: &Path, seed: u64) -> Result<(), Box<dyn Error>> {
    let scan = scan(root, &ScanOptions::default())?;
    let graph = resolve(root, &scan, &ResolveOptions::default())?;
    let (_, mut clear) = nobody(&scan, &graph)?;
    // Files of an origin that the authors may not look at are left out.
    clear.retain(|node| {
        let id = graph.id(&scan, *node);
        !id.starts_with("packages/nexus/") && !id.starts_with("packages/contracts/src/graph.ts")
    });
    // A runner calls tests, so nobody does in the code. They would fill the list.
    let all = clear.len();
    clear.retain(|node| !is_test(root, &scan, &graph, *node));
    println!(
        "seed {seed}, {SAMPLE} of {} symbols that are no tests, of {all}",
        clear.len()
    );
    let mut state = seed;
    for left in (1..=clear.len()).rev().take(SAMPLE) {
        // Steele, Lea and Flood 2014, "Fast splittable pseudorandom number
        // generators".
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut mixed = state;
        mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        mixed ^= mixed >> 31;
        let node = clear.swap_remove((mixed % left as u64) as usize);
        let Some(Node::Symbol(file, symbol)) = graph.nodes.get(node as usize) else {
            continue;
        };
        let file = &scan.files[*file as usize];
        let Some(facts) = &file.facts else { continue };
        let one = &facts.symbols[*symbol as usize];
        let name = facts.name(one.name);
        println!("{:?} {}:{} {name}", one.kind, file.path, one.start_line);
        let mut places = Vec::new();
        for other in &scan.files {
            let bytes = std::fs::read(root.join(&other.path)).unwrap_or_default();
            let text = String::from_utf8_lossy(&bytes);
            if !text.contains(name) {
                continue;
            }
            for (number, line) in (1..).zip(text.lines()) {
                let is_part = |one: char| one.is_alphanumeric() || one == '_' || one == '$';
                let has_word = line.match_indices(name).any(|(at, _)| {
                    !line[..at].ends_with(is_part) && !line[at + name.len()..].starts_with(is_part)
                });
                if has_word && (other.path != file.path || number != one.start_line) {
                    places.push(format!("{}:{number}", other.path));
                }
            }
        }
        println!("    {} other places", places.len());
        for place in places.iter().take(8) {
            println!("    {place}");
        }
    }
    Ok(())
}

/// The word that a value has in JSON.
fn text_of(value: &impl serde::Serialize) -> Result<String, Box<dyn Error>> {
    let value = serde_json::to_value(value)?;
    Ok(value.as_str().unwrap_or("?").to_owned())
}

fn timed(root: &Path, options: &ScanOptions<'_>) -> Result<(ScanResult, f64), Box<dyn Error>> {
    let start = Instant::now();
    let result = scan(root, options)?;
    Ok((result, start.elapsed().as_secs_f64() * 1000.0))
}

/// Counts references and symbols by kind. It goes through JSON, so that the same
/// program can count what another version of the crate found.
fn by_kind(result: &ScanResult) -> Result<(Counts, Counts), Box<dyn Error>> {
    let (mut references, mut symbols) = (Counts::new(), Counts::new());
    for facts in result.files.iter().filter_map(|file| file.facts.as_ref()) {
        let facts = serde_json::to_value(facts)?;
        for name in ["imports", "heritage", "calls", "accesses", "typeUses"] {
            let list = facts[name].as_array();
            *references.entry(name.to_owned()).or_default() += list.map_or(0, Vec::len);
        }
        let list = facts["sql"]["references"].as_array();
        *references.entry("sql".to_owned()).or_default() += list.map_or(0, Vec::len);
        for (name, counts) in [("symbols", &mut symbols), ("typeUses", &mut references)] {
            for one in facts[name].as_array().into_iter().flatten() {
                let kind = one["kind"].as_str().unwrap_or("?");
                let kind = if name == "symbols" {
                    kind.to_owned()
                } else {
                    format!("type {kind}")
                };
                *counts.entry(kind).or_default() += 1;
            }
        }
    }
    Ok((references, symbols))
}

/// Counts by role how many files can still say that a name is not in them, and
/// how many of 2,000 names of this project any of the others may hold.
fn answers(result: &ScanResult) -> serde_json::Value {
    let names: BTreeSet<&str> = result
        .files
        .iter()
        .filter_map(|file| file.facts.as_ref())
        .flat_map(|facts| facts.symbols.iter().map(|one| facts.name(one.name)))
        .filter(|name| !name.starts_with('<'))
        .collect();
    let step = (names.len() / 2_000).max(1);
    let names: Vec<&str> = names.into_iter().step_by(step).collect();
    let mut roles: BTreeMap<String, Vec<&Words>> = BTreeMap::new();
    for file in &result.files {
        let role = format!("{:?}", file.capabilities.role);
        roles.entry(role).or_default().push(&file.words);
    }
    let of_role = |words: Vec<&Words>| {
        let complete = words.iter().filter(|one| ***one == Words::Complete).count();
        let unknown = words.iter().filter(|one| ***one == Words::Unknown).count();
        let listed: Vec<&Words> = words
            .iter()
            .copied()
            .filter(|one| matches!(one, Words::Listed(_)))
            .collect();
        let held = names
            .iter()
            .filter(|name| listed.iter().any(|one| one.may_hold(name)))
            .count();
        serde_json::json!({
            "files": words.len(),
            "readWhole": complete,
            "wordsKnown": listed.len(),
            "unknown": unknown,
            "namesAsked": names.len(),
            "namesThatMayBeHeld": held,
        })
    };
    roles
        .into_iter()
        .map(|(role, words)| (role, of_role(words)))
        .collect::<serde_json::Map<_, _>>()
        .into()
}

/// Highest memory of this process so far. Only Linux says it without a library.
fn peak_memory() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))?;
    line.trim()
        .trim_end_matches("kB")
        .trim()
        .parse::<u64>()
        .ok()
        .map(|size| size * 1024)
}
