//! Rust.

use tree_sitter::Node;

use crate::context::{
    Chain, Context, Extract, Hint, NONE, PEEL_LIMIT, Root, ScopeKind, Step, Target, meaning,
};
use crate::facts::{
    AccessMode, CallForm, HeritageKind, ImportKind, LocalKind, NameId, SymbolKind, TypeOrigin,
    last_step,
};
use crate::grammar::{F, K};
use crate::text::type_name;

/// The reader.
pub(crate) struct Rust;

/// A path in front of a parenthesis inside a macro is looked back this far.
const MACRO_PATH_LIMIT: usize = 256;

impl Extract for Rust {
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step {
        match kind {
            K::LineComment | K::BlockComment => {
                cx.comment(node);
                return Step::Skip;
            }
            K::AttributeItem => {
                cx.decorator(node);
                attribute(cx, node);
                return Step::Skip;
            }
            K::InnerAttributeItem | K::VisibilityModifier | K::Lifetime | K::Label => {
                return Step::Skip;
            }
            K::TypeParameter | K::ConstParameter => {
                if let Some(name) = cx.field(node, F::Name) {
                    cx.type_parameter(name);
                }
            }
            K::TypeBinding => {
                // `Iterator<Item = T>`
                if let Some(name) = cx.field(node, F::Name) {
                    cx.handle(name);
                }
            }
            K::TypeIdentifier => {
                let text = cx.text(node);
                if text != "Self" && !cx.is_handled(node) {
                    cx.type_use(text, cx.type_position(), meaning::TYPE);
                }
            }
            K::ScopedTypeIdentifier => {
                let text = cx.text(node);
                if is_path(text) {
                    cx.type_use(text, cx.type_position(), meaning::TYPE);
                    return Step::Skip;
                }
            }
            K::UseDeclaration => {
                use_declaration(cx, node);
                return Step::Skip;
            }
            K::ExternCrateDeclaration => {
                let name = cx.field(node, F::Name).map_or("", |name| cx.text(name));
                let local = cx
                    .field(node, F::Alias)
                    .map_or(name, |alias| cx.text(alias));
                let (source, whole, local) = (cx.name(name), cx.name("*"), cx.name(local));
                cx.import(ImportKind::Named, source, Some(whole), Some(local), node);
                return Step::Skip;
            }
            K::MacroDefinition => {
                macro_definition(cx, node);
                return Step::Skip;
            }
            K::ModItem => module(cx, node),
            K::FunctionItem | K::FunctionSignatureItem => function(cx, node),
            K::ImplItem => implementation(cx, node),
            K::TraitItem => trait_item(cx, node),
            K::StructItem => structure(cx, node, SymbolKind::Struct),
            K::UnionItem => structure(cx, node, SymbolKind::Union),
            K::EnumItem => structure(cx, node, SymbolKind::Enum),
            K::EnumVariant => {
                if let Some(name_node) = cx.field(node, F::Name) {
                    cx.handle(name_node);
                    let name = cx.name(cx.text(name_node));
                    let index = cx.symbol(SymbolKind::Constant, name, node);
                    cx.set_body(index, cx.field(node, F::Body));
                }
            }
            K::TypeItem | K::AssociatedType => {
                value(cx, node, SymbolKind::TypeAlias);
                // Its type parameters end with it.
                cx.open_scope(ScopeKind::Block, false);
            }
            K::ConstItem => value(cx, node, SymbolKind::Constant),
            K::StaticItem => value(cx, node, SymbolKind::Static),
            K::LetDeclaration => {
                let hint = hint_of(self, cx, node);
                let pattern = cx.field(node, F::Pattern);
                bind_pattern(cx, pattern, LocalKind::Variable, hint, node.end_byte());
            }
            K::LetCondition => {
                let pattern = cx.field(node, F::Pattern);
                bind_pattern(cx, pattern, LocalKind::Variable, None, node.end_byte());
            }
            K::ClosureExpression => closure(cx, node),
            K::ForExpression => {
                cx.open_scope(ScopeKind::Block, false);
                let pattern = cx.field(node, F::Pattern);
                let from = cx.field(node, F::Body).map_or(0, |body| body.start_byte());
                bind_pattern(cx, pattern, LocalKind::Variable, None, from);
            }
            K::MatchArm => {
                cx.open_scope(ScopeKind::Block, false);
                let pattern = cx.field(node, F::Pattern);
                bind_pattern(cx, pattern, LocalKind::Variable, None, 0);
            }
            K::IfExpression | K::WhileExpression => cx.open_scope(ScopeKind::Block, false),
            K::Block => {
                if !matches!(cx.parent(), K::FunctionItem | K::ClosureExpression) {
                    cx.open_scope(ScopeKind::Block, false);
                }
            }
            K::MacroInvocation => {
                if let Some(name) = cx.field(node, F::Macro) {
                    cx.handle(name);
                    cx.path_call(cx.text(name), CallForm::Macro, None, node);
                }
            }
            K::TokenTree => tokens(cx, node),
            K::StringLiteral | K::RawStringLiteral if cx.parent() == K::TokenTree => {
                format_names(cx, node);
            }
            K::CallExpression => call(self, cx, node),
            K::StructExpression => {
                if let Some(made) = cx
                    .field(node, F::Name)
                    .and_then(|name| type_name(cx.text(name)))
                {
                    cx.construct(made, None, node);
                }
            }
            K::FieldExpression => {
                if !cx.is_handled(node)
                    && let Some((object, member)) = self.member(cx, node)
                {
                    let mode = mode(cx, node);
                    let chain = cx.chain(self, object);
                    cx.access(cx.text(member), Some(chain), mode, node);
                }
            }
            K::ScopedIdentifier => {
                if !cx.is_handled(node)
                    && let Some(name) = cx.field(node, F::Name)
                {
                    let chain = scope_of(cx, node);
                    cx.access(cx.text(name), Some(chain), AccessMode::Read, node);
                }
                // Only type arguments are left to read: `Vec::<Order>::new`.
                if !cx.text(node).contains('<') {
                    return Step::Skip;
                }
                if let Some(name) = cx.field(node, F::Name) {
                    cx.handle(name);
                }
            }
            K::Identifier => {
                if !cx.is_handled(node) {
                    let mode = mode(cx, node);
                    cx.access(cx.text(node), None, mode, node);
                }
            }
            _ => {}
        }
        Step::Descend
    }

