//! Startup configuration checks for the sync server.
//!
//! Kept free of I/O so each check can be unit-tested without a database or
//! a running server.

use std::str::FromStr;

use rust_core::dto::ServerTwoFactorConfig;
use sqlx::postgres::PgConnectOptions;
use thiserror::Error;

/// Environment variable holding the AES-256-GCM key for data at rest.
pub const ENCRYPTION_KEY_VAR: &str = "ENV_ENCRYPTION_KEY";

/// Opt-in for local development: lets the server start with the public
/// example key. Never set this on a server that stores real data.
pub const ALLOW_INSECURE_DEV_KEY_VAR: &str = "API_LAB_ALLOW_INSECURE_DEV_KEY";

/// Master switch for two-factor authentication on this server (default: false).
pub const TWO_FACTOR_ENABLED_VAR: &str = "API_LAB_2FA_ENABLED";

/// Enforces 2FA for every user on this server regardless of workspace policy (default: false).
pub const TWO_FACTOR_REQUIRED_VAR: &str = "API_LAB_2FA_REQUIRED";

/// The example key that shipped in `.env.example` and older builds. It is
/// public, so anything encrypted with it is effectively plaintext.
pub const INSECURE_EXAMPLE_KEY: &str =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const KEY_HELP: &str =
    "Generate a key with `openssl rand -hex 32` and set it as ENV_ENCRYPTION_KEY. \
For local development only, set API_LAB_ALLOW_INSECURE_DEV_KEY=1 to use the public example key.";

#[derive(Debug, Error, PartialEq, Eq)]
pub enum EncryptionKeyError {
    #[error("ENV_ENCRYPTION_KEY is not set. {KEY_HELP}")]
    Missing,

    #[error("ENV_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes); got {len} characters{non_hex}. {KEY_HELP}", non_hex = if *.non_hex { " including non-hex characters" } else { "" })]
    InvalidFormat { len: usize, non_hex: bool },

    #[error("ENV_ENCRYPTION_KEY is the public example key from .env.example, so encrypted data would be readable by anyone. {KEY_HELP} \
If this server already stores data encrypted with the example key, a new key cannot read it: sensitive variable values must be re-entered and invitation codes re-issued after switching. \
Until then, API_LAB_ALLOW_INSECURE_DEV_KEY=1 keeps the old data readable.")]
    InsecureExampleKey,
}

/// A validated encryption key, plus whether it is the insecure dev key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptionKey {
    pub key_hex: String,
    pub insecure_dev_key: bool,
}

/// Validates the raw `ENV_ENCRYPTION_KEY` value.
///
/// * A missing or blank value is rejected, unless `allow_insecure_dev_key`
///   is set, in which case the public example key is used.
/// * A value that is not 64 hex characters is always rejected.
/// * The public example key is rejected unless `allow_insecure_dev_key` is set.
pub fn resolve_encryption_key(
    raw: Option<&str>,
    allow_insecure_dev_key: bool,
) -> Result<EncryptionKey, EncryptionKeyError> {
    let trimmed = raw.map(str::trim).filter(|v| !v.is_empty());

    let Some(value) = trimmed else {
        return if allow_insecure_dev_key {
            Ok(EncryptionKey {
                key_hex: INSECURE_EXAMPLE_KEY.to_owned(),
                insecure_dev_key: true,
            })
        } else {
            Err(EncryptionKeyError::Missing)
        };
    };

    let all_hex = value.chars().all(|c| c.is_ascii_hexdigit());
    if value.len() != 64 || !all_hex {
        return Err(EncryptionKeyError::InvalidFormat {
            len: value.chars().count(),
            non_hex: !all_hex,
        });
    }

    let normalized = value.to_ascii_lowercase();
    let insecure_dev_key = normalized == INSECURE_EXAMPLE_KEY;
    if insecure_dev_key && !allow_insecure_dev_key {
        return Err(EncryptionKeyError::InsecureExampleKey);
    }

    Ok(EncryptionKey {
        key_hex: normalized,
        insecure_dev_key,
    })
}

