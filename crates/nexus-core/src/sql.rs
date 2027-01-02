//! SQL: schema objects, what they use, and what migrations change.
//!
//! No grammar knows all dialects, and a file with one unknown statement must
//! still give the rest. So this reads words, not a tree: it splits the file
//! into statements, takes what it knows, and counts what it does not.

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

use crate::context::Stopped;
use crate::text::{LineIndex, escape_part};

/// What one SQL file says.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFacts {
    /// Tables, views, indexes and triggers in source order.
    pub objects: Vec<SqlObject>,
    /// Uses of tables and views by name.
    pub references: Vec<SqlReference>,
    /// Tables that get another name.
    pub renames: Vec<SqlRename>,
    /// Statements that no rule knows.
    pub unrecognized_statements: u32,
    /// Why the file was read only in part. Empty when it was read whole.
    pub problems: Vec<String>,
}

/// Kind of a schema object.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SqlKind {
    /// Table, also a virtual one.
    Table,
    /// View.
    View,
    /// Index.
    Index,
    /// Trigger.
    Trigger,
    /// Constraint with a name that a migration adds to a table.
    Constraint,
}

impl SqlKind {
    /// The word used in ids.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Table => "table",
            Self::View => "view",
            Self::Index => "index",
            Self::Trigger => "trigger",
            Self::Constraint => "constraint",
        }
    }
}

/// A schema object.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlObject {
    /// Kind.
    pub sql_kind: SqlKind,
    /// Name without the schema.
    pub name: String,
    /// Own part of the id: `<kind>:<name>`, numbered when it is taken.
    pub part: String,
    /// First line.
    pub start_line: u32,
    /// Last line.
    pub end_line: u32,
    /// Columns.
    pub columns: Vec<String>,
    /// Constraints, those of single columns included.
    pub constraints: Vec<SqlConstraint>,
    /// Table of an index, trigger or added constraint.
    pub table: Option<String>,
    /// Index without duplicates.
    pub unique: bool,
    /// When a trigger runs, such as `AFTER UPDATE OF title`.
    pub event: Option<String>,
    /// Module of a virtual table.
    pub module: Option<String>,
}

impl SqlObject {
    /// Builds the stable id.
    #[must_use]
    pub fn id(&self, path: &str) -> String {
        format!("{path}::{}", self.part)
    }
}

/// Kind of a constraint.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SqlConstraintKind {
    /// `PRIMARY KEY`
    PrimaryKey,
    /// `UNIQUE`
    Unique,
    /// `CHECK`
    Check,
    /// `FOREIGN KEY` or `REFERENCES`
    ForeignKey,
}

/// A constraint of a table.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlConstraint {
    /// Kind.
    pub kind: SqlConstraintKind,
    /// Name, when it has one.
    pub name: Option<String>,
    /// Columns. Empty for a check of the whole row.
    pub columns: Vec<String>,
    /// Table a foreign key points to.
    pub references: Option<SqlTarget>,
}

/// What a foreign key points to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTarget {
    /// Table.
    pub table: String,
    /// Columns.
    pub columns: Vec<String>,
}

/// Use of a table or view.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlReference {
    /// Object that uses it. `None` is the file.
    pub source: Option<u32>,
    /// Name without the schema.
    pub target: String,
    /// A view or trigger body reads or writes it. Otherwise it is only named.
    pub queries: bool,
    /// Reason, for people.
    pub reason: String,
    /// Line.
    pub line: u32,
}

/// `ALTER TABLE from RENAME TO to`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlRename {
    /// Old name.
    pub from: String,
    /// New name.
    pub to: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum TokenKind {
    Word,
    /// A name in quotes: never a keyword.
    Name,
    Text,
    Sign,
}

#[derive(Clone, Copy, Debug)]
struct Token<'t> {
    kind: TokenKind,
    text: &'t str,
    start: usize,
    end: usize,
}

impl Token<'_> {
    fn is(&self, word: &str) -> bool {
        self.kind == TokenKind::Word && self.text.eq_ignore_ascii_case(word)
    }

    fn is_any(&self, words: &[&str]) -> bool {
        words.iter().any(|word| self.is(word))
    }

    fn is_sign(&self, sign: &str) -> bool {
        self.kind == TokenKind::Sign && self.text == sign
    }

    fn is_name(&self) -> bool {
        matches!(self.kind, TokenKind::Word | TokenKind::Name)
    }
}

