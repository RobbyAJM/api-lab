use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, Mac};
use qrcode::render::svg;
use qrcode::QrCode;
use rand::rngs::OsRng;
use rand::RngCore;
use sha1::Sha1;

use crate::error::CoreError;

type HmacSha1 = Hmac<Sha1>;

pub const TOTP_ISSUER: &str = "API Lab";
pub const TOTP_DIGITS: u32 = 6;
pub const TOTP_PERIOD_SECS: u64 = 30;
pub const TOTP_SKEW_STEPS: i64 = 1;
pub const RECOVERY_CODE_COUNT: usize = 10;

/// Unambiguous 30-character alphabet (no 0/O, 1/I/L, Z) for human-typed recovery codes.
const RECOVERY_ALPHABET: &[u8; 30] = b"23456789ABCDEFGHJKMNPQRSTUVWXY";

/// Generates a 160-bit (20-byte) random TOTP secret encoded as unpadded Base32.
pub fn generate_totp_secret_base32() -> String {
    let mut bytes = [0u8; 20];
    OsRng.fill_bytes(&mut bytes);
    BASE32_NOPAD.encode(&bytes)
}

/// Decodes a Base32 TOTP secret (case-insensitive, ignoring spaces and trailing '=').
pub fn decode_totp_secret_base32(secret_base32: &str) -> Result<Vec<u8>, CoreError> {
    let cleaned: String = secret_base32
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if cleaned.is_empty() {
        return Err(CoreError::Crypto("empty TOTP secret".into()));
    }
    BASE32_NOPAD
        .decode(cleaned.as_bytes())
        .map_err(|e| CoreError::Crypto(format!("invalid Base32 TOTP secret: {e}")))
}

/// Percent-encodes a URI component (RFC 3986 unreserved characters kept raw).
fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Builds a standard `otpauth://totp/...` URI compatible with authenticator apps.
pub fn build_otpauth_uri(
    issuer: &str,
    account_email: &str,
    secret_base32: &str,
) -> Result<String, CoreError> {
    let _ = decode_totp_secret_base32(secret_base32)?;
    let enc_issuer = percent_encode_component(issuer);
    let enc_account = percent_encode_component(account_email.trim());
    let clean_secret: String = secret_base32
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    Ok(format!(
        "otpauth://totp/{enc_issuer}:{enc_account}?secret={clean_secret}&issuer={enc_issuer}&algorithm=SHA1&digits={TOTP_DIGITS}&period={TOTP_PERIOD_SECS}"
    ))
}

/// Renders an `otpauth://` URI as a crisp, self-contained SVG QR code.
pub fn render_qr_svg(otpauth_uri: &str) -> Result<String, CoreError> {
    let code = QrCode::new(otpauth_uri.as_bytes())
        .map_err(|e| CoreError::Crypto(format!("failed to generate QR code: {e}")))?;
    Ok(code
        .render::<svg::Color>()
        .min_dimensions(200, 200)
        .dark_color(svg::Color("#09090b"))
        .light_color(svg::Color("#ffffff"))
        .build())
}

/// Computes a 6-digit RFC 4226 / RFC 6238 HOTP/TOTP value for a given counter step.
pub fn compute_totp_for_step(secret_bytes: &[u8], counter: u64) -> Result<String, CoreError> {
    let mut mac = HmacSha1::new_from_slice(secret_bytes)
        .map_err(|e| CoreError::Crypto(format!("failed to init HMAC-SHA1: {e}")))?;
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();

    let offset = (digest[19] & 0x0f) as usize;
    let binary = ((u32::from(digest[offset]) & 0x7f) << 24)
        | (u32::from(digest[offset + 1]) << 16)
        | (u32::from(digest[offset + 2]) << 8)
        | u32::from(digest[offset + 3]);

    let modulo = 10u32.pow(TOTP_DIGITS);
    Ok(format!("{:0width$}", binary % modulo, width = TOTP_DIGITS as usize))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Normalizes a user-supplied 6-digit TOTP code by stripping whitespace and dashes.
pub fn normalize_totp_code(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect()
}

/// Verifies a 6-digit TOTP code against `secret_base32` at `unix_now` with ±1 step skew.
///
/// Enforces replay protection: if `last_used_step` is `Some(prev)` and the matched step is
/// `<= prev`, verification returns `Ok(None)`.
///
/// Returns `Ok(Some(matched_step))` when valid and fresh, or `Ok(None)` when invalid/replayed.
pub fn verify_totp_code(
    secret_base32: &str,
    raw_code: &str,
    unix_now: u64,
    last_used_step: Option<i64>,
) -> Result<Option<i64>, CoreError> {
    let normalized = normalize_totp_code(raw_code);
    if normalized.len() != TOTP_DIGITS as usize || !normalized.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(None);
    }

    let secret_bytes = decode_totp_secret_base32(secret_base32)?;
    let current_step = (unix_now / TOTP_PERIOD_SECS) as i64;

    let mut matched: Option<i64> = None;
    for delta in -TOTP_SKEW_STEPS..=TOTP_SKEW_STEPS {
        let step = current_step + delta;
        if step < 0 {
            continue;
        }
        let expected = compute_totp_for_step(&secret_bytes, step as u64)?;
        if constant_time_eq(normalized.as_bytes(), expected.as_bytes()) {
            matched = Some(step);
        }
    }

    match (matched, last_used_step) {
        (Some(step), Some(prev)) if step <= prev => Ok(None),
        (Some(step), _) => Ok(Some(step)),
        (None, _) => Ok(None),
    }
}

