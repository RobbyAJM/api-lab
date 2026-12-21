//! JavaScript number conversions: `Number.prototype.toString()` and `Number(value)`.

use super::json::Value;
use super::trim;

/// Formats `value` exactly as JavaScript's `String(value)` does.
#[must_use]
pub fn to_js_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_owned();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    if value == 0.0 {
        // Both +0 and -0 print as "0".
        return "0".to_owned();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    // `{:e}` gives the shortest round-trip digits, like ECMAScript's Number::toString.
    let sci = format!("{:e}", value.abs());
    let (mantissa, exponent) = sci.split_once('e').unwrap_or((sci.as_str(), "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let k = digits.len() as i32;
    let n = exponent + 1;

    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        let (int, frac) = digits.split_at(n as usize);
        format!("{int}.{frac}")
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let exp_sign = if e < 0 { '-' } else { '+' };
        let (first, rest) = digits.split_at(1);
        if rest.is_empty() {
            format!("{first}e{exp_sign}{}", e.abs())
        } else {
            format!("{first}.{rest}e{exp_sign}{}", e.abs())
        }
    };
    format!("{sign}{body}")
}

/// `Number(text)`: JavaScript's StringToNumber (whitespace trimmed, empty is 0, decimal,
/// `0x`/`0o`/`0b` literals and `Infinity`; anything else is NaN).
#[must_use]
pub fn string_to_number(text: &str) -> f64 {
    let s = trim(text);
    if s.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = s.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |acc, c| {
                acc * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
            });
        }
    }
    let (sign, unsigned) = match s.as_bytes()[0] {
        b'+' => (1.0, &s[1..]),
        b'-' => (-1.0, &s[1..]),
        _ => (1.0, s),
    };
    if unsigned == "Infinity" {
        return sign * f64::INFINITY;
    }
    if !is_decimal_literal(unsigned) {
        return f64::NAN;
    }
    unsigned.parse::<f64>().map_or(f64::NAN, |n| sign * n)
}

/// `digits [. digits] [e [+-] digits]` or `. digits [exponent]` (StrUnsignedDecimalLiteral).
fn is_decimal_literal(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    let int_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let mut digits = i > int_start;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        digits |= i > frac_start;
    }
    if !digits {
        return false;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return false;
        }
    }
    i == bytes.len()
}

/// `Number(value)` for a JSON value (arrays go through their string form).
#[must_use]
pub fn value_to_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => *n,
        Value::String(s) => string_to_number(s),
        Value::Array(_) => string_to_number(&value.to_display()),
        Value::Object(_) => f64::NAN,
    }
}

/// `Number.isSafeInteger(n)`
#[must_use]
pub fn is_safe_integer(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0
}

/// The exact decimal digits of a finite, non-negative `value`: `(digits, point)` where the
/// value is `0.digits × 10^point`, without leading zeros (`digits` is empty for zero).
fn exact_digits(value: f64) -> (Vec<u8>, i32) {
    // Every double has a finite decimal expansion of at most 1074 fractional digits.
    let text = format!("{value:.1100}");
    let (int, frac) = text.split_once('.').unwrap_or((text.as_str(), ""));
    let mut digits: Vec<u8> = int.bytes().chain(frac.bytes()).map(|b| b - b'0').collect();
    let mut point = int.len() as i32;
    let lead = digits.iter().take_while(|&&d| d == 0).count();
    digits.drain(..lead);
    point -= lead as i32;
    while digits.last() == Some(&0) {
        digits.pop();
    }
    (digits, point)
}

/// The first `keep` digits of `digits` (zero-padded), rounded half away from zero on the
/// next digit as ECMAScript does ("pick the larger n"). A carry out of the first digit makes
/// the result one digit longer.
fn round_prefix(digits: &[u8], keep: usize) -> Vec<u8> {
    let mut out: Vec<u8> = (0..keep)
        .map(|i| digits.get(i).copied().unwrap_or(0))
        .collect();
    if digits.get(keep).is_some_and(|&d| d >= 5) {
        let mut i = keep;
        loop {
            if i == 0 {
                out.insert(0, 1);
                break;
            }
            i -= 1;
            if out[i] == 9 {
                out[i] = 0;
            } else {
                out[i] += 1;
                break;
            }
        }
    }
    out
}

fn digit_string(digits: &[u8]) -> String {
    digits.iter().map(|d| char::from(b'0' + d)).collect()
}

