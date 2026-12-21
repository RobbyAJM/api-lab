//! FIX protocol logic for the desktop FIX workbench: the dictionary index, the parsed
//! message inspector, the raw editor's syntax tokens, the Advanced Message Builder and the
//! session helpers.

pub mod builder;
pub mod dictionary;
pub mod highlight;
pub mod parsed;
pub mod session;
pub mod text;

#[cfg(test)]
mod tests;

/// Header and trailer tags the native session strips and writes itself.
pub const SESSION_ENVELOPE_TAGS: [u32; 7] = [8, 9, 10, 34, 49, 52, 56];

/// Application MsgTypes listed first in the builder's picker, in this order.
pub const COMMON_APP_MESSAGE_TYPES: [&str; 10] =
    ["D", "G", "F", "H", "V", "R", "S", "c", "x", "AE"];
