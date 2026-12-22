//! Turns what Bruno runs around a request into scripts. Its scripts use other names (`bru`,
//! `req`, `res`) with other behaviour, so they are kept as comments; the declarative
//! assertions and variables are simple enough to convert.

use super::scripts::uses_any;
use crate::js::json;

/// Globals that only Bruno has.
const BRUNO_GLOBALS: [&str; 8] = [
    "bru", "req", "res", "test", "expect", "assert", "chai", "require",
];

/// A script as a comment, when it needs Bruno's API; `None` when it can stay as it is.
pub fn commented(code: &str) -> Option<String> {
    if !uses_any(code, &BRUNO_GLOBALS) {
        return None;
    }
    let mut out =
        "// From Bruno, not converted. Rewrite it with pm.* and remove the comment marks."
            .to_owned();
    for line in code.trim_end().lines() {
        out.push_str("\n//");
        if !line.is_empty() {
            out.push(' ');
            out.push_str(line);
        }
    }
    Some(out)
}

/// The value of an expression such as `res.body.items[0].id` in terms of `pm`.
/// `None` when it is anything but a plain path.
pub fn expression(text: &str) -> Option<String> {
    let text = text.trim();
    match text {
        "res.status" => return Some("pm.response.code".to_owned()),
        "res.statusText" => return Some("pm.response.status".to_owned()),
        "res.responseTime" => return Some("pm.response.responseTime".to_owned()),
        _ => {}
    }
    if let Some(path) = text.strip_prefix("res.body") {
        let path = accessors(path)?;
        return (!path.is_empty()).then(|| {
            let steps: String = path
                .iter()
                .map(|step| match step {
                    Step::Name(name) => format!(".{name}"),
                    Step::Index(index) => format!("[{index}]"),
                    Step::Text(key) => format!("[{}]", json::quote(key)),
                })
                .collect();
            format!("pm.response.json(){steps}")
        });
    }
    match accessors(text.strip_prefix("res.headers")?)?.as_slice() {
        [Step::Name(name) | Step::Text(name)] => {
            Some(format!("pm.response.headers.get({})", json::quote(name)))
        }
        _ => None,
    }
}

enum Step<'a> {
    Name(&'a str),
    Index(&'a str),
    Text(&'a str),
}

/// `.a[0]['b-c']`, and nothing else.
fn accessors(text: &str) -> Option<Vec<Step<'_>>> {
    let mut steps = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix('.') {
            let end = after
                .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
                .unwrap_or(after.len());
            let name = &after[..end];
            if name.is_empty() || name.starts_with(|c: char| c.is_ascii_digit()) {
                return None;
            }
            steps.push(Step::Name(name));
            rest = &after[end..];
        } else {
            let after = rest.strip_prefix('[')?;
            if let Some(quote) = after.chars().next().filter(|c| matches!(c, '"' | '\'')) {
                let (key, after) = after[1..].split_once(quote)?;
                if key.contains('\\') {
                    return None;
                }
                steps.push(Step::Text(key));
                rest = after.strip_prefix(']')?;
            } else {
                let (index, after) = after.split_once(']')?;
                if index.is_empty() || !index.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                steps.push(Step::Index(index));
                rest = after;
            }
        }
    }
    Some(steps)
}

/// A value as Bruno reads it: a number, a boolean, `null`, or text with or without quotes.
/// `None` when it has variables, which a script does not replace.
fn literal(text: &str) -> Option<String> {
    let text = text.trim();
    if text.contains("{{") {
        return None;
    }
    if matches!(text, "true" | "false" | "null" | "undefined") {
        return Some(text.to_owned());
    }
    for quote in ['"', '\''] {
        let inner = text
            .strip_prefix(quote)
            .and_then(|t| t.strip_suffix(quote))
            .filter(|t| !t.contains(quote));
        if let Some(inner) = inner {
            return Some(json::quote(inner));
        }
    }
    Some(number(text).unwrap_or_else(|| json::quote(text)))
}

fn number(text: &str) -> Option<String> {
    let looks_numeric = !text.is_empty()
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'-'));
    let n: f64 = looks_numeric.then(|| text.parse().ok())??;
    // Beyond this JavaScript would change it; Bruno keeps it as text.
    (n.abs() < 9_007_199_254_740_991.0).then(|| json::Value::Number(n).to_display())
}

