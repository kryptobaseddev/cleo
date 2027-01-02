//! TypeScript, TSX and JavaScript.

use tree_sitter::Node;

use crate::context::{
    Chain, Context, Extract, Hint, NONE, PEEL_LIMIT, Root, ScopeKind, Step, Target, meaning,
};
use crate::facts::{
    AccessMode, CallForm, HeritageKind, ImportKind, LocalKind, NameId, SymbolKind, TypeOrigin,
};
use crate::grammar::{F, K};
use crate::text::type_name;

/// The reader for all three grammars.
pub(crate) struct JavaScript;

/// Nodes between a value and the place that gives it its name.
const WRAPPERS: &[K] = &[
    K::ParenthesizedExpression,
    K::AsExpression,
    K::SatisfiesExpression,
    K::NonNullExpression,
    K::AwaitExpression,
];

/// What the left side of an assignment gives a name to.
struct Assigned {
    path: Vec<NameId>,
    /// The path starts at `this`.
    own: bool,
    /// The path starts at `exports` or `module.exports`.
    exported: bool,
}

impl Extract for JavaScript {
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step {
        match kind {
            K::Comment => {
                cx.comment(node);
                return Step::Skip;
            }
            K::Decorator => {
                cx.decorator(node);
                decorator(self, cx, node);
            }
            K::ImportStatement => {
                import_statement(cx, node);
                return Step::Skip;
            }
            K::ImportType => import_type(cx, node),
            K::ExportStatement => return export_statement(cx, node),
            K::FunctionDeclaration
            | K::GeneratorFunctionDeclaration
            | K::FunctionSignature
            | K::FunctionExpression
            | K::GeneratorFunction
            | K::ArrowFunction => function(self, cx, node, kind),
            K::MethodDefinition | K::MethodSignature | K::AbstractMethodSignature => {
                method(cx, node, kind);
            }
            K::ClassDeclaration | K::AbstractClassDeclaration | K::Class => class(cx, node, kind),
            K::InterfaceDeclaration => interface(cx, node),
            K::TypeAliasDeclaration => {
                if let Some(name) = cx.field(node, F::Name) {
                    let index = named(cx, SymbolKind::TypeAlias, name, node, meaning::TYPE);
                    cx.set_body(index, cx.field(node, F::Value));
                }
                cx.open_scope(ScopeKind::Block, false);
            }
            K::EnumDeclaration => {
                if let Some(name) = cx.field(node, F::Name) {
                    let what = meaning::TYPE | meaning::VALUE;
                    let index = named(cx, SymbolKind::Enum, name, node, what);
                    let body = cx.field(node, F::Body);
                    cx.set_body(index, body);
                    cx.enter_type(index);
                    enum_members(cx, index, body);
                }
            }
            K::InternalModule | K::Module => namespace(cx, node),
            K::PublicFieldDefinition | K::FieldDefinition | K::PropertySignature => {
                field(cx, node);
            }
            K::VariableDeclarator => variable(self, cx, node),
            K::Pair => {
                if let Some(key) = cx.field(node, F::Key) {
                    let name = property_name(cx, key);
                    cx.push_prefix(name);
                }
            }
            K::AssignmentExpression => assignment(cx, node),
            K::StatementBlock => {
                let of_function = matches!(
                    cx.parent(),
                    K::FunctionDeclaration
                        | K::GeneratorFunctionDeclaration
                        | K::FunctionExpression
                        | K::GeneratorFunction
                        | K::ArrowFunction
                        | K::MethodDefinition
                        | K::InternalModule
                        | K::Module
                        | K::AmbientDeclaration
                );
                if !of_function {
                    cx.open_scope(ScopeKind::Block, false);
                }
            }
            K::SwitchBody | K::ForStatement => cx.open_scope(ScopeKind::Block, false),
            K::ClassStaticBlock => cx.open_scope(ScopeKind::Function, false),
            K::ForInStatement => for_in(cx, node),
            K::CatchClause => {
                cx.open_scope(ScopeKind::Block, false);
                if let Some(pattern) = cx.field(node, F::Parameter) {
                    let scope = cx.frame.scope;
                    declare_pattern(cx, pattern, LocalKind::Catch, scope, None);
                }
            }
            K::RequiredParameter | K::OptionalParameter => {
                // Those of real functions are declared already. This is a
                // function type, where the names mean nothing.
                if let Some(pattern) = cx.field(node, F::Pattern) {
                    cx.handle(pattern);
                }
            }
            // The names of type parameters end with these.
            K::FunctionType | K::ConstructorType | K::CallSignature | K::ConstructSignature => {
                cx.open_scope(ScopeKind::Block, false);
            }
            K::TypeParameter | K::MappedTypeClause => {
                if let Some(name) = cx.field(node, F::Name) {
                    cx.type_parameter(name);
                }
            }
            K::InferType => {
                if let Some(name) = cx.child(node, K::TypeIdentifier) {
                    cx.type_parameter(name);
                }
            }
            K::TypeIdentifier => {
                if !cx.is_handled(node) {
                    cx.type_use(cx.text(node), cx.type_position(), meaning::TYPE);
                }
            }
            K::NestedTypeIdentifier => {
                cx.type_use(cx.text(node), cx.type_position(), meaning::TYPE);
                return Step::Skip;
            }
            K::IndexSignature | K::TypePredicate => {
                if let Some(name) = cx.field(node, F::Name) {
                    cx.handle(name);
                }
            }
            K::CallExpression => call(self, cx, node),
            K::NewExpression => construct(self, cx, node),
            K::JsxOpeningElement | K::JsxSelfClosingElement => element(self, cx, node),
            K::JsxClosingElement | K::JsxNamespaceName => return Step::Skip,
            K::MemberExpression => {
                if !cx.is_handled(node)
                    && let Some((object, member)) = self.member(cx, node)
                {
                    let mode = mode(cx, node);
                    let chain = cx.chain(self, object);
                    cx.access(cx.text(member), Some(chain), mode, node);
                }
            }
            K::SubscriptExpression => subscript(self, cx, node),
            K::Identifier
            | K::ShorthandPropertyIdentifier
            | K::ShorthandPropertyIdentifierPattern => {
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
        if cx.kind(node) != K::MemberExpression {
            return None;
        }
        Some((cx.field(node, F::Object)?, cx.field(node, F::Property)?))
    }

    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
        match cx.kind(node) {
            K::Identifier => Some(Root::Name(cx.text(node))),
            K::This | K::Super => Some(Root::Own(cx.text(node))),
            K::CallExpression => {
                let (source, kind) = required(cx, node)?;
                Some(Root::Module(source, kind))
            }
            _ => None,
        }
    }

    fn peel<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        let mut inner = node;
        for _ in 0..PEEL_LIMIT {
            let is_wrapper = matches!(
                cx.kind(inner),
                K::ParenthesizedExpression | K::NonNullExpression | K::AwaitExpression
            );
            match inner.named_child(0) {
                Some(child) if is_wrapper => inner = child,
                _ => break,
            }
        }
        inner
    }