    fn member<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        match cx.kind(node) {
            K::FieldExpression => Some((cx.field(node, F::Value)?, cx.field(node, F::Field)?)),
            K::ScopedIdentifier => Some((cx.field(node, F::Path)?, cx.field(node, F::Name)?)),
            _ => None,
        }
    }

    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
        match cx.kind(node) {
            K::SelfWord => Some(Root::Own("self")),
            K::Identifier if cx.text(node) == "Self" => Some(Root::Own("Self")),
            K::Identifier | K::Crate | K::Super => Some(Root::Name(cx.text(node))),
            _ => None,
        }
    }

    fn peel<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        let mut inner = node;
        for _ in 0..PEEL_LIMIT {
            let next = match cx.kind(inner) {
                K::ReferenceExpression => cx.field(inner, F::Value),
                K::ParenthesizedExpression | K::TryExpression | K::AwaitExpression => {
                    inner.named_child(0)
                }
                K::UnaryExpression if cx.text(inner).starts_with('*') => inner.named_child(0),
                _ => None,
            };
            let Some(next) = next else { break };
            inner = next;
        }
        inner
    }

    fn hint<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
        let node = self.peel(cx, node);
        match cx.kind(node) {
            K::StructExpression => {
                let made = type_name(cx.text(cx.field(node, F::Name)?))?;
                Some((TypeOrigin::Constructed, made))
            }
            K::CallExpression => {
                let function = cx.text(cx.field(node, F::Function)?);
                is_path(function).then_some((TypeOrigin::Returned, function))
            }
            K::TypeCastExpression => {
                let written = type_name(cx.text(cx.field(node, F::Type)?))?;
                Some((TypeOrigin::Written, written))
            }
            _ => None,
        }
    }

    fn is_sequential(&self) -> bool {
        true
    }
}

