//! JavaScript-compatible primitives.
//!
//! The desktop UI used to run this logic in TypeScript, and its results are stored in
//! collections and compared by users. These helpers reproduce the exact JavaScript
//! behaviour the original code relied on (`JSON.stringify`, `encodeURIComponent`,
//! `String.prototype.trim`, `Number#toString`) so moving the logic to Rust changes no output.

pub mod collate;
pub mod json;
pub mod number;
pub mod uri;

/// Whitespace as matched by JavaScript's `\s` and stripped by `String.prototype.trim`.
#[must_use]
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `String.prototype.trim`.
#[must_use]
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `String.prototype.trimStart`.
#[must_use]
pub fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_space)
}

/// `String.prototype.trimEnd`.
#[must_use]
pub fn trim_end(s: &str) -> &str {
    s.trim_end_matches(is_space)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trim_matches_javascript_whitespace() {
        assert_eq!(trim("\u{FEFF}\u{A0} a b \u{3000}"), "a b");
        // NEL is whitespace in Rust but not in JavaScript.
        assert_eq!(trim("\u{85}a"), "\u{85}a");
        assert_eq!(trim_start("  a "), "a ");
        assert_eq!(trim_end("  a "), "  a");
    }
}
