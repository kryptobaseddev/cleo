//! From names to edges: what each reference of a file means in the project.
//!
//! 1. `index` numbers all symbols and names.
//! 2. `paths` finds the files that imports name, by the settings of the project.
//! 3. `spaces` says what a name means: by the scopes of its file, by its imports,
//!    by what the language makes visible, and behind a dot by the type in front.
//! 4. `references` turns every reference into an edge, or keeps it open with the
//!    reason. `tables` does the same for SQL.
//!
//! Nothing is guessed. Two meanings are no meaning: the reference stays open and
//! names both.

mod index;
mod paths;
mod references;
mod spaces;
mod tables;

use std::fmt::Write as _;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;

use crate::facts::{FileFacts, Place, Symbol, SymbolKind};
use crate::words::Words;
use crate::{ScanError, ScanResult};
use index::{Group, Index, NONE};
use references::{Aim, Found, Key};
use spaces::Resolver;

/// A node of the graph. Files, symbols and schema objects are named by their
/// place in the scan.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Node {
    /// File: place in [`ScanResult::files`].
    File(u32),
    /// Symbol: file, and place in its list of symbols.
    Symbol(u32, u32),
    /// Schema object: file, and place in its list of objects.
    SqlObject(u32, u32),
    /// Folder: its path with a final slash.
    Folder(Box<str>),
    /// Module from outside of the project: its name as imported.
    OutsideModule(Box<str>),
    /// Parent of a type that is no type of the project, or not known for sure.
    UnknownParent(Box<str>),
}

/// Kind of an edge. The names are those of the graph store.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeKind {
    /// Folder to folder or file.
    Contains,
    /// File to each symbol in it.
    Defines,
    /// File to file or outside module, and to a symbol that it passes on.
    Imports,
    /// Call of a function, or making of a value of a type.
    Calls,
    /// Use of a property, constant, variable, table or type, or of a function
    /// as a value.
    Accesses,
    /// Type to a parent whose code it takes over.
    Extends,
    /// Type to a parent whose promise it keeps.
    Implements,
    /// Member that takes the place of one of a parent.
    MethodOverrides,
    /// Member that keeps the promise of an interface.
    MethodImplements,
    /// Type to a method.
    HasMethod,
    /// Type to a property.
    HasProperty,
    /// View or trigger to a table it reads or writes.
    Queries,
}

/// How an edge is known. This is the one table of confidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Evidence {
    /// It follows from where files and symbols stand.
    Structure,
    /// A path leads to a file of the project.
    FoundFile,
    /// An import names a module from outside.
    OutsideModule,
    /// The member stands in its type.
    Member,
    /// The scopes of the file say it.
    SameFile,
    /// The same package or module makes the name visible.
    SameSpace,
    /// An import or a path through a module leads to it.
    Import,
    /// A schema object of this name stands in another file.
    OtherFile,
    /// It is a member of the known type of the value in front of it.
    KnownType,
    /// The same, but a parent that comes before is not known.
    UncertainParent,
    /// It is the only one of this name in the project.
    OnlyName,
    /// A type of Go has every method of the interface.
    SameMethods,
    /// The parent is from outside, not found, or one of several.
    UnknownParent,
}

impl Evidence {
    /// How sure it is that the edge exists in the source, in hundredths.
    #[must_use]
    pub fn confidence(self) -> u8 {
        match self {
            Self::Structure | Self::FoundFile | Self::OutsideModule => 100,
            Self::Member => 99,
            Self::SameFile | Self::SameSpace => 95,
            Self::Import | Self::OtherFile => 90,
            Self::KnownType => 80,
            Self::UncertainParent | Self::OnlyName | Self::SameMethods | Self::UnknownParent => 50,
        }
    }

    /// The reason, for people.
    #[must_use]
    pub fn text(self) -> &'static str {
        match self {
            Self::Structure => "stands in it",
            Self::FoundFile => "the path leads to this file",
            Self::OutsideModule => "module from outside of the project",
            Self::Member => "member of the type",
            Self::SameFile => "found by the scopes of the file",
            Self::SameSpace => "visible in the same package or module",
            Self::Import => "found through an import",
            Self::OtherFile => "found by name in another file",
            Self::KnownType => "member of the known type of the value",
            Self::UncertainParent => "member of the type, but a parent before it is not known",
            Self::OnlyName => "the only one of this name in the project",
            Self::SameMethods => "has all methods of the interface",
            Self::UnknownParent => "the parent is not known for sure",
        }
    }

    /// The less certain of two steps.
    fn weaker(self, other: Self) -> Self {
        if other.confidence() < self.confidence() {
            other
        } else {
            self
        }
    }
}