    /// Scripts that are no modules share their names.
    fn sees_other_files(&self) -> bool {
        true
    }

    fn hint<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
        let node = self.peel(cx, node);
        match cx.kind(node) {
            K::NewExpression => {
                let class = cx.field(node, F::Constructor)?;
                is_path(cx.text(class)).then(|| (TypeOrigin::Constructed, cx.text(class)))
            }
            K::CallExpression => {
                let function = self.peel(cx, cx.field(node, F::Function)?);
                is_path(cx.text(function)).then(|| (TypeOrigin::Returned, cx.text(function)))
            }
            K::AsExpression | K::SatisfiesExpression => {
                type_name(cx.text(node.named_child(1)?)).map(|name| (TypeOrigin::Written, name))
            }
            _ => None,
        }
    }
}

/// Says whether a text is a name or a dotted path of names.
fn is_path(text: &str) -> bool {
    text.len() < 256
        && text.starts_with(|one: char| one.is_alphabetic() || matches!(one, '_' | '$'))
        && text
            .chars()
            .all(|one| one.is_alphanumeric() || matches!(one, '_' | '$' | '.' | '#'))
}

fn written<'t>(cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
    let written = cx.field(node, F::Type)?;
    type_name(cx.text(written)).map(|name| (TypeOrigin::Written, name))
}

/// Name of a property: without quotes, but computed ones as written.
fn property_name<'t>(cx: &mut Context<'t>, node: Node<'t>) -> NameId {
    let text = if cx.kind(node) == K::String {
        cx.unquoted(node)
    } else {
        cx.text(node)
    };
    cx.name(text)
}

/// Adds a declared symbol and makes its name known in the current scope.
fn named<'t>(
    cx: &mut Context<'t>,
    kind: SymbolKind,
    name: Node<'t>,
    node: Node<'t>,
    meaning: u8,
) -> u32 {
    cx.handle(name);
    let text = cx.name(cx.text(name));
    let index = cx.symbol(kind, text, node);
    let scope = cx.frame.scope;
    cx.declare(
        scope,
        text,
        Target::Symbol(index),
        meaning,
        name.start_byte(),
    );
    index
}

// ---- modules --------------------------------------------------------------

fn import_statement<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let type_only = node.child(1).is_some_and(|child| child.kind() == "type");
    let kind = if type_only {
        ImportKind::TypeOnly
    } else {
        ImportKind::Named
    };
    let whole = cx.name("*");
    let source = cx.field(node, F::Source).map(|source| cx.unquoted(source));
    let mut has_clause = false;
    for clause in cx.children(node) {
        match cx.kind(clause) {
            K::ImportRequireClause => {
                has_clause = true;
                let source = cx
                    .field(clause, F::Source)
                    .map_or("", |source| cx.unquoted(source));
                let source = cx.name(source);
                let local = cx.child(clause, K::Identifier).map(|name| cx.text(name));
                let local = local.map(|name| cx.name(name));
                cx.import(ImportKind::Require, source, Some(whole), local, clause);
            }
            K::ImportClause => {
                has_clause = true;
                let source = cx.name(source.unwrap_or(""));
                import_clause(cx, clause, source, kind);
            }
            _ => {}
        }
    }
    if let (false, Some(source)) = (has_clause, source) {
        let source = cx.name(source);
        cx.import(ImportKind::SideEffect, source, None, None, node);
    }
}

/// `import('x').Name` in a type uses only the types of the module.
fn import_type<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(source) = cx.field(node, F::Source) else {
        return;
    };
    let source = cx.name(cx.unquoted(source));
    let qualifier = cx.field(node, F::Qualifier);
    // `A.B` is the member `B` of what the module calls `A`.
    if let Some(qualifier) = qualifier {
        cx.handle(qualifier);
    }
    let mut first = qualifier;
    while let Some(outer) = first.and_then(|one| {
        cx.field(one, F::Module)
            .or_else(|| cx.field(one, F::Object))
    }) {
        cx.handle(outer);
        first = Some(outer);
    }
    let imported = cx.name(first.map_or("*", |first| cx.text(first)));
    cx.import(ImportKind::TypeOnly, source, Some(imported), None, node);
}

fn import_clause<'t>(cx: &mut Context<'t>, clause: Node<'t>, source: NameId, kind: ImportKind) {
    for part in cx.children(clause) {
        match cx.kind(part) {
            K::Identifier => {
                let imported = cx.name("default");
                let local = cx.name(cx.text(part));
                cx.import(kind, source, Some(imported), Some(local), part);
            }
            K::NamespaceImport => {
                let imported = cx.name("*");
                let local = cx.child(part, K::Identifier).map(|name| cx.text(name));
                let local = local.map(|name| cx.name(name));
                cx.import(kind, source, Some(imported), local, part);
            }
            K::NamedImports => {
                for one in cx.children(part) {
                    let Some(name) = cx.field(one, F::Name) else {
                        continue;
                    };
                    let is_type = one.child(0).is_some_and(|child| child.kind() == "type");
                    let kind = if is_type { ImportKind::TypeOnly } else { kind };
                    let imported = cx.name(cx.unquoted(name));
                    let local = cx
                        .field(one, F::Alias)
                        .map_or(imported, |alias| cx.name(cx.text(alias)));
                    cx.import(kind, source, Some(imported), Some(local), one);
                }
            }
            _ => {}
        }
    }
}

