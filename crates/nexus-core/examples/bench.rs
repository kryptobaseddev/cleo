//! Scans a folder and prints one JSON object with sizes, times and memory.
//!
//! `cargo run --release -p nexus-core --example bench -- <folder> [threads]`
//!
//! The second scan uses the cache of the first, so it shows what a run costs
//! when nothing changed.

use std::error::Error;
use std::path::Path;
use std::time::Instant;

use nexus_core::{Cache, FileStatus, ScanOptions, ScanResult, scan};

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
    let report = serde_json::json!({
        "files": first.summary.files,
        "bytes": first.summary.bytes,
        "symbols": first.summary.symbols,
        "references": first.summary.references,
        "leftOut": first.left_out.len(),
        "analyzed": count(FileStatus::Analyzed),
        "unsupported": count(FileStatus::Unsupported),
        "oversized": count(FileStatus::Oversized),
        "failed": count(FileStatus::Failed),
        "failures": failures,
        "fullMs": first_ms,
        "unchangedMs": second_ms,
        "unchangedTrustingTimesMs": trusting_ms,
        "reused": second.summary.reused,
        "sameResult": first.files == second.files,
        "cacheBytes": cache_bytes,
        "peakMemoryBytes": peak,
        "cores": std::thread::available_parallelism()?.get(),
    });
    println!("{report:#}");
    Ok(())
}

fn timed(root: &Path, options: &ScanOptions<'_>) -> Result<(ScanResult, f64), Box<dyn Error>> {
    let start = Instant::now();
    let result = scan(root, options)?;
    Ok((result, start.elapsed().as_secs_f64() * 1000.0))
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
