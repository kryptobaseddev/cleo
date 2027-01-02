//! What could hide a use, so that "nobody" is only said when nothing is left.

use rustc_hash::{FxHashMap, FxHashSet};

use super::index::Group;
use super::{Edge, EdgeKind, Graph, Node, OpenReason, OpenReference, Reach, paths, spaces};
use crate::ScanResult;
use crate::evidence::{FileStatus, Role};
use crate::facts::{FileFacts, Symbol, SymbolKind, TypeUseKind};
use crate::words::Words;

/// What could hide a use of a symbol. Only when it is clear may an answer say
/// that nobody uses it, and even then only as far as code can be read.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Doubts {
    /// Open references that may mean it: places in [`Graph::open`].
    pub open: Vec<u32>,
    /// Files that no reader has read whole and that hold its name.
    pub files: Vec<u32>,
    /// Files whose words could not be known. They could hold any name, so they
    /// are the same for every symbol.
    pub unknown_files: Vec<u32>,
    /// Uses that only the running program knows and that can reach it: places in
    /// [`Graph::dynamic`].
    pub dynamic: Vec<u32>,
    /// Files of its language where its name stands alone in a text, as in
    /// `Pick<Shop, 'sell'>` or a list of handlers.
    pub texts: Vec<u32>,
    /// It has a decorator, annotation or attribute, or its type has one. Who
    /// reads that may call it.
    pub is_decorated: bool,
    /// Members of parents and interfaces, and other declarations of the same
    /// thing. Who uses one of them may use this one.
    pub through: Vec<u32>,
    /// A parent of its type is not known or from outside, and may call it.
    pub has_outside_parent: bool,
    /// Uses that the reader of its language does not see.
    pub unread: Vec<&'static str>,
    /// Texts for people that hold its name. They mention it and do not use it,
    /// so they are no doubt.
    pub mentions: Vec<u32>,
}

impl Doubts {
    /// Says whether nothing is left that could hide a use.
    #[must_use]
    pub fn is_clear(&self) -> bool {
        self.unknown_files.is_empty() && self.is_clear_but_for_unknown_files()
    }

    /// The same, without the files that are a doubt for every symbol. An answer
    /// that rests on this has to name them.
    #[must_use]
    pub fn is_clear_but_for_unknown_files(&self) -> bool {
        self.open.is_empty()
            && self.files.is_empty()
            && self.dynamic.is_empty()
            && self.through.is_empty()
            && self.texts.is_empty()
            && !self.is_decorated
            && !self.has_outside_parent
            && self.unread.is_empty()
    }
}

/// Place of a symbol among others.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Shape {
    Type,
    Member,
    Free,
}

/// Answers questions about doubts. Making one looks at the whole graph, each
/// question only at what has the same name or file.
pub struct Asker<'g> {
    graph: &'g Graph,
    scan: &'g ScanResult,
    groups: Vec<Group>,
    /// Symbols by name.
    named: FxHashMap<&'g str, Vec<u32>>,
    /// Types of members.
    owners: FxHashMap<u32, u32>,
    /// Dynamic uses by the file they can reach.
    by_file: FxHashMap<u32, Vec<u32>>,
    /// Dynamic uses by the type they can reach.
    by_type: FxHashMap<u32, Vec<u32>>,
    /// Files with words that no facts cover.
    worded: Vec<u32>,
    /// All words of these files together: most names are in none.
    all_words: Words,
    unknown_files: Vec<u32>,
    /// Files by a name that stands alone in a text.
    texts: FxHashMap<&'g str, Vec<u32>>,
    decorated: FxHashSet<u32>,
}

/// Decorators and annotations that only say something to a compiler or reader.
const PLAIN_DECORATORS: &[&str] = &[
    "Override",
    "Deprecated",
    "SuppressWarnings",
    "FunctionalInterface",
    "SafeVarargs",
    "property",
    "staticmethod",
    "classmethod",
    "abstractmethod",
    "overload",
    "override",
    "final",
    "cached_property",
    "dataclass",
];

fn is_of_type(edge: &Edge) -> bool {
    matches!(edge.kind, EdgeKind::HasMethod | EdgeKind::HasProperty)
}