fn export_statement<'t>(cx: &mut Context<'t>, node: Node<'t>) -> Step {
    let type_only = node.child(1).is_some_and(|child| child.kind() == "type");
    let source = cx.field(node, F::Source).map(|source| cx.unquoted(source));
    let source = source.map(|source| cx.name(source));
    if let Some(clause) = cx.child(node, K::ExportClause) {
        for one in cx.children(clause) {
            let Some(name) = cx.field(one, F::Name) else {
                continue;
            };
            let is_type = type_only || one.child(0).is_some_and(|child| child.kind() == "type");
            let local = cx.name(cx.unquoted(name));
            let outside = cx
                .field(one, F::Alias)
                .map_or(local, |alias| cx.name(cx.unquoted(alias)));
            cx.export(outside, Some(local), source, is_type, one);
            if source.is_none() {
                cx.listed.insert(local);
            }
        }
        return Step::Skip;
    }
    if source.is_some() {
        let whole = cx.name("*");
        let alias = cx
            .child(node, K::NamespaceExport)
            .and_then(|one| one.named_child(0));
        let outside = alias.map_or(whole, |alias| cx.name(cx.unquoted(alias)));
        cx.export(outside, Some(whole), source, type_only, node);
        return Step::Skip;
    }
    cx.frame.exported = true;
    let declaration = cx.field(node, F::Declaration);
    let value = declaration.or_else(|| cx.field(node, F::Value));
    // `export = x` keeps its value outside of any field.
    let target =
        value.or_else(|| node.named_child(node.named_child_count().saturating_sub(1) as u32));
    let Some(target) = target else {
        return Step::Descend;
    };
    let words = cx.slice(node.start_byte(), target.start_byte());
    let words = words
        .rsplit_once("export")
        .map_or(words, |(_, words)| words);
    let outside = if words.contains("default") {
        "default"
    } else if words.trim_end().ends_with('=') {
        "="
    } else {
        return Step::Descend;
    };
    let outside = cx.name(outside);
    let local = match cx.kind(target) {
        K::Identifier => Some(cx.name(cx.text(target))),
        K::FunctionExpression
        | K::GeneratorFunction
        | K::ArrowFunction
        | K::Class
        | K::FunctionDeclaration
        | K::GeneratorFunctionDeclaration
        | K::ClassDeclaration
        | K::AbstractClassDeclaration
        | K::InterfaceDeclaration => Some(
            cx.field(target, F::Name)
                .map_or(outside, |name| cx.name(cx.text(name))),
        ),
        _ => None,
    };
    if let Some(local) = local {
        cx.listed.insert(local);
    } else {
        // Functions in the object get the path `default.name`.
        cx.push_prefix(outside);
    }
    cx.export(outside, local, None, false, node);
    Step::Descend
}

// ---- declarations ---------------------------------------------------------

fn function<'t>(language: &JavaScript, cx: &mut Context<'t>, node: Node<'t>, kind: K) {
    let own_name = cx.field(node, F::Name);
    let is_declared = matches!(
        kind,
        K::FunctionDeclaration | K::GeneratorFunctionDeclaration | K::FunctionSignature
    );
    let mut declared_as = None;
    let index = if let (true, Some(name)) = (is_declared, own_name) {
        cx.handle(name);
        let text = cx.name(cx.text(name));
        declared_as = Some((cx.frame.scope, text, name.start_byte()));
        cx.symbol(SymbolKind::Function, text, node)
    } else {
        match named_by(cx, node) {
            Some(NamedBy::Path(kind)) => {
                let index = cx.symbol_at_prefix(kind, node);
                if kind == SymbolKind::Function {
                    cx.set_in_object(index);
                }
                index
            }
            Some(NamedBy::Variable(name, scope)) => {
                let text = cx.name(cx.text(name));
                declared_as = Some((scope, text, name.start_byte()));
                cx.symbol_at_prefix(SymbolKind::Function, node)
            }
            Some(NamedBy::Default) => {
                let text = own_name.map_or("default", |name| cx.text(name));
                let text = cx.name(text);
                cx.symbol(SymbolKind::Function, text, node)
            }
            None => cx.anonymous(SymbolKind::Function, node),
        }
    };
    let body = cx.field(node, F::Body);
    cx.set_body(index, body);
    cx.set_return_type(index, cx.field(node, F::ReturnType));
    let params = parameters(cx, node, index);
    let index = if is_declared {
        cx.join_signature(index, body.is_some(), NONE)
    } else {
        index
    };
    if let Some((scope, name, position)) = declared_as {
        let what = meaning::VALUE | meaning::CALL;
        cx.declare(scope, name, Target::Symbol(index), what, position);
    }
    let this = if kind == K::ArrowFunction {
        cx.frame.this
    } else {
        NONE
    };
    cx.enter_function(index);
    cx.frame.this = this;
    if let (false, Some(name)) = (is_declared, own_name) {
        cx.handle(name);
        let text = cx.name(cx.text(name));
        let scope = cx.frame.scope;
        let what = meaning::VALUE | meaning::CALL;
        cx.declare(scope, text, Target::Symbol(index), what, name.start_byte());
    }
    declare_parameters(language, cx, &params);
}

enum NamedBy<'t> {
    /// The property path names it.
    Path(SymbolKind),
    /// A variable names it, in this scope.
    Variable(Node<'t>, u32),
    Default,
}