/// Asks for the time now and then.
struct Clock<'c> {
    steps: u32,
    is_over: &'c dyn Fn() -> bool,
}

impl Clock<'_> {
    /// Steps between two looks at the time. They take well under a millisecond.
    const STEPS: u32 = 1024;

    fn tick(&mut self) -> Result<(), Stopped> {
        self.steps = self.steps.wrapping_add(1);
        if self.steps.is_multiple_of(Self::STEPS) && (self.is_over)() {
            return Err(Stopped);
        }
        Ok(())
    }
}

/// Reads one SQL file. It ends early when the time is over.
pub(crate) fn read(source: &str, is_over: &dyn Fn() -> bool) -> Result<SqlFacts, Stopped> {
    let mut clock = Clock { steps: 0, is_over };
    let lines = LineIndex::new(source);
    let (tokens, open_quote) = tokens(source, &mut clock)?;
    let (statements, open_blocks) = statements(&tokens, &mut clock)?;
    let mut reader = Reader {
        facts: SqlFacts::default(),
        lines,
        clock,
        names: FxHashMap::default(),
        seen: FxHashSet::default(),
    };
    for statement in statements {
        reader.clock.tick()?;
        reader.statement(statement)?;
    }
    let Reader {
        mut facts, lines, ..
    } = reader;
    if let Some((quote, at)) = open_quote {
        let line = lines.line(at as u32);
        facts
            .problems
            .push(format!("unterminated {quote} quote opened on line {line}"));
    } else if open_blocks > 0 {
        facts
            .problems
            .push(format!("{open_blocks} BEGIN or CASE block(s) still open"));
    } else if facts.unrecognized_statements > 0 {
        facts.problems.push(format!(
            "{} statement(s) matched no recognized SQL form",
            facts.unrecognized_statements
        ));
    }
    Ok(facts)
}

/// Tokens of a file, and a quote that is never closed.
type Tokens<'t> = (Vec<Token<'t>>, Option<(&'t str, usize)>);
/// Statements of a file, and the number of blocks that are open at its end.
type Statements<'a, 't> = (Vec<&'a [Token<'t>]>, u32);

/// Splits the text into words, names, texts and signs. Comments are left out.
fn tokens<'t>(source: &'t str, clock: &mut Clock<'_>) -> Result<Tokens<'t>, Stopped> {
    let bytes = source.as_bytes();
    let mut tokens = Vec::new();
    let mut at = 0;
    while let Some(byte) = bytes.get(at).copied() {
        let rest = source.get(at..).unwrap_or("");
        let start = at;
        clock.tick()?;
        if byte.is_ascii_whitespace() {
            at += 1;
            continue;
        }
        if rest.starts_with('\u{FEFF}') {
            // The mark that some editors put at the start of a file.
            at += '\u{FEFF}'.len_utf8();
            continue;
        }
        if rest.starts_with("--") {
            at += rest.find('\n').unwrap_or(rest.len());
            continue;
        }
        if rest.starts_with("/*") {
            let Some(length) = rest.find("*/") else {
                return Ok((tokens, Some(("/*", start))));
            };
            at += length + 2;
            continue;
        }
        if byte == b'$'
            && let Some(tag) = dollar_tag(rest)
        {
            let inner = rest.get(tag.len()..).unwrap_or("");
            let Some(length) = inner.find(tag) else {
                return Ok((tokens, Some((tag, start))));
            };
            at += tag.len() * 2 + length;
            tokens.push(Token {
                kind: TokenKind::Text,
                text: "",
                start,
                end: at,
            });
            continue;
        }
        let quoted = match byte {
            b'\'' => Some(("'", b'\'', TokenKind::Text)),
            b'"' => Some(("\"", b'"', TokenKind::Name)),
            b'`' => Some(("`", b'`', TokenKind::Name)),
            b'[' if rest
                .as_bytes()
                .get(1)
                .is_some_and(|one| one.is_ascii_alphabetic()) =>
            {
                Some(("[", b']', TokenKind::Name))
            }
            _ => None,
        };
        if let Some((quote, close, kind)) = quoted {
            let escapes = tokens.last().is_some_and(|last: &Token<'_>| {
                last.is("E") && last.end == start && close == b'\''
            });
            let Some(end) = closing(bytes, start + 1, close, escapes) else {
                return Ok((tokens, Some((quote, start))));
            };
            let text = source.get(start + 1..end).unwrap_or("");
            at = end + 1;
            tokens.push(Token {
                kind,
                text,
                start,
                end: at,
            });
            continue;
        }
        let is_word = |one: char| one.is_alphanumeric() || matches!(one, '_' | '$');
        let first = rest.chars().next().unwrap_or(' ');
        if is_word(first) {
            let length = rest.find(|one: char| !is_word(one)).unwrap_or(rest.len());
            at += length;
            let text = source.get(start..at).unwrap_or("");
            tokens.push(Token {
                kind: TokenKind::Word,
                text,
                start,
                end: at,
            });
        } else {
            at += first.len_utf8();
            let text = source.get(start..at).unwrap_or("");
            tokens.push(Token {
                kind: TokenKind::Sign,
                text,
                start,
                end: at,
            });
        }
    }
    Ok((tokens, None))
}

