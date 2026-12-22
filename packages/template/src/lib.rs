//! `{{variable}}` templates: one scanner and one resolver for every place that reads them,
//! so the request preview, scripts and the native sender always agree.
//!
//! - A name is `[A-Za-z0-9_.-]+`, with optional spaces inside the braces. A leading `$`
//!   marks a built-in ([`builtin`]).
//! - A name is looked up exactly, then in lower case, in upper case, and in any other case.
//! - A value may contain templates itself. They are expanded up to [`MAX_DEPTH`] levels, with
//!   the same limits as workflow runs.

pub mod builtin;

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::fmt;

/// How many levels of `{{name}}` inside variable values are expanded.
pub const MAX_DEPTH: usize = 8;

/// Upper bound on the bytes one template takes in from values used inside other values.
/// Variables that each repeat the previous one grow exponentially within the depth limit,
/// and cycle detection does not catch them. Values used directly by the template (a large
/// response body, say) do not count.
pub const MAX_NESTED_BYTES: usize = 16 * 1024 * 1024;

/// One `{{ name }}` in a text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Token<'a> {
    /// Byte offset of the first `{`.
    pub start: usize,
    /// Byte offset after the last `}`.
    pub end: usize,
    /// The name without spaces; built-ins keep their `$`.
    pub name: &'a str,
}

/// Whether `c` may appear in a variable name.
#[must_use]
pub fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')
}

/// Whether `name` can be written as `{{name}}`.
#[must_use]
pub fn is_valid_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(is_name_char)
}

/// JavaScript `\s`, so scans match the editors' own regular expressions.
fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// Every template token of `text`, in order.
#[must_use]
pub fn tokens(text: &str) -> Vec<Token<'_>> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(found) = text[from..].find("{{") {
        let start = from + found;
        match token_at(text, start) {
            Some(token) => {
                from = token.end;
                out.push(token);
            }
            // `{{{name}}}`: try again one brace later.
            None => from = start + 1,
        }
    }
    out
}

fn token_at(text: &str, start: usize) -> Option<Token<'_>> {
    let inner = text[start + 2..].trim_start_matches(is_space);
    let bare = inner.strip_prefix('$').unwrap_or(inner);
    let prefix = inner.len() - bare.len();
    let len = bare.find(|c| !is_name_char(c)).unwrap_or(bare.len());
    let tail = bare[len..].trim_start_matches(is_space);
    (len > 0 && tail.starts_with("}}")).then(|| Token {
        start,
        end: text.len() - tail.len() + 2,
        name: &inner[..prefix + len],
    })
}

/// Where variable values come from.
pub trait Variables {
    /// The value stored under exactly `name`.
    fn exact(&self, name: &str) -> Option<Cow<'_, str>>;

    /// The first name, in a fixed order, that equals `name` when case is ignored.
    fn ignoring_case(&self, name: &str) -> Option<&str>;

    /// The value a template gets: exact name, then lower case, upper case, any case.
    fn lookup(&self, name: &str) -> Option<Cow<'_, str>> {
        self.exact(name)
            .or_else(|| self.exact(&name.to_lowercase()))
            .or_else(|| self.exact(&name.to_uppercase()))
            .or_else(|| self.exact(self.ignoring_case(name)?))
    }
}

impl Variables for HashMap<String, String> {
    fn exact(&self, name: &str) -> Option<Cow<'_, str>> {
        self.get(name).map(|value| Cow::Borrowed(value.as_str()))
    }

    fn ignoring_case(&self, name: &str) -> Option<&str> {
        // A hash map has no order of its own: take the smallest, so sends never vary.
        self.keys()
            .filter(|key| key.eq_ignore_ascii_case(name))
            .min()
            .map(String::as_str)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// No variable (or built-in) has this name.
    Undefined(String),
    /// The variable's value leads back to itself.
    Cycle(String),
    /// Values are nested deeper than [`MAX_DEPTH`]; the name that was not expanded.
    TooDeep(String),
    /// Nested values add up to more than [`MAX_NESTED_BYTES`].
    TooLarge,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Undefined(name) => write!(f, "undefined variable: {name}"),
            Self::Cycle(name) => write!(f, "variable refers to itself: {name}"),
            Self::TooDeep(name) => write!(
                f,
                "variables are nested more than {MAX_DEPTH} levels deep: {name}"
            ),
            Self::TooLarge => write!(
                f,
                "variables expand to more than {} MB; check for variables that repeat other variables",
                MAX_NESTED_BYTES / (1024 * 1024)
            ),
        }
    }
}

impl std::error::Error for Error {}

/// A resolved text, and the first reason a token in it was left as written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub text: String,
    pub unresolved: Option<Error>,
}

type BuiltinFn<'a> = dyn FnMut(&str) -> Option<String> + 'a;

struct Resolver<'a, V: ?Sized> {
    variables: &'a V,
    builtins: &'a mut BuiltinFn<'a>,
    nested_bytes: usize,
    unresolved: Option<Error>,
}