/// An edge. There is one for each source, target and kind.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Edge {
    /// Place of the source in [`Graph::nodes`].
    pub source: u32,
    /// Place of the target in [`Graph::nodes`].
    pub target: u32,
    /// Kind.
    pub kind: EdgeKind,
    /// How it is known, of the surest place.
    pub evidence: Evidence,
    /// Number of places in the code that say it.
    pub places: u32,
    /// File of the first of the surest places.
    pub file: u32,
    /// That place. Empty for an edge that no single place says.
    pub place: Place,
}

impl Edge {
    /// The reason with the number of places, for people.
    #[must_use]
    pub fn reason(&self) -> String {
        let mut text = self.evidence.text().to_owned();
        if self.places > 1 {
            // Writing to a text cannot fail.
            let _ = write!(text, ", at {} places", self.places);
        }
        text
    }
}

/// Kind of a reference without an edge.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OpenKind {
    /// It can mean one of several symbols.
    Ambiguous,
    /// Nothing says what it means.
    Unresolved,
    /// It leads to a file that was not read whole.
    UnmodeledSource,
}

/// Why a reference has no edge.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenReason {
    /// Several symbols fit.
    ManySymbols,
    /// The path fits several files or packages.
    ManyModules,
    /// Nothing declares or imports the name where it stands.
    NoBinding,
    /// The type of the value in front is not known.
    UnknownReceiver,
    /// The type of the value in front is from outside. A type of the project may
    /// stand in for it.
    OutsideReceiver,
    /// The module has no such name.
    NotInModule,
    /// The type has no such member.
    NotInType,
    /// A parent of the type is not known, or what the type is another name of.
    UnknownParent,
    /// The import leads to no file.
    ModuleNotFound,
    /// The file was not read whole.
    NotRead,
}

impl OpenReason {
    /// Kind of reference that this reason makes.
    #[must_use]
    pub fn kind(self) -> OpenKind {
        match self {
            Self::ManySymbols | Self::ManyModules => OpenKind::Ambiguous,
            Self::NotRead => OpenKind::UnmodeledSource,
            _ => OpenKind::Unresolved,
        }
    }
}

/// A reference that has no edge, though the project has something of its name.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenReference {
    /// Name that is used: place in [`Graph::names`].
    pub name: u32,
    /// Node that uses it.
    pub source: u32,
    /// Kind of the edge that it would be.
    pub relation: EdgeKind,
    /// Why there is none.
    pub reason: OpenReason,
    /// What it may mean: place in [`Graph::candidates`].
    pub candidates: u32,
    /// Number of places with the same name, source and reason.
    pub places: u32,
    /// File of the first place.
    pub file: u32,
    /// First place.
    pub place: Place,
}

/// References of a file that are only counted, because they cannot hide a use.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    /// They lead to something outside of the project.
    pub external: u32,
    /// A local name hides what is outside of the function.
    pub shadowed: u32,
    /// Calls and accesses of something without a name.
    pub dynamic: u32,
    /// Nothing says what they mean, and the project has nothing of this name.
    pub unknown: u32,
}

/// Something about the project that could not be used.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gap {
    /// Path of the file.
    pub path: String,
    /// Reason, for people.
    pub reason: String,
}

/// All edges of a project. Numbers of nodes are places in [`Graph::nodes`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Graph {
    /// Files, symbols, schema objects, folders, outside modules and unknown
    /// parents, in this order. The first ones have the order of the scan.
    pub nodes: Vec<Node>,
    /// Edges, sorted by source, kind and target.
    pub edges: Vec<Edge>,
    /// References without an edge, sorted by name.
    pub open: Vec<OpenReference>,
    /// Names of open references and other names of symbols, sorted.
    pub names: Vec<Box<str>>,
    /// Lists of nodes that an open reference may mean.
    pub candidates: Vec<Vec<u32>>,
    /// Names under which others know a symbol, sorted: node and name.
    pub aliases: Vec<(u32, u32)>,
    /// Counts of each file, in the order of the scan.
    pub counts: Vec<Counts>,
    /// Settings that could not be read.
    pub gaps: Vec<Gap>,
}

