//! Small work on text: places, ids, comments and written types.

use crate::facts::Place;

/// Longest sentence kept from a comment, in characters.
const DOC_LIMIT: usize = 200;

/// Finds lines and UTF-16 offsets for byte offsets.
pub(crate) struct LineIndex {
    /// First byte of each line.
    starts: Vec<u32>,
    /// After each character outside ASCII: its end, and by how much UTF-16
    /// offsets are behind byte offsets from there on.
    wide: Vec<(u32, u32)>,
}

impl LineIndex {
    pub(crate) fn new(source: &str) -> Self {
        let mut starts = vec![0];
        starts.extend(
            source
                .bytes()
                .enumerate()
                .filter(|(_, byte)| *byte == b'\n')
                .map(|(at, _)| at as u32 + 1),
        );
        let mut wide = Vec::new();
        if !source.is_ascii() {
            let mut behind = 0;
            for (at, one) in source.char_indices().filter(|(_, one)| !one.is_ascii()) {
                behind += (one.len_utf8() - one.len_utf16()) as u32;
                wide.push(((at + one.len_utf8()) as u32, behind));
            }
        }
        Self { starts, wide }
    }

    /// Line of a byte, from 1.
    pub(crate) fn line(&self, byte: u32) -> u32 {
        self.starts.partition_point(|start| *start <= byte) as u32
    }

    pub(crate) fn utf16(&self, byte: u32) -> u32 {
        let passed = self.wide.partition_point(|(end, _)| *end <= byte);
        let behind = passed
            .checked_sub(1)
            .and_then(|at| self.wide.get(at))
            .map_or(0, |one| one.1);
        byte - behind
    }

    pub(crate) fn place(&self, start: u32, end: u32) -> Place {
        let line = self.line(start);
        let first = self.starts.get(line as usize - 1).copied().unwrap_or(0);
        let from = self.utf16(start);
        Place {
            start: from,
            end: self.utf16(end),
            line,
            column: from - self.utf16(first),
        }
    }
}

/// Escapes one step of a qualified name. `None` when it can stay as it is.
///
/// Without this a property named `"x~2"` would look like a numbered symbol.
pub(crate) fn escape_part(text: &str) -> Option<String> {
    let special = |one: char| matches!(one, '%' | '.' | ':' | '~' | '<');
    if !text.contains(special) {
        return None;
    }
    let mut escaped = String::with_capacity(text.len() + 8);
    for one in text.chars() {
        match one {
            '%' => escaped.push_str("%25"),
            '.' => escaped.push_str("%2E"),
            ':' => escaped.push_str("%3A"),
            '~' => escaped.push_str("%7E"),
            '<' => escaped.push_str("%3C"),
            other => escaped.push(other),
        }
    }
    Some(escaped)
}

/// First sentence of a comment or docstring, without its marks.
pub(crate) fn first_sentence(comment: &str) -> Option<String> {
    let mut sentence = String::new();
    for line in comment.lines() {
        let line = line
            .trim()
            .trim_end_matches("*/")
            .trim_start_matches(['/', '*', '!', '#', '"', '\''])
            .trim_end_matches(['"', '\''])
            .trim();
        if line.is_empty() || line.starts_with('@') {
            if sentence.is_empty() && !line.starts_with('@') {
                continue;
            }
            break;
        }
        if !sentence.is_empty() {
            sentence.push(' ');
        }
        sentence.push_str(line);
        if let Some(end) = sentence_end(&sentence) {
            sentence.truncate(end);
            break;
        }
        if sentence.len() > DOC_LIMIT * 4 {
            break;
        }
    }
    let has_words = sentence.chars().any(char::is_alphanumeric);
    has_words.then(|| sentence.chars().take(DOC_LIMIT).collect())
}

fn sentence_end(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    bytes.iter().enumerate().find_map(|(at, byte)| {
        let closes = matches!(byte, b'.' | b'!' | b'?')
            && bytes.get(at + 1).is_none_or(u8::is_ascii_whitespace);
        // "e.g. this" and "i.e. that" do not end a sentence.
        let short = bytes.get(..at).is_some_and(|before| {
            before.ends_with(b"e.g") || before.ends_with(b"i.e") || before.ends_with(b"vs")
        });
        (closes && !short).then_some(at + 1)
    })
}

/// Name of a written type without references, modifiers and type arguments.
/// `None` for lists, functions and types put together from several others.
pub(crate) fn type_name(written: &str) -> Option<&str> {
    let mut text = written.trim().trim_start_matches(':').trim();
    if text.contains('|') {
        let mut real = text
            .split('|')
            .map(str::trim)
            .filter(|one| !matches!(*one, "" | "null" | "undefined" | "None"));
        text = real.next()?;
        if real.next().is_some() {
            return None;
        }
    }
    for wrapper in ["Optional[", "Readonly<", "Partial<"] {
        if let Some(inner) = text.strip_prefix(wrapper) {
            text = inner.trim_end_matches([']', '>']);
        }
    }
    loop {
        let before = text;
        text = text.trim_start_matches(['&', '*', '"', '\'']).trim_start();
        for word in [
            "mut ",
            "const ",
            "readonly ",
            "dyn ",
            "impl ",
            "struct ",
            "final ",
            "static ",
        ] {
            text = text.strip_prefix(word).unwrap_or(text);
        }
        // A lifetime: its quote is gone already.
        if before.starts_with("&'")
            && let Some((_, rest)) = text.split_once(' ')
        {
            text = rest;
        }
        if text == before {
            break;
        }
    }
    let end = text
        .find(|one: char| !(one.is_alphanumeric() || matches!(one, '_' | '$' | '.' | ':' | '\\')))
        .unwrap_or(text.len());
    let name = text.get(..end)?.trim_end_matches(':');
    let rest = text.get(end..)?.trim_start();
    let starts_well = name.starts_with(|one: char| one.is_alphabetic() || matches!(one, '_' | '$'));
    let is_single = rest.is_empty() || rest.starts_with(['<', '*', '&', '?', '"', '\'', '=']);
    let is_list = rest.trim_end().ends_with("[]");
    (starts_well && is_single && !is_list && !rest.starts_with("=>")).then_some(name)
}

