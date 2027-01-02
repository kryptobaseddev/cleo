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
        Alias = "alias",
        AliasDeclaration = "alias_declaration",
        AliasedImport = "aliased_import",
        AmbientDeclaration = "ambient_declaration",
        Annotation = "annotation",
        AnnotationTypeDeclaration = "annotation_type_declaration",
        AnnotationTypeElementDeclaration = "annotation_type_element_declaration",
        ArgumentList = "argument_list",
        Arguments = "arguments",
        ArrayDeclarator = "array_declarator",
        ArrayPattern = "array_pattern",
        ArrayType = "array_type",
        ArrowFunction = "arrow_function",
        AsExpression = "as_expression",
        AsPattern = "as_pattern",
        AsPatternTarget = "as_pattern_target",
        Assignment = "assignment",
        AssignmentExpression = "assignment_expression",
        AssignmentPattern = "assignment_pattern",
        AssignmentStatement = "assignment_statement",
        AssociatedType = "associated_type",
        Asterisk = "asterisk",
        Attribute = "attribute",
        AttributeDeclaration = "attribute_declaration",
        AttributeItem = "attribute_item",
        AttributeSpecifier = "attribute_specifier",
        AugmentedAssignment = "augmented_assignment",
        AugmentedAssignmentExpression = "augmented_assignment_expression",
        Await = "await",
        AwaitExpression = "await_expression",
        BareString = "bare_string",
        BareSymbol = "bare_symbol",
        BaseClassClause = "base_class_clause",
        Block = "block",
        BlockComment = "block_comment",
        BodyStatement = "body_statement",
        BreakStatement = "break_statement",
        Call = "call",
        CallExpression = "call_expression",
        CallSignature = "call_signature",
        CasePattern = "case_pattern",
        CastExpression = "cast_expression",
        CatchClause = "catch_clause",
        CatchFormalParameter = "catch_formal_parameter",
        CatchType = "catch_type",
        Class = "class",
        ClassBody = "class_body",
        ClassDeclaration = "class_declaration",
        ClassDefinition = "class_definition",
        ClassHeritage = "class_heritage",
        ClassSpecifier = "class_specifier",
        ClassStaticBlock = "class_static_block",
        ClosureExpression = "closure_expression",
        Comment = "comment",
        CommunicationCase = "communication_case",
        CompactConstructorDeclaration = "compact_constructor_declaration",
        CompositeLiteral = "composite_literal",
        CompoundAssignmentExpr = "compound_assignment_expr",
        CompoundStatement = "compound_statement",
        ConstBlock = "const_block",
        ConstDeclaration = "const_declaration",
        ConstItem = "const_item",
        ConstParameter = "const_parameter",
        ConstSpec = "const_spec",
        Constant = "constant",
        ConstantDeclaration = "constant_declaration",
        Constraint = "constraint",
        ConstructSignature = "construct_signature",
        ConstructorBody = "constructor_body",
        ConstructorDeclaration = "constructor_declaration",
        ConstructorType = "constructor_type",
        ContinueStatement = "continue_statement",
        Crate = "crate",
        DecStatement = "dec_statement",
        Declaration = "declaration",
        DeclarationList = "declaration_list",
        DecoratedDefinition = "decorated_definition",
        Decorator = "decorator",
        DefaultCase = "default_case",
        DefaultParameter = "default_parameter",
        DeleteStatement = "delete_statement",
        DestructorName = "destructor_name",
        DestructuredLeftAssignment = "destructured_left_assignment",
        DictionaryComprehension = "dictionary_comprehension",
        DictionarySplat = "dictionary_splat",
        DictionarySplatPattern = "dictionary_splat_pattern",
        DoBlock = "do_block",
        DottedName = "dotted_name",
        ElementValuePair = "element_value_pair",
        EnhancedForStatement = "enhanced_for_statement",
        EnumAssignment = "enum_assignment",
        EnumConstant = "enum_constant",
        EnumDeclaration = "enum_declaration",
        EnumItem = "enum_item",
        EnumSpecifier = "enum_specifier",
        EnumVariant = "enum_variant",
        Enumerator = "enumerator",
        ExceptClause = "except_clause",
        ExceptionVariable = "exception_variable",
        ExplicitConstructorInvocation = "explicit_constructor_invocation",
        ExportClause = "export_clause",
        ExportStatement = "export_statement",
        ExpressionCase = "expression_case",
        ExpressionList = "expression_list",
        ExpressionStatement = "expression_statement",
        ExpressionSwitchStatement = "expression_switch_statement",
        ExtendsClause = "extends_clause",
        ExtendsInterfaces = "extends_interfaces",
        ExtendsTypeClause = "extends_type_clause",
        ExternCrateDeclaration = "extern_crate_declaration",
        FieldAccess = "field_access",
        FieldDeclaration = "field_declaration",
        FieldDeclarationList = "field_declaration_list",
        FieldDefinition = "field_definition",
        FieldExpression = "field_expression",
        FieldIdentifier = "field_identifier",
        FieldPattern = "field_pattern",
        For = "for",
        ForExpression = "for_expression",
        ForInClause = "for_in_clause",
        ForInStatement = "for_in_statement",
        ForRangeLoop = "for_range_loop",
        ForStatement = "for_statement",
        FormalParameter = "formal_parameter",
        FormalParameters = "formal_parameters",
        FuncLiteral = "func_literal",
        FunctionDeclaration = "function_declaration",
        FunctionDeclarator = "function_declarator",
        FunctionDefinition = "function_definition",
        FunctionExpression = "function_expression",
        FunctionItem = "function_item",
        FunctionSignature = "function_signature",
        FunctionSignatureItem = "function_signature_item",
        FunctionType = "function_type",
        FutureImportStatement = "future_import_statement",
        GeneratorExpression = "generator_expression",
        GeneratorFunction = "generator_function",
        GeneratorFunctionDeclaration = "generator_function_declaration",
        GenericFunction = "generic_function",
        GenericPattern = "generic_pattern",
        GenericType = "generic_type",
        GlobalStatement = "global_statement",
        HashSplatArgument = "hash_splat_argument",
        Identifier = "identifier",
        IfExpression = "if_expression",
        IfStatement = "if_statement",
        ImplItem = "impl_item",
        ImplementsClause = "implements_clause",
        ImplicitLengthArrayType = "implicit_length_array_type",
        Import = "import",
        ImportClause = "import_clause",
        ImportDeclaration = "import_declaration",
        ImportFromStatement = "import_from_statement",
        ImportRequireClause = "import_require_clause",
        ImportSpec = "import_spec",
        ImportStatement = "import_statement",
        ImportType = "import_type",
        IncStatement = "inc_statement",
        IndexExpression = "index_expression",
        IndexSignature = "index_signature",
        InferType = "infer_type",
        InitDeclarator = "init_declarator",
        InnerAttributeItem = "inner_attribute_item",
        InstanceVariable = "instance_variable",
        InstanceofExpression = "instanceof_expression",
        InstantiationExpression = "instantiation_expression",
        InterfaceBody = "interface_body",
        InterfaceDeclaration = "interface_declaration",
        InterfaceType = "interface_type",
        InternalModule = "internal_module",
        InterpretedStringLiteral = "interpreted_string_literal",
        JsxClosingElement = "jsx_closing_element",
        JsxNamespaceName = "jsx_namespace_name",
        JsxOpeningElement = "jsx_opening_element",
        JsxSelfClosingElement = "jsx_self_closing_element",
        KeyedElement = "keyed_element",
        KeywordArgument = "keyword_argument",
        KeywordParameter = "keyword_parameter",
        Label = "label",
        LabeledStatement = "labeled_statement",
        Lambda = "lambda",
        LambdaExpression = "lambda_expression",
        LeftAssignmentList = "left_assignment_list",
        LetCondition = "let_condition",
        LetDeclaration = "let_declaration",
        LexicalDeclaration = "lexical_declaration",
        Lifetime = "lifetime",
        LineComment = "line_comment",
        List = "list",
        ListComprehension = "list_comprehension",
        ListPattern = "list_pattern",
        ListSplat = "list_splat",
        ListSplatPattern = "list_splat_pattern",
        LiteralElement = "literal_element",
        LiteralValue = "literal_value",
        LocalVariableDeclaration = "local_variable_declaration",
        MacroDefinition = "macro_definition",
        MacroInvocation = "macro_invocation",
        MapType = "map_type",
        MappedTypeClause = "mapped_type_clause",
        MarkerAnnotation = "marker_annotation",
        MatchArm = "match_arm",
        MatchPattern = "match_pattern",
        MemberExpression = "member_expression",
        Method = "method",
        MethodDeclaration = "method_declaration",
        MethodDefinition = "method_definition",
        MethodElem = "method_elem",
        MethodInvocation = "method_invocation",
        MethodReference = "method_reference",
        MethodSignature = "method_signature",
        ModItem = "mod_item",
        Modifiers = "modifiers",
        Module = "module",
        ModuleDeclaration = "module_declaration",
        MutPattern = "mut_pattern",
        NamedExpression = "named_expression",
        NamedImports = "named_imports",
        NamespaceAliasDefinition = "namespace_alias_definition",
        NamespaceDefinition = "namespace_definition",
        NamespaceExport = "namespace_export",
        NamespaceImport = "namespace_import",
        NestedTypeIdentifier = "nested_type_identifier",
        NewExpression = "new_expression",
        NonNullExpression = "non_null_expression",
        NonlocalStatement = "nonlocal_statement",
        Number = "number",
        Object = "object",
        ObjectAssignmentPattern = "object_assignment_pattern",
        ObjectCreationExpression = "object_creation_expression",
        ObjectPattern = "object_pattern",
        OperatorAssignment = "operator_assignment",
        OperatorName = "operator_name",
        OptionalParameter = "optional_parameter",
        OptionalParameterDeclaration = "optional_parameter_declaration",
        PackageClause = "package_clause",
        PackageDeclaration = "package_declaration",
        Pair = "pair",
        PairPattern = "pair_pattern",
        ParameterDeclaration = "parameter_declaration",
        ParameterList = "parameter_list",
        Parameters = "parameters",
        ParenthesizedDeclarator = "parenthesized_declarator",
        ParenthesizedExpression = "parenthesized_expression",
        ParenthesizedStatements = "parenthesized_statements",
        PatternList = "pattern_list",
        PointerDeclarator = "pointer_declarator",
        PointerExpression = "pointer_expression",
        PointerType = "pointer_type",
        PreprocDef = "preproc_def",
        PreprocFunctionDef = "preproc_function_def",
        PreprocInclude = "preproc_include",
        PropertyIdentifier = "property_identifier",
        PropertySignature = "property_signature",
        PublicFieldDefinition = "public_field_definition",
        QualifiedIdentifier = "qualified_identifier",
        QualifiedType = "qualified_type",
        RangeClause = "range_clause",
        RawStringLiteral = "raw_string_literal",
        ReceiveStatement = "receive_statement",
        RecordDeclaration = "record_declaration",
        RecordPatternComponent = "record_pattern_component",
        RefPattern = "ref_pattern",
        ReferenceDeclarator = "reference_declarator",
        ReferenceExpression = "reference_expression",
        RequiredParameter = "required_parameter",
        Resource = "resource",
        RestAssignment = "rest_assignment",
        RestPattern = "rest_pattern",
        SatisfiesExpression = "satisfies_expression",
        ScopeResolution = "scope_resolution",
        ScopedIdentifier = "scoped_identifier",
        ScopedTypeIdentifier = "scoped_type_identifier",
        ScopedUseList = "scoped_use_list",
        SelectorExpression = "selector_expression",
        SelfParameter = "self_parameter",
        SelfWord = "self",
        SetComprehension = "set_comprehension",
        ShortVarDeclaration = "short_var_declaration",
        ShorthandFieldIdentifier = "shorthand_field_identifier",
        ShorthandPropertyIdentifier = "shorthand_property_identifier",
        ShorthandPropertyIdentifierPattern = "shorthand_property_identifier_pattern",
        SimpleSymbol = "simple_symbol",
        SingletonMethod = "singleton_method",
        SliceType = "slice_type",
        SplatArgument = "splat_argument",
        SpreadElement = "spread_element",
        SpreadParameter = "spread_parameter",
        StatementBlock = "statement_block",
        StaticItem = "static_item",
        StorageClassSpecifier = "storage_class_specifier",
        String = "string",
        StringLiteral = "string_literal",
        StructExpression = "struct_expression",
        StructItem = "struct_item",
        StructPattern = "struct_pattern",
        StructSpecifier = "struct_specifier",
        StructType = "struct_type",
        Subscript = "subscript",
        SubscriptExpression = "subscript_expression",
        Super = "super",
        SwitchBlock = "switch_block",
        SwitchBody = "switch_body",
        SwitchRule = "switch_rule",
        SystemLibString = "system_lib_string",
        TemplateArgumentList = "template_argument_list",
        TemplateDeclaration = "template_declaration",
        TemplateFunction = "template_function",
        TemplateParameterList = "template_parameter_list",
        TemplateString = "template_string",
        TemplateType = "template_type",
        This = "this",
        Throws = "throws",
        TokenTree = "token_tree",
        TraitBounds = "trait_bounds",
        TraitItem = "trait_item",
        TryExpression = "try_expression",
        TryWithResourcesStatement = "try_with_resources_statement",
        Tuple = "tuple",
        TuplePattern = "tuple_pattern",
        TupleStructPattern = "tuple_struct_pattern",
        Type = "type",
        TypeAlias = "type_alias",
        TypeAliasDeclaration = "type_alias_declaration",
        TypeAliasStatement = "type_alias_statement",
        TypeAnnotation = "type_annotation",
        TypeArguments = "type_arguments",
        TypeAssertionExpression = "type_assertion_expression",
        TypeBinding = "type_binding",
        TypeBound = "type_bound",
        TypeCase = "type_case",
        TypeCastExpression = "type_cast_expression",
        TypeConstraint = "type_constraint",
        TypeConversionExpression = "type_conversion_expression",
        TypeDeclaration = "type_declaration",
        TypeDefinition = "type_definition",
        TypeElem = "type_elem",
        TypeIdentifier = "type_identifier",
        TypeInstantiationExpression = "type_instantiation_expression",
        TypeItem = "type_item",
        TypeList = "type_list",
        TypeParameter = "type_parameter",
        TypeParameterDeclaration = "type_parameter_declaration",
        TypeParameterList = "type_parameter_list",
        TypeParameters = "type_parameters",
        TypePattern = "type_pattern",
        TypePredicate = "type_predicate",
        TypeQualifier = "type_qualifier",
        TypeSpec = "type_spec",
        TypeSwitchStatement = "type_switch_statement",
        TypedDefaultParameter = "typed_default_parameter",
        TypedParameter = "typed_parameter",
        UnaryExpression = "unary_expression",
        Undef = "undef",
        UnionItem = "union_item",
        UnionSpecifier = "union_specifier",
        UpdateExpression = "update_expression",
        UseAsClause = "use_as_clause",
        UseDeclaration = "use_declaration",
        UseList = "use_list",
        UseWildcard = "use_wildcard",
        UsingDeclaration = "using_declaration",
        VarDeclaration = "var_declaration",
        VarSpec = "var_spec",
        VarSpecList = "var_spec_list",
        VariableDeclaration = "variable_declaration",
        VariableDeclarator = "variable_declarator",
        VariadicArgument = "variadic_argument",
        VariadicDeclarator = "variadic_declarator",
        VariadicParameterDeclaration = "variadic_parameter_declaration",
        VisibilityModifier = "visibility_modifier",
        WhereClause = "where_clause",
        WhileExpression = "while_expression",
        WhileStatement = "while_statement",
        WildcardImport = "wildcard_import",
    }
}

