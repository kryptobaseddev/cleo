//! C and C++.
//!
//! Without the preprocessor and the types of all headers some code stays open
//! to more than one reading. What is given here: symbols, includes, parents,
//! and calls by name.

use tree_sitter::Node;

use crate::context::{
    Context, Extract, Hint, NONE, PEEL_LIMIT, Root, ScopeKind, Step, Target, meaning,
};
use crate::facts::{
    AccessMode, CallForm, HeritageKind, ImportKind, LocalKind, SymbolKind, TypeOrigin, last_step,
};
use crate::grammar::{F, K};
use crate::text::type_name;

/// The reader of C.
pub(crate) struct C;

/// The reader of C++.
pub(crate) struct Cpp;

impl Extract for C {
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step {
        enter(self, cx, node, kind, false)
    }

    fn member<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        member(cx, node)
    }

    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
        root(cx, node)
    }

    fn peel<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        peel(cx, node)
    }

    fn is_sequential(&self) -> bool {
        true
    }

    fn sees_other_files(&self) -> bool {
        true
    }
}

impl Extract for Cpp {
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step {
        enter(self, cx, node, kind, true)
    }

    fn member<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        member(cx, node)
    }

    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
        root(cx, node)
    }

    fn peel<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        peel(cx, node)
    }

    fn is_sequential(&self) -> bool {
        true
    }

    fn sees_other_files(&self) -> bool {
        true
    }
}

fn enter<'t>(
    language: &dyn Extract,
    cx: &mut Context<'t>,
    node: Node<'t>,
    kind: K,
    has_overloads: bool,
) -> Step {
    match kind {
        K::Comment => {
            cx.comment(node);
            return Step::Skip;
        }
        K::PreprocInclude => {
            include(cx, node);
            return Step::Skip;
        }
        K::PreprocDef | K::PreprocFunctionDef => {
            define(cx, node);
            return Step::Skip;
        }
        K::TemplateParameterList
        | K::TemplateArgumentList
        | K::AttributeSpecifier
        | K::AttributeDeclaration
        | K::UsingDeclaration
        | K::NamespaceAliasDefinition => return Step::Skip,
        K::FunctionDefinition => {
            if let Some(declarator) = cx.field(node, F::Declarator) {
                function(cx, node, declarator, has_overloads);
            }
        }
        K::Declaration | K::FieldDeclaration => declaration(cx, node, has_overloads),
        K::ParameterDeclaration | K::OptionalParameterDeclaration => {
            // Those of functions with a body are declared already.
            if let Some(name) = cx
                .field(node, F::Declarator)
                .and_then(|one| name_of(cx, one))
            {
                cx.handle(name);
            }
        }
        K::StructSpecifier => structure(cx, node, SymbolKind::Struct),
        K::ClassSpecifier => structure(cx, node, SymbolKind::Class),
        K::UnionSpecifier => structure(cx, node, SymbolKind::Union),
        K::EnumSpecifier => structure(cx, node, SymbolKind::Enum),
        K::Enumerator => enumerator(cx, node),
        K::TypeDefinition => type_definition(cx, node),
        K::AliasDeclaration => {
            if let Some(name) = cx.field(node, F::Name) {
                named(cx, SymbolKind::TypeAlias, name, node, meaning::TYPE);
            }
        }
        K::NamespaceDefinition => {
            namespace(cx, node);
        }
        K::CompoundStatement => {
            if !matches!(cx.parent(), K::FunctionDefinition | K::LambdaExpression) {
                cx.open_scope(ScopeKind::Block, false);
            }
        }
        K::IfStatement | K::ForStatement | K::WhileStatement | K::CatchClause => {
            cx.open_scope(ScopeKind::Block, false);
        }
        K::ForRangeLoop => {
            cx.open_scope(ScopeKind::Block, false);
            let hint = written(cx, node);
            if let Some(name) = cx
                .field(node, F::Declarator)
                .and_then(|one| name_of(cx, one))
            {
                let scope = cx.frame.scope;
                cx.declare_local(scope, name, LocalKind::Variable, hint);
            }
        }
        K::LambdaExpression => {
            let index = cx.anonymous(SymbolKind::Function, node);
            cx.set_body(index, cx.field(node, F::Body));
            let parameters = cx
                .field(node, F::Declarator)
                .map(|declarator| parameters(cx, declarator))
                .unwrap_or_default();
            add_parameters(cx, index, &parameters);
            cx.enter_function(index);
            declare_parameters(cx, &parameters);
        }
        K::CallExpression => call(language, cx, node),
        K::NewExpression => {
            if let Some(made) = cx
                .field(node, F::Type)
                .and_then(|one| type_name(cx.text(one)))
            {
                let count = cx
                    .field(node, F::Arguments)
                    .map_or(Some(0), |list| count(cx, list));
                cx.construct(made, count, node);
            }
        }
        K::FieldExpression => {
            if !cx.is_handled(node)
                && let Some((object, name)) = member(cx, node)
            {
                let mode = mode(cx, node);
                let chain = cx.chain(language, object);
                cx.access(cx.text(name), Some(chain), mode, node);
            }
        }
        K::QualifiedIdentifier => {
            let text = cx.text(node);
            if !cx.is_handled(node)
                && is_path(text)
                && let Some((before, name)) = text.rsplit_once("::")
            {
                let chain = cx.path_chain(before).of_space();
                cx.access(name, Some(chain), AccessMode::Read, node);
            }
            return Step::Skip;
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

fn member<'t>(cx: &Context<'t>, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
    if cx.kind(node) != K::FieldExpression {
        return None;
    }
    Some((cx.field(node, F::Argument)?, cx.field(node, F::Field)?))
}

fn root<'t>(cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
    match cx.kind(node) {
        K::Identifier => Some(Root::Name(cx.text(node))),
        K::This => Some(Root::Own("this")),
        _ => None,
    }
}

/// `(*a)`, `&a` and `(a)` lead to the same members.
fn peel<'t>(cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
    let mut inner = node;
    for _ in 0..PEEL_LIMIT {
        let is_wrapper = matches!(
            cx.kind(inner),
            K::ParenthesizedExpression | K::PointerExpression
        );
        match inner.named_child(0) {
            Some(child) if is_wrapper => inner = child,
            _ => break,
        }
    }
    inner
}

