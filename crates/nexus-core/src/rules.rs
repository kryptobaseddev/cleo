//! Ignore files as Git reads them.
//!
//! The matcher of the `ignore` crate does the work, but its patterns know more
//! signs than Git's (`{a,b}`) and fewer classes (`[[:alpha:]]`). So each line is
//! written again in a form that means to the matcher what it means to Git.

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::time::{Duration, Instant};

use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use rayon::prelude::*;

/// Largest ignore file that is read. Those of people hold some hundred lines.
const MAX_BYTES: u64 = 4 * 1024 * 1024;
/// Time to build the rules of one file.
const MAX_TIME: Duration = Duration::from_secs(20);
/// So many rules are built together. All of a large file at once pass the limit
/// of the matcher.
const PART: usize = 1_000;

/// The rules of one ignore file.
pub(crate) enum Rules {
    /// In the order of the file. A later rule wins over an earlier one.
    Known(Vec<Gitignore>),
    /// There are rules, and nobody knows what they say: each path counts as
    /// ignored, so that nothing is taken in by mistake.
    Unknown,
}

impl Rules {
    /// Asks for a path: `Some(true)` ignores it, `Some(false)` keeps it.
    pub(crate) fn ignores(&self, path: &Path, is_folder: bool) -> Option<bool> {
        let Self::Known(parts) = self else {
            return Some(true);
        };
        parts
            .iter()
            .rev()
            .find_map(|part| match part.matched(path, is_folder) {
                Match::None => None,
                Match::Ignore(_) => Some(true),
                Match::Whitelist(_) => Some(false),
            })
    }
}

/// Reads an ignore file. The second value says what is wrong with it.
pub(crate) fn read(
    folder: &Path,
    file: &Path,
    ignore_case: bool,
    is_over: &(dyn Fn() -> bool + Sync),
) -> (Rules, Option<String>) {
    let bytes = match read_whole(file) {
        Ok(bytes) => bytes,
        Err(error) => return (Rules::Unknown, Some(format!("it cannot be read: {error}"))),
    };
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<(usize, String)> = text
        .trim_start_matches('\u{FEFF}')
        .lines()
        .enumerate()
        .filter_map(|(at, line)| Some((at + 1, translate(line)?)))
        .collect();
    let start = Instant::now();
    let is_late = || start.elapsed() >= MAX_TIME || is_over();
    let parts: Vec<Option<Built>> = lines
        .par_chunks(PART)
        .map(|lines| {
            let mut built = Built::default();
            build(folder, ignore_case, lines, &is_late, &mut built).then_some(built)
        })
        .collect();
    let Some(parts) = parts.into_iter().collect::<Option<Vec<_>>>() else {
        let reason = format!("its rules took longer than {} s", MAX_TIME.as_secs());
        return (Rules::Unknown, Some(reason));
    };
    let bad: Vec<usize> = parts.iter().flat_map(|part| part.bad.clone()).collect();
    let problem = bad.first().map(|first| {
        format!(
            "{} of its rules cannot be used, the first in line {first}; the others are",
            bad.len()
        )
    });
    let rules = parts.into_iter().flat_map(|part| part.rules).collect();
    (Rules::Known(rules), problem)
}

fn read_whole(file: &Path) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(file)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        let reason = format!("it is larger than {MAX_BYTES} bytes");
        return Err(io::Error::new(io::ErrorKind::FileTooLarge, reason));
    }
    Ok(bytes)
}

#[derive(Default)]
struct Built {
    rules: Vec<Gitignore>,
    /// Lines that the matcher does not take.
    bad: Vec<usize>,
}

/// Builds lines, in halves when they are too many together. `false` when the time
/// is over.
fn build(
    folder: &Path,
    ignore_case: bool,
    lines: &[(usize, String)],
    is_late: &dyn Fn() -> bool,
    built: &mut Built,
) -> bool {
    if is_late() {
        return false;
    }
    let mut builder = GitignoreBuilder::new(folder);
    let is_taken = builder.case_insensitive(ignore_case).is_ok()
        && lines
            .iter()
            .all(|(_, line)| builder.add_line(None, line).is_ok());
    if is_taken && let Ok(rules) = builder.build() {
        built.rules.push(rules);
        return true;
    }
    if let [(number, _)] = lines {
        built.bad.push(*number);
        return true;
    }
    let (first, second) = lines.split_at(lines.len() / 2);
    build(folder, ignore_case, first, is_late, built)
        && build(folder, ignore_case, second, is_late, built)
}

/// Writes a line for the matcher. `None` when Git matches nothing with it.
fn translate(line: &str) -> Option<String> {
    let mut trimmed = line.trim_end_matches(' ');
    // `name\ ` ends with a space that counts.
    if trimmed.len() < line.len() && ends_with_escape(trimmed) {
        trimmed = line.get(..=trimmed.len())?;
    } else if ends_with_escape(trimmed) {
        // A backslash in front of nothing fits nothing.
        return None;
    }
    let pattern = trimmed.strip_prefix('!').unwrap_or(trimmed);
    if trimmed.starts_with('#') || pattern.trim_matches('/').is_empty() {
        return None;
    }
    let mut written = String::with_capacity(trimmed.len() + 8);
    let mut rest = trimmed.chars();
    while let Some(one) = rest.next() {
        match one {
            '\\' => {
                written.push(one);
                written.extend(rest.next());
            }
            '{' | '}' => {
                written.push('\\');
                written.push(one);
            }
            '[' => {
                let (class, behind) = class(rest.as_str())?;
                written.push_str(&class);
                rest = behind.chars();
            }
            other => written.push(other),
        }
    }
    Some(written)
}

