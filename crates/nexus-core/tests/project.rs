//! Whole projects: which files are found, the cache, and runs that stop.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use common::*;
use nexus_core::{Cache, CacheEntry, FileStatus, ScanError, ScanOptions, ScanResult, Words, scan};

fn paths(result: &ScanResult) -> Vec<&str> {
    result.files.iter().map(|file| file.path.as_str()).collect()
}

fn reason<'r>(result: &'r ScanResult, path: &str) -> &'r str {
    result
        .left_out
        .iter()
        .find(|one| one.path == path)
        .map_or("", |one| one.reason.as_str())
}

fn included(paths: &[&str]) -> ScanOptions<'static> {
    ScanOptions {
        included_repositories: paths.iter().map(|path| (*path).to_owned()).collect(),
        ..ScanOptions::default()
    }
}

#[test]
fn ignore_rules_are_those_of_git() {
    let folder = project(&[
        (
            ".gitignore",
            "\\#own.ts\n\\!own.ts\ncache/\n*.tmp\n*.gen.ts\n!keep.gen.ts\n",
        ),
        ("#own.ts", ""),
        ("!own.ts", ""),
        ("cache/hidden.ts", ""),
        ("src/cache", ""),
        ("src/.gitignore", "!keep.tmp\nprivate.ts\n"),
        ("src/keep.tmp", ""),
        ("src/drop.tmp", ""),
        ("src/private.ts", ""),
        ("drop.gen.ts", ""),
        ("keep.gen.ts", ""),
        ("private.ts", ""),
    ]);
    let result = scan_all(folder.path());
    assert_eq!(
        paths(&result),
        ["keep.gen.ts", "private.ts", "src/cache", "src/keep.tmp"]
    );
    assert_eq!(reason(&result, "cache"), "Ignored by a Git rule");
    assert!(
        !result
            .left_out
            .iter()
            .any(|one| one.path.starts_with("cache/"))
    );
}

#[test]
fn the_rules_of_cleo_add_to_those_of_git() {
    let folder = project(&[
        (".gitignore", "*.log\n"),
        (".cleoignore", "temp/\n*.local.json\n!kept.log\n"),
        ("temp/a.ts", ""),
        ("b.local.json", "{}"),
        ("kept.log", ""),
        ("other.log", ""),
        ("src/a.ts", ""),
    ]);
    let result = scan_all(folder.path());
    assert_eq!(paths(&result), ["kept.log", "src/a.ts"]);
    assert_eq!(reason(&result, "temp"), "Ignored by .cleoignore");
}

#[test]
fn folders_of_output_are_left_out_unless_git_tracks_them() {
    let files = [
        ("build/tool.ts", ""),
        ("dist/out.js", ""),
        ("node_modules/a/index.js", ""),
        ("a.ts", ""),
    ];
    let folder = project(&files);
    assert_eq!(paths(&scan_all(folder.path())), ["a.ts"]);

    git(folder.path(), &["init", "--quiet"]);
    git(
        folder.path(),
        &[
            "add",
            "-f",
            "build/tool.ts",
            "node_modules/a/index.js",
            "a.ts",
        ],
    );
    let result = scan_all(folder.path());
    assert_eq!(paths(&result), ["a.ts", "build/tool.ts"]);
    assert_eq!(
        reason(&result, "dist"),
        "Folder of build output that Git does not track"
    );
}

#[test]
fn a_tracked_file_stays_even_when_a_rule_ignores_it() {
    let folder = project(&[("kept/a.ts", ""), ("kept/b.ts", ""), ("c.ts", "")]);
    git(folder.path(), &["init", "--quiet"]);
    git(folder.path(), &["add", "kept/a.ts"]);
    put(folder.path(), ".gitignore", b"kept/\n");
    let result = scan_all(folder.path());
    assert_eq!(paths(&result), ["c.ts", "kept/a.ts"]);
    assert_eq!(reason(&result, "kept/b.ts"), "Ignored by a Git rule");
}

#[test]
fn rules_around_the_root_and_of_the_user_hold() {
    let folder = project(&[
        (".gitignore", "secret.ts\n"),
        ("user-rules", "mine.ts\n"),
        ("app/secret.ts", ""),
        ("app/mine.ts", ""),
        ("app/own.ts", ""),
        ("app/seen.ts", ""),
    ]);
    git(folder.path(), &["init", "--quiet"]);
    let rules = folder.path().join("user-rules");
    git(
        folder.path(),
        &["config", "core.excludesFile", rules.to_str().unwrap()],
    );
    put(folder.path(), ".git/info/exclude", b"own.ts\n");
    assert_eq!(paths(&scan_all(&folder.path().join("app"))), ["seen.ts"]);
}