/// Finds what gives a function or class expression its name.
fn named_by<'t>(cx: &mut Context<'t>, node: Node<'t>) -> Option<NamedBy<'t>> {
    let (at, level) = cx.level_above(WRAPPERS)?;
    let value = cx.below(at, node);
    let is_value = |cx: &Context<'t>, field| {
        cx.field(level.node, field)
            .is_some_and(|one| one.start_byte() == value.start_byte())
    };
    match level.kind {
        K::VariableDeclarator if is_value(cx, F::Value) => {
            let name = cx.field(level.node, F::Name)?;
            if cx.kind(name) != K::Identifier {
                return None;
            }
            Some(NamedBy::Variable(name, variable_scope(cx, at)))
        }
        K::Pair if is_value(cx, F::Value) => Some(NamedBy::Path(SymbolKind::Function)),
        K::PublicFieldDefinition | K::FieldDefinition if is_value(cx, F::Value) => {
            Some(NamedBy::Path(SymbolKind::Method))
        }
        K::AssignmentExpression if is_value(cx, F::Right) => {
            let left = cx.field(level.node, F::Left)?;
            let target = assigned(cx, left)?;
            let of_type = target.own || cx.text(left).contains(".prototype.");
            let kind = if of_type {
                SymbolKind::Method
            } else {
                SymbolKind::Function
            };
            Some(NamedBy::Path(kind))
        }
        K::ExportStatement => Some(NamedBy::Default),
        _ => None,
    }
}

/// Scope of the names in a declaration: `var` belongs to the function.
fn variable_scope(cx: &Context<'_>, declarator: usize) -> u32 {
    let declaration = declarator.checked_sub(1).and_then(|at| cx.path.get(at));
    if declaration.is_some_and(|level| level.kind == K::VariableDeclaration) {
        cx.function_scope()
    } else {
        cx.frame.scope
    }
}

/// A parameter: its pattern and the node that holds its type.
type Parameter<'t> = (Node<'t>, Node<'t>);

/// Lists the parameters of a function on its symbol.
fn parameters<'t>(cx: &mut Context<'t>, node: Node<'t>, index: u32) -> Vec<Parameter<'t>> {
    let mut found = Vec::new();
    if let Some(single) = cx.field(node, F::Parameter) {
        found.push((single, single));
    }
    if let Some(list) = cx.field(node, F::Parameters) {
        for one in cx.children(list) {
            match cx.kind(one) {
                K::Comment | K::Decorator => {}
                K::RequiredParameter | K::OptionalParameter => {
                    if let Some(pattern) = cx.field(one, F::Pattern) {
                        found.push((pattern, one));
                    }
                }
                _ => found.push((one, one)),
            }
        }
    }
    for (pattern, holder) in &found {
        let name = if cx.kind(*pattern) == K::AssignmentPattern {
            cx.field(*pattern, F::Left).unwrap_or(*pattern)
        } else {
            *pattern
        };
        let written = cx.field(*holder, F::Type);
        cx.param(index, name, written);
    }
    found
}

fn declare_parameters<'t>(
    language: &JavaScript,
    cx: &mut Context<'t>,
    parameters: &[Parameter<'t>],
) {
    let scope = cx.frame.scope;
    for (pattern, holder) in parameters {
        let default = cx
            .field(*holder, F::Value)
            .and_then(|value| language.hint(cx, value));
        let hint = written(cx, *holder).or(default);
        declare_pattern(cx, *pattern, LocalKind::Parameter, scope, hint);
    }
}

/// One name in a pattern, with the property it is taken from.
struct Bound<'t> {
    name: Node<'t>,
    key: Option<&'t str>,
}

/// Lists the names a pattern declares, in source order.
fn bound_names<'t>(cx: &Context<'t>, pattern: Node<'t>) -> Vec<Bound<'t>> {
    let mut names = Vec::new();
    let mut open = vec![(pattern, None, 0_u8)];
    while let Some((node, key, depth)) = open.pop() {
        match cx.kind(node) {
            K::Identifier => names.push(Bound { name: node, key }),
            K::ShorthandPropertyIdentifierPattern => {
                let key = (depth == 1).then(|| cx.text(node));
                names.push(Bound { name: node, key });
            }
            K::PairPattern => {
                let key = cx
                    .field(node, F::Key)
                    .filter(|_| depth == 1)
                    .map(|key| cx.text(key));
                open.extend(cx.field(node, F::Value).map(|value| (value, key, depth)));
            }
            K::AssignmentPattern | K::ObjectAssignmentPattern => {
                open.extend(cx.field(node, F::Left).map(|left| (left, key, depth)));
            }
            K::ObjectPattern | K::ArrayPattern | K::RestPattern => {
                let depth = depth.saturating_add(1);
                open.extend(
                    cx.children(node)
                        .into_iter()
                        .rev()
                        .map(|one| (one, None, depth)),
                );
            }
            _ => {}
        }
    }
    names
}

/// Lists the properties that a pattern takes out of a value, and whether they
/// are those of the value itself and not of something in it.
fn taken_keys<'t>(cx: &Context<'t>, pattern: Node<'t>) -> Vec<(Node<'t>, bool)> {
    let mut keys = Vec::new();
    let mut open = vec![(pattern, 0_u8)];
    while let Some((node, depth)) = open.pop() {
        match cx.kind(node) {
            K::ShorthandPropertyIdentifierPattern => keys.push((node, depth == 1)),
            K::PairPattern => {
                keys.extend(cx.field(node, F::Key).map(|key| (key, depth == 1)));
                open.extend(cx.field(node, F::Value).map(|value| (value, depth)));
            }
            K::AssignmentPattern | K::ObjectAssignmentPattern => {
                open.extend(cx.field(node, F::Left).map(|left| (left, depth)));
            }
            K::ObjectPattern | K::ArrayPattern | K::RestPattern => {
                let depth = depth.saturating_add(1);
                open.extend(cx.children(node).into_iter().rev().map(|one| (one, depth)));
            }
            _ => {}
        }
    }
    keys
}

/// Records that a pattern reads a property. A computed key has no name.
/// `at` holds the key and, if there is one, the value in front.
fn take<'t>(cx: &mut Context<'t>, key: Node<'t>, chain: Chain, at: Node<'t>) {
    let name = match cx.kind(key) {
        K::String => cx.unquoted(key),
        _ => cx.text(key),
    };
    if is_path(name) {
        cx.access(name, Some(chain), AccessMode::Read, at);
    }
}