fn is_path(text: &str) -> bool {
    text.len() < 256
        && text.starts_with(|one: char| one.is_alphabetic() || one == '_')
        && text
            .chars()
            .all(|one| one.is_alphanumeric() || matches!(one, '_' | ':' | '~'))
}

fn written<'t>(cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
    let name = type_name(cx.text(cx.field(node, F::Type)?))?;
    (name != "auto").then_some((TypeOrigin::Written, name))
}

/// `"own.h"` is a file of the project. `<other.h>` keeps its brackets, so that
/// both can be told apart.
fn include<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(path) = cx.field(node, F::Path) else {
        return;
    };
    let text = match cx.kind(path) {
        K::StringLiteral => cx.unquoted(path),
        K::SystemLibString => cx.text(path),
        // A macro names the file.
        _ => return,
    };
    let source = cx.name(text);
    let whole = cx.name("*");
    cx.import(ImportKind::Include, source, Some(whole), None, node);
}

/// A macro with a value. One without is a switch, such as an include guard.
fn define<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let (Some(name), Some(value)) = (cx.field(node, F::Name), cx.field(node, F::Value)) else {
        return;
    };
    let index = named(
        cx,
        SymbolKind::Macro,
        name,
        node,
        meaning::VALUE | meaning::CALL,
    );
    cx.set_body(index, Some(value));
    let parameters = cx.field(node, F::Parameters).map(|list| cx.children(list));
    for one in parameters.unwrap_or_default() {
        cx.param(index, one, None);
    }
}

fn is_static<'t>(cx: &Context<'t>, node: Node<'t>) -> bool {
    cx.child(node, K::StorageClassSpecifier)
        .is_some_and(|word| cx.text(word) == "static")
}

/// Adds a symbol. Everything that is not `static` can be seen by other files.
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
    let is_open = cx.frame.caller == NONE && !is_static(cx, node);
    if let Some(symbol) = cx.symbol_mut(index) {
        symbol.exported = is_open;
    }
    let scope = cx.frame.scope;
    cx.declare(
        scope,
        name,
        Target::Symbol(index),
        what,
        name_node.start_byte(),
    );
    index
}

/// Steps from a declarator down to the function in it, if there is one.
fn function_declarator<'t>(cx: &Context<'t>, declarator: Node<'t>) -> Option<Node<'t>> {
    let mut node = declarator;
    for _ in 0..PEEL_LIMIT {
        match cx.kind(node) {
            K::FunctionDeclarator => {
                // `int (*call)(int)` is a variable that holds a function.
                let inner = cx.field(node, F::Declarator)?;
                return (cx.kind(inner) != K::ParenthesizedDeclarator).then_some(node);
            }
            K::PointerDeclarator => node = cx.field(node, F::Declarator)?,
            K::ReferenceDeclarator => node = node.named_child(0)?,
            _ => return None,
        }
    }
    None
}

