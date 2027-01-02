//! Go.

use tree_sitter::Node;

use crate::context::{Context, Extract, Hint, PEEL_LIMIT, Root, ScopeKind, Step, Target, meaning};
use crate::facts::{
    AccessMode, CallForm, HeritageKind, ImportKind, LocalKind, SymbolKind, TypeOrigin,
};
use crate::grammar::{F, K};
use crate::text::{bracket_type_name, first_result};

/// The reader.
pub(crate) struct Go;

impl Extract for Go {
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step {
        match kind {
            K::Comment => {
                cx.comment(node);
                return Step::Skip;
            }
            K::PackageClause => {
                if let Some(name) = node.named_child(0) {
                    cx.facts.package = Some(cx.name(cx.text(name)));
                }
                return Step::Skip;
            }
            K::ImportSpec => {
                import(cx, node);
                return Step::Skip;
            }
            K::TypeIdentifier => use_type(cx, cx.text(node)),
            K::QualifiedType => {
                use_type(cx, cx.text(node));
                return Step::Skip;
            }
            K::TypeParameterDeclaration => {
                for name in names(cx, node) {
                    cx.type_parameter(name);
                }
            }
            K::FunctionDeclaration | K::MethodDeclaration => function(cx, node, kind),
            K::FuncLiteral => {
                let index = cx.anonymous(SymbolKind::Function, node);
                signature(cx, node, index);
                cx.enter_function(index);
                declare_parameters(cx, node);
            }
            K::TypeSpec | K::TypeAlias => type_spec(cx, node, kind),
            K::ConstSpec | K::VarSpec => values(self, cx, node, kind),
            K::ShortVarDeclaration | K::ReceiveStatement | K::RangeClause => {
                let (Some(left), Some(right)) = (cx.field(node, F::Left), cx.field(node, F::Right))
                else {
                    return Step::Descend;
                };
                let between = cx.slice(left.end_byte(), right.start_byte());
                if between.contains(":=") {
                    let names = cx.children(left);
                    let is_plain = kind == K::ShortVarDeclaration;
                    locals(
                        self,
                        cx,
                        &names,
                        is_plain.then_some(right),
                        None,
                        node.end_byte(),
                    );
                }
            }
            K::TypeSwitchStatement => {
                cx.open_scope(ScopeKind::Block, false);
                if let Some(alias) = cx.field(node, F::Alias) {
                    let names = cx.children(alias);
                    locals(self, cx, &names, None, None, 0);
                }
            }
            K::ParameterDeclaration | K::VariadicParameterDeclaration => {
                // Those of real functions are declared already.
                for name in names(cx, node) {
                    cx.handle(name);
                }
            }
            K::Block => {
                let parent = cx.parent();
                let of_function = matches!(
                    parent,
                    K::FunctionDeclaration | K::MethodDeclaration | K::FuncLiteral
                );
                if !of_function {
                    cx.open_scope(ScopeKind::Block, false);
                }
            }
            K::IfStatement
            | K::ForStatement
            | K::ExpressionSwitchStatement
            | K::ExpressionCase
            | K::TypeCase
            | K::DefaultCase
            | K::CommunicationCase => cx.open_scope(ScopeKind::Block, false),
            K::CompositeLiteral => composite(cx, node),
            K::CallExpression => call(self, cx, node),
            K::TypeConversionExpression => {
                // `f[T](x)` looks the same whether `f` is a type or a function.
                if let Some(written) = cx.field(node, F::Type)
                    && cx.kind(written) == K::GenericType
                    && let Some(name) = bracket_type_name(cx.text(written))
                {
                    cx.path_call(name, CallForm::Free, Some(1), node);
                }
            }
            K::SelectorExpression => {
                if !cx.is_handled(node)
                    && let Some((object, member)) = self.member(cx, node)
                {
                    let mode = mode(cx, node);
                    let chain = cx.chain(self, object);
                    cx.access(cx.text(member), Some(chain), mode, node);
                }
            }
            K::Identifier => {
                if !cx.is_handled(node) && cx.text(node) != "_" {
                    let mode = mode(cx, node);
                    cx.access(cx.text(node), None, mode, node);
                }
            }
            _ => {}
        }
        Step::Descend
    }

