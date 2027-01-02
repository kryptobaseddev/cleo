//! What the extraction gives for one file.
//!
//! Names stand once in [`FileFacts::names`]; everything else points to them by
//! number. Offsets are UTF-16 units, lines start at 1, columns at 0. Nothing in
//! here holds the path of the file, so the facts depend on its bytes alone.

use std::hash::{DefaultHasher, Hasher};

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

/// Place of a name in [`FileFacts::names`].
pub type NameId = u32;
/// Place of a symbol in [`FileFacts::symbols`].
pub type SymbolIndex = u32;
/// Place of an import in [`FileFacts::imports`].
pub type ImportIndex = u32;

/// Kind of a symbol. The names are those of the graph store.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SymbolKind {
    /// Namespace of TypeScript or C++.
    Namespace,
    /// Module of Rust or Ruby, or a declared outside module.
    Module,
    /// Function that belongs to no type.
    Function,
    /// Function of a type.
    Method,
    /// Function that makes a value of its type.
    Constructor,
    /// Class.
    Class,
    /// Interface.
    Interface,
    /// Struct.
    Struct,
    /// Rust trait.
    Trait,
    /// Rust impl block.
    Impl,
    /// Type with another name.
    TypeAlias,
    /// Enumeration.
    Enum,
    /// Field, property or attribute.
    Property,
    /// Value that is not assigned again.
    Constant,
    /// Top-level variable.
    Variable,
    /// Rust static.
    Static,
    /// Java record.
    Record,
    /// Macro.
    Macro,
    /// Union.
    Union,
    /// C typedef.
    Typedef,
    /// Java annotation.
    Annotation,
}

impl SymbolKind {
    /// Says whether symbols of this kind own methods and properties.
    #[must_use]
    pub fn is_type(self) -> bool {
        matches!(
            self,
            Self::Class
                | Self::Interface
                | Self::Struct
                | Self::Trait
                | Self::Enum
                | Self::Record
                | Self::Union
                | Self::Annotation
                | Self::TypeAlias
        )
    }
}

/// How the type of a value is known.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TypeOrigin {
    /// The type is written down.
    Written,
    /// The value is made by the constructor of the type.
    Constructed,
    /// The value is what the named function gives back.
    Returned,
}

/// One step towards the type of a value: a name, and what it stands for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeHint {
    /// How the type is known.
    pub origin: TypeOrigin,
    /// Name of the type, or of the function for [`TypeOrigin::Returned`].
    pub name: NameId,
    /// Meaning of the first name of it. A type parameter `T` is no class `T`.
    pub binding: Binding,
}

/// One parameter of a function.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Param {
    /// Name, or the pattern as written.
    pub name: NameId,
    /// Written type without type arguments.
    pub type_name: Option<NameId>,
}

/// A named piece of code.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Symbol {
    /// Kind.
    pub kind: SymbolKind,
    /// Name as written, `<anon#k>` for a function without one.
    pub name: NameId,
    /// Own part of the id, escaped and numbered. See [`FileFacts::symbol_id`].
    pub part: NameId,
    /// Symbol this one belongs to.
    pub owner: Option<SymbolIndex>,
    /// Owner type when it is not declared in this file.
    pub owner_type: Option<NameId>,
    /// Visible outside its file, by the rule of the language.
    pub exported: bool,
    /// Its name is a property of an object, as in `{ run() {} }`, and no name
    /// that code around it can use.
    pub in_object: bool,
    /// First line.
    pub start_line: u32,
    /// Last line.
    pub end_line: u32,
    /// Start of the declaration.
    pub start: u32,
    /// End of the declaration.
    pub end: u32,
    /// Start of the comment, decorators and keywords in front of it.
    pub lead_start: u32,
    /// Start of the body, or the end when there is none. The text from
    /// `start` to here is the signature.
    pub body_start: u32,
    /// Parameters.
    pub params: Vec<Param>,
    /// Return type as written.
    pub return_type: Option<NameId>,
    /// Type of the value that a call gives: `User` for `Promise<User>`.
    pub returns: Option<TypeHint>,
    /// What is known about the type of a property, constant or variable.
    pub value_type: Option<TypeHint>,
    /// First sentence of the comment above, at most 200 characters.
    pub doc: Option<NameId>,
}

/// A place in the file.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    /// Start.
    pub start: u32,
    /// End.
    pub end: u32,
    /// Line of the start.
    pub line: u32,
    /// Column of the start.
    pub column: u32,
}

