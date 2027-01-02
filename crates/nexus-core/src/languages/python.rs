//! Python.

use tree_sitter::Node;

use crate::context::{
    Context, Extract, Hint, NONE, PEEL_LIMIT, Root, ScopeKind, Step, Target, meaning,
};
use crate::facts::{
    AccessMode, CallForm, HeritageKind, ImportKind, LocalKind, SymbolKind, TypeOrigin, TypeUseKind,
};
use crate::grammar::{F, K};
use crate::text::{bracket_type_name, first_sentence};

/// The reader.
pub(crate) struct Python;

impl Extract for Python {
    fn enter<'t>(&self, cx: &mut Context<'t>, node: Node<'t>, kind: K) -> Step {
        match kind {
            K::Comment => {
                cx.comment(node);
                return Step::Skip;
            }
            K::ImportStatement => {
                import(cx, node);
                return Step::Skip;
            }
            K::ImportFromStatement => {
                import_from(cx, node);
                return Step::Skip;
            }
            K::FutureImportStatement => return Step::Skip,
            K::Type => {
                written_type(cx, node, TypeUseKind::Annotation);
                return Step::Skip;
            }
            K::TypeParameter => {
                // Only definitions are left here: `class A[T: B]`.
                type_parameters(cx, node);
                return Step::Skip;
            }
            K::TypeAliasStatement => {
                type_alias(cx, node);
                return Step::Skip;
            }
            K::Decorator => decorator(cx, node),
            K::FunctionDefinition => function(self, cx, node),
            K::ClassDefinition => class(cx, node),
            K::Lambda => lambda(self, cx, node),
            K::Assignment => assignment(self, cx, node),
            K::GlobalStatement | K::NonlocalStatement => {
                let scope = cx.function_scope();
                for name in cx.children(node) {
                    let name = cx.name(cx.text(name));
                    cx.declared_outside.insert((scope, name));
                }
                return Step::Skip;
            }
            K::ForStatement => {
                if let Some(left) = cx.field(node, F::Left) {
                    bind_names(cx, left, LocalKind::Variable, None);
                }
            }
            K::ListComprehension
            | K::SetComprehension
            | K::DictionaryComprehension
            | K::GeneratorExpression => comprehension(cx, node),
            K::AsPattern => {
                if let Some(target) = cx.field(node, F::Alias) {
                    let is_error = cx.parent() == K::ExceptClause;
                    let kind = if is_error {
                        LocalKind::Catch
                    } else {
                        LocalKind::Variable
                    };
                    let hint = node.named_child(0).and_then(|value| self.hint(cx, value));
                    bind_names(cx, target, kind, hint);
                }
            }
            K::NamedExpression => {
                if let Some(name) = cx.field(node, F::Name) {
                    let hint = cx
                        .field(node, F::Value)
                        .and_then(|value| self.hint(cx, value));
                    bind_names(cx, name, LocalKind::Variable, hint);
                }
            }
            K::CasePattern => {
                if let Some(name) = cx.child(node, K::DottedName)
                    && name.named_child_count() == 1
                    && let Some(name) = name.named_child(0)
                {
                    bind_names(cx, name, LocalKind::Variable, None);
                }
            }
            K::KeywordArgument => {
                if let Some(name) = cx.field(node, F::Name) {
                    cx.handle(name);
                }
            }
            K::Call => call(self, cx, node),
            K::Attribute => {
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
        if cx.kind(node) != K::Attribute {
            return None;
        }
        Some((cx.field(node, F::Object)?, cx.field(node, F::Attribute)?))
    }

    fn root<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Root<'t>> {
        match cx.kind(node) {
            K::Identifier => Some(Root::Name(cx.text(node))),
            K::Call => {
                let function = cx.field(node, F::Function)?;
                (cx.text(function) == "super").then_some(Root::Own("super"))
            }
            _ => None,
        }
    }

    fn peel<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Node<'t> {
        let mut inner = node;
        for _ in 0..PEEL_LIMIT {
            match inner.named_child(0) {
                Some(child) if matches!(cx.kind(inner), K::ParenthesizedExpression | K::Await) => {
                    inner = child;
                }
                _ => break,
            }
        }
        inner
    }

    fn hint<'t>(&self, cx: &Context<'t>, node: Node<'t>) -> Option<Hint<'t>> {
        let node = self.peel(cx, node);
        if cx.kind(node) != K::Call {
            return None;
        }
        let function = cx.text(cx.field(node, F::Function)?);
        is_path(function).then(|| {
            // A class is called like a function. Its name starts with a
            // capital by custom; the resolver sees both.
            let last = function.rsplit('.').next().unwrap_or(function);
            let is_class = last.trim_start_matches('_').starts_with(char::is_uppercase);
            (
                if is_class {
                    TypeOrigin::Constructed
                } else {
                    TypeOrigin::Returned
                },
                function,
            )
        })
    }
}