fn is_path(text: &str) -> bool {
    text.len() < 256
        && text.starts_with(|one: char| one.is_alphabetic() || one == '_')
        && text
            .chars()
            .all(|one| one.is_alphanumeric() || matches!(one, '_' | ':'))
}

fn hint_of<'t>(language: &Rust, cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
    cx.field(node, F::Type)
        .and_then(|written| type_name(cx.text(written)))
        .map(|name| (TypeOrigin::Written, name))
        .or_else(|| {
            cx.field(node, F::Value)
                .and_then(|value| language.hint(cx, value))
        })
}

// ---- modules --------------------------------------------------------------

/// Reads `use a::{b, c as d, e::*}`, one import for each name.
fn use_declaration<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(argument) = cx.field(node, F::Argument) else {
        return;
    };
    let is_public = cx.child(node, K::VisibilityModifier).is_some();
    let mut open = vec![(argument, String::new())];
    while let Some((one, before)) = open.pop() {
        let join = |path: &str| {
            if before.is_empty() {
                path.to_owned()
            } else {
                format!("{before}::{path}")
            }
        };
        match cx.kind(one) {
            K::UseList => {
                let parts = cx.children(one).into_iter().rev();
                open.extend(parts.map(|part| (part, before.clone())));
            }
            K::ScopedUseList => {
                let path = cx.field(one, F::Path).map_or("", |path| cx.text(path));
                let path = if path.is_empty() {
                    before.clone()
                } else {
                    join(path)
                };
                open.extend(cx.field(one, F::List).map(|list| (list, path)));
            }
            K::UseWildcard => {
                let path = one.named_child(0).map_or("", |path| cx.text(path));
                let path = if path.is_empty() {
                    before.clone()
                } else {
                    join(path)
                };
                if path == "super" {
                    cx.see_around();
                }
                let (source, whole) = (cx.owned_name(path), cx.name("*"));
                let index = cx.import(ImportKind::Wildcard, source, Some(whole), None, one);
                pass_on(cx, index, is_public);
            }
            K::UseAsClause => {
                let path = cx.field(one, F::Path).map_or("", |path| cx.text(path));
                let alias = cx.field(one, F::Alias).map(|alias| cx.text(alias));
                let path = if path == "self" {
                    before.clone()
                } else {
                    join(path)
                };
                use_path(cx, one, &path, alias, is_public);
            }
            K::Identifier | K::ScopedIdentifier | K::Crate | K::Super | K::SelfWord => {
                let text = cx.text(one);
                let path = if text == "self" && !before.is_empty() {
                    before.clone()
                } else {
                    join(text)
                };
                use_path(cx, one, &path, None, is_public);
            }
            _ => {}
        }
    }
}

fn use_path<'t>(
    cx: &mut Context<'t>,
    node: Node<'t>,
    path: &str,
    alias: Option<&'t str>,
    is_public: bool,
) {
    let (source, imported) = match path.rsplit_once("::") {
        Some((source, name)) => (source.to_owned(), name.to_owned()),
        None => (path.to_owned(), "*".to_owned()),
    };
    let last = if imported == "*" {
        source.clone()
    } else {
        imported.clone()
    };
    let source = cx.owned_name(source);
    let imported = cx.owned_name(imported);
    let local = match alias {
        Some(alias) => cx.name(alias),
        None => cx.owned_name(last),
    };
    let index = cx.import(ImportKind::Named, source, Some(imported), Some(local), node);
    pass_on(cx, index, is_public);
}

/// `pub use` gives the name to others too.
fn pass_on(cx: &mut Context<'_>, index: u32, is_public: bool) {
    if is_public && let Some(import) = cx.facts.imports.get_mut(index as usize) {
        import.reexported = true;
    }
}

