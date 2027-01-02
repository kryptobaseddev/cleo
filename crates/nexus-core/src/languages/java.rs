//! Java.

use tree_sitter::Node;

use crate::context::{Context, Extract, Hint, PEEL_LIMIT, Root, ScopeKind, Step, Target, meaning};
use crate::facts::{
    AccessMode, CallForm, HeritageKind, ImportKind, LocalKind, SymbolKind, TypeOrigin,
};
use crate::grammar::{F, K};
use crate::text::type_name;

/// The reader.
pub(crate) struct Java;

impl Extract for Java {
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step {
        match kind {
            K::LineComment | K::BlockComment => {
                cx.comment(node);
                return Step::Skip;
            }
            K::PackageDeclaration => {
                let name = cx
                    .children(node)
                    .into_iter()
                    .next_back()
                    .map(|name| cx.text(name));
                cx.facts.package = name.map(|name| cx.name(name));
                return Step::Skip;
            }
            K::ImportDeclaration => {
                import(cx, node);
                return Step::Skip;
            }
            K::BreakStatement | K::ContinueStatement | K::ModuleDeclaration => return Step::Skip,
            K::MarkerAnnotation | K::Annotation => {
                if let Some(name) = cx.field(node, F::Name) {
                    cx.decorator_use(cx.text(name));
                    handle_steps(cx, name);
                }
            }
            K::ElementValuePair => {
                if let Some(key) = cx.field(node, F::Key) {
                    cx.handle(key);
                }
            }
            K::TypeParameter => {
                if let Some(name) = cx.child(node, K::TypeIdentifier) {
                    cx.type_parameter(name);
                }
            }
            K::TypeIdentifier => {
                let text = cx.text(node);
                if text != "var" && !cx.is_handled(node) {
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
            K::ClassDeclaration => type_declaration(cx, node, SymbolKind::Class),
            K::InterfaceDeclaration => type_declaration(cx, node, SymbolKind::Interface),
            K::EnumDeclaration => type_declaration(cx, node, SymbolKind::Enum),
            K::RecordDeclaration => type_declaration(cx, node, SymbolKind::Record),
            K::AnnotationTypeDeclaration => type_declaration(cx, node, SymbolKind::Annotation),
            K::MethodDeclaration | K::AnnotationTypeElementDeclaration => {
                function(cx, node, SymbolKind::Method);
            }
            K::ConstructorDeclaration | K::CompactConstructorDeclaration => {
                function(cx, node, SymbolKind::Constructor);
            }
            K::FieldDeclaration | K::ConstantDeclaration => fields(self, cx, node),
            K::EnumConstant => enum_constant(cx, node),
            K::LambdaExpression => lambda(cx, node),
            K::LocalVariableDeclaration => {
                let written = cx.field(node, F::Type);
                for declarator in cx.children(node) {
                    if cx.kind(declarator) == K::VariableDeclarator {
                        let value = cx.field(declarator, F::Value);
                        local(self, cx, declarator, written, value, LocalKind::Variable);
                    }
                }
            }
            K::EnhancedForStatement => {
                cx.open_scope(ScopeKind::Block, false);
                let written = cx.field(node, F::Type);
                local(self, cx, node, written, None, LocalKind::Variable);
            }
            K::Resource => {
                let (written, value) = (cx.field(node, F::Type), cx.field(node, F::Value));
                local(self, cx, node, written, value, LocalKind::Variable);
            }
            K::CatchClause => {
                cx.open_scope(ScopeKind::Block, false);
                if let Some(caught) = cx.child(node, K::CatchFormalParameter) {
                    let written = cx.child(caught, K::CatchType);
                    local(self, cx, caught, written, None, LocalKind::Catch);
                }
            }
            K::InstanceofExpression => {
                let written = cx.field(node, F::Right);
                local(self, cx, node, written, None, LocalKind::Variable);
            }
            K::TypePattern | K::RecordPatternComponent => {
                if let (Some(written), Some(name)) =
                    (node.named_child(0), cx.child(node, K::Identifier))
                {
                    let hint = type_name(cx.text(written));
                    let hint = hint.map(|name| (TypeOrigin::Written, name));
                    let scope = cx.frame.scope;
                    cx.declare_local(scope, name, LocalKind::Variable, hint);
                }
            }
            K::Block | K::ConstructorBody => {
                let of_function = matches!(
                    cx.parent(),
                    K::MethodDeclaration
                        | K::ConstructorDeclaration
                        | K::CompactConstructorDeclaration
                        | K::LambdaExpression
                );
                if !of_function {
                    cx.open_scope(ScopeKind::Block, false);
                }
            }
            K::ForStatement | K::SwitchBlock | K::SwitchRule | K::TryWithResourcesStatement => {
                cx.open_scope(ScopeKind::Block, false)
            }
            K::LabeledStatement => {
                if let Some(label) = node.named_child(0) {
                    cx.handle(label);
                }
            }
            K::MethodInvocation => invocation(self, cx, node),
            K::ObjectCreationExpression => creation(cx, node),
            K::ExplicitConstructorInvocation => {
                if let Some(target) = cx.field(node, F::Constructor) {
                    let count = count(cx, node);
                    let chain = cx.chain(self, target);
                    cx.call(
                        cx.text(target),
                        CallForm::Constructor,
                        Some(chain),
                        count,
                        node,
                    );
                }
            }
            K::MethodReference => {
                let parts = cx.children(node);
                if let [object, .., name] = parts.as_slice()
                    && cx.kind(*name) == K::Identifier
                {
                    cx.handle(*name);
                    let chain = cx.chain(self, *object);
                    cx.access(cx.text(*name), Some(chain), AccessMode::Read, node);
                }
            }
            K::FieldAccess => {
                if !cx.is_handled(node)
                    && let Some((object, member)) = self.member(cx, node)
                {
                    cx.handle(member);
                    let mode = mode(cx, node);
                    let chain = cx.chain(self, object);
                    cx.access(cx.text(member), Some(chain), mode, node);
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
        if cx.kind(node) != K::FieldAccess {
            return None;
        }
        Some((cx.field(node, F::Object)?, cx.field(node, F::Field)?))
    }

    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
        match cx.kind(node) {
            K::Identifier | K::TypeIdentifier => Some(Root::Name(cx.text(node))),
            K::This | K::Super => Some(Root::Own(cx.text(node))),
            _ => None,
        }
    }

    fn peel<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        let mut inner = node;
        for _ in 0..PEEL_LIMIT {
            match inner.named_child(0) {
                Some(child) if cx.kind(inner) == K::ParenthesizedExpression => inner = child,
                _ => break,
            }
        }
        inner
    }

    fn hint<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
        let node = self.peel(cx, node);
        match cx.kind(node) {
            K::ObjectCreationExpression => {
                let made = type_name(cx.text(cx.field(node, F::Type)?))?;
                Some((TypeOrigin::Constructed, made))
            }
            K::MethodInvocation => {
                let arguments = cx.field(node, F::Arguments)?;
                let path = cx.slice(node.start_byte(), arguments.start_byte()).trim();
                is_path(path).then_some((TypeOrigin::Returned, path))
            }
            K::CastExpression => {
                let written = type_name(cx.text(cx.field(node, F::Type)?))?;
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
        && text.starts_with(|one: char| one.is_alphabetic() || matches!(one, '_' | '$'))
        && text
            .chars()
            .all(|one| one.is_alphanumeric() || matches!(one, '_' | '$' | '.'))
}

fn import<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(path) = node.named_child(0) else {
        return;
    };
    let text = cx.text(path);
    if cx.child(node, K::Asterisk).is_some() {
        let source = cx.name(text);
        let whole = cx.name("*");
        cx.import(ImportKind::Wildcard, source, Some(whole), None, node);
        return;
    }
    let (source, name) = text.rsplit_once('.').unwrap_or(("", text));
    let source = cx.name(source);
    let name = cx.name(name.trim());
    cx.import(ImportKind::Named, source, Some(name), Some(name), node);
}

/// Marks every name of a dotted path.
fn handle_steps<'t>(cx: &mut Context<'t>, path: Node<'t>) {
    let mut open = vec![path];
    while let Some(node) = open.pop() {
        cx.handle(node);
        open.extend(cx.children(node));
    }
}

/// A constant of an enum. Its body is a class of its own.
fn enum_constant<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let name = cx.name(cx.text(name_node));
    let index = cx.symbol(SymbolKind::Constant, name, node);
    let scope = cx.frame.scope;
    let target = Target::Symbol(index);
    cx.declare(scope, name, target, meaning::VALUE, name_node.start_byte());
    if let Some(body) = cx.field(node, F::Body) {
        cx.set_body(index, Some(body));
        cx.enter_type(index);
    }
}

/// Says whether the modifiers of a declaration hold a word.
fn has_modifier<'t>(cx: &Context<'t>, node: Node<'t>, word: &str) -> bool {
    cx.child(node, K::Modifiers)
        .is_some_and(|modifiers| cx.text(modifiers).split_whitespace().any(|one| one == word))
}

fn mark_visibility<'t>(cx: &mut Context<'t>, index: u32, node: Node<'t>) {
    let is_public = has_modifier(cx, node, "public");
    // Members of an interface are public without the word.
    let owner = cx.symbol_kind(cx.frame.owner);
    let of_interface = matches!(owner, Some(SymbolKind::Interface | SymbolKind::Annotation))
        && !has_modifier(cx, node, "private");
    if is_public {
        if let Some(symbol) = cx.symbol_mut(index) {
            symbol.exported = true;
        }
    } else if !of_interface {
        cx.set_private(index);
    }
}

