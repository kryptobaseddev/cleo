//! Helpers of the tests: a project in a temporary folder, and facts as lines
//! of text that can be compared by eye.

#![allow(dead_code, missing_docs, clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::Path;
use std::process::Command;

use nexus_core::{
    Access, Binding, Call, EdgeKind, FileFacts, Graph, Receiver, ResolveOptions, ScanOptions,
    ScanResult, ScannedFile, TypeHint, resolve, scan,
};
use tempfile::TempDir;

/// Makes a folder with these files.
pub fn project(files: &[(&str, &str)]) -> TempDir {
    let folder = TempDir::new().unwrap();
    for (path, content) in files {
        put(folder.path(), path, content.as_bytes());
    }
    folder
}

pub fn put(root: &Path, path: &str, content: &[u8]) {
    let file = root.join(path);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, content).unwrap();
}

/// Runs Git in a folder with no settings from outside.
pub fn git(root: &Path, args: &[&str]) {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args([
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

pub fn scan_all(root: &Path) -> ScanResult {
    scan(root, &ScanOptions::default()).unwrap()
}

/// Scans one file with this content.
pub fn read(path: &str, source: &str) -> ScannedFile {
    let folder = project(&[(path, source)]);
    let mut result = scan_all(folder.path());
    assert_eq!(result.files.len(), 1, "{:?}", result.left_out);
    result.files.remove(0)
}

/// A project with its edges.
pub struct Resolved {
    pub folder: TempDir,
    pub scan: ScanResult,
    pub graph: Graph,
}

/// Scans a project with these files and resolves its references.
pub fn resolved(files: &[(&str, &str)]) -> Resolved {
    let folder = project(files);
    let scan = scan_all(folder.path());
    let graph = resolve(folder.path(), &scan, &ResolveOptions::default()).unwrap();
    Resolved {
        folder,
        scan,
        graph,
    }
}

impl Resolved {
    pub fn id(&self, node: u32) -> String {
        self.graph.id(&self.scan, node)
    }

    pub fn node(&self, id: &str) -> u32 {
        let found = self.graph.node(&self.scan, id);
        found.unwrap_or_else(|| panic!("no node {id}"))
    }

    /// Edges as `source kind target confidence`, without those that only say
    /// where things stand.
    pub fn edges(&self) -> Vec<String> {
        let says_place = |kind| {
            matches!(
                kind,
                EdgeKind::Contains
                    | EdgeKind::Defines
                    | EdgeKind::HasMethod
                    | EdgeKind::HasProperty
            )
        };
        let edges = self.graph.edges.iter();
        edges
            .filter(|edge| !says_place(edge.kind))
            .map(|edge| {
                let (source, target) = (self.id(edge.source), self.id(edge.target));
                let confidence = edge.evidence.confidence();
                format!("{source} {} {target} {confidence}", word(&edge.kind))
            })
            .collect()
    }

    /// Open references as `source relation name: reason [candidates]`.
    pub fn open(&self) -> Vec<String> {
        let open = self.graph.open.iter();
        open.map(|one| {
            let candidates = self.graph.candidates[one.candidates as usize].iter();
            let candidates: Vec<String> = candidates.map(|node| self.id(*node)).collect();
            format!(
                "{} {} {}: {} [{}]",
                self.id(one.source),
                word(&one.relation),
                self.graph.names[one.name as usize],
                word(&one.reason),
                candidates.join(", ")
            )
        })
        .collect()
    }

    /// Who uses a symbol, as `source kind`.
    pub fn users(&self, id: &str) -> Vec<String> {
        let node = self.node(id);
        let edges = self.graph.edges.iter().filter(|edge| edge.target == node);
        let uses = edges.filter(|edge| {
            !matches!(
                edge.kind,
                EdgeKind::Defines | EdgeKind::HasMethod | EdgeKind::HasProperty
            )
        });
        uses.map(|edge| format!("{} {}", self.id(edge.source), word(&edge.kind)))
            .collect()
    }
}

pub fn facts(file: &ScannedFile) -> &FileFacts {
    file.facts
        .as_ref()
        .unwrap_or_else(|| panic!("{}: {:?}", file.path, file.reason))
}

/// Symbols as `kind name`, with `+` in front of exported ones.
pub fn symbols(facts: &FileFacts) -> Vec<String> {
    (0..facts.symbols.len())
        .map(|index| {
            let symbol = &facts.symbols[index];
            let mark = if symbol.exported { "+" } else { "" };
            let kind = word(&symbol.kind);
            format!("{mark}{kind} {}", facts.qualified_name(index as u32))
        })
        .collect()
}

/// Finds a symbol by its qualified name.
pub fn symbol<'f>(facts: &'f FileFacts, name: &str) -> &'f nexus_core::Symbol {
    let index = (0..facts.symbols.len()).find(|at| facts.qualified_name(*at as u32) == name);
    &facts.symbols[index.unwrap_or_else(|| panic!("no {name} in {:#?}", symbols(facts)))]
}

/// A serialized value without its quotes.
pub fn word<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value)
        .unwrap()
        .trim_matches('"')
        .to_owned()
}

fn place(facts: &FileFacts, owner: Option<u32>) -> String {
    owner.map_or_else(|| "file".to_owned(), |owner| facts.qualified_name(owner))
}