/// `$$` or `$name$` at the start of a text.
fn dollar_tag(text: &str) -> Option<&str> {
    let inner = text.get(1..)?;
    let length = inner.find(|one: char| !(one.is_alphanumeric() || one == '_'))?;
    let starts_well = !inner.starts_with(|one: char| one.is_ascii_digit());
    (starts_well && inner.as_bytes().get(length) == Some(&b'$')).then(|| text.get(..length + 2))?
}

/// Position of the closing quote. A doubled quote stands for itself.
fn closing(bytes: &[u8], from: usize, close: u8, escapes: bool) -> Option<usize> {
    let mut at = from;
    while let Some(byte) = bytes.get(at).copied() {
        if byte == b'\\' && escapes {
            at += 2;
        } else if byte != close {
            at += 1;
        } else if bytes.get(at + 1) == Some(&close) && close != b']' {
            at += 2;
        } else {
            return Some(at);
        }
    }
    None
}

/// Splits at semicolons outside of blocks.
fn statements<'a, 't>(
    tokens: &'a [Token<'t>],
    clock: &mut Clock<'_>,
) -> Result<Statements<'a, 't>, Stopped> {
    let mut found = Vec::new();
    let mut start = 0;
    let mut depth = 0_u32;
    for (at, token) in tokens.iter().enumerate() {
        clock.tick()?;
        let has_body = || {
            tokens.get(start).is_some_and(|first| first.is("CREATE"))
                && tokens.get(start..at).is_some_and(|head| {
                    head.iter()
                        .take(8)
                        .any(|one| one.is_any(&["TRIGGER", "PROCEDURE", "FUNCTION"]))
                })
        };
        if token.is("CASE") {
            let closes = at.checked_sub(1).and_then(|at| tokens.get(at));
            if !closes.is_some_and(|before| before.is("END")) {
                depth += 1;
            }
        } else if token.is("BEGIN") && has_body() {
            depth += 1;
        } else if token.is("END") {
            // `END IF` and the like close words that open nothing here.
            let of_other = tokens
                .get(at + 1)
                .is_some_and(|next| next.is_any(&["IF", "WHILE", "LOOP", "REPEAT", "FOR"]));
            if !of_other {
                depth = depth.saturating_sub(1);
            }
        } else if token.is_sign(";") && depth == 0 {
            found.extend(tokens.get(start..at).filter(|one| !one.is_empty()));
            start = at + 1;
        }
    }
    found.extend(tokens.get(start..).filter(|one| !one.is_empty()));
    Ok((found, depth))
}

/// Statements that change no schema, or none that is shown.
const KNOWN: &[&str] = &[
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "REPLACE",
    "WITH",
    "MERGE",
    "VALUES",
    "BEGIN",
    "COMMIT",
    "END",
    "ROLLBACK",
    "SAVEPOINT",
    "RELEASE",
    "START",
    "PRAGMA",
    "SET",
    "VACUUM",
    "ANALYZE",
    "REINDEX",
    "EXPLAIN",
    "ATTACH",
    "DETACH",
    "USE",
    "GRANT",
    "REVOKE",
    "COMMENT",
    "COPY",
    "TRUNCATE",
    "LOCK",
    "UNLOCK",
    "SHOW",
];

/// Words between `CREATE` and the kind of the object.
const CREATE_WORDS: &[&str] = &[
    "OR",
    "REPLACE",
    "TEMP",
    "TEMPORARY",
    "UNLOGGED",
    "GLOBAL",
    "LOCAL",
    "MATERIALIZED",
    "CONSTRAINT",
    "RECURSIVE",
];

