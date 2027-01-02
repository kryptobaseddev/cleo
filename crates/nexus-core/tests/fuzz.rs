//! Hostile and random files for every grammar. The parsers are C: a fault in one
//! ends the process, so the files are read in a process of their own.
//!
//! `FUZZ_FILES` sets the number of random files for each language, and
//! `FUZZ_TIMEOUT_MS` the time for one file. The seed is fixed, so a failure can be
//! repeated.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use common::*;
use nexus_core::{FileStatus, ScanOptions, ScannedFile, scan};

/// Time for all files of one language, in a process of their own.
const LIMIT: Duration = Duration::from_secs(400);
/// A little less than the largest file that is parsed.
const MOST_BYTES: usize = 480_000;

/// Lengths around the sizes of bytes, of buffers and of two bytes.
const LENGTHS: &[usize] = &[
    1, 7, 31, 127, 128, 200, 250, 255, 256, 257, 300, 511, 512, 513, 600, 1_022, 1_023, 1_024,
    1_025, 1_500, 4_096, 65_535, 65_536, 70_000, 200_000,
];

struct Language {
    path: &'static str,
    sample: &'static str,
    /// What opens and what closes something that can stand in itself.
    pairs: &'static [(&'static str, &'static str)],
    /// Places for a long word. `W` is the word, and `H` as many `#`.
    words: &'static [&'static str],
}