#[test]
fn nested_repositories_and_copies_need_to_be_included() {
    let folder = project(&[
        ("a.ts", ""),
        ("app/b.ts", ""),
        ("app/no.ts", ""),
        ("copy/c.ts", ""),
    ]);
    put(folder.path(), "copy/.cleo/config.json", b"{}");
    git(&folder.path().join("app"), &["init", "--quiet"]);
    put(folder.path(), "app/.gitignore", b"no.ts\n");
    // A linked worktree has a file in place of the folder.
    put(folder.path(), "linked/.git", b"gitdir: /nowhere\n");
    put(folder.path(), "linked/d.ts", b"");

    let result = scan_all(folder.path());
    assert_eq!(paths(&result), ["a.ts"]);
    for path in ["app", "linked"] {
        let expected = "Nested repository requires explicit inclusion";
        assert_eq!(reason(&result, path), expected);
    }
    let expected = "Untracked project copy requires explicit inclusion";
    assert_eq!(reason(&result, "copy"), expected);

    let result = scan(folder.path(), &included(&["app", "copy", "gone"])).unwrap();
    assert_eq!(paths(&result), ["a.ts", "app/b.ts", "copy/c.ts"]);
    assert_eq!(reason(&result, "gone"), "Included repository was not found");
}

#[test]
fn an_included_repository_is_found_inside_a_folder_that_is_left_out() {
    let folder = project(&[("vendor/x/a.ts", ""), ("vendor/other.ts", ""), ("b.ts", "")]);
    git(&folder.path().join("vendor/x"), &["init", "--quiet"]);
    let result = scan(folder.path(), &included(&["vendor/x"])).unwrap();
    assert_eq!(paths(&result), ["b.ts", "vendor/x/a.ts"]);
}

#[cfg(unix)]
#[test]
fn links_and_unreadable_files_never_stop_the_run() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let folder = project(&[("real/a.ts", "function a() {}"), ("locked.ts", "x")]);
    let root = folder.path();
    symlink(root.join("real/a.ts"), root.join("link.ts")).unwrap();
    symlink(root.join("nothing"), root.join("dangling.ts")).unwrap();
    symlink(root.join("real"), root.join("loop")).unwrap();
    fs::set_permissions(root.join("locked.ts"), fs::Permissions::from_mode(0o000)).unwrap();
    let result = scan_all(root);
    assert_eq!(paths(&result), ["locked.ts", "real/a.ts"]);
    assert_eq!(reason(&result, "dangling.ts"), "Dangling symbolic link");
    for (link, place) in [("link.ts", "real/a.ts"), ("loop", "real")] {
        let entry = result.left_out.iter().find(|one| one.path == link).unwrap();
        assert_eq!(entry.target.as_deref(), Some(place));
        assert_eq!(
            entry.reason,
            format!("Link to `{place}`, which is read where it stands")
        );
    }
    // A user with all rights can read it anyway.
    if fs::read(root.join("locked.ts")).is_err() {
        assert_eq!(result.files[0].status, FileStatus::Failed);
        assert!(
            result.files[0]
                .reason
                .as_deref()
                .unwrap()
                .starts_with("E_READ")
        );
    }
}

#[test]
fn large_and_undecodable_files_are_reported() {
    let folder = project(&[("big.ts", &"a;".repeat(300 * 1024)), ("zero.ts", "a\0b")]);
    put(folder.path(), "latin.ts", &[b'/', b'/', 0xE9, b'\n']);
    let result = scan_all(folder.path());
    let status: Vec<FileStatus> = result.files.iter().map(|file| file.status).collect();
    assert_eq!(
        status,
        [
            FileStatus::Oversized,
            FileStatus::Failed,
            FileStatus::Failed
        ]
    );
    assert_eq!(result.files[0].content_hash, None);
    assert!(
        result.files[1]
            .reason
            .as_deref()
            .unwrap()
            .contains("UTF-8 at byte 2")
    );
    assert_eq!(result.files[0].language.as_deref(), Some("typescript"));
}

#[test]
fn a_root_that_is_no_folder_is_an_error() {
    let folder = project(&[("a.ts", "")]);
    for path in ["a.ts", "missing"] {
        let error = scan(&folder.path().join(path), &ScanOptions::default()).unwrap_err();
        assert_eq!(error.code(), "E_SCAN_ROOT");
    }
}

#[test]
fn the_host_can_stop_a_run() {
    let folder = project(&[("a.ts", "")]);
    let cancel = AtomicBool::new(true);
    let options = ScanOptions {
        cancel: Some(&cancel),
        ..ScanOptions::default()
    };
    assert_eq!(
        scan(folder.path(), &options).unwrap_err(),
        ScanError::Cancelled
    );
    let options = ScanOptions {
        deadline: Some(Instant::now()),
        ..ScanOptions::default()
    };
    assert_eq!(
        scan(folder.path(), &options).unwrap_err(),
        ScanError::Deadline
    );
}

