//! What kind of evidence a file is: code, data, text, picture.
//!
//! A file without a reader still has a role, and the role needs a reason. Only
//! what was really checked is listed as completed.

use serde::{Deserialize, Serialize};

use crate::languages::ending;

/// Role of a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Role {
    /// Code.
    Executable,
    /// SQL.
    Sql,
    /// Text for people.
    Documentation,
    /// Settings.
    Configuration,
    /// Description of data.
    Schema,
    /// Data made by a program: lock files, snapshots.
    GeneratedData,
    /// Other data.
    Data,
    /// Picture and the like.
    Asset,
    /// No rule knows it.
    Unknown,
}

/// What a role rests on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Basis {
    /// The path alone.
    Path,
    /// The content alone.
    Content,
    /// Both.
    PathAndContent,
}

/// How a role was found.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Classification {
    /// Basis.
    pub basis: Basis,
    /// Reason, for people.
    pub reason: String,
}

/// A check that a file can ask for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Capability {
    /// The file was read and has a hash.
    FileEvidence,
    /// Symbols.
    Declarations,
    /// Imports.
    Imports,
    /// Calls.
    CallReferences,
    /// Accesses.
    AccessReferences,
    /// Parents of types.
    TypeHeritage,
    /// Uses of types. Asked of all code, and not completed for a language whose
    /// reader records none: there a type without uses may still be used.
    TypeReferences,
    /// Tables, views and indexes.
    SqlSchemaObjects,
    /// Statements that change a schema.
    SqlMigrations,
    /// Triggers.
    SqlTriggers,
    /// Constraints.
    SqlConstraints,
    /// The text is valid.
    DocumentaryEvidence,
    /// The data is well formed.
    DataEvidence,
    /// The settings are well formed.
    ConfigurationEvidence,
    /// The schema is well formed.
    SchemaEvidence,
    /// The picture is whole.
    ResourceEvidence,
}

/// What was asked of a file and what was done.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    /// Role.
    pub role: Role,
    /// How the role was found.
    pub classification: Classification,
    /// Asked for.
    pub requested: Vec<Capability>,
    /// Done.
    pub completed: Vec<Capability>,
    /// What the answer cannot say.
    pub limitations: Vec<String>,
}

/// Result for a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileStatus {
    /// Everything that was asked for is done.
    Analyzed,
    /// Not part of the project.
    Excluded,
    /// No reader, or read only in part.
    Unsupported,
    /// Larger than the limit.
    Oversized,
    /// Could not be read, or is broken.
    Failed,
}

/// Role, status and reason of one file.
pub(crate) struct Assessment {
    pub(crate) status: FileStatus,
    pub(crate) reason: Option<String>,
    pub(crate) capabilities: Capabilities,
}

const CODE: &[Capability] = &[
    Capability::FileEvidence,
    Capability::Declarations,
    Capability::Imports,
    Capability::CallReferences,
    Capability::AccessReferences,
    Capability::TypeHeritage,
    Capability::TypeReferences,
];

/// Languages whose reader records no uses of types.
const WITHOUT_TYPE_USES: &[&str] = &["c", "cpp", "ruby"];

const SQL: &[Capability] = &[
    Capability::FileEvidence,
    Capability::SqlSchemaObjects,
    Capability::SqlMigrations,
    Capability::SqlTriggers,
    Capability::SqlConstraints,
];

/// Endings of code that has no reader.
const OTHER_CODE: &[&str] = &[
    "svelte", "vue", "astro", "mdx", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "php",
    "swift", "kt", "kts", "scala", "cs", "fs", "lua", "pl", "pm", "r", "dart", "ex", "exs", "erl",
    "hs", "clj", "zig", "nim", "m", "mm", "hxx", "groovy", "gradle", "ml", "jl",
];