/// The name in a declarator: `*a[3]` declares `a`.
fn name_of<'t>(cx: &Context<'t>, declarator: Node<'t>) -> Option<Node<'t>> {
    let mut node = declarator;
    for _ in 0..PEEL_LIMIT {
        node = match cx.kind(node) {
            K::Identifier
            | K::FieldIdentifier
            | K::TypeIdentifier
            | K::QualifiedIdentifier
            | K::OperatorName
            | K::DestructorName => return Some(node),
            K::ReferenceDeclarator | K::ParenthesizedDeclarator | K::VariadicDeclarator => {
                node.named_child(0)?
            }
            _ => cx.field(node, F::Declarator)?,
        };
    }
    None
}

/// A parameter: its name, if it has one, and the node with its type.
type Parameter<'t> = (Option<Node<'t>>, Node<'t>);

fn parameters<'t>(cx: &Context<'t>, declarator: Node<'t>) -> Vec<Parameter<'t>> {
    let list = cx
        .field(declarator, F::Parameters)
        .map(|list| cx.children(list));
    list.unwrap_or_default()
        .into_iter()
        .filter(|one| {
            let is_one = matches!(
                cx.kind(*one),
                K::ParameterDeclaration | K::OptionalParameterDeclaration
            );
            // `(void)` says that there are none.
            is_one && cx.text(*one) != "void"
        })
        .map(|one| {
            (
                cx.field(one, F::Declarator)
                    .and_then(|name| name_of(cx, name)),
                one,
            )
        })
        .collect()
}

fn add_parameters<'t>(cx: &mut Context<'t>, index: u32, parameters: &[Parameter<'t>]) {
    for (name, holder) in parameters {
        cx.param(index, name.unwrap_or(*holder), cx.field(*holder, F::Type));
    }
}

fn declare_parameters<'t>(cx: &mut Context<'t>, parameters: &[Parameter<'t>]) {
    let scope = cx.frame.scope;
    for (name, holder) in parameters {
        if let Some(name) = name {
            cx.declare_local(scope, *name, LocalKind::Parameter, written(cx, *holder));
        }
    }
}

/// Reads a function with its body, or the announcement of one.
fn function<'t>(cx: &mut Context<'t>, node: Node<'t>, declarator: Node<'t>, has_overloads: bool) {
    let Some(head) = function_declarator(cx, declarator) else {
        return;
    };
    let Some(name_node) = cx
        .field(head, F::Declarator)
        .and_then(|one| name_of(cx, one))
    else {
        return;
    };
    cx.handle(name_node);
    let text = cx.text(name_node);
    let in_type = cx.is_in_type();
    // `A::b` belongs to `A`, wherever that is declared.
    let (owner, text) = match text.rsplit_once("::") {
        Some((owner, name)) => (Some(plain_path(owner)), name),
        None => (None, text),
    };
    let around = cx.frame.owner;
    let known = owner
        .as_deref()
        .and_then(|owner| cx.resolve_path(cx.frame.scope, owner));
    let own_name = owner.as_deref().map(last_step).or_else(|| {
        let symbol = cx.facts.symbols.get(around as usize).filter(|_| in_type)?;
        Some(cx.facts.name(symbol.name))
    });
    let kind = match own_name {
        Some(own_name) if own_name == text => SymbolKind::Constructor,
        Some(_) => SymbolKind::Method,
        None => SymbolKind::Function,
    };
    let name = cx.name(text);
    let index = cx.symbol(kind, name, node);
    let is_open = !is_static(cx, node) || in_type;
    if let Some(symbol) = cx.symbol_mut(index) {
        symbol.exported = is_open;
    }
    let is_outside = owner.is_some();
    match (known, owner) {
        (Some(known), _) => cx.set_owner(index, known),
        (None, Some(owner)) => cx.set_owner_type(index, owner),
        (None, None) => {}
    }
    let body = cx.field(node, F::Body);
    cx.set_body(index, body);
    cx.set_return_type(index, cx.field(node, F::Type));
    let parameters = parameters(cx, head);
    add_parameters(cx, index, &parameters);
    let variant = cx
        .field(head, F::Parameters)
        .filter(|_| has_overloads)
        .map(|list| cx.text(list).split_whitespace().collect::<String>());
    let variant = variant.map_or(NONE, |text| cx.owned_name(text));
    let index = cx.join_signature(index, body.is_some(), variant);
    if !is_outside {
        let scope = cx.frame.scope;
        let what = meaning::VALUE | meaning::CALL;
        cx.declare(
            scope,
            name,
            Target::Symbol(index),
            what,
            name_node.start_byte(),
        );
    }
    if body.is_some() {
        let this = if in_type {
            around
        } else {
            known.unwrap_or(NONE)
        };
        cx.enter_function(index);
        cx.frame.this = this;
        declare_parameters(cx, &parameters);
    }
}

