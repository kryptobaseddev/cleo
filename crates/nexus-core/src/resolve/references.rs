//! Turns each reference of a file into an edge, or keeps it open.

use std::borrow::Cow;

use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};

use super::index::{Group, Index};
use super::spaces::{At, ParentType, Resolver, Want, steps};
use super::{Counts, DynamicReason, EdgeKind, Evidence, OpenReason, Seen, name_of_path};
use crate::facts::{
    Access, AccessMode, Binding, Call, CallForm, DynamicKind, DynamicUse, Export, FileFacts,
    Heritage, HeritageKind, Import, ImportKind, NameId, Place, Receiver, SymbolIndex, SymbolKind,
    TypeHint, TypeOrigin, TypeUse,
};

/// An interface of Go with one method fits too many types to say anything.
const LEAST_METHODS: usize = 2;

/// An end of an edge, before all nodes have a number.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum Aim {
    File(u32),
    /// Number of a symbol through all files.
    Symbol(u32),
    /// Number of a schema object through all files.
    Object(u32),
    Outside(String),
    Parent(String),
}

pub(crate) struct RawEdge {
    pub(crate) source: Aim,
    pub(crate) target: Aim,
    pub(crate) kind: EdgeKind,
    pub(crate) evidence: Evidence,
    pub(crate) places: u32,
    pub(crate) file: u32,
    pub(crate) place: Place,
}

/// What makes two open references the same.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) struct Key<'s> {
    pub(crate) source: Aim,
    pub(crate) name: Cow<'s, str>,
    pub(crate) relation: EdgeKind,
    pub(crate) reason: OpenReason,
    /// The name stands alone, so it cannot mean a member.
    pub(crate) is_plain: bool,
}

pub(crate) struct RawOpen<'s> {
    pub(crate) key: Key<'s>,
    /// `None` for everything of this name.
    pub(crate) candidates: Option<Vec<Aim>>,
    pub(crate) places: u32,
    pub(crate) file: u32,
    pub(crate) place: Place,
}

/// Files that a dynamic use can reach.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) enum Range {
    Files(Vec<u32>),
    /// Those of the language whose path starts so.
    Below(Group, String),
    /// Those of the same package: see [`Resolver::package_key`].
    Package(Group, String),
}

/// What it can reach there.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) enum Target {
    /// What the files give to others.
    Exports(Range),
    /// Members of types and of objects.
    Members(Range),
    Everything(Range),
    /// Members of a type, by the number of the symbol.
    Type(u32),
}

pub(crate) struct RawDynamic {
    pub(crate) reason: DynamicReason,
    pub(crate) target: Target,
    pub(crate) places: u32,
    pub(crate) file: u32,
    pub(crate) place: Place,
}

/// Functions that find code by a name that is made at run time.
///
/// Where a list of Java, Go or Ruby names a function, all of the package can be
/// meant; `getattr` and its like stay near the values that the file knows.
const REFLECTION: &[(Group, bool, &[&str])] = &[
    (Group::JavaScript, false, &["eval"]),
    (
        Group::Python,
        false,
        &[
            "getattr",
            "vars",
            "globals",
            "locals",
            "eval",
            "exec",
            "attrgetter",
            "methodcaller",
            "getmembers",
        ],
    ),
    (
        Group::Python,
        true,
        &[
            "import_module",
            "__import__",
            "iter_modules",
            "walk_packages",
        ],
    ),
    (
        Group::Java,
        true,
        &[
            "forName",
            "loadClass",
            "getMethod",
            "getMethods",
            "getDeclaredMethod",
            "getDeclaredMethods",
            "getField",
            "getFields",
            "getDeclaredField",
            "getDeclaredFields",
            "getConstructor",
            "getConstructors",
            "newProxyInstance",
        ],
    ),
    (Group::Go, true, &["MethodByName", "FieldByName", "Lookup"]),
    (
        Group::Ruby,
        true,
        &[
            "send",
            "public_send",
            "__send__",
            "method",
            "public_method",
            "instance_method",
            "const_get",
            "eval",
            "instance_eval",
            "class_eval",
            "module_eval",
            "constantize",
        ],
    ),
    (Group::C, true, &["dlsym", "GetProcAddress"]),
];

/// What one file gives.
#[derive(Default)]
pub(crate) struct Found<'s> {
    pub(crate) edges: Vec<RawEdge>,
    pub(crate) open: Vec<RawOpen<'s>>,
    /// Other names of symbols.
    pub(crate) aliases: Vec<(Aim, Cow<'s, str>)>,
    pub(crate) dynamic: Vec<RawDynamic>,
    pub(crate) counts: Counts,
}

/// A reference in the form that all kinds share.
#[derive(Clone, Copy)]
struct Reference<'s> {
    source: Option<SymbolIndex>,
    binding: Binding,
    receiver: Option<Receiver>,
    name: &'s str,
    want: Want,
    relation: EdgeKind,
    arguments: Option<u16>,
    mode: AccessMode,
    place: Place,
}

