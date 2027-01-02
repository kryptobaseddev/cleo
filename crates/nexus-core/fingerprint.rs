// The key of the extraction cache, for build.rs and for its test.
//
// It covers everything that decides how a file is read: the source of the crate,
// its own grammars and changed scanners, the manifests with their pinned versions,
// and what Cargo.lock says about the parser and the grammars.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// Endings of files below `src` and `grammars` that can change a reading.
const ENDINGS: &[&str] = &["rs", "c", "h", "toml", "patch"];

/// Key for the crate in this folder and the lock file of its workspace.
pub fn of(crate_folder: &Path, lock: &Path) -> io::Result<String> {
    let mut files = vec![crate_folder.join("Cargo.toml")];
    collect(&crate_folder.join("src"), &mut files)?;
    collect(&crate_folder.join("grammars"), &mut files)?;
    let mut texts = Vec::new();
    for path in files {
        let name = path.strip_prefix(crate_folder).unwrap_or(&path);
        // Separators and line ends differ between systems, the code does not.
        let name = name.to_string_lossy().replace('\\', "/");
        texts.push((name, fs::read_to_string(&path)?.replace("\r\n", "\n")));
    }
    let locked = fs::read_to_string(lock)?.replace("\r\n", "\n");
    texts.push(("Cargo.lock".to_owned(), parsers_in(&locked)));
    texts.sort();
    let mut hash = Sha256::new();
    for (name, text) in texts {
        for part in [name, text] {
            hash.update(part.as_bytes());
            hash.update([0]);
        }
    }
    let digest = hash.finalize();
    let bytes = digest.iter().take(16);
    Ok(bytes.map(|byte| format!("{byte:02x}")).collect())
}

/// Entries of the parser and the grammars. Other packages do not read files.
fn parsers_in(lock: &str) -> String {
    let entries = lock.split("\n\n");
    let parsers = entries.filter(|entry| entry.contains("\nname = \"tree-sitter"));
    parsers.collect::<Vec<&str>>().join("\n\n")
}

fn collect(folder: &Path, files: &mut Vec<PathBuf>) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        if path.is_dir() {
            collect(&path, files)?;
        } else if path
            .extension()
            .is_some_and(|ending| ENDINGS.iter().any(|known| ending == *known))
        {
            files.push(path);
        }
    }
    Ok(())
}