/// Says whether a text ends with a backslash that stands for itself.
fn ends_with_escape(text: &str) -> bool {
    let count = text.bytes().rev().take_while(|byte| *byte == b'\\').count();
    count % 2 == 1
}

/// Reads a class behind its `[`. Gives it in the form of the matcher, and the
/// text behind it. `None` when it never ends or holds an unknown name.
fn class(text: &str) -> Option<(String, &str)> {
    let mut rest = text;
    let is_negated = rest.starts_with(['!', '^']);
    if is_negated {
        rest = &rest[1..];
    }
    let mut ranges: Vec<(char, char)> = Vec::new();
    let mut is_first = true;
    loop {
        if let Some(behind) = rest.strip_prefix("[:") {
            let (name, behind) = behind.split_once(":]")?;
            ranges.extend(named(name)?);
            rest = behind;
        } else if rest.starts_with(']') && !is_first {
            return Some((written_class(is_negated, ranges), &rest[1..]));
        } else {
            let (from, behind) = class_sign(rest)?;
            rest = behind;
            let end = rest
                .strip_prefix('-')
                .filter(|behind| !behind.starts_with(']'));
            let mut to = from;
            if let Some(behind) = end {
                (to, rest) = class_sign(behind)?;
            }
            // A range that runs backwards holds nothing.
            ranges.extend((from <= to).then_some((from, to)));
        }
        is_first = false;
    }
}

/// One sign of a class. A backslash takes the next sign as it is.
fn class_sign(text: &str) -> Option<(char, &str)> {
    let mut signs = text.chars();
    let first = signs.next()?;
    let sign = if first == '\\' { signs.next()? } else { first };
    Some((sign, signs.as_str()))
}

fn named(name: &str) -> Option<Vec<(char, char)>> {
    let ranges: &[(char, char)] = match name {
        "alpha" => &[('a', 'z'), ('A', 'Z')],
        "digit" => &[('0', '9')],
        "alnum" => &[('a', 'z'), ('A', 'Z'), ('0', '9')],
        "upper" => &[('A', 'Z')],
        "lower" => &[('a', 'z')],
        "xdigit" => &[('0', '9'), ('a', 'f'), ('A', 'F')],
        "space" => &[(' ', ' '), ('\t', '\r')],
        "blank" => &[(' ', ' '), ('\t', '\t')],
        "cntrl" => &[('\0', '\x1F'), ('\x7F', '\x7F')],
        // A slash would change what the whole pattern means, and fits nothing.
        "punct" => &[(':', '@'), ('!', '.'), ('[', '`'), ('{', '~')],
        "graph" => &[('!', '~')],
        "print" => &[(' ', '~')],
        _ => return None,
    };
    Some(ranges.to_vec())
}

/// Writes a class so that no sign in it has a second meaning: `]` stands first,
/// `-` last, and `!` and `^` never first.
fn written_class(is_negated: bool, mut ranges: Vec<(char, char)>) -> String {
    let is_dash = |range: &(char, char)| *range == ('-', '-');
    let has_dash = ranges.iter().any(is_dash);
    ranges.retain(|range| !is_dash(range));
    ranges.sort_by_key(|(from, _)| match from {
        ']' => 0,
        '!' | '^' => 2,
        _ => 1,
    });
    let mut written = String::from(if is_negated { "[!" } else { "[" });
    let starts_badly = ranges
        .first()
        .is_some_and(|(from, _)| matches!(from, '!' | '^'));
    if starts_badly && !is_negated {
        // Another sign has to stand in front. No file name holds this one.
        written.push('\x7F');
    }
    for (from, to) in ranges {
        written.push(from);
        if from != to {
            written.push('-');
            written.push(to);
        }
    }
    if has_dash {
        written.push('-');
    }
    written.push(']');
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_mean_what_they_mean_to_git() {
        for (line, expected) in [
            ("*.ts", Some("*.ts")),
            ("*.{ts,js}", Some("*.\\{ts,js\\}")),
            ("[[:alpha:]_].ts", Some("[a-zA-Z_].ts")),
            ("[^x]", Some("[!x]")),
            ("[]-]", Some("[]-]")),
            ("[a\\]b]", Some("[]ab]")),
            ("[x^]", Some("[x^]")),
            ("[[:nothing:]]", None),
            ("[ab", None),
            ("a\\ ", Some("a\\ ")),
            ("a  ", Some("a")),
            ("a\\", None),
            ("# note", None),
            ("\\#a", Some("\\#a")),
            ("!", None),
            ("!/", None),
            ("/", None),
            ("", None),
        ] {
            assert_eq!(translate(line).as_deref(), expected, "{line}");
        }
    }

    #[test]
    fn classes_fit_the_signs_git_fits() {
        let fits = |pattern: &str, name: &str| {
            let mut builder = GitignoreBuilder::new("/r");
            let line = translate(pattern).unwrap_or_default();
            assert!(builder.add_line(None, &line).is_ok(), "{line}");
            let rules = builder.build().unwrap_or_else(|_| Gitignore::empty());
            rules.matched(Path::new("/r").join(name), false).is_ignore()
        };
        for (pattern, yes, no) in [
            ("[[:punct:]]", "!", "a"),
            ("[[:punct:]]", "~", "1"),
            ("[!]a]", "b", "]"),
            ("[^]", "^", "a"),
            ("[a-c-]", "-", "d"),
            ("[[:digit:][:upper:]]", "7", "q"),
            ("{a,b}", "{a,b}", "a"),
        ] {
            // `[^]` never ends, so it fits nothing.
            if translate(pattern).is_some() {
                assert!(fits(pattern, yes), "{pattern} {yes}");
                assert!(!fits(pattern, no), "{pattern} {no}");
            }
        }
    }
}