pub fn binding(facts: &FileFacts, binding: Binding) -> String {
    match binding {
        Binding::Unbound => "?".to_owned(),
        Binding::Symbol(at) => facts.qualified_name(at),
        Binding::OwnType(at) => format!("own {}", facts.qualified_name(at)),
        Binding::Import(at) => {
            let import = &facts.imports[at as usize];
            let name = import.imported.map_or("", |name| facts.name(name));
            format!("import {}#{name}", facts.name(import.source))
        }
        Binding::Local(kind) => word(&kind),
        Binding::Ambiguous(at) => {
            let names = facts.candidates[at as usize]
                .iter()
                .map(|at| facts.qualified_name(*at));
            format!("one of {}", names.collect::<Vec<_>>().join(", "))
        }
        Binding::Expression => "expression".to_owned(),
    }
}

fn hint(facts: &FileFacts, hint: Option<TypeHint>) -> String {
    hint.map_or_else(String::new, |hint| {
        format!(": {} {}", word(&hint.origin), facts.name(hint.name))
    })
}

fn receiver(facts: &FileFacts, receiver: Option<Receiver>) -> String {
    receiver.map_or_else(String::new, |receiver| {
        let path = receiver.path.map_or("()", |path| facts.name(path));
        format!("[{path}{}].", hint(facts, receiver.type_hint))
    })
}

/// Calls as `caller > [receiver].name(arguments) form = meaning`.
pub fn calls(facts: &FileFacts) -> Vec<String> {
    let line = |call: &Call| {
        let count = call
            .arguments
            .map_or("..".to_owned(), |count| count.to_string());
        format!(
            "{} > {}{}({count}) {} = {}",
            place(facts, call.caller),
            receiver(facts, call.receiver),
            facts.name(call.name),
            word(&call.form),
            binding(facts, call.binding)
        )
    };
    facts.calls.iter().map(line).collect()
}

/// Accesses as `owner > mode [receiver].name = meaning`.
pub fn accesses(facts: &FileFacts) -> Vec<String> {
    let line = |access: &Access| {
        format!(
            "{} > {} {}{} = {}",
            place(facts, access.owner),
            word(&access.mode),
            receiver(facts, access.receiver),
            facts.name(access.name),
            binding(facts, access.binding)
        )
    };
    facts.accesses.iter().map(line).collect()
}

/// Imports as `kind source#name as local`.
pub fn imports(facts: &FileFacts) -> Vec<String> {
    let text = |name: Option<u32>| name.map_or("-", |name| facts.name(name));
    facts
        .imports
        .iter()
        .map(|import| {
            let (kind, source) = (word(&import.kind), facts.name(import.source));
            format!(
                "{kind} {source}#{} as {}",
                text(import.imported),
                text(import.local)
            )
        })
        .collect()
}

/// Exports as `name = local from source`.
pub fn exports(facts: &FileFacts) -> Vec<String> {
    let text = |name: Option<u32>| name.map_or("-", |name| facts.name(name));
    facts
        .exports
        .iter()
        .map(|one| {
            format!(
                "{} = {} from {}",
                facts.name(one.name),
                text(one.local),
                text(one.source)
            )
        })
        .collect()
}

/// Parents as `child kind parent = meaning`.
pub fn parents(facts: &FileFacts) -> Vec<String> {
    facts
        .heritage
        .iter()
        .map(|one| {
            format!(
                "{} {} {} = {}",
                facts.name(one.child),
                word(&one.kind),
                facts.name(one.parent),
                binding(facts, one.parent_binding)
            )
        })
        .collect()
}

/// Uses of types as `owner > kind name = meaning`.
pub fn types(facts: &FileFacts) -> Vec<String> {
    facts
        .type_uses
        .iter()
        .map(|one| {
            format!(
                "{} > {} {} = {}",
                place(facts, one.owner),
                word(&one.kind),
                facts.name(one.name),
                binding(facts, one.binding)
            )
        })
        .collect()
}

/// Checks that every expected line is there, and shows all when one is not.
pub fn assert_has(lines: &[String], expected: &[&str]) {
    for one in expected {
        assert!(
            lines.iter().any(|line| line == one),
            "missing: {one}\nin: {lines:#?}"
        );
    }
}

/// Checks the number of symbols by kind against the least that is allowed.
pub fn assert_floor(facts: &FileFacts, floor: &[(&str, usize)], imports: usize, parents: usize) {
    let symbols = symbols(facts);
    for (kind, least) in floor {
        let found = symbols
            .iter()
            .filter(|line| line.trim_start_matches('+').split(' ').next() == Some(*kind))
            .count();
        assert!(
            found >= *least,
            "{kind}: {found} of {least} in {symbols:#?}"
        );
    }
    assert!(
        facts.imports.len() >= imports,
        "imports: {:?}",
        facts.imports.len()
    );
    assert!(
        facts.heritage.len() >= parents,
        "parents: {:?}",
        facts.heritage.len()
    );
}

/// Reads a fixture that the older tests of the repository use too.
pub fn shared_fixture(path: &str) -> String {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    fs::read_to_string(
        root.join("../../packages/nexus/src/__tests__/fixtures")
            .join(path),
    )
    .unwrap()
}