/// Endings of pages and templates. All of them can hold code, and there are more
/// ways to do so than a search for `<script` finds.
const PAGES: &[&str] = &[
    "html",
    "htm",
    "xhtml",
    "hbs",
    "handlebars",
    "mustache",
    "ejs",
    "erb",
    "haml",
    "pug",
    "jade",
    "slim",
    "jinja",
    "jinja2",
    "j2",
    "njk",
    "liquid",
    "twig",
    "tmpl",
    "gotmpl",
    "gohtml",
    "tpl",
    "templ",
    "jsp",
    "jspx",
    "cshtml",
    "razor",
    "phtml",
    "ftl",
    "vm",
    "marko",
    "eex",
    "heex",
    "leex",
];

/// Says whether an ending is one of a page or template.
pub(crate) fn is_page(ending: &str) -> bool {
    PAGES.contains(&ending)
}

/// Says whether a file is no place for names of code: pictures, tables of
/// values, and what programs write for themselves. Prose, settings and markup can
/// name code, so their words are kept, and `role` says what a word in them means.
pub(crate) fn holds_no_names(path: &str, role: Role) -> bool {
    match role {
        Role::GeneratedData => true,
        Role::Asset => !matches!(ending(path).as_str(), "svg" | "css"),
        Role::Data => matches!(ending(path).as_str(), "csv" | "tsv" | "jsonl"),
        _ => false,
    }
}

/// Lock files whose format is not checked here.
const LOCK_FILES: &[&str] = &[
    "pnpm-lock.yaml",
    "yarn.lock",
    "cargo.lock",
    "go.sum",
    "poetry.lock",
    "uv.lock",
    "gemfile.lock",
    "composer.lock",
    "bun.lock",
    "flake.lock",
];

fn assessment(
    role: Role,
    basis: Basis,
    why: &str,
    status: FileStatus,
    reason: Option<String>,
    requested: &[Capability],
    completed: &[Capability],
) -> Assessment {
    let limitations = reason.iter().cloned().collect();
    Assessment {
        status,
        reason,
        capabilities: Capabilities {
            role,
            classification: Classification {
                basis,
                reason: why.to_owned(),
            },
            requested: requested.to_vec(),
            completed: completed.to_vec(),
            limitations,
        },
    }
}

/// What the reader of a language does not see.
fn gaps_of(language: &str) -> &'static [&'static str] {
    match language {
        "typescript" | "javascript" => &["Uses of types in comments are not read"],
        "python" => &[
            "Uses of types in comments, in calls such as cast() and in texts outside of \
             annotations, such as Union['Order', int], are not read as types",
        ],
        "go" => &[
            "Names of imported packages are guessed from their paths, which the import says",
            "Uses of types are read from code only, not from comments or tags",
            "Keys in a value whose type is not declared in the same file are bound like uses, and \
             marked, since they may be fields",
        ],
        "rust" => &["Uses of types inside of macros and of cfg_attr are not read"],
        "java" => &["Uses of types in comments are not read"],
        other if WITHOUT_TYPE_USES.contains(&other) => {
            &["Uses of types are not read as references"]
        }
        _ => &[],
    }
}

/// A file whose reading did not work out, by its language.
pub(crate) fn failed(language: &str, reason: String) -> Assessment {
    if language == "sql" {
        sql_with(FileStatus::Failed, Some(reason))
    } else {
        code(language, FileStatus::Failed, Some(reason))
    }
}

/// Code that has a reader. `problem` says why it was not read whole.
pub(crate) fn code(language: &str, status: FileStatus, problem: Option<String>) -> Assessment {
    let mut done = CODE.to_vec();
    if status != FileStatus::Analyzed {
        done.truncate(1);
    } else if WITHOUT_TYPE_USES.contains(&language) {
        done.retain(|one| *one != Capability::TypeReferences);
    }
    let why = "The language has a reader";
    let mut code = assessment(
        Role::Executable,
        Basis::PathAndContent,
        why,
        status,
        problem,
        CODE,
        &done,
    );
    let gaps = ["Callers that only exist at runtime, such as reflection, cannot be seen"];
    let gaps = gaps.iter().chain(gaps_of(language));
    code.capabilities
        .limitations
        .extend(gaps.map(|gap| (*gap).to_owned()));
    code
}