fn declare_pattern<'t>(
    cx: &mut Context<'t>,
    pattern: Node<'t>,
    kind: LocalKind,
    scope: u32,
    hint: Option<Hint<'t>>,
) {
    let is_name = cx.kind(pattern) == K::Identifier;
    for (key, is_outer) in taken_keys(cx, pattern) {
        let chain = cx.typed_chain(hint.filter(|_| is_outer));
        take(cx, key, chain, key);
    }
    for bound in bound_names(cx, pattern) {
        cx.declare_local(scope, bound.name, kind, hint.filter(|_| is_name));
    }
}

fn method<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: K) {
    let in_type = matches!(cx.parent(), K::ClassBody | K::InterfaceBody);
    if kind != K::MethodDefinition && !in_type {
        return;
    }
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    let name = property_name(cx, name_node);
    let symbol_kind = match cx.text(name_node) {
        "constructor" if in_type => SymbolKind::Constructor,
        _ if in_type => SymbolKind::Method,
        _ => SymbolKind::Function,
    };
    let index = cx.symbol(symbol_kind, name, node);
    if !in_type {
        cx.set_in_object(index);
    }
    let body = cx.field(node, F::Body);
    cx.set_body(index, body);
    cx.set_return_type(index, cx.field(node, F::ReturnType));
    if is_private(cx, node, name_node) {
        cx.set_private(index);
    }
    let params = parameters(cx, node, index);
    // `get x` and `set x` are two; signatures of one method are one.
    let index = if in_type {
        cx.join_signature(index, body.is_some(), NONE)
    } else {
        index
    };
    if symbol_kind == SymbolKind::Constructor {
        parameter_properties(cx, &params);
    }
    let this = cx.frame.this;
    cx.enter_function(index);
    cx.frame.this = if in_type { this } else { NONE };
    declare_parameters(&JavaScript, cx, &params);
}

/// `constructor(private readonly store: Store)` declares a property too.
fn parameter_properties<'t>(cx: &mut Context<'t>, parameters: &[Parameter<'t>]) {
    for (pattern, holder) in parameters {
        let access = cx.child(*holder, K::AccessibilityModifier);
        let words = cx.slice(holder.start_byte(), pattern.start_byte());
        if access.is_none() && !words.contains("readonly") {
            continue;
        }
        let name = cx.name(cx.text(*pattern));
        let index = cx.symbol(SymbolKind::Property, name, *holder);
        cx.set_value_type(index, written(cx, *holder));
        if access.is_some_and(|access| cx.text(access) == "private") {
            cx.set_private(index);
        }
    }
}

fn is_private<'t>(cx: &Context<'t>, node: Node<'t>, name: Node<'t>) -> bool {
    cx.text(name).starts_with('#')
        || cx
            .child(node, K::AccessibilityModifier)
            .is_some_and(|access| cx.text(access) == "private")
}

fn class<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: K) {
    let own_name = cx.field(node, F::Name);
    let what = meaning::VALUE | meaning::TYPE | meaning::CALL;
    let index = if let (true, Some(name)) = (kind != K::Class, own_name) {
        named(cx, SymbolKind::Class, name, node, what)
    } else {
        match named_by(cx, node) {
            Some(NamedBy::Path(_)) => {
                let index = cx.symbol_at_prefix(SymbolKind::Class, node);
                cx.set_in_object(index);
                index
            }
            Some(NamedBy::Variable(name, scope)) => {
                let text = cx.name(cx.text(name));
                let index = cx.symbol_at_prefix(SymbolKind::Class, node);
                cx.declare(scope, text, Target::Symbol(index), what, name.start_byte());
                index
            }
            Some(NamedBy::Default) => {
                let text = own_name.map_or("default", |name| cx.text(name));
                let text = cx.name(text);
                cx.symbol(SymbolKind::Class, text, node)
            }
            None => cx.anonymous(SymbolKind::Class, node),
        }
    };
    cx.set_body(index, cx.field(node, F::Body));
    if let Some(heritage) = cx.child(node, K::ClassHeritage) {
        for clause in cx.children(heritage) {
            match cx.kind(clause) {
                K::ExtendsClause => {
                    if let Some(parent) = cx.field(clause, F::Value) {
                        parent_type(cx, index, parent, HeritageKind::Extends);
                    }
                }
                K::ImplementsClause => {
                    for parent in cx.children(clause) {
                        parent_type(cx, index, parent, HeritageKind::Implements);
                    }
                }
                _ => parent_type(cx, index, clause, HeritageKind::Extends),
            }
        }
    }
    cx.enter_type(index);
    if let (K::Class, Some(name)) = (kind, own_name) {
        cx.handle(name);
        let text = cx.name(cx.text(name));
        let scope = cx.frame.scope;
        cx.declare(scope, text, Target::Symbol(index), what, name.start_byte());
    }
}

fn parent_type<'t>(cx: &mut Context<'t>, index: u32, node: Node<'t>, kind: HeritageKind) {
    let named = match cx.kind(node) {
        K::GenericType => cx.field(node, F::Name).unwrap_or(node),
        _ => node,
    };
    let text = cx.text(named);
    if !is_path(text) {
        return;
    }
    cx.handle(named);
    let mut first = named;
    while let Some(object) = cx
        .field(first, F::Object)
        .or_else(|| cx.field(first, F::Module))
    {
        first = object;
        cx.handle(first);
    }
    let Some(child) = cx.symbol_mut(index).map(|symbol| symbol.name) else {
        return;
    };
    cx.heritage(child, index, text, kind, named);
}

fn interface<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name) = cx.field(node, F::Name) else {
        return;
    };
    let index = named(cx, SymbolKind::Interface, name, node, meaning::TYPE);
    cx.set_body(index, cx.field(node, F::Body));
    if let Some(clause) = cx.child(node, K::ExtendsTypeClause) {
        for parent in cx.children(clause) {
            parent_type(cx, index, parent, HeritageKind::Extends);
        }
    }
    cx.enter_type(index);
}

