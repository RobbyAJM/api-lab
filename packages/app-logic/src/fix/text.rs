//! The small text transforms the FIX views share, written out from the regular expressions
//! the TypeScript used so results match character for character.

use crate::js::{is_space, trim};

/// `name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')`:
/// splits PascalCase (`MarketDataRequest` → `Market Data Request`, `IOIQualifier` →
/// `IOI Qualifier`).
#[must_use]
pub fn split_camel_case(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut first = Vec::with_capacity(chars.len() + 8);
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if (c.is_ascii_lowercase() || c.is_ascii_digit())
            && chars.get(i + 1).is_some_and(char::is_ascii_uppercase)
        {
            first.extend([c, ' ', chars[i + 1]]);
            i += 2;
        } else {
            first.push(c);
            i += 1;
        }
    }

    // An upper-case run of two or more followed by a lower-case letter: the space goes
    // before the run's last letter. A failed match anywhere in a run fails for all of it.
    let mut out = String::with_capacity(first.len() + 8);
    let mut i = 0;
    while i < first.len() {
        if first[i].is_ascii_uppercase() {
            let mut end = i;
            while end < first.len() && first[end].is_ascii_uppercase() {
                end += 1;
            }
            if end - i >= 2 && first.get(end).is_some_and(char::is_ascii_lowercase) {
                out.extend(&first[i..end - 1]);
                out.push(' ');
                out.push(first[end - 1]);
                out.push(first[end]);
                i = end + 1;
            } else {
                out.extend(&first[i..end]);
                i = end;
            }
        } else {
            out.push(first[i]);
            i += 1;
        }
    }
    out
}

/// `formatFixMessageName`: PascalCase dictionary names as words.
#[must_use]
pub fn format_message_name(name: &str) -> String {
    trim(&split_camel_case(name)).to_owned()
}

/// `value.replace(/_+/g, ' ')`
#[must_use]
pub fn underscores_to_spaces(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut in_run = false;
    for c in value.chars() {
        if c == '_' {
            if !in_run {
                out.push(' ');
            }
            in_run = true;
        } else {
            out.push(c);
            in_run = false;
        }
    }
    out
}

/// `value.replace(/\s+/g, ' ')`
#[must_use]
pub fn collapse_spaces(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut in_run = false;
    for c in value.chars() {
        if is_space(c) {
            if !in_run {
                out.push(' ');
            }
            in_run = true;
        } else {
            out.push(c);
            in_run = false;
        }
    }
    out
}

/// Enum names (`NEW_ORDER`) and identifiers (`FIX_RELAY`) as readable words.
#[must_use]
pub fn words_from_identifier(value: &str) -> String {
    trim(&collapse_spaces(&underscores_to_spaces(value))).to_owned()
}

/// `/^\d+$/`
#[must_use]
pub fn is_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

/// `text.length` in UTF-16 code units.
#[must_use]
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// Whether `text` ends with `suffix`, ASCII letters compared case-insensitively
/// (a JavaScript `/suffix$/i` without the `u` flag, for an ASCII suffix).
#[must_use]
pub fn ends_with_ignore_ascii_case(text: &str, suffix: &str) -> bool {
    text.len() >= suffix.len()
        && text.as_bytes()[text.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_pascal_case_like_the_regular_expressions() {
        let cases = [
            ("MarketDataRequest", "Market Data Request"),
            ("IOI", "IOI"),
            ("IOIQualifier", "IOI Qualifier"),
            ("NewOrderSingle", "New Order Single"),
            ("ListStatusRequest2", "List Status Request2"),
            ("Order2Cancel", "Order2 Cancel"),
            ("ABCdEFGh", "AB Cd EF Gh"),
            ("XMLnonFIX", "XM Lnon FIX"),
            ("aB", "a B"),
            ("", ""),
            ("Ünïcode", "Ünïcode"),
        ];
        for (input, expected) in cases {
            assert_eq!(split_camel_case(input), expected, "{input}");
        }
        assert_eq!(format_message_name(" Heartbeat "), "Heartbeat");
    }

    #[test]
    fn turns_identifiers_into_words() {
        assert_eq!(words_from_identifier("FIX_RELAY"), "FIX RELAY");
        assert_eq!(words_from_identifier("__A__B  C_"), "A B C");
        assert_eq!(underscores_to_spaces("A__B_"), "A B ");
        assert!(ends_with_ignore_ascii_case("MDReqID", "reqid"));
        assert!(!ends_with_ignore_ascii_case("ID", "reqid"));
        assert_eq!(utf16_len("a😀"), 3);
        assert!(is_digits("0042"));
        assert!(!is_digits("") && !is_digits("4a"));
    }
}