/// Limits of a run.
#[derive(Clone, Copy, Default)]
pub struct ResolveOptions<'a> {
    /// Number of threads, 0 for one per core.
    pub threads: usize,
    /// Stops the run when it becomes true.
    pub cancel: Option<&'a AtomicBool>,
    /// Stops the run at this time.
    pub deadline: Option<Instant>,
}

/// What could hide a use of a symbol. Only when it is clear may an answer say
/// that nobody uses it, and even then only as far as code can be read.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Doubts {
    /// Open references that may mean it: places in [`Graph::open`].
    pub open: Vec<u32>,
    /// Files that were not read whole and hold its name.
    pub files: Vec<u32>,
    /// Files of which nothing is known. They could hold any name.
    pub unknown_files: Vec<u32>,
    /// Members of parents and interfaces, and other declarations of the same
    /// thing. Who uses one of them may use this one.
    pub through: Vec<u32>,
    /// A parent of its type is not known or from outside, and may call it.
    pub has_outside_parent: bool,
    /// Uses that the reader of its language does not see.
    pub unread: Vec<&'static str>,
}

impl Doubts {
    /// Says whether nothing is left that could hide a use.
    #[must_use]
    pub fn is_clear(&self) -> bool {
        self.open.is_empty()
            && self.files.is_empty()
            && self.unknown_files.is_empty()
            && self.through.is_empty()
            && !self.has_outside_parent
            && self.unread.is_empty()
    }
}

/// What a name of a symbol is called elsewhere.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Shape {
    Type,
    Member,
    Free,
}

impl Graph {
    /// Stable id of a node.
    #[must_use]
    pub fn id(&self, scan: &ScanResult, node: u32) -> String {
        let file = |at: u32| scan.files.get(at as usize);
        let found = match self.nodes.get(node as usize) {
            Some(Node::File(at)) => file(*at).map(|file| file.path.clone()),
            Some(Node::Symbol(at, symbol)) => file(*at).and_then(|file| {
                let facts = file.facts.as_ref()?;
                Some(facts.symbol_id(&file.path, *symbol))
            }),
            Some(Node::SqlObject(at, object)) => file(*at).and_then(|file| {
                let sql = file.facts.as_ref()?.sql.as_ref()?;
                Some(sql.objects.get(*object as usize)?.id(&file.path))
            }),
            Some(Node::Folder(path)) => Some(path.to_string()),
            Some(Node::OutsideModule(name)) => Some(format!("module:{name}")),
            Some(Node::UnknownParent(name)) => Some(format!("__heritage__{name}")),
            None => None,
        };
        found.unwrap_or_default()
    }

    /// Finds the node with an id. It looks at all of them.
    #[must_use]
    pub fn node(&self, scan: &ScanResult, id: &str) -> Option<u32> {
        (0..self.nodes.len() as u32).find(|node| self.id(scan, *node) == id)
    }

    /// Edges that start at a node.
    #[must_use]
    pub fn edges_from(&self, node: u32) -> &[Edge] {
        let from = self.edges.partition_point(|edge| edge.source < node);
        let to = self.edges.partition_point(|edge| edge.source <= node);
        &self.edges[from..to]
    }

    /// Names with which code can mean a symbol: its own, those under which other
    /// files pass it on, and the type for a constructor. The default of a module
    /// has the name of its file, since an import need not say another one.
    #[must_use]
    pub fn names_of(&self, scan: &ScanResult, node: u32) -> Vec<String> {
        let mut names = FxHashSet::default();
        let Some(Node::Symbol(at, symbol)) = self.nodes.get(node as usize) else {
            if let Some(Node::SqlObject(at, object)) = self.nodes.get(node as usize) {
                let facts = scan
                    .files
                    .get(*at as usize)
                    .and_then(|file| file.facts.as_ref());
                let sql = facts.and_then(|facts| facts.sql.as_ref());
                let object = sql.and_then(|sql| sql.objects.get(*object as usize));
                names.extend(object.map(|object| object.name.to_lowercase()));
            }
            return names.into_iter().collect();
        };
        let Some(file) = scan.files.get(*at as usize) else {
            return Vec::new();
        };
        let Some(facts) = &file.facts else {
            return Vec::new();
        };
        let Some(one) = facts.symbols.get(*symbol as usize) else {
            return Vec::new();
        };
        let mut add = |name: &str, node: u32| {
            names.insert(name.to_owned());
            let from = self.aliases.partition_point(|alias| alias.0 < node);
            let others = self.aliases[from..]
                .iter()
                .take_while(|alias| alias.0 == node);
            for alias in others {
                names.extend(self.names.get(alias.1 as usize).map(ToString::to_string));
            }
        };
        add(facts.name(one.name), node);
        if one.kind == SymbolKind::Constructor
            && let Some(owner) = one.owner
        {
            let before = node - symbol;
            let name = facts.symbols.get(owner as usize).map(|owner| owner.name);
            add(name.map_or("", |name| facts.name(name)), before + owner);
        }
        if names.contains("default") {
            names.extend(name_of_path(&file.path).map(str::to_owned));
        }
        let mut names: Vec<String> = names.into_iter().filter(|name| !name.is_empty()).collect();
        names.sort_unstable();
        names
    }

