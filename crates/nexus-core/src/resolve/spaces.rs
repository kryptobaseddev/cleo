//! What a name means at a place, and what stands behind a dot.

use std::collections::BTreeSet;

use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};

use super::index::{Group, Index, NONE, Pairs};
use super::paths::{Paths, folder, join};
use super::{Evidence, OpenReason, Seen};
use crate::facts::{
    Binding, Export, HeritageKind, Import, ImportKind, NameId, SymbolIndex, SymbolKind, TypeHint,
    TypeOrigin, last_step,
};
use crate::words::Words;

/// A type is known through this many others: the alias of an alias, or the type
/// of a property of a result.
const TYPE_STEPS: u8 = 4;
/// A type has fewer types above it than this.
const PARENT_LIMIT: usize = 512;

/// Types of the language that no type of a project stands in for. A member of
/// such a value is none of the project.
const PLAIN: &[(Group, &[&str])] = &[
    (
        Group::JavaScript,
        &[
            "string",
            "number",
            "boolean",
            "bigint",
            "symbol",
            "String",
            "Number",
            "Boolean",
            "Array",
            "ReadonlyArray",
            "Map",
            "Set",
            "ReadonlyMap",
            "ReadonlySet",
            "WeakMap",
            "WeakSet",
            "Date",
            "RegExp",
            "Buffer",
            "URL",
            "Uint8Array",
        ],
    ),
    (
        Group::Python,
        &[
            "str",
            "int",
            "float",
            "bool",
            "bytes",
            "list",
            "dict",
            "set",
            "tuple",
            "frozenset",
        ],
    ),
    (
        Group::Go,
        &[
            "string", "int", "int64", "float64", "bool", "byte", "rune", "uint64",
        ],
    ),
    (
        Group::Rust,
        &[
            "str", "String", "Vec", "HashMap", "HashSet", "BTreeMap", "BTreeSet", "VecDeque",
            "PathBuf", "Path", "bool", "char", "u8", "u16", "u32", "u64", "usize", "i32", "i64",
            "f64",
        ],
    ),
    (
        Group::Java,
        &[
            "String",
            "Integer",
            "Long",
            "Double",
            "Boolean",
            "StringBuilder",
            "int",
            "long",
        ],
    ),
];

/// What a place wants from a name, when it has several meanings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Want {
    Type,
    Value,
    Call,
    Macro,
    /// Something with names in it.
    Space,
}

/// Where a name stands.
#[derive(Clone, Copy, Debug)]
pub(crate) struct At {
    pub(crate) owner: Option<SymbolIndex>,
    pub(crate) start: u32,
    /// Types that were followed on the way here. It only grows, so that types
    /// that name each other end.
    pub(crate) depth: u8,
}