fn type_declaration<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: SymbolKind) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let name = cx.name(cx.text(name_node));
    let index = cx.symbol(kind, name, node);
    mark_visibility(cx, index, node);
    cx.set_body(index, cx.field(node, F::Body));
    let scope = cx.frame.scope;
    cx.declare(
        scope,
        name,
        Target::Symbol(index),
        meaning::ANY,
        name_node.start_byte(),
    );
    if let Some(parent) = cx
        .field(node, F::Superclass)
        .and_then(|one| one.named_child(0))
    {
        parent_type(cx, index, parent, HeritageKind::Extends);
    }
    let implemented = cx
        .field(node, F::Interfaces)
        .map(|list| (list, HeritageKind::Implements));
    let extended = cx
        .child(node, K::ExtendsInterfaces)
        .map(|list| (list, HeritageKind::Extends));
    for (list, kind) in implemented.into_iter().chain(extended) {
        let Some(types) = cx.child(list, K::TypeList) else {
            continue;
        };
        for parent in cx.children(types) {
            parent_type(cx, index, parent, kind);
        }
    }
    cx.enter_type(index);
    if kind == SymbolKind::Record {
        // The parameters of a record are its fields.
        let list = cx.field(node, F::Parameters).map(|list| cx.children(list));
        for one in list.unwrap_or_default() {
            let Some(name) = cx.field(one, F::Name) else {
                continue;
            };
            let written = cx.field(one, F::Type);
            let property = property(cx, name, one, written);
            if let Some(symbol) = cx.symbol_mut(property) {
                symbol.exported = true;
            }
        }
    }
}

