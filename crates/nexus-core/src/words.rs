//! Words of files that were not read whole, and whether a name may be used there.
//!
//! A wrong "no" hides the use of a name, and a wrong "maybe" only makes an
//! answer less certain. So "no" needs a proof: the file is text whose words are
//! all known, no escape or sign of its language can write the name in another
//! way, and no word or joined part fits. Whatever this module cannot rule out
//! makes the whole file unknown, and every name "maybe".

use std::borrow::Cow;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};

use crate::evidence::is_page;
use crate::languages::ending;

/// A file that is too large is read in pieces of this size.
const PIECE_BYTES: u64 = 256 * 1024;
/// Memory for the words of one such file. Code holds far fewer.
const MAX_WORD_BYTES: usize = 32 * 1024 * 1024;
/// Stands for bytes that are no UTF-8.
const UNREADABLE: char = '\u{FFFD}';
/// A piece may end behind one of these: no escape goes on behind them.
const PIECE_ENDS: &[u8] = b";,()=>";

/// What is known about the words of a file that was not read whole.
///
/// A name that stands in such a file may be used there without anyone seeing
/// how. In prose and settings it may only be mentioned: the role of the file
/// tells them apart.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Words {
    /// The facts cover the file, or it is no place for names of code.
    Complete,
    /// Nothing is known: the file could use any name. Its words could not be
    /// read, or they could be written in a way that is not followed here.
    Unknown,
    /// Every word of the file once, in small letters and without `_`, sorted.
    /// Ask with [`Words::may_hold`] and not for a word.
    Listed(Vec<Box<str>>),
}

impl Words {
    /// Words of a text that was read.
    pub(crate) fn of(path: &str, text: &str) -> Self {
        let mut found = Collector::new(path);
        match found.add(text) {
            Some(()) => found.finish(),
            None => Self::Unknown,
        }
    }

    /// Words of a file that is too large to be parsed, read piece by piece.
    /// Unknown when it cannot be read, when the time is over, or when the words
    /// themselves would take too much memory.
    pub(crate) fn of_large(path: &str, file: &Path, is_over: &dyn Fn() -> bool) -> Self {
        Self::read_large(path, file, is_over).unwrap_or(Self::Unknown)
    }

    fn read_large(path: &str, file: &Path, is_over: &dyn Fn() -> bool) -> Option<Self> {
        let mut file = File::open(file).ok()?;
        let mut found = Collector::new(path);
        // What was read and not looked at: a word may go on in the next piece.
        let mut open = Vec::new();
        loop {
            if is_over() || found.held + open.len() > MAX_WORD_BYTES {
                return None;
            }
            let before = open.len();
            let count = file
                .by_ref()
                .take(PIECE_BYTES)
                .read_to_end(&mut open)
                .ok()?;
            let is_end = |at: &usize| PIECE_ENDS.contains(&open[*at]) && open[*at - 1] != b'\\';
            let length = if count == 0 {
                open.len()
            } else {
                let last = (before.max(1)..open.len()).rev().find(is_end);
                last.map_or(0, |at| at + 1)
            };
            found.add(&String::from_utf8_lossy(&open[..length]))?;
            if count == 0 {
                return Some(found.finish());
            }
            open.drain(..length);
        }
    }

    /// Says whether the file could use a name in a way that no fact shows. Names
    /// that are put together while a program is built or runs cannot be seen.
    #[must_use]
    pub fn may_hold(&self, name: &str) -> bool {
        let words = match self {
            Self::Complete => return false,
            Self::Unknown => return true,
            Self::Listed(words) => words,
        };
        // Outside of ASCII one letter can have several forms, and languages
        // differ in which of them are the same.
        if !name.is_ascii() || is_never_written(name) {
            return true;
        }
        let holds = |part: &str| {
            let part = folded(part);
            words.binary_search_by(|word| (**word).cmp(&*part)).is_ok()
        };
        // `r#name` may be written without its mark where the word is free.
        let is_raw = name.contains("r#");
        words_in(name).all(|part| {
            holds(part)
                || is_implied(part)
                || (is_raw && part == "r")
                || property_of(part).is_some_and(holds)
        })
    }
}

