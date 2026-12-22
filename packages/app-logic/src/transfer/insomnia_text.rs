//! Insomnia's templates (Nunjucks) as `{{name}}`.

use std::collections::BTreeSet;

use crate::js::json::Value;

/// `{{ _.name }}` becomes `{{name}}`. What has no equivalent stays as text and is added to
/// `odd`: template tags (`{% uuid %}`) and expressions (`{{ _.a | upper }}`).
pub fn convert(text: &str, odd: &mut BTreeSet<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('{') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let close = match rest.as_bytes().get(1) {
            Some(b'{') => "}}",
            Some(b'%') => "%}",
            _ => {
                out.push('{');
                rest = &rest[1..];
                continue;
            }
        };
        let Some(end) = rest[2..].find(close).map(|i| i + 2) else {
            break;
        };
        let inner = rest[2..end].trim_matches('-').trim();
        let whole = &rest[..end + 2];
        if close == "%}" {
            let tag = inner.split_whitespace().next().unwrap_or_default();
            odd.insert(format!("{{% {tag} %}}"));
            out.push_str(whole);
        } else if let Some(name) = variable(inner) {
            out.push_str("{{");
            out.push_str(&name);
            out.push_str("}}");
        } else {
            if !inner.is_empty() {
                odd.insert(format!("{{{{ {inner} }}}}"));
            }
            out.push_str(whole);
        }
        rest = &rest[end + 2..];
    }
    out.push_str(rest);
    out
}

/// [`convert`] for every text inside a value; keys stay.
pub fn convert_all(value: &Value, odd: &mut BTreeSet<String>) -> Value {
    match value {
        Value::String(text) => Value::String(convert(text, odd)),
        Value::Array(items) => Value::Array(items.iter().map(|v| convert_all(v, odd)).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), convert_all(v, odd)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// The variable a path such as `_.a.b`, `_['a-b']` or `a[0]` names.
fn variable(path: &str) -> Option<String> {
    let is_word = |c: char| c.is_alphanumeric() || matches!(c, '_' | '-' | '$');
    let word = |text: &str| text.find(|c| !is_word(c)).unwrap_or(text.len());
    let first = word(path);
    if first == 0 {
        return None;
    }
    let mut parts = vec![&path[..first]];
    let mut rest = &path[first..];
    while !rest.is_empty() {
        if let Some(member) = rest.strip_prefix('.') {
            let len = word(member);
            if len == 0 {
                return None;
            }
            parts.push(&member[..len]);
            rest = &member[len..];
        } else {
            let (key, after) = rest.strip_prefix('[')?.split_once(']')?;
            let key = key.trim();
            let quoted = ['\'', '"']
                .into_iter()
                .find_map(|q| key.strip_prefix(q)?.strip_suffix(q));
            let is_index = !key.is_empty() && key.bytes().all(|b| b.is_ascii_digit());
            parts.push(
                quoted
                    .or(is_index.then_some(key))
                    .filter(|k| !k.is_empty())?,
            );
            rest = after;
        }
    }
    if parts[0] == "_" {
        parts.remove(0);
    }
    (!parts.is_empty()).then(|| parts.join("."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variables_lose_their_prefix_and_the_rest_is_named() {
        for (from, to, odd) in [
            ("{{ _.host }}/{{_.a.b}}", "{{host}}/{{a.b}}", ""),
            (
                "{{ _['base-url'] }}{{ _[\"x\"].y[0] }}",
                "{{base-url}}{{x.y.0}}",
                "",
            ),
            ("{{ token }} {{- _.t -}}", "{{token}} {{t}}", ""),
            (
                "{{ _.a | upper }}",
                "{{ _.a | upper }}",
                "{{ _.a | upper }}",
            ),
            (
                "{{ f(1) }}{{ _ }}{{}}",
                "{{ f(1) }}{{ _ }}{{}}",
                "{{ _ }} {{ f(1) }}",
            ),
            ("a{% uuid 'v4' %}b", "a{% uuid 'v4' %}b", "{% uuid %}"),
            (r#"{"a":{"b":"{{ _.c }}"}}"#, r#"{"a":{"b":"{{c}}"}}"#, ""),
            ("{{ _.open", "{{ _.open", ""),
            ("é{{ _.é }}{", "é{{é}}{", ""),
        ] {
            let mut found = BTreeSet::new();
            assert_eq!(convert(from, &mut found), to);
            assert_eq!(
                found.into_iter().collect::<Vec<_>>().join(" "),
                odd,
                "{from}"
            );
        }
    }
}
