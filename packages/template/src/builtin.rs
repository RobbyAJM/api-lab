//! Built-in variables: `{{$guid}}`, `{{$randomUUID}}`, `{{$timestamp}}`, `{{$isoTimestamp}}`
//! and `{{$randomInt}}`, with the meaning they have in Postman.
//!
//! The clock and the random bytes are arguments, so every value can be tested exactly.

/// The names, with their `$`, and what each one produces.
pub const BUILTINS: [(&str, &str); 5] = [
    ("$guid", "Random UUID (v4)"),
    ("$randomUUID", "Random UUID (v4)"),
    ("$timestamp", "Current time in seconds since 1970"),
    ("$isoTimestamp", "Current time as ISO 8601, in UTC"),
    ("$randomInt", "Random whole number from 0 to 1000"),
];

/// Whether `name` (with its `$`) is a built-in.
#[must_use]
pub fn is_builtin(name: &str) -> bool {
    BUILTINS.iter().any(|(known, _)| *known == name)
}

/// The value of a built-in at `now_ms` (milliseconds since 1970), or `None` for another name.
/// `random` is called only by the built-ins that need it.
#[must_use]
pub fn value(name: &str, now_ms: i64, random: impl FnOnce() -> [u8; 16]) -> Option<String> {
    match name {
        "$guid" | "$randomUUID" => Some(uuid_v4(random())),
        "$timestamp" => Some(now_ms.div_euclid(1000).to_string()),
        "$isoTimestamp" => Some(iso_timestamp(now_ms)),
        "$randomInt" => {
            let bytes = random();
            let n = u64::from_le_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ]);
            Some((n % 1001).to_string())
        }
        _ => None,
    }
}

fn uuid_v4(mut bytes: [u8; 16]) -> String {
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(36);
    for (i, byte) in bytes.iter().enumerate() {
        if matches!(i, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        out.push(char::from(b"0123456789abcdef"[usize::from(byte >> 4)]));
        out.push(char::from(b"0123456789abcdef"[usize::from(byte & 0x0f)]));
    }
    out
}

/// `2026-12-22T08:30:00.000Z`, like JavaScript `toISOString`.
fn iso_timestamp(now_ms: i64) -> String {
    let days = now_ms.div_euclid(86_400_000);
    let ms = now_ms.rem_euclid(86_400_000);
    // Civil date from days since 1970-01-01 (proleptic Gregorian, eras of 400 years).
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        ms / 3_600_000,
        ms / 60_000 % 60,
        ms / 1_000 % 60,
        ms % 1_000
    )
}