/// SQL. `problems` says why it was not read whole.
pub(crate) fn sql(problems: &[String]) -> Assessment {
    let problem =
        (!problems.is_empty()).then(|| format!("Partial SQL extraction: {}", problems.join("; ")));
    let status = if problem.is_some() {
        FileStatus::Unsupported
    } else {
        FileStatus::Analyzed
    };
    sql_with(status, problem)
}

fn sql_with(status: FileStatus, problem: Option<String>) -> Assessment {
    let done = if status == FileStatus::Analyzed {
        SQL
    } else {
        &SQL[..1]
    };
    let why = "The ending names SQL";
    let mut sql = assessment(
        Role::Sql,
        Basis::PathAndContent,
        why,
        status,
        problem,
        SQL,
        done,
    );
    sql.capabilities.limitations.extend([
        "Literal SQL table references inside executable sources are not read".to_owned(),
        "Dynamic SQL stays unresolved".to_owned(),
        "Columns of a table that is made from a query are not listed".to_owned(),
    ]);
    sql
}

/// A file that was not read, with what its path says.
pub(crate) fn unread(path: &str, status: FileStatus, reason: String) -> Assessment {
    let role = role_of_path(path);
    // It asks for what it would ask for if it could be read.
    let mut asked = match role {
        Role::Executable | Role::Unknown => CODE.to_vec(),
        Role::Sql => SQL.to_vec(),
        _ => vec![Capability::FileEvidence],
    };
    asked.extend(check_of(role));
    assessment(
        role,
        Basis::Path,
        "Only the path is known",
        status,
        Some(reason),
        &asked,
        &[],
    )
}

/// A file whose text cannot be decoded.
pub(crate) fn undecodable(path: &str, reason: String) -> Assessment {
    let role = role_of_path(path);
    let asked = if role == Role::Sql { SQL } else { CODE };
    let why = "The name says what the file is";
    assessment(
        role,
        Basis::Path,
        why,
        FileStatus::Failed,
        Some(reason),
        asked,
        &[],
    )
}

fn role_of_path(path: &str) -> Role {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    if LOCK_FILES.contains(&name.as_str()) || name == "package-lock.json" {
        return Role::GeneratedData;
    }
    match ending(path).as_str() {
        "sql" => Role::Sql,
        "md" | "markdown" | "txt" | "rst" | "adoc" => Role::Documentation,
        "yaml" | "yml" | "toml" | "ini" | "cfg" | "properties" => Role::Configuration,
        "json" | "jsonc" | "jsonl" | "csv" | "tsv" | "xml" => Role::Data,
        "proto" | "graphql" | "gql" | "xsd" => Role::Schema,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "ico" | "svg" | "css" => Role::Asset,
        other if OTHER_CODE.contains(&other) || PAGES.contains(&other) => Role::Executable,
        _ if crate::languages::language_of_path(path)
            .is_some_and(|language| crate::languages::reader(language, path).is_some()) =>
        {
            Role::Executable
        }
        _ => Role::Unknown,
    }
}