struct Reader<'r, 's> {
    resolver: &'r Resolver<'s>,
    index: &'r Index<'s>,
    facts: &'s FileFacts,
    file: u32,
    group: Group,
    out: Found<'s>,
    known: FxHashMap<(Key<'s>, Option<Vec<Aim>>), usize>,
    /// Imports that something in the file uses.
    used: FxHashSet<u32>,
    reached: FxHashMap<(DynamicReason, Target), usize>,
}

/// Reads all references of a file.
pub(crate) fn of_file<'s>(resolver: &Resolver<'s>, file: u32) -> Found<'s> {
    let index = &resolver.index;
    let Some(facts) = index.facts(file) else {
        return Found::default();
    };
    let mut reader = Reader {
        resolver,
        index,
        facts,
        file,
        group: index.group(file),
        out: Found::default(),
        known: FxHashMap::default(),
        used: FxHashSet::default(),
        reached: FxHashMap::default(),
    };
    for import in &facts.imports {
        reader.import(import);
    }
    for export in &facts.exports {
        reader.export(export);
    }
    for one in &facts.heritage {
        reader.parent(one);
    }
    for call in &facts.calls {
        reader.call(call);
    }
    for access in &facts.accesses {
        reader.access(access);
    }
    for one in &facts.type_uses {
        reader.type_use(one);
    }
    for one in &facts.dynamic {
        reader.dynamic(one);
    }
    for (at, import) in (0..).zip(&facts.imports) {
        reader.passed_on(at, import);
    }
    reader.out.counts.dynamic = facts.dynamic_calls + facts.dynamic_accesses;
    let mut out = reader.out;
    join(&mut out.edges);
    out
}

/// Joins edges with the same ends, so that less has to be kept.
fn join(edges: &mut Vec<RawEdge>) {
    edges.sort_by(|one, other| {
        let ends = (&one.source, one.kind, &one.target);
        ends.cmp(&(&other.source, other.kind, &other.target))
            .then_with(|| {
                let sure = other.evidence.confidence().cmp(&one.evidence.confidence());
                sure.then_with(|| one.evidence.cmp(&other.evidence))
            })
            .then_with(|| one.place.start.cmp(&other.place.start))
    });
    edges.dedup_by(|next, kept| {
        let is_same =
            next.source == kept.source && next.kind == kept.kind && next.target == kept.target;
        if is_same {
            kept.places += next.places;
        }
        is_same
    });
}