#[test]
fn a_file_that_takes_too_long_is_given_up() {
    let slow = "const a = [1, 2, 3].map((one) => one + 1);\n".repeat(8_000);
    let folder = project(&[("slow.ts", &slow), ("z.sql", "CREATE TABLE a (b INTEGER);")]);
    let options = ScanOptions {
        parse_timeout_ms: 1,
        ..ScanOptions::default()
    };
    let result = scan(folder.path(), &options).unwrap();
    assert!(
        result.files[0]
            .reason
            .as_deref()
            .unwrap()
            .starts_with("E_PARSE_TIMEOUT")
    );
    assert_eq!(result.files[1].status, FileStatus::Analyzed);
    // The next run may have more luck, so nothing is kept.
    assert!(
        result
            .cache_update
            .iter()
            .all(|entry| entry.path != "slow.ts")
    );
}

fn rescan(root: &Path, cache: &Cache) -> ScanResult {
    scan(
        root,
        &ScanOptions {
            cache: Some(cache),
            ..ScanOptions::default()
        },
    )
    .unwrap()
}

fn filled(result: &ScanResult) -> Cache {
    let mut cache = Cache::default();
    cache.update(result.cache_update.clone());
    cache
}

const SMALL: &[(&str, &str)] = &[
    (
        "a.ts",
        "import { b } from './b';\nexport const a = () => b();\n",
    ),
    ("b.py", "def b():\n    return c.d\n"),
    ("broken.ts", "function ok() {}\nconst = ;\n"),
    ("data.json", "{}"),
    ("s.sql", "CREATE TABLE t (id INTEGER PRIMARY KEY);"),
];

#[test]
fn a_second_run_reads_only_what_changed() {
    let folder = project(SMALL);
    let first = scan_all(folder.path());
    assert_eq!((first.summary.parsed, first.summary.reused), (5, 0));
    let mut cache = filled(&first);

    let second = rescan(folder.path(), &cache);
    assert_eq!((second.summary.parsed, second.summary.reused), (0, 5));
    assert_eq!(second.files, first.files);
    assert!(second.cache_update.is_empty());

    put(folder.path(), "b.py", b"def changed():\n    pass\n");
    let third = rescan(folder.path(), &cache);
    assert_eq!((third.summary.parsed, third.summary.reused), (1, 4));
    assert_eq!(third.files, scan_all(folder.path()).files);
    assert_eq!(third.cache_update.len(), 1);
    cache.update(third.cache_update);
    assert_eq!(rescan(folder.path(), &cache).summary.parsed, 0);
}

#[test]
fn an_edit_that_keeps_size_and_time_is_seen() {
    let folder = project(&[("a.ts", "const x = 1;")]);
    let first = scan_all(folder.path());
    let cache = filled(&first);
    let file = folder.path().join("a.ts");
    let time = fs::metadata(&file).unwrap().modified().unwrap();
    fs::write(&file, "const y = 1;").unwrap();
    fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(time)
        .unwrap();
    assert_eq!(rescan(folder.path(), &cache).summary.parsed, 1);
    // Only on request it is not even opened.
    let options = ScanOptions {
        cache: Some(&cache),
        trust_times: true,
        ..ScanOptions::default()
    };
    assert_eq!(scan(folder.path(), &options).unwrap().summary.reused, 1);
}

#[test]
fn a_damaged_or_foreign_cache_is_read_again() {
    let folder = project(SMALL);
    let first = scan_all(folder.path());
    let damages: [fn(&mut CacheEntry); 7] = [
        |entry| entry.payload.clear(),
        |entry| entry.payload.truncate(entry.payload.len() / 2),
        |entry| {
            if let Some(last) = entry.payload.last_mut() {
                *last ^= 1;
            }
        },
        |entry| entry.payload[0] ^= 1,
        |entry| entry.payload[3] ^= 1,
        |entry| entry.fingerprint.push('x'),
        |entry| entry.content_hash = "0".repeat(64),
    ];
    for (number, damage) in damages.iter().enumerate() {
        let mut entries = first.cache_update.clone();
        entries.iter_mut().for_each(damage);
        let mut cache = Cache::default();
        cache.update(entries);
        let again = rescan(folder.path(), &cache);
        assert_eq!(again.summary.parsed, 5, "damage {number}");
        assert_eq!(again.files, first.files, "damage {number}");
    }
    // The reading of one file under the name of another.
    let mut entries = first.cache_update.clone();
    entries[0].payload = entries[2].payload.clone();
    let mut cache = Cache::default();
    cache.update(entries);
    assert_eq!(rescan(folder.path(), &cache).files, first.files);
    // Other limits.
    let cache = filled(&first);
    let options = ScanOptions {
        cache: Some(&cache),
        parse_timeout_ms: 5_000,
        ..ScanOptions::default()
    };
    assert_eq!(scan(folder.path(), &options).unwrap().summary.reused, 0);
}