const LANGUAGES: &[Language] = &[
    Language {
        path: "a.ts",
        sample: "export class A<T> extends B { @c() #d = `e${f}g`; h?(i: J[]): k is L { return /m/g.test(i!) ? 1 : <N>o; } }\n",
        pairs: &[
            ("(", ")"),
            ("[", "]"),
            ("{", "}"),
            ("`${", "}`"),
            ("A<", ">"),
            ("a?b:", "c"),
            ("a=>", "b"),
            ("/*", "*/"),
            ("class A{a=", "}"),
            ("type A=B extends C?", "D:E"),
            ("'", "'"),
            ("/", "/"),
        ],
        words: &[
            "W", "'W'", "/W/", "`W`", "//W", "a.W()", "let W=1;", "#W", "\\u{W}", "/*W",
        ],
    },
    Language {
        path: "a.tsx",
        sample: "const a = <B c={d} {...e}>f{g}<h.i/></B>;\nfunction J() { return <><k l=\"m\"/></>; }\n",
        pairs: &[
            // One way to read it is a generic arrow function, another one is JSX.
            ("<a>(", ")</a>"),
            ("<a>", "</a>"),
            ("<a b={", "}/>"),
            ("{", "}"),
            ("<>", "</>"),
            ("(", ")"),
            ("\"", "\""),
        ],
        words: &["<W/>", "<a W/>", "<a b=\"W\"/>", "<a>W</a>", "&W;"],
    },
    Language {
        path: "a.js",
        sample: "module.exports = { a, 'b-c': d => ({ ...e }), async *f() { yield* g; } };\n<!-- h\ni\n++j\n",
        pairs: &[
            ("(", ")"),
            ("[", "]"),
            ("{", "}"),
            ("`${", "}`"),
            ("a?b:", "c"),
            ("function a(){", "}"),
            ("<!--", "-->"),
        ],
        words: &["W", "\"W\"", "/[W]/", "`W`", "<!--W", "0xW"],
    },
    Language {
        path: "a.py",
        sample: "@a\nasync def b(c: d = 1, *e, **f) -> g:\n    \"\"\"h\"\"\"\n    with i as j:\n        k = f'{l!r:>{m}}' rb'\\n'\n    match n:\n        case {'o': p}: pass\n",
        pairs: &[
            ("(", ")"),
            ("[", "]"),
            ("{", "}"),
            ("f'{", "}'"),
            ("f\"\"\"{", "}\"\"\""),
            ("f'{f\"{", "}\"}'"),
            ("lambda:", "a"),
            ("not ", "a"),
            ("'''", "'''"),
            ("if a:\n\t", "b\n"),
            ("\\\n", ""),
        ],
        words: &[
            "W",
            "'W'",
            "rb'''W'''",
            "#W",
            "f'{W}'",
            "f'{a:W}'",
            "`W`",
            "fbrfbrW'a'",
        ],
    },
    Language {
        path: "a.go",
        sample: "package a\nimport b \"c/d\"\ntype E[F any] struct { g, h *i.J `k:\"l\"` }\nfunc (m *E[F]) n(o ...p) (q r) { go func() { select { case s := <-t: u[v] = w } }() }\n",
        pairs: &[
            ("(", ")"),
            ("[", "]"),
            ("{", "}"),
            ("func(){", "}"),
            ("[]", "a"),
            ("/*", "*/"),
            ("`", "`"),
            ("-", "a"),
        ],
        words: &["W", "\"W\"", "`W`", "'W'", "//W", "0xW"],
    },
    Language {
        path: "a.rs",
        sample: "#[a(b = \"c\")]\npub unsafe impl<'d, E: F + 'd> G for H<E> where I: J { fn k(&self) -> L { m!{ n => [o; 2] } } const P: &str = r#\"q\"#; }\n/** r */ /*! s */\n",
        pairs: &[
            ("(", ")"),
            ("[", "]"),
            ("{", "}"),
            ("A<", ">"),
            ("/*", "*/"),
            ("/**", "*/"),
            ("r#\"", "\"#"),
            ("&", "a"),
            ("|a|", "b"),
            ("if a{", "}"),
            ("m!{", "}"),
        ],
        words: &[
            "W", "\"W\"", "rH\"a\"H", "brH\"a\"", "'W", "//W", "///W", "1.W", "1eW", "r#W", "/*W",
        ],
    },
    Language {
        path: "A.java",
        sample: "package a.b;\nimport static c.D.*;\n@E(f = {1}) public sealed class G<H extends I & J> permits K { L<? super M>[] n = o -> p::q; { switch (r) { case S(var t) when u -> { } } } String v = \"\"\"\n w\"\"\"; }\n",
        pairs: &[
            ("(", ")"),
            ("{", "}"),
            ("class A{", "}"),
            ("A<", ">"),
            ("a->", "b"),
            ("/*", "*/"),
            ("\"\"\"\n", "\"\"\""),
            ("(a)", "b"),
        ],
        words: &["W", "\"W\"", "\"\"\"\nW\"\"\"", "'W'", "//W", "@W", "\\uW"],
    },
    Language {
        path: "a.c",
        sample: "#include <a.h>\n#define B(c, ...) do { d(c); } while (0)\n#if E\nstatic struct f { int g : 3; union { h *i[2]; }; } *(*j)(k, l[]) = { .m = { 1 } };\n#endif\nint n(o) int o; { p: goto p; }\n",
        pairs: &[
            ("(", ")"),
            ("[", "]"),
            ("{", "}"),
            ("*", "a"),
            ("#if a\n", "#endif\n"),
            ("struct{", "}"),
            ("/*", "*/"),
            ("(a)", "b"),
        ],
        words: &[
            "W",
            "\"W\"",
            "'W'",
            "#define W",
            "#include <W>",
            "//W",
            "0xW",
        ],
    },
    Language {
        path: "a.cpp",
        sample: "template <typename A, int... b> requires C<A> class D::E final : public virtual F<A>, G { explicit E(H &&i) noexcept : j(i) {} ~E(); K operator()(L) const; M n = [=](auto o) mutable -> P { co_await q; }; };\nconst char *r = R\"s(t)s\";\n",
        pairs: &[
            ("(", ")"),
            ("[", "]"),
            ("{", "}"),
            ("A<", ">"),
            ("template<", ">"),
            ("namespace a{", "}"),
            ("[](){", "}"),
            ("R\"(", ")\""),
            ("R\"a(", ")a\""),
            ("a::", "b"),
        ],
        words: &[
            "W",
            "R\"W(a)W\"",
            "R\"W(a",
            "u8R\"W(a)\"",
            "\"W\"",
            "'W'",
            "operator W",
            "//W",
        ],
    },
    Language {
        path: "a.rb",
        sample: "class A::B < C\n  attr_reader :d\n  def e(f, *g, h: 1, &i) = \"j#{k}#@l\" + <<~M + %w[n o].map(&:p).q?\n    r #{s}\n  M\n  t = %i(u) ; /v#{w}/mx =~ x ; y ? z : a[-1] ; b <<-'C'\n  C\nend\n",
        pairs: &[
            ("(", ")"),
            ("[", "]"),
            ("{", "}"),
            ("\"#{", "}\""),
            ("`#{", "}`"),
            ("/#{", "}/"),
            ("%w( ( ", " ) )"),
            ("%q(", ")"),
            ("%Q<#{", "}>"),
            (":\"#{", "}\""),
            ("begin\n", "end\n"),
            ("<<A,", "a"),
            ("<<~A+", "a\nA\n"),
            ("->{", "}"),
            ("<<A\n#{", "}\nA\n"),
            ("%w(a ", ")"),
        ],
        words: &[
            "a = <<W\nb\nW\n",
            "a = <<~'W'\nb\nW\n",
            "a = <<-\"W\"\n#{b}\nW\n",
            "a = <<`W`\nb\nW\n",
            "a <<W",
            "a(<<W, <<W, <<W)\nb\nW\nW\nW\n",
            "W",
            ":W",
            "\"W\"",
            "%w(W)",
            "%q(W",
            "/W/W",
            "W:",
            "W!",
            "?W",
            "$W",
            "#W",
            "=begin\nW\n=end\n",
        ],
    },
    Language {
        path: "a.sql",
        sample: "CREATE TABLE \"a\".b (c INT DEFAULT (1), FOREIGN KEY (c) REFERENCES d (e));\nCREATE TRIGGER f AFTER UPDATE OF g ON b BEGIN UPDATE h SET i = CASE WHEN 1 THEN 2 END; END;\nDO $j$ k $j$;\n",
        pairs: &[
            ("(", ")"),
            ("CASE WHEN ", " END"),
            ("/*", "*/"),
            ("'", "'"),
            ("$a$", "$a$"),
            ("SELECT * FROM (", ")"),
            ("WITH a AS (", ")"),
            ("BEGIN ", "END;"),
            ("[", "]"),
        ],
        words: &[
            "W",
            "\"W\"",
            "$W$a$W$",
            "'W'",
            "--W",
            "CREATE TABLE W (a INT);",
            "E'\\W'",
        ],
    },
];