/// Generated and escaped names, destructors and operators: no use writes them.
fn is_never_written(name: &str) -> bool {
    name.contains(['<', '%', '~', '\\']) || words_in(name).any(|part| part == "operator")
}

/// Parts of a name that a use need not write: `import a` takes the default of a
/// module, `new A()` calls a constructor, and `__a` is `_A__a` outside of `A`.
fn is_implied(part: &str) -> bool {
    matches!(
        part,
        "default" | "constructor" | "initialize" | "self" | "super" | "crate"
    ) || part.starts_with("__")
}

/// The property `name` behind `getName`: some languages write one for the other.
fn property_of(part: &str) -> Option<&str> {
    ["get", "set", "is", "has"]
        .iter()
        .filter_map(|front| part.strip_prefix(front))
        .find(|rest| rest.starts_with(|one: char| one.is_uppercase()))
}

fn is_part_of_word(one: char) -> bool {
    one.is_alphanumeric() || one == '_'
}

fn is_ascii_part(one: char) -> bool {
    one.is_ascii_alphanumeric() || one == '_'
}

/// Says whether a character with this number could stand in a name of ASCII.
fn can_write(code: u32) -> bool {
    char::from_u32(code).is_some_and(is_ascii_part)
}

/// Cuts a text or a name at every sign. Numbers are no names. `$` is a sign,
/// because `$name` means `name` in many languages and templates.
fn words_in(text: &str) -> impl Iterator<Item = &str> {
    text.split(|one: char| !is_part_of_word(one))
        .filter(|word| {
            !word
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b'_')
        })
}

/// The form in which words are compared. Some languages do not tell capital and
/// small letters apart, or `a_b` and `aB`, and SQL stands in the texts of all.
fn folded(word: &str) -> Cow<'_, str> {
    let is_folded = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    if word.bytes().all(is_folded) {
        return Cow::Borrowed(word);
    }
    let parts = word.chars().filter(|one| *one != '_');
    Cow::Owned(parts.flat_map(char::to_lowercase).collect())
}

/// Says whether the bytes of a text mean what they seem to mean. Zero bytes
/// inside of words come from UTF-16, an escape byte can switch to other
/// letters, and some languages leave signs that nobody sees out of names.
fn is_plain(text: &str) -> bool {
    if text.contains([UNREADABLE, '\u{1B}']) || is_torn(text) {
        return false;
    }
    if text.is_ascii() {
        return true;
    }
    let is_unseen = |one: char| {
        matches!(one,
            '\u{AD}' | '\u{600}'..='\u{605}' | '\u{61C}' | '\u{6DD}' | '\u{70F}'
            | '\u{890}'..='\u{891}' | '\u{8E2}' | '\u{180E}' | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}' | '\u{110BD}' | '\u{110CD}' | '\u{13430}'..='\u{1343F}'
            | '\u{1BCA0}'..='\u{1BCA3}' | '\u{1D173}'..='\u{1D17A}' | '\u{E0000}'..='\u{E007F}')
    };
    !text.match_indices(is_unseen).any(|(at, sign)| {
        text[..at].ends_with(is_ascii_part) && text[at + sign.len()..].starts_with(is_ascii_part)
    })
}

/// Says whether zero bytes stand inside of words, as in UTF-16 that was taken
/// for UTF-8. Real sources hold single ones between other signs.
pub(crate) fn is_torn(text: &str) -> bool {
    let mut ends_in_word = false;
    for part in text.split('\0').filter(|part| !part.is_empty()) {
        if ends_in_word && part.starts_with(is_part_of_word) {
            return true;
        }
        ends_in_word = part.ends_with(is_part_of_word);
    }
    false
}