names! {
    /// Field of a node.
    F {
        Alias = "alias",
        Argument = "argument",
        Arguments = "arguments",
        Attribute = "attribute",
        Body = "body",
        Bounds = "bounds",
        Constructor = "constructor",
        Declaration = "declaration",
        Declarator = "declarator",
        Element = "element",
        Field = "field",
        Function = "function",
        Index = "index",
        Interfaces = "interfaces",
        Key = "key",
        Kind = "kind",
        Left = "left",
        List = "list",
        Macro = "macro",
        Method = "method",
        Module = "module",
        ModuleName = "module_name",
        Name = "name",
        Object = "object",
        Operand = "operand",
        Operator = "operator",
        Parameter = "parameter",
        Parameters = "parameters",
        Path = "path",
        Pattern = "pattern",
        Property = "property",
        Qualifier = "qualifier",
        Receiver = "receiver",
        Result = "result",
        ReturnType = "return_type",
        Right = "right",
        Scope = "scope",
        Source = "source",
        Superclass = "superclass",
        Superclasses = "superclasses",
        Trait = "trait",
        Type = "type",
        TypeArguments = "type_arguments",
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
                | Self::UsingDeclaration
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
                | Self::TypeDeclaration
                | Self::ConstDeclaration
                | Self::VarDeclaration
                | Self::VarSpecList
                | Self::FieldDeclaration
                | Self::ConstantDeclaration
                | Self::TemplateDeclaration
                | Self::TypeDefinition
                | Self::Declaration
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
    Go,
    Rust,
    Java,
    C,
    Cpp,
    Ruby,
}

impl GrammarId {
    /// Every grammar, in the order of the enum.
    pub(crate) const ALL: &[Self] = &[
        Self::TypeScript,
        Self::Tsx,
        Self::JavaScript,
        Self::Python,
        Self::Go,
        Self::Rust,
        Self::Java,
        Self::C,
        Self::Cpp,
        Self::Ruby,
    ];

    fn language(self) -> Language {
        match self {
            Self::TypeScript => nexus_grammar_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => nexus_grammar_typescript::LANGUAGE_TSX.into(),
            Self::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Self::Python => nexus_grammar_scanners::LANGUAGE_PYTHON.into(),
            Self::Go => tree_sitter_go::LANGUAGE.into(),
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
            Self::Java => tree_sitter_java::LANGUAGE.into(),
            Self::C => tree_sitter_c::LANGUAGE.into(),
            Self::Cpp => tree_sitter_cpp::LANGUAGE.into(),
            Self::Ruby => nexus_grammar_scanners::LANGUAGE_RUBY.into(),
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