/// How a file brings in another module.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportKind {
    /// Ordinary import of names or of a whole module.
    Named,
    /// Only the types are used.
    TypeOnly,
    /// The module is only run.
    SideEffect,
    /// Every public name becomes visible without being listed.
    Wildcard,
    /// `require` call.
    Require,
    /// `import()` call with a fixed text.
    Dynamic,
    /// `#include`.
    Include,
}

/// One imported name.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Import {
    /// Kind.
    pub kind: ImportKind,
    /// Path as written.
    pub source: NameId,
    /// Name in the other module, `default`, or `*` for the whole module.
    pub imported: Option<NameId>,
    /// Name in this file.
    pub local: Option<NameId>,
    /// The code does not say the local name. It is guessed from the path, as in
    /// Go, where only the package itself knows it.
    pub guessed: bool,
    /// Symbol in which the import stands. `None` is the file.
    pub scope: Option<SymbolIndex>,
    /// Given on to users of this file.
    pub reexported: bool,
    /// Place.
    pub place: Place,
}

/// A name that the file gives to others under a rule of its own: a list, a
/// default, or something passed on from another module.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Export {
    /// Name for others, `*` for everything of `source`.
    pub name: NameId,
    /// Name in this file, or in `source`. `None` for an expression.
    pub local: Option<NameId>,
    /// Module it comes from.
    pub source: Option<NameId>,
    /// Only the type.
    pub type_only: bool,
    /// Place.
    pub place: Place,
}

/// How a type is used.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TypeUseKind {
    /// Written as the type of a value or result, in an alias, a cast or a check.
    Annotation,
    /// Argument of another type: `Order` in `List<Order>`.
    Argument,
    /// Element of a list or map: `Order` in `Order[]`.
    Element,
    /// Bound of a type parameter: `Order` in `T extends Order`.
    Bound,
    /// Decorator, annotation or attribute: `Order` in `@Order`.
    Decorator,
}

/// Use of a type, or of a decorator.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeUse {
    /// Nearest symbol around the place, its decorators included. `None` is the
    /// file.
    pub owner: Option<SymbolIndex>,
    /// Name as written, without type arguments.
    pub name: NameId,
    /// Kind.
    pub kind: TypeUseKind,
    /// Meaning of the first name.
    pub binding: Binding,
    /// Place.
    pub place: Place,
}

/// Kind of a local name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalKind {
    /// Parameter.
    Parameter,
    /// Variable inside a function or block.
    Variable,
    /// Name of a caught error.
    Catch,
    /// Parameter that stands for a type, such as `T`.
    TypeParameter,
}

/// What a name means at its place, by the scopes of this file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Binding {
    /// Nothing in this file declares it.
    Unbound,
    /// This symbol.
    Symbol(SymbolIndex),
    /// This import.
    Import(ImportIndex),
    /// A local name that hides everything outside.
    Local(LocalKind),
    /// More than one symbol: place in [`FileFacts::candidates`].
    Ambiguous(u32),
    /// The type around the code: `this`, `self`, `super`.
    OwnType(SymbolIndex),
    /// The result of an expression, not a name.
    Expression,
}

/// Form of a call.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CallForm {
    /// `f()`
    Free,
    /// `x.f()` or `X::f()`
    Member,
    /// `new X()`
    Constructor,
    /// `f!()`
    Macro,
}

/// Whether a place reads or writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccessMode {
    /// Read.
    Read,
    /// Write.
    Write,
    /// Both, as in `x += 1`.
    ReadWrite,
}

/// Value in front of a member.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receiver {
    /// Dotted path as written. `None` for the result of an expression.
    pub path: Option<NameId>,
    /// What is known about the type of its first name or of the expression.
    pub type_hint: Option<TypeHint>,
}

/// A call.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    /// Function around the call. `None` is the file.
    pub caller: Option<SymbolIndex>,
    /// Called name.
    pub name: NameId,
    /// Form.
    pub form: CallForm,
    /// Value in front of the name.
    pub receiver: Option<Receiver>,
    /// Number of arguments. `None` when a spread hides it.
    pub arguments: Option<u16>,
    /// Meaning of the name, or of the first name of the receiver.
    pub binding: Binding,
    /// Place.
    pub place: Place,
}

