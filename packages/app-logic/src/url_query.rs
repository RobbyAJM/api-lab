//! URL query-string helpers shared by request import and export.

use crate::js::uri::{decode_uri_component_or_keep, encode_uri_component};

/// Splits `text` into literal runs and `{{variable}}` templates (`/\{\{[^}]+\}\}/g`).
fn split_templates(text: &str) -> Vec<(bool, &str)> {
    let mut parts = Vec::new();
    let mut literal_start = 0;
    let mut i = 0;
    let bytes = text.as_bytes();
    while i < bytes.len() {
        if bytes[i..].starts_with(b"{{") {
            let mut j = i + 2;
            while j < bytes.len() && bytes[j] != b'}' {
                j += 1;
            }
            if j > i + 2 && bytes[j..].starts_with(b"}}") {
                if literal_start < i {
                    parts.push((false, &text[literal_start..i]));
                }
                parts.push((true, &text[i..j + 2]));
                i = j + 2;
                literal_start = i;
                continue;
            }
        }
        // Step one UTF-8 character.
        i += text[i..].chars().next().map_or(1, char::len_utf8);
    }
    if literal_start < text.len() {
        parts.push((false, &text[literal_start..]));
    }
    parts
}

/// `encodeURIComponent` that leaves `{{variable}}` templates as typed, so the editor can
/// still highlight and resolve them.
#[must_use]
pub fn encode_query_param_component(value: &str) -> String {
    split_templates(value)
        .into_iter()
        .map(|(is_template, part)| {
            if is_template {
                part.to_owned()
            } else {
                encode_uri_component(part)
            }
        })
        .collect()
}

/// Decodes one query component: `+` is a space, malformed escapes are kept as typed.
#[must_use]
pub fn decode_query_component(raw: &str) -> String {
    decode_uri_component_or_keep(&raw.replace('+', " "))
}

/// The `key=value` pairs of a URL's query string, decoded, in order. Parts without a key are
/// skipped; the `#fragment` is not part of the query.
#[must_use]
pub fn parse_query_pairs(url: &str) -> Vec<(String, String)> {
    let Some(question) = url.find('?') else {
        return Vec::new();
    };
    let rest = &url[question + 1..];
    let raw = rest.split('#').next().unwrap_or("");
    raw.split('&')
        .filter(|part| !part.is_empty())
        .filter_map(|part| {
            let (raw_key, raw_val) = part.split_once('=').unwrap_or((part, ""));
            (!raw_key.is_empty()).then(|| {
                (
                    decode_query_component(raw_key),
                    decode_query_component(raw_val),
                )
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn templates_stay_unencoded() {
        assert_eq!(encode_query_param_component("a b"), "a%20b");
        assert_eq!(encode_query_param_component("{{T}}"), "{{T}}");
        assert_eq!(
            encode_query_param_component("x {{A B}}/{{}}"),
            "x%20{{A B}}%2F%7B%7B%7D%7D"
        );
        assert_eq!(encode_query_param_component("{{{a}}"), "{{{a}}");
        assert_eq!(encode_query_param_component("é{{v}}é"), "%C3%A9{{v}}%C3%A9");
    }

    #[test]
    fn parses_query_pairs() {
        assert_eq!(
            parse_query_pairs("https://x/a?page=2&q=hello%20world&&=x&flag&p=a+b&bad=50%#frag?z=1"),
            vec![
                ("page".into(), "2".into()),
                ("q".into(), "hello world".into()),
                ("flag".into(), String::new()),
                ("p".into(), "a b".into()),
                ("bad".into(), "50%".into()),
            ]
        );
        assert!(parse_query_pairs("https://x/a").is_empty());
        assert!(parse_query_pairs("https://x/a?#x").is_empty());
    }
}