/// Interprets an on/off environment flag (`1`, `true`, `yes`, `on`).
#[must_use]
pub fn is_truthy_flag(raw: Option<&str>) -> bool {
    raw.map(|v| v.trim().to_ascii_lowercase())
        .is_some_and(|v| matches!(v.as_str(), "1" | "true" | "yes" | "on"))
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum TwoFactorConfigError {
    #[error("API_LAB_2FA_REQUIRED is enabled, but API_LAB_2FA_ENABLED is not enabled. Set API_LAB_2FA_ENABLED=true to enforce 2FA server-wide.")]
    RequiredWithoutEnabled,
}

/// Resolves server-wide two-factor authentication flags.
/// Both flags default to `false` when unset.
pub fn resolve_two_factor_config(
    enabled_raw: Option<&str>,
    required_raw: Option<&str>,
) -> Result<ServerTwoFactorConfig, TwoFactorConfigError> {
    let enabled = is_truthy_flag(enabled_raw);
    let required = is_truthy_flag(required_raw);
    if required && !enabled {
        return Err(TwoFactorConfigError::RequiredWithoutEnabled);
    }
    Ok(ServerTwoFactorConfig { enabled, required })
}

/// Describes a PostgreSQL connection string for logs without credentials:
/// only host, port and database name are kept.
#[must_use]
///
/// Anything that is not a `postgres://` or `postgresql://` URL is not echoed
/// at all: sqlx treats some malformed strings as a bare database name, which
/// could otherwise put a mistyped password into the log.
pub fn redact_database_url(url: &str) -> String {
    const UNPARSEABLE: &str = "<unparseable DATABASE_URL>";
    let trimmed = url.trim();
    let has_pg_scheme = ["postgres://", "postgresql://"].iter().any(|scheme| {
        trimmed
            .get(..scheme.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
    });
    if !has_pg_scheme {
        return UNPARSEABLE.to_owned();
    }
    let Ok(opts) = PgConnectOptions::from_str(trimmed) else {
        return UNPARSEABLE.to_owned();
    };
    let database = opts.get_database().unwrap_or("<default>");
    format!(
        "postgres://{}:{}/{}",
        opts.get_host(),
        opts.get_port(),
        database
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD_KEY: &str = "9f2c4a1b7e8d6c5b4a39281706f5e4d3c2b1a0f9e8d7c6b5a4938271605f4e3d";

    #[test]
    fn missing_key_is_rejected() {
        assert_eq!(
            resolve_encryption_key(None, false),
            Err(EncryptionKeyError::Missing)
        );
        assert_eq!(
            resolve_encryption_key(Some("   "), false),
            Err(EncryptionKeyError::Missing)
        );
    }

    #[test]
    fn missing_key_with_dev_opt_in_uses_example_key() {
        let key = resolve_encryption_key(None, true).expect("dev opt-in");
        assert_eq!(key.key_hex, INSECURE_EXAMPLE_KEY);
        assert!(key.insecure_dev_key);
    }

    #[test]
    fn example_key_is_rejected_without_opt_in() {
        assert_eq!(
            resolve_encryption_key(Some(INSECURE_EXAMPLE_KEY), false),
            Err(EncryptionKeyError::InsecureExampleKey)
        );
        let upper = INSECURE_EXAMPLE_KEY.to_ascii_uppercase();
        assert_eq!(
            resolve_encryption_key(Some(&upper), false),
            Err(EncryptionKeyError::InsecureExampleKey)
        );
    }

    #[test]
    fn example_key_is_flagged_with_opt_in() {
        let key = resolve_encryption_key(Some(INSECURE_EXAMPLE_KEY), true).expect("dev opt-in");
        assert!(key.insecure_dev_key);
    }

    #[test]
    fn wrong_length_is_rejected_even_with_opt_in() {
        assert_eq!(
            resolve_encryption_key(Some("abcd"), true),
            Err(EncryptionKeyError::InvalidFormat {
                len: 4,
                non_hex: false
            })
        );
    }

    #[test]
    fn non_hex_is_rejected() {
        let bad = "z".repeat(64);
        assert_eq!(
            resolve_encryption_key(Some(&bad), false),
            Err(EncryptionKeyError::InvalidFormat {
                len: 64,
                non_hex: true
            })
        );
    }

    #[test]
    fn valid_key_is_trimmed_and_lowercased() {
        let padded = format!("  {}\n", GOOD_KEY.to_ascii_uppercase());
        let key = resolve_encryption_key(Some(&padded), false).expect("valid key");
        assert_eq!(key.key_hex, GOOD_KEY);
        assert!(!key.insecure_dev_key);
    }

    #[test]
    fn validated_key_works_with_aes_gcm() {
        let key = resolve_encryption_key(Some(GOOD_KEY), false).expect("valid key");
        let ct = rust_core::crypto::encrypt_aes_gcm("secret", &key.key_hex).expect("encrypt");
        let pt = rust_core::crypto::decrypt_aes_gcm(&ct, &key.key_hex).expect("decrypt");
        assert_eq!(pt, "secret");
    }

    #[test]
    fn error_messages_explain_how_to_generate_a_key() {
        for err in [
            EncryptionKeyError::Missing,
            EncryptionKeyError::InvalidFormat {
                len: 3,
                non_hex: true,
            },
            EncryptionKeyError::InsecureExampleKey,
        ] {
            assert!(err.to_string().contains("openssl rand -hex 32"), "{err}");
        }
    }

    #[test]
    fn truthy_flags() {
        for v in ["1", "true", "TRUE", " yes ", "on"] {
            assert!(is_truthy_flag(Some(v)), "{v}");
        }
        for v in ["", "0", "false", "no", "off", "2"] {
            assert!(!is_truthy_flag(Some(v)), "{v}");
        }
        assert!(!is_truthy_flag(None));
    }

    #[test]
    fn database_url_password_is_redacted() {
        let redacted = redact_database_url(
            "postgres://admin:s3cr3t-P%40ss@db.internal:6543/api_lab?sslmode=require",
        );
        assert_eq!(redacted, "postgres://db.internal:6543/api_lab");
        assert!(!redacted.contains("s3cr3t"));
        assert!(!redacted.contains("admin"));
    }

    #[test]
    fn database_url_with_default_port() {
        let redacted = redact_database_url("postgresql://root:root@localhost/api_lab");
        assert_eq!(redacted, "postgres://localhost:5432/api_lab");
    }

    #[test]
    fn unparseable_database_url_reveals_nothing() {
        let redacted = redact_database_url("user:hunter2 not a url");
        assert_eq!(redacted, "<unparseable DATABASE_URL>");
    }

    #[test]
    fn non_postgres_or_scheme_less_urls_are_not_echoed() {
        for url in ["mysql://user:hunter2@host/db", "user:hunter2@host/db", ""] {
            assert_eq!(
                redact_database_url(url),
                "<unparseable DATABASE_URL>",
                "{url}"
            );
        }
    }

    #[test]
    fn database_url_without_credentials_or_db_name() {
        assert_eq!(
            redact_database_url("POSTGRES://db.example.com"),
            "postgres://db.example.com:5432/<default>"
        );
    }

    #[test]
    fn two_factor_config_defaults_to_disabled() {
        let cfg = resolve_two_factor_config(None, None).unwrap();
        assert!(!cfg.enabled);
        assert!(!cfg.required);
    }

    #[test]
    fn two_factor_config_enabled_and_required() {
        let opt_in = resolve_two_factor_config(Some("true"), None).unwrap();
        assert!(opt_in.enabled);
        assert!(!opt_in.required);

        let enforced = resolve_two_factor_config(Some("1"), Some("true")).unwrap();
        assert!(enforced.enabled);
        assert!(enforced.required);
    }

    #[test]
    fn two_factor_config_rejects_required_without_enabled() {
        assert_eq!(
            resolve_two_factor_config(None, Some("true")),
            Err(TwoFactorConfigError::RequiredWithoutEnabled)
        );
        assert_eq!(
            resolve_two_factor_config(Some("false"), Some("1")),
            Err(TwoFactorConfigError::RequiredWithoutEnabled)
        );
    }
}