/// `namespace A.B` is `B` inside of `A`. A second block of one name adds to the
/// first.
fn namespace<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name) = cx.field(node, F::Name) else {
        return;
    };
    let body = cx.field(node, F::Body);
    if cx.kind(name) == K::String {
        let text = property_name(cx, name);
        let index = cx.symbol(SymbolKind::Module, text, node);
        cx.set_body(index, body);
        cx.enter_space(index, false);
        cx.frame.exported = false;
        return;
    }
    cx.handle(name);
    let mut first = name;
    while let Some(object) = cx.field(first, F::Object) {
        first = object;
        cx.handle(first);
    }
    for step in cx.text(name).split('.') {
        let text = cx.name(step.trim());
        let known = cx.known_space(text, SymbolKind::Namespace);
        if let Some(index) = known {
            cx.enter_again(index);
        } else {
            let index = cx.symbol(SymbolKind::Namespace, text, node);
            cx.set_body(index, body);
            let scope = cx.frame.scope;
            let target = Target::Symbol(index);
            let what = meaning::VALUE | meaning::TYPE;
            cx.declare(scope, text, target, what, name.start_byte());
            cx.enter_space(index, false);
        }
        // What stands inside of a dotted name is visible outside.
        cx.frame.exported = true;
    }
    cx.frame.exported = false;
}

fn field<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    if !matches!(cx.parent(), K::ClassBody | K::InterfaceBody) {
        return;
    }
    let name_node = cx
        .field(node, F::Name)
        .or_else(|| cx.field(node, F::Property));
    let Some(name_node) = name_node else { return };
    let name = property_name(cx, name_node);
    let value = cx.field(node, F::Value);
    if !value.is_some_and(|value| is_function_or_class(cx, value)) {
        let index = cx.symbol(SymbolKind::Property, name, node);
        let hint = written(cx, node).or_else(|| value.and_then(|value| JavaScript.hint(cx, value)));
        cx.set_value_type(index, hint);
        if is_private(cx, node, name_node) {
            cx.set_private(index);
        }
    }
    cx.push_prefix(name);
}

fn unwrapped<'t>(cx: &Context<'t>, value: Node<'t>) -> Node<'t> {
    let mut inner = value;
    for _ in 0..PEEL_LIMIT {
        match inner.named_child(0) {
            Some(child) if WRAPPERS.contains(&cx.kind(inner)) => inner = child,
            _ => break,
        }
    }
    inner
}

fn is_function_or_class<'t>(cx: &Context<'t>, value: Node<'t>) -> bool {
    matches!(
        cx.kind(unwrapped(cx, value)),
        K::ArrowFunction | K::FunctionExpression | K::GeneratorFunction | K::Class
    )
}

fn variable<'t>(language: &JavaScript, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name) = cx.field(node, F::Name) else {
        return;
    };
    let value = cx.field(node, F::Value);
    let declarator = cx.path.len();
    let scope = variable_scope(cx, declarator);
    let is_name = cx.kind(name) == K::Identifier;
    let names = bound_names(cx, name);
    for bound in &names {
        cx.handle(bound.name);
    }
    if let Some((module, kind)) = value.and_then(|value| required(cx, unwrapped(cx, value))) {
        let source = cx.name(module);
        for bound in names {
            let imported = cx.name(if is_name {
                "*"
            } else {
                bound.key.unwrap_or("*")
            });
            let local = cx.name(cx.text(bound.name));
            cx.import(kind, source, Some(imported), Some(local), node);
        }
        return;
    }
    if value.is_some_and(|value| is_name && is_function_or_class(cx, value)) {
        // The function or class itself becomes the symbol.
        let text = cx.name(cx.text(name));
        cx.push_prefix(text);
        return;
    }
    let hint = written(cx, node).or_else(|| value.and_then(|value| language.hint(cx, value)));
    for (key, is_outer) in taken_keys(cx, name) {
        // `const { a } = b` reads `b.a`. A written type says more than that.
        let chain = match value.filter(|_| is_outer && cx.field(node, F::Type).is_none()) {
            Some(value) => cx.chain(language, value),
            None => cx.typed_chain(hint.filter(|_| is_outer)),
        };
        take(cx, key, chain, node);
    }
    let hint = hint.filter(|_| is_name);
    let is_top = cx.is_top();
    let statement = cx.path.last().map_or("", |level| cx.text(level.node));
    // What `using` declares is not assigned again either.
    let is_using = cx.parent() == K::UsingDeclaration;
    let kind = if is_using || statement.starts_with("const") {
        SymbolKind::Constant
    } else {
        SymbolKind::Variable
    };
    for bound in names {
        let text = cx.name(cx.text(bound.name));
        if is_top {
            let index = cx.symbol(kind, text, node);
            cx.set_value_type(index, hint);
            cx.set_body(index, value);
            let what = meaning::VALUE | meaning::CALL;
            let target = Target::Symbol(index);
            cx.declare_typed(scope, text, target, what, bound.name.start_byte(), hint);
        } else {
            cx.declare_local(scope, bound.name, LocalKind::Variable, hint);
        }
    }
    if is_name {
        let text = cx.name(cx.text(name));
        cx.push_prefix(text);
    }
}

/// Module that a `require` or `import()` call names by a fixed text.
fn required<'t>(cx: &Context<'t>, call: Node<'t>) -> Option<(&'t str, ImportKind)> {
    if cx.kind(call) != K::CallExpression {
        return None;
    }
    let function = cx.field(call, F::Function)?;
    let kind = match (cx.kind(function), cx.text(function)) {
        (K::Identifier, "require") => ImportKind::Require,
        (K::Import, _) => ImportKind::Dynamic,
        _ => return None,
    };
    let first = cx.field(call, F::Arguments)?.named_child(0)?;
    let is_fixed = match cx.kind(first) {
        K::String => true,
        K::TemplateString => !cx.text(first).contains("${"),
        _ => false,
    };
    is_fixed.then(|| (cx.unquoted(first), kind))
}

fn for_in<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let word = cx.field(node, F::Kind).map(|kind| cx.text(kind));
    let outside = cx.function_scope();
    cx.open_scope(ScopeKind::Block, false);
    if let (Some(word), Some(pattern)) = (word, cx.field(node, F::Left)) {
        let scope = if word == "var" {
            outside
        } else {
            cx.frame.scope
        };
        declare_pattern(cx, pattern, LocalKind::Variable, scope, None);
    }
}

