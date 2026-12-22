//! Finds text in scripts and bodies that may be a credential. They cannot be blanked reliably,
//! so an export names the place instead. It is a hint: it misses secrets that look ordinary.

use sensitive_names::is_sensitive_name;

use super::secrets::literal;
use crate::url_query::parse_query_pairs;

/// Something that looks like a credential. The value itself is never kept.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hint {
    /// 1-based.
    pub line: usize,
    /// The name it is given, or what it looks like.
    pub what: String,
}

/// Values that samples and generated bodies use.
const PLACEHOLDERS: &[&str] = &[
    "string",
    "text",
    "null",
    "undefined",
    "password",
    "secret",
    "token",
    "bearer",
    "basic",
];

/// Shortest value worth a hint.
const MIN_CHARS: usize = 4;

/// What well-known tokens start with, and how many characters must follow.
const SHAPES: &[(&str, usize, &str)] = &[
    ("eyJ", 12, "a JSON Web Token"),
    ("sk_live_", 10, "a secret key"),
    ("ghp_", 20, "a GitHub token"),
    ("gho_", 20, "a GitHub token"),
    ("github_pat_", 20, "a GitHub token"),
    ("glpat-", 16, "a GitLab token"),
    ("xoxb-", 10, "a Slack token"),
    ("xoxp-", 10, "a Slack token"),
    ("AKIA", 16, "an AWS access key"),
    ("AIza", 30, "a Google API key"),
];

fn shape(word: &str) -> Option<&'static str> {
    SHAPES
        .iter()
        .find(|(start, more, _)| {
            word.strip_prefix(start)
                .is_some_and(|rest| rest.len() >= *more)
        })
        .map(|(_, _, what)| *what)
}

const fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-')
}

/// Whether any part of the text has the shape of a well-known token.
#[must_use]
pub fn token_shape(text: &str) -> Option<&'static str> {
    if text.contains("-----BEGIN") && text.contains("PRIVATE KEY-----") {
        return Some("a private key");
    }
    text.split(|c| !is_word(c)).find_map(shape)
}

fn is_secret_value(value: &str) -> bool {
    literal(value).is_some_and(|(_, secret)| {
        secret.chars().count() >= MIN_CHARS
            && !secret.contains(char::is_whitespace)
            && !PLACEHOLDERS.contains(&secret.to_ascii_lowercase().as_str())
    })
}

/// Names that say "secret" in a header but are ordinary words in code and bodies.
fn is_telling(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    let is_author = lower.contains("author") && !lower.contains("authoriz");
    is_sensitive_name(&lower) && lower != "key" && !is_author
}

/// Looks for a name such as `token` with a quoted text as its value (`token = "…"`,
/// `"token": "…"`, `set("token", "…")`), and for well-known tokens anywhere.
#[must_use]
pub fn in_code(code: &str) -> Vec<Hint> {
    let mut found = Vec::new();
    if let Some(at) = code.find("-----BEGIN") {
        if code[at..].contains("PRIVATE KEY-----") {
            found.push(Hint {
                line: line_of(code, at),
                what: "a private key".to_owned(),
            });
        }
    }
    // The sensitive name just read, whether it was an argument, and whether `:`, `=` or `,`
    // came after it.
    let mut name: Option<(&str, bool)> = None;
    let mut is_assigned = false;
    let mut before = ' ';
    let mut at = 0;
    while let Some(c) = code[at..].chars().next() {
        let start = at;
        at += c.len_utf8();
        let text = if matches!(c, '"' | '\'' | '`') {
            let end = end_of_string(code, at, c);
            let text = &code[at..end];
            at = (end + 1).min(code.len());
            text
        } else if is_word(c) {
            at = code[start..]
                .find(|c| !is_word(c))
                .map_or(code.len(), |n| start + n);
            &code[start..at]
        } else {
            match c {
                ':' | '=' => is_assigned = name.is_some(),
                ',' => is_assigned = name.is_some_and(|(_, is_argument)| is_argument),
                c if c.is_whitespace() => continue,
                _ => {
                    name = None;
                    is_assigned = false;
                }
            }
            before = c;
            continue;
        };
        let is_quoted = matches!(c, '"' | '\'' | '`');
        let what = match name {
            Some((name, _)) if is_assigned && is_quoted && is_secret_value(text) => {
                Some(name.to_owned())
            }
            _ => text
                .split(|c| !is_word(c))
                .find_map(shape)
                .map(str::to_owned),
        };
        if let Some(what) = what {
            found.push(Hint {
                line: line_of(code, start),
                what,
            });
        }
        name = is_telling(text).then_some((text, is_quoted && before == '('));
        is_assigned = false;
        before = c;
    }
    found
}

/// Where the string that starts at `from` ends: at its quote, the end of its line or the text.
fn end_of_string(code: &str, from: usize, quote: char) -> usize {
    let mut escaped = false;
    for (i, c) in code[from..].char_indices() {
        if escaped {
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if c == quote || (c == '\n' && quote != '`') {
            return from + i;
        }
    }
    code.len()
}

fn line_of(text: &str, at: usize) -> usize {
    text[..at].matches('\n').count() + 1
}

/// Looks at the fields of a form body (`a=1&b=2`).
#[must_use]
pub fn in_form(body: &str) -> Vec<Hint> {
    parse_query_pairs(&format!("?{body}"))
        .into_iter()
        .filter(|(name, value)| is_telling(name) && is_secret_value(value))
        .map(|(name, _)| Hint {
            line: 1,
            what: name,
        })
        .collect()
}

/// Password fields of a FIX message (`554=…`), however its fields are separated.
#[must_use]
pub fn in_fix(message: &str) -> Vec<Hint> {
    const FIELDS: [(&str, &str); 3] = [
        ("554", "Password"),
        ("925", "NewPassword"),
        ("96", "RawData"),
    ];
    message
        .split(['\u{1}', '|', '\n', ';', '^'])
        .filter_map(|field| field.split_once('='))
        .filter(|(_, value)| literal(value).is_some())
        .filter_map(|(tag, _)| {
            let tag = tag.trim().trim_start_matches(['A', ' ']);
            FIELDS.iter().find(|(t, _)| *t == tag)
        })
        .map(|(tag, name)| Hint {
            line: 1,
            what: format!("{name} ({tag})"),
        })
        .collect()
}

/// `line 3: token; line 8: api_key and 4 more`.
#[must_use]
pub fn describe(hints: &[Hint]) -> String {
    const SHOWN: usize = 4;
    let shown: Vec<String> = hints
        .iter()
        .take(SHOWN)
        .map(|h| format!("line {}: {}", h.line, h.what))
        .collect();
    let more = hints.len().saturating_sub(SHOWN);
    let rest = if more == 0 {
        String::new()
    } else {
        format!(" and {more} more")
    };
    format!("{}{rest}", shown.join("; "))
}
