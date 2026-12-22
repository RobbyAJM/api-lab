//! `{{variable}}` templates in the desktop UI: previews, scripts and highlighting. The rules
//! live in the `template` crate, which the native sender uses as well.

use std::borrow::Cow;
use std::collections::BTreeSet;

use template::{builtin, Variables};

use crate::js::json::{self, Object, Value};

/// A `{ name: value }` object as sent by the UI. Values that are not strings read as text.
struct Map<'a>(&'a Object);

impl Variables for Map<'_> {
    fn exact(&self, name: &str) -> Option<Cow<'_, str>> {
        self.0.get(name).map(|value| match value {
            Value::String(s) => Cow::Borrowed(s.as_str()),
            other => Cow::Owned(other.to_display()),
        })
    }

    fn ignoring_case(&self, name: &str) -> Option<&str> {
        self.0
            .iter()
            .map(|(key, _)| key.as_str())
            .filter(|key| key.eq_ignore_ascii_case(name))
            .min()
    }
}

/// The current time and random bytes, given by the caller. Each built-in that needs random
/// bytes takes the next 16.
pub struct Entropy<'a> {
    pub now_ms: i64,
    pub random: &'a [u8],
}

struct Builtins<'a> {
    entropy: Entropy<'a>,
    exhausted: bool,
}

impl<'a> Builtins<'a> {
    fn new(entropy: Entropy<'a>) -> Self {
        Self {
            entropy,
            exhausted: false,
        }
    }

    fn value(&mut self, name: &str) -> Option<String> {
        let (random, exhausted) = (&mut self.entropy.random, &mut self.exhausted);
        builtin::value(name, self.entropy.now_ms, || {
            if let Some((next, rest)) = random.split_first_chunk::<16>() {
                *random = rest;
                *next
            } else {
                *exhausted = true;
                [0; 16]
            }
        })
    }

    fn finish<T>(&self, value: T) -> Result<T, String> {
        if self.exhausted {
            return Err("Too many random built-in variables in one request".to_owned());
        }
        Ok(value)
    }
}

/// A `{{name}}` of a text, in UTF-16 offsets as JavaScript counts them.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct TokenSpan<'a> {
    pub start: usize,
    pub end: usize,
    pub name: &'a str,
}

/// Every template token of `text`.
#[must_use]
pub fn token_spans(text: &str) -> Vec<TokenSpan<'_>> {
    let mut units = 0;
    let mut at = 0;
    template::tokens(text)
        .into_iter()
        .map(|token| {
            units += crate::response::utf16_len(&text[at..token.start]);
            let start = units;
            units += crate::response::utf16_len(&text[token.start..token.end]);
            at = token.end;
            TokenSpan {
                start,
                end: units,
                name: token.name,
            }
        })
        .collect()
}

/// Replaces `{{name}}` tokens, nested values included. Unknown names and built-ins stay as
/// they are.
///
/// # Errors
///
/// Fails when nested values grow past the size limit.
pub fn substitute(text: &str, variables: Option<&Value>) -> Result<String, String> {
    match variables {
        Some(Value::Object(map)) if !map.is_empty() => {
            template::resolve(text, &Map(map), &mut |_| None)
                .map(|done| done.text)
                .map_err(|e| e.to_string())
        }
        _ => Ok(text.to_owned()),
    }
}

/// `pm.variables.replaceIn`: [`substitute`] with new values for the built-ins.
///
/// # Errors
///
/// Fails when nested values grow past the size limit or the random bytes run out.
pub fn replace_in(text: &str, variables: &Object, entropy: Entropy<'_>) -> Result<String, String> {
    let mut builtins = Builtins::new(entropy);
    let done = template::resolve(text, &Map(variables), &mut |name| builtins.value(name))
        .map_err(|e| e.to_string())?;
    builtins.finish(done.text)
}

