//! `String.prototype.localeCompare` for the labels the UI sorts (service tags, message
//! names). Follows the Unicode root collation the browser applies by default for ASCII:
//! letters compare case-insensitively first, punctuation and spaces sort before digits and
//! digits before letters, and only then does lowercase come before uppercase.
//! Latin letters with diacritics (U+00C0..U+024F) sort with their base letter, the accent
//! breaking ties before case does; `ß`, `æ` and `œ` expand to two letters. Other
//! characters fall back to code-point order after all ASCII.

use std::cmp::Ordering;

/// ASCII punctuation and symbols in root collation order (all sort before digits).
const PUNCTUATION_ORDER: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";

/// Base letters of U+00C0..U+024F (`-` where the character is not a letter plus accents).
const LATIN_BASES: &str = "aaaaaa-ceeeeiiii-nooooo--uuuuy--aaaaaa-ceeeeiiii-nooooo--uuuuy-yaaaaaaccccccccdd--eeeeeeeeeegggggggghh--iiiiiiiii---jjkk-llllll----nnnnnn---oooooo--rrrrrrsssssssstttt--uuuuuuuuuuuuwwyyyzzzzzz---------------------------------oo-------------uu----------------------------aaiioouuuuuuuuuu-aaaa----ggkkoooo--j---gg--nnaa----aaaaeeeeiiiioooorrrruuuusstt--hh------aaeeooooooooyy----------------------------";

/// The base letter of an accented Latin letter.
fn latin_base(c: char) -> Option<char> {
    let index = (c as u32).checked_sub(0xC0)? as usize;
    LATIN_BASES
        .as_bytes()
        .get(index)
        .map(|&b| b as char)
        .filter(|&b| b != '-')
}

/// The letters a character sorts as, ignoring accents and case.
fn sort_letters(c: char) -> Vec<char> {
    match c {
        '\u{DF}' => vec!['s', 's'],
        '\u{C6}' | '\u{E6}' => vec!['a', 'e'],
        '\u{152}' | '\u{153}' => vec!['o', 'e'],
        _ => vec![latin_base(c).unwrap_or(c)],
    }
}

/// Secondary weight: unaccented before accented.
fn secondary(c: char) -> u32 {
    if latin_base(c).is_some()
        || matches!(c, '\u{DF}' | '\u{C6}' | '\u{E6}' | '\u{152}' | '\u{153}')
    {
        c as u32
    } else {
        0
    }
}

/// Primary weight: class and position, ignoring case and accents.
fn primary(c: char) -> (u8, u32) {
    if c.is_whitespace() {
        return (0, c as u32);
    }
    if let Some(pos) = PUNCTUATION_ORDER.find(c) {
        return (1, pos as u32);
    }
    if c.is_ascii_digit() {
        return (2, c as u32);
    }
    if c.is_ascii_alphabetic() {
        return (3, c.to_ascii_lowercase() as u32);
    }
    (4, c as u32)
}

/// Tertiary weight: lowercase before uppercase.
fn tertiary(c: char) -> u8 {
    u8::from(c.is_uppercase())
}

/// Compares like `a.localeCompare(b)` in an English browser locale.
#[must_use]
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    let primary_a = a.chars().flat_map(sort_letters).map(primary);
    let primary_b = b.chars().flat_map(sort_letters).map(primary);
    primary_a
        .cmp(primary_b)
        .then_with(|| a.chars().map(secondary).cmp(b.chars().map(secondary)))
        .then_with(|| a.chars().map(tertiary).cmp(b.chars().map(tertiary)))
}

#[cfg(test)]
mod tests {
    use super::locale_compare;
    use std::cmp::Ordering::{Equal, Greater, Less};

    #[test]
    fn orders_like_the_browser() {
        assert_eq!(locale_compare("apple", "Banana"), Less);
        assert_eq!(locale_compare("Banana", "apple"), Greater);
        assert_eq!(locale_compare("a", "A"), Less);
        assert_eq!(
            locale_compare("Order Cancel Request", "Order Cancel/Replace Request"),
            Less
        );
        assert_eq!(locale_compare("Item2", "Item10"), Greater);
        assert_eq!(locale_compare("user_api", "userApi"), Less);
        assert_eq!(locale_compare("Default", "Default"), Equal);
        let mut tags = vec!["Users", "auth", "Admin", "1-health", "_internal"];
        tags.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(tags, ["_internal", "1-health", "Admin", "auth", "Users"]);
        assert_eq!(locale_compare("\u{E4}", "b"), Less);
        assert_eq!(locale_compare("a", "\u{E4}"), Less);
        assert_eq!(locale_compare("\u{E9}t\u{E9}", "Ete"), Greater);
        assert_eq!(locale_compare("Stra\u{DF}e", "Strasse"), Greater);
        assert_eq!(locale_compare("\u{3B1}", "z"), Greater);
    }
}
