//! Ruby.

use tree_sitter::Node;

use crate::context::{
    Context, Extract, Hint, NONE, PEEL_LIMIT, Root, ScopeKind, Step, Target, meaning,
};
use crate::facts::{
    AccessMode, CallForm, HeritageKind, ImportKind, LocalKind, SymbolKind, TypeOrigin,
};
use crate::grammar::{F, K};

/// The reader.
pub(crate) struct Ruby;

impl Extract for Ruby {
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step {
        match kind {
            K::Comment => {
                cx.comment(node);
                return Step::Skip;
            }
            K::Module => type_declaration(cx, node, SymbolKind::Module),
            K::Class => type_declaration(cx, node, SymbolKind::Class),
            K::Method => method(cx, node, false),
            K::SingletonMethod => method(cx, node, true),
            K::Lambda => {
                let index = cx.anonymous(SymbolKind::Function, node);
                cx.set_body(index, cx.field(node, F::Body));
                let parameters = parameters(cx, node);
                for name in &parameters {
                    cx.param(index, *name, None);
                }
                cx.enter_function(index);
                declare_parameters(cx, &parameters);
            }
            K::Block | K::DoBlock => {
                cx.open_scope(ScopeKind::Block, false);
                let parameters = parameters(cx, node);
                declare_parameters(cx, &parameters);
            }
            K::Assignment => assignment(self, cx, node),
            K::OperatorAssignment => {
                if let Some(left) = cx.field(node, F::Left)
                    && cx.kind(left) == K::Identifier
                {
                    bind(cx, left, LocalKind::Variable, None);
                }
            }
            K::For => {
                if let Some(pattern) = cx.field(node, F::Pattern) {
                    bind(cx, pattern, LocalKind::Variable, None);
                }
            }
            K::ExceptionVariable => bind(cx, node, LocalKind::Catch, None),
            K::KeywordParameter | K::OptionalParameter => {
                if let Some(name) = cx.field(node, F::Name) {
                    cx.handle(name);
                }
            }
            K::Alias | K::Undef => {
                for name in cx.children(node) {
                    cx.note_text(cx.text(name));
                }
                return Step::Skip;
            }
            K::Call => call(self, cx, node),
            K::ScopeResolution => {
                if !cx.is_handled(node)
                    && let Some((before, name)) = cx.text(node).rsplit_once("::")
                {
                    let chain = cx.path_chain(before);
                    cx.access(name, Some(chain), AccessMode::Read, node);
                }
                return Step::Skip;
            }
            K::Constant => {
                if !cx.is_handled(node) {
                    cx.access(cx.text(node), None, AccessMode::Read, node);
                }
            }
            K::Identifier => {
                if !cx.is_handled(node) && !visibility(cx, node) {
                    cx.bare_call(node);
                }
            }
            _ => {}
        }
        Step::Descend
    }

    fn member<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        match cx.kind(node) {
            // `a.b` without arguments is a call that reads like a member.
            K::Call if cx.field(node, F::Arguments).is_none() => {
                Some((cx.field(node, F::Receiver)?, cx.field(node, F::Method)?))
            }
            K::ScopeResolution => Some((cx.field(node, F::Scope)?, cx.field(node, F::Name)?)),
            _ => None,
        }
    }

    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
        match cx.kind(node) {
            K::Identifier | K::Constant | K::InstanceVariable => Some(Root::Name(cx.text(node))),
            K::SelfWord => Some(Root::Own("self")),
            _ => None,
        }
    }

    fn peel<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        let mut inner = node;
        for _ in 0..PEEL_LIMIT {
            match inner.named_child(0) {
                Some(child) if cx.kind(inner) == K::ParenthesizedStatements => inner = child,
                _ => break,
            }
        }
        inner
    }

    fn hint<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
        if cx.kind(node) != K::Call {
            return None;
        }
        let method = cx.text(cx.field(node, F::Method)?);
        let Some(receiver) = cx.field(node, F::Receiver) else {
            return Some((TypeOrigin::Returned, method));
        };
        let is_type = matches!(cx.kind(receiver), K::Constant | K::ScopeResolution);
        (method == "new" && is_type).then(|| (TypeOrigin::Constructed, cx.text(receiver)))
    }

    fn sees_other_files(&self) -> bool {
        true
    }
}