/// Use of a property, constant, variable, or of a function as a value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    /// Function around the place. `None` is the file.
    pub owner: Option<SymbolIndex>,
    /// Used name.
    pub name: NameId,
    /// Value in front of the name.
    pub receiver: Option<Receiver>,
    /// Mode.
    pub mode: AccessMode,
    /// The name is a key in a value of this type of Go. If that is a struct, it
    /// names a field and not what the binding says.
    pub key_of: Option<NameId>,
    /// Meaning of the name, or of the first name of the receiver.
    pub binding: Binding,
    /// Place.
    pub place: Place,
}

/// What a place leaves open until the program runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DynamicKind {
    /// Which member is used: `a[name]`.
    Member,
    /// Which module is brought in: `import(path)`. Only where the names that are
    /// taken from it cannot be seen either.
    Module,
}

/// A use of something that only the running program knows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicUse {
    /// Function around the place. `None` is the file.
    pub owner: Option<SymbolIndex>,
    /// Kind.
    pub kind: DynamicKind,
    /// Value in front of a member.
    pub receiver: Option<Receiver>,
    /// Meaning of the first name of the receiver.
    pub binding: Binding,
    /// Start of the path of a module, as far as it is fixed: `./own/`.
    pub source: Option<NameId>,
    /// Place.
    pub place: Place,
}

/// Relation of a type to its parent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HeritageKind {
    /// Takes over code.
    Extends,
    /// Promises to have the methods.
    Implements,
}

/// A parent that a type names.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Heritage {
    /// Name of the child.
    pub child: NameId,
    /// Meaning of the child.
    pub child_binding: Binding,
    /// Name of the parent as written, without type arguments.
    pub parent: NameId,
    /// Meaning of the first name of the parent.
    pub parent_binding: Binding,
    /// Relation.
    pub kind: HeritageKind,
    /// Place of the parent.
    pub place: Place,
}

/// All that one file says.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileFacts {
    /// Every name once.
    pub names: Vec<Box<str>>,
    /// Package the file says it belongs to, in Go and Java.
    pub package: Option<NameId>,
    /// Symbols in source order.
    pub symbols: Vec<Symbol>,
    /// Imports in source order.
    pub imports: Vec<Import>,
    /// Exports in source order.
    pub exports: Vec<Export>,
    /// Parents of types.
    pub heritage: Vec<Heritage>,
    /// Calls with a name.
    pub calls: Vec<Call>,
    /// Accesses with a name.
    pub accesses: Vec<Access>,
    /// Uses of types and decorators. Type parameters are left out.
    pub type_uses: Vec<TypeUse>,
    /// Groups of symbols for [`Binding::Ambiguous`].
    pub candidates: Vec<Vec<SymbolIndex>>,
    /// Names and paths of names that stand alone in a text, step by step: `sell`
    /// in `Pick<Shop, 'sell'>`. They may be uses that no reader knows.
    pub texts: Vec<NameId>,
    /// Uses that could reach more than a name says.
    pub dynamic: Vec<DynamicUse>,
    /// Calls of something that has no name, such as `handlers[key]()`.
    pub dynamic_calls: u32,
    /// Accesses by a computed name.
    pub dynamic_accesses: u32,
    /// Line of the first syntax error.
    pub syntax_error: Option<u32>,
    /// Schema objects, for SQL files.
    pub sql: Option<crate::sql::SqlFacts>,
}

impl FileFacts {
    /// Gives the text of a name, empty for a number that is not in the table.
    #[must_use]
    pub fn name(&self, id: NameId) -> &str {
        self.names.get(id as usize).map_or("", AsRef::as_ref)
    }

    /// Builds the stable id of a symbol: `<path>::<qualified name>`.
    #[must_use]
    pub fn symbol_id(&self, path: &str, index: SymbolIndex) -> String {
        format!("{path}::{}", self.qualified_name(index))
    }

    /// Builds the qualified name of a symbol: its parts joined by dots.
    #[must_use]
    pub fn qualified_name(&self, index: SymbolIndex) -> String {
        let mut parts = Vec::new();
        let mut next = Some(index);
        while let Some(symbol) = next.and_then(|at| self.symbols.get(at as usize)) {
            parts.push(self.name(symbol.part));
            if symbol.owner.is_none()
                && let Some(owner) = symbol.owner_type
            {
                parts.push(last_step(self.name(owner)));
            }
            // An owner always stands at another place; the limit ends the walk
            // if data from outside says otherwise.
            if parts.len() > self.symbols.len() + 1 {
                break;
            }
            next = symbol.owner;
        }
        parts.reverse();
        parts.join(".")
    }