/// Assesses a file that has no reader.
pub(crate) fn other(path: &str, bytes: &[u8]) -> Assessment {
    let end = ending(path);
    if bytes.starts_with(b"#!") || OTHER_CODE.contains(&end.as_str()) {
        let (basis, why) = if bytes.starts_with(b"#!") {
            (Basis::Content, "The first line names an interpreter")
        } else {
            (Basis::Path, "The ending names a programming language")
        };
        return no_reader(
            Role::Executable,
            basis,
            why,
            "No extractor for this language",
        );
    }
    if PAGES.contains(&end.as_str()) {
        return no_reader(
            Role::Executable,
            Basis::Path,
            "Pages and templates can hold code",
            "No extractor for pages and templates",
        );
    }
    if matches!(
        end.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "ico"
    ) {
        return picture(&end, bytes);
    }
    let role = role_of_path(path);
    let text = match std::str::from_utf8(bytes) {
        Ok(text) if !text.contains('\0') => text,
        Ok(_) | Err(_) if role == Role::Unknown => return unclassified(),
        Ok(_) => return not_text(role, "The content has zero bytes and is no text".to_owned()),
        Err(error) => {
            let at = error.valid_up_to();
            return not_text(
                role,
                format!("The encoded data is not valid UTF-8 at byte {at}"),
            );
        }
    };
    match end.as_str() {
        "json" | "jsonc" => json(path, text),
        "snap" => snapshot(text),
        "svg" if text.contains("<svg") => {
            checked(Role::Asset, Basis::PathAndContent, "A drawing in text form")
        }
        "svg" => unclassified(),
        _ if role == Role::Unknown => unclassified(),
        _ => checked(role, Basis::Path, "The name says what the file is"),
    }
}

/// The check of its own that a role has, if this module can do it.
fn check_of(role: Role) -> Option<Capability> {
    match role {
        Role::Documentation => Some(Capability::DocumentaryEvidence),
        Role::Configuration => Some(Capability::ConfigurationEvidence),
        Role::Schema => Some(Capability::SchemaEvidence),
        Role::Data | Role::GeneratedData => Some(Capability::DataEvidence),
        Role::Asset => Some(Capability::ResourceEvidence),
        Role::Executable | Role::Sql | Role::Unknown => None,
    }
}

/// A file that needs no more than what was done. A role that rests on the path
/// alone asks only for the identity of the file, except plain text.
fn checked(role: Role, basis: Basis, why: &str) -> Assessment {
    let mut done = vec![Capability::FileEvidence];
    if basis == Basis::PathAndContent || role == Role::Documentation {
        done.extend(check_of(role));
    }
    assessment(role, basis, why, FileStatus::Analyzed, None, &done, &done)
}

fn malformed(role: Role, why: &str, reason: String) -> Assessment {
    let mut asked = vec![Capability::FileEvidence];
    asked.extend(check_of(role));
    let status = FileStatus::Failed;
    assessment(
        role,
        Basis::PathAndContent,
        why,
        status,
        Some(reason),
        &asked,
        &asked[..1],
    )
}

fn not_text(role: Role, reason: String) -> Assessment {
    let mut asked = vec![Capability::FileEvidence];
    asked.extend(check_of(role));
    let why = "The name says what the file is";
    assessment(
        role,
        Basis::Path,
        why,
        FileStatus::Failed,
        Some(reason),
        &asked,
        &[],
    )
}

fn no_reader(role: Role, basis: Basis, why: &str, reason: &str) -> Assessment {
    let status = FileStatus::Unsupported;
    assessment(
        role,
        basis,
        why,
        status,
        Some(reason.to_owned()),
        CODE,
        &CODE[..1],
    )
}

fn unclassified() -> Assessment {
    no_reader(
        Role::Unknown,
        Basis::PathAndContent,
        "No rule knows this name and content",
        "The content is unclassified and may hold code",
    )
}

// ---- JSON -----------------------------------------------------------------