fn type_declaration<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: SymbolKind) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let text = cx.text(name_node);
    // `class A::B` is `B` inside of `A`.
    let (before, last) = text
        .rsplit_once("::")
        .map_or(("", text), |(before, last)| (before, last));
    let saved = cx.frame;
    let owner = (!before.is_empty())
        .then(|| cx.resolve_path(saved.scope, before))
        .flatten();
    if let Some(owner) = owner {
        cx.enter_again(owner);
    } else {
        for step in before.split("::").filter(|step| !step.is_empty()) {
            let step = cx.name(step);
            cx.push_prefix(step);
        }
    }
    let name = cx.name(last);
    // A class can be opened again, and stays one class.
    let known = cx
        .known_space(name, kind)
        .filter(|_| owner.is_some() || before.is_empty());
    let index = known.unwrap_or_else(|| {
        let index = cx.symbol(kind, name, node);
        if let Some(symbol) = cx.symbol_mut(index) {
            symbol.exported = true;
        }
        cx.set_body(index, cx.field(node, F::Body));
        let scope = cx.frame.scope;
        let what = meaning::VALUE | meaning::TYPE;
        let target = Target::Symbol(index);
        cx.declare(scope, name, target, what, name_node.start_byte());
        index
    });
    cx.restore(saved);
    if let Some(parent) = cx
        .field(node, F::Superclass)
        .and_then(|one| one.named_child(0))
        && matches!(cx.kind(parent), K::Constant | K::ScopeResolution)
    {
        cx.handle(parent);
        cx.heritage(name, index, cx.text(parent), HeritageKind::Extends, parent);
    }
    if known.is_some() {
        cx.enter_again(index);
        // Every block starts public.
        cx.private_from_here.remove(&index);
    } else {
        cx.enter_type(index);
    }
}

fn method<'t>(cx: &mut Context<'t>, node: Node<'t>, is_singleton: bool) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let text = cx.text(name_node);
    let this = cx.frame.this;
    let kind = match text {
        "initialize" if this != NONE => SymbolKind::Constructor,
        _ if this != NONE => SymbolKind::Method,
        _ => SymbolKind::Function,
    };
    let name = cx.name(text);
    let index = cx.symbol(kind, name, node);
    if !is_singleton && cx.private_from_here.contains(&this) {
        cx.set_private(index);
    }
    if let Some(symbol) = cx.symbol_mut(index) {
        symbol.exported = true;
    }
    cx.set_body(index, cx.field(node, F::Body));
    let parameters = parameters(cx, node);
    for name in &parameters {
        cx.param(index, *name, None);
    }
    let scope = cx.frame.scope;
    cx.declare(
        scope,
        name,
        Target::Symbol(index),
        meaning::CALL,
        name_node.start_byte(),
    );
    cx.enter_function(index);
    declare_parameters(cx, &parameters);
}

fn parameters<'t>(cx: &Context<'t>, node: Node<'t>) -> Vec<Node<'t>> {
    let list = cx.field(node, F::Parameters).map(|list| cx.children(list));
    list.unwrap_or_default()
        .into_iter()
        .filter_map(|one| match cx.kind(one) {
            K::Identifier => Some(one),
            _ => cx.field(one, F::Name),
        })
        .collect()
}

fn declare_parameters<'t>(cx: &mut Context<'t>, names: &[Node<'t>]) {
    let scope = cx.frame.scope;
    for name in names {
        cx.declare_local(scope, *name, LocalKind::Parameter, None);
    }
}

/// Declares the local names on the left side of an assignment.
fn bind<'t>(cx: &mut Context<'t>, left: Node<'t>, kind: LocalKind, hint: Option<Hint<'t>>) {
    let is_single = cx.kind(left) == K::Identifier;
    let scope = cx.frame.scope;
    let mut open = vec![left];
    while let Some(node) = open.pop() {
        match cx.kind(node) {
            K::Identifier => cx.declare_local(scope, node, kind, hint.filter(|_| is_single)),
            K::LeftAssignmentList
            | K::DestructuredLeftAssignment
            | K::RestAssignment
            | K::ExceptionVariable => open.extend(cx.children(node).into_iter().rev()),
            _ => {}
        }
    }
}