/// Reads tokens one after the other.
#[derive(Clone, Copy)]
struct Cursor<'a, 't> {
    tokens: &'a [Token<'t>],
    at: usize,
}

impl<'a, 't> Cursor<'a, 't> {
    fn peek(&self) -> Option<&'a Token<'t>> {
        self.tokens.get(self.at)
    }

    fn take(&mut self) -> Option<&'a Token<'t>> {
        let token = self.tokens.get(self.at);
        self.at += 1;
        token
    }

    fn accept(&mut self, word: &str) -> bool {
        let fits = self.peek().is_some_and(|token| token.is(word));
        self.at += usize::from(fits);
        fits
    }

    fn accept_any(&mut self, words: &[&str]) -> bool {
        let fits = self.peek().is_some_and(|token| token.is_any(words));
        self.at += usize::from(fits);
        fits
    }

    fn accept_if_exists(&mut self) {
        if self.accept("IF") {
            self.accept("NOT");
            self.accept("EXISTS");
        }
    }

    /// Reads `schema.name` and gives `name`.
    fn name(&mut self) -> Option<&'t str> {
        let mut name = self.take().filter(|token| token.is_name())?.text;
        while self.peek().is_some_and(|token| token.is_sign(".")) {
            self.at += 1;
            name = self.take().filter(|token| token.is_name())?.text;
        }
        Some(name)
    }

    /// Reads a list in parentheses and gives its items.
    fn list(&mut self) -> Option<Vec<&'a [Token<'t>]>> {
        if !self.peek()?.is_sign("(") {
            return None;
        }
        let start = self.at + 1;
        let mut items = Vec::new();
        let mut from = start;
        let mut depth = 0_u32;
        while let Some(token) = self.take() {
            if token.is_sign("(") {
                depth += 1;
            } else if token.is_sign(")") {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            } else if token.is_sign(",") && depth == 1 {
                items.extend(self.tokens.get(from..self.at - 1));
                from = self.at;
            }
        }
        let end = if depth == 0 {
            self.at.saturating_sub(1)
        } else {
            self.tokens.len()
        };
        items.extend(self.tokens.get(from..end));
        items.retain(|item| !item.is_empty());
        Some(items)
    }

    /// Reads `(a, b DESC)` and gives the plain names.
    fn columns(&mut self) -> Vec<String> {
        let items = self.list().unwrap_or_default();
        items
            .into_iter()
            .filter(|item| !item.get(1).is_some_and(|next| next.is_sign("(")))
            .filter_map(|item| item.first().filter(|first| first.is_name()))
            .map(|name| name.text.to_owned())
            .collect()
    }
}

struct Reader<'c> {
    facts: SqlFacts,
    lines: LineIndex,
    clock: Clock<'c>,
    /// How many objects of a kind have a name.
    names: FxHashMap<(SqlKind, String), u32>,
    /// What an object refers to already.
    seen: FxHashSet<(u32, String, String)>,
}

