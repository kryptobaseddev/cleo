//! The grammars, and their node kinds as an enum.
//!
//! A grammar knows its kinds and fields by text. Comparing text at every node
//! would be most of the work, so each grammar gets a table once: from its
//! numbers to [`K`] and from [`F`] to its numbers.

use std::sync::LazyLock;

use tree_sitter::{Language, Node};

macro_rules! names {
    ($(#[$meta:meta])* $type:ident { $($variant:ident = $text:literal,)* }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub(crate) enum $type {
            $($variant,)*
            /// No reader looks at it.
            Other,
        }

        impl $type {
            fn of(text: &str) -> Self {
                match text {
                    $($text => Self::$variant,)*
                    _ => Self::Other,
                }
            }
        }
    };
}

names! {
    /// Kind of a named node.
    K {
        AbstractClassDeclaration = "abstract_class_declaration",
        AbstractMethodSignature = "abstract_method_signature",
        AccessibilityModifier = "accessibility_modifier",
        AliasedImport = "aliased_import",
        AmbientDeclaration = "ambient_declaration",
        ArrayPattern = "array_pattern",
        ArrowFunction = "arrow_function",
        AsExpression = "as_expression",
        AsPattern = "as_pattern",
        AsPatternTarget = "as_pattern_target",
        Assignment = "assignment",
        AssignmentExpression = "assignment_expression",
        AssignmentPattern = "assignment_pattern",
        Attribute = "attribute",
        AugmentedAssignment = "augmented_assignment",
        AugmentedAssignmentExpression = "augmented_assignment_expression",
        Await = "await",
        AwaitExpression = "await_expression",
        Call = "call",
        CallExpression = "call_expression",
        CasePattern = "case_pattern",
        CatchClause = "catch_clause",
        Class = "class",
        ClassBody = "class_body",
        ClassDeclaration = "class_declaration",
        ClassDefinition = "class_definition",
        ClassHeritage = "class_heritage",
        ClassStaticBlock = "class_static_block",
        Comment = "comment",
        DecoratedDefinition = "decorated_definition",
        Decorator = "decorator",
        DefaultParameter = "default_parameter",
        DeleteStatement = "delete_statement",
        DictionaryComprehension = "dictionary_comprehension",
        DictionarySplat = "dictionary_splat",
        DictionarySplatPattern = "dictionary_splat_pattern",
        DottedName = "dotted_name",
        EnumDeclaration = "enum_declaration",
        ExceptClause = "except_clause",
        ExportClause = "export_clause",
        ExportStatement = "export_statement",
        ExpressionStatement = "expression_statement",
        ExtendsClause = "extends_clause",
        ExtendsTypeClause = "extends_type_clause",
        FieldDefinition = "field_definition",
        ForInClause = "for_in_clause",
        ForInStatement = "for_in_statement",
        ForStatement = "for_statement",
        FunctionDeclaration = "function_declaration",
        FunctionDefinition = "function_definition",
        FunctionExpression = "function_expression",
        FunctionSignature = "function_signature",
        FutureImportStatement = "future_import_statement",
        GeneratorExpression = "generator_expression",
        GeneratorFunction = "generator_function",
        GeneratorFunctionDeclaration = "generator_function_declaration",
        GenericType = "generic_type",
        GlobalStatement = "global_statement",
        Identifier = "identifier",
        ImplementsClause = "implements_clause",
        Import = "import",
        ImportClause = "import_clause",
        ImportFromStatement = "import_from_statement",
        ImportRequireClause = "import_require_clause",
        ImportStatement = "import_statement",
        IndexSignature = "index_signature",
        InstantiationExpression = "instantiation_expression",
        InterfaceBody = "interface_body",
        InterfaceDeclaration = "interface_declaration",
        InternalModule = "internal_module",
        JsxClosingElement = "jsx_closing_element",
        JsxNamespaceName = "jsx_namespace_name",
        JsxOpeningElement = "jsx_opening_element",
        JsxSelfClosingElement = "jsx_self_closing_element",
        KeywordArgument = "keyword_argument",
        Lambda = "lambda",
        LexicalDeclaration = "lexical_declaration",
        List = "list",
        ListComprehension = "list_comprehension",
        ListPattern = "list_pattern",
        ListSplat = "list_splat",
        ListSplatPattern = "list_splat_pattern",
        MemberExpression = "member_expression",
        MethodDefinition = "method_definition",
        MethodSignature = "method_signature",
        Module = "module",
        NamedExpression = "named_expression",
        NamedImports = "named_imports",
        NamespaceExport = "namespace_export",
        NamespaceImport = "namespace_import",
        NewExpression = "new_expression",
        NonNullExpression = "non_null_expression",
        NonlocalStatement = "nonlocal_statement",
        Number = "number",
        Object = "object",
        ObjectAssignmentPattern = "object_assignment_pattern",
        ObjectPattern = "object_pattern",
        OptionalParameter = "optional_parameter",
        Pair = "pair",
        PairPattern = "pair_pattern",
        ParenthesizedExpression = "parenthesized_expression",
        PatternList = "pattern_list",
        PropertySignature = "property_signature",
        PublicFieldDefinition = "public_field_definition",
        RequiredParameter = "required_parameter",
        RestPattern = "rest_pattern",
        SatisfiesExpression = "satisfies_expression",
        SetComprehension = "set_comprehension",
        ShorthandPropertyIdentifier = "shorthand_property_identifier",
        ShorthandPropertyIdentifierPattern = "shorthand_property_identifier_pattern",
        SpreadElement = "spread_element",
        StatementBlock = "statement_block",
        String = "string",
        Subscript = "subscript",
        SubscriptExpression = "subscript_expression",
        Super = "super",
        SwitchBody = "switch_body",
        TemplateString = "template_string",
        This = "this",
        Tuple = "tuple",
        TuplePattern = "tuple_pattern",
        Type = "type",
        TypeAliasDeclaration = "type_alias_declaration",
        TypePredicate = "type_predicate",
        TypedDefaultParameter = "typed_default_parameter",
        TypedParameter = "typed_parameter",
        UnaryExpression = "unary_expression",
        UpdateExpression = "update_expression",
        VariableDeclaration = "variable_declaration",
        VariableDeclarator = "variable_declarator",
        WildcardImport = "wildcard_import",
    }
}

