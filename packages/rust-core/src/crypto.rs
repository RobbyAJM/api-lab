use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::password_hash::SaltString;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::error::CoreError;

pub fn hash_password(password: &str) -> Result<String, CoreError> {
    let salt = SaltString::generate(&mut OsRng);
    let argon2 = Argon2::default();
    let password_hash = argon2
        .hash_password(password.as_bytes(), &salt)
        .map_err(|e| CoreError::Crypto(format!("failed to hash password: {e}")))?
        .to_string();
    Ok(password_hash)
}

pub fn verify_password(password: &str, hash: &str) -> Result<bool, CoreError> {
    let parsed_hash = PasswordHash::new(hash)
        .map_err(|e| CoreError::Crypto(format!("invalid password hash format: {e}")))?;
    Ok(Argon2::default()
        .verify_password(password.as_bytes(), &parsed_hash)
        .is_ok())
}

pub fn generate_token_hex() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/// Avatar style every new account starts with.
pub const DEFAULT_AVATAR_STYLE: &str = "lorelei";
/// Length of the random seed given to a new account's avatar.
pub const AVATAR_SEED_LEN: usize = 8;

/// A random alphanumeric avatar seed, `AVATAR_SEED_LEN` characters long.
#[must_use]
pub fn generate_avatar_seed() -> String {
    use rand::distributions::{Alphanumeric, DistString};
    Alphanumeric.sample_string(&mut OsRng, AVATAR_SEED_LEN)
}

/// The stored avatar config for `seed` in the default style, in the JSON
/// format the desktop client reads: `{"v":1,"style":"lorelei","options":{"seed":".."}}`.
#[must_use]
pub fn default_avatar_config(seed: &str) -> String {
    serde_json::json!({ "v": 1, "style": DEFAULT_AVATAR_STYLE, "options": { "seed": seed } })
        .to_string()
}

/// A fresh avatar for a newly registered account: default style, random seed.
#[must_use]
pub fn generate_default_avatar() -> String {
    default_avatar_config(&generate_avatar_seed())
}

pub fn hash_token_sha256(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn encrypt_aes_gcm(plaintext: &str, key_hex: &str) -> Result<String, CoreError> {
    let key_bytes = hex::decode(key_hex)
        .map_err(|e| CoreError::Crypto(format!("invalid key hex: {e}")))?;
    if key_bytes.len() != 32 {
        return Err(CoreError::Crypto("key must be 32 bytes (64 hex characters)".into()));
    }

    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|e| CoreError::Crypto(format!("failed to create cipher: {e}")))?;

    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|e| CoreError::Crypto(format!("encryption failed: {e}")))?;

    // store nonce (12 bytes) + ciphertext
    let mut combined = nonce_bytes.to_vec();
    combined.extend_from_slice(&ciphertext);
    Ok(hex::encode(combined))
}

pub fn decrypt_aes_gcm(encrypted_hex: &str, key_hex: &str) -> Result<String, CoreError> {
    let key_bytes = hex::decode(key_hex)
        .map_err(|e| CoreError::Crypto(format!("invalid key hex: {e}")))?;
    if key_bytes.len() != 32 {
        return Err(CoreError::Crypto("key must be 32 bytes (64 hex characters)".into()));
    }

    let encrypted_bytes = hex::decode(encrypted_hex)
        .map_err(|e| CoreError::Crypto(format!("invalid encrypted hex: {e}")))?;

    if encrypted_bytes.len() < 12 {
        return Err(CoreError::Crypto("encrypted data too short".into()));
    }

    let (nonce_bytes, ciphertext) = encrypted_bytes.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|e| CoreError::Crypto(format!("failed to create cipher: {e}")))?;
    let nonce = Nonce::from_slice(nonce_bytes);

    let decrypted = cipher
        .decrypt(nonce, ciphertext)
        .map_err(|e| CoreError::Crypto(format!("decryption failed: {e}")))?;

    String::from_utf8(decrypted)
        .map_err(|e| CoreError::Crypto(format!("decrypted payload not valid UTF-8: {e}")))
}

/// Turns a plain variable value into its stored form: AES-GCM ciphertext when
/// `sensitive`, the plain text otherwise.
#[must_use = "the stored value must be persisted"]
pub fn encode_stored_value(plain: &str, sensitive: bool, key_hex: &str) -> Result<String, CoreError> {
    if sensitive {
        encrypt_aes_gcm(plain, key_hex)
    } else {
        Ok(plain.to_owned())
    }
}