fn is_path(text: &str) -> bool {
    text.len() < 256
        && text.starts_with(|one: char| one.is_alphabetic() || one == '_')
        && text
            .chars()
            .all(|one| one.is_alphanumeric() || matches!(one, '_' | '.'))
}

// ---- modules --------------------------------------------------------------

fn import<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let whole = cx.name("*");
    for one in cx.children(node) {
        match cx.kind(one) {
            K::DottedName => {
                let text = cx.text(one);
                let source = cx.name(text);
                // `import a.b` makes `a` known, and `b` only through it.
                let local = cx.name(text.split('.').next().unwrap_or(text).trim());
                cx.import(ImportKind::Named, source, Some(whole), Some(local), one);
            }
            K::AliasedImport => {
                let source = cx.field(one, F::Name).map_or("", |name| cx.text(name));
                let source = cx.name(source);
                let local = cx.field(one, F::Alias).map(|alias| cx.text(alias));
                let local = local.map(|name| cx.name(name));
                cx.import(ImportKind::Named, source, Some(whole), local, one);
            }
            _ => {}
        }
    }
}

fn import_from<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(module) = cx.field(node, F::ModuleName) else {
        return;
    };
    let source = cx.name(cx.text(module));
    for one in cx.children(node) {
        if one.start_byte() == module.start_byte() {
            continue;
        }
        match cx.kind(one) {
            K::WildcardImport => {
                let whole = cx.name("*");
                cx.import(ImportKind::Wildcard, source, Some(whole), None, one);
            }
            K::DottedName => {
                let name = cx.name(cx.text(one));
                cx.import(ImportKind::Named, source, Some(name), Some(name), one);
            }
            K::AliasedImport => {
                let name = cx.field(one, F::Name).map_or("", |name| cx.text(name));
                let name = cx.name(name);
                let local = cx.field(one, F::Alias).map(|alias| cx.text(alias));
                let local = local.map(|name| cx.name(name));
                cx.import(ImportKind::Named, source, Some(name), local, one);
            }
            _ => {}
        }
    }
}

// ---- declarations ---------------------------------------------------------

/// By custom a leading underscore means private; `__init__` and the like are
/// part of the language.
fn is_public(name: &str) -> bool {
    !name.starts_with('_') || (name.starts_with("__") && name.ends_with("__"))
}

/// Visible outside: a public name at the top level. Members follow their type.
fn mark_visibility(cx: &mut Context<'_>, index: u32, name: &str, is_top: bool) {
    if !is_public(name) {
        // A list in `__all__` wins over the underscore, but not for members.
        if !is_top {
            cx.set_private(index);
        }
    } else if is_top && let Some(symbol) = cx.symbol_mut(index) {
        symbol.exported = true;
    }
}

/// Decorator names of the current definition, without arguments.
fn decorators<'t>(cx: &Context<'t>) -> Vec<&'t str> {
    let Some(level) = cx
        .path
        .last()
        .filter(|level| level.kind == K::DecoratedDefinition)
    else {
        return Vec::new();
    };
    cx.children(level.node)
        .into_iter()
        .filter(|child| cx.kind(*child) == K::Decorator)
        .map(|child| cx.text(child).trim_start_matches('@').trim())
        .collect()
}