impl<V: Variables + ?Sized> Resolver<'_, V> {
    fn leave(&mut self, out: &mut String, written: &str, reason: Error) {
        out.push_str(written);
        self.unresolved.get_or_insert(reason);
    }

    /// `path`: the variables whose values are being expanded, outermost first.
    fn expand(&mut self, text: &str, path: &mut Vec<String>) -> Result<String, Error> {
        let mut out = String::with_capacity(text.len());
        let mut last = 0;
        for token in tokens(text) {
            out.push_str(&text[last..token.start]);
            last = token.end;
            let written = &text[token.start..token.end];
            if token.name.starts_with('$') {
                match (self.builtins)(token.name) {
                    Some(value) => out.push_str(&value),
                    None => self.leave(&mut out, written, Error::Undefined(token.name.into())),
                }
                continue;
            }
            if path.iter().any(|name| name == token.name) {
                self.leave(&mut out, written, Error::Cycle(token.name.into()));
                continue;
            }
            let variables = self.variables;
            let Some(value) = variables.lookup(token.name) else {
                self.leave(&mut out, written, Error::Undefined(token.name.into()));
                continue;
            };
            if !path.is_empty() {
                self.nested_bytes += value.len();
                if self.nested_bytes > MAX_NESTED_BYTES {
                    return Err(Error::TooLarge);
                }
            }
            if !value.contains("{{") {
                out.push_str(&value);
            } else if path.len() >= MAX_DEPTH {
                let reason = tokens(&value).first().map(|t| t.name.to_owned());
                out.push_str(&value);
                if let Some(name) = reason {
                    self.unresolved.get_or_insert(Error::TooDeep(name));
                }
            } else {
                path.push(token.name.to_owned());
                let expanded = self.expand(&value, path)?;
                path.pop();
                out.push_str(&expanded);
            }
        }
        out.push_str(&text[last..]);
        Ok(out)
    }
}

/// Replaces every token of `text`, nested values included. A token that cannot be resolved
/// stays as written and is reported in [`Resolved::unresolved`].
///
/// `builtins` produces the value of a `$name`; it is called once per occurrence. Pass
/// `&mut |_| None` to leave built-ins alone.
///
/// # Errors
///
/// [`Error::TooLarge`] when nested values exceed [`MAX_NESTED_BYTES`].
pub fn resolve<V: Variables + ?Sized>(
    text: &str,
    variables: &V,
    builtins: &mut dyn FnMut(&str) -> Option<String>,
) -> Result<Resolved, Error> {
    resolve_inside(text, variables, builtins, &[])
}

/// [`resolve`] for a text that is itself the value of the variables in `inside`: a reference
/// back to one of them is a cycle.
///
/// # Errors
///
/// [`Error::TooLarge`] when nested values exceed [`MAX_NESTED_BYTES`].
pub fn resolve_inside<V: Variables + ?Sized>(
    text: &str,
    variables: &V,
    builtins: &mut dyn FnMut(&str) -> Option<String>,
    inside: &[&str],
) -> Result<Resolved, Error> {
    if !text.contains("{{") {
        return Ok(Resolved {
            text: text.to_owned(),
            unresolved: None,
        });
    }
    let mut forward = |name: &str| builtins(name);
    let mut resolver = Resolver {
        variables,
        builtins: &mut forward,
        nested_bytes: 0,
        unresolved: None,
    };
    let mut path = inside.iter().map(|name| (*name).to_owned()).collect();
    let text = resolver.expand(text, &mut path)?;
    Ok(Resolved {
        text,
        unresolved: resolver.unresolved,
    })
}

/// Every variable name `text` depends on, including through the values of other variables.
/// Names are as written in the templates; built-ins are left out.
#[must_use]
pub fn referenced_names<V: Variables + ?Sized>(text: &str, variables: &V) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    let mut pending = vec![text.to_owned()];
    while let Some(next) = pending.pop() {
        for token in tokens(&next) {
            if token.name.starts_with('$') || !names.insert(token.name.to_owned()) {
                continue;
            }
            if let Some(value) = variables.lookup(token.name) {
                if value.contains("{{") {
                    pending.push(value.into_owned());
                }
            }
        }
    }
    names
}

/// Replaces only what involves a built-in: `{{$name}}` tokens, and variables whose value
/// leads to one. Everything else stays a template.
///
/// A request passes through this once, after its pre-request scripts, so the request shown
/// and the request sent hold the same generated values.
///
/// # Errors
///
/// [`Error::TooLarge`] when nested values exceed [`MAX_NESTED_BYTES`].
pub fn freeze_builtins<V: Variables + ?Sized>(
    text: &str,
    variables: &V,
    builtins: &mut dyn FnMut(&str) -> Option<String>,
) -> Result<String, Error> {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for token in tokens(text) {
        let written = &text[token.start..token.end];
        out.push_str(&text[last..token.start]);
        last = token.end;
        if token.name.starts_with('$') || leads_to_builtin(token.name, variables) {
            out.push_str(&resolve(written, variables, builtins)?.text);
        } else {
            out.push_str(written);
        }
    }
    out.push_str(&text[last..]);
    Ok(out)
}

fn leads_to_builtin<V: Variables + ?Sized>(name: &str, variables: &V) -> bool {
    let mut seen = BTreeSet::new();
    let mut pending = vec![name.to_owned()];
    while let Some(next) = pending.pop() {
        let Some(value) = variables.lookup(&next) else {
            continue;
        };
        for token in tokens(&value) {
            if token.name.starts_with('$') {
                return true;
            }
            if seen.insert(token.name.to_owned()) {
                pending.push(token.name.to_owned());
            }
        }
    }
    false
}

#[cfg(test)]
mod tests;