    /// Finds symbols whose id another symbol before them has too. There should be
    /// none: links to such an id would lead to the wrong one.
    #[must_use]
    pub fn repeated_ids(&self) -> Vec<SymbolIndex> {
        let mut marks = IdMarks::new(self.symbols.len());
        let mut seen: FxHashMap<u64, SymbolIndex> = FxHashMap::default();
        let mut repeated = Vec::new();
        for index in 0..self.symbols.len() as SymbolIndex {
            let first = *seen.entry(marks.of(self, index)).or_insert(index);
            if first != index && self.qualified_name(first) == self.qualified_name(index) {
                repeated.push(index);
            }
        }
        repeated
    }

    /// Shows every name number to `visit`, which may change it.
    pub(crate) fn each_name(&mut self, mut visit: impl FnMut(&mut NameId)) {
        fn hint(hint: &mut Option<TypeHint>, visit: &mut impl FnMut(&mut NameId)) {
            if let Some(hint) = hint {
                visit(&mut hint.name);
            }
        }
        fn receiver(receiver: &mut Option<Receiver>, visit: &mut impl FnMut(&mut NameId)) {
            if let Some(receiver) = receiver {
                receiver.path.iter_mut().for_each(&mut *visit);
                hint(&mut receiver.type_hint, visit);
            }
        }
        self.package.iter_mut().for_each(&mut visit);
        for symbol in &mut self.symbols {
            visit(&mut symbol.name);
            visit(&mut symbol.part);
            symbol.owner_type.iter_mut().for_each(&mut visit);
            symbol.return_type.iter_mut().for_each(&mut visit);
            symbol.doc.iter_mut().for_each(&mut visit);
            hint(&mut symbol.returns, &mut visit);
            hint(&mut symbol.value_type, &mut visit);
            for param in &mut symbol.params {
                visit(&mut param.name);
                param.type_name.iter_mut().for_each(&mut visit);
            }
        }
        for import in &mut self.imports {
            visit(&mut import.source);
            import.imported.iter_mut().for_each(&mut visit);
            import.local.iter_mut().for_each(&mut visit);
        }
        for export in &mut self.exports {
            visit(&mut export.name);
            export.local.iter_mut().for_each(&mut visit);
            export.source.iter_mut().for_each(&mut visit);
        }
        for heritage in &mut self.heritage {
            visit(&mut heritage.child);
            visit(&mut heritage.parent);
        }
        for call in &mut self.calls {
            visit(&mut call.name);
            receiver(&mut call.receiver, &mut visit);
        }
        for access in &mut self.accesses {
            visit(&mut access.name);
            access.key_of.iter_mut().for_each(&mut visit);
            receiver(&mut access.receiver, &mut visit);
        }
        for one in &mut self.type_uses {
            visit(&mut one.name);
        }
        self.texts.iter_mut().for_each(&mut visit);
        for one in &mut self.dynamic {
            receiver(&mut one.receiver, &mut visit);
            one.source.iter_mut().for_each(&mut visit);
        }
    }

    /// Checks that every number points to something. Data from a cache is not
    /// used before this has passed.
    pub(crate) fn is_sound(&mut self) -> bool {
        let names = self.names.len();
        let symbols = self.symbols.len();
        let imports = self.imports.len();
        let groups = self.candidates.len();
        let mut sound = true;
        self.each_name(|name| sound &= (*name as usize) < names);
        let symbol = |index: Option<SymbolIndex>| index.is_none_or(|at| (at as usize) < symbols);
        let binding = |binding: Binding| match binding {
            Binding::Symbol(at) | Binding::OwnType(at) => (at as usize) < symbols,
            Binding::Import(at) => (at as usize) < imports,
            Binding::Ambiguous(at) => (at as usize) < groups,
            Binding::Unbound | Binding::Local(_) | Binding::Expression => true,
        };
        let hint = |hint: Option<TypeHint>| hint.is_none_or(|hint| binding(hint.binding));
        let receiver = |receiver: Option<Receiver>| receiver.is_none_or(|one| hint(one.type_hint));
        sound
            && self
                .symbols
                .iter()
                .all(|one| symbol(one.owner) && hint(one.value_type) && hint(one.returns))
            && self.imports.iter().all(|one| symbol(one.scope))
            && self.candidates.iter().flatten().all(|at| symbol(Some(*at)))
            && self
                .calls
                .iter()
                .all(|one| symbol(one.caller) && binding(one.binding) && receiver(one.receiver))
            && self
                .accesses
                .iter()
                .all(|one| symbol(one.owner) && binding(one.binding) && receiver(one.receiver))
            && self
                .type_uses
                .iter()
                .all(|one| symbol(one.owner) && binding(one.binding))
            && self
                .dynamic
                .iter()
                .all(|one| symbol(one.owner) && binding(one.binding) && receiver(one.receiver))
            && self
                .heritage
                .iter()
                .all(|one| binding(one.child_binding) && binding(one.parent_binding))
    }
}

