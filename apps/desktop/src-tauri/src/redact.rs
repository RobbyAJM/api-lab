//! Redaction for anything that leaves the process through logs or diagnostics.
//!
//! API Lab handles users' credentials, so every string written to the log file or
//! forwarded to the DevTools console passes through these helpers. The rules mirror
//! `apps/desktop/src/utils/redact.ts`; keep the two in sync.

use std::sync::LazyLock;

use regex::Regex;

pub const REDACTED: &str = "[redacted]";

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

/// Returns true when a header, query parameter or field name carries a secret.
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

/// Redacts a header value when the header name is sensitive.
#[must_use]
pub fn redact_header(name: &str, value: &str) -> String {
    if is_sensitive_name(name) {
        REDACTED.to_string()
    } else {
        redact_text(value)
    }
}

/// Strips userinfo and sensitive query parameter values from a URL.
///
/// Unparseable input (e.g. a URL that still contains `{{variables}}`) falls back to
/// [`redact_text`], which handles `name=value` pairs inside free text.
#[must_use]
pub fn redact_url(raw: &str) -> String {
    match reqwest::Url::parse(raw) {
        Ok(mut url) => {
            if !url.username().is_empty() || url.password().is_some() {
                let _ = url.set_username("");
                let _ = url.set_password(None);
            }
            if url.query().is_some() {
                let pairs: Vec<(String, String)> = url
                    .query_pairs()
                    .map(|(k, v)| {
                        let value = if is_sensitive_query_name(&k) {
                            REDACTED.to_string()
                        } else {
                            v.into_owned()
                        };
                        (k.into_owned(), value)
                    })
                    .collect();
                url.query_pairs_mut().clear().extend_pairs(pairs);
            }
            url.to_string()
        }
        Err(_) => redact_text(raw),
    }
}

static BEARER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(bearer|basic|token)\s+[A-Za-z0-9\-._~+/=]{8,}").expect("valid regex")
});
static JWT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\beyJ[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]*").expect("valid regex")
});
static PAIR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?P<key>[A-Za-z0-9_\-]{2,64})(?P<sep>"?\s*[=:]\s*"?)(?P<value>[^\s&"',;}]+)"#)
        .expect("valid regex")
});

/// Redacts credentials that appear inside free text: `Bearer <x>` / `Basic <x>`,
/// JWT-shaped strings, and `name=value` / `"name": "value"` pairs with a sensitive name.
#[must_use]
pub fn redact_text(text: &str) -> String {
    let step = BEARER_RE.replace_all(text, |caps: &regex::Captures<'_>| {
        format!("{} {REDACTED}", &caps[1])
    });
    let step = JWT_RE.replace_all(&step, REDACTED);
    PAIR_RE
        .replace_all(&step, |caps: &regex::Captures<'_>| {
            let key = &caps["key"];
            if is_sensitive_name(key) && &caps["value"] != REDACTED {
                format!("{key}{}{REDACTED}", &caps["sep"])
            } else {
                caps[0].to_string()
            }
        })
        .into_owned()
}

/// Recursively redacts a JSON value: sensitive keys are replaced, strings are scrubbed.
#[must_use]
pub fn redact_json(value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::String(s) => Value::String(redact_text(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_json).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    let v = if is_sensitive_name(k) && !v.is_null() {
                        Value::String(REDACTED.to_string())
                    } else {
                        redact_json(v)
                    };
                    (k.clone(), v)
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensitive_names() {
        for name in [
            "Authorization",
            "proxy-authorization",
            "Cookie",
            "set-cookie",
            "X-API-Key",
            "access_token",
            "client_secret",
            "password",
            "key",
            "aws_access_key",
            "X-Session-Id",
        ] {
            assert!(is_sensitive_name(name), "{name} should be sensitive");
        }
        for name in ["content-type", "accept", "page", "limit", "monkey_name", "x-request-id"] {
            assert!(!is_sensitive_name(name), "{name} should not be sensitive");
        }
    }

    #[test]
    fn code_is_sensitive_only_in_query() {
        assert!(is_sensitive_query_name("code"));
        assert!(!is_sensitive_name("code"));
        assert_eq!(redact_text("close code: 1006"), "close code: 1006");
        assert!(!redact_url("https://x.test/cb?code=abc&state=1").contains("abc"));
    }

    #[test]
    fn headers() {
        assert_eq!(redact_header("Authorization", "Bearer abc.def"), REDACTED);
        assert_eq!(redact_header("Content-Type", "application/json"), "application/json");
    }

    #[test]
    fn urls_strip_userinfo_and_sensitive_query() {
        let out = redact_url("https://user:pw@api.example.com/v1/items?page=2&access_token=abc123&api_key=zzz");
        assert!(!out.contains("user:pw"), "{out}");
        assert!(!out.contains("abc123"), "{out}");
        assert!(!out.contains("zzz"), "{out}");
        assert!(out.contains("page=2"), "{out}");
        assert!(out.starts_with("https://api.example.com/v1/items?"), "{out}");
    }

    #[test]
    fn unparseable_url_falls_back_to_text() {
        let out = redact_url("{{baseUrl}}/login?token=secret-value&x=1");
        assert!(!out.contains("secret-value"), "{out}");
        assert!(out.contains("x=1"), "{out}");
    }

    #[test]
    fn text_bearer_jwt_and_pairs() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
        let input = format!(
            "header Authorization: Bearer abcdefgh12345678 then {jwt} and password=hunter22 \"client_secret\": \"s3cr3t\" page=4"
        );
        let out = redact_text(&input);
        assert!(!out.contains("abcdefgh12345678"), "{out}");
        assert!(!out.contains("sflKxwRJ"), "{out}");
        assert!(!out.contains("hunter22"), "{out}");
        assert!(!out.contains("s3cr3t"), "{out}");
        assert!(out.contains("page=4"), "{out}");
    }

    #[test]
    fn json_values() {
        let value = serde_json::json!({
            "user": "alice",
            "token": "abc",
            "nested": { "Authorization": "Bearer x", "note": "password=p4ssw0rd" },
            "list": ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefg"]
        });
        let out = redact_json(&value).to_string();
        assert!(out.contains("alice"));
        assert!(!out.contains("\"abc\""), "{out}");
        assert!(!out.contains("p4ssw0rd"), "{out}");
        assert!(!out.contains("eyJhbGci"), "{out}");
    }
}