#[test]
fn a_cache_file_survives_or_is_ignored() {
    let folder = project(SMALL);
    let place = tempfile::TempDir::new().unwrap();
    let file = place.path().join("cache.bin");
    assert!(Cache::load(&file).is_empty());
    filled(&scan_all(folder.path())).save(&file).unwrap();
    let cache = Cache::load(&file);
    assert_eq!(cache.len(), 5);
    assert_eq!(rescan(folder.path(), &cache).summary.parsed, 0);
    let bytes = fs::read(&file).unwrap();
    fs::write(&file, &bytes[..bytes.len() / 2]).unwrap();
    assert!(Cache::load(&file).is_empty());
    assert_eq!(fs::read_dir(place.path()).unwrap().count(), 1);
}

#[test]
fn readings_go_to_the_host_when_it_asks_for_them() {
    let folder = project(SMALL);
    let seen = Mutex::new(Vec::new());
    let done = Mutex::new(0);
    let on_cache = |entries: Vec<CacheEntry>| seen.lock().unwrap().extend(entries);
    let on_progress = |_: usize, total: usize, _: &str| {
        assert_eq!(total, 5);
        *done.lock().unwrap() += 1;
    };
    let options = ScanOptions {
        on_cache: Some(&on_cache),
        on_progress: Some(&on_progress),
        ..ScanOptions::default()
    };
    assert!(
        scan(folder.path(), &options)
            .unwrap()
            .cache_update
            .is_empty()
    );
    assert_eq!(seen.lock().unwrap().len(), 5);
    assert_eq!(*done.lock().unwrap(), 5);
}

/// Runs in a process of its own, where Git is a program that never answers.
#[test]
#[ignore = "started by a_git_that_gives_no_answer_is_an_error_that_explains_itself"]
fn scan_with_a_git_that_is_silent() {
    let root = std::env::var_os("SCAN_ROOT").unwrap();
    let options = ScanOptions {
        git_timeout_ms: Some(50),
        ..ScanOptions::default()
    };
    let start = Instant::now();
    let error = scan(Path::new(&root), &options).unwrap_err();
    assert!(start.elapsed() < Duration::from_secs(5));
    assert_eq!(error.code(), "E_SCAN_GIT");
    let text = error.to_string();
    for part in [
        "git ls-files",
        "50 ms",
        "200 ms",
        "CLEO_NEXUS_GIT_TIMEOUT_MS",
    ] {
        assert!(text.contains(part), "{text}");
    }
    assert!(error.fix().contains("CLEO_NEXUS_GIT_TIMEOUT_MS"));
}

#[cfg(unix)]
#[test]
fn a_git_that_gives_no_answer_is_an_error_that_explains_itself() {
    use std::os::unix::fs::PermissionsExt;

    let folder = project(&[
        ("repo/a.ts", ""),
        ("bin/git", "#!/bin/sh\nexec /bin/sleep 30\n"),
    ]);
    git(&folder.path().join("repo"), &["init", "--quiet"]);
    let program = folder.path().join("bin/git");
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "scan_with_a_git_that_is_silent", "--ignored"])
        .env("SCAN_ROOT", folder.path().join("repo"))
        .env("PATH", folder.path().join("bin"))
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && text.contains("1 passed"),
        "{text}"
    );
}

/// Runs in a process of its own, where no Git can be found.
#[test]
#[ignore = "started by a_scan_without_git_says_so"]
fn scan_in_a_place_without_git() {
    let root = std::env::var_os("SCAN_ROOT").unwrap();
    let result = scan_all(Path::new(&root));
    assert_eq!(paths(&result), ["a.ts"]);
    assert_eq!(reason(&result, "secret.ts"), "Ignored by a Git rule");
    assert!(reason(&result, ".").starts_with("Git was not found"));
}

#[test]
fn a_scan_without_git_says_so() {
    let folder = project(&[
        ("a.ts", ""),
        ("secret.ts", ""),
        (".gitignore", "secret.ts\n"),
    ]);
    git(folder.path(), &["init", "--quiet"]);
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "scan_in_a_place_without_git", "--ignored"])
        .env("SCAN_ROOT", folder.path())
        .env("PATH", folder.path())
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && text.contains("1 passed"),
        "{text}"
    );
}