fn parent_type<'t>(cx: &mut Context<'t>, index: u32, node: Node<'t>, kind: HeritageKind) {
    let Some(text) = type_name(cx.text(node)) else {
        return;
    };
    let Some(child) = cx.symbol_mut(index).map(|symbol| symbol.name) else {
        return;
    };
    cx.heritage(child, index, text, kind, node);
}

fn function<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: SymbolKind) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let name = cx.name(cx.text(name_node));
    let index = cx.symbol(kind, name, node);
    mark_visibility(cx, index, node);
    cx.set_body(index, cx.field(node, F::Body));
    if kind == SymbolKind::Method {
        cx.set_return_type(index, cx.field(node, F::Type));
        let scope = cx.frame.scope;
        let target = Target::Symbol(index);
        cx.declare(scope, name, target, meaning::CALL, name_node.start_byte());
    }
    let parameters = parameters(cx, node);
    for (name, written) in &parameters {
        cx.param(index, *name, *written);
    }
    cx.enter_function(index);
    declare_parameters(cx, &parameters);
}

/// A parameter: its name and its type.
type Parameter<'t> = (Node<'t>, Option<Node<'t>>);

fn parameters<'t>(cx: &Context<'t>, node: Node<'t>) -> Vec<Parameter<'t>> {
    let Some(list) = cx.field(node, F::Parameters) else {
        return Vec::new();
    };
    if cx.kind(list) == K::Identifier {
        return vec![(list, None)];
    }
    let read = |one: Node<'t>| match cx.kind(one) {
        K::Identifier => Some((one, None)),
        K::FormalParameter => Some((cx.field(one, F::Name)?, cx.field(one, F::Type))),
        K::SpreadParameter => {
            let declarator = cx.child(one, K::VariableDeclarator)?;
            let written = cx
                .children(one)
                .into_iter()
                .find(|child| !matches!(cx.kind(*child), K::Modifiers | K::VariableDeclarator));
            Some((cx.field(declarator, F::Name)?, written))
        }
        _ => None,
    };
    cx.children(list).into_iter().filter_map(read).collect()
}

fn declare_parameters<'t>(cx: &mut Context<'t>, parameters: &[Parameter<'t>]) {
    let scope = cx.frame.scope;
    for (name, written) in parameters {
        let hint = written
            .and_then(|written| type_name(cx.text(written)))
            .map(|name| (TypeOrigin::Written, name));
        cx.declare_local(scope, *name, LocalKind::Parameter, hint);
    }
}