fn module<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    let index = named(cx, SymbolKind::Module, name_node, node, meaning::ANY);
    let body = cx.field(node, F::Body);
    cx.set_body(index, body);
    if body.is_none() {
        // `mod name;` brings in another file.
        let source = cx.owned_name(format!("self::{}", cx.text(name_node)));
        let whole = cx.name("*");
        cx.import(ImportKind::Named, source, Some(whole), None, node);
        return;
    }
    // Names outside are not visible inside without `super::` or `use`.
    cx.open_scope(ScopeKind::Top, true);
    cx.own(index);
}

// ---- declarations ---------------------------------------------------------

fn named<'t>(
    cx: &mut Context<'t>,
    kind: SymbolKind,
    name_node: Node<'t>,
    node: Node<'t>,
    what: u8,
) -> u32 {
    cx.handle(name_node);
    let name = cx.name(cx.text(name_node));
    let index = cx.symbol(kind, name, node);
    if cx.child(node, K::VisibilityModifier).is_some()
        && let Some(symbol) = cx.symbol_mut(index)
    {
        symbol.exported = true;
    }
    if !cx.is_in_type() {
        let scope = cx.frame.scope;
        cx.declare(
            scope,
            name,
            Target::Symbol(index),
            what,
            name_node.start_byte(),
        );
    }
    index
}

/// What stands around a member.
enum Around<'t> {
    /// An impl block for this type, which may have no name: `[u8]`. True when
    /// it is for a trait.
    Impl(Option<&'t str>, bool),
    Trait,
    Nothing,
}

fn around<'t>(cx: &Context<'t>) -> Around<'t> {
    let level = cx.path.len().checked_sub(2).and_then(|at| cx.path.get(at));
    match level {
        Some(level) if cx.parent() == K::DeclarationList && level.kind == K::ImplItem => {
            let written = cx
                .field(level.node, F::Type)
                .and_then(|one| type_name(cx.text(one)));
            let of_trait = cx.field(level.node, F::Trait).is_some();
            Around::Impl(written, of_trait)
        }
        Some(level) if cx.parent() == K::DeclarationList && level.kind == K::TraitItem => {
            Around::Trait
        }
        _ => Around::Nothing,
    }
}

/// Gives a member of an impl block to the type the block is for.
fn settle_member<'t>(cx: &mut Context<'t>, index: u32, around: &Around<'t>, node: Node<'t>) {
    if let Around::Impl(owner, of_trait) = around {
        // Without a name the block itself is the owner already.
        if let Some(owner) = *owner {
            cx.set_owner_type(index, owner);
        }
        // What a trait asks for is as visible as the trait.
        if !of_trait && cx.child(node, K::VisibilityModifier).is_none() {
            cx.set_private(index);
        }
    }
}

fn function<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    let around = around(cx);
    let list = cx
        .field(node, F::Parameters)
        .map(|list| cx.children(list))
        .unwrap_or_default();
    let has_self = list.iter().any(|one| cx.kind(*one) == K::SelfParameter);
    let returned = cx.field(node, F::ReturnType);
    let own_name = if let Around::Impl(Some(name), _) = around {
        name
    } else {
        "Self"
    };
    let makes_own = returned.is_some_and(|returned| gives(cx.text(returned), own_name));
    let kind = match around {
        Around::Nothing => SymbolKind::Function,
        _ if !has_self && (makes_own || cx.text(name_node) == "new") => SymbolKind::Constructor,
        _ => SymbolKind::Method,
    };
    let what = meaning::VALUE | meaning::CALL;
    let index = named(cx, kind, name_node, node, what);
    settle_member(cx, index, &around, node);
    cx.set_body(index, cx.field(node, F::Body));
    cx.set_return_type(index, returned);
    for one in &list {
        if let Some(pattern) = cx.field(*one, F::Pattern) {
            cx.param(index, pattern, cx.field(*one, F::Type));
        }
    }
    cx.enter_function(index);
    for one in &list {
        let hint = cx
            .field(*one, F::Type)
            .and_then(|written| type_name(cx.text(written)))
            .map(|name| (TypeOrigin::Written, name));
        let pattern = cx.field(*one, F::Pattern);
        bind_pattern(cx, pattern, LocalKind::Parameter, hint, 0);
    }
}