struct Chance(u64);

impl Chance {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, limit: usize) -> usize {
        (self.next() % limit.max(1) as u64) as usize
    }

    fn pick<'t, T: ?Sized>(&mut self, all: &[&'t T]) -> &'t T {
        all[self.below(all.len())]
    }

    fn length(&mut self) -> usize {
        let length = LENGTHS[self.below(LENGTHS.len())];
        if self.below(3) == 0 {
            1 + self.below(length)
        } else {
            length
        }
    }
}

fn setting(name: &str, usual: u64) -> u64 {
    std::env::var(name).map_or(usual, |value| value.parse().unwrap())
}

/// Each pair as deep as a file can hold it, with and without its ends. The stack
/// of the parser has to last for these.
fn deepest(language: &Language) -> Vec<Vec<u8>> {
    let mut files = Vec::new();
    for (open, close) in language.pairs {
        files.push(open.repeat(MOST_BYTES / open.len()).into_bytes());
        let depth = MOST_BYTES / (open.len() + close.len());
        files.push(format!("{}a{}", open.repeat(depth), close.repeat(depth)).into_bytes());
    }
    files
}

/// Something in itself, closed in full, in part or not at all.
fn nested(language: &Language, chance: &mut Chance) -> String {
    let count = 1 + chance.below(3);
    let pairs: Vec<(&str, &str)> = (0..count)
        .map(|_| language.pairs[chance.below(language.pairs.len())])
        .collect();
    let width: usize = pairs
        .iter()
        .map(|(open, close)| open.len() + close.len())
        .sum();
    let depth = chance.length().min(MOST_BYTES / 2 / width.max(1) * count);
    let mut text: String = (0..depth).map(|at| pairs[at % count].0).collect();
    text.push('a');
    let closed = match chance.below(3) {
        0 => 0,
        1 => chance.below(depth),
        _ => depth,
    };
    text.extend((0..closed).map(|at| pairs[(depth - 1 - at) % count].1));
    text
}