/// Characters that are, or hold, a letter, digit or `_` of ASCII after NFKC,
/// which Python does with names.
fn is_ascii_after_nfkc(one: char) -> bool {
    let is_letter = matches!(one,
        '\u{AA}' | '\u{BA}' | '\u{132}'..='\u{133}' | '\u{13F}'..='\u{140}' | '\u{149}'
        | '\u{17F}' | '\u{1C4}'..='\u{1CC}' | '\u{1F1}'..='\u{1F3}' | '\u{2B0}'..='\u{2B8}'
        | '\u{2E0}'..='\u{2E4}' | '\u{1D2C}'..='\u{1DBF}' | '\u{1E9A}'..='\u{1E9B}'
        | '\u{2070}'..='\u{209C}' | '\u{2100}'..='\u{218F}' | '\u{2460}'..='\u{24FF}'
        | '\u{2C7C}'..='\u{2C7D}' | '\u{3250}'..='\u{33FF}' | '\u{A7F0}'..='\u{A7FF}'
        | '\u{FB00}'..='\u{FB06}' | '\u{FF10}'..='\u{FF5A}' | '\u{1D400}'..='\u{1D7FF}'
        | '\u{1F100}'..='\u{1F2FF}' | '\u{1FBF0}'..='\u{1FBF9}');
    let is_line = matches!(one,
        '\u{203F}'..='\u{2040}' | '\u{2054}' | '\u{FE33}'..='\u{FE34}' | '\u{FE4D}'..='\u{FE4F}'
        | '\u{FF3F}');
    (is_letter && one.is_alphanumeric()) || is_line
}

/// How a kind of file can write a name in another way than letter by letter.
struct Writing {
    /// Starts an escape.
    sign: char,
    /// Texts without a space between them are one: `us"er"s` in a shell.
    joins_texts: bool,
    /// `%73` can be a letter, and a style sheet can stand in it.
    is_page: bool,
    /// `&#115;` can be a letter.
    has_entities: bool,
    /// Names are compared after NFKC.
    is_python: bool,
    /// `a##b` is one name, `%:%:` and `??=??=` mean `##`, and `??/` starts an
    /// escape.
    is_c: bool,
    /// `\z` takes the space behind it out of a text.
    is_lua: bool,
    /// `\&` is nothing, and `\   \` is a gap in a text.
    is_haskell: bool,
    /// `U&"\0061"` is a name.
    is_sql: bool,
    /// `[<a b>]` joins names in a macro that many use.
    is_rust: bool,
    /// `\x` takes two digits and no more.
    has_short_numbers: bool,
}

impl Writing {
    fn of(path: &str) -> Self {
        let end = ending(path);
        let end = end.as_str();
        // Without an ending the file is a script of some interpreter.
        let is_any = end.is_empty();
        let is_page = is_page(end)
            || matches!(
                end,
                "vue" | "svelte" | "astro" | "mdx" | "md" | "markdown" | "svg" | "xml" | "css"
            );
        let is_script = matches!(
            end,
            "ts" | "mts" | "cts" | "tsx" | "js" | "jsx" | "mjs" | "cjs"
        );
        let is_python = matches!(end, "py" | "pyi");
        let is_shell = matches!(end, "sh" | "bash" | "zsh" | "fish");
        Self {
            sign: match end {
                "ps1" => '`',
                "bat" | "cmd" => '^',
                _ => '\\',
            },
            joins_texts: is_any || is_shell || matches!(end, "ps1" | "bat" | "cmd"),
            is_page,
            has_entities: is_page || is_script,
            is_python: is_any || is_python,
            is_c: matches!(
                end,
                "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" | "m" | "mm"
            ),
            is_lua: is_any || end == "lua",
            is_haskell: end == "hs",
            is_sql: end == "sql",
            is_rust: end == "rs",
            has_short_numbers: is_script
                || is_python
                || is_shell
                || matches!(end, "go" | "rs" | "rb" | "php"),
        }
    }