impl<'s> Reader<'_, 's> {
    fn aim(&self, symbol: Option<SymbolIndex>) -> Aim {
        symbol.map_or(Aim::File(self.file), |symbol| {
            Aim::Symbol(self.index.number(self.file, symbol))
        })
    }

    fn edge(&mut self, source: Aim, target: Aim, kind: EdgeKind, evidence: Evidence, place: Place) {
        self.out.edges.push(RawEdge {
            source,
            target,
            kind,
            evidence,
            places: 1,
            file: self.file,
            place,
        });
    }

    /// Keeps a reference without an edge if the project has its name.
    fn keep(&mut self, key: Key<'s>, candidates: Option<Vec<Aim>>, place: Place) {
        if candidates.is_none() && key.reason.kind() != super::OpenKind::Ambiguous {
            let name = self.index.name_id(&key.name);
            let table = if key.is_plain {
                &self.index.free
            } else {
                &self.index.named
            };
            if !table.has(self.group as u32, name) {
                self.out.counts.unknown += 1;
                return;
            }
        }
        let next = self.out.open.len();
        let at = *self
            .known
            .entry((key.clone(), candidates.clone()))
            .or_insert(next);
        if let Some(open) = self.out.open.get_mut(at) {
            open.places += 1;
            return;
        }
        self.out.open.push(RawOpen {
            key,
            candidates,
            places: 1,
            file: self.file,
            place,
        });
    }

    // ---- imports and exports ---------------------------------------------

    fn name(&self, name: NameId) -> &'s str {
        self.facts.name(name)
    }

    /// Name that an import asks for. The default of a module and the module
    /// itself are called by the path.
    fn import_name(&self, import: &Import) -> &'s str {
        let imported = import.imported.map_or("*", |name| self.name(name));
        if matches!(imported, "*" | "default") {
            let source = self.name(import.source);
            name_of_path(source).unwrap_or(source)
        } else {
            imported
        }
    }

    fn import(&mut self, import: &Import) {
        let seen = self.resolver.imported_files(self.file, import);
        let written = self.name(import.source);
        let outside = match (self.group, import.imported) {
            (Group::Java, Some(name)) if import.kind != ImportKind::Wildcard => {
                format!("{written}.{}", self.name(name))
            }
            _ => written.trim_matches(['<', '>']).to_owned(),
        };
        let name = self.import_name(import);
        self.file_edges(&seen, outside, name, import.place);
    }

    /// Edges from this file to those that a path names.
    fn file_edges(&mut self, seen: &Seen, outside: String, name: &'s str, place: Place) {
        let source = Aim::File(self.file);
        let found = Evidence::FoundFile;
        match seen {
            Seen::File(file) if *file == self.file => {}
            Seen::File(file) => {
                self.edge(source, Aim::File(*file), EdgeKind::Imports, found, place);
            }
            Seen::Symbols(blocks) => {
                for block in blocks {
                    let file = self.index.file(*block);
                    if file != self.file {
                        let target = Aim::File(file);
                        self.edge(source.clone(), target, EdgeKind::Imports, found, place);
                    }
                }
            }
            Seen::GoPackage(_) | Seen::JavaPackage(_) => {
                for file in self.resolver.files_of_package(seen) {
                    if file != self.file {
                        let target = Aim::File(file);
                        self.edge(source.clone(), target, EdgeKind::Imports, found, place);
                    }
                }
            }
            Seen::Files(files) => {
                let files = files.iter().map(|file| Aim::File(*file)).collect();
                let key = Key {
                    source,
                    name: name.into(),
                    relation: EdgeKind::Imports,
                    reason: OpenReason::ManyModules,
                    is_plain: true,
                };
                self.keep(key, Some(files), place);
            }
            Seen::Outside => {
                let target = Aim::Outside(outside);
                let evidence = Evidence::OutsideModule;
                self.edge(source, target, EdgeKind::Imports, evidence, place);
            }
            Seen::Open(reason) => {
                let key = Key {
                    source,
                    name: name.into(),
                    relation: EdgeKind::Imports,
                    reason: *reason,
                    is_plain: true,
                };
                self.keep(key, None, place);
            }
            _ => {}
        }
    }

    fn export(&mut self, export: &Export) {
        if let Some(source) = export.source {
            let seen = self.resolver.source(self.file, source);
            let written = self.name(source);
            let name = name_of_path(written).unwrap_or(written);
            self.file_edges(&seen, written.to_owned(), name, export.place);
        }
        let name = self.name(export.name);
        let Some(local) = export.local.filter(|_| name != "*") else {
            return;
        };
        let local = self.name(local);
        let place = export.place;
        match self.resolver.given(self.file, export) {
            Seen::Symbols(list) => {
                for symbol in list {
                    let target = Aim::Symbol(symbol);
                    if self.index.text(self.index.name_of(symbol)) != name {
                        self.out.aliases.push((target.clone(), name.into()));
                    }
                    if self.index.file(symbol) != self.file {
                        let source = Aim::File(self.file);
                        self.edge(source, target, EdgeKind::Imports, Evidence::Import, place);
                    }
                }
            }
            Seen::Open(reason) if export.source.is_some() => {
                let key = Key {
                    source: Aim::File(self.file),
                    name: local.into(),
                    relation: EdgeKind::Imports,
                    reason,
                    is_plain: true,
                };
                self.keep(key, None, place);
            }
            _ => {}
        }
    }

    /// An import that nothing in the file uses gives its name on, or is left
    /// over. Either way the file needs the symbol.
    fn passed_on(&mut self, at: u32, import: &Import) {
        let at_import = Binding::Import(at);
        let place = At::new(import.scope, import.place.start);
        let name = self.import_name(import);
        let (seen, _) = self
            .resolver
            .plain(self.file, at_import, name, Want::Value, place);
        let source = self.aim(import.scope);
        let local = import.local.map(|name| self.name(name));
        let is_used = self.used.contains(&at);
        match seen {
            Seen::Symbols(list) => {
                for symbol in list {
                    let target = Aim::Symbol(symbol);
                    let own = self.index.text(self.index.name_of(symbol));
                    let other = local.filter(|local| {
                        *local != own && matches!(self.group, Group::Rust | Group::Python)
                    });
                    if let Some(local) = other {
                        self.out.aliases.push((target.clone(), local.into()));
                    }
                    if !is_used {
                        let (kind, evidence) = (EdgeKind::Imports, Evidence::Import);
                        self.edge(source.clone(), target, kind, evidence, import.place);
                    }
                }
            }
            Seen::Open(reason) if !is_used && import.imported.is_some() => {
                let key = Key {
                    source,
                    name: name.into(),
                    relation: EdgeKind::Imports,
                    reason,
                    is_plain: true,
                };
                self.keep(key, None, import.place);
            }
            _ => {}
        }
    }

    // ---- dynamic uses ----------------------------------------------------

    fn reach(&mut self, reason: DynamicReason, target: Target, place: Place) {
        let next = self.out.dynamic.len();
        let at = *self.reached.entry((reason, target.clone())).or_insert(next);
        if let Some(known) = self.out.dynamic.get_mut(at) {
            known.places += 1;
            return;
        }
        self.out.dynamic.push(RawDynamic {
            reason,
            target,
            places: 1,
            file: self.file,
            place,
        });
    }

    fn package(&self) -> Range {
        let (group, key) = self.resolver.package_key(self.file);
        Range::Package(group, key)
    }

    fn dynamic(&mut self, one: &DynamicUse) {
        if one.kind == DynamicKind::Module {
            let folder = super::paths::folder(self.index.path(self.file));
            let start = one.source.map(|source| self.name(source));
            let start = start.and_then(|start| super::paths::join(folder, start));
            let range =
                start.map_or_else(|| self.package(), |start| Range::Below(self.group, start));
            self.reach(
                DynamicReason::UnknownModule,
                Target::Exports(range),
                one.place,
            );
            return;
        }
        let reason = DynamicReason::ComputedMember;
        let at = At::new(one.owner, one.place.start);
        let receiver = one.receiver;
        let path = receiver.and_then(|one| one.path);
        let mut names = steps(path.map_or("", |path| self.name(path)));
        let first = names.next().unwrap_or("");
        let mut seen = if matches!(one.binding, Binding::Expression | Binding::Local(_)) {
            let hint = receiver.and_then(|one| one.type_hint);
            hint.map_or(Seen::Open(OpenReason::UnknownReceiver), |hint| {
                self.resolver.typed(self.file, hint, at, 0)
            })
        } else {
            self.resolver.first(self.file, one.binding, first, at).0
        };
        for name in names {
            seen = self.resolver.step(&seen, name, Want::Space, 0).0;
        }
        let of_type = match &seen {
            Seen::Instance(of) | Seen::Parents(of) => Some(*of),
            Seen::Symbols(list) if list.len() == 1 => self.resolver.type_in(list[0]),
            _ => None,
        };
        let target = match (of_type, seen) {
            (Some(of), _) => Target::Type(of),
            (None, Seen::File(file)) => Target::Exports(Range::Files(self.resolver.given_on(file))),
            (None, Seen::Outside | Seen::OutsideValue | Seen::Plain) => return,
            // A value that could be anything: what this file knows by name.
            _ => Target::Members(Range::Files(self.resolver.with_imported(self.file))),
        };
        self.reach(reason, target, one.place);
    }

    /// Notes a call such as `getattr(a, name)`.
    fn reflection(&mut self, call: &Call) {
        let name = self.name(call.name);
        let mut lists = REFLECTION
            .iter()
            .filter(|(group, _, _)| *group == self.group);
        let Some((_, is_wide, _)) = lists.find(|(_, _, names)| names.contains(&name)) else {
            return;
        };
        // The project has a function of its own with this name.
        let number = self.index.name_id(name);
        if self.index.named.has(self.group as u32, number) {
            return;
        }
        let range = if *is_wide {
            self.package()
        } else {
            Range::Files(self.resolver.with_imported(self.file))
        };
        self.reach(
            DynamicReason::Reflection,
            Target::Everything(range),
            call.place,
        );
    }

    /// A module that is given on as one value: `Object.values(module)`.
    fn whole_module(&mut self, seen: &Seen, place: Place) {
        let Seen::File(file) = seen else { return };
        let files = Range::Files(self.resolver.given_on(*file));
        self.reach(DynamicReason::WholeModule, Target::Exports(files), place);
    }

    // ---- references ------------------------------------------------------

    fn parent(&mut self, one: &Heritage) {
        self.note(one.parent_binding);
        let path = self.name(one.parent);
        let at = At::new(None, one.place.start);
        let binding = one.parent_binding;
        let (seen, evidence) = self
            .resolver
            .walk(self.file, binding, path, Want::Type, at, 0);
        let seen = self.resolver.whole(seen);
        let kind = match one.kind {
            HeritageKind::Extends => EdgeKind::Extends,
            HeritageKind::Implements => EdgeKind::Implements,
        };
        let file = self.file;
        let child = self.resolver.child(file, one).map(Aim::Symbol);
        let last = steps(path).last().unwrap_or(path);
        let key = |reason| Key {
            source: child.clone().unwrap_or(Aim::File(file)),
            name: last.into(),
            relation: kind,
            reason,
            is_plain: false,
        };
        let mut is_known = false;
        match seen {
            Seen::Symbols(list) => {
                let list = self.resolver.choose(list, Want::Type);
                if list.len() == 1 || self.resolver.is_one_thing(&list) {
                    for parent in list {
                        let target = Aim::Symbol(parent);
                        // A class that a function gives has no members to follow.
                        if self.resolver.is_parent(parent) && child.is_some() {
                            is_known = true;
                            let source = key(OpenReason::NoBinding).source;
                            self.edge(source, target, kind, evidence, one.place);
                        } else {
                            let source = key(OpenReason::NoBinding).source;
                            let kind = EdgeKind::Accesses;
                            self.edge(source, target, kind, evidence, one.place);
                        }
                    }
                } else {
                    let list = list.into_iter().map(Aim::Symbol).collect();
                    let key = key(OpenReason::ManySymbols);
                    self.keep(key, Some(list), one.place);
                }
            }
            Seen::Files(_) => {
                let key = key(OpenReason::ManyModules);
                self.keep(key, None, one.place);
            }
            Seen::Open(reason) => {
                let key = key(reason);
                self.keep(key, None, one.place);
            }
            _ => self.out.counts.external += 1,
        }
        if let (false, Some(child)) = (is_known, child) {
            let target = Aim::Parent(path.to_owned());
            self.edge(child, target, kind, Evidence::UnknownParent, one.place);
        }
    }

    fn call(&mut self, call: &Call) {
        self.reflection(call);
        let name = self.name(call.name);
        let path = call.receiver.and_then(|receiver| receiver.path);
        let path = path.map_or("", |path| self.name(path));
        let reference = Reference {
            source: call.caller,
            binding: call.binding,
            receiver: call.receiver,
            name,
            want: if call.form == CallForm::Macro {
                Want::Macro
            } else {
                Want::Call
            },
            relation: EdgeKind::Calls,
            arguments: call.arguments,
            mode: AccessMode::Read,
            place: call.place,
        };
        let is_chained = (path == "super" && name == "constructor")
            || (call.form == CallForm::Constructor && matches!(name, "super" | "this"));
        if let (true, Binding::OwnType(own)) = (is_chained, call.binding) {
            self.chained(&reference, own);
        } else {
            self.follow(&reference);
        }
    }

    /// `super(...)` and `this(...)` call a constructor without its name.
    fn chained(&mut self, reference: &Reference<'s>, own: SymbolIndex) {
        let own = self.index.number(self.file, own);
        if reference.name == "this" {
            self.make(reference, own, Evidence::SameFile, false);
            return;
        }
        let parents = self.resolver.parents.get(&own).into_iter().flatten();
        let parent = parents
            .filter(|parent| parent.kind == HeritageKind::Extends)
            .map(|parent| parent.what.clone())
            .next();
        match parent {
            Some(ParentType::Known(parent)) => {
                self.make(reference, parent, Evidence::KnownType, true);
            }
            // The edge to the parent says already that it is not known.
            _ => self.out.counts.external += 1,
        }
    }

    fn access(&mut self, access: &Access) {
        let name = self.name(access.name);
        let mut reference = Reference {
            source: access.owner,
            binding: access.binding,
            receiver: access.receiver,
            name,
            want: Want::Value,
            relation: EdgeKind::Accesses,
            arguments: None,
            mode: access.mode,
            place: access.place,
        };
        if let Some(made) = access.key_of {
            let hint = TypeHint {
                origin: TypeOrigin::Constructed,
                name: made,
                binding: self.binding_of_type(made),
            };
            let at = At::new(access.owner, access.place.start);
            let seen = self.resolver.typed(self.file, hint, at, 0);
            let is_struct = match seen {
                Seen::Instance(of) => match self.index.kind(of) {
                    SymbolKind::Struct => Some(true),
                    _ => Some(false),
                },
                _ => None,
            };
            if is_struct != Some(false) {
                // Not known: it may be a field, and it may be this name.
                if is_struct.is_none() && !matches!(access.binding, Binding::Local(_)) {
                    self.follow(&reference);
                }
                reference.binding = Binding::Expression;
                reference.mode = AccessMode::Write;
                reference.receiver = Some(Receiver {
                    path: None,
                    type_hint: Some(hint),
                });
            } else if matches!(access.binding, Binding::Local(_)) {
                return;
            }
        }
        self.follow(&reference);
    }

    /// What the first name of a type means at the top of this file.
    fn binding_of_type(&self, name: NameId) -> Binding {
        let first = steps(self.name(name)).next().unwrap_or("");
        let first = self.index.name_id(first);
        let import = self.index.import_names.get(self.file, first).next();
        let here = self.index.top.list(self.file, first);
        match (import, here.as_slice()) {
            (Some(import), _) => Binding::Import(import),
            (None, [one]) => Binding::Symbol(self.index.place_in_file(*one)),
            _ => Binding::Unbound,
        }
    }

    fn type_use(&mut self, one: &TypeUse) {
        let path = self.name(one.name);
        let last = steps(path).last().unwrap_or(path);
        let front = path
            .strip_suffix(last)
            .map_or("", |front| front.trim_end_matches(['.', ':']));
        let reference = Reference {
            source: one.owner,
            binding: one.binding,
            receiver: None,
            name: last,
            want: Want::Type,
            relation: EdgeKind::Accesses,
            arguments: None,
            mode: AccessMode::Read,
            place: one.place,
        };
        self.follow_path(&reference, front);
    }

    fn note(&mut self, binding: Binding) {
        if let Binding::Import(at) = binding {
            self.used.insert(at);
        }
    }

    fn follow(&mut self, reference: &Reference<'s>) {
        let Some(receiver) = reference.receiver else {
            self.follow_path(reference, "");
            return;
        };
        if matches!(reference.binding, Binding::Expression | Binding::Local(_)) {
            let at = At::new(reference.source, reference.place.start);
            let seen = match receiver.type_hint {
                Some(hint) => self.resolver.typed(self.file, hint, at, 0),
                None => Seen::Open(OpenReason::UnknownReceiver),
            };
            let path = receiver.path.map_or("", |path| self.name(path));
            self.behind(reference, seen, Evidence::KnownType, steps(path).skip(1));
            return;
        }
        let path = receiver.path.map_or("", |path| self.name(path));
        self.follow_path(reference, path);
    }

    /// Follows the names in front, and then the name itself.
    fn follow_path(&mut self, reference: &Reference<'s>, front: &'s str) {
        self.note(reference.binding);
        let at = At::new(reference.source, reference.place.start);
        let (file, binding) = (self.file, reference.binding);
        let mut names = steps(front);
        let Some(first) = names.next() else {
            let (name, want) = (reference.name, reference.want);
            let (seen, evidence) = self.resolver.plain(file, binding, name, want, at);
            self.settle(reference, seen, evidence);
            return;
        };
        let (seen, evidence) = self.resolver.first(file, binding, first, at);
        self.front(reference, first, &seen, evidence);
        self.behind(reference, seen, evidence, names);
    }

    /// Walks over the names between the first and the last.
    fn behind<'n>(
        &mut self,
        reference: &Reference<'s>,
        mut seen: Seen,
        mut evidence: Evidence,
        names: impl Iterator<Item = &'n str>,
    ) {
        let all = names.map(|name| (name, Want::Space));
        for (name, want) in all.chain([(reference.name, reference.want)]) {
            let (next, how) = self.resolver.step(&seen, name, want, 0);
            (seen, evidence) = (next, evidence.weaker(how));
        }
        self.settle(reference, seen, evidence);
    }

    /// The value in front of a dot is used too.
    fn front(&mut self, reference: &Reference<'s>, first: &'s str, seen: &Seen, how: Evidence) {
        if matches!(reference.binding, Binding::OwnType(_)) {
            return;
        }
        let front = Reference {
            name: first,
            receiver: None,
            want: Want::Space,
            relation: EdgeKind::Accesses,
            mode: AccessMode::Read,
            arguments: None,
            ..*reference
        };
        match seen {
            Seen::Symbols(_) | Seen::Files(_) | Seen::Open(_) => {
                self.settle(&front, seen.clone(), how);
            }
            _ => {}
        }
    }

    /// Ends a reference: with an edge, as an open one, or only counted.
    fn settle(&mut self, reference: &Reference<'s>, seen: Seen, evidence: Evidence) {
        match seen {
            Seen::Symbols(list) => self.settle_symbols(reference, list, evidence),
            Seen::File(_) => {
                if reference.relation == EdgeKind::Accesses && reference.want == Want::Value {
                    self.whole_module(&seen, reference.place);
                    if !self.is_required(reference.binding) {
                        return;
                    }
                }
                if let Seen::Symbols(list) = self.resolver.whole(seen) {
                    self.settle_symbols(reference, list, evidence);
                }
            }
            Seen::Outside | Seen::Plain => self.out.counts.external += 1,
            Seen::Shadowed => self.out.counts.shadowed += 1,
            Seen::Files(files) => {
                let files = files.into_iter().map(Aim::File).collect();
                self.leave_open(reference, OpenReason::ManyModules, Some(files));
            }
            Seen::OutsideValue => {
                let name = self.index.name_id(reference.name);
                if self.index.named.has(self.group as u32, name) {
                    self.leave_open(reference, OpenReason::OutsideReceiver, None);
                } else {
                    self.out.counts.external += 1;
                }
            }
            // Every class of Python has one, and `object` is the last parent.
            Seen::Open(OpenReason::NotInType) if reference.name == "__init__" => {
                self.out.counts.external += 1;
            }
            Seen::Open(reason) => self.leave_open(reference, reason, None),
            // A module or package as a value: the import says it.
            _ => {}
        }
    }

    /// Says whether a name stands for all that `require` gives.
    fn is_required(&self, binding: Binding) -> bool {
        let Binding::Import(at) = binding else {
            return false;
        };
        let import = self.facts.imports.get(at as usize);
        import.is_some_and(|import| import.kind == ImportKind::Require)
    }

    fn leave_open(
        &mut self,
        reference: &Reference<'s>,
        reason: OpenReason,
        candidates: Option<Vec<Aim>>,
    ) {
        // In these languages a name alone can be a member of the type around it.
        let sees_members = matches!(self.group, Group::Java | Group::C | Group::Ruby);
        let is_alone = reference.receiver.is_none();
        let name = match reference.binding {
            // Others know it under the name in its own module.
            Binding::Import(at) if is_alone => self
                .facts
                .imports
                .get(at as usize)
                .filter(|import| import.local.map(|name| self.name(name)) == Some(reference.name))
                .map_or(reference.name, |import| self.import_name(import)),
            _ => reference.name,
        };
        let key = Key {
            source: self.aim(reference.source),
            name: name.into(),
            relation: reference.relation,
            reason,
            is_plain: is_alone && !sees_members && reference.want != Want::Type,
        };
        self.keep(key, candidates, reference.place);
    }

    fn settle_symbols(&mut self, reference: &Reference<'s>, list: Vec<u32>, how: Evidence) {
        let list = self.resolver.choose(list, reference.want);
        let (list, is_all) = self.narrow(reference, list);
        let (list, evidence) = self.defined(list, how);
        if list.len() != 1 && !is_all && !self.resolver.is_one_thing(&list) {
            let list = list.into_iter().map(Aim::Symbol).collect();
            self.leave_open(reference, OpenReason::ManySymbols, Some(list));
            return;
        }
        for target in list {
            let kind = self.index.kind(target);
            if reference.relation == EdgeKind::Calls && is_made(kind) {
                self.make(reference, target, evidence, true);
                continue;
            }
            // A call of a variable calls what is in it, and that is not known.
            let is_called = matches!(
                kind,
                SymbolKind::Function
                    | SymbolKind::Method
                    | SymbolKind::Constructor
                    | SymbolKind::Macro
            );
            let relation = if reference.relation == EdgeKind::Calls && !is_called {
                EdgeKind::Accesses
            } else {
                reference.relation
            };
            // `Shop.prototype.close = function () {}` declares it.
            let start = self.index.symbols[target as usize].start;
            let is_declared = reference.mode == AccessMode::Write
                && self.index.file(target) == self.file
                && (reference.place.end..reference.place.end + 4).contains(&start);
            if is_declared {
                continue;
            }
            let source = self.aim(reference.source);
            let target = Aim::Symbol(target);
            self.edge(source, target, relation, evidence, reference.place);
        }
    }

    /// Makes a value of a type: the type is called, and its constructor.
    fn make(&mut self, reference: &Reference<'s>, of: u32, evidence: Evidence, names_type: bool) {
        let source = self.aim(reference.source);
        let place = reference.place;
        if names_type {
            let target = Aim::Symbol(of);
            self.edge(source.clone(), target, EdgeKind::Calls, evidence, place);
        }
        let all = self.resolver.constructors(of);
        let (all, _) = self.narrow(reference, all);
        let (all, evidence) = self.defined(all, evidence.weaker(Evidence::KnownType));
        match all.as_slice() {
            [] => {}
            [one] => {
                let target = Aim::Symbol(*one);
                self.edge(source, target, EdgeKind::Calls, evidence, place);
            }
            _ => {
                let key = Key {
                    source,
                    name: self.index.text(self.index.name_of(of)).into(),
                    relation: EdgeKind::Calls,
                    reason: OpenReason::ManySymbols,
                    is_plain: false,
                };
                let list = all.into_iter().map(Aim::Symbol).collect();
                self.keep(key, Some(list), place);
            }
        }
    }

    /// Tells symbols of one name apart by what the place says: the number of
    /// arguments, or whether it reads or writes. The second value says that the
    /// place means all of them.
    fn narrow(&self, reference: &Reference<'s>, list: Vec<u32>) -> (Vec<u32>, bool) {
        if list.len() < 2 {
            return (list, false);
        }
        let count = |one: &u32| self.index.symbols[*one as usize].params.len();
        let keep = |fits: &dyn Fn(usize) -> bool| {
            let fitting: Vec<u32> = list
                .iter()
                .copied()
                .filter(|one| fits(count(one)))
                .collect();
            if fitting.is_empty() {
                list.clone()
            } else {
                fitting
            }
        };
        if reference.relation == EdgeKind::Accesses && self.group == Group::JavaScript {
            // `get size()` and `set size(value)`
            let are_two = list.len() == 2
                && list
                    .iter()
                    .all(|one| self.index.kind(*one) == SymbolKind::Method)
                && count(&list[0]) + count(&list[1]) == 1;
            return match reference.mode {
                _ if !are_two => (list, false),
                AccessMode::Read => (keep(&|count| count == 0), false),
                AccessMode::Write => (keep(&|count| count == 1), false),
                AccessMode::ReadWrite => (list, true),
            };
        }
        let has_overloads = matches!(self.group, Group::Java | Group::C);
        match reference.arguments.filter(|_| has_overloads) {
            Some(arguments) => (keep(&|count| count == usize::from(arguments)), false),
            None => (list, false),
        }
    }

    /// In C a header announces a function and another file defines it. The
    /// definition is meant when there is exactly one.
    fn defined(&self, list: Vec<u32>, evidence: Evidence) -> (Vec<u32>, Evidence) {
        let index = self.index;
        let is_function = |one: &u32| {
            matches!(
                index.kind(*one),
                SymbolKind::Function | SymbolKind::Method | SymbolKind::Constructor
            )
        };
        if self.group != Group::C || list.is_empty() || !list.iter().all(is_function) {
            return (list, evidence);
        }
        let has_body = |one: &u32| {
            let one = index.symbols[*one as usize];
            one.body_start < one.end
        };
        let here: Vec<u32> = list.iter().copied().filter(has_body).collect();
        if !here.is_empty() {
            return (here, evidence);
        }
        let same = index.free.get(Group::C as u32, index.name_of(list[0]));
        let same = same.filter(|one| index.owner(*one) == index.owner(list[0]));
        let same: Vec<u32> = same
            .filter(|one| is_function(one) && has_body(one))
            .filter(|one| index.symbols[*one as usize].exported)
            .collect();
        if same.len() == 1 {
            (same, evidence.weaker(Evidence::Import))
        } else {
            (list, evidence)
        }
    }
}