    /// Lists what could hide a use of a symbol or schema object.
    #[must_use]
    pub fn doubts(&self, scan: &ScanResult, node: u32) -> Doubts {
        let mut doubts = Doubts::default();
        let Some(at) = self.file_of(node) else {
            return doubts;
        };
        let Some(file) = scan.files.get(at as usize) else {
            return doubts;
        };
        let group = Group::of(file.language.as_deref());
        let names = self.names_of(scan, node);
        let own_name = self.symbol(scan, node).map(|(name, _)| name);
        let is_same = |other: u32| {
            let other = scan.files.get(other as usize);
            other.is_some_and(|other| Group::of(other.language.as_deref()) == group)
        };
        for name in &names {
            let Ok(number) = self
                .names
                .binary_search_by(|one| (**one).cmp(name.as_str()))
            else {
                continue;
            };
            let number = number as u32;
            let from = self.open.partition_point(|one| one.name < number);
            let to = self.open.partition_point(|one| one.name <= number);
            let all = (from as u32..to as u32).zip(&self.open[from..to]);
            // The lists hold what has the name itself, not what is passed on
            // under it.
            let is_own = Some(name.as_str()) == own_name;
            let mine = all.filter(|(_, one)| {
                is_same(one.file)
                    && (!is_own
                        || one.reason == OpenReason::ManyModules
                        || self.may_mean(one, node))
            });
            doubts.open.extend(mine.map(|(at, _)| at));
        }
        for (at, file) in (0..).zip(&scan.files) {
            match &file.words {
                Words::Complete => {}
                Words::Unknown => doubts.unknown_files.push(at),
                words if names.iter().any(|name| words.may_hold(name)) => doubts.files.push(at),
                Words::Listed(_) => {}
            }
        }
        self.add_relatives(scan, node, group, &mut doubts);
        doubts
    }

    fn may_mean(&self, one: &OpenReference, node: u32) -> bool {
        let list = self.candidates.get(one.candidates as usize);
        list.is_some_and(|list| list.contains(&node))
    }

    fn file_of(&self, node: u32) -> Option<u32> {
        match self.nodes.get(node as usize)? {
            Node::File(file) | Node::Symbol(file, _) | Node::SqlObject(file, _) => Some(*file),
            _ => None,
        }
    }