fn function<'t>(language: &Python, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let text = cx.text(name_node);
    let in_type = cx.is_in_type();
    let is_top = cx.is_top();
    let kind = match text {
        "__init__" if in_type => SymbolKind::Constructor,
        _ if in_type => SymbolKind::Method,
        _ => SymbolKind::Function,
    };
    let decorators = decorators(cx);
    let name = cx.name(text);
    let index = cx.symbol(kind, name, node);
    mark_visibility(cx, index, text, is_top);
    let body = cx.field(node, F::Body);
    cx.set_body(index, body);
    cx.set_return_type(index, cx.field(node, F::ReturnType));
    docstring(cx, index, body);
    let list = cx
        .field(node, F::Parameters)
        .map(|list| cx.children(list))
        .unwrap_or_default();
    for one in &list {
        if let Some(name) = parameter_name(cx, *one) {
            let written = cx.field(*one, F::Type);
            cx.param(index, name, written);
        }
    }
    let is_signature = decorators.iter().any(|one| one.ends_with("overload"));
    let index = cx.join_signature(index, !is_signature, NONE);
    if !in_type {
        let scope = cx.function_scope();
        let what = meaning::VALUE | meaning::CALL;
        cx.declare(
            scope,
            name,
            Target::Symbol(index),
            what,
            name_node.start_byte(),
        );
    }
    let this = cx.frame.this;
    let has_self = in_type && !decorators.iter().any(|one| one.ends_with("staticmethod"));
    cx.enter_function(index);
    declare_parameters(language, cx, &list, if has_self { this } else { NONE });
}

fn parameter_name<'t>(cx: &Context<'t>, node: Node<'t>) -> Option<Node<'t>> {
    match cx.kind(node) {
        K::Identifier => Some(node),
        K::DefaultParameter | K::TypedDefaultParameter => cx
            .field(node, F::Name)
            .filter(|name| cx.kind(*name) == K::Identifier),
        K::TypedParameter => parameter_name(cx, node.named_child(0)?),
        K::ListSplatPattern | K::DictionarySplatPattern => cx.child(node, K::Identifier),
        _ => None,
    }
}

fn declare_parameters<'t>(language: &Python, cx: &mut Context<'t>, list: &[Node<'t>], this: u32) {
    let scope = cx.frame.scope;
    for (at, one) in list.iter().enumerate() {
        let Some(name) = parameter_name(cx, *one) else {
            continue;
        };
        if at == 0 && this != NONE {
            cx.handle(name);
            let text = cx.name(cx.text(name));
            cx.declare(
                scope,
                text,
                Target::This(this),
                meaning::ANY,
                name.start_byte(),
            );
            continue;
        }
        let written = cx
            .field(*one, F::Type)
            .and_then(|written| bracket_type_name(cx.text(written)))
            .map(|name| (TypeOrigin::Written, name));
        let default = cx
            .field(*one, F::Value)
            .and_then(|value| language.hint(cx, value));
        cx.declare_local(scope, name, LocalKind::Parameter, written.or(default));
    }
}

/// The first statement of a body, when it is a text, describes its owner.
fn docstring(cx: &mut Context<'_>, index: u32, body: Option<Node<'_>>) {
    let Some(text) = body
        .and_then(|body| body.named_child(0))
        .and_then(|first| first.named_child(0))
        .filter(|first| first.kind() == "string")
    else {
        return;
    };
    let text = cx.text(text).trim_start_matches(['r', 'R', 'u', 'U']);
    if let Some(sentence) = first_sentence(text) {
        let sentence = cx.owned_name(sentence);
        if let Some(symbol) = cx.symbol_mut(index) {
            symbol.doc = Some(sentence);
        }
    }
}

fn class<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(name_node) = cx.field(node, F::Name) else {
        return;
    };
    cx.handle(name_node);
    let text = cx.text(name_node);
    let is_top = cx.is_top();
    let name = cx.name(text);
    let index = cx.symbol(SymbolKind::Class, name, node);
    mark_visibility(cx, index, text, is_top);
    let body = cx.field(node, F::Body);
    cx.set_body(index, body);
    docstring(cx, index, body);
    if !cx.is_in_type() {
        let scope = cx.function_scope();
        cx.declare(
            scope,
            name,
            Target::Symbol(index),
            meaning::ANY,
            name_node.start_byte(),
        );
    }
    let parents = cx
        .field(node, F::Superclasses)
        .map(|list| cx.children(list));
    let mut arguments = Vec::new();
    for parent in parents.unwrap_or_default() {
        // `Generic[T]` is the class `Generic`; `metaclass=M` is no parent.
        let parent = match cx.kind(parent) {
            K::Subscript => {
                arguments.extend(cx.children(parent).into_iter().skip(1));
                cx.field(parent, F::Value).unwrap_or(parent)
            }
            K::KeywordArgument => continue,
            _ => parent,
        };
        let text = cx.text(parent);
        if is_path(text) {
            cx.handle(parent);
            let mut first = parent;
            while let Some(object) = cx.field(first, F::Object) {
                first = object;
                cx.handle(first);
            }
            cx.heritage(name, index, text, HeritageKind::Extends, parent);
        }
    }
    cx.enter_type(index);
    for one in arguments {
        written_type(cx, one, TypeUseKind::Argument);
    }
}