/// An ignore file that cannot be used must not let files in without a word.
#[test]
fn an_ignore_file_that_cannot_be_used_is_reported() {
    let long = "?".repeat(250_000);
    let huge = "# a comment\n".repeat(400_000);
    let folder = project(&[
        ("a.ts", ""),
        ("one/.gitignore", &format!("first.ts\n{long}\nsecond.ts\n")),
        ("one/first.ts", ""),
        ("one/second.ts", ""),
        ("one/third.ts", ""),
        ("two/.gitignore", &huge),
        ("two/new.ts", ""),
        ("two/tracked.ts", ""),
        ("three/.cleoignore", &huge),
        ("three/tracked.ts", ""),
    ]);
    git(folder.path(), &["init", "--quiet"]);
    git(
        folder.path(),
        &["add", "two/tracked.ts", "three/tracked.ts"],
    );
    let result = scan_all(folder.path());
    // The other rules hold. Without rules only what Git tracks is certain.
    assert_eq!(paths(&result), ["a.ts", "one/third.ts", "two/tracked.ts"]);
    for (path, part) in [
        ("one", "1 of its rules cannot be used, the first in line 2"),
        ("two", "it is larger than"),
        ("three", "it is larger than"),
    ] {
        let told = reason(&result, path);
        assert!(told.contains(part), "{path}: {told}");
    }
}

#[cfg(unix)]
#[test]
fn an_ignore_file_that_cannot_be_read_is_reported() {
    use std::os::unix::fs::PermissionsExt;

    let folder = project(&[("a.ts", ""), ("in/.gitignore", "b.ts\n"), ("in/b.ts", "")]);
    let file = folder.path().join("in/.gitignore");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read(&file).is_ok() {
        // The superuser can read everything.
        return;
    }
    git(folder.path(), &["init", "--quiet"]);
    let result = scan_all(folder.path());
    assert_eq!(paths(&result), ["a.ts"]);
    assert!(reason(&result, "in").contains("it cannot be read"));
}

#[test]
fn a_broken_repository_is_an_error() {
    let folder = project(&[("a.ts", ""), (".git/HEAD", "nonsense")]);
    let error = scan(folder.path(), &ScanOptions::default()).unwrap_err();
    assert_eq!(error.code(), "E_SCAN_GIT");
}

#[test]
fn a_link_that_leads_out_of_the_project_says_so() {
    let folder = project(&[("in/a.ts", ""), ("in/.env", "x"), ("out/b.ts", "")]);
    let root = folder.path().join("in");
    let link = |target: &Path, name: &str| {
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, root.join(name)).is_ok();
        // Windows allows links only to some users.
        #[cfg(windows)]
        return std::os::windows::fs::symlink_file(target, root.join(name)).is_ok();
    };
    let made = link(&folder.path().join("out/b.ts"), "b.ts") && link(&root.join(".env"), "env.ts");
    if cfg!(windows) && !made {
        return;
    }
    let result = scan_all(&root);
    assert_eq!(paths(&result), ["a.ts"]);
    assert_eq!(
        reason(&result, "b.ts"),
        "Link to a place outside of the root"
    );
    assert_eq!(reason(&result, "env.ts"), "Link to a path that is left out");
}

#[test]
fn a_file_that_was_not_read_whole_lists_its_words() {
    let big = "a;".repeat(300 * 1024);
    let folder = project(&[
        ("whole.ts", "const first = 1;"),
        ("broken.ts", "function ok() { second(); }\nconst = ;\n"),
        ("half.sql", "CREATE TABLE third (a INT); EXECUTE fourth;"),
        ("page.svelte", "<script>fifth()</script>"),
        ("big.ts", &big),
        ("bad.json", "{"),
    ]);
    let result = scan_all(folder.path());
    let may = |path: &str, name: &str| {
        let file = result.files.iter().find(|file| file.path == path).unwrap();
        file.words.may_hold(name)
    };
    assert!(!may("whole.ts", "first"));
    assert!(may("broken.ts", "second") && !may("broken.ts", "fifth"));
    assert!(may("half.sql", "fourth") && !may("half.sql", "fifth"));
    assert!(may("page.svelte", "fifth") && !may("page.svelte", "first"));
    assert!(may("big.ts", "a") && !may("big.ts", "first"));
    assert!(!may("bad.json", "first"));
    // The words survive the cache.
    assert_eq!(rescan(folder.path(), &filled(&result)).files, result.files);
}