/// The value of variable `name` as scripts read it: templates inside it are resolved, a
/// reference back to itself stays.
///
/// # Errors
///
/// Fails when nested values grow past the size limit.
pub fn read(name: &str, variables: &Object) -> Result<Option<String>, String> {
    let map = Map(variables);
    let Some(raw) = map.exact(name) else {
        return Ok(None);
    };
    template::resolve_inside(&raw, &map, &mut |_| None, &[name])
        .map(|done| Some(done.text))
        .map_err(|e| e.to_string())
}

/// Names `text` depends on, directly or through other values.
#[must_use]
pub fn referenced_names(text: &str, variables: &Object) -> BTreeSet<String> {
    template::referenced_names(text, &Map(variables))
}

/// Gives every built-in of a request its value (see [`template::freeze_builtins`]), in keys
/// and values at any depth. The rest of the request keeps its templates.
///
/// # Errors
///
/// Fails when nested values grow past the size limit or the random bytes run out.
pub fn freeze_builtins(
    request: &Value,
    variables: &Object,
    entropy: Entropy<'_>,
) -> Result<Value, String> {
    let map = Map(variables);
    let mut builtins = Builtins::new(entropy);
    let frozen = freeze(request, &map, &mut builtins)?;
    builtins.finish(frozen)
}

fn freeze(value: &Value, map: &Map<'_>, builtins: &mut Builtins<'_>) -> Result<Value, String> {
    Ok(match value {
        Value::String(text) => Value::String(freeze_text(text, map, builtins)?),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| freeze(item, map, builtins))
                .collect::<Result<_, _>>()?,
        ),
        Value::Object(fields) => {
            // These bodies are JSON around the user's text: replace inside its strings, so a
            // value with quotes in it cannot break the JSON.
            let wrapped = matches!(
                fields.get("body_type").and_then(Value::as_str),
                Some("multipart" | "binary")
            );
            let mut out = Object::new();
            for (key, field) in fields.iter() {
                let field = match field {
                    Value::String(text) if wrapped && key == "body" => {
                        Value::String(freeze_json_text(text, map, builtins)?)
                    }
                    _ => freeze(field, map, builtins)?,
                };
                out.insert(freeze_text(key, map, builtins)?, field);
            }
            Value::Object(out)
        }
        other => other.clone(),
    })
}

fn freeze_text(text: &str, map: &Map<'_>, builtins: &mut Builtins<'_>) -> Result<String, String> {
    if !text.contains("{{") {
        return Ok(text.to_owned());
    }
    template::freeze_builtins(text, map, &mut |name| builtins.value(name))
        .map_err(|e| e.to_string())
}

