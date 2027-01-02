//! Words of files that were not read whole, and whether a name may be used there.
//!
//! A wrong "no" hides the use of a name, and a wrong "maybe" only makes an
//! answer less certain. So every doubt ends in "maybe".

use std::borrow::Cow;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};

use crate::languages::ending;

/// A file that is too large is read in pieces of this size.
const PIECE_BYTES: u64 = 256 * 1024;
/// Memory for the words of one such file. Code holds far fewer.
const MAX_WORD_BYTES: usize = 32 * 1024 * 1024;
/// Stands for bytes that are no UTF-8. As a word of its own it says that names
/// outside of ASCII may be written in another way than here.
const UNSURE: char = '\u{FFFD}';
/// A piece may end behind one of these: no escape or character of an older
/// encoding goes on behind them.
const PIECE_ENDS: &[u8] = b";,()=>";

/// What is known about the words of a file that was not read whole. A name that
/// stands in such a file may be used there without anyone seeing how.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Words {
    /// The facts cover the file, or it is no code.
    Complete,
    /// Nothing is known: the file could use any name. Its words could not be
    /// read, or nobody knows what the file is.
    Unknown,
    /// Every word of the file once, in small letters, sorted. Names are cut at
    /// signs, so ask with [`Words::may_hold`] and not for a word.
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
        let holds = |part: &str| {
            let part = folded(part);
            words.binary_search_by(|word| (**word).cmp(&*part)).is_ok()
        };
        // Generated and escaped names, and destructors: no use has to write them.
        let is_never_written =
            name.contains(['<', '%', '~', '\\']) || words_in(name).any(|part| part == "operator");
        let has_other_form =
            !name.is_ascii() && (!name.chars().all(has_one_form) || holds("\u{FFFD}"));
        if is_never_written || has_other_form {
            return true;
        }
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

/// Parts of a name that a use need not write: `import a` takes the default of a
/// module, `new A()` calls a constructor, and `__a` is `_A__a` outside of `A`.
fn is_implied(part: &str) -> bool {
    matches!(
        part,
        "default" | "constructor" | "initialize" | "self" | "super" | "crate"
    ) || part.starts_with("__")
}

/// Kotlin and others write `a.name` for `a.getName()` of Java.
fn property_of(part: &str) -> Option<&str> {
    ["get", "set", "is"]
        .iter()
        .filter_map(|front| part.strip_prefix(front))
        .find(|rest| rest.starts_with(char::is_uppercase))
}

fn is_part_of_word(one: char) -> bool {
    one.is_alphanumeric() || one == '_'
}

/// Cuts a text or a name at every sign. Plain numbers are no names. `$` is a sign,
/// because `$name` means `name` in many languages and templates.
fn words_in(text: &str) -> impl Iterator<Item = &str> {
    text.split(|one: char| !is_part_of_word(one))
        .filter(|word| !word.bytes().all(|byte| byte.is_ascii_digit()))
}

/// The form in which words are compared. SQL and others do not tell capital and
/// small letters apart, and SQL stands in the texts of every language.
fn folded(word: &str) -> Cow<'_, str> {
    let is_folded = |byte: u8| byte.is_ascii() && !byte.is_ascii_uppercase();
    if word.bytes().all(is_folded) {
        return Cow::Borrowed(word);
    }
    let small = word.chars().flat_map(char::to_lowercase);
    Cow::Owned(
        small
            .map(|one| if one == 'ς' { 'σ' } else { one })
            .collect(),
    )
}

/// Says whether Unicode has only one way to write a character. Accents that
/// stand alone and their like can also be one character with their letter.
fn has_one_form(one: char) -> bool {
    matches!(one,
        '\0'..='\u{2FF}'
        | '\u{370}'..='\u{482}'
        | '\u{48A}'..='\u{52F}'
        | '\u{2000}'..='\u{20CF}'
        | '\u{2150}'..='\u{3098}'
        | '\u{309B}'..='\u{A48F}'
        | '\u{AC00}'..='\u{D7A3}'
        | '\u{FE0F}'
        | '\u{FF00}'..='\u{FF0F}'
        | '\u{FF1A}'..='\u{FF20}'
        | '\u{1F000}'..='\u{1FAFF}')
}