/// Types around the value that a caller works with: one that waits is taken out
/// with `await`, and a good result with `?`.
const RESULT_WRAPPERS: &[&str] = &[
    "Promise<",
    "PromiseLike<",
    "Awaitable[",
    "Coroutine[",
    "Result<",
    "io::Result<",
    "anyhow::Result<",
    "Option<",
];

/// Name of the type that a call gives, from the written result.
pub(crate) fn returned_type(written: &str) -> Option<&str> {
    let text = written.trim();
    let inner = RESULT_WRAPPERS
        .iter()
        .find_map(|wrapper| text.strip_prefix(wrapper));
    let Some(inner) = inner else {
        return type_name(text);
    };
    let inner = inner.strip_suffix(['>', ']']).unwrap_or(inner);
    type_name(inner.split(',').next().unwrap_or(inner))
}

/// The same for Go. By custom the first of several results is the one that
/// matters, and a result can have a name.
pub(crate) fn first_result(written: &str) -> Option<&str> {
    let text = written.trim();
    let Some(list) = text.strip_prefix('(') else {
        return bracket_type_name(text);
    };
    let first = list.split([',', ')']).next()?.trim();
    bracket_type_name(first.rsplit(' ').next().unwrap_or(first))
}

/// The same for languages that write type arguments in square brackets.
pub(crate) fn bracket_type_name(written: &str) -> Option<&str> {
    let text = written.trim().trim_start_matches(['*', '&', ' ']);
    match text.split_once('[') {
        Some((name, _)) if !matches!(name, "" | "map" | "Optional") => type_name(name),
        _ => type_name(text),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_count_utf16_units() {
        let source = "a\n/*\u{1F331}\u{8CC7}*/ b\n";
        let lines = LineIndex::new(source);
        let b = source.find('b').unwrap_or_default() as u32;
        assert_eq!(
            lines.place(b, b + 1),
            Place {
                start: 10,
                end: 11,
                line: 2,
                column: 8
            }
        );
        assert_eq!(lines.line(0), 1);
    }

    #[test]
    fn parts_are_escaped() {
        assert_eq!(escape_part("plain"), None);
        assert_eq!(
            escape_part("<a.b:c~2%"),
            Some("%3Ca%2Eb%3Ac%7E2%25".to_owned())
        );
    }

    #[test]
    fn the_first_sentence_is_taken() {
        let sentence = |text| first_sentence(text).unwrap_or_default();
        assert_eq!(
            sentence("/**\n * Reads it, e.g. twice. More.\n */"),
            "Reads it, e.g. twice."
        );
        assert_eq!(sentence("/// Two\n/// lines"), "Two lines");
        assert_eq!(
            sentence("\"\"\"Doc of v1.2 here.\"\"\""),
            "Doc of v1.2 here."
        );
        assert_eq!(sentence("/** @internal */"), "");
        assert_eq!(sentence("// ------"), "");
    }

    #[test]
    fn types_are_cut_to_their_name() {
        assert_eq!(type_name(": Promise<User>"), Some("Promise"));
        assert_eq!(type_name("User | undefined"), Some("User"));
        assert_eq!(type_name("&'a mut Repo<T>"), Some("Repo"));
        assert_eq!(type_name("*Repo"), Some("Repo"));
        assert_eq!(type_name("Optional[User]"), Some("User"));
        assert_eq!(type_name("pkg.User"), Some("pkg.User"));
        assert_eq!(type_name("User[]"), None);
        assert_eq!(type_name("[]User"), None);
        assert_eq!(type_name("A | B"), None);
        assert_eq!(type_name("(a: string) => void"), None);
        assert_eq!(returned_type("Promise<User>"), Some("User"));
        assert_eq!(returned_type("Result<Self, Error>"), Some("Self"));
        assert_eq!(returned_type("Promise<User[]>"), None);
        assert_eq!(returned_type("Promise<A | B>"), None);
        assert_eq!(first_result("(*Shop, error)"), Some("Shop"));
        assert_eq!(first_result("(shop *a.Shop, err error)"), Some("a.Shop"));
        assert_eq!(first_result("[]Shop"), None);
        assert_eq!(bracket_type_name("*Repo[K, V]"), Some("Repo"));
        assert_eq!(bracket_type_name("Optional[User]"), Some("User"));
        assert_eq!(bracket_type_name("map[string]User"), None);
        assert_eq!(bracket_type_name("[]User"), None);
        assert_eq!(bracket_type_name("func(a [3]int)"), None);
    }
}