/// Last name of a path: `C` in `a::b::C`.
pub(crate) fn last_step(path: &str) -> &str {
    path.rsplit(['.', ':']).next().unwrap_or(path)
}

/// Marks that are equal when two ids are equal. Building the ids themselves
/// would take the square of the time in deep nesting.
pub(crate) struct IdMarks {
    marks: Vec<Option<u64>>,
}

impl IdMarks {
    pub(crate) fn new(symbols: usize) -> Self {
        Self {
            marks: vec![None; symbols],
        }
    }

    /// Mark of the id `<before>.<part>`. Dots inside a name are escaped, so the
    /// same names give the same mark, however they came together.
    pub(crate) fn step(before: u64, part: &str) -> u64 {
        part.split('.').fold(before, |before, name| {
            let mut hash = DefaultHasher::new();
            hash.write_u64(before);
            hash.write(name.as_bytes());
            hash.finish()
        })
    }

    /// Mark of what stands in front of the own part of a symbol.
    pub(crate) fn before(&mut self, facts: &FileFacts, symbol: &Symbol) -> u64 {
        match (symbol.owner, symbol.owner_type) {
            (Some(owner), _) => self.of(facts, owner),
            (None, Some(owner)) => Self::step(0, last_step(facts.name(owner))),
            (None, None) => 0,
        }
    }

    /// Mark of a symbol. An owner may stand behind its members.
    pub(crate) fn of(&mut self, facts: &FileFacts, index: SymbolIndex) -> u64 {
        let mut open = vec![index];
        while let Some(at) = open.last().copied() {
            let Some(symbol) = facts.symbols.get(at as usize) else {
                return 0;
            };
            if let Some(owner) = symbol.owner
                && self.marks.get(owner as usize) == Some(&None)
                // A circle can only come from damaged data.
                && open.len() <= facts.symbols.len()
            {
                open.push(owner);
                continue;
            }
            open.pop();
            let before = match (symbol.owner, symbol.owner_type) {
                (Some(owner), _) => self
                    .marks
                    .get(owner as usize)
                    .copied()
                    .flatten()
                    .unwrap_or(0),
                (None, Some(owner)) => Self::step(0, last_step(facts.name(owner))),
                (None, None) => 0,
            };
            self.set(at, Self::step(before, facts.name(symbol.part)));
        }
        self.marks
            .get(index as usize)
            .copied()
            .flatten()
            .unwrap_or(0)
    }

    pub(crate) fn set(&mut self, index: SymbolIndex, mark: u64) {
        if let Some(slot) = self.marks.get_mut(index as usize) {
            *slot = Some(mark);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn symbol(name: NameId, owner: Option<SymbolIndex>) -> Symbol {
        Symbol {
            kind: SymbolKind::Function,
            name,
            part: name,
            owner,
            owner_type: None,
            exported: false,
            in_object: false,
            start_line: 1,
            end_line: 1,
            start: 0,
            end: 1,
            lead_start: 0,
            body_start: 1,
            params: Vec::new(),
            return_type: None,
            returns: None,
            value_type: None,
            doc: None,
        }
    }

    #[test]
    fn two_ways_to_one_id_are_found() {
        let mut facts = FileFacts {
            names: ["a", "b", "a.b", "c"].map(Into::into).to_vec(),
            symbols: vec![symbol(0, None), symbol(1, Some(0)), symbol(3, Some(0))],
            ..FileFacts::default()
        };
        assert!(facts.repeated_ids().is_empty());
        facts.symbols.push(symbol(2, None));
        assert_eq!(facts.repeated_ids(), [3]);
        assert_eq!(facts.qualified_name(1), facts.qualified_name(3));
    }
}