/// Blocks in blocks, each one further to the right.
fn indented(chance: &mut Chance) -> String {
    let depth = chance.length().min(900);
    let heads = [
        "if a:\n",
        "def b():\n",
        "class C:\n",
        "for d in e:\n",
        "try:\n",
    ];
    let mut text: String = (0..depth)
        .map(|at| format!("{}{}", " ".repeat(at), chance.pick(&heads)))
        .collect();
    text.push_str(&" ".repeat(depth));
    text + chance.pick(&["a = 'b'\n", "f'{a}'\n", "'''b", "pass\n", "(", "# c"])
}

fn with_word(language: &Language, chance: &mut Chance) -> String {
    let length = chance.length().min(100_000);
    let word = chance.pick(&["A", "a_", "9", " ", "ö", "\u{8CC7}", "{", "\\", "\n"]);
    let word: String = word.repeat(length).chars().take(length).collect();
    chance
        .pick(language.words)
        .replace('H', &"#".repeat(length))
        .replace('W', &word)
}

/// Pieces of the language in any order.
fn mixed(language: &Language, chance: &mut Chance) -> String {
    let length = chance.length().min(20_000);
    let mut text = String::new();
    for _ in 0..length {
        let (open, close) = language.pairs[chance.below(language.pairs.len())];
        text.push_str(match chance.below(8) {
            0..=3 => open,
            4 | 5 => close,
            6 => chance.pick(&["\n", " ", ";", ",", "\t", "\r\n", "\0", "\\"]),
            _ => chance.pick(language.words),
        });
    }
    text
}

/// A whole program with changes in some places.
fn changed(language: &Language, chance: &mut Chance) -> Vec<u8> {
    let mut bytes = language.sample.repeat(1 + chance.below(20)).into_bytes();
    for _ in 0..=chance.below(12) {
        let at = chance.below(bytes.len());
        let from = chance.below(bytes.len());
        let part = bytes[from.min(at)..from.max(at)].to_vec();
        match chance.below(4) {
            0 => bytes[at] = b' ' + chance.below(95) as u8,
            1 => drop(bytes.drain(from.min(at)..from.max(at))),
            2 => drop(bytes.splice(at..at, part)),
            _ => bytes.truncate(at.max(1)),
        }
        if bytes.is_empty() || bytes.len() > MOST_BYTES {
            break;
        }
    }
    bytes
}

fn hostile(language: &Language, chance: &mut Chance) -> Vec<u8> {
    let mut bytes = match chance.below(8) {
        0 | 1 => nested(language, chance).into_bytes(),
        2 if language.path == "a.py" => indented(chance).into_bytes(),
        2 | 3 => with_word(language, chance).into_bytes(),
        4 => mixed(language, chance).into_bytes(),
        5 => {
            let length = chance.below(5_000);
            // Only text reaches the parser, so most of them are text.
            let any = chance.below(4) == 0;
            let one = |chance: &mut Chance| {
                if any {
                    chance.next() as u8
                } else {
                    chance.below(128) as u8
                }
            };
            (0..length).map(|_| one(chance)).collect()
        }
        _ => changed(language, chance),
    };
    if chance.below(4) == 0 {
        bytes.splice(0..0, language.sample.bytes());
    }
    if chance.below(4) == 0 {
        let cut = chance.below(bytes.len());
        bytes.truncate(cut);
    }
    bytes.truncate(MOST_BYTES);
    bytes
}