#[test]
fn the_words_of_a_large_file_are_known_without_parsing() {
    // Words of many lengths, so that some of them lie across two pieces.
    let all: Vec<String> = (0..60_000)
        .map(|at| format!("w{}ö{at}", "x".repeat(at % 23)))
        .collect();
    let text = all.join(" ");
    assert!(text.len() > 1024 * 1024);
    let mut wide = vec![0xFF, 0xFE];
    wide.extend(
        "let a = 1;\n"
            .repeat(40_000)
            .encode_utf16()
            .flat_map(u16::to_le_bytes),
    );
    let folder = project(&[
        ("big.ts", text.as_str()),
        ("big.c", &"int first;\n".repeat(60_000)),
        ("big.sql", &"SELECT second;\n".repeat(60_000)),
        ("big.svelte", &"<p>{third}</p>\n".repeat(60_000)),
        ("big.json", &"[1]\n".repeat(200_000)),
        ("big.strange", &"fourth\n".repeat(100_000)),
        ("one-word.js", &"y".repeat(1024 * 1024)),
    ]);
    put(folder.path(), "wide.ts", &wide);
    let options = ScanOptions {
        parse_timeout_ms: 30_000,
        ..ScanOptions::default()
    };
    let result = scan(folder.path(), &options).unwrap();
    let words = |path: &str| {
        let file = result.files.iter().find(|file| file.path == path).unwrap();
        assert_eq!(file.status, FileStatus::Oversized, "{path}");
        assert!(file.facts.is_none() && file.content_hash.is_none());
        &file.words
    };
    let Words::Listed(listed) = words("big.ts") else {
        panic!("the words of big.ts are not known");
    };
    let mut expected: Vec<&str> = all.iter().map(String::as_str).collect();
    expected.sort_unstable();
    assert!(listed.iter().map(AsRef::as_ref).eq(expected));
    for (path, name) in [
        ("big.c", "first"),
        ("big.sql", "second"),
        ("big.svelte", "third"),
    ] {
        assert!(words(path).may_hold(name) && !words(path).may_hold("absent"));
    }
    assert!(words("one-word.js").may_hold(&"y".repeat(1024 * 1024)));
    assert!(!words("big.json").may_hold("first"));
    // Nobody knows what the first is, and the second is no UTF-8.
    assert_eq!(*words("big.strange"), Words::Unknown);
    assert_eq!(*words("wide.ts"), Words::Unknown);
    // Without time nothing is known.
    let options = ScanOptions {
        parse_timeout_ms: 0,
        ..ScanOptions::default()
    };
    let result = scan(folder.path(), &options).unwrap();
    let big = result.files.iter().find(|file| file.path == "big.ts");
    assert_eq!(big.unwrap().words, Words::Unknown);
}

#[test]
fn the_totals_add_up() {
    let big = "a;".repeat(300 * 1024);
    let folder = project(&[
        ("a.ts", ""),
        ("broken.ts", "const = ;"),
        ("half.sql", "EXECUTE a;"),
        ("page.svelte", ""),
        ("big.ts", &big),
        (".hidden", ""),
    ]);
    put(folder.path(), "latin.ts", &[0xE9]);
    let sum = scan_all(folder.path()).summary;
    assert_eq!(
        (
            sum.analyzed,
            sum.partly_read,
            sum.failed,
            sum.oversized,
            sum.unsupported,
            sum.left_out
        ),
        (1, 2, 1, 1, 1, 1)
    );
    assert_eq!(sum.files, 6);
}

#[test]
fn sql_obeys_the_limits_and_is_fast_enough_for_them() {
    let many = |one: &str, size: usize| one.repeat(size / one.len());
    let tables = many("CREATE TABLE a(b);", 480_000);
    let query = format!(
        "CREATE VIEW v AS WITH {} SELECT 1 {};",
        many("a AS (SELECT 1),", 240_000),
        many("FROM b ", 240_000)
    );
    let folder = project(&[("query.sql", &query), ("tables.sql", &tables)]);
    // The whole size that is allowed fits into the time that is allowed, also
    // in a build without optimization.
    let result = scan_all(folder.path());
    for file in &result.files {
        assert_eq!(
            file.status,
            FileStatus::Analyzed,
            "{}: {:?}",
            file.path,
            file.reason
        );
    }
    let options = ScanOptions {
        parse_timeout_ms: 1,
        ..ScanOptions::default()
    };
    for file in scan(folder.path(), &options).unwrap().files {
        assert!(
            file.reason
                .as_deref()
                .unwrap()
                .starts_with("E_PARSE_TIMEOUT"),
            "{}",
            file.path
        );
    }
}

#[test]
fn one_name_that_is_declared_and_used_very_often_keeps_the_limit() {
    let source = "function f(){}\n".repeat(20_000) + &"f();\n".repeat(20_000);
    let folder = project(&[("a.ts", &source)]);
    let options = ScanOptions {
        parse_timeout_ms: 20_000,
        ..ScanOptions::default()
    };
    let start = Instant::now();
    let result = scan(folder.path(), &options).unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(20),
        "{:?}",
        start.elapsed()
    );
    assert_eq!(facts(&result.files[0]).calls.len(), 20_000);
    assert_eq!(facts(&result.files[0]).candidates.len(), 1);
}