    fn member<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        if cx.kind(node) != K::SelectorExpression {
            return None;
        }
        Some((cx.field(node, F::Operand)?, cx.field(node, F::Field)?))
    }

    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
        (cx.kind(node) == K::Identifier).then(|| Root::Name(cx.text(node)))
    }

    fn peel<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        let mut inner = node;
        for _ in 0..PEEL_LIMIT {
            let is_wrapper = match cx.kind(inner) {
                K::ParenthesizedExpression => true,
                // `&x` and `*x` lead to the same members.
                K::UnaryExpression => cx.text(inner).starts_with(['&', '*']),
                _ => false,
            };
            match inner.named_child(0) {
                Some(child) if is_wrapper => inner = child,
                _ => break,
            }
        }
        inner
    }

    fn hint<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
        let node = self.peel(cx, node);
        match cx.kind(node) {
            K::CompositeLiteral => {
                let made = bracket_type_name(cx.text(cx.field(node, F::Type)?))?;
                Some((TypeOrigin::Constructed, made))
            }
            K::CallExpression => {
                let function = self.peel(cx, cx.field(node, F::Function)?);
                // `new(T)` gives a pointer to `T`.
                if cx.text(function) == "new" {
                    let made = cx.field(node, F::Arguments)?.named_child(0)?;
                    return bracket_type_name(cx.text(made))
                        .map(|made| (TypeOrigin::Constructed, made));
                }
                is_path(cx.text(function)).then(|| (TypeOrigin::Returned, cx.text(function)))
            }
            K::TypeAssertionExpression => {
                let written = bracket_type_name(cx.text(cx.field(node, F::Type)?))?;
                Some((TypeOrigin::Written, written))
            }
            _ => None,
        }
    }

    fn is_sequential(&self) -> bool {
        true
    }

    fn sees_other_files(&self) -> bool {
        true
    }
}

fn is_path(text: &str) -> bool {
    text.len() < 256
        && text.starts_with(|one: char| one.is_alphabetic() || one == '_')
        && text
            .chars()
            .all(|one| one.is_alphanumeric() || matches!(one, '_' | '.'))
}

/// Types that are part of the language. No project declares them.
const BUILT_IN: &[&str] = &[
    "any",
    "bool",
    "byte",
    "comparable",
    "complex128",
    "complex64",
    "error",
    "float32",
    "float64",
    "int",
    "int16",
    "int32",
    "int64",
    "int8",
    "rune",
    "string",
    "uint",
    "uint16",
    "uint32",
    "uint64",
    "uint8",
    "uintptr",
];

fn use_type<'t>(cx: &mut Context<'t>, text: &'t str) {
    if !BUILT_IN.contains(&text) {
        cx.type_use(text, cx.type_position(), meaning::TYPE);
    }
}

/// Names with a capital first letter are visible outside the package.
fn mark_visibility(cx: &mut Context<'_>, index: u32, name: &str) {
    if name.starts_with(char::is_uppercase) {
        if let Some(symbol) = cx.symbol_mut(index) {
            symbol.exported = true;
        }
    } else {
        cx.set_private(index);
    }
}

fn import<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(path) = cx.field(node, F::Path) else {
        return;
    };
    let text = cx.unquoted(path);
    let source = cx.name(text);
    let whole = cx.name("*");
    let alias = cx.field(node, F::Name).map(|alias| cx.text(alias));
    match alias {
        Some("_") => cx.import(ImportKind::SideEffect, source, None, None, node),
        Some(".") => cx.import(ImportKind::Wildcard, source, Some(whole), None, node),
        Some(alias) => {
            let local = cx.name(alias);
            cx.import(ImportKind::Named, source, Some(whole), Some(local), node)
        }
        None => {
            let local = cx.name(package_name(text));
            let index = cx.import(ImportKind::Named, source, Some(whole), Some(local), node);
            // The standard library is named after its paths. Others need not be.
            let is_standard = !text.split('/').next().unwrap_or("").contains('.');
            if let Some(import) = cx.facts.imports.get_mut(index as usize) {
                import.guessed = !is_standard;
            }
            index
        }
    };
}

/// Name that a package has by custom: the last step of its path without a
/// version, and without `go` in front or behind. The package itself may say
/// another one.
fn package_name(path: &str) -> &str {
    let is_version = |step: &str| {
        step.strip_prefix('v').is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|one| one.is_ascii_digit())
        })
    };
    let mut steps = path.rsplit('/').filter(|step| !is_version(step));
    let last = steps.next().unwrap_or(path);
    let last = match last.rsplit_once('.') {
        Some((name, end)) if is_version(end) || end == "go" => name,
        _ => last,
    };
    let last = last.strip_suffix("-go").unwrap_or(last);
    // A name cannot hold a dash.
    last.rsplit('-').next().unwrap_or(last)
}