/// Generates `count` single-use recovery codes formatted as `XXXX-XXXX-XXXX` (~58.9 bits entropy each).
pub fn generate_recovery_codes(count: usize) -> Vec<String> {
    let alphabet = RECOVERY_ALPHABET;
    let mut codes = Vec::with_capacity(count);
    let mut buf = [0u8; 16];

    while codes.len() < count {
        let mut chars = String::with_capacity(14);
        let mut picked = 0usize;
        while picked < 12 {
            OsRng.fill_bytes(&mut buf);
            for &byte in &buf {
                if picked == 12 {
                    break;
                }
                // Rejection sampling (240 = 8 * 30) to avoid modulo bias
                if byte >= 240 {
                    continue;
                }
                if picked == 4 || picked == 8 {
                    chars.push('-');
                }
                chars.push(alphabet[(byte % 30) as usize] as char);
                picked += 1;
            }
        }
        if !codes.contains(&chars) {
            codes.push(chars);
        }
    }
    codes
}

/// Normalizes a recovery code for hashing/comparison: uppercase, strips whitespace and dashes.
pub fn normalize_recovery_code(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 6238 Appendix B test vector (SHA-1, ASCII secret "12345678901234567890").
    const RFC_SECRET_B32: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

    #[test]
    fn rfc6238_sha1_vectors() {
        let secret = decode_totp_secret_base32(RFC_SECRET_B32).unwrap();
        // RFC 6238 gives 8-digit values; 6-digit TOTP is the last 6 digits.
        let cases = [
            (59u64, "287082"),          // 94287082
            (1111111109u64, "081804"),  // 07081804
            (1111111111u64, "050471"),  // 14050471
            (1234567890u64, "005924"),  // 89005924
            (2000000000u64, "279037"),  // 69279037
        ];
        for (ts, expected) in cases {
            let step = ts / TOTP_PERIOD_SECS;
            assert_eq!(compute_totp_for_step(&secret, step).unwrap(), expected);
            assert_eq!(
                verify_totp_code(RFC_SECRET_B32, expected, ts, None).unwrap(),
                Some(step as i64)
            );
        }
    }

    #[test]
    fn skew_and_replay_protection() {
        let ts = 1234567890u64; // step 41152263 -> "005924"
        let step = (ts / TOTP_PERIOD_SECS) as i64;

        // Valid at exact timestamp and ±30s skew
        assert_eq!(
            verify_totp_code(RFC_SECRET_B32, "005924", ts + 30, None).unwrap(),
            Some(step)
        );
        assert_eq!(
            verify_totp_code(RFC_SECRET_B32, "005924", ts - 30, None).unwrap(),
            Some(step)
        );
        // Rejected outside ±1 step window
        assert_eq!(
            verify_totp_code(RFC_SECRET_B32, "005924", ts + 60, None).unwrap(),
            None
        );
        // Replayed step rejected
        assert_eq!(
            verify_totp_code(RFC_SECRET_B32, "005924", ts, Some(step)).unwrap(),
            None
        );
        // Older step rejected when newer step already used
        assert_eq!(
            verify_totp_code(RFC_SECRET_B32, "005924", ts, Some(step + 1)).unwrap(),
            None
        );
        // Spaces/dashes in input tolerated
        assert_eq!(
            verify_totp_code(RFC_SECRET_B32, "005 924", ts, None).unwrap(),
            Some(step)
        );
    }

    #[test]
    fn secret_uri_and_qr_generation() {
        let secret = generate_totp_secret_base32();
        assert_eq!(secret.len(), 32); // 160 bits = 32 base32 chars
        let uri = build_otpauth_uri(TOTP_ISSUER, "alice+dev@example.com", &secret).unwrap();
        assert!(uri.starts_with("otpauth://totp/API%20Lab:alice%2Bdev%40example.com?secret="));
        assert!(uri.contains("&issuer=API%20Lab&algorithm=SHA1&digits=6&period=30"));
        let svg = render_qr_svg(&uri).unwrap();
        assert!(svg.contains("<svg") && svg.contains("</svg>"));
    }

    #[test]
    fn recovery_codes_format_and_normalization() {
        let codes = generate_recovery_codes(RECOVERY_CODE_COUNT);
        assert_eq!(codes.len(), RECOVERY_CODE_COUNT);
        for c in &codes {
            assert_eq!(c.len(), 14);
            assert_eq!(&c[4..5], "-");
            assert_eq!(&c[9..10], "-");
            let norm = normalize_recovery_code(&c.to_lowercase().replace('-', " "));
            assert_eq!(norm.len(), 12);
            assert_eq!(norm, c.replace('-', ""));
        }
    }
}