/// Says whether a return type is the own type, alone or as the good case of a
/// `Result` or `Option`.
fn gives(returned: &str, own_name: &str) -> bool {
    let inner = ["Result<", "io::Result<", "anyhow::Result<", "Option<"]
        .iter()
        .find_map(|wrapper| returned.strip_prefix(wrapper))
        .unwrap_or(returned);
    type_name(inner.trim_end_matches('>')).is_some_and(|name| name == "Self" || name == own_name)
        || inner.starts_with("Self,")
        || inner
            .strip_prefix(own_name)
            .is_some_and(|rest| rest.starts_with([',', '<']))
}

fn implementation<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(written) = cx.field(node, F::Type) else {
        return;
    };
    let owner = type_name(cx.text(written));
    let of_trait = cx.field(node, F::Trait);
    let in_one_line = |node: Node<'t>| {
        let words: Vec<&str> = cx.text(node).split_whitespace().collect();
        words.join(" ")
    };
    // `impl Trait for (A, B)` has no type with a name. It is written as it is.
    let for_type = owner.map_or_else(|| in_one_line(written), |owner| last_step(owner).to_owned());
    let text = match of_trait {
        Some(parent) => format!("impl {} for {for_type}", in_one_line(parent)),
        None => format!("impl {for_type}"),
    };
    let text = cx.owned_name(text);
    let index = cx.symbol(SymbolKind::Impl, text, node);
    cx.set_body(index, cx.field(node, F::Body));
    if let Some(owner) = owner {
        cx.handle_text(owner);
        cx.set_value_type(index, Some((TypeOrigin::Written, owner)));
    }
    if let Some(parent) = of_trait
        && let Some(name) = type_name(cx.text(parent))
    {
        let (child, symbol) = match owner {
            Some(owner) => (cx.name(owner), NONE),
            None => (text, index),
        };
        cx.heritage(child, symbol, name, HeritageKind::Implements, parent);
    }
    if owner.is_some() {
        cx.open_scope(ScopeKind::Type, false);
        cx.frame.this = index;
    } else {
        cx.enter_type(index);
    }
}

fn trait_item<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    let index = named(cx, SymbolKind::Trait, name_node, node, meaning::TYPE);
    cx.set_body(index, cx.field(node, F::Body));
    let child = cx.name(cx.text(name_node));
    let bounds = cx.field(node, F::Bounds);
    parents(cx, child, index, bounds);
    cx.enter_type(index);
}

fn parents<'t>(cx: &mut Context<'t>, child: NameId, index: u32, bounds: Option<Node<'t>>) {
    for bound in bounds.map(|bounds| cx.children(bounds)).unwrap_or_default() {
        if matches!(
            cx.kind(bound),
            K::TypeIdentifier | K::ScopedTypeIdentifier | K::GenericType
        ) && let Some(parent) = type_name(cx.text(bound))
        {
            cx.heritage(child, index, parent, HeritageKind::Extends, bound);
        }
    }
}

