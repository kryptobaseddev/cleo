//! Makes the fingerprint of the extraction cache: see `fingerprint.rs`.
//!
//! A changed extractor or grammar can never read what an older one stored, and
//! nobody has to raise a number.

use std::io;
use std::path::Path;

mod fingerprint;

fn main() -> io::Result<()> {
    let lock = "../../Cargo.lock";
    for path in [
        "src",
        "grammars",
        "Cargo.toml",
        "build.rs",
        "fingerprint.rs",
        lock,
    ] {
        println!("cargo::rerun-if-changed={path}");
    }
    let key = fingerprint::of(Path::new("."), Path::new(lock))?;
    println!("cargo::rustc-env=NEXUS_CORE_FINGERPRINT={key}");
    Ok(())
}