impl<'g> Asker<'g> {
    /// Prepares questions about a graph and the scan it was made from.
    #[must_use]
    pub fn new(graph: &'g Graph, scan: &'g ScanResult) -> Self {
        let mut asker = Self {
            graph,
            scan,
            groups: scan
                .files
                .iter()
                .map(|file| Group::of(file.language.as_deref()))
                .collect(),
            named: FxHashMap::default(),
            owners: FxHashMap::default(),
            by_file: FxHashMap::default(),
            by_type: FxHashMap::default(),
            worded: Vec::new(),
            all_words: Words::Complete,
            unknown_files: Vec::new(),
            texts: FxHashMap::default(),
            decorated: FxHashSet::default(),
        };
        for node in 0..graph.nodes.len() as u32 {
            if let Some((name, _)) = asker.symbol(node) {
                asker.named.entry(name).or_default().push(node);
            }
        }
        let members = graph.edges.iter().filter(|edge| is_of_type(edge));
        asker.owners = members.map(|edge| (edge.target, edge.source)).collect();
        for (at, one) in (0..).zip(&graph.dynamic) {
            match one.reach {
                Reach::Exports(list) | Reach::Members(list) | Reach::Everything(list) => {
                    let files = graph.file_lists.get(list as usize);
                    for file in files.into_iter().flatten() {
                        asker.by_file.entry(*file).or_default().push(at);
                    }
                }
                Reach::Type(of) => {
                    for above in asker.with_parents(of).0 {
                        asker.by_type.entry(above).or_default().push(at);
                    }
                }
            }
        }
        let mut all_words: FxHashSet<&str> = FxHashSet::default();
        for (at, file) in (0..).zip(&scan.files) {
            match &file.words {
                Words::Complete => {}
                Words::Unknown => asker.unknown_files.push(at),
                Words::Listed(words) => {
                    asker.worded.push(at);
                    all_words.extend(words.iter().map(AsRef::as_ref));
                }
            }
        }
        let mut all_words: Vec<Box<str>> = all_words.into_iter().map(Box::from).collect();
        all_words.sort_unstable();
        asker.all_words = Words::Listed(all_words);
        asker.read_facts();
        asker
    }

    /// Lists names in texts and decorated symbols.
    fn read_facts(&mut self) {
        // Symbols of a file are one behind the other among the nodes.
        let (graph, scan) = (self.graph, self.scan);
        let mut first = scan.files.len() as u32;
        for (at, file) in (0..).zip(&scan.files) {
            let Some(facts) = &file.facts else { continue };
            for name in &facts.texts {
                let name = facts.name(*name);
                let is_known = self.named.contains_key(name)
                    || graph
                        .names
                        .binary_search_by(|one| (**one).cmp(name))
                        .is_ok();
                if is_known {
                    self.texts.entry(name).or_default().push(at);
                }
            }
            for one in &facts.type_uses {
                let name = facts.name(one.name);
                let last = spaces::steps(name).last().unwrap_or(name);
                if let Some(owner) = one.owner
                    && one.kind == TypeUseKind::Decorator
                    && !PLAIN_DECORATORS.contains(&last)
                {
                    self.decorated.insert(first + owner);
                }
            }
            first += facts.symbols.len() as u32;
        }
    }

    /// Lists what could hide a use of a symbol or schema object.
    #[must_use]
    pub fn doubts(&self, node: u32) -> Doubts {
        let mut doubts = Doubts::default();
        let Some(file) = self.file_of(node) else {
            return doubts;
        };
        doubts.unknown_files.clone_from(&self.unknown_files);
        let group = self.group(file);
        let shape = self.shape(node);
        let names = self.graph.names_of(self.scan, node);
        self.add_open(node, group, &names, &mut doubts);
        for name in &names {
            let files = self.texts.get(name.as_str()).into_iter().flatten();
            doubts
                .texts
                .extend(files.filter(|at| self.group(**at) == group));
        }
        let owner = self.owners.get(&node);
        doubts.is_decorated = [Some(&node), owner]
            .iter()
            .flatten()
            .any(|one| self.decorated.contains(one));
        let is_worded = names.iter().any(|name| self.all_words.may_hold(name));
        for at in self.worded.iter().filter(|_| is_worded) {
            let Some(file) = self.scan.files.get(*at as usize) else {
                continue;
            };
            // C and Ruby: only uses of types are missing in the facts.
            let is_read = file.status == FileStatus::Analyzed && file.facts.is_some();
            if (is_read && (shape != Shape::Type || self.group(*at) != group))
                || !names.iter().any(|name| file.words.may_hold(name))
            {
                continue;
            }
            if file.capabilities.role == Role::Documentation {
                doubts.mentions.push(*at);
            } else {
                doubts.files.push(*at);
            }
        }
        self.add_dynamic(node, file, shape, &mut doubts);
        self.add_relatives(node, group, shape, &mut doubts);
        doubts
    }