fn structure<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: SymbolKind) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    let index = named(cx, kind, name_node, node, meaning::ANY);
    let body = cx.field(node, F::Body);
    cx.set_body(index, body);
    let fields = body
        .filter(|body| cx.kind(*body) == K::FieldDeclarationList)
        .map(|body| cx.children(body))
        .unwrap_or_default();
    let saved = cx.frame;
    cx.own_members(index);
    for field in fields {
        match cx.kind(field) {
            K::LineComment | K::BlockComment => cx.comment(field),
            K::AttributeItem => cx.decorator(field),
            K::FieldDeclaration => {
                let Some(name_node) = cx.field(field, F::Name) else {
                    continue;
                };
                let name = cx.name(cx.text(name_node));
                let property = cx.symbol(SymbolKind::Property, name, field);
                let hint = cx
                    .field(field, F::Type)
                    .and_then(|written| type_name(cx.text(written)))
                    .map(|name| (TypeOrigin::Written, name));
                cx.set_value_type(property, hint);
                if cx.child(field, K::VisibilityModifier).is_none() {
                    cx.set_private(property);
                }
            }
            _ => {}
        }
    }
    cx.frame = saved;
    cx.enter_type(index);
}

/// Attributes that are part of the language or of its tools. Those that give a
/// function to somebody outside, such as `no_mangle`, are not among them.
const BUILT_IN_ATTRIBUTES: &[&str] = &[
    "allow",
    "automatically_derived",
    "bench",
    "cfg",
    "cfg_attr",
    "clippy",
    "cold",
    "crate_name",
    "crate_type",
    "debugger_visualizer",
    "default",
    "deny",
    "deprecated",
    "diagnostic",
    "doc",
    "expect",
    "feature",
    "forbid",
    "ignore",
    "inline",
    "instruction_set",
    "link",
    "link_name",
    "link_ordinal",
    "macro_export",
    "macro_use",
    "must_use",
    "no_link",
    "non_exhaustive",
    "path",
    "repr",
    "rustfmt",
    "should_panic",
    "target_feature",
    "test",
    "track_caller",
    "warn",
];
/// Traits of the standard library that can be derived.
const BUILT_IN_DERIVES: &[&str] = &[
    "Clone",
    "Copy",
    "Debug",
    "Default",
    "Eq",
    "Hash",
    "Ord",
    "PartialEq",
    "PartialOrd",
];

/// `#[derive(A, b::C)]` and `#[name(...)]`
fn attribute<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(attribute) = cx.child(node, K::Attribute) else {
        return;
    };
    let Some(name) = attribute.named_child(0).map(|name| cx.text(name)) else {
        return;
    };
    // `#[serde(default = "own")]` names a function.
    for text in cx.text(attribute).split('"').skip(1).step_by(2) {
        cx.note_text(text);
    }
    if name == "derive" {
        let list = cx
            .field(attribute, F::Arguments)
            .map_or("", |list| cx.text(list));
        for one in list.trim_matches(['(', ')']).split(',').map(str::trim) {
            if is_path(one) && !BUILT_IN_DERIVES.contains(&one) {
                cx.decorator_use(one);
            }
        }
    } else if is_path(name) {
        let first = name.split(':').next().unwrap_or(name);
        if !BUILT_IN_ATTRIBUTES.contains(&first) {
            cx.decorator_use(name);
        }
    }
}

/// Reads constants, statics and types with another name.
fn value<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: SymbolKind) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    if cx.text(name_node) == "_" {
        return;
    }
    let around = around(cx);
    let what = if kind == SymbolKind::TypeAlias {
        meaning::TYPE
    } else {
        meaning::VALUE
    };
    let index = named(cx, kind, name_node, node, what);
    settle_member(cx, index, &around, node);
    let hint = cx
        .field(node, F::Type)
        .and_then(|written| type_name(cx.text(written)))
        .map(|name| (TypeOrigin::Written, name));
    cx.set_value_type(index, hint);
    cx.set_body(index, cx.field(node, F::Value));
}

fn macro_definition<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    let index = named(cx, SymbolKind::Macro, name_node, node, meaning::CALL);
    let lead = cx
        .symbol_mut(index)
        .map_or(0, |symbol| symbol.lead_start as usize);
    if cx.slice(lead, node.start_byte()).contains("macro_export")
        && let Some(symbol) = cx.symbol_mut(index)
    {
        symbol.exported = true;
    }
}