/// `Number.prototype.toFixed(fraction_digits)`.
#[must_use]
pub fn to_fixed(value: f64, fraction_digits: usize) -> String {
    if !value.is_finite() || value.abs() >= 1e21 {
        return to_js_string(value);
    }
    let (digits, point) = exact_digits(value.abs());
    // `n` = round(|value| × 10^fraction_digits): its integer digits end at `scaled_point`.
    let scaled_point = point + fraction_digits as i32;
    let n = if scaled_point < 0 {
        Vec::new()
    } else {
        round_prefix(&digits, scaled_point as usize)
    };
    let mut text = digit_string(&n);
    if text.len() <= fraction_digits {
        text = format!("{}{text}", "0".repeat(fraction_digits + 1 - text.len()));
    }
    let (int, frac) = text.split_at(text.len() - fraction_digits);
    let body = if fraction_digits == 0 {
        int.to_owned()
    } else {
        format!("{int}.{frac}")
    };
    // `-0 < 0` is false, so -0 prints without a sign, but -0.0001 keeps it.
    if value < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// `Number(value.toPrecision(precision))`: `value` rounded to `precision` significant digits.
#[must_use]
pub fn round_to_precision(value: f64, precision: usize) -> f64 {
    if !value.is_finite() || value == 0.0 {
        return value;
    }
    let (digits, point) = exact_digits(value.abs());
    let kept = round_prefix(&digits, precision);
    let exponent = point + (kept.len() - precision) as i32 - kept.len() as i32;
    let sign = if value < 0.0 { "-" } else { "" };
    format!("{sign}{}e{exponent}", digit_string(&kept))
        .parse()
        .unwrap_or(value)
}

/// `Math.round`: the nearest integer, ties toward +∞; NaN stays NaN.
#[must_use]
pub fn js_round(value: f64) -> f64 {
    if !value.is_finite() {
        return value;
    }
    let floor = value.floor();
    // `value - floor` is exact for every double.
    if value - floor >= 0.5 {
        floor + 1.0
    } else if floor == 0.0 && value < 0.0 {
        -0.0
    } else {
        floor
    }
}

/// `Math.max(a, b)`: NaN when either is NaN.
#[must_use]
pub fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// `Math.min(a, b)`: NaN when either is NaN.
#[must_use]
pub fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

#[cfg(test)]
mod tests {
    use super::{round_to_precision, to_fixed, to_js_string};

    #[test]
    fn matches_javascript_to_fixed_and_to_precision() {
        let fixed: &[(f64, usize, &str)] = &[
            (0.125, 2, "0.13"),
            (1.005, 2, "1.00"),
            (2.5, 0, "3"),
            (-2.5, 0, "-3"),
            (0.5, 0, "1"),
            (0.4, 0, "0"),
            (-0.0001, 2, "-0.00"),
            (-0.0, 2, "0.00"),
            (9.995, 2, "9.99"),
            (99.95, 1, "100.0"),
            (1234.5678, 1, "1234.6"),
            (0.000001, 3, "0.000"),
            (1.0, 2, "1.00"),
            (1e21, 2, "1e+21"),
            (f64::NAN, 1, "NaN"),
        ];
        for &(value, digits, expected) in fixed {
            assert_eq!(
                to_fixed(value, digits),
                expected,
                "{value}.toFixed({digits})"
            );
        }
        assert_eq!(round_to_precision(0.1 + 0.2, 15), 0.3);
        assert_eq!(
            round_to_precision(1234567890123445.0, 15),
            1234567890123450.0
        );
        assert_eq!(
            round_to_precision(-1234567890123445.0, 15),
            -1234567890123450.0
        );
        assert_eq!(round_to_precision(999999999999999.9, 15), 1e15);
        assert_eq!(round_to_precision(5e-324, 15), 5e-324);
    }

    #[test]
    fn matches_javascript_number_formatting() {
        let cases: &[(f64, &str)] = &[
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-1.5, "-1.5"),
            (3.0, "3"),
            (0.1, "0.1"),
            (0.000001, "0.000001"),
            (0.0000001, "1e-7"),
            (1.5e-7, "1.5e-7"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e21, "1e+21"),
            (1.2345e22, "1.2345e+22"),
            (100.0, "100"),
            (0.30000000000000004, "0.30000000000000004"),
            (f64::NAN, "NaN"),
            (f64::INFINITY, "Infinity"),
            (f64::NEG_INFINITY, "-Infinity"),
        ];
        for (value, expected) in cases {
            assert_eq!(to_js_string(*value), *expected, "{value}");
        }
    }

    #[test]
    fn converts_strings_like_the_number_function() {
        use super::string_to_number as n;
        assert_eq!(n(" 12 "), 12.0);
        assert_eq!(n(""), 0.0);
        assert_eq!(n("1e3"), 1000.0);
        assert_eq!(n("0x10"), 16.0);
        assert_eq!(n("-.5"), -0.5);
        assert_eq!(n("5."), 5.0);
        assert_eq!(n("-Infinity"), f64::NEG_INFINITY);
        for bad in [
            "abc", "1,2", "inf", "NaN", "0x", "-0x1", "1e", ".", "1_000", "infinity",
        ] {
            assert!(n(bad).is_nan(), "{bad}");
        }
    }
}