fn json(path: &str, text: &str) -> Assessment {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    let is_compiler_config = name.starts_with("tsconfig") || name.starts_with("jsconfig");
    if is_compiler_config {
        let why = "Settings of the TypeScript compiler";
        return match serde_json::from_str::<serde_json::Value>(&without_comments(text)) {
            Ok(serde_json::Value::Object(_)) => {
                checked(Role::Configuration, Basis::PathAndContent, why)
            }
            Ok(_) => malformed(
                Role::Configuration,
                why,
                "The JSON is not an object".to_owned(),
            ),
            Err(error) => malformed(Role::Configuration, why, format!("Invalid JSON: {error}")),
        };
    }
    let text = text.trim_start_matches('\u{FEFF}');
    let value = match serde_json::from_str::<serde_json::Value>(text) {
        Ok(value) => value,
        // The parser stops at a depth, and so nothing of the value is known.
        Err(error) if error.to_string().contains("recursion limit") && is_deep_json(text) => {
            let why = "Well-formed JSON that is nested very deep";
            return checked(Role::Data, Basis::PathAndContent, why);
        }
        Err(error) => {
            return malformed(
                Role::Data,
                "The ending names JSON",
                format!("Invalid JSON: {error}"),
            );
        }
    };
    let has = |key: &str| value.get(key).is_some();
    let describes_data = value
        .get("$schema")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|url| url.contains("json-schema.org"));
    let (role, why) = if name == "package-lock.json" && has("lockfileVersion") {
        (Role::GeneratedData, "A lock file of npm")
    } else if name == "package.json" && value.is_object() {
        (Role::Configuration, "The manifest of a package")
    } else if describes_data {
        (Role::Schema, "The content names the JSON Schema standard")
    } else {
        (Role::Data, "Well-formed JSON without another known meaning")
    };
    checked(role, Basis::PathAndContent, why)
}

/// What may come next in JSON.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Next {
    Value,
    ValueOrEnd,
    Key,
    KeyOrEnd,
    Colon,
    CommaOrEnd,
}

/// Checks JSON with a loop, so that no nesting can overflow the stack.
fn is_deep_json(text: &str) -> bool {
    // True for an object, false for a list.
    let mut open: Vec<bool> = Vec::new();
    let mut next = Next::Value;
    let mut rest = text;
    loop {
        rest = rest.trim_start_matches([' ', '\t', '\r', '\n']);
        let Some(sign) = rest.chars().next() else {
            return next == Next::CommaOrEnd && open.is_empty();
        };
        let length = match (next, sign) {
            (Next::Value | Next::ValueOrEnd, '[') => {
                open.push(false);
                next = Next::ValueOrEnd;
                1
            }
            (Next::Value | Next::ValueOrEnd, '{') => {
                open.push(true);
                next = Next::KeyOrEnd;
                1
            }
            (Next::ValueOrEnd | Next::CommaOrEnd, ']') if open.pop() == Some(false) => {
                next = Next::CommaOrEnd;
                1
            }
            (Next::KeyOrEnd | Next::CommaOrEnd, '}') if open.pop() == Some(true) => {
                next = Next::CommaOrEnd;
                1
            }
            (Next::CommaOrEnd, ',') if !open.is_empty() => {
                let in_object = open.last() == Some(&true);
                next = if in_object { Next::Key } else { Next::Value };
                1
            }
            (Next::Colon, ':') => {
                next = Next::Value;
                1
            }
            (Next::Key | Next::KeyOrEnd, '"') => {
                next = Next::Colon;
                scalar_length(rest)
            }
            (Next::Value | Next::ValueOrEnd, _) => {
                next = Next::CommaOrEnd;
                scalar_length(rest)
            }
            _ => 0,
        };
        if length == 0 {
            return false;
        }
        rest = rest.get(length..).unwrap_or("");
    }
}

/// Length of the text, number or word at the start, 0 when it is none.
fn scalar_length(text: &str) -> usize {
    let length = if text.starts_with('"') {
        let mut is_escaped = false;
        let end = text.bytes().skip(1).position(|byte| {
            let ends = byte == b'"' && !is_escaped;
            is_escaped = byte == b'\\' && !is_escaped;
            ends
        });
        end.map_or(0, |end| end + 2)
    } else {
        text.find([',', ']', '}', ':', ' ', '\t', '\r', '\n'])
            .unwrap_or(text.len())
    };
    let scalar = text.get(..length).unwrap_or("");
    if serde_json::from_str::<serde_json::Value>(scalar).is_ok() {
        length
    } else {
        0
    }
}