    fn facts_symbol<'s>(
        &self,
        scan: &'s ScanResult,
        node: u32,
    ) -> Option<(&'s FileFacts, &'s Symbol)> {
        let Node::Symbol(file, symbol) = self.nodes.get(node as usize)? else {
            return None;
        };
        let facts = scan.files.get(*file as usize)?.facts.as_ref()?;
        Some((facts, facts.symbols.get(*symbol as usize)?))
    }

    fn symbol<'s>(&self, scan: &'s ScanResult, node: u32) -> Option<(&'s str, SymbolKind)> {
        let (facts, symbol) = self.facts_symbol(scan, node)?;
        Some((facts.name(symbol.name), symbol.kind))
    }

    /// Adds what the edges around a symbol say about hidden uses.
    fn add_relatives(&self, scan: &ScanResult, node: u32, group: Group, doubts: &mut Doubts) {
        let Some((name, kind)) = self.symbol(scan, node) else {
            return;
        };
        let is_near = |other: u32| {
            let other = self
                .file_of(other)
                .and_then(|at| scan.files.get(at as usize));
            other.is_some_and(|other| Group::of(other.language.as_deref()) == group)
        };
        let same: FxHashSet<u32> = (0..self.nodes.len() as u32)
            .filter(|other| self.symbol(scan, *other).is_some_and(|one| one.0 == name))
            .filter(|other| is_near(*other))
            .collect();
        let of_type = |kind| matches!(kind, EdgeKind::HasMethod | EdgeKind::HasProperty);
        let owners: FxHashMap<u32, u32> = self
            .edges
            .iter()
            .filter(|edge| of_type(edge.kind) && same.contains(&edge.target))
            .map(|edge| (edge.target, edge.source))
            .collect();
        let owner = owners.get(&node).copied();
        let in_object = self
            .facts_symbol(scan, node)
            .is_some_and(|one| one.1.in_object);
        let shape = match owner {
            _ if in_object => Shape::Member,
            _ if spaces::is_type(kind) => Shape::Type,
            Some(_) => Shape::Member,
            None => Shape::Free,
        };
        let is_kept = |kind| matches!(kind, EdgeKind::MethodOverrides | EdgeKind::MethodImplements);
        let above = self
            .edges_from(node)
            .iter()
            .filter(|edge| is_kept(edge.kind));
        doubts.through.extend(above.map(|edge| edge.target));
        let mut open: Vec<u32> = owner.into_iter().collect();
        let mut seen = FxHashSet::default();
        while let Some(at) = open.pop() {
            if !seen.insert(at) {
                continue;
            }
            for edge in self.edges_from(at) {
                if matches!(edge.kind, EdgeKind::Extends | EdgeKind::Implements) {
                    let target = self.nodes.get(edge.target as usize);
                    let is_unknown = matches!(target, Some(Node::UnknownParent(_)));
                    doubts.has_outside_parent |= is_unknown;
                    open.push(edge.target);
                }
            }
        }
        // Without a word in the code a type can stand in for an interface.
        let is_loose = matches!(group, Group::JavaScript | Group::Go | Group::Python);
        let of_interface = |other: u32| {
            let owner = owners
                .get(&other)
                .and_then(|owner| self.symbol(scan, *owner));
            owner.is_some_and(|(_, kind)| kind == SymbolKind::Interface)
        };
        let may_stand_in = shape == Shape::Member && is_loose;
        // In C a header announces what another file defines. In TypeScript a file
        // of types does so for the one of the same name.
        let path = |node: u32| {
            let file = self
                .file_of(node)
                .and_then(|at| scan.files.get(at as usize));
            file.map_or("", |file| file.path.as_str())
        };
        let is_beside = |other: u32| {
            let (one, other) = (path(node), path(other));
            one != other && paths::without_ending(one) == paths::without_ending(other)
        };
        let is_announced = shape != Shape::Member;
        doubts.through.extend(same.iter().copied().filter(|other| {
            let is_twin = is_announced
                && (group == Group::C || (group == Group::JavaScript && is_beside(*other)))
                && !owners.contains_key(other)
                && self.symbol(scan, *other).is_some_and(|one| one.1 == kind);
            *other != node && (is_twin || (may_stand_in && of_interface(*other)))
        }));
        doubts.through.sort_unstable();
        doubts.through.dedup();
        doubts.unread.extend(unread(group, shape, kind));
    }
}

/// Uses that no reader of the language records.
fn unread(group: Group, shape: Shape, kind: SymbolKind) -> Option<&'static str> {
    match (group, shape) {
        (Group::C | Group::Ruby, Shape::Type) => Some("Uses of types are not read"),
        (Group::JavaScript, Shape::Member) if kind == SymbolKind::Property => {
            Some("Keys of object literals are not read as uses of a property")
        }
        (Group::JavaScript, Shape::Member)
            if matches!(kind, SymbolKind::Function | SymbolKind::Class) =>
        {
            Some("A function in an object can be called through the object")
        }
        (Group::Python, Shape::Member) if kind == SymbolKind::Property => {
            Some("Names of arguments are not read as uses of a property")
        }
        (Group::Rust, Shape::Free) if kind == SymbolKind::Module => {
            Some("A path through a module counts for its file and not for the module")
        }
        (Group::Rust, Shape::Member) if kind == SymbolKind::Property => {
            Some("Fields in struct literals, in patterns and inside of macros are not read")
        }
        (Group::C, Shape::Member) if kind == SymbolKind::Property => {
            Some("Fields in initializers are not read")
        }
        (Group::Java, Shape::Member) if kind == SymbolKind::Method => {
            Some("Names of values in annotations are not read")
        }
        (Group::Ruby, Shape::Member | Shape::Free) => {
            Some("Names that are written as symbols are not read")
        }
        _ => None,
    }
}