/// Says whether a call of a symbol of this kind makes a value of it.
fn is_made(kind: SymbolKind) -> bool {
    matches!(
        kind,
        SymbolKind::Class
            | SymbolKind::Struct
            | SymbolKind::Record
            | SymbolKind::Union
            | SymbolKind::Enum
    )
}

// ---- members of parents ----------------------------------------------------

/// Finds what members take the place of, or keep the promise of.
pub(crate) fn inherited<'s>(resolver: &Resolver<'s>) -> Found<'s> {
    let index = &resolver.index;
    let mut types: Vec<u32> = resolver.parents.keys().copied().collect();
    types.sort_unstable();
    let edge = |source: u32, target: u32, kind, evidence| RawEdge {
        source: Aim::Symbol(source),
        target: Aim::Symbol(target),
        kind,
        evidence,
        places: 1,
        file: index.file(source),
        place: Place::default(),
    };
    let is_member = |one: u32| matches!(index.kind(one), SymbolKind::Method | SymbolKind::Property);
    let count = |one: u32| index.symbols[one as usize].params.len();
    let mut edges: Vec<RawEdge> = types
        .par_iter()
        .flat_map_iter(|of| {
            let members = index
                .members
                .of(*of)
                .filter(move |(_, one)| is_member(*one));
            members.flat_map(move |(name, one)| {
                let above = resolver.members_above(*of, name).into_iter();
                above.filter_map(move |(kind, mut list)| {
                    list.retain(|other| *other != one && is_member(*other));
                    if list.len() > 1 {
                        list.retain(|other| count(*other) == count(one));
                    }
                    let [target] = list.as_slice() else {
                        return None;
                    };
                    let owner = index.owner(*target).map(|owner| index.kind(owner));
                    let is_promise = kind == HeritageKind::Implements
                        || matches!(owner, Some(SymbolKind::Interface | SymbolKind::Trait));
                    let kind = if is_promise {
                        EdgeKind::MethodImplements
                    } else {
                        EdgeKind::MethodOverrides
                    };
                    Some(edge(one, *target, kind, Evidence::KnownType))
                })
            })
        })
        .collect();
    let interfaces: Vec<u32> = (0..index.symbols.len() as u32)
        .filter(|one| {
            index.kind(*one) == SymbolKind::Interface && index.group(index.file(*one)) == Group::Go
        })
        .collect();
    let implied: Vec<Vec<RawEdge>> = interfaces
        .par_iter()
        .map(|interface| {
            let mut edges = Vec::new();
            for (of, methods) in satisfied(resolver, *interface) {
                let evidence = Evidence::SameMethods;
                edges.push(edge(of, *interface, EdgeKind::Implements, evidence));
                let kept = methods.into_iter();
                edges.extend(kept.map(|(method, promise)| {
                    edge(method, promise, EdgeKind::MethodImplements, evidence)
                }));
            }
            edges
        })
        .collect();
    edges.extend(implied.into_iter().flatten());
    // `const deps: Deps = { run() {} }`: who calls `run` of `Deps` may call it.
    let of_typed_object = |one: u32| {
        let (front, name) = index.part(one).split_once('.')?;
        let file = index.file(one);
        let holder = index.top.get(file, index.name_id(front)).next()?;
        let holder = index.symbols[holder as usize];
        let hint = holder
            .value_type
            .filter(|hint| hint.origin == TypeOrigin::Written)?;
        let at = At::new(None, holder.start);
        let value = resolver.typed(file, hint, at, 0);
        if !matches!(value, Seen::Instance(_)) {
            return None;
        }
        match resolver.step(&value, name, Want::Call, 0).0 {
            Seen::Symbols(list) if list.len() == 1 => {
                let kind = EdgeKind::MethodImplements;
                Some(edge(one, list[0], kind, Evidence::KnownType))
            }
            _ => None,
        }
    };
    let objects = (0..index.symbols.len() as u32).into_par_iter();
    let objects = objects.filter(|one| index.symbols[*one as usize].in_object);
    edges.par_extend(objects.filter_map(of_typed_object));
    Found {
        edges,
        ..Found::default()
    }
}