/// Inverse of [`encode_stored_value`].
pub fn decode_stored_value(stored: &str, sensitive: bool, key_hex: &str) -> Result<String, CoreError> {
    if sensitive {
        decrypt_aes_gcm(stored, key_hex)
    } else {
        Ok(stored.to_owned())
    }
}

/// Re-encodes a stored value when a variable's sensitivity flag changes.
/// Returns the input unchanged when `from == to`.
#[must_use = "the re-encoded value must be persisted"]
pub fn recode_stored_value(
    stored: &str,
    from_sensitive: bool,
    to_sensitive: bool,
    key_hex: &str,
) -> Result<String, CoreError> {
    if from_sensitive == to_sensitive {
        return Ok(stored.to_owned());
    }
    let plain = decode_stored_value(stored, from_sensitive, key_hex)?;
    encode_stored_value(&plain, to_sensitive, key_hex)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn avatar_seed_is_eight_alphanumeric_chars_and_random() {
        let a = generate_avatar_seed();
        assert_eq!(a.len(), AVATAR_SEED_LEN);
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric()));
        assert_ne!(a, generate_avatar_seed());
    }

    #[test]
    fn default_avatar_is_lorelei_json_with_seed() {
        let parsed: serde_json::Value =
            serde_json::from_str(&default_avatar_config("Ab3dEf9h")).unwrap();
        assert_eq!(parsed["v"], 1);
        assert_eq!(parsed["style"], "lorelei");
        assert_eq!(parsed["options"]["seed"], "Ab3dEf9h");

        let fresh: serde_json::Value = serde_json::from_str(&generate_default_avatar()).unwrap();
        assert_eq!(fresh["style"], "lorelei");
        assert_eq!(fresh["options"]["seed"].as_str().unwrap().len(), AVATAR_SEED_LEN);
    }

    #[test]
    fn test_stored_value_plain_roundtrip() {
        let stored = encode_stored_value("hello", false, KEY).unwrap();
        assert_eq!(stored, "hello");
        assert_eq!(decode_stored_value(&stored, false, KEY).unwrap(), "hello");
    }

    #[test]
    fn test_stored_value_sensitive_roundtrip() {
        let stored = encode_stored_value("secret", true, KEY).unwrap();
        assert_ne!(stored, "secret");
        assert_eq!(decode_stored_value(&stored, true, KEY).unwrap(), "secret");
    }

    #[test]
    fn test_recode_stored_value() {
        assert_eq!(recode_stored_value("abc", false, false, KEY).unwrap(), "abc");
        let enc = recode_stored_value("abc", false, true, KEY).unwrap();
        assert_ne!(enc, "abc");
        assert_eq!(decode_stored_value(&enc, true, KEY).unwrap(), "abc");
        assert_eq!(recode_stored_value(&enc, true, true, KEY).unwrap(), enc);
        assert_eq!(recode_stored_value(&enc, true, false, KEY).unwrap(), "abc");
    }

    #[test]
    fn test_decode_with_wrong_key_errors() {
        let enc = encode_stored_value("abc", true, KEY).unwrap();
        let other = "f".repeat(64);
        assert!(decode_stored_value(&enc, true, &other).is_err());
    }

    #[test]
    fn test_password_hashing() {
        let pwd = "super_secret_password_123";
        let hash = hash_password(pwd).unwrap();
        assert!(verify_password(pwd, &hash).unwrap());
        assert!(!verify_password("wrong_password", &hash).unwrap());
    }

    #[test]
    fn test_token_hashing() {
        let token = generate_token_hex();
        let hash1 = hash_token_sha256(&token);
        let hash2 = hash_token_sha256(&token);
        assert_eq!(hash1, hash2);
        assert_ne!(token, hash1);
    }

    #[test]
    fn test_aes_gcm_encrypt_decrypt() {
        let key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let secret = "sensitive-api-token-xyz";
        let enc = encrypt_aes_gcm(secret, key).unwrap();
        assert_ne!(secret, enc);
        let dec = decrypt_aes_gcm(&enc, key).unwrap();
        assert_eq!(secret, dec);
    }
}