names! {
    /// Field of a node.
    F {
        Alias = "alias",
        Arguments = "arguments",
        Attribute = "attribute",
        Body = "body",
        Constructor = "constructor",
        Declaration = "declaration",
        Function = "function",
        Index = "index",
        Key = "key",
        Kind = "kind",
        Left = "left",
        Module = "module",
        ModuleName = "module_name",
        Name = "name",
        Object = "object",
        Parameter = "parameter",
        Parameters = "parameters",
        Pattern = "pattern",
        Property = "property",
        ReturnType = "return_type",
        Right = "right",
        Source = "source",
        Superclasses = "superclasses",
        Type = "type",
        Value = "value",
    }
}

impl K {
    /// Says whether a declaration inside starts at the start of this node, so
    /// that a comment above it belongs to the declaration.
    pub(crate) fn is_wrapper(self) -> bool {
        matches!(
            self,
            Self::ExportStatement
                | Self::LexicalDeclaration
                | Self::VariableDeclaration
                | Self::VariableDeclarator
                | Self::AmbientDeclaration
                | Self::DecoratedDefinition
                | Self::Pair
                | Self::PublicFieldDefinition
                | Self::FieldDefinition
                | Self::AssignmentExpression
                | Self::Assignment
                | Self::ExpressionStatement
                | Self::ParenthesizedExpression
        )
    }
}

/// A grammar.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GrammarId {
    TypeScript,
    Tsx,
    JavaScript,
    Python,
}

impl GrammarId {
    /// Every grammar, in the order of the enum.
    pub(crate) const ALL: &[Self] = &[Self::TypeScript, Self::Tsx, Self::JavaScript, Self::Python];

    fn language(self) -> Language {
        match self {
            Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Self::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Self::Python => tree_sitter_python::LANGUAGE.into(),
        }
    }
}

/// A loaded grammar with its tables.
pub(crate) struct Grammar {
    language: Language,
    kinds: Vec<K>,
    /// Number of each field by its place in [`F`], 0 when there is none.
    fields: Vec<u16>,
}

static GRAMMARS: LazyLock<Vec<Grammar>> = LazyLock::new(|| {
    GrammarId::ALL
        .iter()
        .map(|id| Grammar::new(id.language()))
        .collect()
});

impl Grammar {
    fn new(language: Language) -> Self {
        let count = u16::try_from(language.node_kind_count()).unwrap_or(u16::MAX);
        let kinds = (0..count)
            .map(|id| match language.node_kind_for_id(id) {
                // `class` is also a keyword without a name of its own.
                Some(text) if language.node_kind_is_named(id) => K::of(text),
                _ => K::Other,
            })
            .collect();
        let mut fields = vec![0; F::Other as usize + 1];
        for id in 1..=u16::try_from(language.field_count()).unwrap_or(u16::MAX) {
            let field = language.field_name_for_id(id).map_or(F::Other, F::of);
            if field != F::Other {
                fields[field as usize] = id;
            }
        }
        Self {
            language,
            kinds,
            fields,
        }
    }

    /// Gives a grammar. All are loaded together at the first use.
    pub(crate) fn get(id: GrammarId) -> &'static Self {
        &GRAMMARS[id as usize]
    }

    pub(crate) fn language(&self) -> &Language {
        &self.language
    }

    pub(crate) fn kind(&self, node: Node<'_>) -> K {
        self.kinds
            .get(node.kind_id() as usize)
            .copied()
            .unwrap_or(K::Other)
    }

    /// Number of a field in this grammar, 0 when it has none.
    pub(crate) fn field(&self, field: F) -> u16 {
        self.fields.get(field as usize).copied().unwrap_or(0)
    }
}