    fn group(&self, file: u32) -> Group {
        self.groups
            .get(file as usize)
            .copied()
            .unwrap_or(Group::Other)
    }

    fn file_of(&self, node: u32) -> Option<u32> {
        match self.graph.nodes.get(node as usize)? {
            Node::File(file) | Node::Symbol(file, _) | Node::SqlObject(file, _) => Some(*file),
            _ => None,
        }
    }

    fn facts_of(&self, node: u32) -> Option<(&'g FileFacts, &'g Symbol)> {
        let Node::Symbol(file, symbol) = self.graph.nodes.get(node as usize)? else {
            return None;
        };
        let facts = self.scan.files.get(*file as usize)?.facts.as_ref()?;
        Some((facts, facts.symbols.get(*symbol as usize)?))
    }

    fn symbol(&self, node: u32) -> Option<(&'g str, &'g Symbol)> {
        let (facts, symbol) = self.facts_of(node)?;
        Some((facts.name(symbol.name), symbol))
    }

    fn shape(&self, node: u32) -> Shape {
        match self.symbol(node) {
            Some((_, one)) if one.in_object => Shape::Member,
            Some((_, one)) if spaces::is_type(one.kind) => Shape::Type,
            Some(_) if self.owners.contains_key(&node) => Shape::Member,
            _ => Shape::Free,
        }
    }

    fn add_open(&self, node: u32, group: Group, names: &[String], doubts: &mut Doubts) {
        let graph = self.graph;
        let own_name = self.symbol(node).map(|(name, _)| name);
        for name in names {
            let found = graph
                .names
                .binary_search_by(|one| (**one).cmp(name.as_str()));
            let Ok(number) = found else { continue };
            let number = number as u32;
            let from = graph.open.partition_point(|one| one.name < number);
            let to = graph.open.partition_point(|one| one.name <= number);
            let all = (from as u32..to as u32).zip(&graph.open[from..to]);
            // The lists hold what has the name itself, not what is passed on
            // under it.
            let is_own = Some(name.as_str()) == own_name;
            let mine = all.filter(|(_, one)| {
                self.group(one.file) == group
                    && (!is_own
                        || one.reason == OpenReason::ManyModules
                        || self.may_mean(one, node))
            });
            doubts.open.extend(mine.map(|(at, _)| at));
        }
    }

    fn may_mean(&self, one: &OpenReference, node: u32) -> bool {
        let list = self.graph.candidates.get(one.candidates as usize);
        list.is_some_and(|list| list.contains(&node))
    }

    fn add_dynamic(&self, node: u32, file: u32, shape: Shape, doubts: &mut Doubts) {
        let Some((_, one)) = self.symbol(node) else {
            return;
        };
        let is_given = one.exported && one.owner.is_none() && shape != Shape::Member;
        let of_file = self.by_file.get(&file).into_iter().flatten();
        let reached = of_file.filter(|at| {
            let reach = self.graph.dynamic.get(**at as usize).map(|one| one.reach);
            match reach {
                Some(Reach::Exports(_)) => is_given,
                Some(Reach::Members(_)) => shape == Shape::Member,
                _ => true,
            }
        });
        doubts.dynamic.extend(reached);
        if let Some(owner) = self.owners.get(&node) {
            let of_type = self.by_type.get(owner).into_iter().flatten();
            doubts.dynamic.extend(of_type);
        }
        doubts.dynamic.sort_unstable();
        doubts.dynamic.dedup();
    }