fn declaration<'t>(cx: &mut Context<'t>, node: Node<'t>, has_overloads: bool) {
    let hint = written(cx, node);
    let in_type = cx.is_in_type();
    let is_top = cx.is_top();
    let is_constant = cx
        .children(node)
        .into_iter()
        .any(|child| cx.kind(child) == K::TypeQualifier && cx.text(child).starts_with("const"));
    for part in cx.children(node) {
        let declarator = match cx.kind(part) {
            K::InitDeclarator => cx.field(part, F::Declarator),
            K::PointerDeclarator
            | K::ReferenceDeclarator
            | K::ArrayDeclarator
            | K::FunctionDeclarator
            | K::Identifier
            | K::FieldIdentifier => Some(part),
            _ => None,
        };
        let Some(declarator) = declarator else {
            continue;
        };
        if function_declarator(cx, declarator).is_some() {
            // Inside a function `T x(1)` is a variable as often as not.
            if is_top || in_type {
                let saved = cx.frame;
                function(cx, node, declarator, has_overloads);
                cx.frame = saved;
            }
            continue;
        }
        let Some(name) = name_of(cx, declarator) else {
            continue;
        };
        if !is_top && !in_type {
            let scope = cx.frame.scope;
            cx.declare_local(scope, name, LocalKind::Variable, hint);
            continue;
        }
        let kind = match (in_type, is_constant) {
            (true, _) => SymbolKind::Property,
            (false, true) => SymbolKind::Constant,
            (false, false) => SymbolKind::Variable,
        };
        let index = named(cx, kind, name, node, meaning::VALUE);
        cx.set_value_type(index, hint);
    }
}

/// A path without template arguments: `a::Shop<int>` is `a::Shop`.
fn plain_path(text: &str) -> String {
    let mut depth = 0_u32;
    let mut plain = String::with_capacity(text.len());
    for one in text.chars() {
        match one {
            '<' => depth += 1,
            '>' => depth = depth.saturating_sub(1),
            one if depth == 0 && !one.is_whitespace() => plain.push(one),
            _ => {}
        }
    }
    plain
}

/// `namespace a::b` is `b` inside of `a`. A second block of one name adds to
/// the first. One without a name only hides its names from other files.
fn namespace<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        cx.open_scope(ScopeKind::Top, false);
        return;
    };
    for step in cx.text(name_node).split("::") {
        let name = cx.name(step.trim().trim_start_matches("inline").trim());
        if let Some(index) = cx.known_space(name, SymbolKind::Namespace) {
            cx.enter_again(index);
            continue;
        }
        let index = cx.symbol(SymbolKind::Namespace, name, node);
        if let Some(symbol) = cx.symbol_mut(index) {
            symbol.exported = true;
        }
        cx.set_body(index, cx.field(node, F::Body));
        let scope = cx.frame.scope;
        let target = Target::Symbol(index);
        cx.declare(scope, name, target, meaning::ANY, name_node.start_byte());
        cx.enter_space(index, false);
    }
}

/// A constant of an enum. Without `class` it is known around the enum too.
fn enumerator<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let in_enum = cx.symbol_kind(cx.frame.owner) == Some(SymbolKind::Enum);
    let level = cx
        .path
        .iter()
        .rev()
        .find(|level| level.kind == K::EnumSpecifier);
    let words = level.map_or("", |level| cx.text(level.node));
    let is_closed = words
        .split_whitespace()
        .nth(1)
        .is_some_and(|word| matches!(word, "class" | "struct"));
    let scope = if in_enum && !is_closed {
        cx.scope_around()
    } else {
        cx.frame.scope
    };
    let is_open = cx.frame.caller == NONE;
    let name = cx.name(cx.text(name_node));
    let index = cx.symbol(SymbolKind::Constant, name, node);
    if let Some(symbol) = cx.symbol_mut(index) {
        symbol.exported = is_open;
    }
    cx.set_body(index, cx.field(node, F::Value));
    let target = Target::Symbol(index);
    cx.declare(scope, name, target, meaning::VALUE, name_node.start_byte());
}