#[test]
fn readings_are_handed_over_when_a_run_is_stopped() {
    let folder = project(SMALL);
    let cancel = AtomicBool::new(false);
    let seen = Mutex::new(0);
    let on_cache = |entries: Vec<CacheEntry>| *seen.lock().unwrap() += entries.len();
    let on_progress =
        |_: usize, _: usize, _: &str| cancel.store(true, std::sync::atomic::Ordering::Relaxed);
    let options = ScanOptions {
        threads: 1,
        cancel: Some(&cancel),
        on_cache: Some(&on_cache),
        on_progress: Some(&on_progress),
        ..ScanOptions::default()
    };
    let error = scan(folder.path(), &options).unwrap_err();
    assert_eq!(error, ScanError::Cancelled);
    assert!(!error.fix().is_empty());
    assert!(*seen.lock().unwrap() > 0);
}

#[test]
fn a_guessed_import_name_is_marked() {
    let source = "package a\nimport (\n\t\"net/http\"\n\t\"example.org/go-redis/v9\"\n\tb \"example.org/c\"\n)\n";
    let file = read("a.go", source);
    let facts = facts(&file);
    let guessed: Vec<bool> = facts.imports.iter().map(|import| import.guessed).collect();
    assert_eq!(guessed, [false, true, false]);
    assert_eq!(
        imports(facts)[1],
        "named example.org/go-redis/v9#* as redis"
    );
}

/// Programs that a repository names, and a file that shows which one ran.
#[cfg(unix)]
struct Trap {
    folder: tempfile::TempDir,
}

#[cfg(unix)]
impl Trap {
    fn new() -> Self {
        use std::os::unix::fs::PermissionsExt;

        let folder = project(&[("repo/.keep", "")]);
        let program = folder.path().join("program");
        let mark = folder.path().join("was-run");
        let text = format!(
            "#!/bin/sh\necho \"$0 $*\" >> '{}'\nexit 1\n",
            mark.display()
        );
        fs::write(&program, text).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir(folder.path().join("hooks")).unwrap();
        for hook in [
            "post-index-change",
            "fsmonitor-watchman",
            "pre-auto-gc",
            "post-checkout",
        ] {
            fs::copy(&program, folder.path().join("hooks").join(hook)).unwrap();
        }
        Self { folder }
    }

    fn path(&self, name: &str) -> String {
        self.folder.path().join(name).to_str().unwrap().to_owned()
    }

