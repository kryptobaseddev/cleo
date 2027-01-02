//! The frame every language is read in: one walk over the syntax tree, the
//! scopes of names, symbols, and references that are bound at the end.
//!
//! A language only says what a node means. Walking, ids, comments, scopes and
//! places are the same for all of them and stand here.

use std::borrow::Cow;

use rustc_hash::{FxHashMap, FxHashSet};
use tree_sitter::Node;

use crate::facts::{
    Access, AccessMode, Binding, Call, CallForm, DynamicKind, DynamicUse, Export, FileFacts,
    Heritage, HeritageKind, IdMarks, Import, ImportKind, LocalKind, NameId, Param, Place, Receiver,
    Symbol, SymbolKind, TypeHint, TypeOrigin, TypeUse, TypeUseKind,
};
use crate::grammar::{F, Grammar, K};
use crate::text::{LineIndex, escape_part, first_sentence, returned_type, type_name};

/// Marks a number that points to nothing.
pub(crate) const NONE: u32 = u32::MAX;

/// Chains such as `a.b.c` are followed this far. Longer ones are generated.
const CHAIN_LIMIT: usize = 16;
/// Wrappers such as parentheses are looked through this far.
pub(crate) const PEEL_LIMIT: usize = 64;
/// The walk asks for the deadline once in this many nodes.
const STEPS_PER_CHECK: u32 = 4096;
/// A name that leads to an import, and on to another, is followed this often.
const PATH_LIMIT: u8 = 4;
/// Written types longer than this are generated data, not something to read.
const TYPE_TEXT_LIMIT: usize = 2048;

/// What a name may stand for. A look-up asks for one of them.
pub(crate) mod meaning {
    /// Something with a value.
    pub(crate) const VALUE: u8 = 1;
    /// A type.
    pub(crate) const TYPE: u8 = 2;
    /// Something that can be called.
    pub(crate) const CALL: u8 = 4;
    /// Everything.
    pub(crate) const ANY: u8 = VALUE | TYPE | CALL;
}

/// What the walk does after a node was read.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    /// Read its children.
    Descend,
    /// Go on behind it.
    Skip,
}

/// The time was over, or the host cancelled.
pub(crate) struct Stopped;

/// First part of a chain such as `a.b.c`.
pub(crate) enum Root<'t> {
    /// A name.
    Name(&'t str),
    /// `this`, `self` or `super`, with the word as written.
    Own(&'t str),
    /// A module that is brought in on the spot: `require('a').b`.
    Module(&'t str, ImportKind),
}

/// A type hint before its name has a number.
pub(crate) type Hint<'t> = (TypeOrigin, &'t str);

/// What a language adds to the common walk.
pub(crate) trait Extract: Sync {
    /// Reads one named node. Its parents are in [`Context::path`].
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step;

    /// Splits a member expression into object and member.
    fn member<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)>;

    /// Recognizes the first part of a chain.
    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>>;

    /// Looks through parentheses and the like.
    fn peel<'t>(&self, _cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        node
    }

    /// Says what is known about the type of an expression.
    fn hint<'t>(&self, _cx: &Context<'t>, _node: Node<'t>) -> Option<Hint<'t>> {
        None
    }

    /// A local name counts only from its declaration on.
    fn is_sequential(&self) -> bool {
        false
    }

    /// Names can come from other files without an import that lists them.
    fn sees_other_files(&self) -> bool {
        false
    }

    /// Last changes before the references are bound.
    fn finish(&self, _cx: &mut Context<'_>) {}
}

/// State that ends with the node that set it.
#[derive(Clone, Copy)]
pub(crate) struct Frame {
    /// Scope of names.
    pub(crate) scope: u32,
    /// Symbol that owns new symbols.
    pub(crate) owner: u32,
    /// Function around the code.
    pub(crate) caller: u32,
    /// Type that `this` means.
    pub(crate) this: u32,
    /// Where the property path of the owner begins in the prefix.
    base: u32,
    /// Length of the prefix.
    length: u32,
    /// New symbols are visible outside.
    pub(crate) exported: bool,
    /// New symbols stand below the node that is being read, not at it.
    below: bool,
}

/// One open node above the current one.
#[derive(Clone, Copy)]
pub(crate) struct Level<'t> {
    pub(crate) node: Node<'t>,
    pub(crate) kind: K,
    saved: Frame,
}

/// Kind of a scope.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScopeKind {
    /// File, or a namespace with its own top level.
    Top,
    /// Function.
    Function,
    /// Block.
    Block,
    /// Body of a type.
    Type,
}

struct Scope {
    parent: u32,
    kind: ScopeKind,
    /// Names outside are not visible in here.
    closed: bool,
}

/// What a declared name points to.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Target {
    Symbol(u32),
    Import(u32),
    Local(LocalKind),
    /// A parameter that stands for the type around it.
    This(u32),
}

struct Declared {
    target: Target,
    meaning: u8,
    position: u32,
    hint: Option<TypeHint>,
    /// The one declared before under the same name in the same scope.
    previous: u32,
}

#[derive(Clone, Copy)]
enum Start {
    Name(NameId),
    Import(u32),
    Own,
    Expression,
}

enum Use {
    Call {
        form: CallForm,
        arguments: Option<u16>,
    },
    Access {
        mode: AccessMode,
    },
    /// A name alone that is a call unless it is a local variable.
    BareCall,
    Heritage {
        child: NameId,
        child_symbol: u32,
        kind: HeritageKind,
    },
    Type {
        kind: TypeUseKind,
    },
    Dynamic {
        kind: DynamicKind,
        source: Option<NameId>,
    },
}

struct Reference {
    what: Use,
    name: NameId,
    start: Start,
    receiver: Option<Receiver>,
    meaning: u8,
    scope: u32,
    caller: u32,
    this: u32,
    from: u32,
    to: u32,
}

/// What stands in front of a member.
pub(crate) struct Chain {
    start: Start,
    receiver: Receiver,
    /// Written with `::`, so the first name is no variable.
    is_space: bool,
    /// Place of the first name.
    first: Option<(u32, u32)>,
}

impl Chain {
    /// Marks a chain that is written with `::`.
    pub(crate) fn of_space(self) -> Self {
        Self {
            is_space: true,
            ..self
        }
    }
}

/// Comments and decorators that wait for the declaration below them.
#[derive(Default)]
struct Lead {
    start: usize,
    end: usize,
    comment: Option<(usize, usize)>,
}

/// Facts about a symbol that only matter until the end of the file.
struct Extra {
    /// Not visible outside whatever its owner says.
    private: bool,
    /// Where the name of the owner type is looked up.
    scope: u32,
}

/// The state of one file.
pub(crate) struct Context<'t> {
    pub(crate) source: &'t str,
    pub(crate) grammar: &'static Grammar,
    pub(crate) frame: Frame,
    pub(crate) path: Vec<Level<'t>>,
    pub(crate) facts: FileFacts,
    /// Names a local list makes public.
    pub(crate) listed: FxHashSet<NameId>,
    /// Names a function takes from outside: `global` and `nonlocal`.
    pub(crate) declared_outside: FxHashSet<(u32, NameId)>,
    /// Modules that take in every name of the module around them.
    pub(crate) sees_around: FxHashSet<u32>,
    /// Types and namespaces by owner and name.
    spaces: FxHashMap<(u32, NameId), u32>,
    /// Scope inside of a type or namespace.
    inner: FxHashMap<u32, u32>,
    /// Types whose next members are private, for `private` of Ruby.
    pub(crate) private_from_here: FxHashSet<u32>,
    members: FxHashSet<(u32, NameId)>,
    /// The walk is over: no name is declared any more.
    is_settled: bool,
    /// What names mean by scope and wanted meaning, once it is known.
    bound: FxHashMap<(u32, NameId, u8), Binding>,
    /// Groups of symbols that share a name, by their members.
    groups: FxHashMap<Vec<u32>, u32>,
    names: FxHashMap<Cow<'t, str>, NameId>,
    prefix: Vec<NameId>,
    scopes: Vec<Scope>,
    heads: FxHashMap<(u32, NameId), u32>,
    declared: Vec<Declared>,
    references: Vec<Reference>,
    /// Names in texts that were noted already.
    texts: FxHashSet<NameId>,
    handled: FxHashSet<(u32, u32)>,
    /// Names that are fields if a type is a struct, by where they begin.
    maybe_fields: FxHashMap<u32, &'t str>,
    extras: Vec<Extra>,
    signatures: FxHashMap<(u32, NameId, NameId), u32>,
    lead: Lead,
}

