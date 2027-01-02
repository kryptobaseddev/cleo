//! Scans a folder, resolves its references, and prints one JSON object with
//! sizes, times and memory.
//!
//! `cargo run --release -p nexus-core --example bench -- <folder> [threads]`
//!
//! It scans three times without a cache. The first time also pays for files the
//! system has not in memory yet, so speeds are taken from the fastest. Two more
//! scans use the cache and show what a run costs when nothing changed.

use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::path::Path;
use std::time::Instant;

use nexus_core::{
    Cache, FileStatus, Graph, OpenKind, ResolveOptions, ScanOptions, ScanResult, SymbolKind,
    resolve, scan,
};

type Counts = BTreeMap<String, usize>;

fn main() -> Result<(), Box<dyn Error>> {
    let mut arguments = std::env::args().skip(1);
    let root = arguments.next().ok_or("usage: bench <folder> [threads]")?;
    let threads = arguments.next().map_or(Ok(0), |text| text.parse())?;
    let root = Path::new(&root);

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
    let report = serde_json::json!({
        "files": first.summary.files,
        "bytes": first.summary.bytes,
        "symbols": first.summary.symbols,
        "references": first.summary.references,
                "referencesByKind": references,
        "symbolsByKind": symbols,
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
    hidden(root, &first)?;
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

// TEMPORARY: names that are used somewhere while the graph says nobody does.
fn hidden(root: &Path, scan: &ScanResult) -> Result<(), Box<dyn Error>> {
    use nexus_core::{EdgeKind, Node};
    let graph = resolve(root, scan, &ResolveOptions::default())?;
    let mut used = vec![false; graph.nodes.len()];
    for edge in &graph.edges {
        let says_place = matches!(
            edge.kind,
            EdgeKind::Contains | EdgeKind::Defines | EdgeKind::HasMethod | EdgeKind::HasProperty
        );
        if !says_place {
            used[edge.target as usize] = true;
        }
    }
    let open: BTreeSet<&str> = graph
        .open
        .iter()
        .map(|one| &*graph.names[one.name as usize])
        .collect();
    let mut asked: BTreeMap<&str, (usize, String)> = BTreeMap::new();
    for file in &scan.files {
        let Some(facts) = &file.facts else { continue };
        let calls = facts
            .calls
            .iter()
            .map(|one| (one.name, one.place.line, "call"));
        let accesses = facts
            .accesses
            .iter()
            .map(|one| (one.name, one.place.line, "access"));
        let types = facts
            .type_uses
            .iter()
            .map(|one| (one.name, one.place.line, "type"));
        let imports = facts
            .imports
            .iter()
            .filter_map(|one| Some((one.imported?, one.place.line, "import")));
        let exports = facts
            .exports
            .iter()
            .filter(|one| one.source.is_some())
            .filter_map(|one| Some((one.local?, one.place.line, "export")));
        for (name, line, kind) in calls
            .chain(accesses)
            .chain(types)
            .chain(imports)
            .chain(exports)
        {
            let one = asked
                .entry(facts.name(name))
                .or_insert_with(|| (0, format!("{kind} {}:{line}", file.path)));
            one.0 += 1;
        }
    }
    let (mut all, mut nobody, mut list) = (0, 0, Vec::new());
    for (at, node) in graph.nodes.iter().enumerate() {
        let Node::Symbol(file, symbol) = node else {
            continue;
        };
        let file = &scan.files[*file as usize];
        let Some(facts) = &file.facts else { continue };
        let one = &facts.symbols[*symbol as usize];
        let name = facts.name(one.name);
        if name.starts_with('<')
            || file.path.starts_with("packages/nexus/")
            || file.path == "packages/contracts/src/graph.ts"
        {
            continue;
        }
        all += 1;
        if used[at] || open.contains(name) {
            continue;
        }
        nobody += 1;
        let doubts = graph.doubts(scan, at as u32);
        if !(doubts.open.is_empty()
            && doubts.files.is_empty()
            && doubts.through.is_empty()
            && doubts.unread.is_empty()
            && !doubts.has_outside_parent)
        {
            continue;
        }
        if let Some((count, first)) = asked.get(name) {
            list.push(format!(
                "{:?} {}:{} {name}: {count} uses, {first}",
                one.kind, file.path, one.start_line
            ));
        }
    }
    println!(
        "symbols {all}, without user or doubt {nobody}, name used all the same {}",
        list.len()
    );
    let step = (list.len() / 120).max(1);
    for one in list.iter().step_by(step) {
        println!("  {one}");
    }
    Ok(())
}