/// Name that a module has by its path: `index` and its like stand for their
/// folder.
fn name_of_path(path: &str) -> Option<&str> {
    let mut steps = path.rsplit('/');
    let stem = steps.next()?.split('.').next()?;
    if matches!(stem, "index" | "main" | "mod") {
        steps.next().or(Some(stem))
    } else {
        Some(stem)
    }
}

/// What the first name of a reference, or a name behind a dot, leads to.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Seen {
    /// These symbols. More than one is ambiguous.
    Symbols(Vec<u32>),
    /// A value of this type.
    Instance(u32),
    /// The parents of this type: `super`.
    Parents(u32),
    /// A path in the object of a constant.
    Object(u32, String),
    /// A file as a module.
    File(u32),
    /// Several files fit.
    Files(Vec<u32>),
    /// A package of Python without a file of its own.
    Folder(String),
    /// A package of Go.
    GoPackage(u32),
    /// A package of Java, or the first steps of one.
    JavaPackage(String),
    /// A module of Rust.
    RustModule(u32),
    /// Something from outside of the project.
    Outside,
    /// A value of a type from outside.
    OutsideValue,
    /// A value of a type of the language.
    Plain,
    /// A local name.
    Shadowed,
    /// Nothing that can be said.
    Open(OpenReason),
}

/// Turns the references of all files into edges.
///
/// It looks at every file each time. One new name can change what a name means
/// in a file that did not change: by `export *`, in a package of Go or Java, or
/// because there are two now. So only the reading of files is kept between runs.
///
/// Settings such as `tsconfig.json` are read again below `root`. When one has
/// changed since the scan, it is not used, and is named in [`Graph::gaps`].
///
/// # Errors
///
/// [`ScanError::Cancelled`] and [`ScanError::Deadline`] when the host ends the
/// run, [`ScanError::Threads`] when no threads could be started.
pub fn resolve(
    root: &Path,
    scan: &ScanResult,
    options: &ResolveOptions<'_>,
) -> Result<Graph, ScanError> {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(options.threads)
        .build()
        .map_err(|error| ScanError::Threads {
            message: error.to_string(),
        })?;
    pool.install(|| resolve_in_pool(root, scan, options))
}

fn stop_reason(options: &ResolveOptions<'_>) -> Option<ScanError> {
    let is_cancelled = options
        .cancel
        .is_some_and(|cancel| cancel.load(Ordering::Relaxed));
    let is_late = options
        .deadline
        .is_some_and(|deadline| Instant::now() >= deadline);
    if is_cancelled {
        Some(ScanError::Cancelled)
    } else {
        is_late.then_some(ScanError::Deadline)
    }
}

fn resolve_in_pool(
    root: &Path,
    scan: &ScanResult,
    options: &ResolveOptions<'_>,
) -> Result<Graph, ScanError> {
    let check = || stop_reason(options).map_or(Ok(()), Err);
    let is_over = || stop_reason(options).is_some();
    let index = Index::new(scan);
    check()?;
    let paths = paths::Paths::read(root, &index);
    check()?;
    let resolver = Resolver::new(index, paths, &is_over);
    check()?;
    let files = (0..scan.files.len() as u32).into_par_iter();
    let found: Vec<Found<'_>> = files
        .with_max_len(16)
        .map(|file| {
            if is_over() {
                Found::default()
            } else {
                references::of_file(&resolver, file)
            }
        })
        .collect();
    check()?;
    let inherited = references::inherited(&resolver);
    let tables = tables::read(&resolver);
    check()?;
    let graph = assemble(scan, &resolver, found, [inherited, tables]);
    check()?;
    Ok(graph)
}