impl<'t> Context<'t> {
    pub(crate) fn new(source: &'t str, grammar: &'static Grammar) -> Self {
        Self {
            source,
            grammar,
            frame: Frame {
                scope: 0,
                owner: NONE,
                caller: NONE,
                this: NONE,
                base: 0,
                length: 0,
                exported: false,
                below: false,
            },
            path: Vec::new(),
            facts: FileFacts::default(),
            listed: FxHashSet::default(),
            declared_outside: FxHashSet::default(),
            sees_around: FxHashSet::default(),
            spaces: FxHashMap::default(),
            inner: FxHashMap::default(),
            private_from_here: FxHashSet::default(),
            members: FxHashSet::default(),
            is_settled: false,
            bound: FxHashMap::default(),
            groups: FxHashMap::default(),
            names: FxHashMap::default(),
            prefix: Vec::new(),
            scopes: vec![Scope {
                parent: NONE,
                kind: ScopeKind::Top,
                closed: true,
            }],
            heads: FxHashMap::default(),
            declared: Vec::new(),
            references: Vec::new(),
            texts: FxHashSet::default(),
            handled: FxHashSet::default(),
            maybe_fields: FxHashMap::default(),
            extras: Vec::new(),
            signatures: FxHashMap::default(),
            lead: Lead::default(),
        }
    }

    // ---- nodes -----------------------------------------------------------

    pub(crate) fn kind(&self, node: Node<'_>) -> K {
        self.grammar.kind(node)
    }