/// Names of a parameter, constant or variable declaration.
fn names<'t>(cx: &Context<'t>, node: Node<'t>) -> Vec<Node<'t>> {
    let first_type = cx
        .field(node, F::Type)
        .map_or(usize::MAX, |written| written.start_byte());
    cx.children(node)
        .into_iter()
        .filter(|child| cx.kind(*child) == K::Identifier && child.start_byte() < first_type)
        .collect()
}

fn function<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: K) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let text = cx.text(name_node);
    let name = cx.name(text);
    let owner = cx
        .field(node, F::Receiver)
        .and_then(|list| list.named_child(0))
        .and_then(|receiver| cx.field(receiver, F::Type))
        .and_then(|written| bracket_type_name(cx.text(written)));
    let symbol_kind = if kind == K::MethodDeclaration {
        SymbolKind::Method
    } else {
        SymbolKind::Function
    };
    let index = cx.symbol(symbol_kind, name, node);
    mark_visibility(cx, index, text);
    if let Some(owner) = owner {
        cx.handle_text(owner);
        cx.set_owner_type(index, owner);
    } else if kind == K::FunctionDeclaration {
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
    signature(cx, node, index);
    cx.enter_function(index);
    declare_parameters(cx, node);
    // `func (s *Set[T]) Add(...)` names the parameters of the type again.
    let mut receiver = cx
        .field(node, F::Receiver)
        .and_then(|list| list.named_child(0))
        .and_then(|receiver| cx.field(receiver, F::Type));
    while let Some(written) = receiver.filter(|one| cx.kind(*one) != K::GenericType) {
        receiver = written.named_child(0);
    }
    let arguments = receiver.and_then(|written| cx.field(written, F::TypeArguments));
    for one in arguments.map(|list| cx.children(list)).unwrap_or_default() {
        let name = if cx.kind(one) == K::TypeElem {
            one.named_child(0)
        } else {
            Some(one)
        };
        if let Some(name) = name.filter(|name| cx.kind(*name) == K::TypeIdentifier) {
            cx.type_parameter(name);
        }
    }
}

/// Stores parameters, result and body of a function.
fn signature<'t>(cx: &mut Context<'t>, node: Node<'t>, index: u32) {
    cx.set_body(index, cx.field(node, F::Body));
    let result = cx.field(node, F::Result);
    cx.set_return_type(index, result);
    cx.set_returns(
        index,
        result.and_then(|result| first_result(cx.text(result))),
    );
    let list = cx.field(node, F::Parameters).map(|list| cx.children(list));
    for one in list.unwrap_or_default() {
        let written = cx.field(one, F::Type);
        let names = names(cx, one);
        // `func(int, string)`: only the types are there.
        if let (true, Some(written)) = (names.is_empty(), written) {
            cx.param(index, written, Some(written));
        }
        for name in names {
            cx.param(index, name, written);
        }
    }
}

fn declare_parameters<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let scope = cx.frame.scope;
    for field in [F::Receiver, F::Parameters, F::Result] {
        let Some(list) = cx.field(node, field) else {
            continue;
        };
        for one in cx.children(list) {
            let hint = cx
                .field(one, F::Type)
                .and_then(|written| bracket_type_name(cx.text(written)))
                .map(|name| (TypeOrigin::Written, name));
            for name in names(cx, one) {
                cx.declare_local(scope, name, LocalKind::Parameter, hint);
            }
        }
    }
}

fn type_spec<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: K) {
    let (Some(name_node), Some(body)) = (cx.field(node, F::Name), cx.field(node, F::Type)) else {
        return;
    };
    let text = cx.text(name_node);
    let name = cx.name(text);
    let symbol_kind = match cx.kind(body) {
        K::StructType if kind == K::TypeSpec => SymbolKind::Struct,
        K::InterfaceType if kind == K::TypeSpec => SymbolKind::Interface,
        _ => SymbolKind::TypeAlias,
    };
    cx.handle(name_node);
    let index = cx.symbol(symbol_kind, name, node);
    mark_visibility(cx, index, text);
    cx.set_body(index, Some(body));
    let scope = cx.frame.scope;
    cx.declare(
        scope,
        name,
        Target::Symbol(index),
        meaning::ANY,
        name_node.start_byte(),
    );
    let members = match symbol_kind {
        SymbolKind::Struct => cx
            .child(body, K::FieldDeclarationList)
            .map(|list| cx.children(list))
            .unwrap_or_default(),
        SymbolKind::Interface => cx.children(body),
        _ => Vec::new(),
    };
    let saved = cx.frame;
    for member in members {
        cx.own_members(index);
        match cx.kind(member) {
            K::Comment => cx.comment(member),
            K::FieldDeclaration => field(cx, member, name, index),
            K::MethodElem => {
                let Some(name_node) = cx.field(member, F::Name) else {
                    continue;
                };
                let text = cx.text(name_node);
                let name = cx.name(text);
                let method = cx.symbol(SymbolKind::Method, name, member);
                mark_visibility(cx, method, text);
                signature(cx, member, method);
            }
            K::TypeElem if member.named_child_count() == 1 => {
                // An interface inside an interface; `A | B` is no parent.
                embedded(cx, member, name, index);
            }
            _ => {}
        }
        cx.frame = saved;
    }
    // The type parameters end with the type.
    cx.open_scope(ScopeKind::Block, false);
}