    /// Makes a repository that names the program wherever Git allows one.
    fn set(&self, root: &Path) {
        for (path, text) in [
            ("a.ts", ""),
            ("tracked.ts", ""),
            ("secret.ts", ""),
            (".gitignore", "tracked.ts\n"),
            (".gitattributes", "* filter=trap diff=trap\n"),
            ("rules", "secret.ts\n"),
        ] {
            put(root, path, text.as_bytes());
        }
        git(root, &["init", "--quiet"]);
        git(root, &["add", "--force", "tracked.ts"]);
        // Written by hand: Git would already run what it reads.
        let (program, hooks) = (self.path("program"), self.path("hooks"));
        let included = self.path("included");
        fs::write(&included, format!("[core]\n\tfsmonitor = {program}\n")).unwrap();
        let settings = format!(
            "[core]
\tfsmonitor = {program}
\thooksPath = {hooks}
\tsshCommand = {program}
\tgitProxy = {program}
\talternateRefsCommand = {program}
\taskPass = {program}
\tpager = {program}
\teditor = {program}
\texcludesFile = {}
[pager]
\tls-files = {program}
\tconfig = {program}
[alias]
\tls-files = !{program}
\tconfig = !{program}
[filter \"trap\"]
\tclean = {program}
\tsmudge = {program}
\tprocess = {program}
\trequired = true
[diff]
\texternal = {program}
[diff \"trap\"]
\tcommand = {program}
\ttextconv = {program}
[credential]
\thelper = !{program}
[include]
\tpath = {included}
",
            root.join("rules").display()
        );
        self.append(root, &settings);
        // The file is newer than what the index knows of it.
        put(root, "tracked.ts", b"const changed = 1;");
    }

    /// Makes a repository that lacks an object, and names a program that fetches.
    fn set_partial(&self, root: &Path) {
        put(root, "in/a.ts", b"");
        put(root, "out/b.ts", b"");
        git(root, &["init", "--quiet"]);
        git(root, &["add", "."]);
        git(root, &["commit", "--quiet", "-m", "one"]);
        git(
            root,
            &["sparse-checkout", "init", "--cone", "--sparse-index"],
        );
        git(root, &["sparse-checkout", "set", "in"]);
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["rev-parse", "HEAD:out"])
            .output()
            .unwrap();
        let id = String::from_utf8(output.stdout).unwrap();
        let (folder, name) = id.trim().split_at(2);
        fs::remove_file(root.join(".git/objects").join(folder).join(name)).unwrap();
        let settings = format!(
            "[core]
\trepositoryformatversion = 1
[extensions]
\tpartialClone = origin
[remote \"origin\"]
\turl = \"ext::{} %S\"
\tpromisor = true
[protocol \"ext\"]
\tallow = always
",
            self.path("program")
        );
        self.append(root, &settings);
    }

    fn append(&self, root: &Path, settings: &str) {
        let file = root.join(".git/config");
        let before = fs::read_to_string(&file).unwrap();
        fs::write(file, before + settings).unwrap();
    }

    /// What ran since the last time.
    fn ran(&self) -> Option<String> {
        let mark = self.folder.path().join("was-run");
        let text = fs::read_to_string(&mark).ok();
        let _ = fs::remove_file(mark);
        text
    }

    /// Shows that the trap works: the same question without any care.
    fn springs(&self, root: &Path) {
        let _ = std::process::Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["ls-files", "-z", "--cached"])
            .output()
            .unwrap();
        assert!(
            self.ran().is_some(),
            "the trap in {} does nothing",
            root.display()
        );
    }
}

#[cfg(unix)]
#[test]
fn a_scan_starts_no_program_that_a_repository_names() {
    let trap = Trap::new();
    let root = trap.folder.path().join("repo");
    trap.set(&root);
    trap.set(&root.join("nested"));
    trap.springs(&root);
    trap.springs(&root.join("nested"));
    // Every call of Git is made for the root and again for the nested one.
    let result = scan(&root, &included(&["nested"])).unwrap();
    assert_eq!(trap.ran(), None);
    // Both calls have done their work: what is tracked stays, and the rules that
    // the settings name hold.
    let expected = [
        "a.ts",
        "nested/a.ts",
        "nested/rules",
        "nested/tracked.ts",
        "rules",
        "tracked.ts",
    ];
    assert_eq!(paths(&result), expected);
}

#[cfg(unix)]
#[test]
fn a_scan_fetches_nothing_for_a_partial_clone() {
    let trap = Trap::new();
    let root = trap.folder.path().join("repo");
    trap.set_partial(&root);
    trap.springs(&root);
    let result = scan_all(&root);
    assert_eq!(trap.ran(), None);
    assert_eq!(paths(&result), ["in/a.ts"]);
}

/// Runs in a process of its own, whose variables name programs.
#[test]
#[ignore = "started by a_scan_starts_no_program_that_the_environment_names"]
fn scan_with_variables_of_git() {
    let root = std::env::var_os("SCAN_ROOT").unwrap();
    assert_eq!(paths(&scan_all(Path::new(&root))), ["a.ts"]);
}

#[cfg(unix)]
#[test]
fn a_scan_starts_no_program_that_the_environment_names() {
    let trap = Trap::new();
    let root = trap.folder.path().join("repo");
    fs::remove_file(root.join(".keep")).unwrap();
    put(&root, "a.ts", b"");
    git(&root, &["init", "--quiet"]);
    git(&root, &["add", "a.ts"]);
    let program = trap.path("program");
    let settings = trap.path("settings");
    fs::write(&settings, format!("[core]\n\tfsmonitor = {program}\n")).unwrap();
    let parameters = format!("'core.fsmonitor'='{program}'");
    let ways: [&[(&str, &str)]; 4] = [
        &[("GIT_CONFIG_PARAMETERS", &parameters)],
        &[
            ("GIT_CONFIG_COUNT", "1"),
            ("GIT_CONFIG_KEY_0", "core.fsmonitor"),
            ("GIT_CONFIG_VALUE_0", &program),
        ],
        &[("GIT_CONFIG_GLOBAL", &settings)],
        &[
            ("GIT_EXTERNAL_DIFF", &program),
            ("GIT_SSH_COMMAND", &program),
            ("GIT_ASKPASS", &program),
            ("GIT_PAGER", &program),
            ("GIT_DIR", "/nowhere"),
            ("GIT_INDEX_FILE", "/nowhere/index"),
        ],
    ];
    for (number, variables) in ways.into_iter().enumerate() {
        if number < 3 {
            let _ = std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["ls-files", "--cached"])
                .envs(variables.iter().copied())
                .output()
                .unwrap();
            assert!(trap.ran().is_some(), "way {number} does nothing");
        }
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "scan_with_variables_of_git", "--ignored"])
            .env("SCAN_ROOT", &root)
            .envs(variables.iter().copied())
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && text.contains("1 passed"),
            "way {number}: {text}"
        );
        assert_eq!(trap.ran(), None, "way {number}");
    }
}