fn lambda<'t>(language: &Python, cx: &mut Context<'t>, node: Node<'t>) {
    let named = cx
        .path
        .last()
        .filter(|level| level.kind == K::Assignment)
        .and_then(|level| {
            let is_value = cx.is_field_of_parent(node, F::Right);
            let left = cx.field(level.node, F::Left)?;
            (is_value && cx.kind(left) == K::Identifier).then_some(left)
        });
    let index = if let Some(left) = named {
        let text = cx.text(left);
        let name = cx.name(text);
        let (in_type, is_top) = (cx.is_in_type(), cx.is_top());
        let kind = if in_type {
            SymbolKind::Method
        } else {
            SymbolKind::Function
        };
        let index = cx.symbol(kind, name, node);
        mark_visibility(cx, index, text, is_top);
        if !in_type {
            let scope = cx.function_scope();
            let what = meaning::VALUE | meaning::CALL;
            cx.declare(scope, name, Target::Symbol(index), what, left.start_byte());
        }
        index
    } else {
        cx.anonymous(SymbolKind::Function, node)
    };
    cx.set_body(index, cx.field(node, F::Body));
    let list = cx
        .field(node, F::Parameters)
        .map(|list| cx.children(list))
        .unwrap_or_default();
    for one in &list {
        if let Some(name) = parameter_name(cx, *one) {
            cx.param(index, name, None);
        }
    }
    cx.enter_function(index);
    declare_parameters(language, cx, &list, NONE);
}

/// The names of a comprehension are known in it, and only there.
fn comprehension<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    cx.open_scope(ScopeKind::Function, false);
    for clause in cx.children(node) {
        if cx.kind(clause) == K::ForInClause
            && let Some(left) = cx.field(clause, F::Left)
        {
            bind_names(cx, left, LocalKind::Variable, None);
        }
    }
}

/// Lists the plain names on the left side of an assignment.
fn target_names<'t>(cx: &Context<'t>, target: Node<'t>) -> Vec<Node<'t>> {
    let mut names = Vec::new();
    let mut open = vec![target];
    while let Some(node) = open.pop() {
        match cx.kind(node) {
            K::Identifier => names.push(node),
            K::PatternList
            | K::TuplePattern
            | K::ListPattern
            | K::ListSplatPattern
            | K::AsPatternTarget
            | K::Tuple
            | K::List
            | K::ParenthesizedExpression => open.extend(cx.children(node).into_iter().rev()),
            _ => {}
        }
    }
    names
}

/// Declares local names, except those the function takes from outside.
fn bind_names<'t>(cx: &mut Context<'t>, target: Node<'t>, kind: LocalKind, hint: Option<Hint<'t>>) {
    let scope = cx.function_scope();
    for node in target_names(cx, target) {
        let name = cx.name(cx.text(node));
        if cx.declared_outside.contains(&(scope, name)) {
            continue;
        }
        cx.declare_local(scope, node, kind, hint);
    }
}

fn assignment<'t>(language: &Python, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(left) = cx.field(node, F::Left) else {
        return;
    };
    let value = cx.field(node, F::Right);
    let hint = cx
        .field(node, F::Type)
        .and_then(|written| bracket_type_name(cx.text(written)))
        .map(|name| (TypeOrigin::Written, name))
        .or_else(|| value.and_then(|value| language.hint(cx, value)));
    if cx.kind(left) == K::Attribute {
        attribute_of_self(cx, node, left, hint);
        return;
    }
    let is_lambda = value.is_some_and(|value| cx.kind(value) == K::Lambda);
    let (is_top, in_type) = (cx.is_top(), cx.is_in_type());
    if !is_top && !in_type {
        if is_lambda && cx.kind(left) == K::Identifier {
            cx.handle(left);
        } else {
            bind_names(cx, left, LocalKind::Variable, hint);
        }
        return;
    }
    if let (true, "__all__", Some(value)) = (is_top, cx.text(left), value) {
        for one in cx.children(value) {
            if cx.kind(one) == K::String {
                let name = cx.name(cx.unquoted(one));
                cx.listed.insert(name);
                cx.export(name, Some(name), None, false, one);
            }
        }
    }
    let scope = cx.function_scope();
    for target in target_names(cx, left) {
        let text = cx.text(target);
        let name = cx.name(text);
        let is_known = if in_type {
            !cx.first_time(name)
        } else {
            cx.has_name(scope, name)
        };
        if is_known {
            // Assigned again: the name that is there is written.
            continue;
        }
        cx.handle(target);
        if is_lambda {
            continue;
        }
        let is_constant = !text.chars().any(char::is_lowercase);
        let kind = match (in_type, is_constant) {
            (true, _) => SymbolKind::Property,
            (false, true) => SymbolKind::Constant,
            (false, false) => SymbolKind::Variable,
        };
        let index = cx.symbol(kind, name, node);
        cx.set_value_type(index, hint);
        cx.set_body(index, value);
        mark_visibility(cx, index, text, is_top);
        if !in_type {
            let what = meaning::VALUE | meaning::CALL;
            let target_symbol = Target::Symbol(index);
            cx.declare_typed(scope, name, target_symbol, what, target.start_byte(), hint);
        }
    }
}

