//! `{{variable}}` templates: scanning, substitution, script reads and built-ins.

use template::builtin::BUILTINS;

use super::{input, ok, respond};
use crate::js::json::{Object, Value};
use crate::variables::{self, Entropy};

fn entropy(now_ms: f64, random: &[u8]) -> Entropy<'_> {
    Entropy {
        now_ms: now_ms as i64,
        random,
    }
}

/// Every `{{name}}`: `[{ start, end, name }]`, in UTF-16 offsets.
#[must_use]
pub fn variables_tokens(text: &str) -> String {
    ok(&variables::token_spans(text))
}

/// `variables_json`: an object of name → value, or `null`.
#[must_use]
pub fn variables_substitute(text: &str, variables_json: &str) -> String {
    respond(
        input::<Value>(variables_json, "variables")
            .and_then(|vars| variables::substitute(text, Some(&vars))),
    )
}

#[must_use]
pub fn variables_replace_in(
    text: &str,
    variables_json: &str,
    now_ms: f64,
    random: &[u8],
) -> String {
    respond(
        input::<Object>(variables_json, "variables")
            .and_then(|vars| variables::replace_in(text, &vars, entropy(now_ms, random))),
    )
}

/// The variable as scripts read it, or `null` when it is not defined.
#[must_use]
pub fn variables_read(name: &str, variables_json: &str) -> String {
    respond(
        input::<Object>(variables_json, "variables").and_then(|vars| variables::read(name, &vars)),
    )
}

#[must_use]
pub fn variables_referenced_names(text: &str, variables_json: &str) -> String {
    respond(
        input::<Object>(variables_json, "variables")
            .map(|vars| variables::referenced_names(text, &vars)),
    )
}

/// `value_json` (a request, settings, …) with every built-in replaced.
#[must_use]
pub fn variables_freeze_builtins(
    value_json: &str,
    variables_json: &str,
    now_ms: f64,
    random: &[u8],
) -> String {
    respond((|| {
        let value: Value = input(value_json, "request")?;
        let vars: Object = input(variables_json, "variables")?;
        variables::freeze_builtins(&value, &vars, entropy(now_ms, random))
    })())
}

/// `[[name, description], …]`, names with their `$`.
#[must_use]
pub fn variables_builtins() -> String {
    ok(&BUILTINS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(json: &str) -> serde_json::Value {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn calls_return_envelopes() {
        assert_eq!(
            parsed(&variables_tokens("a{{ b }}"))["value"],
            serde_json::json!([{ "start": 1, "end": 8, "name": "b" }])
        );
        assert_eq!(
            parsed(&variables_substitute("{{a}}", r#"{"A":"1"}"#))["value"],
            "1"
        );
        assert_eq!(
            parsed(&variables_substitute("{{a}}", "null"))["value"],
            "{{a}}"
        );
        assert_eq!(parsed(&variables_substitute("x", "{"))["ok"], false);
        assert_eq!(
            parsed(&variables_replace_in("{{$timestamp}}", "{}", 5000.7, &[]))["value"],
            "5"
        );
        assert_eq!(
            parsed(&variables_replace_in("{{$guid}}", "{}", 0.0, &[1; 15]))["ok"],
            false
        );
        assert_eq!(
            parsed(&variables_read("a", r#"{"a":"{{b}}","b":"1"}"#))["value"],
            "1"
        );
        assert!(parsed(&variables_read("x", "{}"))["value"].is_null());
        assert_eq!(
            parsed(&variables_referenced_names("{{a}}", r#"{"a":"{{b}}"}"#))["value"],
            serde_json::json!(["a", "b"])
        );
        assert_eq!(
            parsed(&variables_freeze_builtins(
                r#"{"url":"{{$timestamp}}/{{x}}"}"#,
                "{}",
                1000.0,
                &[]
            ))["value"]["url"],
            "1/{{x}}"
        );
        assert_eq!(parsed(&variables_builtins())["value"][0][0], "$guid");
    }
}