/// Letters that Python takes for letters and digits of ASCII.
fn is_ascii_for_python(one: char) -> bool {
    one.is_alphanumeric()
        && matches!(one,
            '\u{AA}' | '\u{BA}' | '\u{132}' | '\u{133}' | '\u{13F}' | '\u{140}' | '\u{149}'
            | '\u{17F}'
            | '\u{1C4}'..='\u{1CC}'
            | '\u{1F1}'..='\u{1F3}'
            | '\u{2B0}'..='\u{2B8}'
            | '\u{2E1}'..='\u{2E3}'
            | '\u{1D2C}'..='\u{1DBF}'
            | '\u{2070}'..='\u{218F}'
            | '\u{FB00}'..='\u{FB06}'
            | '\u{FF10}'..='\u{FF5A}'
            | '\u{1D400}'..='\u{1D7FF}')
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

struct Collector {
    ending: String,
    words: FxHashSet<Box<str>>,
    /// Memory that the words take.
    held: usize,
    is_unsure: bool,
}

impl Collector {
    fn new(path: &str) -> Self {
        Self {
            ending: ending(path),
            words: FxHashSet::default(),
            held: 0,
            is_unsure: false,
        }
    }

    /// Adds the words of a text. `None` when they cannot be told.
    fn add(&mut self, text: &str) -> Option<()> {
        let is_python = matches!(self.ending.as_str(), "py" | "pyi");
        if is_torn(text) || (is_python && !text.is_ascii() && text.chars().any(is_ascii_for_python))
        {
            return None;
        }
        self.is_unsure |= text.contains('\0');
        self.add_words(text);
        if text.contains(['\\', UNSURE]) {
            let other = self.respelled(text);
            self.add_words(&other);
        }
        // `<my-button>` is the component `MyButton`.
        if self.ending == "vue" {
            self.add_words(&text.replace('-', ""));
        }
        Some(())
    }

    fn add_words(&mut self, text: &str) {
        self.is_unsure |= !text.is_ascii() && !text.chars().all(has_one_form);
        for word in words_in(text) {
            let word = folded(word);
            if !self.words.contains(&*word) {
                self.held += word.len() + size_of::<Box<str>>();
                self.words.insert(word.into());
            }
        }
    }

    /// Writes a text with its escapes resolved: `"\nusers"` holds `users`, and
    /// `\u0061bc` is `abc`. A letter behind a byte that is no UTF-8 may be the second
    /// half of a character, so it is left out.
    fn respelled(&mut self, text: &str) -> String {
        let mut written = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(at) = rest.find(['\\', UNSURE]) {
            written.push_str(&rest[..at]);
            let mut behind = rest[at..].chars();
            let sign = behind.next();
            let next = behind.clone().next();
            if sign == Some(UNSURE) {
                if next.is_some_and(|one| one.is_ascii_alphanumeric()) {
                    behind.next();
                }
                written.push(' ');
                rest = behind.as_str();
                continue;
            }
            behind.next();
            let after = behind.as_str();
            let (code, left) = match next {
                // A text in a text: what follows can be an escape again.
                Some('\\') => {
                    written.push(' ');
                    rest = &rest[at + 1..];
                    continue;
                }
                // The line goes on in the next one.
                Some('\n' | '\r') => {
                    rest = after.trim_start();
                    continue;
                }
                Some('u') => number(after.trim_start_matches('u'), 16, 4),
                Some('U') => number(after, 16, 8),
                Some('x') => number(after, 16, 2),
                Some('0'..='7') => number(&rest[at + 1..], 8, 3),
                // A character by its name.
                Some('N') => {
                    self.is_unsure = true;
                    (None, after)
                }
                _ => (None, after),
            };
            // Above ASCII it can be one byte or half of a character.
            self.is_unsure |= code.is_some_and(|code| code > 0x7F);
            written.push(code.and_then(char::from_u32).unwrap_or(' '));
            rest = left;
        }
        written.push_str(rest);
        written
    }

    fn finish(self) -> Words {
        let mut words: Vec<Box<str>> = self.words.into_iter().collect();
        if self.is_unsure {
            words.push(UNSURE.to_string().into());
        }
        words.sort_unstable();
        Words::Listed(words)
    }
}

/// Reads the number of an escape, which may stand in braces, and gives the text
/// behind it.
fn number(text: &str, base: u32, most: usize) -> (Option<u32>, &str) {
    let (inner, most, end) = match text.strip_prefix('{') {
        Some(inner) => (inner, 8, "}"),
        None => (text, most, ""),
    };
    let digits = inner.chars().take(most);
    let length = digits.take_while(|one| one.is_digit(base)).count();
    let (digits, rest) = inner.split_at(length);
    let code = u32::from_str_radix(digits, base).ok();
    (code, rest.strip_prefix(end).unwrap_or(rest))
}