/// `pm.test(…)` for a declarative assertion; `None` when it needs a person.
pub fn assertion(expression_text: &str, operator: &str, value: &str) -> Option<String> {
    let actual = expression(expression_text)?;
    let expect = |what: &str, rest: String| format!("pm.expect({what}).to.{rest}");
    let holds = |condition: String| format!("pm.expect({condition}).to.be.true");
    let is_a = |kind: &str| expect(&actual, format!("be.a({})", json::quote(kind)));
    let compare = |sign: &str| {
        let wanted = number(value.trim())?;
        Some(holds(format!("{actual} {sign} {wanted}")))
    };
    let of_text = |method: &str| {
        let wanted = json::quote(&unquoted(value)?);
        Some(format!("String({actual}).{method}({wanted})"))
    };
    let pattern = || {
        let (source, flags) = regex_parts(&unquoted(value)?);
        let flags = if flags.is_empty() {
            String::new()
        } else {
            format!(", {}", json::quote(&flags))
        };
        Some(format!(
            "new RegExp({}{flags}).test({actual})",
            json::quote(&source)
        ))
    };
    let list = || {
        let inner = value.trim();
        let inner = inner
            .strip_prefix('[')
            .and_then(|t| t.strip_suffix(']'))
            .unwrap_or(inner);
        let items: Option<Vec<String>> = inner.split(',').map(literal).collect();
        Some(items?.join(", "))
    };
    let statement = match operator.trim() {
        "eq" | "equals" => expect(&actual, format!("equal({})", literal(value)?)),
        "neq" | "notEquals" => expect(&actual, format!("not.equal({})", literal(value)?)),
        "gt" => compare(">")?,
        "gte" => compare(">=")?,
        "lt" => compare("<")?,
        "lte" => compare("<=")?,
        "between" => {
            let (low, high) = value.split_once(',')?;
            let (low, high) = (number(low.trim())?, number(high.trim())?);
            holds(format!("{actual} >= {low} && {actual} <= {high}"))
        }
        "in" => expect(&actual, format!("be.oneOf([{}])", list()?)),
        "notIn" => expect(&actual, format!("not.be.oneOf([{}])", list()?)),
        "contains" => expect(&actual, format!("include({})", literal(value)?)),
        "notContains" => expect(&actual, format!("not.include({})", literal(value)?)),
        "startsWith" => holds(of_text("startsWith")?),
        "endsWith" => holds(of_text("endsWith")?),
        "matches" => holds(pattern()?),
        "notMatches" => holds(format!("!{}", pattern()?)),
        "length" => expect(
            &format!("{actual}.length"),
            format!("equal({})", number(value.trim())?),
        ),
        "isEmpty" => expect(
            &format!("Object.keys({actual}).length"),
            "equal(0)".to_owned(),
        ),
        "isNotEmpty" => expect(
            &format!("Object.keys({actual}).length"),
            "not.equal(0)".to_owned(),
        ),
        "isNull" => expect(&actual, "equal(null)".to_owned()),
        "isUndefined" => expect(&actual, "equal(undefined)".to_owned()),
        "isDefined" => expect(&actual, "not.equal(undefined)".to_owned()),
        "isTruthy" => holds(format!("!!{actual}")),
        "isFalsy" => holds(format!("!{actual}")),
        "isNumber" => is_a("number"),
        "isString" => is_a("string"),
        "isBoolean" => is_a("boolean"),
        "isArray" => is_a("array"),
        "isJson" => is_a("object"),
        _ => return None,
    };
    let name = [expression_text.trim(), operator.trim(), value.trim()]
        .join(" ")
        .trim()
        .to_owned();
    Some(format!(
        "pm.test({}, () => {{ {statement}; }});",
        json::quote(&name)
    ))
}

/// The text of a value, without the quotes it may have.
fn unquoted(value: &str) -> Option<String> {
    let value = value.trim();
    if value.contains("{{") {
        return None;
    }
    let inner = ['"', '\''].iter().find_map(|quote| {
        value
            .strip_prefix(*quote)
            .and_then(|t| t.strip_suffix(*quote))
    });
    Some(inner.unwrap_or(value).to_owned())
}

/// `/source/flags` or just the source.
fn regex_parts(text: &str) -> (String, String) {
    let parts = text
        .strip_prefix('/')
        .and_then(|rest| rest.rsplit_once('/'))
        .filter(|(_, flags)| flags.bytes().all(|b| b"gimsuy".contains(&b)));
    match parts {
        // With `g` the result would depend on earlier calls.
        Some((source, flags)) => (source.to_owned(), flags.replace('g', "")),
        None => (text.to_owned(), String::new()),
    }
}