/// Reads `a.b.c` on the left of an assignment as a property path.
fn assigned<'t>(cx: &mut Context<'t>, left: Node<'t>) -> Option<Assigned> {
    if cx.kind(left) != K::MemberExpression {
        return None;
    }
    let text = cx.text(left);
    let (own, rest) = match text.strip_prefix("this.") {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    if !is_path(rest) {
        return None;
    }
    let exported = rest
        .strip_prefix("module.exports")
        .or_else(|| rest.strip_prefix("exports"));
    let exported = exported.filter(|rest| rest.is_empty() || rest.starts_with('.'));
    let (exported, rest) = match exported {
        Some("") => (true, "default"),
        Some(rest) => (true, &rest[1..]),
        None => (false, rest),
    };
    let steps = rest
        .split('.')
        .filter(|step| *step != "prototype" && !step.is_empty());
    let path: Vec<NameId> = steps.map(|step| cx.name(step)).collect();
    (!path.is_empty()).then_some(Assigned {
        path,
        own,
        exported,
    })
}

fn assignment<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let (Some(left), Some(right)) = (cx.field(node, F::Left), cx.field(node, F::Right)) else {
        return;
    };
    let Some(target) = assigned(cx, left) else {
        return;
    };
    let value = unwrapped(cx, right);
    let is_code = is_function_or_class(cx, value);
    if target.exported && cx.frame.caller == NONE {
        let module = required(cx, value).map(|(module, _)| cx.name(module));
        let local = match cx.kind(value) {
            K::Identifier => Some(cx.name(cx.text(value))),
            _ if is_code => target.path.last().copied(),
            _ if module.is_some() => Some(cx.name("*")),
            _ => None,
        };
        if let Some(name) = target.path.last().copied() {
            cx.export(name, local, module, false, node);
        }
        cx.listed.extend(local);
        cx.frame.exported = true;
        if cx.kind(value) == K::Object {
            exported_object(cx, value);
        }
    }
    if target.own && is_code && cx.frame.this != NONE {
        let this = cx.frame.this;
        cx.own(this);
    }
    for step in target.path {
        cx.push_prefix(step);
    }
}

/// `module.exports = { a, b: c }` gives each property to others.
fn exported_object<'t>(cx: &mut Context<'t>, object: Node<'t>) {
    for one in cx.children(object) {
        let (name, local) = match cx.kind(one) {
            K::ShorthandPropertyIdentifier => {
                let name = cx.name(cx.text(one));
                (name, Some(name))
            }
            K::Pair => {
                let (Some(key), Some(value)) = (cx.field(one, F::Key), cx.field(one, F::Value))
                else {
                    continue;
                };
                let local = (cx.kind(value) == K::Identifier).then(|| cx.text(value));
                let local = local.map(|name| cx.name(name));
                (property_name(cx, key), local)
            }
            _ => continue,
        };
        cx.listed.extend(local);
        cx.export(name, local, None, false, one);
    }
}

// ---- references -----------------------------------------------------------

/// Says whether the current node is read or written, by what stands above.
fn mode<'t>(cx: &Context<'t>, node: Node<'t>) -> AccessMode {
    match cx.parent() {
        K::AssignmentExpression if cx.is_field_of_parent(node, F::Left) => AccessMode::Write,
        K::AugmentedAssignmentExpression if cx.is_field_of_parent(node, F::Left) => {
            AccessMode::ReadWrite
        }
        K::UpdateExpression => AccessMode::ReadWrite,
        K::UnaryExpression
            if cx
                .path
                .last()
                .is_some_and(|level| cx.text(level.node).starts_with("delete")) =>
        {
            AccessMode::Write
        }
        _ if is_written_by_pattern(cx, node) => AccessMode::Write,
        _ => AccessMode::Read,
    }
}

/// Says whether `[a, { b: c }] = d` or `for (a of b)` writes the current node.
fn is_written_by_pattern<'t>(cx: &Context<'t>, node: Node<'t>) -> bool {
    let (start, end) = (node.start_byte(), node.end_byte());
    for level in cx.path.iter().rev().take(PEEL_LIMIT) {
        let is_in = |field| {
            cx.field(level.node, field)
                .is_some_and(|one| one.start_byte() <= start && end <= one.end_byte())
        };
        let goes_on = match level.kind {
            K::ArrayPattern | K::ObjectPattern | K::RestPattern => true,
            K::PairPattern => is_in(F::Value),
            K::AssignmentPattern | K::ObjectAssignmentPattern => is_in(F::Left),
            K::AssignmentExpression | K::ForInStatement => return is_in(F::Left),
            _ => false,
        };
        if !goes_on {
            return false;
        }
    }
    false
}

/// `@name` and `@name(...)`. The second is a call too, and is read as one.
fn decorator<'t>(language: &JavaScript, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(value) = node.named_child(0) else {
        return;
    };
    let value = language.peel(cx, value);
    let is_call = cx.kind(value) == K::CallExpression;
    let name = if is_call {
        cx.field(value, F::Function)
    } else {
        Some(value)
    };
    let Some(name) = name.filter(|name| is_path(cx.text(*name))) else {
        return;
    };
    cx.decorator_use(cx.text(name));
    if !is_call {
        let mut first = name;
        while let Some(object) = cx.field(first, F::Object) {
            first = object;
            cx.handle(first);
        }
    }
}

/// Adds the members of an enum. They know each other by name.
fn enum_members<'t>(cx: &mut Context<'t>, index: u32, body: Option<Node<'t>>) {
    let saved = cx.frame;
    cx.own_members(index);
    for member in body.map(|body| cx.children(body)).unwrap_or_default() {
        let name_node = match cx.kind(member) {
            K::Comment => {
                cx.comment(member);
                continue;
            }
            K::EnumAssignment => cx.field(member, F::Name),
            K::PropertyIdentifier | K::String => Some(member),
            _ => None,
        };
        let Some(name_node) = name_node else { continue };
        let name = property_name(cx, name_node);
        let constant = cx.symbol(SymbolKind::Constant, name, member);
        cx.set_body(constant, cx.field(member, F::Value));
        let scope = cx.frame.scope;
        let target = Target::Symbol(constant);
        cx.declare(scope, name, target, meaning::VALUE, name_node.start_byte());
    }
    cx.restore(saved);
}