    /// Says whether a text holds something that can write a name and that is not
    /// followed here.
    fn is_hidden(&self, text: &str) -> bool {
        let after = |sign: char| text.split(sign).skip(1);
        (self.is_python && !text.is_ascii() && text.chars().any(is_ascii_after_nfkc))
            || (self.is_c
                && ["##", "%:%:", "??=", "??/"]
                    .iter()
                    .any(|sign| text.contains(sign)))
            || (self.is_rust && text.contains("[<"))
            || (self.is_sql && holds_unicode_text(text))
            || (self.has_entities && after('&').any(entity_can_write))
            || (self.is_page && after('%').any(|rest| digits_can_write(rest, 2, 2)))
            || (self.is_page && after('\\').any(|rest| digits_can_write(rest, 2, 6)))
    }

    /// Writes a text with its escapes resolved: `"\nusers"` holds `users`, and
    /// `\u0061bc` is `abc`. `None` when one of them could write a letter and
    /// languages differ in which.
    fn resolved(&self, text: &str) -> Option<String> {
        let mut written = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(at) = rest.find(self.sign) {
            written.push_str(&rest[..at]);
            let behind = &rest[at + 1..];
            let Some(kind) = behind.chars().next() else {
                rest = behind;
                break;
            };
            let after = &behind[kind.len_utf8()..];
            let mut code = None;
            rest = after;
            match kind {
                // A text in a text: what follows can be an escape again.
                one if one == self.sign => rest = behind,
                '&' if self.is_haskell => continue,
                one if one.is_whitespace() => {
                    let next = after.trim_start();
                    if let Some(behind) = next.strip_prefix(self.sign).filter(|_| self.is_haskell) {
                        rest = behind;
                        continue;
                    }
                    // The line goes on in the next one. Some compilers allow a
                    // space at its end.
                    let space = &behind[..behind.len() - next.len()];
                    if space.contains(['\n', '\r']) && joins(&written, next) {
                        return None;
                    }
                }
                'z' if self.is_lua && joins(&written, after.trim_start()) => return None,
                'u' | 'U' | 'x' => (code, rest) = self.numbered(kind, after)?,
                // Octal in most languages, decimal in some.
                '0'..='9' => {
                    let length = digits_in(behind, 10, 3);
                    let octal = digits_in(behind, 8, 3);
                    if can_write(value(&behind[..length], 10))
                        || (1..=octal).any(|end| can_write(value(&behind[..end], 8)))
                    {
                        return None;
                    }
                    rest = &behind[length..];
                }
                // A character by its name.
                'N' if after.starts_with(['{', 'U']) => return None,
                _ => {}
            }
            written.push(code.and_then(char::from_u32).unwrap_or(' '));
        }
        written.push_str(rest);
        Some(written)
    }

    /// Reads the number of an escape and gives the text behind it. Without one the
    /// letter is an escape of its own. `None` when its end is not certain.
    fn numbered<'t>(&self, kind: char, after: &'t str) -> Option<(Option<u32>, &'t str)> {
        // Java takes `\uu0061` for `\u0061`.
        let digits = if kind == 'u' {
            after.trim_start_matches('u')
        } else {
            after
        };
        if let Some(inner) = digits.strip_prefix('{') {
            let length = digits_in(inner, 16, 8);
            let end = inner[length..].strip_prefix('}')?;
            return (length > 0).then(|| (Some(value(&inner[..length], 16)), end));
        }
        let (least, most) = match kind {
            'u' => (4, 4),
            'U' => (8, 8),
            _ => (1, 2),
        };
        let length = digits_in(digits, 16, most);
        if length < least {
            return Some((None, after));
        }
        let goes_on = digits[length..].starts_with(|one: char| one.is_ascii_hexdigit());
        if kind == 'x' && goes_on && !self.has_short_numbers {
            return None;
        }
        Some((Some(value(&digits[..length], 16)), &digits[length..]))
    }
}

/// Says whether two texts without a space between them would share a word.
fn joins(before: &str, behind: &str) -> bool {
    before.ends_with(is_ascii_part) && behind.starts_with(is_ascii_part)
}