    /// A type and all types above it, and whether one of them is not known.
    fn with_parents(&self, of: u32) -> (FxHashSet<u32>, bool) {
        let (mut open, mut seen) = (vec![of], FxHashSet::default());
        let mut is_unknown = false;
        while let Some(at) = open.pop() {
            if !seen.insert(at) {
                continue;
            }
            for edge in self.graph.edges_from(at) {
                if matches!(edge.kind, EdgeKind::Extends | EdgeKind::Implements) {
                    let target = self.graph.nodes.get(edge.target as usize);
                    is_unknown |= matches!(target, Some(Node::UnknownParent(_)));
                    open.push(edge.target);
                }
            }
        }
        (seen, is_unknown)
    }

    /// Says whether a symbol is or stands in `declare module 'name' { ... }`.
    fn is_declared_for_others(&self, node: u32) -> bool {
        let Some((facts, mut one)) = self.facts_of(node) else {
            return false;
        };
        // An owner stands at another place, so this ends.
        for _ in 0..=facts.symbols.len() {
            if one.kind == SymbolKind::Module {
                return true;
            }
            let owner = one
                .owner
                .and_then(|owner| facts.symbols.get(owner as usize));
            let Some(owner) = owner else { break };
            one = owner;
        }
        false
    }

    /// Adds what the edges around a symbol say about hidden uses.
    fn add_relatives(&self, node: u32, group: Group, shape: Shape, doubts: &mut Doubts) {
        let Some((name, one)) = self.symbol(node) else {
            // A table is used by programs, whose queries are texts.
            let is_table = matches!(
                self.graph.nodes.get(node as usize),
                Some(Node::SqlObject(..))
            );
            let what = "Queries in the code of programs are not read";
            doubts.unread.extend(is_table.then_some(what));
            return;
        };
        let is_kept = |kind| matches!(kind, EdgeKind::MethodOverrides | EdgeKind::MethodImplements);
        let above = self.graph.edges_from(node).iter();
        let above = above.filter(|edge| is_kept(edge.kind));
        doubts.through.extend(above.map(|edge| edge.target));
        if let Some(owner) = self.owners.get(&node) {
            doubts.has_outside_parent = self.with_parents(*owner).1;
        }
        // Without a word in the code a type can stand in for an interface.
        let may_stand_in = shape == Shape::Member
            && matches!(group, Group::JavaScript | Group::Go | Group::Python);
        let of_interface = |other: u32| {
            let owner = self
                .owners
                .get(&other)
                .and_then(|owner| self.symbol(*owner));
            owner.is_some_and(|(_, owner)| owner.kind == SymbolKind::Interface)
        };
        // In C a header announces what another file defines. In TypeScript a file
        // of types does so for the one of the same name.
        let path = |node: u32| {
            let file = self.file_of(node);
            let file = file.and_then(|at| self.scan.files.get(at as usize));
            file.map_or("", |file| file.path.as_str())
        };
        let is_beside = |other: u32| {
            let (one, other) = (path(node), path(other));
            one != other && paths::without_ending(one) == paths::without_ending(other)
        };
        let is_twin = |other: u32| {
            shape != Shape::Member
                && (group == Group::C || (group == Group::JavaScript && is_beside(other)))
                && !self.owners.contains_key(&other)
                && self
                    .symbol(other)
                    .is_some_and(|(_, other)| other.kind == one.kind)
        };
        let same = self.named.get(name).into_iter().flatten().copied();
        let same = same.filter(|other| {
            let file = self.file_of(*other);
            *other != node && file.is_some_and(|file| self.group(file) == group)
        });
        let related =
            same.filter(|other| is_twin(*other) || (may_stand_in && of_interface(*other)));
        doubts.through.extend(related);
        doubts.through.sort_unstable();
        doubts.through.dedup();
        let owner = self.owners.get(&node).and_then(|owner| self.symbol(*owner));
        let of_interface = owner.is_some_and(|(_, owner)| owner.kind == SymbolKind::Interface);
        let kind = if of_interface && group == Group::JavaScript {
            // `{ sell() {} }` can be a value of it, whatever the member is.
            SymbolKind::Property
        } else {
            one.kind
        };
        doubts.unread.extend(unread(group, shape, kind));
        if group == Group::JavaScript && self.is_declared_for_others(node) {
            let what = "What is declared for a module from outside can be used by its tools";
            doubts.unread.push(what);
        }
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
        (Group::Rust, _) if kind == SymbolKind::Impl => {
            Some("An impl block has no name of its own: its type and members are used")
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
        _ => None,
    }
}