/// Number of arguments. `None` when a spread hides it.
fn count<'t>(cx: &Context<'t>, arguments: Option<Node<'t>>) -> Option<u16> {
    let Some(arguments) = arguments else {
        return Some(0);
    };
    if cx.kind(arguments) == K::TemplateString {
        return None;
    }
    let mut count = 0_u16;
    for one in cx.children(arguments) {
        match cx.kind(one) {
            K::Comment => {}
            K::SpreadElement => return None,
            _ => count = count.saturating_add(1),
        }
    }
    Some(count)
}

fn call<'t>(language: &JavaScript, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(function) = cx.field(node, F::Function) else {
        return;
    };
    if let Some((module, kind)) = required(cx, node) {
        cx.handle(function);
        // With a name in front, the declaration has read it already, and with
        // one behind it the chain.
        let has_name = cx.is_handled(node)
            || cx
                .level_above(WRAPPERS)
                .is_some_and(|(_, level)| level.kind == K::VariableDeclarator);
        if !has_name {
            let source = cx.name(module);
            let whole = cx.name("*");
            cx.import(kind, source, Some(whole), None, node);
        }
        return;
    }
    unknown_module(cx, node, function);
    let arguments = count(cx, cx.field(node, F::Arguments));
    let mut callee = language.peel(cx, function);
    if cx.kind(callee) == K::InstantiationExpression {
        callee = cx
            .field(callee, F::Function)
            .or_else(|| callee.named_child(0))
            .unwrap_or(callee);
    }
    callee_call(language, cx, node, callee, CallForm::Free, arguments);
}

/// Notes `import(path)` and `require(path)` when what is taken from the module has
/// no name here. A name that is taken from it stays an open reference.
fn unknown_module<'t>(cx: &mut Context<'t>, node: Node<'t>, function: Node<'t>) {
    let is_import = cx.kind(function) == K::Import;
    if !is_import && cx.text(function) != "require" {
        return;
    }
    let Some(path) = cx
        .field(node, F::Arguments)
        .and_then(|list| list.named_child(0))
    else {
        return;
    };
    let has_names = match cx.level_above(WRAPPERS) {
        // It is only run.
        None => true,
        Some((_, level)) if level.kind == K::ExpressionStatement => true,
        Some((_, level)) => match level.kind {
            K::MemberExpression => !cx.text(level.node).ends_with(".then"),
            K::VariableDeclarator => cx.field(level.node, F::Name).is_some_and(|name| {
                // The binder follows a single name.
                cx.kind(name) == K::Identifier || cx.child(name, K::RestPattern).is_none()
            }),
            _ => false,
        },
    };
    if has_names {
        return;
    }
    // The part in front of the first thing that is not fixed.
    let text = cx.text(path);
    let fixed = text.strip_prefix('`').map(|text| text.split("${").next());
    let fixed = fixed.or_else(|| {
        let quote = text
            .chars()
            .next()
            .filter(|one| matches!(one, '"' | '\''))?;
        Some(text[1..].split(quote).next())
    });
    let fixed = fixed
        .flatten()
        .filter(|text| text.starts_with("./") || text.starts_with("../"));
    cx.dynamic_module(fixed, node);
}

/// Records a call of what stands at `callee`.
fn callee_call<'t>(
    language: &JavaScript,
    cx: &mut Context<'t>,
    node: Node<'t>,
    callee: Node<'t>,
    form: CallForm,
    arguments: Option<u16>,
) {
    let member = if form == CallForm::Free {
        CallForm::Member
    } else {
        form
    };
    match cx.kind(callee) {
        K::Identifier => {
            cx.handle(callee);
            cx.call(cx.text(callee), form, None, arguments, node);
        }
        K::Super => {
            let chain = cx.chain(language, callee);
            cx.call(
                "constructor",
                CallForm::Member,
                Some(chain),
                arguments,
                node,
            );
        }
        K::MemberExpression => {
            let Some((object, name)) = language.member(cx, callee) else {
                return;
            };
            cx.handle(callee);
            let chain = cx.chain(language, object);
            cx.call(cx.text(name), member, Some(chain), arguments, node);
        }
        K::SubscriptExpression => {
            let index = cx
                .field(callee, F::Index)
                .filter(|index| cx.kind(*index) == K::String);
            let (Some(index), Some(object)) = (index, cx.field(callee, F::Object)) else {
                cx.facts.dynamic_calls += 1;
                return;
            };
            cx.handle(callee);
            let chain = cx.chain(language, object);
            cx.call(cx.unquoted(index), member, Some(chain), arguments, node);
        }
        _ => cx.facts.dynamic_calls += 1,
    }
}

fn construct<'t>(language: &JavaScript, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(class) = cx.field(node, F::Constructor) else {
        return;
    };
    let arguments = count(cx, cx.field(node, F::Arguments));
    let class = language.peel(cx, class);
    callee_call(language, cx, node, class, CallForm::Constructor, arguments);
}

/// `<Name/>` calls the component `Name`. Small letters are HTML.
fn element<'t>(language: &JavaScript, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name) = cx.field(node, F::Name) else {
        return;
    };
    match cx.kind(name) {
        K::Identifier if !cx.text(name).starts_with(char::is_uppercase) => cx.handle(name),
        K::Identifier | K::MemberExpression => {
            callee_call(language, cx, node, name, CallForm::Free, None);
        }
        _ => {}
    }
}

fn subscript<'t>(language: &JavaScript, cx: &mut Context<'t>, node: Node<'t>) {
    if cx.is_handled(node) {
        return;
    }
    let (Some(object), Some(index)) = (cx.field(node, F::Object), cx.field(node, F::Index)) else {
        return;
    };
    match cx.kind(index) {
        K::String => {
            let mode = mode(cx, node);
            let chain = cx.chain(language, object);
            cx.access(cx.unquoted(index), Some(chain), mode, node);
        }
        K::Number => {}
        _ => {
            cx.facts.dynamic_accesses += 1;
            let chain = cx.chain(language, object);
            cx.dynamic_member(chain, node);
        }
    }
}