/// A type, and each of its methods with the one of the interface it keeps.
type Satisfied = (u32, Vec<(u32, u32)>);

/// Types of Go that have every method of an interface.
fn satisfied(resolver: &Resolver<'_>, interface: u32) -> Vec<Satisfied> {
    let index = &resolver.index;
    let Some(promised) = promised(resolver, interface) else {
        return Vec::new();
    };
    if promised.len() < LEAST_METHODS {
        return Vec::new();
    }
    let all = |name: u32| index.named.get(Group::Go as u32, name);
    let rarest = promised.iter().min_by_key(|(name, _)| all(*name).count());
    let Some((rarest, _)) = rarest else {
        return Vec::new();
    };
    // A type can have the method through one that is embedded in it.
    let mut open: Vec<u32> = all(*rarest).filter_map(|one| index.owner(one)).collect();
    let mut types = FxHashSet::default();
    while let Some(of) = open.pop() {
        if types.insert(of) {
            open.extend(resolver.children(of));
        }
    }
    let mut types: Vec<u32> = types.into_iter().collect();
    types.sort_unstable();
    let fits = |of: u32| {
        if !matches!(index.kind(of), SymbolKind::Struct | SymbolKind::TypeAlias) {
            return None;
        }
        let mut kept = Vec::new();
        for (name, promise) in &promised {
            let found = resolver.step(&Seen::Instance(of), index.text(*name), Want::Call, 0);
            let Seen::Symbols(list) = found.0 else {
                return None;
            };
            let [one] = list.as_slice() else { return None };
            let params = |one: u32| index.symbols[one as usize].params.len();
            // A name with a small letter is known in its package only.
            let is_hidden = index.text(*name).starts_with(char::is_lowercase)
                && !resolver.is_same_package(*one, *promise);
            let is_method = index.kind(*one) == SymbolKind::Method;
            if !is_method || is_hidden || params(*one) != params(*promise) {
                return None;
            }
            kept.push((*one, *promise));
        }
        Some((of, kept))
    };
    types.into_iter().filter_map(fits).collect()
}

/// Methods of an interface and of those embedded in it, by name. `None` when
/// one of them is not known.
fn promised(resolver: &Resolver<'_>, interface: u32) -> Option<Vec<(u32, u32)>> {
    let index = &resolver.index;
    let (mut open, mut seen) = (vec![interface], FxHashSet::default());
    let mut all = Vec::new();
    while let Some(of) = open.pop() {
        if !seen.insert(of) {
            continue;
        }
        if index.kind(of) != SymbolKind::Interface {
            return None;
        }
        let methods = index.members.of(of);
        all.extend(methods.filter(|(_, one)| index.kind(*one) == SymbolKind::Method));
        for parent in resolver.parents.get(&of).into_iter().flatten() {
            let ParentType::Known(parent) = parent.what else {
                return None;
            };
            open.push(parent);
        }
    }
    all.sort_unstable();
    all.dedup_by_key(|one| one.0);
    Some(all)
}