fn closure<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let index = cx.anonymous(SymbolKind::Function, node);
    cx.set_body(index, cx.field(node, F::Body));
    cx.set_return_type(index, cx.field(node, F::ReturnType));
    let list = cx
        .field(node, F::Parameters)
        .map(|list| cx.children(list))
        .unwrap_or_default();
    for one in &list {
        let pattern = cx.field(*one, F::Pattern).unwrap_or(*one);
        cx.param(index, pattern, cx.field(*one, F::Type));
    }
    cx.enter_function(index);
    for one in list {
        let pattern = cx.field(one, F::Pattern).unwrap_or(one);
        let hint = cx
            .field(one, F::Type)
            .and_then(|written| type_name(cx.text(written)))
            .map(|name| (TypeOrigin::Written, name));
        bind_pattern(cx, Some(pattern), LocalKind::Parameter, hint, 0);
    }
}

/// Declares the names of a pattern. A name with a capital is a constant or a
/// variant that is compared, not a new name. The names count behind `from`.
fn bind_pattern<'t>(
    cx: &mut Context<'t>,
    pattern: Option<Node<'t>>,
    kind: LocalKind,
    hint: Option<Hint<'t>>,
    from: usize,
) {
    let Some(pattern) = pattern else { return };
    let scope = cx.frame.scope;
    let is_single = matches!(
        cx.kind(pattern),
        K::Identifier | K::MutPattern | K::RefPattern
    );
    let mut open = vec![pattern];
    while let Some(node) = open.pop() {
        match cx.kind(node) {
            K::Identifier | K::ShorthandFieldIdentifier => {
                let text = cx.text(node);
                if !text.starts_with(char::is_uppercase) {
                    let hint = hint.filter(|_| is_single);
                    cx.declare_local_from(scope, node, kind, hint, from);
                }
            }
            K::ScopedIdentifier | K::GenericPattern | K::MacroInvocation | K::ConstBlock => {}
            K::MatchPattern => open.extend(node.named_child(0)),
            K::FieldPattern => {
                open.extend(
                    cx.field(node, F::Pattern)
                        .or_else(|| cx.field(node, F::Name)),
                );
            }
            K::TupleStructPattern | K::StructPattern => {
                let parts = cx.children(node).into_iter().skip(1);
                open.extend(parts.collect::<Vec<_>>().into_iter().rev());
            }
            _ => open.extend(cx.children(node).into_iter().rev()),
        }
    }
}

// ---- references -----------------------------------------------------------

/// The path in front of the last step: `a::B` in `a::B::c`.
fn scope_of<'t>(cx: &mut Context<'t>, node: Node<'t>) -> Chain {
    let Some(path) = cx.field(node, F::Path) else {
        return Context::expression_chain();
    };
    // `Vec::<T>::new` is asked of `Vec`, `<T as A>::f` of no name.
    let text = match cx.kind(path) {
        K::GenericType => cx.field(path, F::Type).map_or("", |one| cx.text(one)),
        _ => cx.text(path),
    };
    if is_path(text) {
        cx.path_chain(text).of_space()
    } else {
        Context::expression_chain()
    }
}

fn mode<'t>(cx: &Context<'t>, node: Node<'t>) -> AccessMode {
    match cx.parent() {
        K::AssignmentExpression if cx.is_field_of_parent(node, F::Left) => AccessMode::Write,
        K::CompoundAssignmentExpr if cx.is_field_of_parent(node, F::Left) => AccessMode::ReadWrite,
        _ => AccessMode::Read,
    }
}