/// Replaces comments and final commas by spaces, outside of texts.
pub(crate) fn without_comments(text: &str) -> String {
    let mut clean: Vec<char> = Vec::with_capacity(text.len());
    let mut rest = text.trim_start_matches('\u{FEFF}').chars().peekable();
    let mut comma = None;
    while let Some(one) = rest.next() {
        match one {
            '"' => {
                comma = None;
                clean.push(one);
                while let Some(inner) = rest.next() {
                    clean.push(inner);
                    match inner {
                        '\\' => clean.extend(rest.next()),
                        '"' => break,
                        _ => {}
                    }
                }
            }
            '/' if rest.peek() == Some(&'/') => {
                while rest.peek().is_some_and(|next| *next != '\n') {
                    rest.next();
                }
            }
            '/' if rest.peek() == Some(&'*') => {
                rest.next();
                let mut before = ' ';
                for inner in rest.by_ref() {
                    if before == '*' && inner == '/' {
                        break;
                    }
                    before = inner;
                }
                clean.push(' ');
            }
            ',' => {
                comma = Some(clean.len());
                clean.push(one);
            }
            '}' | ']' => {
                if let Some(slot) = comma.take().and_then(|at: usize| clean.get_mut(at)) {
                    *slot = ' ';
                }
                clean.push(one);
            }
            other => {
                if !other.is_whitespace() {
                    comma = None;
                }
                clean.push(other);
            }
        }
    }
    clean.into_iter().collect()
}

// ---- snapshots ------------------------------------------------------------

/// A snapshot is data only if it holds nothing but fixed texts.
fn snapshot(text: &str) -> Assessment {
    let body = ["// Vitest Snapshot v1", "// Jest Snapshot v1"]
        .iter()
        .find_map(|head| text.strip_prefix(head))
        .and_then(|rest| rest.split_once('\n'))
        .map(|(_, body)| body);
    if body.is_some_and(holds_only_texts) {
        let why = "A snapshot that holds only fixed texts";
        return checked(Role::GeneratedData, Basis::PathAndContent, why);
    }
    unclassified()
}

fn holds_only_texts(body: &str) -> bool {
    let mut rest = body.trim_start();
    while !rest.is_empty() {
        let next = rest
            .strip_prefix("exports[")
            .and_then(template)
            .and_then(|rest| rest.strip_prefix(']'))
            .and_then(|rest| rest.trim_start().strip_prefix('='))
            .and_then(|rest| template(rest.trim_start()))
            .and_then(|rest| rest.strip_prefix(';'));
        let Some(next) = next else { return false };
        rest = next.trim_start();
    }
    true
}

/// Steps over a text in backticks that runs no code.
fn template(text: &str) -> Option<&str> {
    let inner = text.strip_prefix('`')?;
    let bytes = inner.as_bytes();
    let mut at = 0;
    loop {
        match bytes.get(at)? {
            b'\\' => at += 2,
            b'`' => return inner.get(at + 1..),
            b'$' if bytes.get(at + 1) == Some(&b'{') => return None,
            _ => at += 1,
        }
    }
}

// ---- pictures -------------------------------------------------------------

fn picture(ending: &str, bytes: &[u8]) -> Assessment {
    let is_whole = match ending {
        "png" => png_size(bytes).is_some(),
        "gif" => bytes.len() > 13 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")),
        "webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "ico" => is_icon(bytes),
        _ => bytes.starts_with(&[0xFF, 0xD8, 0xFF]) && bytes.ends_with(&[0xFF, 0xD9]),
    };
    if is_whole {
        let why = "The ending and the bytes name the same picture format";
        return checked(Role::Asset, Basis::PathAndContent, why);
    }
    unclassified()
}

fn little(bytes: &[u8], at: usize, length: usize) -> Option<usize> {
    let part = bytes.get(at..at.checked_add(length)?)?;
    Some(
        part.iter()
            .rev()
            .fold(0, |value, byte| value << 8 | usize::from(*byte)),
    )
}

fn big(bytes: &[u8], at: usize) -> Option<usize> {
    let part = bytes.get(at..at.checked_add(4)?)?;
    Some(
        part.iter()
            .fold(0, |value, byte| value << 8 | usize::from(*byte)),
    )
}