fn structure<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: SymbolKind) {
    // Without a body it only names a type that is declared elsewhere.
    let Some(body) = cx.field(node, F::Body) else {
        return;
    };
    let name = cx.field(node, F::Name).or_else(|| {
        // `typedef struct { ... } Name;`
        let level = cx
            .path
            .last()
            .filter(|level| level.kind == K::TypeDefinition)?;
        name_of(cx, cx.field(level.node, F::Declarator)?)
    });
    let Some(name) = name else { return };
    let index = named(cx, kind, name, node, meaning::ANY);
    cx.set_body(index, Some(body));
    if let Some(parents) = cx.child(node, K::BaseClassClause) {
        let child = cx.name(cx.text(name));
        for parent in cx.children(parents) {
            let is_type = matches!(
                cx.kind(parent),
                K::TypeIdentifier | K::QualifiedIdentifier | K::TemplateType
            );
            if let Some(text) = type_name(cx.text(parent)).filter(|_| is_type) {
                cx.heritage(child, index, text, HeritageKind::Extends, parent);
            }
        }
    }
    cx.enter_type(index);
}

fn type_definition<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let inner = cx.field(node, F::Type);
    let has_body = inner.is_some_and(|inner| cx.field(inner, F::Body).is_some());
    let inner_name = inner
        .and_then(|inner| cx.field(inner, F::Name))
        .map(|name| cx.text(name));
    for part in cx.children(node) {
        if inner.is_some_and(|inner| inner.start_byte() == part.start_byte()) {
            continue;
        }
        let Some(name) = name_of(cx, part) else {
            continue;
        };
        // The struct itself has this name already, or takes it.
        if has_body && inner_name.is_none_or(|inner| inner == cx.text(name)) {
            continue;
        }
        let index = named(cx, SymbolKind::Typedef, name, node, meaning::TYPE);
        cx.set_value_type(index, written(cx, node));
    }
}

fn mode<'t>(cx: &Context<'t>, node: Node<'t>) -> AccessMode {
    match cx.parent() {
        K::AssignmentExpression if cx.is_field_of_parent(node, F::Left) => {
            let level = cx.path.last();
            let operator = level.and_then(|level| cx.field(level.node, F::Operator));
            let is_plain = operator.is_none_or(|operator| cx.text(operator) == "=");
            if is_plain {
                AccessMode::Write
            } else {
                AccessMode::ReadWrite
            }
        }
        K::UpdateExpression => AccessMode::ReadWrite,
        _ => AccessMode::Read,
    }
}

fn count<'t>(cx: &Context<'t>, list: Node<'t>) -> Option<u16> {
    let arguments = cx
        .children(list)
        .into_iter()
        .filter(|one| cx.kind(*one) != K::Comment);
    u16::try_from(arguments.count()).ok()
}

fn call<'t>(language: &dyn Extract, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(mut callee) = cx.field(node, F::Function) else {
        return;
    };
    let count = cx
        .field(node, F::Arguments)
        .and_then(|list| count(cx, list));
    if cx.kind(callee) == K::TemplateFunction {
        callee = cx.field(callee, F::Name).unwrap_or(callee);
    }
    match cx.kind(callee) {
        K::Identifier => {
            cx.handle(callee);
            cx.call(cx.text(callee), CallForm::Free, None, count, node);
        }
        K::QualifiedIdentifier => {
            cx.handle(callee);
            // `a::f<T>()`
            let text = cx.text(callee);
            let text = text.split('<').next().unwrap_or(text);
            if is_path(text) {
                cx.path_call(text, CallForm::Member, count, node);
            }
        }
        K::FieldExpression => {
            let Some((object, name)) = member(cx, callee) else {
                return;
            };
            cx.handle(callee);
            let chain = cx.chain(language, object);
            let text = cx.text(name);
            let text = text.split('<').next().unwrap_or(text);
            cx.call(text, CallForm::Member, Some(chain), count, node);
        }
        _ => cx.facts.dynamic_calls += 1,
    }
}