/// Gives every node a number and joins the edges of all files.
fn assemble<'s>(
    scan: &ScanResult,
    resolver: &Resolver<'_>,
    mut found: Vec<Found<'s>>,
    more: [Found<'s>; 2],
) -> Graph {
    let index = &resolver.index;
    let counts: Vec<Counts> = found.iter().map(|one| one.counts).collect();
    found.extend(more);
    let mut nodes = nodes_of(scan);
    let first_symbol = scan.files.len() as u32;
    let first_object = first_symbol + index.symbols.len() as u32;
    let mut numbers: FxHashMap<Node, u32> = FxHashMap::default();
    let mut named: Vec<Node> = folders_of(scan);
    let outside = found.iter().flat_map(|one| &one.edges);
    named.extend(outside.filter_map(|edge| match &edge.target {
        Aim::Outside(name) => Some(Node::OutsideModule(name.as_str().into())),
        Aim::Parent(name) => Some(Node::UnknownParent(name.as_str().into())),
        _ => None,
    }));
    named.sort_unstable();
    named.dedup();
    for node in named {
        numbers.insert(node.clone(), nodes.len() as u32);
        nodes.push(node);
    }
    let number = |aim: &Aim| match aim {
        Aim::File(file) => *file,
        Aim::Symbol(symbol) => first_symbol + symbol,
        Aim::Object(object) => first_object + object,
        Aim::Outside(name) => numbers[&Node::OutsideModule(name.as_str().into())],
        Aim::Parent(name) => numbers[&Node::UnknownParent(name.as_str().into())],
    };
    let mut edges = structure(scan, resolver, &numbers);
    edges.reserve(found.iter().map(|one| one.edges.len()).sum());
    for edge in found
        .iter_mut()
        .flat_map(|one| std::mem::take(&mut one.edges))
    {
        edges.push(Edge {
            source: number(&edge.source),
            target: number(&edge.target),
            kind: edge.kind,
            evidence: edge.evidence,
            places: edge.places,
            file: edge.file,
            place: edge.place,
        });
    }
    join_edges(&mut edges);

    let open_names = found.iter().flat_map(|one| &one.open);
    let other_names = found.iter().flat_map(|one| &one.aliases);
    let mut texts: Vec<&str> = open_names
        .map(|open| &*open.key.name)
        .chain(other_names.map(|alias| &*alias.1))
        .collect();
    texts.par_sort_unstable();
    texts.dedup();
    let name_of = |text: &str| texts.binary_search(&text).map_or(NONE, |at| at as u32);
    let mut aliases: Vec<(u32, u32)> = found
        .iter()
        .flat_map(|one| &one.aliases)
        .map(|(aim, name)| (number(aim), name_of(name)))
        .collect();
    aliases.sort_unstable();
    aliases.dedup();
    let mut lists = Lists::default();
    let mut open = Vec::new();
    for one in found.iter().flat_map(|one| &one.open) {
        let key = &one.key;
        let candidates = match &one.candidates {
            Some(list) => lists.add(list.iter().map(number).collect()),
            None => lists.by_name(resolver, first_symbol, key, one.file),
        };
        open.push(OpenReference {
            name: name_of(&key.name),
            source: number(&key.source),
            relation: key.relation,
            reason: key.reason,
            candidates,
            places: one.places,
            file: one.file,
            place: one.place,
        });
    }
    open.par_sort_unstable_by_key(|one| {
        let place = (one.file, one.place.start);
        (
            one.name,
            one.source,
            one.relation,
            one.reason,
            one.candidates,
            place,
        )
    });
    Graph {
        nodes,
        edges,
        open,
        names: texts.into_iter().map(Box::from).collect(),
        candidates: lists.all,
        aliases,
        counts,
        gaps: resolver.paths.gaps.clone(),
    }
}

/// Lists of candidates, each once.
#[derive(Default)]
struct Lists {
    all: Vec<Vec<u32>>,
    numbers: FxHashMap<Vec<u32>, u32>,
    named: FxHashMap<(Group, u32, bool), u32>,
}

impl Lists {
    fn add(&mut self, list: Vec<u32>) -> u32 {
        if let Some(number) = self.numbers.get(&list) {
            return *number;
        }
        let number = self.all.len() as u32;
        self.all.push(list.clone());
        self.numbers.insert(list, number);
        number
    }

    /// Everything of the name that the language could mean.
    fn by_name(&mut self, resolver: &Resolver<'_>, first: u32, key: &Key<'_>, file: u32) -> u32 {
        let index = &resolver.index;
        let group = index.group(file);
        let name = index.name_id(&key.name);
        if let Some(number) = self.named.get(&(group, name, key.is_plain)) {
            return *number;
        }
        let table = if key.is_plain {
            &index.free
        } else {
            &index.named
        };
        let list = table.get(group as u32, name).map(|symbol| first + symbol);
        let number = self.add(list.collect());
        self.named.insert((group, name, key.is_plain), number);
        number
    }
}

