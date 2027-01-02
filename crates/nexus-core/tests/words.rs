//! A file that was not read whole must never deny the use of a name.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::process::Command;

use common::*;
use nexus_core::{FileFacts, FileStatus, ScanOptions, ScanResult, Words, scan};

/// Scans with a limit for the size. With 0 every file is too large.
fn scan_up_to(root: &Path, max_source_bytes: u64) -> ScanResult {
    let options = ScanOptions {
        max_source_bytes,
        parse_timeout_ms: 30_000,
        ..ScanOptions::default()
    };
    scan(root, &options).unwrap()
}

fn words_of(path: &str, bytes: &[u8]) -> Words {
    let folder = project(&[]);
    put(folder.path(), path, bytes);
    let file = scan_up_to(folder.path(), 0).files.remove(0);
    assert_eq!(file.status, FileStatus::Oversized);
    file.words
}

#[test]
fn a_use_in_another_spelling_is_not_denied() {
    let wide = |text: &str, big: bool| -> Vec<u8> {
        text.encode_utf16()
            .flat_map(|one| {
                if big {
                    one.to_be_bytes()
                } else {
                    one.to_le_bytes()
                }
            })
            .collect()
    };
    let mixed = [b"let a = 1;\n".to_vec(), wide("users();\n", false)].concat();
    let cases: Vec<(&str, Vec<u8>, &str)> = [
        // Escapes.
        ("a.js", r"\u0073ecret();", "secret"),
        ("a.js", r"s\u{65}cret();", "secret"),
        ("a.js", r"a['\x66oo']();", "foo"),
        ("a.js", r"a('SELECT *\nFROM\nusers');", "users"),
        ("a.js", r#"a("b(\"\\nusers\")");"#, "users"),
        ("a.js", r"a(/\bsecret\b/);", "secret"),
        ("A.java", r"class A { int a = \uu0066oo(); }", "foo"),
        ("a.c", r#"char *a = "\146oo";"#, "foo"),
        ("a.c", "void a() { fo\\\no(); }", "foo"),
        ("a.c", r#"char *a = "gr\xc3\xb6\xc3\x9fe";"#, "größe"),
        (
            "a.py",
            r"a = '\N{LATIN SMALL LETTER O WITH DIAERESIS}'",
            "ö",
        ),
        // A name written with an escape where it is declared.
        ("a.js", "a.foo();", r"\u0066oo"),
        // Signs that belong to the name in one place only.
        ("a.svelte", "<p>{$count}</p>", "count"),
        ("a.sh", "echo \"$count\"", "count"),
        ("a.js", "count();", "$count"),
        ("a.rs", "fn a() { async(); }", "r#async"),
        ("a.vue", "<my-button @my-event=\"a\"/>", "MyButton"),
        ("a.vue", "<my-button @my-event=\"a\"/>", "myEvent"),
        ("a.kt", "val a = b.name", "getName"),
        ("a.kt", "b.url = a; b.open", "setURL"),
        ("a.kt", "b.getName()", "name"),
        ("a.nim", "user_name()", "userName"),
        ("a.sh", "us\"er\"s", "users"),
        ("a.sh", "us\\ers", "users"),
        ("a.ps1", "Sql \"a`nusers\"", "users"),
        ("a.bat", "call us^ers", "users"),
        ("a.html", "<user-name></user-name>", "userName"),
        // Names of settings, which code writes another way.
        ("a.yaml", "pool:\n  max-pool-size: 5", "maxPoolSize"),
        ("a.properties", "pool.max-pool-size=5", "setMaxPoolSize"),
        ("a.toml", "dry-run = true", "dry_run"),
        ("a.json", "{\"dry-run\": true}", "dryRun"),
        ("a.sh", "tool --dry-run", "dryRun"),
        ("Makefile", "all:\n\ttool --dry-run", "dry_run"),
        // Quotes inside of a word.
        ("a.sh", "us$'er's", "users"),
        ("a.sh", "us$\"er\"s", "users"),
        ("a.sh", r"us$'\x65r's", "users"),
        ("a.ps1", "us\u{201C}er\u{201D}s", "users"),
        ("a.ps1", "us\u{2018}er\u{2019}s", "users"),
        // Escapes that few languages have.
        ("a.c", "#define A us%:%:ers", "users"),
        ("a.c", "#define A us??=??=ers", "users"),
        ("a.c", "void a() { us\\ \ners(); }", "users"),
        ("a.c", "void a() { us\\ \t\r\ners(); }", "users"),
        ("a.cs", "sa\u{2066}ve();", "save"),
        ("a.cs", "sa\u{206A}ve();", "save"),
        ("a.lua", "_G[\"us\\z  \n ers\"]()", "users"),
        ("a.hs", "call \"us\\&ers\"", "users"),
        ("a.hs", "call \"us\\\n   \\ers\"", "users"),
        // The last part of a name, for a member of a value.
        ("a.html", "<a onclick=\"b.save()\">", "save"),
        // Names that a use does not write.
        ("a.js", "import a from './a'; a();", "default"),
        ("a.js", "new A();", "constructor"),
        ("a.js", "new A();", "A.constructor"),
        ("a.rb", "A.new", "initialize"),
        ("a.py", "a._A__secret", "__secret"),
        ("a.cpp", "auto a = b + c;", "operator+"),
        ("a.cpp", "void a(A *b) { delete b; }", "~A"),
        ("a.js", "a();", "<anon#1>"),
        // Capital and small letters.
        ("a.php", "USERS();", "users"),
        ("a.js", "a('SELECT * FROM USERS');", "users"),
        ("a.sql", "SELECT * FROM ΟΔΟΣ;", "οδος"),
        ("a.sql", "SELECT * FROM GRÖSSE;", "grösse"),
        // One letter in two forms.
        ("a.js", "a.caf\u{E9}();", "cafe\u{301}"),
        ("a.js", "a.cafe\u{301}();", "caf\u{E9}"),
        ("a.py", "\u{FF46}\u{FF49}le()", "file"),
        ("a.py", "\u{FB01}le()", "file"),
        // Names without a word, and plain numbers.
        ("a.rb", "a <=> b", "<=>"),
        ("a.js", "a[404]();", "404"),
        ("a.js", "$('a');", "$"),
        ("a.js", "a();", ""),
    ]
    .map(|(path, text, name)| (path, text.as_bytes().to_vec(), name))
    .into_iter()
    .chain([
        ("a.js", wide("users();", false), "users"),
        ("a.js", wide("users();", true), "users"),
        ("a.js", mixed, "users"),
        // Shift JIS: the second byte of the character is the letter e.
        ("a.rb", b"a '\x83\x65users'".to_vec(), "users"),
        ("a.rb", b"a '\x83\x65users'".to_vec(), "\u{30C6}users"),
    ])
    .collect();
    let denied: Vec<String> = cases
        .iter()
        .filter(|(path, text, name)| !words_of(path, text).may_hold(name))
        .map(|(path, text, name)| format!("{path}: {name} in {}", String::from_utf8_lossy(text)))
        .collect();
    assert!(denied.is_empty(), "{}", denied.join("\n"));
}

#[test]
fn a_name_that_is_not_there_is_denied() {
    for (path, text) in [
        (
            "a.js",
            "a('\\n\\xa0\\u001b[1m\\0', $b, c-d); // ─── größe & more",
        ),
        ("a.py", "a = '\\t' # naïve → fine"),
        ("a.sql", "SELECT 1 FROM users WHERE a & b;"),
        (
            "a.c",
            "#define A(x) a(x); \\\n  b(x)\nchar *c = \"\\033[0m\";",
        ),
        ("a.vue", "<my-button>&nbsp;&#39;%20 100% \\201C</my-button>"),
        ("a.html", "<p>{{ a }}</p>"),
        (
            "a.md",
            "# A title\n\nSee [b](c%20d) \u{1F469}\u{200D}\u{1F4BB}.",
        ),
        ("a.json", r#"{"a": "\n\u00e9", "b": [1, 2.5e3]}"#),
        ("a.yaml", "a: b\n"),
        ("a.ps1", "Write-Host \"a`nb\""),
        ("a.sh", "echo 'a'\"$b\" $'c' \\\n  -c --no-such"),
        ("a.lua", "a = 'b \\z  c' .. \"\\n\""),
        ("a.hs", "a = \"b\\&c\" -- \\x -> y"),
        ("a.c", "a = b; \\ \n + c; %: define"),
        ("Makefile", "all: a b\n\tc -d"),
        ("a.bat", "echo a ^& b"),
    ] {
        let words = words_of(path, text.as_bytes());
        for name in ["absent", "#absent", "a.absent", "getAbsent", "is_absent"] {
            assert!(!words.may_hold(name), "{path}: {name} in {words:?}");
        }
    }
}

#[test]
fn a_text_that_could_write_any_name_denies_none() {
    for (path, text) in [
        ("a.rb", r#"a "\u{61 62}""#),
        ("a.c", "#define A(x) x##_open()"),
        ("a.c", r#"char *a = "\x0061bc";"#),
        ("a.lua", r#"a = "\117sers""#),
        ("a.js", r#"a = "\141bc""#),
        ("a.sql", r#"SELECT * FROM U&"\0061bc""#),
        ("a.rs", "paste! { fn [<get_ $a>]() {} "),
        ("a.html", "<a onclick='s&#97;ve()'>"),
        ("a.html", "<a onclick='s&#x61ve()'>"),
        ("a.html", "<a href='javascript:s%61ve()'>"),
        ("a.css", ".\\73 ave {}"),
        ("a.py", "a.x\u{2C7C}()"),
        ("a.py", "a\u{FF3F}b()"),
        ("a.cs", "sa\u{AD}ve();"),
        ("a.js", "sa\\\nve"),
        ("a.js", "a('\u{1B}$B');"),
    ] {
        assert_eq!(
            words_of(path, text.as_bytes()),
            Words::Unknown,
            "{path}: {text}"
        );
    }
    for bytes in [&b"int gr\xF6\xDFe;"[..], b"a\0b\0c\0"] {
        assert_eq!(words_of("a.c", bytes), Words::Unknown);
    }
}

#[test]
fn a_type_in_a_language_that_records_none_is_not_denied() {
    for (path, text) in [
        ("a.c", "void f(struct Order *a) {}"),
        ("a.cpp", "void f(Order a) {}"),
    ] {
        let file = read(path, text);
        assert_eq!(file.status, FileStatus::Analyzed);
        assert!(file.words.may_hold("Order") && !file.words.may_hold("Absent"));
    }
    assert_eq!(read("a.ts", "let a: Order;").words, Words::Complete);
}

#[test]
fn pages_and_settings_keep_their_words() {
    for (path, text, role) in [
        ("a.html", "<button onclick=\"save()\">", "Executable"),
        ("a.hbs", "{{save}}", "Executable"),
        ("a.erb", "<%= save %>", "Executable"),
        ("a.xml", "<a onClick=\"save\"/>", "Data"),
        ("a.svg", "<svg><SCRIPT>save()</SCRIPT></svg>", "Asset"),
        ("a.yaml", "run: save", "Configuration"),
        ("a.json", "{\"handler\": \"src/a.save\"}", "Data"),
        ("a.md", "Call `save` first.", "Documentation"),
        ("Makefile", "all: save", "Unknown"),
    ] {
        let file = read(path, text);
        assert_eq!(format!("{:?}", file.capabilities.role), role, "{path}");
        assert!(
            file.words.may_hold("save") && !file.words.may_hold("absent"),
            "{path}"
        );
    }
    for (path, text) in [("a.csv", "save,1"), ("pnpm-lock.yaml", "save: 1")] {
        assert_eq!(read(path, text).words, Words::Complete, "{path}");
    }
}

#[test]
fn zero_bytes_do_not_count_as_read() {
    let wide: Vec<u8> = "SELECT * FROM users;"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    for path in ["a.sql", "a.ts", "a.py", "a.rb", "a.go", "a.c", "a.svelte"] {
        let folder = project(&[]);
        put(folder.path(), path, &wide);
        let file = scan_up_to(folder.path(), 1_000).files.remove(0);
        assert_ne!(file.status, FileStatus::Analyzed, "{path}");
        assert!(file.words.may_hold("users"), "{path}: {:?}", file.words);
    }
    // One zero byte between other signs is part of real sources.
    let file = read("a.mjs", "export const key = (a, b) => [a, '\0', b];\n");
    assert!(file.facts.is_some());
}

/// Every name that the reader gives to a symbol or a use.
fn names_of(facts: &FileFacts) -> BTreeSet<String> {
    let mut ids = Vec::new();
    for one in &facts.symbols {
        ids.push(one.name);
        ids.extend(one.owner_type);
    }
    for one in &facts.imports {
        ids.push(one.source);
        ids.extend(one.imported);
        ids.extend(one.local);
    }
    for one in &facts.exports {
        ids.push(one.name);
        ids.extend(one.local);
        ids.extend(one.source);
    }
    for one in &facts.heritage {
        ids.extend([one.child, one.parent]);
    }
    for one in &facts.calls {
        ids.push(one.name);
        ids.extend(one.receiver.and_then(|one| one.path));
    }
    for one in &facts.accesses {
        ids.push(one.name);
        ids.extend(one.receiver.and_then(|one| one.path));
    }
    ids.extend(facts.type_uses.iter().map(|one| one.name));
    let mut names: BTreeSet<String> = ids
        .into_iter()
        .map(|id| facts.name(id).to_owned())
        .collect();
    names.extend((0..facts.symbols.len()).map(|at| facts.qualified_name(at as u32)));
    for one in facts.sql.iter().flat_map(|sql| &sql.objects) {
        names.insert(one.name.clone());
        names.extend(one.columns.iter().cloned());
        names.extend(one.table.clone());
    }
    names
}

/// Files of this repository: all of the rare languages, and a part of the
/// common ones. Files of other languages stand here.
fn real_files() -> Vec<(String, Vec<u8>)> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let list = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["ls-files", "-z"])
        .output()
        .unwrap();
    assert!(list.status.success());
    let list = String::from_utf8(list.stdout).unwrap();
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    let mut files: Vec<(String, Vec<u8>)> = vec![
        (
            "a.rb".to_owned(),
            b"class Shop < Base\n  attr_accessor :name, :Open\n  def initialize(name); @name = name; end\n  def valid?; save! && self.name = 'a'; end\n  def [](key) = @all[key]\n  def <=>(other) = name <=> other.name\n  def self.open(*all, &block) = new(*all).tap(&:save!)\nend\n".to_vec(),
        ),
        (
            "a.cpp".to_owned(),
            b"namespace a::b { template <class T> class Shop : public Base<T> { public: Shop(); ~Shop(); bool operator==(const Shop &o) const; operator bool(); void open(unsigned  int a, const std::vector<T> &b); int x; }; }\ntemplate <class T> void a::b::Shop<T>::open(unsigned int a, const std::vector<T> &b) { this->x = b.size() + a; }\n".to_vec(),
        ),
    ];
    for path in list.split('\0') {
        let ending = path.rsplit('.').next().unwrap_or("");
        let step = match ending {
            "ts" | "tsx" | "js" | "mjs" | "cjs" => 12,
            "sql" | "rs" => 4,
            "py" | "go" | "java" | "rb" | "c" | "h" | "cpp" => 1,
            _ => continue,
        };
        let is_source = path.starts_with("packages/nexus/src/") && !path.contains("__tests__");
        let count = counts.entry(ending).or_default();
        *count += 1;
        if !count.is_multiple_of(step) || is_source {
            continue;
        }
        // A link may lead to a folder. Large files only take time.
        let bytes = fs::read(root.join(path)).unwrap_or_default();
        if (1..400_000).contains(&bytes.len()) {
            let name = path.rsplit('/').next().unwrap();
            files.push((format!("f{}/{name}", files.len()), bytes));
        }
    }
    files
}

#[test]
fn no_name_of_a_real_file_is_denied() {
    let whole = project(&[]);
    let broken = project(&[]);
    let files = real_files();
    for (path, bytes) in &files {
        put(whole.path(), path, bytes);
        let end: &[u8] = if path.ends_with(".sql") {
            b"\n;EXECUTE fourth;\n"
        } else {
            b"\n)]}) = ;\n"
        };
        put(broken.path(), path, &[bytes.as_slice(), end].concat());
    }
    let facts = scan_up_to(whole.path(), 1_000_000);
    let mut asked: BTreeMap<(String, &str), usize> = BTreeMap::new();
    let mut denied = Vec::new();
    for (way, result) in [
        ("large", scan_up_to(whole.path(), 0)),
        ("broken", scan_up_to(broken.path(), 1_000_000)),
    ] {
        let words: BTreeMap<&str, &Words> = result
            .files
            .iter()
            .filter(|file| file.status != FileStatus::Analyzed)
            .map(|file| (file.path.as_str(), &file.words))
            .collect();
        for file in &facts.files {
            let (Some(facts), Some(words)) = (&file.facts, words.get(file.path.as_str())) else {
                continue;
            };
            let language = file.language.clone().unwrap_or_default();
            let count = asked.entry((language, way)).or_default();
            for name in names_of(facts) {
                *count += 1;
                if !words.may_hold(&name) {
                    denied.push(format!("{way} {}: {name:?}", file.path));
                }
            }
        }
    }
    println!("{} files, names asked: {asked:#?}", files.len());
    for language in [
        "typescript",
        "javascript",
        "python",
        "go",
        "rust",
        "java",
        "c",
        "cpp",
        "ruby",
        "sql",
    ] {
        for way in ["large", "broken"] {
            let count = asked.get(&(language.to_owned(), way)).copied();
            assert!(count.unwrap_or(0) > 3, "{language} {way}: {count:?}");
        }
    }
    let some: Vec<&String> = denied.iter().take(40).collect();
    assert!(denied.is_empty(), "{} denied: {some:#?}", denied.len());
}

#[test]
fn no_random_name_is_denied_where_it_stands() {
    const SIGNS: &[&str] = &[
        "a", "b", "N", "u", "x", "get", "Is", "A", "Z", "_", "$", "7", "0", "-", "?", "!", "#",
        "@", ".", ":", " ", "'", "ö", "ß", "İ", "Σ", "資", "\u{301}", "\u{94D}", "ﬁ", "ｆ", "\\",
        "%", "~", "\u{200D}",
    ];
    let mut state = 0x1682_8003_u64;
    let mut below = |limit: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % limit as u64) as usize
    };
    let names: Vec<String> = (0..3_000)
        .map(|_| (0..=below(7)).map(|_| SIGNS[below(SIGNS.len())]).collect())
        .collect();
    let paths = [
        "a.ts", "a.py", "a.go", "a.rs", "A.java", "a.c", "a.cpp", "a.rb", "a.sql", "a.vue",
    ];
    let folder = project(&[]);
    for (at, name) in names.iter().enumerate() {
        let path = format!("f{at}/{}", paths[at % paths.len()]);
        put(folder.path(), &path, format!("({name});").as_bytes());
    }
    let result = scan_up_to(folder.path(), 0);
    assert_eq!(result.files.len(), names.len());
    for file in &result.files {
        let at: usize = file.path[1..].split('/').next().unwrap().parse().unwrap();
        assert!(
            file.words.may_hold(&names[at]),
            "{}: {:?} in {:?}",
            file.path,
            names[at],
            file.words
        );
    }
}