fn field<'t>(cx: &mut Context<'t>, node: Node<'t>, owner: u32, index: u32) {
    let written = cx.field(node, F::Type);
    let hint = written
        .and_then(|written| bracket_type_name(cx.text(written)))
        .map(|name| (TypeOrigin::Written, name));
    let mut is_named = false;
    for name_node in cx.children(node) {
        if cx.kind(name_node) != K::FieldIdentifier {
            continue;
        }
        is_named = true;
        let text = cx.text(name_node);
        let name = cx.name(text);
        let property = cx.symbol(SymbolKind::Property, name, node);
        mark_visibility(cx, property, text);
        cx.set_value_type(property, hint);
    }
    if let (false, Some(written)) = (is_named, written) {
        embedded(cx, written, owner, index);
    }
}

fn embedded<'t>(cx: &mut Context<'t>, node: Node<'t>, child: u32, index: u32) {
    if let Some(parent) = bracket_type_name(cx.text(node)) {
        cx.heritage(child, index, parent, HeritageKind::Extends, node);
    }
}

/// Reads `const a, b T = x, y` and `var ...`.
fn values<'t>(language: &Go, cx: &mut Context<'t>, node: Node<'t>, kind: K) {
    let names = names(cx, node);
    let value = cx.field(node, F::Value);
    let written = cx.field(node, F::Type);
    if !cx.is_top() {
        locals(language, cx, &names, value, written, node.end_byte());
        return;
    }
    let symbol_kind = if kind == K::ConstSpec {
        SymbolKind::Constant
    } else {
        SymbolKind::Variable
    };
    let hints = hints(language, cx, names.len(), value, written);
    for (name_node, hint) in names.into_iter().zip(hints) {
        cx.handle(name_node);
        let text = cx.text(name_node);
        if text == "_" {
            continue;
        }
        let name = cx.name(text);
        let index = cx.symbol(symbol_kind, name, node);
        mark_visibility(cx, index, text);
        cx.set_value_type(index, hint);
        cx.set_body(index, value);
        let scope = cx.frame.scope;
        let what = meaning::VALUE | meaning::CALL;
        let target = Target::Symbol(index);
        cx.declare_typed(scope, name, target, what, name_node.start_byte(), hint);
    }
}

/// Declares local names. They count behind `from`.
fn locals<'t>(
    language: &Go,
    cx: &mut Context<'t>,
    names: &[Node<'t>],
    value: Option<Node<'t>>,
    written: Option<Node<'t>>,
    from: usize,
) {
    let scope = cx.frame.scope;
    let hints = hints(language, cx, names.len(), value, written);
    for (name, hint) in names.iter().zip(hints) {
        // `a.b, c := ...` is an error of the program, not a name.
        if cx.kind(*name) == K::Identifier {
            cx.declare_local_from(scope, *name, LocalKind::Variable, hint, from);
        }
    }
}

/// What is known about the type of each name in a list.
fn hints<'t>(
    language: &Go,
    cx: &Context<'t>,
    count: usize,
    value: Option<Node<'t>>,
    written: Option<Node<'t>>,
) -> Vec<Option<Hint<'t>>> {
    if let Some(written) = written {
        let hint = bracket_type_name(cx.text(written)).map(|name| (TypeOrigin::Written, name));
        return vec![hint; count];
    }
    let values = value.map(|value| cx.children(value)).unwrap_or_default();
    // `a, err := f()`: by custom the first result is the one that matters.
    let mut hints: Vec<_> = values
        .iter()
        .map(|value| language.hint(cx, *value))
        .collect();
    hints.resize(count, None);
    hints
}

