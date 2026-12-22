//! Recognises values that should not be shared.

use sensitive_names::is_sensitive_name;

/// Whether `text` is nothing but `{{variables}}`, which reveal no value.
#[must_use]
pub fn is_template_only(text: &str) -> bool {
    let mut rest = text;
    let mut any = false;
    for token in template::tokens(text) {
        let before = &text[text.len() - rest.len()..token.start];
        if !before.trim().is_empty() {
            return false;
        }
        rest = &text[token.end..];
        any = true;
    }
    any && rest.trim().is_empty()
}

/// Whether a variable holds a secret, judging by its name: not when the value is empty,
/// another variable, an address, a number or a boolean.
#[must_use]
pub fn looks_secret(name: &str, value: &str) -> bool {
    let value = value.trim();
    is_sensitive_name(name)
        && !value.is_empty()
        && !is_template_only(value)
        && !value.contains("://")
        && value.parse::<f64>().is_err()
        && !matches!(value.to_ascii_lowercase().as_str(), "true" | "false")
}