impl At {
    /// A place in the code.
    pub(crate) fn new(owner: Option<SymbolIndex>, start: u32) -> Self {
        Self {
            owner,
            start,
            depth: 0,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ParentType {
    Known(u32),
    Outside,
    Unknown,
}

/// A parent of a type.
#[derive(Clone, Debug)]
pub(crate) struct Parent {
    pub(crate) what: ParentType,
    /// Last name as written: in Go the name of an embedded field.
    pub(crate) name: u32,
    pub(crate) kind: HeritageKind,
}

/// A module of Rust: a file, or a block in one.
struct Module {
    file: u32,
    symbol: Option<u32>,
    parent: Option<u32>,
}

/// A question may ask this many modules. Only modules of Rust that all take in
/// each other could ask for more.
const QUESTION_LIMIT: u32 = 4096;

/// Names that were asked already, by file or module, so that circles end.
#[derive(Default)]
struct Trail {
    asked: FxHashSet<(u32, u32)>,
    count: u32,
}

impl Trail {
    fn enter(&mut self, place: u32, name: u32) -> bool {
        self.count += 1;
        self.count < QUESTION_LIMIT && self.asked.insert((place, name))
    }

    fn leave(&mut self, place: u32, name: u32) {
        self.asked.remove(&(place, name));
    }
}

/// What a search in a type found on its way.
#[derive(Default)]
struct Passed {
    /// Types that were followed before this search.
    depth: u8,
    types: Vec<u32>,
    outside: bool,
    unknown: bool,
}

pub(crate) struct Resolver<'s> {
    pub(crate) index: Index<'s>,
    pub(crate) paths: Paths,
    /// Module of each written path, by file and number of the path.
    sources: Vec<FxHashMap<NameId, Seen>>,
    /// Meaning of each import, by file and place.
    imports: Vec<Vec<Seen>>,
    pub(crate) parents: FxHashMap<u32, Vec<Parent>>,
    /// Files that are brought in, one through the other, for C and Ruby.
    closures: FxHashMap<u32, Vec<u32>>,
    /// Package of each file of Go or Java.
    package_of: FxHashMap<u32, u32>,
    /// Package and name to symbols, for Go and Java.
    in_package: Pairs,
    java_packages: FxHashMap<&'s str, u32>,
    java_prefixes: FxHashSet<&'s str>,
    /// Folders with a file of Go that was not read whole.
    unread_go: FxHashSet<&'s str>,
    modules: Vec<Module>,
    file_modules: FxHashMap<u32, u32>,
    symbol_modules: FxHashMap<u32, u32>,
    /// Module and local name to the place in the imports of its file.
    uses: Pairs,
    /// Module to its imports of everything.
    star_uses: Pairs,
}

/// Cuts a path at its dots and colons.
pub(crate) fn steps(path: &str) -> impl Iterator<Item = &str> {
    path.split(['.', ':', '\\']).filter(|step| !step.is_empty())
}

fn is_function(kind: SymbolKind) -> bool {
    matches!(
        kind,
        SymbolKind::Function | SymbolKind::Method | SymbolKind::Constructor | SymbolKind::Macro
    )
}

fn is_space(kind: SymbolKind) -> bool {
    matches!(kind, SymbolKind::Namespace | SymbolKind::Module)
}

pub(crate) fn is_type(kind: SymbolKind) -> bool {
    kind.is_type() || kind == SymbolKind::Typedef
}

/// Says whether a name is a type of the language that none of a project replaces.
fn is_plain_type(group: Group, name: &str) -> bool {
    let list = PLAIN.iter().find(|(of, _)| *of == group);
    list.is_some_and(|(_, names)| names.contains(&name))
}

fn open(reason: OpenReason) -> Seen {
    Seen::Open(reason)
}

impl<'s> Resolver<'s> {
    /// Builds all tables. `is_over` ends the work early; the caller asks again.
    pub(crate) fn new(index: Index<'s>, paths: Paths, is_over: &(dyn Fn() -> bool + Sync)) -> Self {
        let mut all = Self {
            index,
            paths,
            sources: Vec::new(),
            imports: Vec::new(),
            parents: FxHashMap::default(),
            closures: FxHashMap::default(),
            package_of: FxHashMap::default(),
            in_package: Pairs::default(),
            java_packages: FxHashMap::default(),
            java_prefixes: FxHashSet::default(),
            unread_go: FxHashSet::default(),
            modules: Vec::new(),
            file_modules: FxHashMap::default(),
            symbol_modules: FxHashMap::default(),
            uses: Pairs::default(),
            star_uses: Pairs::default(),
        };
        all.list_packages();
        all.list_modules();
        let files = 0..all.index.files.len() as u32;
        all.sources = files
            .clone()
            .into_par_iter()
            .map(|file| all.sources_of(file))
            .collect();
        all.list_closures();
        if is_over() {
            return all;
        }
        all.find_owners();
        all.imports = files
            .clone()
            .into_par_iter()
            .map(|file| {
                let count = all.index.facts(file).map_or(0, |facts| facts.imports.len());
                let count = if is_over() { 0 } else { count as u32 };
                (0..count)
                    .map(|at| all.imported(file, at, &mut Trail::default()))
                    .collect()
            })
            .collect();
        if is_over() {
            return all;
        }
        all.find_parents();
        all
    }

    // ---- tables ----------------------------------------------------------

    fn list_packages(&mut self) {
        let mut rows = Vec::new();
        let index = &self.index;
        for (at, (_, _, files)) in (0..).zip(&self.paths.go_packages) {
            for file in files {
                self.package_of.insert(*file, at);
            }
        }
        for file in index.files_of(Group::Go) {
            if index.files[file as usize].words != Words::Complete {
                self.unread_go.insert(folder(index.path(file)));
            }
        }
        let first = self.paths.go_packages.len() as u32;
        for file in index.files_of(Group::Java) {
            let Some(facts) = index.facts(file) else {
                continue;
            };
            let name = facts.package.map_or("", |name| facts.name(name));
            let next = first + self.java_packages.len() as u32;
            let package = *self.java_packages.entry(name).or_insert(next);
            self.package_of.insert(file, package);
            let ends = name.match_indices('.').map(|(at, _)| at);
            self.java_prefixes
                .extend(ends.chain([name.len()]).map(|end| &name[..end]));
        }
        for symbol in 0..index.symbols.len() as u32 {
            let file = index.file(symbol);
            let is_top = index.owner(symbol).is_none()
                && index.symbols[symbol as usize].owner_type.is_none();
            if let Some(package) = self.package_of.get(&file).filter(|_| is_top) {
                rows.push((*package, index.name_of(symbol), symbol));
            }
        }
        self.in_package = Pairs::new(rows);
    }

    fn sources_of(&self, file: u32) -> FxHashMap<NameId, Seen> {
        let mut found = FxHashMap::default();
        let Some(facts) = self.index.facts(file) else {
            return found;
        };
        let (index, paths) = (&self.index, &self.paths);
        let of_imports = facts.imports.iter().map(|one| one.source);
        let of_exports = facts.exports.iter().filter_map(|one| one.source);
        for name in of_imports.chain(of_exports) {
            found.entry(name).or_insert_with(|| {
                let written = facts.name(name);
                match index.group(file) {
                    Group::JavaScript => match paths.javascript(index, file, written) {
                        Seen::Outside => self.ambient(written),
                        seen => seen,
                    },
                    Group::Python => paths.python(index, file, written),
                    Group::Go => paths.go(written),
                    Group::C => paths.include(index, file, written),
                    Group::Ruby => paths.ruby(index, file, written),
                    // Their paths lead through packages and modules.
                    _ => open(OpenReason::ModuleNotFound),
                }
            });
        }
        found
    }

    /// `declare module 'name' { ... }` says what a module from outside gives.
    fn ambient(&self, name: &str) -> Seen {
        let index = &self.index;
        let all = index
            .free
            .get(Group::JavaScript as u32, index.name_id(name));
        let blocks: Vec<u32> = all
            .filter(|one| index.kind(*one) == SymbolKind::Module)
            .collect();
        if blocks.is_empty() {
            Seen::Outside
        } else {
            Seen::Symbols(blocks)
        }
    }

    /// Module that a written path of a file leads to.
    pub(crate) fn source(&self, file: u32, name: NameId) -> Seen {
        let found = self.sources.get(file as usize);
        let found = found.and_then(|sources| sources.get(&name));
        found.cloned().unwrap_or(open(OpenReason::ModuleNotFound))
    }

    fn list_closures(&mut self) {
        let index = &self.index;
        let files: Vec<u32> = index
            .files_of(Group::C)
            .chain(index.files_of(Group::Ruby))
            .collect();
        let sources = &self.sources;
        self.closures = files
            .into_par_iter()
            .map(|file| {
                let (mut all, mut seen) = (vec![file], FxHashSet::default());
                seen.insert(file);
                let mut at = 0;
                while let Some(next) = all.get(at).copied() {
                    at += 1;
                    let mut found: Vec<u32> = sources[next as usize]
                        .values()
                        .filter_map(|seen| match seen {
                            Seen::File(file) => Some(*file),
                            _ => None,
                        })
                        .collect();
                    found.sort_unstable();
                    all.extend(found.into_iter().filter(|file| seen.insert(*file)));
                }
                all.sort_unstable();
                (file, all)
            })
            .collect();
    }

    /// Gives members to types that stand in other files.
    fn find_owners(&mut self) {
        let index = &self.index;
        let found: Vec<(u32, u32)> = (0..index.symbols.len() as u32)
            .into_par_iter()
            .filter_map(|symbol| {
                let one = index.symbols[symbol as usize];
                let owner = one.owner_type?;
                let file = index.file(symbol);
                let text = index.facts(file)?.name(owner);
                let at = At::new(None, one.start);
                let (seen, _) = self.named_in(file, text, Want::Type, at);
                match seen {
                    Seen::Symbols(list) => match self.choose(list, Want::Type).as_slice() {
                        [owner] if *owner != symbol => Some((symbol, *owner)),
                        _ => None,
                    },
                    _ => None,
                }
            })
            .collect();
        self.index.set_owners(&found);
    }

    /// Looks up a path whose meaning the facts do not say, at the top of a file.
    fn named_in(&self, file: u32, path: &str, want: Want, at: At) -> (Seen, Evidence) {
        let first = steps(path).next().unwrap_or("");
        let name = self.index.name_id(first);
        let import = self.index.import_names.get(file, name).next();
        let here = self.index.top.list(file, name);
        let binding = match (import, here.as_slice()) {
            (Some(import), _) => Binding::Import(import),
            (None, [one]) => Binding::Symbol(self.index.place_in_file(*one)),
            _ => Binding::Unbound,
        };
        self.walk(file, binding, path, want, at, 0)
    }

    fn find_parents(&mut self) {
        let index = &self.index;
        let found: Vec<Vec<(u32, Parent)>> = (0..index.files.len() as u32)
            .into_par_iter()
            .map(|file| {
                let Some(facts) = index.facts(file) else {
                    return Vec::new();
                };
                let list = facts.heritage.iter().filter_map(|one| {
                    let child = self.child(file, one)?;
                    let at = At::new(None, one.place.start);
                    let path = facts.name(one.parent);
                    let (seen, _) = self.walk(file, one.parent_binding, path, Want::Type, at, 0);
                    let what = match self.whole(seen) {
                        Seen::Symbols(list) => match self.choose(list, Want::Type).as_slice() {
                            [one] if self.is_parent(*one) => ParentType::Known(*one),
                            [one, ..] if index.group(file) == Group::Ruby => {
                                ParentType::Known(*one)
                            }
                            _ => ParentType::Unknown,
                        },
                        Seen::Outside | Seen::Plain | Seen::OutsideValue => ParentType::Outside,
                        _ => ParentType::Unknown,
                    };
                    let name = index.name_id(last_step(path));
                    let kind = one.kind;
                    Some((child, Parent { what, name, kind }))
                });
                list.collect()
            })
            .collect();
        for (child, parent) in found.into_iter().flatten() {
            self.parents.entry(child).or_default().push(parent);
        }
        for list in self.parents.values_mut() {
            // Code of a parent comes before the promise of an interface.
            list.sort_by_key(|one| one.kind == HeritageKind::Implements);
        }
    }

    /// Says whether members can be looked up in a symbol as in a parent.
    pub(crate) fn is_parent(&self, symbol: u32) -> bool {
        let kind = self.index.kind(symbol);
        is_type(kind) || kind == SymbolKind::Module
    }

    /// Types that have this one as a parent.
    pub(crate) fn children(&self, of: u32) -> Vec<u32> {
        let of = ParentType::Known(of);
        let all = self.parents.iter();
        let mut children: Vec<u32> = all
            .filter(|(_, parents)| parents.iter().any(|parent| parent.what == of))
            .map(|(child, _)| *child)
            .collect();
        children.sort_unstable();
        children
    }

    /// Files whose names a module gives on, itself included.
    pub(crate) fn given_on(&self, file: u32) -> Vec<u32> {
        let (mut all, mut seen) = (vec![file], FxHashSet::default());
        seen.insert(file);
        let mut at = 0;
        while let Some(next) = all.get(at).copied() {
            at += 1;
            let exports = self.index.facts(next).map(|facts| &facts.exports);
            let sources = exports.into_iter().flatten().filter_map(|one| one.source);
            for source in sources {
                if let Seen::File(file) = self.source(next, source)
                    && seen.insert(file)
                {
                    all.push(file);
                }
            }
        }
        all.sort_unstable();
        all
    }

    /// A file and those of the project that it imports.
    pub(crate) fn with_imported(&self, file: u32) -> Vec<u32> {
        let sources = self.sources.get(file as usize).into_iter().flatten();
        let files = sources.filter_map(|(_, seen)| match seen {
            Seen::File(file) => Some(*file),
            _ => None,
        });
        let mut all: Vec<u32> = files.chain([file]).collect();
        all.sort_unstable();
        all.dedup();
        all
    }

    /// Package that a file belongs to, in the sense of its language. In C and
    /// Ruby every file can reach every other one by name.
    pub(crate) fn package_key(&self, file: u32) -> (Group, String) {
        let index = &self.index;
        let group = index.group(file);
        let path = index.path(file);
        let key = match group {
            Group::JavaScript => self.paths.package_folder(path).to_owned(),
            Group::Python => self.paths.python_top(index, path),
            Group::Go | Group::Java => self
                .package_of
                .get(&file)
                .map_or_else(String::new, ToString::to_string),
            _ => String::new(),
        };
        (group, key)
    }

    /// Type of the value in a symbol, when it is known.
    pub(crate) fn type_in(&self, symbol: u32) -> Option<u32> {
        let one = self.index.symbols[symbol as usize];
        if is_type(one.kind) {
            return Some(symbol);
        }
        let at = At::new(None, one.start);
        match self.typed(self.index.file(symbol), one.value_type?, at, 0) {
            Seen::Instance(of) => Some(of),
            _ => None,
        }
    }

    /// Says whether two symbols stand in one package of Go or Java.
    pub(crate) fn is_same_package(&self, one: u32, other: u32) -> bool {
        let package = |symbol: u32| self.package_of.get(&self.index.file(symbol));
        package(one) == package(other)
    }

    /// Type that gets a parent. It may stand in another file.
    pub(crate) fn child(&self, file: u32, one: &crate::facts::Heritage) -> Option<u32> {
        if let Binding::Symbol(at) = one.child_binding {
            return Some(self.index.number(file, at));
        }
        let text = self.index.facts(file)?.name(one.child);
        let at = At::new(None, one.place.start);
        match self.named_in(file, text, Want::Type, at).0 {
            Seen::Symbols(list) => match self.choose(list, Want::Type).as_slice() {
                [child] => Some(*child),
                _ => None,
            },
            _ => None,
        }
    }

    // ---- names alone -----------------------------------------------------

    /// What the first name of a path means, by the scopes of its file.
    pub(crate) fn plain(
        &self,
        file: u32,
        binding: Binding,
        text: &str,
        want: Want,
        at: At,
    ) -> (Seen, Evidence) {
        let index = &self.index;
        let seen = match binding {
            Binding::Symbol(symbol) => Seen::Symbols(vec![index.number(file, symbol)]),
            Binding::OwnType(symbol) => {
                let symbol = index.number(file, symbol);
                Seen::Symbols(vec![self.own_type(symbol)])
            }
            Binding::Ambiguous(group) => {
                let facts = index.facts(file);
                let group = facts.and_then(|facts| facts.candidates.get(group as usize));
                let group = group.into_iter().flatten();
                Seen::Symbols(group.map(|at| index.number(file, *at)).collect())
            }
            Binding::Import(import) => {
                let known = self.imports.get(file as usize);
                let known = known.and_then(|list| list.get(import as usize)).cloned();
                let seen =
                    known.unwrap_or_else(|| self.imported(file, import, &mut Trail::default()));
                return (seen, Evidence::Import);
            }
            Binding::Local(_) => Seen::Shadowed,
            Binding::Expression => open(OpenReason::UnknownReceiver),
            Binding::Unbound => return self.visible(file, text, want, at),
        };
        (seen, Evidence::SameFile)
    }

    /// The type an impl block is for, or the symbol itself.
    fn own_type(&self, symbol: u32) -> u32 {
        let one = self.index.symbols[symbol as usize];
        let hint = one.value_type.filter(|_| one.kind == SymbolKind::Impl);
        let Some(hint) = hint else { return symbol };
        let file = self.index.file(symbol);
        let text = self
            .index
            .facts(file)
            .map_or("", |facts| facts.name(hint.name));
        let at = At::new(None, one.start);
        match self.walk(file, hint.binding, text, Want::Type, at, 0).0 {
            Seen::Symbols(list) if list.len() == 1 => list[0],
            _ => symbol,
        }
    }

    /// What a name means that its file neither declares nor imports by name.
    fn visible(&self, file: u32, text: &str, want: Want, at: At) -> (Seen, Evidence) {
        if matches!(text, "this" | "super" | "self" | "Self" | "cls") && want != Want::Space {
            return (open(OpenReason::UnknownReceiver), Evidence::SameFile);
        }
        let name = self.index.name_id(text);
        match self.index.group(file) {
            Group::Python => self.visible_in_python(file, name),
            Group::Go => self.visible_in_go(file, name, text, want),
            Group::Java => self.visible_in_java(file, name, text, want, at),
            Group::Rust => self.visible_in_rust(file, name, text, want, at),
            Group::C | Group::Ruby => self.visible_in_included(file, name, want, at),
            group => {
                // A script could share the name. Without modules nobody can say.
                let is_taken = self.index.free.has(group as u32, name);
                let is_own = matches!(text, "this" | "super" | "self");
                let seen = match (is_own, is_taken) {
                    (true, _) => open(OpenReason::UnknownReceiver),
                    (_, true) => open(OpenReason::NoBinding),
                    _ => Seen::Outside,
                };
                (seen, Evidence::SameFile)
            }
        }
    }

    fn stars(&self, file: u32) -> impl Iterator<Item = &'s Import> {
        let list = self.index.facts(file).map(|facts| &facts.imports);
        list.into_iter()
            .flatten()
            .filter(|one| one.kind == ImportKind::Wildcard)
    }

    fn visible_in_python(&self, file: u32, name: u32) -> (Seen, Evidence) {
        let mut all = Collected::default();
        for star in self.stars(file) {
            let source = self.source(file, star.source);
            all.add(self.name_in(&source, name, &mut Trail::default()));
        }
        // What is left is part of the language.
        let seen = all.give(OpenReason::NoBinding).unwrap_or(Seen::Outside);
        (seen, Evidence::Import)
    }

    fn visible_in_go(&self, file: u32, name: u32, text: &str, want: Want) -> (Seen, Evidence) {
        let package = self.package_of.get(&file).copied().unwrap_or(NONE);
        let here = self.in_package.list(package, name);
        if !here.is_empty() {
            return (Seen::Symbols(here), Evidence::SameSpace);
        }
        let mut all = Collected::default();
        for star in self.stars(file) {
            let source = self.source(file, star.source);
            all.add(self.name_in(&source, name, &mut Trail::default()));
        }
        if let Some(seen) = all.give(OpenReason::NoBinding) {
            return (seen, Evidence::Import);
        }
        if want == Want::Space
            && let Some(facts) = self.index.facts(file)
        {
            // Only the package itself knows its name.
            let sources = facts
                .imports
                .iter()
                .map(|one| self.source(file, one.source));
            let mut named = sources.filter(|source| match source {
                Seen::GoPackage(at) => self.paths.go_packages[*at as usize].1 == text,
                _ => false,
            });
            if let Some(source) = named.next() {
                return (source, Evidence::Import);
            }
        }
        if self.unread_go.contains(folder(self.index.path(file))) {
            return (open(OpenReason::NotRead), Evidence::SameSpace);
        }
        (Seen::Outside, Evidence::SameSpace)
    }

    /// Innermost type or module of a file around a place, for code that stands
    /// in no function.
    fn around_place(&self, file: u32, start: u32) -> Option<u32> {
        let symbols = &self.index.facts(file)?.symbols;
        let around = (0..).zip(symbols).filter(|(_, one)| {
            (is_type(one.kind) || is_space(one.kind) || one.kind == SymbolKind::Impl)
                && one.start <= start
                && start < one.end
        });
        let inner = around.max_by_key(|(_, one)| one.start)?;
        Some(self.index.number(file, inner.0))
    }

    /// Symbols around a place, from the inside to the outside.
    fn around(&self, file: u32, at: At) -> impl Iterator<Item = u32> {
        let first = at.owner.map(|owner| self.index.number(file, owner));
        let first = first.or_else(|| self.around_place(file, at.start));
        self.index.around(first)
    }

    /// Looks for a name in the types around a place.
    fn in_own_types(
        &self,
        file: u32,
        name: u32,
        want: Want,
        at: At,
    ) -> Result<(Seen, Evidence), bool> {
        let mut is_unknown = false;
        for one in self.around(file, at) {
            if !is_type(self.index.kind(one)) && self.index.group(file) != Group::Ruby {
                continue;
            }
            let (mut found, evidence, passed) = self.member(one, name, at.depth);
            // The name of a type is no call of its constructor.
            found.retain(|one| {
                let kind = self.index.kind(*one);
                kind != SymbolKind::Constructor && self.fits(*one, want)
            });
            if !found.is_empty() {
                // A module around the place is no type of a value.
                let evidence = if is_space(self.index.kind(one)) {
                    Evidence::Import
                } else {
                    evidence
                };
                return Ok((Seen::Symbols(found), evidence));
            }
            is_unknown |= passed.unknown;
        }
        Err(is_unknown)
    }

    fn visible_in_java(
        &self,
        file: u32,
        name: u32,
        text: &str,
        want: Want,
        at: At,
    ) -> (Seen, Evidence) {
        let is_unknown = match self.in_own_types(file, name, want, at) {
            Ok(found) => return found,
            Err(is_unknown) => is_unknown,
        };
        let package = self.package_of.get(&file).copied().unwrap_or(NONE);
        let here = self.in_package.list(package, name);
        if !here.is_empty() {
            return (Seen::Symbols(here), Evidence::SameSpace);
        }
        let mut all = Collected::default();
        for star in self.stars(file) {
            let facts = self.index.facts(file);
            let source = self.java_path(facts.map_or("", |facts| facts.name(star.source)));
            all.add(match &source {
                Seen::Symbols(list) if list.len() == 1 => {
                    let found = self.member(list[0], name, at.depth).0;
                    if found.is_empty() {
                        open(OpenReason::NotInType)
                    } else {
                        Seen::Symbols(found)
                    }
                }
                _ => self.name_in(&source, name, &mut Trail::default()),
            });
        }
        if let Some(seen) = all.give(OpenReason::NoBinding) {
            return (seen, Evidence::Import);
        }
        if want == Want::Space && self.java_prefixes.contains(text) {
            return (Seen::JavaPackage(text.to_owned()), Evidence::Import);
        }
        let seen = if is_unknown {
            open(OpenReason::UnknownParent)
        } else {
            Seen::Outside
        };
        (seen, Evidence::SameSpace)
    }

    /// Follows `org.example.Shop.Inner` from the package to the type.
    fn java_path(&self, path: &str) -> Seen {
        let ends = path.match_indices('.').map(|(at, _)| at);
        let package = ends
            .chain([path.len()])
            .rfind(|end| self.java_prefixes.contains(&path[..*end]));
        let Some(end) = package else {
            return Seen::Outside;
        };
        let mut seen = Seen::JavaPackage(path[..end].to_owned());
        for step in steps(&path[end..]) {
            seen = self.step(&seen, step, Want::Type, 0).0;
        }
        seen
    }

    /// For C and Ruby: the types around, then the files that are brought in, then
    /// the only one of this name in the project.
    fn visible_in_included(&self, file: u32, name: u32, want: Want, at: At) -> (Seen, Evidence) {
        let index = &self.index;
        let is_unknown = match self.in_own_types(file, name, want, at) {
            Ok(found) => return found,
            Err(is_unknown) => is_unknown,
        };
        let all: Vec<u32> = index
            .free
            .get(index.group(file) as u32, name)
            .filter(|one| index.file(*one) == file || index.symbols[*one as usize].exported)
            .collect();
        let closure = self.closures.get(&file).map_or(&[][..], Vec::as_slice);
        let near: Vec<u32> = all
            .iter()
            .copied()
            .filter(|one| closure.binary_search(&index.file(*one)).is_ok())
            .collect();
        if !near.is_empty() {
            return (Seen::Symbols(near), Evidence::Import);
        }
        if !all.is_empty() {
            return (Seen::Symbols(all), Evidence::OnlyName);
        }
        let seen = if is_unknown {
            open(OpenReason::UnknownParent)
        } else {
            Seen::Outside
        };
        (seen, Evidence::SameFile)
    }

    // ---- imports ---------------------------------------------------------

    /// What an import brings in.
    fn imported(&self, file: u32, at: u32, trail: &mut Trail) -> Seen {
        let index = &self.index;
        let Some(facts) = index.facts(file) else {
            return open(OpenReason::NotRead);
        };
        let Some(import) = facts.imports.get(at as usize) else {
            return open(OpenReason::ModuleNotFound);
        };
        let written = facts.name(import.source);
        let imported = import.imported.map_or("*", |name| facts.name(name));
        match index.group(file) {
            Group::Java if import.kind == ImportKind::Wildcard => self.java_path(written),
            Group::Java => self.java_path(&format!("{written}.{imported}")),
            Group::Rust => {
                let module = self.module_at(file, import.scope, import.place.start);
                let mut path: Vec<&str> = steps(written).collect();
                if imported != "*" {
                    path.push(imported);
                }
                self.rust_path(module, &path, trail)
            }
            Group::Python if imported == "*" => {
                // `import a.b` makes `a` known.
                let first = written.split('.').next().unwrap_or(written);
                let local = import.local.map(|name| facts.name(name));
                if first.len() < written.len() && local == Some(first) {
                    return self.paths.python(index, file, first);
                }
                self.source(file, import.source)
            }
            Group::JavaScript | Group::Python if imported != "*" => {
                let source = self.source(file, import.source);
                let name = import.imported.map_or(NONE, |name| index.known(file, name));
                let found = self.name_in(&source, name, trail);
                let is_module = matches!(source, Seen::File(_)) && imported == "default";
                match found {
                    // `module.exports = { a }` has no default but itself.
                    Seen::Open(OpenReason::NotInModule) if is_module => source,
                    found => found,
                }
            }
            _ => self.source(file, import.source),
        }
    }

    /// Files that an import reads, for the edge between files.
    pub(crate) fn imported_files(&self, file: u32, import: &Import) -> Seen {
        let index = &self.index;
        let Some(facts) = index.facts(file) else {
            return open(OpenReason::NotRead);
        };
        let written = facts.name(import.source);
        let imported = import.imported.map_or("*", |name| facts.name(name));
        let as_files = |seen: Seen| match seen {
            Seen::Symbols(list) => {
                let files: BTreeSet<u32> = list.iter().map(|one| index.file(*one)).collect();
                let files: Vec<u32> = files.into_iter().collect();
                match files.as_slice() {
                    [one] => Seen::File(*one),
                    _ => Seen::Files(files),
                }
            }
            Seen::RustModule(module) => Seen::File(self.modules[module as usize].file),
            other => other,
        };
        match index.group(file) {
            Group::Java if import.kind != ImportKind::Wildcard => {
                as_files(self.java_path(&format!("{written}.{imported}")))
            }
            Group::Java => as_files(self.java_path(written)),
            Group::Rust => {
                let module = self.module_at(file, import.scope, import.place.start);
                let path: Vec<&str> = steps(written).collect();
                let seen = self.rust_path(module, &path, &mut Trail::default());
                // `use crate::name` reads the module, and `use super::name` too.
                match as_files(seen) {
                    Seen::File(at) if at == file && imported != "*" => {
                        let mut path = path;
                        path.push(imported);
                        let seen = self.rust_path(module, &path, &mut Trail::default());
                        as_files(seen)
                    }
                    seen => seen,
                }
            }
            Group::Python => {
                let source = self.source(file, import.source);
                let name = import.imported.map_or(NONE, |name| index.known(file, name));
                // `from package import module` reads the module.
                match self.name_in(&source, name, &mut Trail::default()) {
                    Seen::File(module) if imported != "*" => Seen::File(module),
                    _ => source,
                }
            }
            _ => self.source(file, import.source),
        }
    }

    /// Files of a package, without tests of Go.
    pub(crate) fn files_of_package(&self, seen: &Seen) -> Vec<u32> {
        match seen {
            Seen::GoPackage(at) => {
                let files = self.paths.go_packages[*at as usize].2.iter().copied();
                files
                    .filter(|file| !self.index.path(*file).ends_with("_test.go"))
                    .collect()
            }
            Seen::JavaPackage(name) => {
                let package = self.java_packages.get(name.as_str());
                let mut files: Vec<u32> = self
                    .index
                    .files_of(Group::Java)
                    .filter(|file| package.is_some() && self.package_of.get(file) == package)
                    .collect();
                files.sort_unstable();
                files
            }
            _ => Vec::new(),
        }
    }

    // ---- names in modules ------------------------------------------------

    /// What a module of JavaScript gives when it is used as one value.
    pub(crate) fn whole(&self, seen: Seen) -> Seen {
        let Seen::File(file) = &seen else {
            return seen;
        };
        if self.index.group(*file) != Group::JavaScript {
            return seen;
        }
        let names = ["default", "="].map(|name| self.index.name_id(name));
        let found = names.into_iter().find_map(|name| {
            let found = self.name_in(&seen, name, &mut Trail::default());
            matches!(found, Seen::Symbols(_)).then_some(found)
        });
        found.unwrap_or(seen)
    }

    /// Finds a name that a module gives to others.
    fn name_in(&self, module: &Seen, name: u32, trail: &mut Trail) -> Seen {
        match module {
            Seen::File(file) => match self.index.group(*file) {
                _ if self.index.facts(*file).is_none() => {
                    // Data has no names that code could hide in.
                    if self.index.files[*file as usize].words == Words::Complete {
                        Seen::Outside
                    } else {
                        open(OpenReason::NotRead)
                    }
                }
                Group::JavaScript => self.exported(*file, name, trail),
                Group::Python => self.in_python_file(*file, name, trail),
                _ => open(OpenReason::NotInModule),
            },
            Seen::Folder(_) => {
                let found = self.python_child(module, self.index.text(name));
                found.unwrap_or(open(OpenReason::NotInModule))
            }
            Seen::GoPackage(at) => {
                let found = self.in_package.list(*at, name);
                if found.is_empty() {
                    let folder = self.paths.go_packages[*at as usize].0.as_str();
                    return open(if self.unread_go.contains(folder) {
                        OpenReason::NotRead
                    } else {
                        OpenReason::NotInModule
                    });
                }
                Seen::Symbols(found)
            }
            Seen::JavaPackage(path) => self.java_child(path, self.index.text(name)),
            Seen::RustModule(at) => self.item_in(*at, name, trail),
            Seen::Outside => Seen::Outside,
            // A declared module. It may only add to one that is real.
            Seen::Symbols(blocks) => {
                let found = blocks
                    .iter()
                    .flat_map(|one| self.index.members.get(*one, name));
                let found: Vec<u32> = found.collect();
                if found.is_empty() {
                    Seen::Outside
                } else {
                    Seen::Symbols(found)
                }
            }
            Seen::Files(_) => open(OpenReason::ManyModules),
            Seen::Open(reason) => open(*reason),
            _ => open(OpenReason::NotInModule),
        }
    }

    /// Module or package in a package of Python. Its name need not be known as the
    /// name of anything else.
    fn python_child(&self, package: &Seen, name: &str) -> Option<Seen> {
        let path = match package {
            Seen::Folder(path) => path.as_str(),
            Seen::File(file) => {
                let path = self.index.path(*file);
                let ends = ["__init__.py", "__init__.pyi"];
                let is_package = ends.iter().any(|end| path.ends_with(end));
                is_package.then(|| folder(path))?
            }
            _ => return None,
        };
        let path = join(path, name).filter(|_| !name.is_empty())?;
        self.paths.python_at(&self.index, &path)
    }

    /// Type or package in a package of Java.
    fn java_child(&self, path: &str, text: &str) -> Seen {
        let package = self.java_packages.get(path);
        let name = self.index.name_id(text);
        let found = package.map_or_else(Vec::new, |at| self.in_package.list(*at, name));
        if !found.is_empty() {
            return Seen::Symbols(found);
        }
        let inner = format!("{path}.{text}");
        if self.java_prefixes.contains(inner.as_str()) {
            return Seen::JavaPackage(inner);
        }
        // By custom a small letter starts the name of a package. One that the
        // project does not have is from outside.
        if text.starts_with(char::is_lowercase) || package.is_none() {
            return Seen::Outside;
        }
        open(OpenReason::NotInModule)
    }

    /// What is said about a name that a file does not have.
    fn not_in(&self, file: u32) -> Seen {
        open(if self.index.files[file as usize].partly_read {
            OpenReason::NotRead
        } else {
            OpenReason::NotInModule
        })
    }

    fn exported(&self, file: u32, name: u32, trail: &mut Trail) -> Seen {
        let index = &self.index;
        let Some(facts) = index.facts(file) else {
            return open(OpenReason::NotRead);
        };
        if name == NONE {
            return self.stars_or(file, name, trail);
        }
        if !trail.enter(file, name) {
            return open(OpenReason::NotInModule);
        }
        let mut all = Collected::default();
        for at in index.exports.get(file, name) {
            all.add(self.exported_as(file, &facts.exports[at as usize], trail));
        }
        let own = index.top.get(file, name);
        let own = own.filter(|one| index.symbols[*one as usize].exported);
        let own: Vec<u32> = own.collect();
        if !own.is_empty() {
            all.add(Seen::Symbols(own));
        }
        // A name that is given by itself wins over `export *`.
        all.give(OpenReason::NotInModule)
            .unwrap_or_else(|| self.stars_or(file, name, trail))
    }

    /// What an export gives to others.
    pub(crate) fn given(&self, file: u32, export: &Export) -> Seen {
        self.exported_as(file, export, &mut Trail::default())
    }

    fn exported_as(&self, file: u32, export: &Export, trail: &mut Trail) -> Seen {
        let index = &self.index;
        let Some(local) = export.local else {
            // The value of an expression.
            return open(OpenReason::UnknownReceiver);
        };
        if let Some(source) = export.source {
            let source = self.source(file, source);
            let is_whole = index
                .facts(file)
                .is_some_and(|facts| facts.name(local) == "*");
            if is_whole {
                return source;
            }
            return self.name_in(&source, index.known(file, local), trail);
        }
        let local = index.known(file, local);
        let here = index.top.list(file, local);
        if !here.is_empty() {
            return Seen::Symbols(here);
        }
        match index.import_names.get(file, local).next() {
            Some(import) => self.imported(file, import, trail),
            None => self.not_in(file),
        }
    }

    fn stars_or(&self, file: u32, name: u32, trail: &mut Trail) -> Seen {
        let Some(facts) = self.index.facts(file) else {
            return open(OpenReason::NotRead);
        };
        let mut all = Collected::default();
        let is_default = self.index.text(name) == "default" && name != NONE;
        let whole = self.index.name_id("*");
        for at in self.index.exports.get(file, whole) {
            let export = &facts.exports[at as usize];
            let Some(source) = export.source.filter(|_| !is_default) else {
                continue;
            };
            let source = self.source(file, source);
            // A name that no file has can only come from outside.
            if name == NONE && matches!(source, Seen::File(_)) {
                continue;
            }
            all.add(self.name_in(&source, name, trail));
        }
        all.give(OpenReason::NotInModule)
            .unwrap_or_else(|| self.not_in(file))
    }

    fn in_python_file(&self, file: u32, name: u32, trail: &mut Trail) -> Seen {
        let index = &self.index;
        if name == NONE || !trail.enter(file, name) {
            return self.not_in(file);
        }
        let here = index.top.list(file, name);
        if !here.is_empty() {
            return Seen::Symbols(here);
        }
        if let Some(import) = index.import_names.get(file, name).last() {
            return self.imported(file, import, trail);
        }
        if let Some(found) = self.python_child(&Seen::File(file), index.text(name)) {
            return found;
        }
        let mut all = Collected::default();
        for star in self.stars(file) {
            let source = self.source(file, star.source);
            all.add(self.name_in(&source, name, trail));
        }
        all.give(OpenReason::NotInModule)
            .unwrap_or_else(|| self.not_in(file))
    }

    // ---- Rust ------------------------------------------------------------

    fn list_modules(&mut self) {
        let index = &self.index;
        for file in index.files_of(Group::Rust) {
            if index.facts(file).is_none() {
                continue;
            }
            self.file_modules.insert(file, self.modules.len() as u32);
            self.modules.push(Module {
                file,
                symbol: None,
                parent: None,
            });
        }
        let is_module = |one: &u32| {
            index.kind(*one) == SymbolKind::Module && index.group(index.file(*one)) == Group::Rust
        };
        let symbols = 0..index.symbols.len() as u32;
        let (inline, named): (Vec<u32>, Vec<u32>) = symbols.filter(is_module).partition(|one| {
            let one = index.symbols[*one as usize];
            one.body_start < one.end
        });
        for symbol in inline {
            self.symbol_modules
                .insert(symbol, self.modules.len() as u32);
            self.modules.push(Module {
                file: index.file(symbol),
                symbol: Some(symbol),
                parent: None,
            });
        }
        let holder = |symbol: u32| {
            let around = index.around(index.owner(symbol));
            let mut around = around.filter_map(|one| self.symbol_modules.get(&one).copied());
            let of_file = self.file_modules.get(&index.file(symbol)).copied();
            around.next().or(of_file)
        };
        let mut links = Vec::new();
        for (symbol, module) in &self.symbol_modules {
            links.push((*module, holder(*symbol)));
        }
        let mut children = Vec::new();
        for symbol in named {
            let found = self.module_file(symbol);
            if let Some(module) = found.and_then(|file| self.file_modules.get(&file)) {
                children.push((symbol, *module));
                links.push((*module, holder(symbol)));
            }
        }
        for (module, parent) in links {
            let module = &mut self.modules[module as usize];
            module.parent = module.parent.or(parent);
        }
        self.symbol_modules.extend(children);
        let (mut uses, mut stars) = (Vec::new(), Vec::new());
        for file in index.files_of(Group::Rust) {
            let Some(facts) = index.facts(file) else {
                continue;
            };
            for (at, import) in (0..).zip(&facts.imports) {
                let is_in_function = import.scope.is_some_and(|scope| {
                    let scope = index.around(Some(index.number(file, scope)));
                    let mut scope = scope.map(|one| index.kind(one));
                    scope.any(|kind| !is_space(kind))
                });
                if is_in_function {
                    continue;
                }
                let module = self.module_at(file, import.scope, import.place.start);
                if import.kind == ImportKind::Wildcard {
                    stars.push((module, 0, at));
                } else if let Some(local) = import.local {
                    uses.push((module, index.known(file, local), at));
                }
            }
        }
        self.uses = Pairs::new(uses);
        self.star_uses = Pairs::new(stars);
    }

    /// File of `mod name;`.
    fn module_file(&self, symbol: u32) -> Option<u32> {
        let index = &self.index;
        let path = index.path(index.file(symbol));
        let stem = path.rsplit('/').next()?.strip_suffix(".rs")?;
        let mut names: Vec<&str> = index
            .around(Some(symbol))
            .map(|one| index.text(index.name_of(one)).trim_start_matches("r#"))
            .collect();
        names.reverse();
        let inner = names.join("/");
        let here = folder(path);
        let below = join(here, stem)?;
        // The first file of a crate has its modules beside it, whatever its name.
        let folders = if matches!(stem, "mod" | "lib" | "main") {
            vec![here]
        } else {
            vec![below.as_str(), here]
        };
        folders.into_iter().find_map(|folder| {
            let path = join(folder, &inner)?;
            index
                .file_at(&format!("{path}.rs"))
                .or_else(|| index.file_at(&format!("{path}/mod.rs")))
                .filter(|found| *found != index.file(symbol))
        })
    }

    /// Module around a place.
    fn module_at(&self, file: u32, owner: Option<SymbolIndex>, start: u32) -> u32 {
        let around = self.around(file, At::new(owner, start));
        let mut around = around.filter_map(|one| {
            // `mod name;` has no place inside.
            let module = self.symbol_modules.get(&one)?;
            self.modules[*module as usize].symbol.map(|_| *module)
        });
        let of_file = self.file_modules.get(&file).copied();
        around.next().or(of_file).unwrap_or(0)
    }

    fn crate_of(&self, module: u32) -> u32 {
        let mut at = module;
        // Each step leads to another module, unless two name each other.
        for _ in 0..self.modules.len() {
            match self.modules[at as usize].parent {
                Some(parent) if parent != module => at = parent,
                _ => break,
            }
        }
        // A file that `#[path]` brings in looks like the first of a crate. The
        // real one stands above it.
        let path = self.index.path(self.modules[at as usize].file);
        let is_first = ["lib.rs", "main.rs", "build.rs"]
            .iter()
            .any(|name| path.ends_with(name))
            || path.contains("/bin/");
        if is_first {
            return at;
        }
        let mut here = folder(path);
        while !here.is_empty() {
            let names = ["lib.rs", "main.rs"].iter();
            let mut files = names.filter_map(|name| self.index.file_at(&format!("{here}/{name}")));
            let found = files.find_map(|file| self.file_modules.get(&file));
            if let Some(found) = found {
                return *found;
            }
            here = folder(here);
        }
        at
    }

    fn rust_path(&self, module: u32, path: &[&str], trail: &mut Trail) -> Seen {
        let Some((first, rest)) = path.split_first() else {
            return open(OpenReason::ModuleNotFound);
        };
        let mut seen = self.rust_first(module, first, trail);
        for step in rest {
            seen = match (&seen, *step) {
                (Seen::RustModule(at), "super") => self.parent_module(*at),
                (Seen::RustModule(at), name) => self.item_in(*at, self.index.name_id(name), trail),
                _ => self.step(&seen, step, Want::Space, 0).0,
            };
        }
        seen
    }

    fn parent_module(&self, module: u32) -> Seen {
        let parent = self.modules.get(module as usize).and_then(|one| one.parent);
        parent.map_or(open(OpenReason::ModuleNotFound), Seen::RustModule)
    }

    /// First step of a path: a word of the language, a name that is known here,
    /// or a crate.
    fn rust_first(&self, module: u32, first: &str, trail: &mut Trail) -> Seen {
        if self.modules.is_empty() {
            return open(OpenReason::ModuleNotFound);
        }
        match first {
            "crate" | "$crate" => return Seen::RustModule(self.crate_of(module)),
            "self" => return Seen::RustModule(module),
            "super" => return self.parent_module(module),
            _ => {}
        }
        let here = self.item_in(module, self.index.name_id(first), trail);
        if !matches!(here, Seen::Open(OpenReason::NotInModule)) {
            return here;
        }
        let from = self.index.path(self.modules[module as usize].file);
        match self.paths.crates_named(from, first) {
            [] => Seen::Outside,
            [one] => match self.file_modules.get(one) {
                Some(module) => Seen::RustModule(*module),
                None => open(OpenReason::NotRead),
            },
            many => Seen::Files(many.to_vec()),
        }
    }

    /// Finds an item of a module, its imports included.
    fn item_in(&self, module: u32, name: u32, trail: &mut Trail) -> Seen {
        let Some(one) = self.modules.get(module as usize) else {
            return open(OpenReason::NotInModule);
        };
        if name == NONE || !trail.enter(module, name) {
            return self.not_in(one.file);
        }
        let seen = self.item_of(one, module, name, trail);
        // The next import may ask for the same name on another way.
        trail.leave(module, name);
        seen
    }

    fn item_of(&self, one: &Module, module: u32, name: u32, trail: &mut Trail) -> Seen {
        let index = &self.index;
        let here = match one.symbol {
            Some(symbol) => index.members.list(symbol, name),
            None => index.top.list(one.file, name),
        };
        let here: Vec<u32> = here
            .into_iter()
            .filter(|one| index.kind(*one) != SymbolKind::Impl)
            .collect();
        let as_module = |one: u32| self.symbol_modules.get(&one).copied();
        match here.as_slice() {
            [] => {}
            [one] if index.kind(*one) == SymbolKind::Module => {
                let missing = open(OpenReason::ModuleNotFound);
                return as_module(*one).map_or(missing, Seen::RustModule);
            }
            _ => return Seen::Symbols(here),
        }
        let mut all = Collected::default();
        for at in self.uses.get(module, name) {
            all.add(self.imported(one.file, at, trail));
        }
        if let Some(seen) = all.give(OpenReason::NotInModule) {
            return seen;
        }
        let mut all = Collected::default();
        for at in self.star_uses.get(module, 0) {
            let source = self.imported(one.file, at, trail);
            all.add(match &source {
                Seen::RustModule(at) => self.item_in(*at, name, trail),
                Seen::Outside => Seen::Outside,
                _ => self.step(&source, index.text(name), Want::Value, 0).0,
            });
        }
        // A list from outside can hold any name, but then it is from outside.
        all.give(OpenReason::NotInModule)
            .filter(|seen| *seen != Seen::Outside)
            .unwrap_or_else(|| self.not_in(one.file))
    }

    fn visible_in_rust(
        &self,
        file: u32,
        name: u32,
        text: &str,
        want: Want,
        at: At,
    ) -> (Seen, Evidence) {
        let index = &self.index;
        let module = self.module_at(file, at.owner, at.start);
        if want == Want::Macro {
            // Macros are known by the order of the text, or in the whole crate.
            let all = index.free.get(Group::Rust as u32, name);
            let home = self.crate_of(module);
            let all: Vec<u32> = all
                .filter(|one| index.kind(*one) == SymbolKind::Macro)
                .filter(|one| {
                    let at = index.symbols[*one as usize].start;
                    self.crate_of(self.module_at(index.file(*one), None, at)) == home
                })
                .collect();
            if !all.is_empty() {
                return (Seen::Symbols(all), Evidence::SameSpace);
            }
        }
        let seen = self.rust_first(module, text, &mut Trail::default());
        let is_near = match &seen {
            Seen::Symbols(list) => list.iter().all(|one| {
                let at = index.symbols[*one as usize].start;
                self.module_at(index.file(*one), None, at) == module
            }),
            _ => false,
        };
        let evidence = if is_near {
            Evidence::SameSpace
        } else {
            Evidence::Import
        };
        (seen, evidence)
    }

    // ---- types -----------------------------------------------------------

    /// Says whether a symbol is of the kind that a place wants.
    fn fits(&self, symbol: u32, want: Want) -> bool {
        let group = self.index.group(self.index.file(symbol));
        let kind = self.index.kind(symbol);
        let has_no_value = group == Group::JavaScript
            && matches!(kind, SymbolKind::Interface | SymbolKind::TypeAlias);
        // In Java a field and a method can share a name.
        let is_apart = group == Group::Java && !is_type(kind);
        match want {
            Want::Type => is_type(kind) || (group == Group::Ruby && is_space(kind)),
            Want::Macro => kind == SymbolKind::Macro,
            Want::Space => !is_function(kind) && !has_no_value,
            Want::Value => !has_no_value && (!is_apart || !is_function(kind)),
            Want::Call => !has_no_value && !is_space(kind) && (!is_apart || is_function(kind)),
        }
    }

    /// Keeps the symbols that fit to what a place wants, if there are any.
    pub(crate) fn choose(&self, list: Vec<u32>, want: Want) -> Vec<u32> {
        if list.len() < 2 {
            return list;
        }
        let fits = |one: &u32| self.fits(*one, want);
        let fitting: Vec<u32> = list.iter().copied().filter(fits).collect();
        if fitting.is_empty() { list } else { fitting }
    }

    /// Says whether several symbols are one thing that stands at several places:
    /// a namespace, or a class of Ruby that is opened again.
    pub(crate) fn is_one_thing(&self, list: &[u32]) -> bool {
        let Some(first) = list.first() else {
            return false;
        };
        let is_ruby = self.index.group(self.index.file(*first)) == Group::Ruby;
        let part = |one: u32| {
            let names = self.index.around(Some(one));
            names
                .map(|one| self.index.name_of(one))
                .collect::<Vec<u32>>()
        };
        let named = part(*first);
        list.iter().all(|one| {
            let kind = self.index.kind(*one);
            (is_space(kind) || (is_ruby && kind == SymbolKind::Class)) && part(*one) == named
        })
    }

    /// Finds a member of a type, in the type or above it.
    fn member(&self, of: u32, name: u32, depth: u8) -> (Vec<u32>, Evidence, Passed) {
        let mut passed = Passed {
            depth,
            ..Passed::default()
        };
        let found = self.search(of, name, &mut passed);
        let evidence = if passed.outside || passed.unknown {
            Evidence::UncertainParent
        } else {
            Evidence::KnownType
        };
        (found, evidence, passed)
    }

    fn search(&self, of: u32, name: u32, passed: &mut Passed) -> Vec<u32> {
        let index = &self.index;
        if name == NONE || passed.types.contains(&of) || passed.types.len() > PARENT_LIMIT {
            return Vec::new();
        }
        passed.types.push(of);
        let mut found = index.members.list(of, name);
        if index.group(index.file(of)) == Group::Ruby {
            // The same class in other files.
            let same = index.free.get(Group::Ruby as u32, index.name_of(of));
            let same = same.filter(|one| *one != of && self.is_one_thing(&[of, *one]));
            found.extend(same.flat_map(|one| index.members.list(one, name)));
        }
        if found.is_empty() {
            let path = format!("{}.{}", index.part(of), index.text(name));
            found.extend(index.in_object(of, &path));
        }
        if !found.is_empty() {
            return found;
        }
        let one = index.symbols[of as usize];
        let is_alias = matches!(one.kind, SymbolKind::TypeAlias | SymbolKind::Typedef);
        if let Some(hint) = one.value_type.filter(|_| is_alias)
            && let Seen::Instance(real) =
                self.typed(index.file(of), hint, At::new(None, NONE), passed.depth + 1)
        {
            return self.search(real, name, passed);
        }
        // What an alias of TypeScript or Go stands for is not in the facts.
        passed.unknown |= is_alias;
        self.search_above(of, name, passed)
    }

    fn search_above(&self, of: u32, name: u32, passed: &mut Passed) -> Vec<u32> {
        for parent in self.parents.get(&of).into_iter().flatten() {
            match parent.what {
                ParentType::Known(parent) => {
                    let found = self.search(parent, name, passed);
                    if !found.is_empty() {
                        return found;
                    }
                }
                ParentType::Outside => passed.outside = true,
                ParentType::Unknown => passed.unknown = true,
            }
        }
        Vec::new()
    }

    /// Members of this name in each parent of a type, for what it takes over.
    pub(crate) fn members_above(&self, of: u32, name: u32) -> Vec<(HeritageKind, Vec<u32>)> {
        let parents = self.parents.get(&of).into_iter().flatten();
        parents
            .filter_map(|parent| {
                let ParentType::Known(at) = parent.what else {
                    return None;
                };
                let found = self.member(at, name, 0).0;
                (!found.is_empty()).then_some((parent.kind, found))
            })
            .collect()
    }

    /// Constructor of a type, which may be that of a parent.
    pub(crate) fn constructors(&self, of: u32) -> Vec<u32> {
        let index = &self.index;
        let own_name = index.name_of(of);
        let found = match index.group(index.file(of)) {
            Group::JavaScript => self.member(of, index.name_id("constructor"), 0).0,
            Group::Python => self.member(of, index.name_id("__init__"), 0).0,
            Group::Ruby => self.member(of, index.name_id("initialize"), 0).0,
            Group::Java | Group::C => index.members.list(of, own_name),
            _ => Vec::new(),
        };
        let found = found.into_iter();
        found
            .filter(|one| index.kind(*one) == SymbolKind::Constructor)
            .collect()
    }

    /// Value of the type that a hint names.
    pub(crate) fn typed(&self, file: u32, hint: TypeHint, at: At, depth: u8) -> Seen {
        let unknown = open(OpenReason::UnknownReceiver);
        let Some(facts) = self.index.facts(file).filter(|_| depth < TYPE_STEPS) else {
            return unknown;
        };
        let at = At { depth, ..at };
        let text = facts.name(hint.name);
        let group = self.index.group(file);
        let is_plain = |name: &str| {
            is_plain_type(group, name)
                && !self.index.free.has(group as u32, self.index.name_id(name))
        };
        if hint.origin == TypeOrigin::Returned {
            let (seen, _) = self.walk(file, hint.binding, text, Want::Call, at, depth);
            return match self.whole(seen) {
                Seen::Symbols(list) => match self.choose(list, Want::Call).as_slice() {
                    [one] => self.result_of(*one, depth),
                    _ => unknown,
                },
                // `Vec::new()` gives a `Vec`. Others can give back what is ours.
                Seen::Outside if group == Group::Rust => {
                    let mut path: Vec<&str> = steps(text).collect();
                    path.pop();
                    let of_plain = path.last().is_some_and(|name| is_plain(name));
                    if of_plain { Seen::Plain } else { unknown }
                }
                _ => unknown,
            };
        }
        if is_plain(last_step(text)) {
            return Seen::Plain;
        }
        let want = if hint.origin == TypeOrigin::Written {
            Want::Type
        } else {
            Want::Call
        };
        let (seen, _) = self.walk(file, hint.binding, text, want, at, depth);
        match self.whole(seen) {
            Seen::Symbols(list) => match self.choose(list, want).as_slice() {
                [one] => self.result_of(*one, depth),
                [one, ..] if group == Group::Ruby => Seen::Instance(*one),
                _ => unknown,
            },
            Seen::Outside | Seen::OutsideValue => Seen::OutsideValue,
            Seen::Plain => Seen::Plain,
            _ => unknown,
        }
    }

    /// What a call of a symbol gives.
    fn result_of(&self, symbol: u32, depth: u8) -> Seen {
        let one = self.index.symbols[symbol as usize];
        if is_type(one.kind) {
            return Seen::Instance(symbol);
        }
        let of_owner = self
            .index
            .owner(symbol)
            .filter(|_| one.kind == SymbolKind::Constructor);
        if let Some(owner) = of_owner {
            return Seen::Instance(self.own_type(owner));
        }
        match one.returns.filter(|_| is_function(one.kind)) {
            Some(hint) => {
                let at = At::new(None, one.start);
                self.typed(self.index.file(symbol), hint, at, depth + 1)
            }
            None => open(OpenReason::UnknownReceiver),
        }
    }

    /// Follows a path from the meaning of its first name.
    pub(crate) fn walk(
        &self,
        file: u32,
        binding: Binding,
        path: &str,
        want: Want,
        at: At,
        depth: u8,
    ) -> (Seen, Evidence) {
        let mut rest = steps(path).peekable();
        let first = rest.next().unwrap_or("");
        if rest.peek().is_none() {
            return self.plain(file, binding, first, want, at);
        }
        let (mut seen, mut evidence) = self.first(file, binding, first, at);
        while let Some(step) = rest.next() {
            let want = if rest.peek().is_some() {
                Want::Space
            } else {
                want
            };
            let (next, how) = self.step(&seen, step, want, depth);
            (seen, evidence) = (next, evidence.weaker(how));
        }
        (seen, evidence)
    }

    /// Meaning of a name that something stands behind.
    pub(crate) fn first(
        &self,
        file: u32,
        binding: Binding,
        first: &str,
        at: At,
    ) -> (Seen, Evidence) {
        if let Binding::OwnType(symbol) = binding {
            let symbol = self.own_type(self.index.number(file, symbol));
            let seen = if first == "super" {
                Seen::Parents(symbol)
            } else {
                Seen::Instance(symbol)
            };
            return (seen, Evidence::KnownType);
        }
        let (seen, evidence) = self.plain(file, binding, first, Want::Space, at);
        if binding == Binding::Unbound && seen == Seen::Outside && self.may_be_local(file, first) {
            return (open(OpenReason::UnknownReceiver), evidence);
        }
        (seen, evidence)
    }

    /// Says whether a name that nobody declares can still be a local one that the
    /// reader did not recognize, and not something from outside.
    fn may_be_local(&self, file: u32, name: &str) -> bool {
        let group = self.index.group(file);
        if name.starts_with(char::is_uppercase) || is_plain_type(group, name) {
            return false;
        }
        match group {
            Group::Python | Group::Ruby => true,
            Group::Rust => !self.paths.outside_crates.contains(name),
            // The name of a package from outside is only guessed.
            Group::Go => !self
                .index
                .facts(file)
                .is_some_and(|facts| facts.imports.iter().any(|one| one.guessed)),
            _ => false,
        }
    }

    /// Meaning of a name behind a dot.
    pub(crate) fn step(&self, seen: &Seen, text: &str, want: Want, depth: u8) -> (Seen, Evidence) {
        let index = &self.index;
        let name = index.name_id(text);
        let unknown = open(OpenReason::UnknownReceiver);
        let next = match seen {
            Seen::Symbols(list) => {
                let list = self.choose(list.clone(), Want::Space);
                match list.as_slice() {
                    [one] => return self.step_symbol(*one, name, text, want, depth),
                    many if self.is_one_thing(many) => {
                        let found = many.iter().flat_map(|one| index.members.list(*one, name));
                        let found: Vec<u32> = found.collect();
                        if found.is_empty() {
                            open(OpenReason::NotInModule)
                        } else {
                            Seen::Symbols(found)
                        }
                    }
                    _ => unknown,
                }
            }
            Seen::Instance(of) => return self.step_instance(*of, name, depth),
            Seen::Parents(of) => {
                let mut passed = Passed {
                    depth,
                    types: vec![*of],
                    ..Passed::default()
                };
                let found = self.search_above(*of, name, &mut passed);
                return (Self::found(found, &passed), Evidence::KnownType);
            }
            Seen::Object(beside, path) => {
                let path = format!("{path}.{text}");
                match index.in_object(*beside, &path) {
                    Some(found) => return (Seen::Symbols(vec![found]), Evidence::SameFile),
                    None if index.is_object(*beside, &path) => {
                        return (Seen::Object(*beside, path), Evidence::SameFile);
                    }
                    None => unknown,
                }
            }
            Seen::File(file) => {
                let found = self.name_in(seen, name, &mut Trail::default());
                if let (NONE, Some(child)) = (name, self.python_child(seen, text)) {
                    return (child, Evidence::Import);
                }
                let default = index.name_id("default");
                if found != open(OpenReason::NotInModule)
                    || index.group(*file) != Group::JavaScript
                    || name == default
                {
                    found
                } else {
                    // `module.exports = Shop` gives the members of `Shop`.
                    match self.name_in(seen, default, &mut Trail::default()) {
                        Seen::Symbols(list) if list.len() == 1 => {
                            return self.step_symbol(list[0], name, text, want, depth);
                        }
                        _ => found,
                    }
                }
            }
            Seen::Folder(_) => {
                let found = self.python_child(seen, text);
                found.unwrap_or(open(OpenReason::NotInModule))
            }
            Seen::JavaPackage(path) => self.java_child(path, text),
            Seen::GoPackage(_) | Seen::RustModule(_) | Seen::Files(_) => {
                self.name_in(seen, name, &mut Trail::default())
            }
            Seen::Outside => Seen::Outside,
            Seen::OutsideValue => Seen::OutsideValue,
            Seen::Plain => Seen::Plain,
            Seen::Shadowed => unknown,
            Seen::Open(reason) => open(*reason),
        };
        (next, Evidence::Import)
    }

    fn found(found: Vec<u32>, passed: &Passed) -> Seen {
        if !found.is_empty() {
            Seen::Symbols(found)
        } else if passed.unknown {
            open(OpenReason::UnknownParent)
        } else if passed.outside {
            Seen::OutsideValue
        } else {
            open(OpenReason::NotInType)
        }
    }

    fn step_instance(&self, of: u32, name: u32, depth: u8) -> (Seen, Evidence) {
        let (found, evidence, passed) = self.member(of, name, depth);
        if found.is_empty() && self.index.group(self.index.file(of)) == Group::Go {
            // An embedded type is a field with its name.
            let parents = self.parents.get(&of).into_iter().flatten();
            let mut field = parents.filter(|parent| parent.name == name && name != NONE);
            if let Some(parent) = field.next() {
                let seen = match parent.what {
                    ParentType::Known(parent) => Seen::Instance(parent),
                    ParentType::Outside => Seen::OutsideValue,
                    ParentType::Unknown => open(OpenReason::UnknownParent),
                };
                return (seen, Evidence::KnownType);
            }
        }
        (Self::found(found, &passed), evidence)
    }

    fn step_symbol(
        &self,
        one: u32,
        name: u32,
        text: &str,
        want: Want,
        depth: u8,
    ) -> (Seen, Evidence) {
        let index = &self.index;
        let kind = index.kind(one);
        if is_type(kind) {
            // `Shop.prototype.close` is a method of `Shop`.
            if text == "prototype" && index.group(index.file(one)) == Group::JavaScript {
                return (Seen::Instance(one), Evidence::KnownType);
            }
            return self.step_instance(one, name, depth);
        }
        if is_space(kind) {
            if let Some(module) = self.symbol_modules.get(&one) {
                let seen = self.item_in(*module, name, &mut Trail::default());
                return (seen, Evidence::SameSpace);
            }
            let found = self.choose(index.members.list(one, name), want);
            let seen = if found.is_empty() {
                open(OpenReason::NotInModule)
            } else {
                Seen::Symbols(found)
            };
            return (seen, Evidence::SameFile);
        }
        let path = format!("{}.{text}", index.part(one));
        if let Some(found) = index.in_object(one, &path) {
            return (Seen::Symbols(vec![found]), Evidence::SameFile);
        }
        if index.is_object(one, &path) {
            return (Seen::Object(one, path), Evidence::SameFile);
        }
        let of_enum = index
            .owner(one)
            .filter(|owner| kind == SymbolKind::Constant && index.kind(*owner) == SymbolKind::Enum);
        if let Some(owner) = of_enum {
            return self.step_instance(owner, name, depth);
        }
        let symbol = index.symbols[one as usize];
        let hint = match kind {
            // A getter reads like a property.
            SymbolKind::Method => symbol.returns,
            _ => symbol.value_type,
        };
        let at = At::new(None, symbol.start);
        match hint.map(|hint| self.typed(index.file(one), hint, at, depth + 1)) {
            Some(Seen::Instance(of)) => self.step_instance(of, name, depth + 1),
            Some(seen @ (Seen::OutsideValue | Seen::Plain)) => (seen, Evidence::KnownType),
            _ => (open(OpenReason::UnknownReceiver), Evidence::KnownType),
        }
    }
}

/// Answers of several modules to one question.
#[derive(Default)]
struct Collected {
    symbols: Vec<u32>,
    module: Option<Seen>,
    is_outside: bool,
    reason: Option<OpenReason>,
}

impl Collected {
    fn add(&mut self, seen: Seen) {
        match seen {
            Seen::Symbols(list) => self.symbols.extend(list),
            Seen::Outside => self.is_outside = true,
            Seen::Open(OpenReason::NotInModule | OpenReason::NotInType) => {}
            Seen::Open(reason) => self.reason = self.reason.or(Some(reason)),
            module => self.module = self.module.take().or(Some(module)),
        }
    }

    /// The common answer. `None` when every module was read and none has the
    /// name. `reason` is given when one that could not be read may have it.
    fn give(mut self, reason: OpenReason) -> Option<Seen> {
        self.symbols.sort_unstable();
        self.symbols.dedup();
        if !self.symbols.is_empty() {
            return Some(Seen::Symbols(self.symbols));
        }
        if self.module.is_some() {
            return self.module;
        }
        if let Some(found) = self.reason {
            let is_gap = matches!(found, OpenReason::NotRead | OpenReason::UnknownReceiver);
            return Some(open(if is_gap { found } else { reason }));
        }
        self.is_outside.then_some(Seen::Outside)
    }
}