fn call<'t>(language: &Rust, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(mut callee) = cx.field(node, F::Function) else {
        return;
    };
    let arguments = cx
        .field(node, F::Arguments)
        .map(|list| cx.children(list))
        .unwrap_or_default();
    let count = arguments
        .iter()
        .filter(|one| {
            !matches!(
                cx.kind(**one),
                K::LineComment | K::BlockComment | K::AttributeItem
            )
        })
        .count();
    let count = u16::try_from(count).ok();
    if cx.kind(callee) == K::GenericFunction {
        callee = cx.field(callee, F::Function).unwrap_or(callee);
    }
    match cx.kind(callee) {
        K::Identifier => {
            cx.handle(callee);
            cx.call(cx.text(callee), CallForm::Free, None, count, node);
        }
        K::ScopedIdentifier => {
            cx.handle(callee);
            let Some(name) = cx.field(callee, F::Name) else {
                return;
            };
            let chain = scope_of(cx, callee);
            cx.call(cx.text(name), CallForm::Member, Some(chain), count, node);
        }
        K::FieldExpression => {
            let Some((object, name)) = language.member(cx, callee) else {
                return;
            };
            cx.handle(callee);
            let chain = cx.chain(language, object);
            cx.call(cx.text(name), CallForm::Member, Some(chain), count, node);
        }
        _ => cx.facts.dynamic_calls += 1,
    }
}

/// The arguments of a macro are words, not a tree. A name right in front of a
/// parenthesis is read as a call: `assert!(is_ready(x))` would hide it else.
fn tokens<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let parts = cx.children(node);
    for (at, one) in parts.iter().enumerate() {
        if cx.kind(*one) != K::Identifier {
            continue;
        }
        cx.handle(*one);
        let is_call = parts.get(at + 1).is_some_and(|next| {
            cx.kind(*next) == K::TokenTree
                && next.start_byte() == one.end_byte()
                && cx.text(*next).starts_with('(')
        });
        let length = cx
            .slice(0, one.start_byte())
            .chars()
            .rev()
            .take(MACRO_PATH_LIMIT)
            .take_while(|one| one.is_alphanumeric() || matches!(one, '_' | '.' | ':'))
            .map(char::len_utf8)
            .sum::<usize>();
        let path = cx.slice(one.start_byte() - length, one.end_byte());
        // `0..len()` is a range, and only `len` is called.
        let path = path.rsplit("..").next().unwrap_or(path);
        if is_call && let Some(own) = path.strip_prefix("self.") {
            own_call(cx, path, own, *one);
        } else if is_call {
            cx.path_call(path, form_of(path), None, *one);
        } else if path.len() == one.end_byte() - one.start_byte() {
            cx.access(path, None, AccessMode::Read, *one);
        }
    }
}

/// Reads the names in a text for `format!` and its like: `"{a} {b:>width$}"`.
fn format_names<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let is_name = |text: &str| {
        text.starts_with(|one: char| one.is_alphabetic() || one == '_')
            && text.chars().all(|one| one.is_alphanumeric() || one == '_')
    };
    let mut rest = cx.text(node);
    while let Some(at) = rest.find('{') {
        rest = &rest[at + 1..];
        if let Some(behind) = rest.strip_prefix('{') {
            // Two of them write one.
            rest = behind;
            continue;
        }
        let Some(end) = rest.find('}') else { break };
        let (name, form) = rest[..end].split_once(':').unwrap_or((&rest[..end], ""));
        let sizes = form.split('$').rev().skip(1).map(|part| {
            let is_part = |one: char| one.is_alphanumeric() || one == '_';
            part.rsplit(|one| !is_part(one)).next().unwrap_or("")
        });
        for name in std::iter::once(name.trim()).chain(sizes) {
            if is_name(name) {
                cx.access(name, None, AccessMode::Read, node);
            }
        }
        rest = &rest[end..];
    }
}

fn form_of(path: &str) -> CallForm {
    if path.contains(['.', ':']) {
        CallForm::Member
    } else {
        CallForm::Free
    }
}

/// `self.a.b(...)` inside a macro.
fn own_call<'t>(cx: &mut Context<'t>, path: &'t str, own: &'t str, node: Node<'t>) {
    let name = own.rsplit('.').next().unwrap_or(own);
    let before = path
        .strip_suffix(name)
        .unwrap_or(path)
        .trim_end_matches('.');
    let chain = cx.own_chain(before);
    cx.call(name, CallForm::Member, Some(chain), None, node);
}