/// `self.name = value` in `__init__` declares a property of the class.
fn attribute_of_self<'t>(
    cx: &mut Context<'t>,
    node: Node<'t>,
    left: Node<'t>,
    hint: Option<Hint<'t>>,
) {
    let (Some(object), Some(member)) = (cx.field(left, F::Object), cx.field(left, F::Attribute))
    else {
        return;
    };
    let caller = cx.frame.caller;
    let this = cx.frame.this;
    let in_constructor = cx.symbol_kind(caller) == Some(SymbolKind::Constructor);
    if !in_constructor || this == NONE || !cx.is_own_word(object) {
        return;
    }
    let text = cx.text(member);
    let name = cx.name(text);
    let saved = cx.frame;
    cx.own(this);
    if cx.first_time(name) {
        let index = cx.symbol(SymbolKind::Property, name, node);
        cx.set_value_type(index, hint);
        mark_visibility(cx, index, text, false);
    }
    cx.frame = saved;
}

// ---- references -----------------------------------------------------------

fn mode<'t>(cx: &Context<'t>, node: Node<'t>) -> AccessMode {
    match cx.parent() {
        K::Assignment if cx.is_field_of_parent(node, F::Left) => AccessMode::Write,
        K::AugmentedAssignment if cx.is_field_of_parent(node, F::Left) => AccessMode::ReadWrite,
        K::DeleteStatement => AccessMode::Write,
        K::PatternList | K::TuplePattern | K::ListPattern | K::ListSplatPattern
            if is_written_by_pattern(cx, node) =>
        {
            AccessMode::Write
        }
        _ => AccessMode::Read,
    }
}

/// Says whether `a, b = c` or `for a, b in c` writes the current node.
fn is_written_by_pattern<'t>(cx: &Context<'t>, node: Node<'t>) -> bool {
    for level in cx.path.iter().rev().take(PEEL_LIMIT) {
        match level.kind {
            K::PatternList | K::TuplePattern | K::ListPattern | K::ListSplatPattern => {}
            K::Assignment | K::ForStatement => {
                let left = cx.field(level.node, F::Left);
                return left.is_some_and(|left| {
                    left.start_byte() <= node.start_byte() && node.end_byte() <= left.end_byte()
                });
            }
            _ => return false,
        }
    }
    false
}

// ---- types ----------------------------------------------------------------

/// Types that are part of the language. No project declares them.
const BUILT_IN: &[&str] = &[
    "str",
    "int",
    "float",
    "bool",
    "bytes",
    "complex",
    "object",
    "list",
    "dict",
    "set",
    "tuple",
    "frozenset",
    "type",
    "None",
];

fn use_name<'t>(cx: &mut Context<'t>, text: &'t str, kind: TypeUseKind) {
    if is_path(text) && !BUILT_IN.contains(&text) {
        cx.type_use(text, kind, meaning::VALUE | meaning::TYPE);
    }
}

