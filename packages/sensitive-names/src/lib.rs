//! Which names carry a secret, for log redaction and for exports.
//!
//! `apps/desktop/src/utils/redact.ts` has its own copy, because the logger needs it before
//! the WebAssembly module is loaded; `redact.test.ts` checks that the two agree.

/// Exact (lowercased) names that are always sensitive.
const SENSITIVE_EXACT: &[&str] = &["key", "sig", "pwd", "pass", "jwt", "otp", "mfa"];

/// Substrings that make a (lowercased) name sensitive.
const SENSITIVE_PARTS: &[&str] = &[
    "token",
    "secret",
    "password",
    "passwd",
    "signature",
    "auth",
    "session",
    "cookie",
    "apikey",
    "api_key",
    "api-key",
    "access_key",
    "access-key",
    "private",
    "credential",
    "totp",
    "otpauth",
    "recovery_code",
    "recovery-code",
    "backup_code",
    "backup-code",
];

/// Whether a header, query parameter or field of this name carries a secret.
#[must_use]
pub fn is_sensitive_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    SENSITIVE_EXACT.contains(&lower.as_str())
        || lower.ends_with("_key")
        || lower.ends_with("-key")
        || SENSITIVE_PARTS.iter().any(|part| lower.contains(part))
}

/// Query parameters are stricter than free text: OAuth `code` is a credential in a URL,
/// but "code: 500" in a log message is not.
#[must_use]
pub fn is_sensitive_query_name(name: &str) -> bool {
    is_sensitive_name(name) || name.trim().eq_ignore_ascii_case("code")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        for name in [
            "Authorization",
            " X-API-Key ",
            "client_secret",
            "PASS",
            "sig",
        ] {
            assert!(is_sensitive_name(name), "{name}");
        }
        for name in ["", "Accept", "keyword", "code", "passenger"] {
            assert!(!is_sensitive_name(name), "{name}");
        }
        assert!(is_sensitive_query_name("Code"));
        assert!(!is_sensitive_query_name("page"));
    }
}