    pub(crate) fn field(&self, node: Node<'t>, field: F) -> Option<Node<'t>> {
        match self.grammar.field(field) {
            0 => None,
            id => node.child_by_field_id(id),
        }
    }

    pub(crate) fn text(&self, node: Node<'_>) -> &'t str {
        self.slice(node.start_byte(), node.end_byte())
    }

    pub(crate) fn slice(&self, start: usize, end: usize) -> &'t str {
        self.source.get(start..end).unwrap_or("")
    }

    /// Text of a string without its quotes.
    pub(crate) fn unquoted(&self, node: Node<'_>) -> &'t str {
        let text = self.text(node);
        let Some(quote) = text
            .chars()
            .next()
            .filter(|one| matches!(one, '"' | '\'' | '`' | '<'))
        else {
            return text;
        };
        let close = if quote == '<' { '>' } else { quote };
        let inner = &text[1..];
        inner.strip_suffix(close).unwrap_or(inner)
    }

    /// Place of a text that was cut out of the source.
    fn range_of(&self, text: &str) -> Option<(u32, u32)> {
        let start = text
            .as_ptr()
            .addr()
            .checked_sub(self.source.as_ptr().addr())?;
        let end = start.checked_add(text.len())?;
        (!text.is_empty() && end <= self.source.len()).then_some((start as u32, end as u32))
    }

    /// Marks a text that needs no reading of its own any more.
    pub(crate) fn handle_text(&mut self, text: &str) {
        self.handled.extend(self.range_of(text));
    }

    /// All named children. The list ends the borrow of the tree cursor.
    pub(crate) fn children(&self, node: Node<'t>) -> Vec<Node<'t>> {
        node.named_children(&mut node.walk()).collect()
    }

    /// First named child of a kind.
    pub(crate) fn child(&self, node: Node<'t>, kind: K) -> Option<Node<'t>> {
        node.named_children(&mut node.walk())
            .find(|child| self.kind(*child) == kind)
    }

    /// The node on the way from a level down to the current node.
    pub(crate) fn below(&self, level: usize, current: Node<'t>) -> Node<'t> {
        self.path.get(level + 1).map_or(current, |level| level.node)
    }

    /// Kind of the node above the current one.
    pub(crate) fn parent(&self) -> K {
        self.path.last().map_or(K::Other, |level| level.kind)
    }

    /// Says whether the current node has this field in its parent. Only the
    /// walk knows it, so it is asked for the node that is being read.
    pub(crate) fn is_field_of_parent(&self, node: Node<'t>, field: F) -> bool {
        self.path
            .last()
            .and_then(|level| self.field(level.node, field))
            .is_some_and(|child| same_place(child, node))
    }

    /// Nearest level whose kind is not in `through`, with its place.
    pub(crate) fn level_above(&self, through: &[K]) -> Option<(usize, Level<'t>)> {
        self.path
            .iter()
            .enumerate()
            .rev()
            .take(PEEL_LIMIT)
            .find(|(_, level)| !through.contains(&level.kind))
            .map(|(at, level)| (at, *level))
    }

    // ---- names -----------------------------------------------------------

    pub(crate) fn name(&mut self, text: &'t str) -> NameId {
        self.intern(Cow::Borrowed(text))
    }

    pub(crate) fn owned_name(&mut self, text: String) -> NameId {
        self.intern(Cow::Owned(text))
    }

    fn intern(&mut self, text: Cow<'t, str>) -> NameId {
        if let Some(id) = self.names.get(&text) {
            return *id;
        }
        let id = self.facts.names.len() as NameId;
        self.facts.names.push(Box::from(text.as_ref()));
        self.names.insert(text, id);
        id
    }

    pub(crate) fn interned_hint(&mut self, hint: Option<Hint<'t>>) -> Option<TypeHint> {
        // What the name means is known at the end of the file.
        hint.map(|(origin, text)| TypeHint {
            origin,
            name: self.name(text),
            binding: Binding::Unbound,
        })
    }

    /// Notes a text if it is a name or a path of names and nothing else.
    pub(crate) fn note_text(&mut self, text: &'t str) {
        const LONGEST: usize = 200;
        // Letters in front of a quote say how the text is written.
        let inner = text
            .find(['"', '\'', '`'])
            .map_or(text, |at| &text[at + 1..]);
        let is_part = |one: char| one.is_alphanumeric() || matches!(one, '_' | '$');
        let inner = inner.trim_matches(|one| !is_part(one));
        if inner.len() > LONGEST
            || !inner
                .chars()
                .all(|one| is_part(one) || matches!(one, '.' | ':' | '#'))
        {
            return;
        }
        for step in inner.split(['.', ':', '#']) {
            if step.starts_with(|one: char| !one.is_ascii_digit()) {
                let name = self.name(step);
                if self.texts.insert(name) {
                    self.facts.texts.push(name);
                }
            }
        }
    }

    /// Adds a step to the property path of the symbols below this node.
    pub(crate) fn push_prefix(&mut self, name: NameId) {
        self.prefix.push(name);
        self.frame.length += 1;
    }

    // ---- comments --------------------------------------------------------

    /// Reads a comment. It may describe the declaration below it.
    pub(crate) fn comment(&mut self, node: Node<'_>) {
        let (start, end) = (node.start_byte(), node.end_byte());
        let text = self.slice(start, end);
        let line = self.source.get(..start).map_or("", |before| {
            before.rsplit_once('\n').map_or(before, |(_, line)| line)
        });
        let is_block = text.starts_with("/*");
        if !is_block && !line.trim().is_empty() {
            return;
        }
        if self.continues_lead(start, 1) && !text.starts_with("/**") {
            self.lead.end = end;
            if let Some(comment) = &mut self.lead.comment {
                comment.1 = end;
            } else {
                self.lead.comment = Some((start, end));
            }
        } else if self.continues_lead(start, 1) {
            self.lead.end = end;
            self.lead.comment = Some((start, end));
        } else {
            self.lead = Lead {
                start,
                end,
                comment: Some((start, end)),
            };
        }
    }

    /// Reads a decorator or attribute that stands beside its declaration.
    pub(crate) fn decorator(&mut self, node: Node<'_>) {
        let (start, end) = (node.start_byte(), node.end_byte());
        if self.continues_lead(start, 1) {
            self.lead.end = end;
        } else {
            self.lead = Lead {
                start,
                end,
                comment: None,
            };
        }
    }

    fn continues_lead(&self, start: usize, newlines: usize) -> bool {
        if self.lead.end == 0 || start < self.lead.end {
            return false;
        }
        // The text of a line comment may or may not hold its line end.
        let gap = self.slice(self.lead.end, start);
        gap.len() < 4096
            && gap.bytes().all(|byte| byte.is_ascii_whitespace())
            && gap.bytes().filter(|byte| *byte == b'\n').count() <= newlines
    }

    /// Start of the statement that holds a declaration: `export`, `const`.
    fn outer_start(&self, node: Node<'_>) -> usize {
        let mut start = node.start_byte();
        if self.frame.below {
            return start;
        }
        for level in self.path.iter().rev().take(PEEL_LIMIT) {
            let outer = level.node.start_byte();
            // `type ( A ...; B ... )` of Go: each has a comment of its own.
            let is_group = matches!(level.kind, K::TypeDeclaration | K::ConstDeclaration)
                && self.slice(outer, start).contains('(');
            if !level.kind.is_wrapper() || is_group {
                break;
            }
            start = outer;
        }
        start
    }

    // ---- symbols ---------------------------------------------------------

    /// Adds a symbol with a name of its own.
    pub(crate) fn symbol(&mut self, kind: SymbolKind, name: NameId, node: Node<'t>) -> u32 {
        self.push_prefix(name);
        let index = self.symbol_at_prefix(kind, node);
        self.prefix.pop();
        self.frame.length -= 1;
        index
    }

    /// Adds a symbol whose name is the last step of the property path.
    pub(crate) fn symbol_at_prefix(&mut self, kind: SymbolKind, node: Node<'t>) -> u32 {
        let path = self.prefix.get(self.frame.base as usize..).unwrap_or(&[]);
        let Some(name) = path.last().copied() else {
            return self.anonymous(kind, node);
        };
        let plain = path.len() == 1 && escape_part(self.facts.name(name)).is_none();
        let part = if plain {
            name
        } else {
            let steps: Vec<String> = path
                .iter()
                .map(|step| {
                    let text = self.facts.name(*step);
                    escape_part(text).unwrap_or_else(|| text.to_owned())
                })
                .collect();
            self.owned_name(steps.join("."))
        };
        self.add(kind, name, part, node)
    }

    /// Adds a function without a name. Its number is given at the end.
    pub(crate) fn anonymous(&mut self, kind: SymbolKind, node: Node<'t>) -> u32 {
        let name = self.name("<anon>");
        self.add(kind, name, name, node)
    }

    fn add(&mut self, kind: SymbolKind, name: NameId, part: NameId, node: Node<'t>) -> u32 {
        let (start, end) = (node.start_byte(), node.end_byte());
        let outer = self.outer_start(node);
        let mut lead_start = outer;
        let mut doc = None;
        // A decorator in front of `export` was read before its class.
        let holds_lead =
            self.lead.start <= outer && outer < self.lead.end && self.lead.end <= start;
        if holds_lead || self.continues_lead(outer, 1) {
            lead_start = self.lead.start;
            doc = self
                .lead
                .comment
                .and_then(|(from, to)| first_sentence(self.slice(from, to)))
                .map(|text| self.owned_name(text));
            // Used once: the next declaration has its own.
            self.lead = Lead::default();
        }
        let index = self.facts.symbols.len() as u32;
        self.facts.symbols.push(Symbol {
            kind,
            name,
            part,
            owner: index_or_none(self.frame.owner),
            owner_type: None,
            exported: self.frame.exported,
            in_object: false,
            start_line: 0,
            end_line: 0,
            start: start as u32,
            end: end as u32,
            lead_start: lead_start as u32,
            body_start: end as u32,
            params: Vec::new(),
            return_type: None,
            returns: None,
            value_type: None,
            doc,
        });
        self.extras.push(Extra {
            private: false,
            scope: self.frame.scope,
        });
        let is_space = kind.is_type() || matches!(kind, SymbolKind::Namespace | SymbolKind::Module);
        if is_space && part == name {
            self.spaces.entry((self.frame.owner, name)).or_insert(index);
        }
        index
    }

    pub(crate) fn symbol_mut(&mut self, index: u32) -> Option<&mut Symbol> {
        self.facts.symbols.get_mut(index as usize)
    }

    pub(crate) fn symbol_kind(&self, index: u32) -> Option<SymbolKind> {
        self.facts
            .symbols
            .get(index as usize)
            .map(|symbol| symbol.kind)
    }

    pub(crate) fn set_private(&mut self, index: u32) {
        if let Some(extra) = self.extras.get_mut(index as usize) {
            extra.private = true;
        }
    }

    /// Gives a symbol to a type that may stand elsewhere, even in another file.
    pub(crate) fn set_owner_type(&mut self, index: u32, owner: impl Into<Cow<'t, str>>) {
        let owner = self.intern(owner.into());
        if let Some(symbol) = self.symbol_mut(index) {
            symbol.owner = None;
            symbol.owner_type = Some(owner);
        }
    }

    /// Gives a symbol to another one of this file.
    pub(crate) fn set_owner(&mut self, index: u32, owner: u32) {
        if let Some(symbol) = self.symbol_mut(index) {
            symbol.owner = Some(owner);
            symbol.owner_type = None;
        }
    }

    pub(crate) fn set_in_object(&mut self, index: u32) {
        if let Some(symbol) = self.symbol_mut(index) {
            symbol.in_object = true;
        }
    }

    pub(crate) fn set_body(&mut self, index: u32, body: Option<Node<'_>>) {
        if let (Some(body), Some(symbol)) = (body, self.symbol_mut(index)) {
            symbol.body_start = body.start_byte() as u32;
        }
    }

    /// Stores the return type as written, without the colon or arrow.
    pub(crate) fn set_return_type(&mut self, index: u32, node: Option<Node<'_>>) {
        let Some(node) = node else { return };
        let text = self
            .text(node)
            .trim_start_matches(':')
            .trim_start_matches("->")
            .trim();
        if text.is_empty() || text.len() > TYPE_TEXT_LIMIT {
            return;
        }
        self.set_returns(index, returned_type(text));
        let text = self.name(text);
        if let Some(symbol) = self.symbol_mut(index) {
            symbol.return_type = Some(text);
        }
    }

    /// Stores the name of the type that a call gives.
    pub(crate) fn set_returns(&mut self, index: u32, name: Option<&'t str>) {
        let hint = self.interned_hint(name.map(|name| (TypeOrigin::Written, name)));
        if let Some(symbol) = self.symbol_mut(index) {
            symbol.returns = hint;
        }
    }

    pub(crate) fn set_value_type(&mut self, index: u32, hint: Option<Hint<'t>>) {
        let hint = self.interned_hint(hint);
        if let Some(symbol) = self.symbol_mut(index) {
            symbol.value_type = hint;
        }
    }

    /// Adds a parameter to the list of a function.
    pub(crate) fn param(&mut self, index: u32, name: Node<'_>, type_node: Option<Node<'_>>) {
        let name = self.name(self.text(name));
        let type_name = type_node
            .and_then(|node| type_name(self.text(node)))
            .map(|text| self.name(text));
        if let Some(symbol) = self.symbol_mut(index) {
            symbol.params.push(Param { name, type_name });
        }
    }

    /// Joins signatures without a body with the function they describe. Gives
    /// the symbol that stays. `has_body` ends the group. `variant` keeps
    /// signatures apart that are functions of their own; else it is [`NONE`].
    pub(crate) fn join_signature(&mut self, index: u32, has_body: bool, variant: NameId) -> u32 {
        let Some(symbol) = self.facts.symbols.get(index as usize) else {
            return index;
        };
        let key = (symbol.owner.unwrap_or(NONE), symbol.part, variant);
        let Some(first) = self.signatures.get(&key).copied() else {
            if !has_body {
                self.signatures.insert(key, index);
            }
            return index;
        };
        if has_body {
            self.signatures.remove(&key);
        }
        // Only the newest symbol can be taken back, and it always is one.
        if index as usize + 1 != self.facts.symbols.len() || first == index {
            return index;
        }
        let newest = self.facts.symbols.pop();
        self.extras.pop();
        if let (true, Some(newest), Some(kept)) =
            (has_body, newest, self.facts.symbols.get_mut(first as usize))
        {
            let doc = newest.doc.or(kept.doc);
            let exported = newest.exported || kept.exported;
            *kept = Symbol {
                doc,
                exported,
                ..newest
            };
        }
        first
    }

    // ---- scopes ----------------------------------------------------------

    /// Opens a scope that ends with the current node.
    pub(crate) fn open_scope(&mut self, kind: ScopeKind, closed: bool) {
        self.scopes.push(Scope {
            parent: self.frame.scope,
            kind,
            closed,
        });
        self.frame.scope = (self.scopes.len() - 1) as u32;
    }

    /// Makes a function the place of everything below this node.
    pub(crate) fn enter_function(&mut self, index: u32) {
        self.open_scope(ScopeKind::Function, false);
        self.own(index);
        self.frame.caller = index;
        self.frame.exported = false;
    }

    /// Makes a type the place of everything below this node.
    pub(crate) fn enter_type(&mut self, index: u32) {
        self.open_scope(ScopeKind::Type, false);
        self.own(index);
        self.frame.this = index;
        self.inner.insert(index, self.frame.scope);
    }

    /// Makes a namespace the place of everything below this node. `closed`: the
    /// names outside are not visible inside.
    pub(crate) fn enter_space(&mut self, index: u32, closed: bool) {
        self.open_scope(ScopeKind::Top, closed);
        self.own(index);
        self.inner.insert(index, self.frame.scope);
    }

    /// Finds a type or namespace that the current owner has already.
    pub(crate) fn known_space(&self, name: NameId, kind: SymbolKind) -> Option<u32> {
        let index = self.spaces.get(&(self.frame.owner, name)).copied()?;
        let is_same = self.symbol_kind(index) == Some(kind) && self.inner.contains_key(&index);
        is_same.then_some(index)
    }

    /// Goes back into a type or namespace: a second block of the same name adds
    /// to the first one, and is no second symbol.
    pub(crate) fn enter_again(&mut self, index: u32) {
        self.own(index);
        if let Some(scope) = self.inner.get(&index) {
            self.frame.scope = *scope;
        }
        if self.symbol_kind(index) != Some(SymbolKind::Namespace) {
            self.frame.this = index;
        }
    }

    /// Makes a symbol the owner of the symbols below this node.
    pub(crate) fn own(&mut self, index: u32) {
        self.frame.owner = index;
        self.frame.base = self.frame.length;
    }

    /// The same for members that are read together with their type, before the
    /// walk reaches them.
    pub(crate) fn own_members(&mut self, index: u32) {
        self.own(index);
        self.frame.below = true;
    }

    /// Says whether a declaration here belongs to the top level.
    pub(crate) fn is_top(&self) -> bool {
        self.frame.caller == NONE
            && self
                .scopes
                .get(self.frame.scope as usize)
                .is_some_and(|scope| scope.kind == ScopeKind::Top)
    }

    /// Says whether the current scope is the body of a type.
    pub(crate) fn is_in_type(&self) -> bool {
        self.scopes
            .get(self.frame.scope as usize)
            .is_some_and(|scope| scope.kind == ScopeKind::Type)
    }

    /// Scope around the current one.
    pub(crate) fn scope_around(&self) -> u32 {
        let scope = self.scopes.get(self.frame.scope as usize);
        scope.map_or(0, |scope| {
            if scope.parent == NONE {
                0
            } else {
                scope.parent
            }
        })
    }

    /// Scope of the module or file around a scope.
    fn module_scope(&self, scope: u32) -> u32 {
        let mut at = scope;
        while let Some(scope) = self.scopes.get(at as usize) {
            if scope.kind == ScopeKind::Top || scope.parent == NONE {
                break;
            }
            at = scope.parent;
        }
        at
    }

    /// Notes that the current module takes in every name around it.
    pub(crate) fn see_around(&mut self) {
        self.sees_around.insert(self.module_scope(self.frame.scope));
    }

    /// Finds the type or namespace that a path such as `super::a::T` names.
    pub(crate) fn resolve_path(&mut self, scope: u32, path: &str) -> Option<u32> {
        self.resolve_in(scope, path, PATH_LIMIT)
    }

    fn resolve_in(&mut self, scope: u32, path: &str, limit: u8) -> Option<u32> {
        let mut at = scope;
        let mut steps = path
            .split(['.', ':'])
            .filter(|step| !step.is_empty())
            .peekable();
        while let Some(step) = steps.next_if(|step| matches!(*step, "self" | "super" | "crate")) {
            at = self.module_scope(at);
            match step {
                "super" => at = self.scopes.get(at as usize)?.parent,
                // Only the crate knows where its top is.
                "crate" => return None,
                _ => {}
            }
        }
        let first = self.names.get(steps.next()?).copied()?;
        let mut found = loop {
            let wanted = meaning::TYPE | meaning::VALUE;
            match self.look_up(at, first, wanted, NONE, false).0 {
                Binding::Symbol(index) => break index,
                Binding::Ambiguous(group) => {
                    break self
                        .facts
                        .candidates
                        .get(group as usize)?
                        .first()
                        .copied()?;
                }
                Binding::Import(index) if limit > 0 => {
                    let import = self.facts.imports.get(index as usize)?;
                    let source = self.facts.name(import.source);
                    if !source.starts_with("self") && !source.starts_with("super") {
                        return None;
                    }
                    let path = format!("{source}::{}", self.facts.name(import.imported?));
                    break self.resolve_in(at, &path, limit - 1)?;
                }
                Binding::Unbound => {
                    let module = self.module_scope(at);
                    if !self.sees_around.contains(&module) {
                        return None;
                    }
                    at = self.scopes.get(module as usize)?.parent;
                }
                _ => return None,
            }
        };
        for step in steps {
            let name = self.names.get(step).copied()?;
            found = self.spaces.get(&(found, name)).copied()?;
        }
        Some(found)
    }

    /// Nearest scope that is not a block.
    pub(crate) fn function_scope(&self) -> u32 {
        let mut at = self.frame.scope;
        while let Some(scope) = self.scopes.get(at as usize) {
            if scope.kind != ScopeKind::Block || scope.parent == NONE {
                break;
            }
            at = scope.parent;
        }
        at
    }

    pub(crate) fn declare(
        &mut self,
        scope: u32,
        name: NameId,
        target: Target,
        meaning: u8,
        position: usize,
    ) {
        self.declare_typed(scope, name, target, meaning, position, None);
    }

    pub(crate) fn declare_typed(
        &mut self,
        scope: u32,
        name: NameId,
        target: Target,
        meaning: u8,
        position: usize,
        hint: Option<Hint<'t>>,
    ) {
        let hint = self.interned_hint(hint);
        let index = self.declared.len() as u32;
        let previous = self.heads.insert((scope, name), index).unwrap_or(NONE);
        self.declared.push(Declared {
            target,
            meaning,
            position: position as u32,
            hint,
            previous,
        });
    }

    /// Declares a name that stands for a type in the current scope.
    pub(crate) fn type_parameter(&mut self, node: Node<'_>) {
        self.handle(node);
        let name = self.name(self.text(node));
        let target = Target::Local(LocalKind::TypeParameter);
        self.declare(self.frame.scope, name, target, meaning::TYPE, 0);
    }

    /// Declares a local variable or parameter at its name node.
    pub(crate) fn declare_local(
        &mut self,
        scope: u32,
        node: Node<'_>,
        kind: LocalKind,
        hint: Option<Hint<'t>>,
    ) {
        self.declare_local_from(scope, node, kind, hint, node.start_byte());
    }

    /// The same for a name that is known only behind its declaration: in
    /// `let x = x.next()` the second `x` is an older one.
    pub(crate) fn declare_local_from(
        &mut self,
        scope: u32,
        node: Node<'_>,
        kind: LocalKind,
        hint: Option<Hint<'t>>,
        from: usize,
    ) {
        self.handle(node);
        let name = self.name(self.text(node));
        let target = Target::Local(kind);
        let what = meaning::VALUE | meaning::CALL;
        self.declare_typed(scope, name, target, what, from, hint);
    }

    /// Says whether the scope itself declares this name.
    pub(crate) fn has_name(&self, scope: u32, name: NameId) -> bool {
        self.heads.contains_key(&(scope, name))
    }

    /// Says whether the owner gets a property of this name for the first time.
    pub(crate) fn first_time(&mut self, name: NameId) -> bool {
        self.members.insert((self.frame.owner, name))
    }

    /// Says whether a node is the parameter that stands for the type around it.
    pub(crate) fn is_own_word(&self, node: Node<'_>) -> bool {
        let scope = self.function_scope();
        self.names
            .get(self.text(node))
            .and_then(|name| self.heads.get(&(scope, *name)))
            .and_then(|at| self.declared.get(*at as usize))
            .is_some_and(|declared| matches!(declared.target, Target::This(_)))
    }

    /// Marks a node that needs no reading of its own any more.
    pub(crate) fn handle(&mut self, node: Node<'_>) {
        self.handled
            .insert((node.start_byte() as u32, node.end_byte() as u32));
    }

    /// Notes that the name at a node is a key in a value of this type. If the
    /// type is a struct, the name is one of its fields.
    pub(crate) fn field_if_struct(&mut self, node: Node<'_>, made: &'t str) {
        self.maybe_fields.insert(node.start_byte() as u32, made);
    }

    pub(crate) fn is_handled(&self, node: Node<'_>) -> bool {
        self.handled
            .contains(&(node.start_byte() as u32, node.end_byte() as u32))
    }

    // ---- imports and exports ---------------------------------------------

    /// Adds an import and declares its local name in the current scope.
    pub(crate) fn import(
        &mut self,
        kind: ImportKind,
        source: NameId,
        imported: Option<NameId>,
        local: Option<NameId>,
        node: Node<'_>,
    ) -> u32 {
        let index = self.facts.imports.len() as u32;
        self.facts.imports.push(Import {
            kind,
            source,
            imported,
            local,
            guessed: false,
            scope: index_or_none(self.frame.owner),
            reexported: false,
            place: raw_place(node),
        });
        if let Some(local) = local {
            let scope = self.frame.scope;
            self.declare(
                scope,
                local,
                Target::Import(index),
                meaning::ANY,
                node.start_byte(),
            );
        }
        index
    }

    pub(crate) fn export(
        &mut self,
        name: NameId,
        local: Option<NameId>,
        source: Option<NameId>,
        type_only: bool,
        node: Node<'_>,
    ) {
        self.facts.exports.push(Export {
            name,
            local,
            source,
            type_only,
            place: raw_place(node),
        });
    }

    // ---- references ------------------------------------------------------

    /// Reads the value in front of a member and marks its names as read.
    pub(crate) fn chain(&mut self, language: &dyn Extract, object: Node<'t>) -> Chain {
        let mut steps: Vec<&'t str> = Vec::new();
        let mut node = language.peel(self, object);
        let (mut hint, mut first) = (None, None);
        let start = loop {
            match language.root(self, node) {
                Some(Root::Name(text)) => {
                    self.handle(node);
                    first = Some((node.start_byte() as u32, node.end_byte() as u32));
                    steps.push(text);
                    break Start::Name(self.name(text));
                }
                Some(Root::Own(text)) => {
                    self.handle(node);
                    steps.push(text);
                    break Start::Own;
                }
                Some(Root::Module(source, kind)) => {
                    self.handle(node);
                    steps.push("import");
                    let (source, whole) = (self.name(source), self.name("*"));
                    break Start::Import(self.import(kind, source, Some(whole), None, node));
                }
                None => {}
            }
            match language.member(self, node) {
                Some((inner, member)) if steps.len() < CHAIN_LIMIT => {
                    steps.push(self.text(member));
                    node = language.peel(self, inner);
                }
                _ => {
                    if steps.is_empty() {
                        hint = language.hint(self, node);
                    }
                    steps.clear();
                    break Start::Expression;
                }
            }
        };
        let path = match steps.as_slice() {
            [] => None,
            [one] => Some(self.name(one)),
            many => {
                let text: Vec<&str> = many.iter().rev().copied().collect();
                Some(self.owned_name(text.join(".")))
            }
        };
        Chain {
            start,
            receiver: Receiver {
                path,
                type_hint: self.interned_hint(hint),
            },
            first,
            is_space: false,
        }
    }

    /// Records that code uses a member of a value by a name that is not written.
    /// The value itself is still read where it stands.
    pub(crate) fn dynamic_member(&mut self, chain: Chain, node: Node<'_>) {
        if let Some(first) = chain.first {
            self.handled.remove(&first);
        }
        let what = Use::Dynamic {
            kind: DynamicKind::Member,
            source: None,
        };
        let (name, wanted) = (self.name("*"), meaning::VALUE | meaning::TYPE);
        self.refer(what, name, Some(chain), wanted, node);
    }

    /// Records that code brings in a module by a path that is not fixed, from
    /// this start on.
    pub(crate) fn dynamic_module(&mut self, source: Option<&'t str>, node: Node<'_>) {
        let what = Use::Dynamic {
            kind: DynamicKind::Module,
            source: source.map(|source| self.name(source)),
        };
        let (name, chain) = (self.name("*"), Self::expression_chain());
        self.refer(what, name, Some(chain), meaning::VALUE, node);
    }

    /// Makes a chain of a path that is written as one text: `a::b`, `a.b`.
    pub(crate) fn path_chain(&mut self, path: &'t str) -> Chain {
        self.handle_text(path);
        let first = path.split(['.', ':']).next().unwrap_or(path);
        let start = if first == "Self" {
            Start::Own
        } else if first.starts_with(|one: char| one.is_alphabetic() || one == '_') {
            Start::Name(self.name(first))
        } else {
            return Self::expression_chain();
        };
        let path = Some(self.name(path));
        Chain {
            start,
            receiver: Receiver {
                path,
                type_hint: None,
            },
            is_space: false,
            first: None,
        }
    }

    /// The chain of a path that starts at the type around the code.
    pub(crate) fn own_chain(&mut self, path: &'t str) -> Chain {
        let path = Some(self.name(path));
        Chain {
            start: Start::Own,
            receiver: Receiver {
                path,
                type_hint: None,
            },
            is_space: false,
            first: None,
        }
    }

    /// The chain of a value without a name of which only the type may be known.
    pub(crate) fn typed_chain(&mut self, hint: Option<Hint<'t>>) -> Chain {
        let mut chain = Self::expression_chain();
        chain.receiver.type_hint = self.interned_hint(hint);
        chain
    }

    /// The chain of a value that has no name.
    pub(crate) fn expression_chain() -> Chain {
        Chain {
            start: Start::Expression,
            receiver: Receiver {
                path: None,
                type_hint: None,
            },
            is_space: false,
            first: None,
        }
    }

    /// Calls a path that is written as one text.
    pub(crate) fn path_call(
        &mut self,
        path: &'t str,
        form: CallForm,
        arguments: Option<u16>,
        node: Node<'_>,
    ) {
        self.handle_text(path);
        let end = path.rfind(['.', ':']);
        let name = end.map_or(path, |end| path.get(end + 1..).unwrap_or(path));
        let before = end.map_or("", |end| path.get(..end).unwrap_or(""));
        let before = before.trim_end_matches(':');
        if before.is_empty() {
            // `::name` and `.name` have something in front after all.
            let chain = end.map(|_| Self::expression_chain());
            self.call(name, form, chain, arguments, node);
        } else {
            let chain = self.path_chain(before);
            let chain = if path[before.len()..].starts_with(':') {
                chain.of_space()
            } else {
                chain
            };
            self.call(name, form, Some(chain), arguments, node);
        }
    }

    /// Records that a value of a type is made.
    pub(crate) fn construct(&mut self, path: &'t str, arguments: Option<u16>, node: Node<'_>) {
        if path == "Self" {
            self.handle_text(path);
            let form = CallForm::Constructor;
            let name = self.name(path);
            self.refer(
                Use::Call { form, arguments },
                name,
                None,
                meaning::CALL,
                node,
            );
            if let Some(reference) = self.references.last_mut() {
                reference.start = Start::Own;
            }
            return;
        }
        self.path_call(path, CallForm::Constructor, arguments, node);
    }

    /// Records a name that is a call unless a local variable has it.
    pub(crate) fn bare_call(&mut self, node: Node<'_>) {
        let name = self.name(self.text(node));
        self.refer(Use::BareCall, name, None, meaning::CALL, node);
    }

    fn refer(&mut self, what: Use, name: NameId, chain: Option<Chain>, wanted: u8, node: Node<'_>) {
        let (start, receiver) = match chain {
            Some(chain) => (chain.start, Some(chain.receiver)),
            None => (Start::Name(name), None),
        };
        self.references.push(Reference {
            what,
            name,
            start,
            receiver,
            meaning: wanted,
            scope: self.frame.scope,
            caller: self.frame.caller,
            this: self.frame.this,
            from: node.start_byte() as u32,
            to: node.end_byte() as u32,
        });
    }

    pub(crate) fn call(
        &mut self,
        name: &'t str,
        form: CallForm,
        chain: Option<Chain>,
        arguments: Option<u16>,
        node: Node<'_>,
    ) {
        if name.is_empty() {
            return;
        }
        let wanted = match (&chain, form) {
            (Some(chain), _) if chain.is_space => meaning::TYPE,
            (Some(_), _) => meaning::VALUE | meaning::TYPE,
            (None, _) => meaning::CALL,
        };
        let name = self.name(name);
        self.refer(Use::Call { form, arguments }, name, chain, wanted, node);
    }

    pub(crate) fn access(
        &mut self,
        name: &'t str,
        chain: Option<Chain>,
        mode: AccessMode,
        node: Node<'_>,
    ) {
        if name.is_empty() {
            return;
        }
        let wanted = match &chain {
            Some(chain) if chain.is_space => meaning::TYPE,
            Some(_) => meaning::VALUE | meaning::TYPE,
            None => meaning::VALUE,
        };
        let name = self.name(name);
        self.refer(Use::Access { mode }, name, chain, wanted, node);
    }

    /// Says how a type is used, by what stands above the current node.
    pub(crate) fn type_position(&self) -> TypeUseKind {
        for level in self.path.iter().rev().take(PEEL_LIMIT) {
            match level.kind {
                K::TypeArguments => return TypeUseKind::Argument,
                K::ArrayType | K::SliceType | K::MapType => return TypeUseKind::Element,
                K::Constraint | K::TraitBounds | K::TypeBound | K::TypeConstraint => {
                    return TypeUseKind::Bound;
                }
                K::TypeAnnotation
                | K::FormalParameters
                | K::Parameters
                | K::ParameterList
                | K::Arguments
                | K::ArgumentList
                | K::VariableDeclarator
                | K::StatementBlock
                | K::Block
                | K::ClassBody
                | K::InterfaceBody
                | K::DeclarationList
                | K::FieldDeclarationList => break,
                _ => {}
            }
        }
        TypeUseKind::Annotation
    }

    /// Records the use of a type. The text must be cut out of the source.
    pub(crate) fn type_use(&mut self, text: &'t str, kind: TypeUseKind, wanted: u8) {
        let Some((from, to)) = self.range_of(text) else {
            return;
        };
        // Parents and made values are recorded as what they are.
        if !self.handled.insert((from, to)) {
            return;
        }
        let first = text.split(['.', ':']).next().unwrap_or(text);
        let start = if first.is_empty() {
            Start::Expression
        } else if first == "Self" {
            Start::Own
        } else {
            Start::Name(self.name(first))
        };
        let name = self.name(text);
        self.references.push(Reference {
            what: Use::Type { kind },
            name,
            start,
            receiver: None,
            meaning: wanted,
            scope: self.frame.scope,
            caller: self.frame.caller,
            this: self.frame.this,
            from,
            to,
        });
    }

    /// Records a decorator, annotation or attribute.
    pub(crate) fn decorator_use(&mut self, text: &'t str) {
        self.type_use(text, TypeUseKind::Decorator, meaning::VALUE | meaning::TYPE);
    }

    /// Adds a parent. `child_symbol` may be [`NONE`]: then the name of the
    /// child is looked up at the end.
    pub(crate) fn heritage(
        &mut self,
        child: NameId,
        child_symbol: u32,
        parent: &'t str,
        kind: HeritageKind,
        node: Node<'_>,
    ) {
        let first = parent.split(['.', ':', '\\']).find(|step| !step.is_empty());
        let Some(first) = first else { return };
        self.handle_text(parent);
        let start = Start::Name(self.name(first));
        let name = self.name(parent);
        // `interface A extends B` and `implements B` can only mean types.
        let of_types = kind == HeritageKind::Implements
            || self.symbol_kind(child_symbol) == Some(SymbolKind::Interface);
        let wanted = if of_types {
            meaning::TYPE
        } else {
            meaning::TYPE | meaning::VALUE
        };
        self.references.push(Reference {
            what: Use::Heritage {
                child,
                child_symbol,
                kind,
            },
            name,
            start,
            receiver: None,
            meaning: wanted,
            scope: self.frame.scope,
            caller: self.frame.caller,
            this: self.frame.this,
            from: node.start_byte() as u32,
            to: node.end_byte() as u32,
        });
    }

    // ---- the end of the file ---------------------------------------------

    /// Binds the references and gives the facts.
    pub(crate) fn finish(
        mut self,
        language: &dyn Extract,
        is_over: &dyn Fn() -> bool,
    ) -> Result<FileFacts, Stopped> {
        language.finish(&mut self);
        self.is_settled = true;
        self.settle_owners();
        self.settle_exports();
        self.number_parts();
        let keep_unbound = language.sees_other_files()
            || self
                .facts
                .imports
                .iter()
                .any(|import| import.kind == ImportKind::Wildcard);
        let sequential = language.is_sequential();
        self.settle_hints();
        for (number, mut reference) in std::mem::take(&mut self.references).into_iter().enumerate()
        {
            // A name in very deep nesting asks every scope above it.
            if number % 256 == 255 && is_over() {
                return Err(Stopped);
            }
            let mut key_of = None;
            if let Some(made) = self.maybe_fields.get(&reference.from).copied() {
                let known = self.resolve_path(reference.scope, made);
                if known.and_then(|at| self.symbol_kind(at)) == Some(SymbolKind::Struct) {
                    let hint = Some((TypeOrigin::Constructed, made));
                    reference.receiver = Some(self.typed_chain(hint).receiver);
                    reference.start = Start::Expression;
                    reference.what = Use::Access {
                        mode: AccessMode::Write,
                    };
                } else {
                    key_of = Some(self.name(made));
                }
            }
            self.bind(reference, key_of, sequential, keep_unbound);
        }
        self.settle_type_owners();
        self.place();
        self.drop_unused_names();
        Ok(self.facts)
    }

    /// Finds the types that methods were given to by name.
    fn settle_owners(&mut self) {
        for index in 0..self.facts.symbols.len() {
            let Some(owner) = self.facts.symbols[index].owner_type else {
                continue;
            };
            let scope = self.extras[index].scope;
            let path = self.facts.name(owner).to_owned();
            let found = self.resolve_path(scope, &path);
            if let Some(at) = found.filter(|at| *at as usize != index) {
                self.facts.symbols[index].owner = Some(at);
                self.facts.symbols[index].owner_type = None;
            }
        }
    }

    /// Members are as visible as their type, except private ones.
    fn settle_exports(&mut self) {
        for index in 0..self.facts.symbols.len() {
            let symbol = &self.facts.symbols[index];
            let listed = symbol.owner.is_none()
                && symbol.owner_type.is_none()
                && self.listed.contains(&symbol.name);
            let of_type = symbol
                .owner
                .and_then(|owner| self.facts.symbols.get(owner as usize));
            let inherited = of_type.is_some_and(|owner| owner.exported && owner.kind.is_type());
            let open = !self.extras[index].private;
            let symbol = &mut self.facts.symbols[index];
            symbol.exported = open && (symbol.exported || listed || inherited);
        }
    }

    /// Numbers functions without a name and symbols that share an id. Owners
    /// come first, because their number is part of the id of their members.
    fn number_parts(&mut self) {
        let count = self.facts.symbols.len();
        let mut marks = IdMarks::new(count);
        let mut counts: FxHashMap<u64, u32> = FxHashMap::default();
        let mut done = vec![false; count];
        for index in 0..count {
            let mut open = vec![index];
            while let Some(at) = open.last().copied() {
                let owner = self.facts.symbols[at].owner.map(|owner| owner as usize);
                if let Some(owner) = owner.filter(|owner| done.get(*owner) == Some(&false))
                    && !done[at]
                    && open.len() <= count
                {
                    open.push(owner);
                    continue;
                }
                open.pop();
                if !std::mem::replace(&mut done[at], true) {
                    self.number_part(at, &mut marks, &mut counts);
                }
            }
        }
    }

    fn number_part(&mut self, at: usize, marks: &mut IdMarks, counts: &mut FxHashMap<u64, u32>) {
        let symbol = &self.facts.symbols[at];
        let part = symbol.part;
        let before = marks.before(&self.facts, symbol);
        let mark = IdMarks::step(before, self.facts.name(part));
        let count = counts.entry(mark).or_insert(0);
        *count += 1;
        let count = *count;
        let is_anonymous = self.facts.name(part) == "<anon>";
        if !is_anonymous && count == 1 {
            marks.set(at as u32, mark);
            return;
        }
        let numbered = if is_anonymous {
            format!("<anon#{count}>")
        } else {
            format!("{}~{count}", self.facts.name(part))
        };
        marks.set(at as u32, IdMarks::step(before, &numbered));
        let numbered = self.owned_name(numbered);
        self.facts.symbols[at].part = numbered;
        if is_anonymous {
            self.facts.symbols[at].name = numbered;
        }
    }

    /// Gives each use of a type to the nearest symbol around it: a field of the
    /// type `Order` uses it, not only the class of the field.
    fn settle_type_owners(&mut self) {
        let symbols = &self.facts.symbols;
        let start = |at: u32| {
            let symbol = &symbols[at as usize];
            symbol.lead_start.min(symbol.start)
        };
        let end = |at: u32| symbols[at as usize].end;
        let mut order: Vec<u32> = (0..symbols.len() as u32).collect();
        order.sort_by_key(|at| (start(*at), std::cmp::Reverse(end(*at))));
        let mut waiting = order.into_iter().peekable();
        let uses = &mut self.facts.type_uses;
        uses.sort_by_key(|one| (one.place.start, one.place.end));
        let mut open: Vec<u32> = Vec::new();
        for one in uses {
            while let Some(next) = waiting.next_if(|at| start(*at) <= one.place.start) {
                while open.last().is_some_and(|at| end(*at) <= start(next)) {
                    open.pop();
                }
                open.push(next);
            }
            while open.last().is_some_and(|at| end(*at) <= one.place.start) {
                open.pop();
            }
            one.owner = open.last().copied();
        }
    }

    /// Finds what a name means, from the inside to the outside.
    fn look_up(
        &mut self,
        scope: u32,
        name: NameId,
        wanted: u8,
        position: u32,
        sequential: bool,
    ) -> (Binding, Option<TypeHint>) {
        let mut at = scope;
        while let Some(scope) = self.scopes.get(at as usize) {
            if let Some(binding) = self.bound.get(&(at, name, wanted)) {
                return (*binding, None);
            }
            let (parent, is_closed) = (scope.parent, scope.closed);
            let mut skipped_local = false;
            let mut next = self.heads.get(&(at, name)).copied().unwrap_or(NONE);
            let mut found: Vec<(u32, u8)> = Vec::new();
            let mut import = None;
            while let Some(declared) = self.declared.get(next as usize) {
                next = declared.previous;
                if declared.meaning & wanted == 0 {
                    continue;
                }
                match declared.target {
                    Target::Local(_) if sequential && declared.position > position => {
                        skipped_local = true;
                    }
                    Target::Local(kind) => return (Binding::Local(kind), declared.hint),
                    Target::This(index) => return (Binding::OwnType(index), None),
                    Target::Import(index) => import = import.or(Some(index)),
                    Target::Symbol(index) => found.push((index, declared.meaning)),
                }
            }
            if let Some(import) = import {
                return (Binding::Import(import), None);
            }
            // A type and a value can share a name. Code that runs means the value.
            let is_value = |what: u8| what & meaning::VALUE != 0;
            if is_value(wanted) && found.iter().any(|(_, what)| is_value(*what)) {
                found.retain(|(_, what)| is_value(*what));
            }
            let mut symbols: Vec<u32> = found.into_iter().map(|(at, _)| at).collect();
            symbols.sort_unstable();
            symbols.dedup();
            let binding = match symbols.as_slice() {
                [] => None,
                [one] => Some(Binding::Symbol(*one)),
                _ => Some(Binding::Ambiguous(self.group_of(symbols))),
            };
            if let Some(binding) = binding {
                // A file can declare one name thousands of times and use it as
                // often. After the walk the answer cannot change any more.
                if self.is_settled && !skipped_local {
                    self.bound.insert((at, name, wanted), binding);
                }
                return (binding, None);
            }
            if is_closed {
                break;
            }
            at = parent;
        }
        (Binding::Unbound, None)
    }

    fn group_of(&mut self, symbols: Vec<u32>) -> u32 {
        if let Some(group) = self.groups.get(&symbols) {
            return *group;
        }
        let group = self.facts.candidates.len() as u32;
        self.facts.candidates.push(symbols.clone());
        self.groups.insert(symbols, group);
        group
    }

    /// `import a.b` and `import a.c` both make `a` known. What is written behind
    /// it says which of them is meant.
    fn nearest_import(&self, at: u32, path: NameId, name: NameId) -> u32 {
        let text = |name: NameId| self.facts.name(name);
        let imports = &self.facts.imports;
        let Some(import) = imports.get(at as usize) else {
            return at;
        };
        let local = import.local.map_or("", text);
        let rest = text(import.source).strip_prefix(local);
        if local.is_empty() || !rest.is_some_and(|rest| rest.starts_with('.')) {
            return at;
        }
        let written = format!("{}.{}", text(path), text(name));
        let covers = |source: &str| {
            written
                .strip_prefix(source)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
        };
        imports
            .iter()
            .enumerate()
            .filter(|(_, one)| one.local == import.local && one.scope == import.scope)
            .filter(|(_, one)| covers(text(one.source)))
            .max_by_key(|(index, one)| (text(one.source).len(), *index))
            .map_or(at, |(index, _)| index as u32)
    }

    /// The type that `self` means. In an impl block it is the type it is for,
    /// or the block itself when the type stands in another file.
    fn own_type(&mut self, this: u32) -> Binding {
        let symbol = self.facts.symbols.get(this as usize);
        let of_impl = symbol.filter(|symbol| symbol.kind == SymbolKind::Impl);
        if let Some(hint) = of_impl.and_then(|symbol| symbol.value_type)
            && let Some(scope) = self.extras.get(this as usize).map(|extra| extra.scope)
            && let path = self.facts.name(hint.name).to_owned()
            && let Some(at) = self.resolve_path(scope, &path)
        {
            return Binding::OwnType(at);
        }
        Binding::OwnType(this)
    }

    /// Binds the types of properties and results.
    fn settle_hints(&mut self) {
        for index in 0..self.facts.symbols.len() {
            let symbol = &self.facts.symbols[index];
            let (value, returns) = (symbol.value_type, symbol.returns);
            let this = symbol.owner.unwrap_or(NONE);
            let scope = self.extras[index].scope;
            let value = value.map(|hint| self.bound_hint(hint, scope, this, NONE, false));
            let returns = returns.map(|hint| self.bound_hint(hint, scope, this, NONE, false));
            let symbol = &mut self.facts.symbols[index];
            (symbol.value_type, symbol.returns) = (value, returns);
        }
    }

    /// Says what the first name of a type hint means.
    fn bound_hint(
        &mut self,
        hint: TypeHint,
        scope: u32,
        this: u32,
        position: u32,
        sequential: bool,
    ) -> TypeHint {
        let text = self.facts.name(hint.name);
        let first = text.split(['.', ':']).next().unwrap_or(text);
        let is_own = matches!(first, "this" | "self" | "Self" | "super");
        let wanted = match hint.origin {
            TypeOrigin::Written => meaning::TYPE,
            TypeOrigin::Returned if first.len() == text.len() => meaning::CALL,
            TypeOrigin::Constructed | TypeOrigin::Returned => meaning::VALUE | meaning::TYPE,
        };
        let name = self.names.get(first).copied();
        let mut binding = name.map_or(Binding::Unbound, |name| {
            self.look_up(scope, name, wanted, position, sequential).0
        });
        if binding == Binding::Unbound && is_own && this != NONE {
            binding = self.own_type(this);
        }
        TypeHint { binding, ..hint }
    }

    fn bind(
        &mut self,
        reference: Reference,
        key_of: Option<NameId>,
        sequential: bool,
        keep_unbound: bool,
    ) {
        let Reference {
            what,
            name,
            start,
            mut receiver,
            meaning: wanted,
            scope,
            caller,
            this,
            from,
            to,
        } = reference;
        let (binding, hint) = match start {
            Start::Name(first) => self.look_up(scope, first, wanted, from, sequential),
            Start::Own if this != NONE => (self.own_type(this), None),
            Start::Own => (Binding::Unbound, None),
            Start::Import(at) => (Binding::Import(at), None),
            Start::Expression => (Binding::Expression, None),
        };
        let binding = match (binding, receiver.and_then(|receiver| receiver.path)) {
            (Binding::Import(at), Some(path)) if matches!(start, Start::Name(_)) => {
                Binding::Import(self.nearest_import(at, path, name))
            }
            (binding, _) => binding,
        };
        if let Some(receiver) = &mut receiver {
            let hint = receiver.type_hint.or(hint);
            receiver.type_hint =
                hint.map(|hint| self.bound_hint(hint, scope, this, from, sequential));
        }
        let place = Place {
            start: from,
            end: to,
            line: 0,
            column: 0,
        };
        let caller = index_or_none(caller);
        match what {
            Use::Call { form, arguments } => self.facts.calls.push(Call {
                caller,
                name,
                form,
                receiver,
                arguments,
                binding,
                place,
            }),
            // `T` and `Self` say nothing about other types.
            Use::Type { .. } if matches!(binding, Binding::Local(_) | Binding::OwnType(_)) => {}
            Use::Dynamic { kind, source } => self.facts.dynamic.push(DynamicUse {
                owner: caller,
                kind,
                receiver: receiver.filter(|_| kind == DynamicKind::Member),
                binding,
                source,
                place,
            }),
            Use::Type { kind } => self.facts.type_uses.push(TypeUse {
                owner: caller,
                name,
                kind,
                binding,
                place,
            }),
            Use::BareCall if matches!(binding, Binding::Local(_)) => {}
            Use::BareCall => self.facts.calls.push(Call {
                caller,
                name,
                form: CallForm::Free,
                receiver,
                arguments: Some(0),
                binding,
                place,
            }),
            Use::Access { mode } => {
                let is_plain = receiver.is_none();
                // A module that was brought in by a path nobody knows is given
                // on as a whole.
                let is_module = hint.is_some_and(|hint| {
                    hint.origin == TypeOrigin::Returned
                        && matches!(self.facts.name(hint.name), "import" | "require")
                });
                if is_plain && is_module && matches!(binding, Binding::Local(_)) {
                    self.facts.dynamic.push(DynamicUse {
                        owner: caller,
                        kind: DynamicKind::Module,
                        receiver: None,
                        binding,
                        source: None,
                        place,
                    });
                }
                let says_nothing = match binding {
                    Binding::Local(_) | Binding::OwnType(_) => is_plain,
                    Binding::Unbound => is_plain && !keep_unbound,
                    _ => false,
                };
                if !says_nothing || key_of.is_some() {
                    self.facts.accesses.push(Access {
                        owner: caller,
                        name,
                        receiver,
                        mode,
                        key_of,
                        binding,
                        place,
                    });
                }
            }
            Use::Heritage {
                child,
                child_symbol,
                kind,
            } => {
                let child_binding = if child_symbol == NONE {
                    let path = self.facts.name(child).to_owned();
                    self.resolve_path(scope, &path)
                        .map_or(Binding::Unbound, Binding::Symbol)
                } else {
                    Binding::Symbol(child_symbol)
                };
                // A type without a name has got its number meanwhile.
                let symbol = self.facts.symbols.get(child_symbol as usize);
                let child = symbol.map_or(child, |symbol| symbol.name);
                self.facts.heritage.push(Heritage {
                    child,
                    child_binding,
                    parent: name,
                    parent_binding: binding,
                    kind,
                    place,
                });
            }
        }
    }

    /// Turns byte offsets into UTF-16 offsets, lines and columns.
    fn place(&mut self) {
        let lines = LineIndex::new(self.source);
        for symbol in &mut self.facts.symbols {
            symbol.start_line = lines.line(symbol.start);
            symbol.end_line = lines.line(symbol.end.max(symbol.start + 1) - 1);
            for offset in [
                &mut symbol.start,
                &mut symbol.end,
                &mut symbol.lead_start,
                &mut symbol.body_start,
            ] {
                *offset = lines.utf16(*offset);
            }
        }
        let facts = &mut self.facts;
        let places = facts
            .imports
            .iter_mut()
            .map(|one| &mut one.place)
            .chain(facts.exports.iter_mut().map(|one| &mut one.place))
            .chain(facts.heritage.iter_mut().map(|one| &mut one.place))
            .chain(facts.calls.iter_mut().map(|one| &mut one.place))
            .chain(facts.accesses.iter_mut().map(|one| &mut one.place))
            .chain(facts.dynamic.iter_mut().map(|one| &mut one.place))
            .chain(facts.type_uses.iter_mut().map(|one| &mut one.place));
        for place in places {
            *place = lines.place(place.start, place.end);
        }
    }

    /// Leaves out the names of references that were dropped.
    fn drop_unused_names(&mut self) {
        let mut numbers = vec![NONE; self.facts.names.len()];
        let mut kept = 0;
        self.facts.each_name(|name| {
            if let Some(number) = numbers.get_mut(*name as usize) {
                if *number == NONE {
                    *number = kept;
                    kept += 1;
                }
                *name = *number;
            }
        });
        let mut names = vec![Box::<str>::default(); kept as usize];
        for (text, number) in std::mem::take(&mut self.facts.names)
            .into_iter()
            .zip(numbers)
        {
            if let Some(slot) = names.get_mut(number as usize) {
                *slot = text;
            }
        }
        self.facts.names = names;
    }
}

/// Reads a tree with a loop, so that no nesting can overflow the stack.
pub(crate) fn walk<'t>(
    language: &dyn Extract,
    cx: &mut Context<'t>,
    root: Node<'t>,
    is_over: &dyn Fn() -> bool,
) -> Result<(), Stopped> {
    let mut cursor = root.walk();
    let mut steps = 0_u32;
    loop {
        steps = steps.wrapping_add(1);
        if steps.is_multiple_of(STEPS_PER_CHECK) && is_over() {
            return Err(Stopped);
        }
        let node = cursor.node();
        let kind = cx.kind(node);
        let saved = cx.frame;
        if matches!(
            kind,
            K::String
                | K::StringLiteral
                | K::InterpretedStringLiteral
                | K::RawStringLiteral
                | K::TemplateString
                | K::BareString
                | K::SimpleSymbol
                | K::BareSymbol
        ) {
            cx.note_text(cx.text(node));
        }
        let step = if kind == K::Other {
            Step::Descend
        } else {
            language.enter(cx, node, kind)
        };
        if step == Step::Descend && cursor.goto_first_child() {
            cx.path.push(Level { node, kind, saved });
            continue;
        }
        cx.leave(saved);
        while !cursor.goto_next_sibling() {
            let Some(level) = cx.path.pop() else {
                return Ok(());
            };
            cursor.goto_parent();
            cx.leave(level.saved);
        }
    }
}

impl Context<'_> {
    /// Goes back to an earlier state within the same node.
    pub(crate) fn restore(&mut self, saved: Frame) {
        self.leave(saved);
    }

    fn leave(&mut self, saved: Frame) {
        self.prefix.truncate(saved.length as usize);
        self.frame = saved;
    }
}

/// Line of the first syntax error, if there is one.
pub(crate) fn first_error(root: Node<'_>) -> Option<usize> {
    if !root.has_error() {
        return None;
    }
    let mut cursor = root.walk();
    loop {
        let node = cursor.node();
        if node.is_error() || node.is_missing() {
            return Some(node.start_position().row + 1);
        }
        if node.has_error() && cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return Some(root.start_position().row + 1);
            }
        }
    }
}

pub(crate) fn same_place(one: Node<'_>, other: Node<'_>) -> bool {
    one.start_byte() == other.start_byte()
        && one.end_byte() == other.end_byte()
        && one.kind_id() == other.kind_id()
}

fn index_or_none(index: u32) -> Option<u32> {
    (index != NONE).then_some(index)
}

fn raw_place(node: Node<'_>) -> Place {
    Place {
        start: node.start_byte() as u32,
        end: node.end_byte() as u32,
        line: 0,
        column: 0,
    }
}