/// Runs in a process of its own. A crash ends it, and the others notice.
#[test]
#[ignore = "started by the other tests"]
fn fuzz_scan_in_a_process_of_its_own() {
    let root = std::env::var_os("SCAN_ROOT").unwrap();
    let options = ScanOptions {
        parse_timeout_ms: setting("FUZZ_TIMEOUT_MS", 300),
        ..ScanOptions::default()
    };
    let result = scan(Path::new(&root), &options).unwrap();
    let count = std::env::var("SCAN_FILES").unwrap();
    assert_eq!(
        result.files.len().to_string(),
        count,
        "{:?}",
        result.left_out
    );
    let mut codes: BTreeMap<String, usize> = BTreeMap::new();
    for file in &result.files {
        let reason = file.reason.as_deref().unwrap_or("read whole");
        *codes
            .entry(reason.split(':').next().unwrap().to_owned())
            .or_default() += 1;
    }
    println!("READ {codes:?}");
    for file in result.files {
        let reason = file.reason.unwrap_or_default();
        if reason.starts_with("E_PARSE_MEMORY") {
            println!("READ {} of {} bytes: {reason}", file.path, file.size);
        }
        assert!(!reason.starts_with("E_EXTRACT"), "{}: {reason}", file.path);
        assert!(
            !reason.starts_with("E_DUPLICATE_ID"),
            "{}: {reason}",
            file.path
        );
    }
}