fn freeze_json_text(
    text: &str,
    map: &Map<'_>,
    builtins: &mut Builtins<'_>,
) -> Result<String, String> {
    if !text.contains("{{") {
        return Ok(text.to_owned());
    }
    match json::from_str::<Value>(text) {
        Ok(parsed) => {
            let frozen = freeze(&parsed, map, builtins)?;
            serde_json::to_string(&frozen).map_err(|e| e.to_string())
        }
        // Not JSON: a raw Base64 body, which holds no templates.
        Err(_) => Ok(text.to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(text: &str) -> Value {
        json::from_str(text).unwrap()
    }

    fn object(text: &str) -> Object {
        match json(text) {
            Value::Object(map) => map,
            _ => panic!("not an object"),
        }
    }

    const POOL: [u8; 48] = {
        let mut bytes = [0; 48];
        bytes[16] = 1;
        bytes[32] = 2;
        bytes
    };

    fn entropy() -> Entropy<'static> {
        Entropy {
            now_ms: 1_000_500,
            random: &POOL,
        }
    }

    #[test]
    fn substitutes_with_the_senders_rules() {
        let vars = json(
            r#"{"NUCONNECTOR_GRPC_URL":"127.0.0.1:3100","ApiKey":"secret_123","n":5,"base-url":"http://{{host.name}}","host.name":"x.dev"}"#,
        );
        let sub = |text: &str| substitute(text, Some(&vars)).unwrap();
        assert_eq!(
            sub("http://{{nuconnector_grpc_url}}/api"),
            "http://127.0.0.1:3100/api"
        );
        assert_eq!(sub("Bearer {{ apikey }}"), "Bearer secret_123");
        assert_eq!(sub("{{\u{a0}ApiKey\t}}"), "secret_123");
        assert_eq!(sub("{{MISSING_VAR}}"), "{{MISSING_VAR}}");
        assert_eq!(sub("{{n}}"), "5");
        assert_eq!(sub("{{{ApiKey}}}"), "{secret_123}");
        assert_eq!(sub("{{a b}} {{}} {{ApiKey"), "{{a b}} {{}} {{ApiKey");
        assert_eq!(sub("{{base-url}}/{{$guid}}"), "http://x.dev/{{$guid}}");
        assert_eq!(substitute("{{x}}", None).unwrap(), "{{x}}");
        assert_eq!(substitute("{{x}}", Some(&json("{}"))).unwrap(), "{{x}}");
    }

    #[test]
    fn spans_count_utf16_units() {
        assert_eq!(
            token_spans("😀{{a}}é{{ $guid }}"),
            [
                TokenSpan { start: 2, end: 7, name: "a" },
                TokenSpan { start: 8, end: 19, name: "$guid" },
            ]
        );
    }

    #[test]
    fn replace_in_generates_builtins() {
        let vars = object(r#"{"id":"r-{{$guid}}"}"#);
        assert_eq!(
            replace_in("{{id}} {{$timestamp}} {{$isoTimestamp}} {{no}}", &vars, entropy()).unwrap(),
            "r-00000000-0000-4000-8000-000000000000 1000 1970-01-01T00:16:40.500Z {{no}}"
        );
        assert!(replace_in(&"{{$guid}}".repeat(4), &vars, entropy()).is_err());
    }

    #[test]
    fn reading_a_variable_expands_it_once() {
        let vars = object(r#"{"a":"{{b}}/{{a}}","b":"1","g":"{{$guid}}"}"#);
        assert_eq!(read("a", &vars).unwrap().as_deref(), Some("1/{{a}}"));
        assert_eq!(read("g", &vars).unwrap().as_deref(), Some("{{$guid}}"));
        assert_eq!(read("A", &vars).unwrap(), None);
    }

    #[test]
    fn freezing_a_request_touches_only_builtins() {
        let vars = object(r#"{"id":"{{$guid}}","host":"x.dev"}"#);
        let request = json(
            r#"{"url":"{{host}}/{{id}}","headers":{"X-{{$timestamp}}":"{{id}}"},"payload":[{"n":1,"t":"{{$timestamp}}"}],"body":"{{host}}"}"#,
        );
        assert_eq!(
            serde_json::to_string(&freeze_builtins(&request, &vars, entropy()).unwrap()).unwrap(),
            r#"{"url":"{{host}}/00000000-0000-4000-8000-000000000000","headers":{"X-1000":"01000000-0000-4000-8000-000000000000"},"payload":[{"n":1,"t":"1000"}],"body":"{{host}}"}"#
        );
    }

    #[test]
    fn freezing_keeps_wrapped_bodies_valid_json() {
        let vars = object(r#"{"quoted":"say \"{{$timestamp}}\""}"#);
        let body = r#"[{"name":"q","value":"{{quoted}}"},{"name":"f","data":"AAEC"}]"#;
        let request = json(&serde_json::json!({ "body_type": "multipart", "body": body }).to_string());
        let frozen = freeze_builtins(&request, &vars, entropy()).unwrap();
        let text = frozen.get("body").and_then(Value::as_str).unwrap();
        let parsed = json(text);
        assert_eq!(
            parsed.as_array().unwrap()[0].get("value").and_then(Value::as_str),
            Some(r#"say "1000""#)
        );
        let raw = json(r#"{"body_type":"binary","body":"AAEC{{"}"#);
        assert_eq!(freeze_builtins(&raw, &vars, entropy()).unwrap(), raw);
    }

    #[test]
    fn names_are_followed_through_values() {
        let vars = object(r#"{"url":"https://{{host}}","host":"a"}"#);
        assert_eq!(
            referenced_names("{{url}}/{{x}}", &vars).into_iter().collect::<Vec<_>>(),
            ["host", "url", "x"]
        );
    }
}