/// `T{...}` makes a value of `T`.
fn composite<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(made) = cx.field(node, F::Type) else {
        return;
    };
    let is_named = matches!(
        cx.kind(made),
        K::TypeIdentifier | K::QualifiedType | K::GenericType
    );
    if is_named && let Some(text) = bracket_type_name(cx.text(made)) {
        cx.construct(text, None, node);
    }
    if let Some(body) = cx.field(node, F::Body) {
        field_keys(cx, body, made);
    }
}

/// Marks the keys that are fields of a struct: they are no values of this
/// place. The keys of maps and lists are, and so is every key whose type is not
/// known to be a struct. `[]T{{a: 1}}` leaves out the inner `T`, so the type is
/// followed inwards.
fn field_keys<'t>(cx: &mut Context<'t>, body: Node<'t>, made: Node<'t>) {
    let mut open = vec![(body, Some(made))];
    while let Some((body, made)) = open.pop() {
        let element = made.and_then(|made| match cx.kind(made) {
            K::MapType => cx.field(made, F::Value),
            K::SliceType | K::ArrayType | K::ImplicitLengthArrayType => cx.field(made, F::Element),
            _ => None,
        });
        let element = element.map(|element| match cx.kind(element) {
            K::PointerType => element.named_child(0).unwrap_or(element),
            _ => element,
        });
        let kind = made.map_or(K::Other, |made| cx.kind(made));
        // A type of this file may be declared further down.
        let named = made
            .filter(|_| matches!(kind, K::TypeIdentifier | K::GenericType | K::QualifiedType))
            .and_then(|made| bracket_type_name(cx.text(made)));
        for one in cx.children(body) {
            let (key, value) = match cx.kind(one) {
                K::KeyedElement => (cx.field(one, F::Key), cx.field(one, F::Value)),
                _ => (None, Some(one)),
            };
            let inner = |one: Option<Node<'t>>| {
                let one = one?;
                if cx.kind(one) == K::LiteralElement {
                    one.named_child(0)
                } else {
                    Some(one)
                }
            };
            let (key, value) = (inner(key), inner(value));
            if let Some(key) = key.filter(|key| cx.kind(*key) == K::Identifier) {
                if kind == K::StructType {
                    cx.handle(key);
                } else if let Some(name) = named {
                    cx.field_if_struct(key, name);
                }
            }
            if let Some(value) = value.filter(|value| cx.kind(*value) == K::LiteralValue) {
                open.push((value, element));
            }
        }
    }
}

fn mode<'t>(cx: &Context<'t>, node: Node<'t>) -> AccessMode {
    let above = cx.path.len().checked_sub(2).and_then(|at| cx.path.get(at));
    match cx.parent() {
        K::IncStatement | K::DecStatement => AccessMode::ReadWrite,
        K::ExpressionList => {
            let list = cx.path.last().map(|level| level.node);
            let Some((above, list)) = above.zip(list) else {
                return AccessMode::Read;
            };
            let is_left = above.kind == K::AssignmentStatement
                && cx
                    .field(above.node, F::Left)
                    .is_some_and(|left| left.end_byte() == list.end_byte());
            let operator = cx
                .field(above.node, F::Operator)
                .map_or("=", |one| cx.text(one));
            match (is_left && node.end_byte() <= list.end_byte(), operator) {
                (true, "=") => AccessMode::Write,
                (true, _) => AccessMode::ReadWrite,
                (false, _) => AccessMode::Read,
            }
        }
        _ => AccessMode::Read,
    }
}

fn call<'t>(language: &Go, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(function) = cx.field(node, F::Function) else {
        return;
    };
    let mut count = Some(0_u16);
    for one in cx
        .field(node, F::Arguments)
        .map(|list| cx.children(list))
        .unwrap_or_default()
    {
        count = match cx.kind(one) {
            K::Comment => count,
            K::VariadicArgument => None,
            _ => count.map(|count| count.saturating_add(1)),
        };
    }
    let mut callee = language.peel(cx, function);
    // `f[T](x)` with the type written out.
    if matches!(
        cx.kind(callee),
        K::IndexExpression | K::TypeInstantiationExpression
    ) {
        callee = callee.named_child(0).unwrap_or(callee);
    }
    match cx.kind(callee) {
        K::Identifier => {
            cx.handle(callee);
            cx.call(cx.text(callee), CallForm::Free, None, count, node);
        }
        K::SelectorExpression => {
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