fn nodes_of(scan: &ScanResult) -> Vec<Node> {
    let mut nodes: Vec<Node> = (0..scan.files.len() as u32).map(Node::File).collect();
    for (at, file) in (0..).zip(&scan.files) {
        let count = file.facts.as_ref().map_or(0, |facts| facts.symbols.len());
        nodes.extend((0..count as u32).map(|symbol| Node::Symbol(at, symbol)));
    }
    for (at, file) in (0..).zip(&scan.files) {
        let sql = file.facts.as_ref().and_then(|facts| facts.sql.as_ref());
        let count = sql.map_or(0, |sql| sql.objects.len());
        nodes.extend((0..count as u32).map(|object| Node::SqlObject(at, object)));
    }
    nodes
}

fn folder_node(path: &str) -> Node {
    Node::Folder(format!("{path}/").into())
}

fn folders_of(scan: &ScanResult) -> Vec<Node> {
    let mut seen: FxHashSet<&str> = FxHashSet::default();
    for file in &scan.files {
        let mut path = paths::folder(&file.path);
        while !path.is_empty() && seen.insert(path) {
            path = paths::folder(path);
        }
    }
    seen.into_iter().map(folder_node).collect()
}

/// Edges that follow from where things stand.
fn structure(
    scan: &ScanResult,
    resolver: &Resolver<'_>,
    folders: &FxHashMap<Node, u32>,
) -> Vec<Edge> {
    let index = &resolver.index;
    let edge = |source, target, kind, evidence, file| Edge {
        source,
        target,
        kind,
        evidence,
        places: 1,
        file,
        place: Place::default(),
    };
    let mut edges = Vec::new();
    for (at, file) in (0..).zip(&scan.files) {
        let folder = folders.get(&folder_node(paths::folder(&file.path)));
        let kind = EdgeKind::Contains;
        edges.extend(folder.map(|folder| edge(*folder, at, kind, Evidence::Structure, at)));
    }
    for (node, number) in folders {
        let Node::Folder(path) = node else { continue };
        let above = paths::folder(path.trim_end_matches('/'));
        let above = folders.get(&folder_node(above));
        let kind = EdgeKind::Contains;
        edges.extend(above.map(|above| edge(*above, *number, kind, Evidence::Structure, 0)));
    }
    let first = scan.files.len() as u32;
    for symbol in 0..index.symbols.len() as u32 {
        let file = index.file(symbol);
        let target = first + symbol;
        edges.push(edge(
            file,
            target,
            EdgeKind::Defines,
            Evidence::Structure,
            file,
        ));
        let kind = match index.kind(symbol) {
            SymbolKind::Method | SymbolKind::Constructor => EdgeKind::HasMethod,
            SymbolKind::Property => EdgeKind::HasProperty,
            _ => continue,
        };
        if let Some(owner) = index.owner(symbol) {
            edges.push(edge(first + owner, target, kind, Evidence::Member, file));
        }
    }
    let objects = first + index.symbols.len() as u32;
    let sql = (0..).zip(&scan.files).flat_map(|(at, file)| {
        let sql = file.facts.as_ref().and_then(|facts| facts.sql.as_ref());
        std::iter::repeat_n(at, sql.map_or(0, |sql| sql.objects.len()))
    });
    for (object, file) in (objects..).zip(sql) {
        edges.push(edge(
            file,
            object,
            EdgeKind::Defines,
            Evidence::Structure,
            file,
        ));
    }
    edges
}

/// Makes one edge of those with the same ends and kind. The surest stays, and of
/// equally sure ones the first in the code.
fn join_edges(edges: &mut Vec<Edge>) {
    edges.par_sort_unstable_by_key(|edge| {
        let doubt = 100 - edge.evidence.confidence();
        let place = (edge.file, edge.place.start, edge.place.end);
        (
            edge.source,
            edge.kind,
            edge.target,
            doubt,
            edge.evidence,
            place,
        )
    });
    edges.dedup_by(|next, kept| {
        let is_same =
            (next.source, next.kind, next.target) == (kept.source, kept.kind, kept.target);
        if is_same {
            kept.places += next.places;
        }
        is_same
    });
    edges.shrink_to_fit();
}
