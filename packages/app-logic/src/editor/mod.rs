//! Editor logic: spec-aware JSON completion for request bodies, completion for the
//! JavaScript script editors, and the script API dictionary.
//!
//! Editors address text by UTF-16 offsets (`selectionStart`, `string[i]`), so the caret
//! scanners here work on UTF-16 code units through [`Utf16`] and report UTF-16 offsets.

pub mod dictionary;
pub mod script;
pub mod spec;

#[cfg(test)]
mod tests;

use crate::js::is_space;

/// A string as JavaScript indexes it: UTF-16 code units.
pub struct Utf16 {
    units: Vec<u16>,
}

impl Utf16 {
    #[must_use]
    pub fn new(text: &str) -> Self {
        Self {
            units: text.encode_utf16().collect(),
        }
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.units.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.units.is_empty()
    }

    /// `text[i]` (`None` past either end).
    #[must_use]
    pub fn at(&self, index: usize) -> Option<u16> {
        self.units.get(index).copied()
    }

    /// `text[i] === ch` for an ASCII `ch`.
    #[must_use]
    pub fn is(&self, index: usize, ch: u8) -> bool {
        self.at(index) == Some(u16::from(ch))
    }

    /// `text[i]` at a signed index (`text[-1]` is `undefined`).
    #[must_use]
    pub fn at_signed(&self, index: isize) -> Option<u16> {
        usize::try_from(index).ok().and_then(|i| self.at(i))
    }

    /// `text.slice(start, end)` for in-range, ordered offsets (clamped otherwise).
    #[must_use]
    pub fn slice(&self, start: usize, end: usize) -> String {
        let end = end.min(self.units.len());
        let start = start.min(end);
        String::from_utf16_lossy(&self.units[start..end])
    }

    #[must_use]
    pub fn units(&self, start: usize, end: usize) -> &[u16] {
        let end = end.min(self.units.len());
        &self.units[start.min(end)..end]
    }

    /// `text.indexOf(needle, from)` for an ASCII needle.
    #[must_use]
    pub fn index_of(&self, needle: &str, from: usize) -> Option<usize> {
        let needle: Vec<u16> = needle.encode_utf16().collect();
        if from > self.units.len() || needle.len() > self.units.len() {
            return None;
        }
        (from..=self.units.len() - needle.len())
            .find(|&i| self.units[i..i + needle.len()] == needle[..])
    }
}

/// `/\s/.test(ch)` for one code unit.
#[must_use]
pub fn is_space_unit(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_some_and(is_space)
}

/// The unit as an ASCII byte, if it is one.
#[must_use]
pub fn ascii(unit: Option<u16>) -> Option<u8> {
    unit.and_then(|u| u8::try_from(u).ok()).filter(u8::is_ascii)
}

/// UTF-16 length of a string.
#[must_use]
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}