/// Scans some files in another process. Gives what went wrong.
fn problem_with(path: &str, files: &[Vec<u8>]) -> Option<String> {
    let folder = project(&[]);
    for (at, bytes) in files.iter().enumerate() {
        put(folder.path(), &format!("all/{at}/{path}"), bytes);
    }
    let told = folder.path().join("told");
    let output = fs::File::create(&told).unwrap();
    // Without a limit the system could end the whole job. Only Linux has one that
    // holds, and the sanitizer has its own.
    let program = std::env::current_exe().unwrap();
    let memory = setting("FUZZ_MEMORY_KB", 0);
    let mut command = if memory > 0 {
        let mut shell = Command::new("sh");
        let script = format!("ulimit -v {memory}; exec \"$0\" \"$@\"");
        shell.arg("-c").arg(script).arg(program);
        shell
    } else {
        Command::new(program)
    };
    let mut child = command
        .args([
            "--exact",
            "fuzz_scan_in_a_process_of_its_own",
            "--ignored",
            "--nocapture",
        ])
        .env("SCAN_ROOT", folder.path().join("all"))
        .env("SCAN_FILES", files.len().to_string())
        .stdout(output.try_clone().unwrap())
        .stderr(output)
        .spawn()
        .unwrap();
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if start.elapsed() > LIMIT {
            child.kill().unwrap();
            child.wait().unwrap();
            return Some("no end was in sight".to_owned());
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let told = String::from_utf8_lossy(&fs::read(&told).unwrap()).into_owned();
    for line in told.lines().filter(|line| line.starts_with("READ ")) {
        println!("  {line}");
    }
    let told: String = told.chars().take(3_000).collect();
    (!status.success()).then(|| format!("{status}\n{told}"))
}

#[test]
fn hostile_files_of_every_grammar_are_survived() {
    let count = setting("FUZZ_FILES", 80);
    let mut found = Vec::new();
    for (number, language) in LANGUAGES.iter().enumerate() {
        let mut chance = Chance(0x1682_8004 + number as u64);
        let random = (0..count).map(|_| hostile(language, &mut chance));
        let files: Vec<Vec<u8>> = deepest(language).into_iter().chain(random).collect();
        let start = Instant::now();
        let problem = problem_with(language.path, &files);
        println!(
            "{} files as {}: {:?}",
            files.len(),
            language.path,
            start.elapsed()
        );
        let Some(mut problem) = problem else {
            continue;
        };
        // Halves lead to the one file, if one alone is enough.
        let mut rest = files.as_slice();
        while rest.len() > 1 {
            let (first, second) = rest.split_at(rest.len() / 2);
            let half = [first, second]
                .into_iter()
                .find_map(|half| Some((half, problem_with(language.path, half)?)));
            let Some((half, same)) = half else {
                break;
            };
            (rest, problem) = (half, same);
        }
        let text = String::from_utf8_lossy(&rest[0]);
        let start: String = text.chars().take(300).collect();
        found.push(format!(
            "{}: {} file(s), {} bytes, starting with {start:?}\n{problem}",
            language.path,
            rest.len(),
            rest[0].len()
        ));
    }
    assert!(found.is_empty(), "{}", found.join("\n\n"));
}

/// At its end this text can be read in so many ways that one step of the parser
/// took all memory there is.
#[test]
fn a_text_with_too_many_readings_ends_in_time() {
    let text = "A<".repeat(MOST_BYTES / 2);
    let folder = project(&[("A.java", &text), ("B.java", "class B {}\n")]);
    let options = ScanOptions {
        threads: 1,
        ..ScanOptions::default()
    };
    let start = Instant::now();
    let result = scan(folder.path(), &options).unwrap();
    println!("{:?} {:?}", start.elapsed(), result.files[0].reason);
    assert!(start.elapsed() < Duration::from_secs(20));
    assert_eq!(result.files[0].status, FileStatus::Failed);
    assert_eq!(result.files[1].status, FileStatus::Analyzed);
}

fn read_slowly(path: &str, source: &str) -> ScannedFile {
    let folder = project(&[(path, source)]);
    let options = ScanOptions {
        parse_timeout_ms: 30_000,
        ..ScanOptions::default()
    };
    scan(folder.path(), &options).unwrap().files.remove(0)
}

fn blocks(depth: usize) -> String {
    let heads: String = (0..depth)
        .map(|level| format!("{}if a:\n", " ".repeat(level)))
        .collect();
    format!("{heads}{}used = 'b'\n", " ".repeat(depth))
}

fn heredoc(word: &str) -> String {
    format!("a = <<{word}\ntext\n{word}\nused = 1\n")
}

/// The largest state that fits is read. The next one is reported, and never
/// taken for a file that was read whole.
#[test]
fn a_state_that_cannot_be_saved_is_reported() {
    for (path, source, fits) in [
        ("a.rb", heredoc(&"A".repeat(255)), true),
        ("a.rb", heredoc(&"A".repeat(256)), false),
        (
            "a.rb",
            "a = <<\"GRÖSSE\"\ntext\nGRÖSSE\nused = 1\n".to_owned(),
            false,
        ),
        (
            "a.rb",
            format!("used({}1)\n{}", "<<A, ".repeat(300), "A\n".repeat(300)),
            false,
        ),
        (
            "a.rb",
            format!("used = %w({}{})\n", "( ".repeat(300), " )".repeat(300)),
            false,
        ),
        (
            "a.rb",
            format!("used = {}1{}\n", "\"#{".repeat(250), "}\"".repeat(250)),
            false,
        ),
        // Two bytes for each block, and three for the text and the numbers.
        ("a.py", blocks(510), true),
        ("a.py", blocks(511), false),
        (
            "a.py",
            format!("if a:\n{}used = 1\n", " ".repeat(65_535)),
            true,
        ),
        (
            "a.py",
            format!("if a:\n{}used = 1\n", " ".repeat(65_540)),
            false,
        ),
    ] {
        let file = read_slowly(path, &source);
        let reason = file.reason.clone().unwrap_or_default();
        let start: String = source.chars().take(60).collect();
        if fits {
            assert_eq!(file.status, FileStatus::Analyzed, "{start:?}: {reason}");
        } else {
            assert_eq!(file.status, FileStatus::Failed, "{start:?}");
            assert!(reason.starts_with("E_PARSE_STATE"), "{start:?}: {reason}");
            assert!(file.words.may_hold("used"), "{start:?}");
        }
    }
    // What one file did says nothing about the next one in the same thread.
    let folder = project(&[("a.rb", &heredoc(&"A".repeat(300))), ("b.rb", "a = 1\n")]);
    let options = ScanOptions {
        threads: 1,
        ..ScanOptions::default()
    };
    let result = scan(folder.path(), &options).unwrap();
    assert_eq!(result.files[0].status, FileStatus::Failed);
    assert_eq!(result.files[1].status, FileStatus::Analyzed);
}