/// Quotes of shells, and those that `PowerShell` takes for the same.
const QUOTES: &[char] = &[
    '"', '\'', '\u{2018}', '\u{2019}', '\u{201A}', '\u{201B}', '\u{201C}', '\u{201D}', '\u{201E}',
];

/// Number of digits at the start of a text, at most so many.
fn digits_in(text: &str, base: u32, most: usize) -> usize {
    let digits = text.chars().take(most);
    digits.take_while(|one| one.is_digit(base)).count()
}

fn value(digits: &str, base: u32) -> u32 {
    u32::from_str_radix(digits, base).unwrap_or(u32::MAX)
}

/// Says whether a text starts with the number of a character that can stand in a
/// name, in so many digits to base 16.
fn digits_can_write(text: &str, least: usize, most: usize) -> bool {
    let length = digits_in(text, 16, most);
    length >= least && can_write(value(&text[..length], 16))
}

/// Says whether SQL has a text like `U&"\0061"`, which may choose another sign.
fn holds_unicode_text(text: &str) -> bool {
    text.match_indices('&')
        .any(|(at, _)| text[..at].ends_with(['u', 'U']) && text[at + 1..].starts_with(['"', '\'']))
}

/// Says whether what follows a `&` names a character that can stand in a name.
fn entity_can_write(rest: &str) -> bool {
    let Some(rest) = rest.strip_prefix('#') else {
        let names = ["lowbar", "UnderBar", "fjlig"];
        return names.iter().any(|name| rest.starts_with(name));
    };
    let (digits, base) = match rest.strip_prefix(['x', 'X']) {
        Some(digits) => (digits, 16),
        None => (rest, 10),
    };
    let length = digits_in(digits, base, usize::MAX);
    length > 0 && can_write(value(&digits[..length], base))
}

struct Collector {
    writing: Writing,
    words: FxHashSet<Box<str>>,
    /// Memory that the words take.
    held: usize,
}

impl Collector {
    fn new(path: &str) -> Self {
        Self {
            writing: Writing::of(path),
            words: FxHashSet::default(),
            held: 0,
        }
    }

    /// Adds the words of a text, in every way in which it can be read. `None` when
    /// not all ways are known.
    fn add(&mut self, text: &str) -> Option<()> {
        // An editor may have put this mark in front.
        let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
        if !is_plain(text) || self.writing.is_hidden(text) {
            return None;
        }
        let sign = self.writing.sign;
        self.add_words(text);
        // `<my-button>` can be the component `MyButton`, and `max-pool-size` or
        // `--dry-run` a name of code in a setting, a script or a text.
        let parts = text.split(|one: char| one != '-' && !is_part_of_word(one));
        for dashed in parts.filter(|part| part.contains('-')) {
            self.add_words(&dashed.replace('-', ""));
        }
        let resolved = if text.contains(sign) {
            let resolved = self.writing.resolved(text)?;
            self.add_words(&resolved);
            // `us\ers` can be `users`.
            self.add_words(&text.replace(sign, ""));
            Cow::Owned(resolved)
        } else {
            Cow::Borrowed(text)
        };
        if self.writing.joins_texts {
            for text in [text, &*resolved] {
                // `us$'er's` is one word of a shell.
                let text = text.replace("$'", "'").replace("$\"", "\"");
                let is_left_out = |one: char| one == sign || QUOTES.contains(&one);
                self.add_words(&text.replace(is_left_out, ""));
            }
        }
        Some(())
    }

    fn add_words(&mut self, text: &str) {
        for word in words_in(text) {
            self.add_word(word);
            if let Some(property) = property_of(word) {
                self.add_word(property);
            }
        }
    }

    fn add_word(&mut self, word: &str) {
        let word = folded(word);
        if !self.words.contains(&*word) {
            self.held += word.len() + size_of::<Box<str>>();
            self.words.insert(word.into());
        }
    }

    fn finish(self) -> Words {
        let mut words: Vec<Box<str>> = self.words.into_iter().collect();
        words.sort_unstable();
        Words::Listed(words)
    }
}