fn lambda<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let index = cx.anonymous(SymbolKind::Function, node);
    cx.set_body(index, cx.field(node, F::Body));
    let parameters = parameters(cx, node);
    for (name, written) in &parameters {
        cx.param(index, *name, *written);
    }
    cx.enter_function(index);
    declare_parameters(cx, &parameters);
}

fn property<'t>(
    cx: &mut Context<'t>,
    name_node: Node<'t>,
    node: Node<'t>,
    written: Option<Node<'t>>,
) -> u32 {
    cx.handle(name_node);
    let name = cx.name(cx.text(name_node));
    let index = cx.symbol(SymbolKind::Property, name, node);
    let hint = written
        .and_then(|written| type_name(cx.text(written)))
        .map(|name| (TypeOrigin::Written, name));
    cx.set_value_type(index, hint);
    let scope = cx.frame.scope;
    let target = Target::Symbol(index);
    cx.declare_typed(
        scope,
        name,
        target,
        meaning::VALUE,
        name_node.start_byte(),
        hint,
    );
    index
}

fn fields<'t>(language: &Java, cx: &mut Context<'t>, node: Node<'t>) {
    let written = cx.field(node, F::Type);
    for declarator in cx.children(node) {
        if cx.kind(declarator) != K::VariableDeclarator {
            continue;
        }
        let Some(name) = cx.field(declarator, F::Name) else {
            continue;
        };
        let index = property(cx, name, node, written);
        mark_visibility(cx, index, node);
        let value = cx.field(declarator, F::Value);
        cx.set_body(index, value);
        // The value may say more than the type: `List a = new Own()`.
        if cx
            .symbol_mut(index)
            .is_some_and(|symbol| symbol.value_type.is_none())
        {
            let hint = value.and_then(|value| language.hint(cx, value));
            cx.set_value_type(index, hint);
        }
    }
}

/// Declares the local name that a node holds in its field `name`.
fn local<'t>(
    language: &Java,
    cx: &mut Context<'t>,
    node: Node<'t>,
    written: Option<Node<'t>>,
    value: Option<Node<'t>>,
    kind: LocalKind,
) {
    let Some(name) = cx.field(node, F::Name) else {
        return;
    };
    let hint = written
        .and_then(|written| type_name(cx.text(written)))
        .filter(|name| *name != "var")
        .map(|name| (TypeOrigin::Written, name))
        .or_else(|| value.and_then(|value| language.hint(cx, value)));
    let scope = cx.frame.scope;
    cx.declare_local(scope, name, kind, hint);
}

fn mode<'t>(cx: &Context<'t>, node: Node<'t>) -> AccessMode {
    match cx.parent() {
        K::AssignmentExpression if cx.is_field_of_parent(node, F::Left) => {
            let operator = cx
                .path
                .last()
                .and_then(|level| cx.field(level.node, F::Operator))
                .map_or("=", |operator| cx.text(operator));
            if operator == "=" {
                AccessMode::Write
            } else {
                AccessMode::ReadWrite
            }
        }
        K::UpdateExpression => AccessMode::ReadWrite,
        _ => AccessMode::Read,
    }
}

fn count<'t>(cx: &Context<'t>, node: Node<'t>) -> Option<u16> {
    let list = cx.field(node, F::Arguments)?;
    let arguments = cx
        .children(list)
        .into_iter()
        .filter(|one| !matches!(cx.kind(*one), K::LineComment | K::BlockComment));
    u16::try_from(arguments.count()).ok()
}

fn invocation<'t>(language: &Java, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name);
    let count = count(cx, node);
    match cx.field(node, F::Object) {
        Some(object) => {
            let chain = cx.chain(language, object);
            cx.call(cx.text(name), CallForm::Member, Some(chain), count, node);
        }
        None => cx.call(cx.text(name), CallForm::Free, None, count, node),
    }
}

fn creation<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(made) = cx.field(node, F::Type) else {
        return;
    };
    let Some(text) = type_name(cx.text(made)) else {
        return;
    };
    let count = count(cx, node);
    cx.construct(text, count, node);
    if let Some(body) = cx.child(node, K::ClassBody) {
        // `new Base() { ... }` is a class without a name.
        let index = cx.anonymous(SymbolKind::Class, node);
        cx.set_body(index, Some(body));
        parent_type(cx, index, made, HeritageKind::Extends);
        cx.enter_type(index);
    }
}