impl Reader<'_> {
    fn statement(&mut self, tokens: &[Token<'_>]) -> Result<(), Stopped> {
        let mut cursor = Cursor { tokens, at: 0 };
        let Some(first) = cursor.take() else {
            return Ok(());
        };
        let is_known = if first.is("CREATE") {
            self.create(tokens, cursor)?.is_some()
        } else if first.is("ALTER") {
            self.alter(cursor).is_some()
        } else if first.is("DROP") {
            self.drop(cursor).is_some()
        } else {
            first.is_any(KNOWN)
        };
        if !is_known {
            self.facts.unrecognized_statements += 1;
        }
        Ok(())
    }

    fn line(&self, token: &Token<'_>) -> u32 {
        self.lines.line(token.start as u32)
    }

    fn refer(&mut self, source: Option<u32>, target: &str, queries: bool, reason: &str, line: u32) {
        // Each change of a migration stands for itself.
        let is_new = source.is_none_or(|source| {
            self.seen
                .insert((source, target.to_owned(), reason.to_owned()))
        });
        if is_new {
            let (target, reason) = (target.to_owned(), reason.to_owned());
            self.facts.references.push(SqlReference {
                source,
                target,
                queries,
                reason,
                line,
            });
        }
    }

    fn object(&mut self, kind: SqlKind, name: &str, tokens: &[Token<'_>]) -> (u32, SqlObject) {
        let escaped = escape_part(name).unwrap_or_else(|| name.to_owned());
        let plain = format!("{}:{escaped}", kind.as_str());
        let taken = self
            .names
            .get(&(kind, name.to_owned()))
            .copied()
            .unwrap_or(0);
        let part = if taken == 0 {
            plain
        } else {
            format!("{plain}~{}", taken + 1)
        };
        let object = SqlObject {
            sql_kind: kind,
            name: name.to_owned(),
            part,
            start_line: tokens.first().map_or(1, |token| self.line(token)),
            end_line: tokens.last().map_or(1, |token| self.line(token)),
            columns: Vec::new(),
            constraints: Vec::new(),
            table: None,
            unique: false,
            event: None,
            module: None,
        };
        (self.facts.objects.len() as u32, object)
    }

    fn add(&mut self, object: SqlObject) {
        let name = (object.sql_kind, object.name.clone());
        *self.names.entry(name).or_insert(0) += 1;
        self.facts.objects.push(object);
    }

    /// Reads `CREATE ...`. `None` when no rule knows it.
    fn create(
        &mut self,
        tokens: &[Token<'_>],
        cursor: Cursor<'_, '_>,
    ) -> Result<Option<()>, Stopped> {
        match self.create_object(tokens, cursor) {
            Some(Some((index, query, reason))) => self.body(index, query, reason).map(Some),
            Some(None) => Ok(Some(())),
            None => Ok(None),
        }
    }

    /// Adds the object. The second level holds a query that is left to read,
    /// with its object and the reason of what it refers to.
    fn create_object<'a, 't>(
        &mut self,
        tokens: &[Token<'_>],
        mut cursor: Cursor<'a, 't>,
    ) -> Option<Option<(u32, Cursor<'a, 't>, &'static str)>> {
        while cursor.accept_any(CREATE_WORDS) {}
        let unique = cursor.accept("UNIQUE");
        let is_virtual = cursor.accept("VIRTUAL");
        let kind = cursor.take()?;
        if kind.is("TABLE") {
            cursor.accept_if_exists();
            self.create_table(tokens, cursor, is_virtual)
        } else if kind.is("VIEW") {
            cursor.accept_if_exists();
            let name = cursor.name()?;
            let (index, mut object) = self.object(SqlKind::View, name, tokens);
            object.columns = cursor.columns();
            self.add(object);
            Some(Some((index, cursor, "view selects from")))
        } else if kind.is("INDEX") {
            cursor.accept("CONCURRENTLY");
            cursor.accept_if_exists();
            let name = cursor.name()?;
            cursor.accept("ON").then_some(())?;
            cursor.accept("ONLY");
            let line = self.line(cursor.peek()?);
            let table = cursor.name()?;
            if cursor.accept("USING") {
                cursor.take();
            }
            let (index, mut object) = self.object(SqlKind::Index, name, tokens);
            object.columns = cursor.columns();
            object.unique = unique;
            object.table = Some(table.to_owned());
            self.add(object);
            self.refer(Some(index), table, false, "index on table", line);
            Some(None)
        } else if kind.is("TRIGGER") {
            cursor.accept_if_exists();
            self.create_trigger(tokens, cursor)
        } else {
            kind.is_any(&["SCHEMA", "EXTENSION", "DATABASE"])
                .then_some(None)
        }
    }

    fn create_table<'a, 't>(
        &mut self,
        tokens: &[Token<'_>],
        mut cursor: Cursor<'a, 't>,
        is_virtual: bool,
    ) -> Option<Option<(u32, Cursor<'a, 't>, &'static str)>> {
        let name = cursor.name()?;
        let (index, mut object) = self.object(SqlKind::Table, name, tokens);
        if is_virtual {
            cursor.accept("USING").then_some(())?;
            object.module = cursor.name().map(str::to_owned);
            for item in cursor.list().unwrap_or_default() {
                let is_option = item.get(1).is_some_and(|next| next.is_sign("="));
                if let Some(first) = item.first().filter(|first| first.is_name() && !is_option) {
                    object.columns.push(first.text.to_owned());
                }
            }
            self.add(object);
            return Some(None);
        }
        let mut targets = Vec::new();
        for item in cursor.list().unwrap_or_default() {
            self.table_item(&mut object, item, &mut targets);
        }
        self.add(object);
        for (target, line) in targets {
            self.refer(Some(index), &target, false, "foreign key references", line);
        }
        // `CREATE TABLE a AS SELECT ...`, perhaps with options before `AS`.
        while let Some(token) = cursor.take() {
            let goes_on = cursor.peek().is_some_and(|next| {
                next.is_sign("(") || next.is_any(&["SELECT", "WITH", "VALUES", "TABLE"])
            });
            if token.is("AS") && goes_on {
                return Some(Some((index, cursor, "table selects from")));
            }
        }
        Some(None)
    }

    /// Reads a column or a constraint of a table.
    fn table_item(
        &self,
        object: &mut SqlObject,
        item: &[Token<'_>],
        targets: &mut Vec<(String, u32)>,
    ) {
        let mut cursor = Cursor {
            tokens: item,
            at: 0,
        };
        let Some(first) = cursor.peek().copied() else {
            return;
        };
        let is_constraint = first.is_any(&["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"])
            || (first.is_any(&["EXCLUDE", "LIKE"]) && item.len() > 1);
        let opens = |at: usize| item.get(at).is_some_and(|one| one.is_sign("("));
        // `KEY name (a)` of MySQL, but not a column with the name `key`.
        let is_index = first.is_any(&["KEY", "INDEX", "FULLTEXT", "SPATIAL"])
            && (opens(1)
                || (opens(2)
                    && !item.get(1).is_some_and(|one| {
                        one.is_any(&["CHAR", "VARCHAR", "INT", "DECIMAL", "NUMERIC", "BINARY"])
                    })));
        if is_index {
            return;
        }
        let column = if is_constraint {
            None
        } else {
            cursor.at += 1;
            if !first.is_name() {
                return;
            }
            object.columns.push(first.text.to_owned());
            Some(first.text)
        };
        self.constraints(object, cursor, column, targets);
    }

    fn constraints(
        &self,
        object: &mut SqlObject,
        mut cursor: Cursor<'_, '_>,
        column: Option<&str>,
        targets: &mut Vec<(String, u32)>,
    ) {
        let own: Vec<String> = column.map(str::to_owned).into_iter().collect();
        let mut name = None;
        let mut foreign = None;
        while let Some(token) = cursor.take() {
            let mut add = |kind, columns, references| {
                let name = name.take();
                object.constraints.push(SqlConstraint {
                    kind,
                    name,
                    columns,
                    references,
                });
            };
            if token.is("CONSTRAINT") {
                name = cursor.name().map(str::to_owned);
            } else if token.is("PRIMARY") && cursor.accept("KEY") {
                let columns = if column.is_some() {
                    own.clone()
                } else {
                    cursor.columns()
                };
                add(SqlConstraintKind::PrimaryKey, columns, None);
            } else if token.is("UNIQUE") {
                cursor.accept_any(&["KEY", "INDEX"]);
                let is_named = cursor.peek().is_some_and(Token::is_name);
                if column.is_none() && is_named {
                    cursor.at += 1;
                }
                let columns = if column.is_some() {
                    own.clone()
                } else {
                    cursor.columns()
                };
                add(SqlConstraintKind::Unique, columns, None);
            } else if token.is("CHECK") {
                cursor.list();
                add(SqlConstraintKind::Check, own.clone(), None);
            } else if token.is("FOREIGN") && cursor.accept("KEY") {
                if cursor.peek().is_some_and(Token::is_name) {
                    cursor.at += 1;
                }
                foreign = Some(cursor.columns());
            } else if token.is("REFERENCES") {
                let line = self.line(token);
                let Some(table) = cursor.name() else { continue };
                let columns = cursor.columns();
                targets.push((table.to_owned(), line));
                let target = SqlTarget {
                    table: table.to_owned(),
                    columns,
                };
                let columns = foreign.take().unwrap_or_else(|| own.clone());
                add(SqlConstraintKind::ForeignKey, columns, Some(target));
            } else if token.is_sign("(") {
                // Arguments of a type or default.
                cursor.at -= 1;
                cursor.list();
            }
        }
    }

    fn create_trigger<'a, 't>(
        &mut self,
        tokens: &[Token<'_>],
        mut cursor: Cursor<'a, 't>,
    ) -> Option<Option<(u32, Cursor<'a, 't>, &'static str)>> {
        let name = cursor.name()?;
        let mut words = Vec::new();
        while let Some(token) = cursor.take() {
            if token.is("ON") {
                break;
            }
            words.push(token.text);
        }
        let line = self.line(cursor.peek()?);
        let table = cursor.name()?;
        let (index, mut object) = self.object(SqlKind::Trigger, name, tokens);
        object.table = Some(table.to_owned());
        object.event = Some(words.join(" ").replace(" ,", ","));
        self.add(object);
        self.refer(Some(index), table, false, "trigger fires on table", line);
        Some(Some((index, cursor, "trigger body reads or writes")))
    }

    /// Finds the tables that a query or trigger body names.
    fn body(
        &mut self,
        index: u32,
        mut cursor: Cursor<'_, '_>,
        reason: &str,
    ) -> Result<(), Stopped> {
        let tokens = cursor.tokens;
        let parts = self.query_parts(tokens)?;
        let mut functions: Vec<bool> = Vec::new();
        while let Some(token) = cursor.take() {
            self.clock.tick()?;
            let before = cursor.at.checked_sub(2).and_then(|at| tokens.get(at));
            if token.is_sign("(") {
                // `EXTRACT(year FROM day)` reads no table.
                let words = ["EXTRACT", "TRIM", "SUBSTRING", "OVERLAY", "POSITION"];
                functions.push(before.is_some_and(|before| before.is_any(&words)));
                continue;
            }
            if token.is_sign(")") {
                functions.pop();
                continue;
            }
            let is_source = token.is_any(&["FROM", "JOIN", "INTO"])
                && !functions.last().copied().unwrap_or(false)
                && !before.is_some_and(|before| before.is("DISTINCT"));
            let is_update = token.is("UPDATE")
                && !before.is_some_and(|before| before.is_any(&["ON", "DO", "FOR"]))
                && !cursor
                    .peek()
                    .is_some_and(|next| next.is_any(&["SET", "OF"]));
            if !is_source && !is_update {
                continue;
            }
            if is_update && cursor.accept("OR") {
                cursor.take();
            }
            loop {
                cursor.accept_any(&["ONLY", "LATERAL"]);
                let Some(next) = cursor.peek().filter(|next| next.is_name()) else {
                    break;
                };
                let line = self.line(next);
                let Some(name) = cursor.name() else { break };
                let is_call = cursor.peek().is_some_and(|next| next.is_sign("("));
                let is_part = parts.contains(&name.to_ascii_lowercase());
                let is_call = is_call && !token.is("INTO");
                if !is_call && !is_part && !next.is("SELECT") {
                    self.refer(Some(index), name, true, reason, line);
                }
                // `FROM a x, b y` names more than one.
                if !token.is("FROM") || is_call {
                    break;
                }
                cursor.accept("AS");
                let has_alias = cursor.peek().is_some_and(Token::is_name)
                    && cursor
                        .tokens
                        .get(cursor.at + 1)
                        .is_some_and(|next| next.is_sign(","));
                cursor.at += usize::from(has_alias);
                if !cursor.peek().is_some_and(|next| next.is_sign(",")) {
                    break;
                }
                cursor.at += 1;
            }
        }
        Ok(())
    }

    /// Names that `WITH` gives to parts of a query, in small letters. They are
    /// no tables: `a AS (...)`, `a (b, c) AS (...)`.
    fn query_parts(&mut self, tokens: &[Token<'_>]) -> Result<FxHashSet<String>, Stopped> {
        let mut parts = FxHashSet::default();
        let mut open = Vec::new();
        // Where the list began that ended right before the current token.
        let mut list = None;
        for (at, token) in tokens.iter().enumerate() {
            self.clock.tick()?;
            let starts_part = token.is("AS")
                && tokens
                    .get(at + 1)
                    .is_some_and(|next| next.is_sign("(") || next.is_any(&["MATERIALIZED", "NOT"]));
            if starts_part {
                let name = list
                    .unwrap_or(at)
                    .checked_sub(1)
                    .and_then(|at| tokens.get(at));
                parts.extend(
                    name.filter(|name| name.is_name())
                        .map(|name| name.text.to_ascii_lowercase()),
                );
            }
            list = None;
            if token.is_sign("(") {
                open.push(at);
            } else if token.is_sign(")") {
                list = open.pop();
            }
        }
        Ok(parts)
    }

    fn alter(&mut self, mut cursor: Cursor<'_, '_>) -> Option<()> {
        if !cursor.accept("TABLE") {
            return None;
        }
        cursor.accept_if_exists();
        cursor.accept("ONLY");
        let line = self.line(cursor.peek()?);
        let table = cursor.name()?;
        let mut next = Some(cursor);
        while let Some(mut cursor) = next.take() {
            self.added_constraint(table, cursor);
            let action = self.alter_action(table, &mut cursor)?;
            self.refer(
                None,
                table,
                false,
                &format!("migration: ALTER TABLE {action}"),
                line,
            );
            // What an added constraint or column points to.
            let mut depth = 0_u32;
            while let Some(token) = cursor.take() {
                if token.is("REFERENCES") {
                    let line = self.line(token);
                    let target = cursor.name()?;
                    self.refer(
                        None,
                        target,
                        false,
                        "migration: foreign key references",
                        line,
                    );
                } else if token.is_sign("(") {
                    depth += 1;
                } else if token.is_sign(")") {
                    depth = depth.saturating_sub(1);
                } else if token.is_sign(",") && depth == 0 {
                    next = Some(cursor);
                    break;
                }
            }
        }
        Some(())
    }

    /// `ADD CONSTRAINT name ...` makes an object of its own.
    fn added_constraint(&mut self, table: &str, mut cursor: Cursor<'_, '_>) {
        if !cursor.accept("ADD") || !cursor.peek().is_some_and(|one| one.is("CONSTRAINT")) {
            return;
        }
        // Up to the comma in front of the next action.
        let (mut depth, mut end) = (0_u32, cursor.at);
        while let Some(token) = cursor.tokens.get(end) {
            if token.is_sign("(") {
                depth += 1;
            } else if token.is_sign(")") {
                depth = depth.saturating_sub(1);
            } else if token.is_sign(",") && depth == 0 {
                break;
            }
            end += 1;
        }
        let tokens = &cursor.tokens[cursor.at..end];
        let own = Cursor { tokens, at: 0 };
        let mut named = Cursor { tokens, at: 1 };
        let Some(name) = named.name() else { return };
        let (index, mut object) = self.object(SqlKind::Constraint, name, tokens);
        let mut targets = Vec::new();
        self.constraints(&mut object, own, None, &mut targets);
        object.table = Some(table.to_owned());
        let line = object.start_line;
        self.add(object);
        self.refer(Some(index), table, false, "constraint on table", line);
        for (target, line) in targets {
            self.refer(Some(index), &target, false, "foreign key references", line);
        }
    }

    /// Reads what an `ALTER TABLE` does, as far as its name goes.
    fn alter_action(&mut self, table: &str, cursor: &mut Cursor<'_, '_>) -> Option<String> {
        let verb = cursor.take()?.text.to_ascii_uppercase();
        let object = cursor.peek()?;
        if verb == "RENAME" {
            if cursor.accept("TO") {
                let to = cursor.name()?.to_owned();
                self.facts.renames.push(SqlRename {
                    from: table.to_owned(),
                    to,
                });
                return Some("RENAME TO".to_owned());
            }
            return Some("RENAME COLUMN".to_owned());
        }
        let words = [
            "COLUMN",
            "CONSTRAINT",
            "INDEX",
            "KEY",
            "PRIMARY",
            "FOREIGN",
            "UNIQUE",
            "CHECK",
        ];
        let is_named = object.is_any(&words);
        match verb.as_str() {
            "ADD" | "DROP" | "ALTER" | "MODIFY" | "CHANGE" if is_named => {
                let word = object.text.to_ascii_uppercase();
                let word = match word.as_str() {
                    "PRIMARY" | "FOREIGN" | "UNIQUE" | "CHECK" => "CONSTRAINT",
                    other => other,
                };
                Some(format!("{verb} {word}"))
            }
            "ADD" | "DROP" | "ALTER" | "MODIFY" | "CHANGE" => Some(format!("{verb} COLUMN")),
            _ => Some(verb),
        }
    }

    fn drop(&mut self, mut cursor: Cursor<'_, '_>) -> Option<()> {
        cursor.accept("MATERIALIZED");
        let kind = cursor.take()?;
        let word = if kind.is("TABLE") {
            "TABLE"
        } else if kind.is("VIEW") {
            "VIEW"
        } else {
            // The table of a dropped index or trigger is not named.
            return kind
                .is_any(&["INDEX", "TRIGGER", "SCHEMA", "EXTENSION"])
                .then_some(());
        };
        cursor.accept_if_exists();
        loop {
            let line = self.line(cursor.peek()?);
            let name = cursor.name()?;
            self.refer(None, name, false, &format!("migration: DROP {word}"), line);
            if !cursor.peek().is_some_and(|next| next.is_sign(",")) {
                return Some(());
            }
            cursor.at += 1;
        }
    }
}