/// Width and height of a PNG whose chunks are all there.
fn png_size(bytes: &[u8]) -> Option<(usize, usize)> {
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.get(12..16) != Some(b"IHDR") {
        return None;
    }
    let size = (big(bytes, 16)?, big(bytes, 20)?);
    let mut at = 8_usize;
    let mut has_data = false;
    loop {
        let length = big(bytes, at)?;
        let end = at.checked_add(length)?.checked_add(12)?;
        let kind = bytes.get(at + 4..at + 8)?;
        if end > bytes.len() {
            return None;
        }
        match kind {
            b"IDAT" => has_data = true,
            b"IEND" => return (has_data && size.0 > 0 && size.1 > 0).then_some(size),
            _ => {}
        }
        at = end;
    }
}

/// Checks that every picture of an icon is there and as large as it says.
fn is_icon(bytes: &[u8]) -> bool {
    let count = little(bytes, 4, 2).unwrap_or(0);
    let is_head = little(bytes, 0, 2) == Some(0) && little(bytes, 2, 2) == Some(1);
    is_head && count > 0 && (0..count).all(|index| icon_image(bytes, count, index).is_some())
}

fn icon_image(bytes: &[u8], count: usize, index: usize) -> Option<()> {
    let entry = bytes.get(6 + index * 16..22 + index * 16)?;
    let side = |at: usize| {
        entry
            .get(at)
            .map(|one| if *one == 0 { 256 } else { usize::from(*one) })
    };
    let (width, height) = (side(0)?, side(1)?);
    let (planes, depth) = (little(entry, 4, 2)?, little(entry, 6, 2)?);
    let (length, offset) = (little(entry, 8, 4)?, little(entry, 12, 4)?);
    if offset < 6 + count * 16 || planes > 1 {
        return None;
    }
    let image = bytes.get(offset..offset.checked_add(length)?)?;
    if let Some(size) = png_size(image) {
        return (size == (width, height)).then_some(());
    }
    // A bitmap: the height counts the picture and its mask.
    let bits = little(image, 14, 2)?;
    let fits = little(image, 0, 4)? == 40
        && little(image, 4, 4)? == width
        && little(image, 8, 4)? == height * 2
        && little(image, 12, 2)? == 1
        && matches!(bits, 1 | 4 | 8 | 24 | 32)
        && (depth == 0 || depth == bits);
    let colors = if bits <= 8 {
        match little(image, 32, 4)? {
            0 => 1 << bits,
            used => used.min(256),
        }
    } else {
        0
    };
    let row = |bits: usize| (width * bits).div_ceil(32) * 4;
    let needed = 40 + colors * 4 + (row(bits) + row(1)) * height;
    (fits && image.len() >= needed).then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn role_and_status(path: &str, content: &str) -> (Role, FileStatus) {
        let found = other(path, content.as_bytes());
        (found.capabilities.role, found.status)
    }

    #[test]
    fn files_get_the_role_their_content_shows() {
        use FileStatus::{Analyzed, Failed, Unsupported};
        let snapshot = "// Vitest Snapshot v1, https://vitest.dev\n\nexports[`a 1`] = `x`;\n";
        let running = "// Vitest Snapshot v1, https://vitest.dev\nexports[`a`] = `${run()}`;";
        let schema = r#"{"$schema":"https://json-schema.org/draft/2020-12/schema"}"#;
        for (path, content, role, status) in [
            ("README.md", "# Text", Role::Documentation, Analyzed),
            ("records.json", r#"[{"value":1}]"#, Role::Data, Analyzed),
            (
                "tsconfig.a.json",
                r#"{"x":{"m":"a,}//"},}"#,
                Role::Configuration,
                Analyzed,
            ),
            (
                "tsconfig.b.json",
                "// own\n{\"x\":[1,],}",
                Role::Configuration,
                Analyzed,
            ),
            (
                "jsconfig.json",
                "{/* own */\"x\":{}}",
                Role::Configuration,
                Analyzed,
            ),
            ("jsconfig.json", "[]", Role::Configuration, Failed),
            ("tsconfig.json", r#"{"x":"#, Role::Configuration, Failed),
            (
                "package.json",
                r#"{"name":"a"}"#,
                Role::Configuration,
                Analyzed,
            ),
            ("package.json", r#"{"name":"a",}"#, Role::Data, Failed),
            ("shape.json", schema, Role::Schema, Analyzed),
            (
                "package-lock.json",
                r#"{"lockfileVersion":3}"#,
                Role::GeneratedData,
                Analyzed,
            ),
            ("pnpm-lock.yaml", "a: 1", Role::GeneratedData, Analyzed),
            ("a.json", "// no\n{}", Role::Data, Failed),
            ("a.snap", snapshot, Role::GeneratedData, Analyzed),
            ("b.snap", running, Role::Unknown, Unsupported),
            (
                "c.svelte",
                "<script>run();</script>",
                Role::Executable,
                Unsupported,
            ),
            ("a.html", "<p>text</p>", Role::Executable, Unsupported),
            ("a.erb", "<%= a %>", Role::Executable, Unsupported),
            ("a.svg", "<svg/>", Role::Asset, Analyzed),
            ("entry", "#!/bin/sh\necho", Role::Executable, Unsupported),
            ("icon.ico", "#!/bin/sh\nrun", Role::Executable, Unsupported),
            ("image.png", "not a picture", Role::Unknown, Unsupported),
            ("mystery.bin", "something", Role::Unknown, Unsupported),
        ] {
            assert_eq!(
                role_and_status(path, content),
                (role, status),
                "{path}: {content}"
            );
        }
    }

    #[test]
    fn deep_json_is_checked_too() {
        let around = |inner: &str| format!("{}{inner}{}", "[".repeat(300), "]".repeat(300));
        for (inner, is_data) in [
            ("", true),
            (r#"{"a\"":[1,-2.5e3,true,null,"x"],"b":{}}"#, true),
            ("1,", false),
            (r#"{"a" 1}"#, false),
            (r#"{"a":1,}"#, false),
            ("nope", false),
            ("}", false),
        ] {
            let found = other("a.json", around(inner).as_bytes());
            let expected = if is_data {
                FileStatus::Analyzed
            } else {
                FileStatus::Failed
            };
            assert_eq!(found.status, expected, "{inner}");
        }
    }

    #[test]
    fn text_that_is_not_utf8_fails_with_nothing_completed() {
        let found = other("README.md", &[0xC3, 0x28]);
        assert_eq!(found.status, FileStatus::Failed);
        assert!(found.capabilities.completed.is_empty());
        assert!(
            found
                .reason
                .is_some_and(|reason| reason.contains("encoded data"))
        );
    }

    fn icon() -> Vec<u8> {
        let mut bytes = vec![
            0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 32, 0, 48, 0, 0, 0, 22, 0, 0, 0,
        ];
        let mut image = vec![0_u8; 48];
        for (at, value) in [(0, 40), (4, 1), (8, 2), (12, 1), (14, 32)] {
            image[at] = value;
        }
        bytes.extend(image);
        bytes
    }

    #[test]
    fn a_broken_picture_is_not_completed() {
        assert_eq!(other("a.ico", &icon()).status, FileStatus::Analyzed);
        // Size, place, depth, planes, number of pictures, missing bytes.
        for (at, value) in [(6, 32), (18, 0xFF), (12, 24), (10, 2), (4, 0), (22, 0)] {
            let mut bytes = icon();
            bytes[at] = value;
            assert_eq!(
                other("a.ico", &bytes).status,
                FileStatus::Unsupported,
                "byte {at}"
            );
        }
        let bytes = icon();
        assert!(!is_icon(&bytes[..bytes.len() - 1]));
        assert!(!is_icon(&bytes[..12]));
    }
}