/// Records the names in a written type. Python writes types as expressions, and
/// names that are declared later as texts.
fn written_type<'t>(cx: &mut Context<'t>, node: Node<'t>, kind: TypeUseKind) {
    let mut open = vec![(node, kind)];
    while let Some((node, kind)) = open.pop() {
        match cx.kind(node) {
            K::Identifier => use_name(cx, cx.text(node), kind),
            K::Attribute if is_path(cx.text(node)) => use_name(cx, cx.text(node), kind),
            K::String => {
                let text = cx.unquoted(node);
                let is_part = |one: char| one.is_alphanumeric() || matches!(one, '_' | '.');
                for name in text.split(|one| !is_part(one)) {
                    use_name(cx, name, kind);
                }
            }
            K::GenericType | K::Subscript => {
                let mut parts = cx.children(node).into_iter();
                let Some(name) = parts.next() else { continue };
                open.push((name, kind));
                // The arguments of `Literal` are values.
                if !cx.text(name).ends_with("Literal") {
                    open.extend(parts.map(|part| (part, TypeUseKind::Argument)));
                }
            }
            K::Comment | K::KeywordArgument => {}
            _ => open.extend(cx.children(node).into_iter().map(|one| (one, kind))),
        }
    }
}

/// `[T, U: Bound]` behind the name of a function, class or type.
fn type_parameters<'t>(cx: &mut Context<'t>, list: Node<'t>) {
    for one in cx.children(list) {
        // Down to the name: `T`, `*T`, `T: Bound`.
        let mut name = one;
        while cx.kind(name) != K::Identifier {
            let Some(inner) = name.named_child(0) else {
                break;
            };
            name = inner;
        }
        if cx.kind(name) == K::Identifier {
            cx.type_parameter(name);
        }
        written_type(cx, one, TypeUseKind::Bound);
    }
}

/// `type Pair[T] = tuple[T, T]`
fn type_alias<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let (Some(left), Some(right)) = (cx.field(node, F::Left), cx.field(node, F::Right)) else {
        return;
    };
    let mut name_node = left;
    let mut list = None;
    while cx.kind(name_node) != K::Identifier {
        list = list.or_else(|| cx.child(name_node, K::TypeParameter));
        let Some(inner) = name_node.named_child(0) else {
            return;
        };
        name_node = inner;
    }
    cx.handle(name_node);
    let text = cx.text(name_node);
    let (is_top, in_type) = (cx.is_top(), cx.is_in_type());
    let name = cx.name(text);
    let index = cx.symbol(SymbolKind::TypeAlias, name, node);
    mark_visibility(cx, index, text, is_top);
    cx.set_body(index, Some(right));
    if !in_type {
        let scope = cx.function_scope();
        let what = meaning::VALUE | meaning::TYPE;
        cx.declare(
            scope,
            name,
            Target::Symbol(index),
            what,
            name_node.start_byte(),
        );
    }
    cx.open_scope(ScopeKind::Block, false);
    if let Some(list) = list {
        type_parameters(cx, list);
    }
    written_type(cx, right, TypeUseKind::Annotation);
}

/// `@name` and `@name(...)`. The second is a call too, and is read as one.
fn decorator<'t>(cx: &mut Context<'t>, node: Node<'t>) {
    let Some(value) = node.named_child(0) else {
        return;
    };
    let is_call = cx.kind(value) == K::Call;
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
        while let (Some(object), Some(member)) =
            (cx.field(first, F::Object), cx.field(first, F::Attribute))
        {
            cx.handle(member);
            cx.handle(object);
            first = object;
        }
    }
}

fn call<'t>(language: &Python, cx: &mut Context<'t>, node: Node<'t>) {
    let Some(function) = cx.field(node, F::Function) else {
        return;
    };
    let mut count = Some(0_u16);
    if let Some(arguments) = cx.field(node, F::Arguments) {
        if cx.kind(arguments) == K::GeneratorExpression {
            count = Some(1);
        } else {
            for one in cx.children(arguments) {
                count = match cx.kind(one) {
                    K::Comment => count,
                    K::ListSplat | K::DictionarySplat => None,
                    _ => count.map(|count| count.saturating_add(1)),
                };
            }
        }
    }
    let callee = language.peel(cx, function);
    match cx.kind(callee) {
        // It only leads to the parent: `super().run()`.
        K::Identifier if cx.text(callee) == "super" => cx.handle(callee),
        K::Identifier => {
            cx.handle(callee);
            cx.call(cx.text(callee), CallForm::Free, None, count, node);
        }
        K::Attribute => {
            let Some((object, name)) = language.member(cx, callee) else {
                return;
            };
            cx.handle(callee);
            cx.handle(name);
            let chain = cx.chain(language, object);
            cx.call(cx.text(name), CallForm::Member, Some(chain), count, node);
        }
        _ => cx.facts.dynamic_calls += 1,
    }
}