fn assignment<'t>(language: &Ruby, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(left) = cx.field(node, F::Left) else {
        return;
    };
    let value = cx.field(node, F::Right);
    let hint = value.and_then(|value| language.hint(cx, value));
    if cx.kind(left) != K::Constant {
        bind(cx, left, LocalKind::Variable, hint);
        return;
    }
    cx.handle(left);
    let name = cx.name(cx.text(left));
    let scope = cx.frame.scope;
    if cx.has_name(scope, name) {
        return;
    }
    let index = cx.symbol(SymbolKind::Constant, name, node);
    if let Some(symbol) = cx.symbol_mut(index) {
        symbol.exported = true;
    }
    cx.set_value_type(index, hint);
    cx.set_body(index, value);
    let what = meaning::VALUE | meaning::TYPE;
    cx.declare_typed(
        scope,
        name,
        Target::Symbol(index),
        what,
        left.start_byte(),
        hint,
    );
}

/// `private` alone in the body of a type holds for all methods below it.
fn visibility<'t>(cx: &mut Context<'t>, node: Node<'t>) -> bool {
    if !cx.is_in_type() || cx.parent() != K::BodyStatement {
        return false;
    }
    let this = cx.frame.this;
    match cx.text(node) {
        "private" | "protected" => {
            cx.private_from_here.insert(this);
        }
        "public" => {
            cx.private_from_here.remove(&this);
        }
        _ => return false,
    }
    true
}

fn call<'t>(language: &Ruby, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(method) = cx.field(node, F::Method) else {
        cx.facts.dynamic_calls += 1;
        return;
    };
    cx.handle(method);
    let text = cx.text(method);
    let list = cx
        .field(node, F::Arguments)
        .map(|list| cx.children(list))
        .unwrap_or_default();
    let has_spread = list
        .iter()
        .any(|one| matches!(cx.kind(*one), K::SplatArgument | K::HashSplatArgument));
    let count = u16::try_from(list.len()).ok().filter(|_| !has_spread);
    let Some(receiver) = cx.field(node, F::Receiver) else {
        if !directive(cx, node, text, &list) {
            cx.call(text, CallForm::Free, None, count, node);
        }
        return;
    };
    let made = cx.text(receiver);
    if text == "new" && matches!(cx.kind(receiver), K::Constant | K::ScopeResolution) {
        cx.handle(receiver);
        cx.construct(made, count, node);
        return;
    }
    let chain = cx.chain(language, receiver);
    cx.call(text, CallForm::Member, Some(chain), count, node);
}

/// Reads calls that declare something: `require`, `include`, `attr_reader`.
fn directive<'t>(cx: &mut Context<'t>, node: Node<'t>, text: &str, list: &[Node<'t>]) -> bool {
    match text {
        "require" | "require_relative" | "load" => {
            let Some(path) = list.first().filter(|one| cx.kind(**one) == K::String) else {
                return false;
            };
            let path = cx.unquoted(*path);
            // A path from this file is written with a dot, so that it cannot
            // be taken for one from the load path.
            let is_near = text == "require_relative" && !path.starts_with(['.', '/']);
            let source = if is_near {
                cx.owned_name(format!("./{path}"))
            } else {
                cx.name(path)
            };
            let whole = cx.name("*");
            cx.import(ImportKind::Require, source, Some(whole), None, node);
            true
        }
        "include" | "prepend" | "extend" if cx.is_in_type() => {
            let this = cx.frame.this;
            let Some(child) = cx.symbol_mut(this).map(|symbol| symbol.name) else {
                return false;
            };
            for parent in list {
                if matches!(cx.kind(*parent), K::Constant | K::ScopeResolution) {
                    cx.handle(*parent);
                    let name = cx.text(*parent);
                    cx.heritage(child, this, name, HeritageKind::Implements, *parent);
                }
            }
            true
        }
        "attr_reader" | "attr_writer" | "attr_accessor" if cx.is_in_type() => {
            for one in list {
                if cx.kind(*one) != K::SimpleSymbol {
                    continue;
                }
                let name = cx.name(cx.text(*one).trim_start_matches(':'));
                let index = cx.symbol(SymbolKind::Property, name, *one);
                if let Some(symbol) = cx.symbol_mut(index) {
                    symbol.exported = true;
                }
                if cx.private_from_here.contains(&cx.frame.this) {
                    cx.set_private(index);
                }
            }
            true
        }
        _ => false,
    }
}
