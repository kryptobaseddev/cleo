//! Makes the fingerprint of the extraction cache.
//!
//! It covers every source file of the crate, its own grammar, and its manifest,
//! where the parser and the other grammars are pinned. So a changed extractor or grammar can
//! never read what an older one stored, and nobody has to raise a number.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

fn main() -> io::Result<()> {
    println!("cargo::rerun-if-changed=src");
    println!("cargo::rerun-if-changed=grammars");
    println!("cargo::rerun-if-changed=Cargo.toml");
    println!("cargo::rerun-if-changed=build.rs");
    let mut files = vec![PathBuf::from("Cargo.toml")];
    collect(Path::new("src"), &mut files)?;
    collect(Path::new("grammars"), &mut files)?;
    files.sort();
    let mut hash = Sha256::new();
    for path in files {
        // Separators and line ends differ between systems, the code does not.
        let name = path.to_string_lossy().replace('\\', "/");
        let text = fs::read_to_string(&path)?.replace("\r\n", "\n");
        hash.update(name.as_bytes());
        hash.update([0]);
        hash.update(text.as_bytes());
        hash.update([0]);
    }
    let digest = hash.finalize();
    let hex: String = digest
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    println!("cargo::rustc-env=NEXUS_CORE_FINGERPRINT={hex}");
    Ok(())
}

fn collect(directory: &Path, files: &mut Vec<PathBuf>) -> io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        if path.is_dir() {
            collect(&path, files)?;
        } else if path
            .extension()
            .is_some_and(|ending| ending == "rs" || ending == "c" || ending == "h")
        {
            files.push(path);
        }
    }
    Ok(())
}
