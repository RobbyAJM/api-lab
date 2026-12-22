//! Turns raw HTTP response headers and bytes into what the UI shows, without losing data:
//! repeated headers, compressed bodies and binary bodies.

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::Read;

use base64::Engine;
use reqwest::header::{HeaderMap, CONTENT_ENCODING, CONTENT_TYPE, SET_COOKIE};

/// Largest body a compressed response may expand to, so a small malicious response cannot
/// exhaust memory.
pub const MAX_DECODED_BODY_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum DecodeError {
    #[error("unsupported content encoding \"{0}\"")]
    Unsupported(String),
    #[error("the body is not valid {encoding}: {source}")]
    Invalid {
        encoding: String,
        source: std::io::Error,
    },
    #[error("the decompressed body is larger than {} MB", .0 / (1024 * 1024))]
    TooLarge(usize),
}

/// A response body as text, plus the exact bytes when text cannot represent them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BodyContent {
    pub text: String,
    /// Base64 of the body; set only for binary bodies, where `text` is a lossy rendering.
    pub base64: Option<String>,
}

/// Response headers as one value per name. Repeated headers are joined with `", "`, which
/// RFC 9110 defines as equivalent, except `Set-Cookie`: cookie dates contain commas, so its
/// values are joined with a newline, which no header value can contain.
#[must_use]
pub fn collect_headers(headers: &HeaderMap) -> HashMap<String, String> {
    headers
        .keys()
        .map(|name| {
            let separator = if name == SET_COOKIE { "\n" } else { ", " };
            let values: Vec<Cow<'_, str>> = headers
                .get_all(name)
                .iter()
                .map(|value| String::from_utf8_lossy(value.as_bytes()))
                .collect();
            (name.as_str().to_owned(), values.join(separator))
        })
        .collect()
}

/// Undoes every `Content-Encoding` of a body, last applied first. An empty body (HEAD, 204,
/// 304) is returned as is.
///
/// # Errors
/// When an encoding is unknown, the data is corrupt, or the result exceeds `max_bytes`.
pub fn decode_content(
    headers: &HeaderMap,
    body: &[u8],
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, DecodeError> {
    if body.is_empty() {
        return Ok(None);
    }
    let mut encodings = Vec::new();
    for value in headers.get_all(CONTENT_ENCODING) {
        let value = String::from_utf8_lossy(value.as_bytes()).to_ascii_lowercase();
        encodings.extend(
            value
                .split(',')
                .map(str::trim)
                .filter(|e| !e.is_empty() && *e != "identity")
                .map(str::to_owned),
        );
    }
    let mut decoded: Option<Vec<u8>> = None;
    for encoding in encodings.iter().rev() {
        let input = decoded.as_deref().unwrap_or(body);
        decoded = Some(decode_one(encoding, input, max_bytes)?);
    }
    Ok(decoded)
}

fn decode_one(encoding: &str, input: &[u8], max_bytes: usize) -> Result<Vec<u8>, DecodeError> {
    let invalid = |source| DecodeError::Invalid {
        encoding: encoding.to_owned(),
        source,
    };
    let reader: Box<dyn Read + '_> = match encoding {
        "gzip" | "x-gzip" => Box::new(flate2::read::MultiGzDecoder::new(input)),
        // RFC 9110 means zlib, but some servers send a raw deflate stream.
        "deflate" if is_zlib(input) => Box::new(flate2::read::ZlibDecoder::new(input)),
        "deflate" => Box::new(flate2::read::DeflateDecoder::new(input)),
        "br" => Box::new(brotli::Decompressor::new(input, 8 * 1024)),
        "zstd" => Box::new(
            ruzstd::decoding::StreamingDecoder::new(input)
                .map_err(|e| invalid(std::io::Error::other(e.to_string())))?,
        ),
        other => return Err(DecodeError::Unsupported(other.to_owned())),
    };
    let mut out = Vec::new();
    // One byte past the limit tells "exactly at the limit" from "too large".
    reader
        .take(max_bytes as u64 + 1)
        .read_to_end(&mut out)
        .map_err(invalid)?;
    if out.len() > max_bytes {
        return Err(DecodeError::TooLarge(max_bytes));
    }
    Ok(out)
}

/// A zlib header: compression method 8 and a header checksum divisible by 31.
fn is_zlib(input: &[u8]) -> bool {
    matches!(input, [cmf, flg, ..]
        if cmf & 0x0f == 8 && (u16::from(*cmf) << 8 | u16::from(*flg)) % 31 == 0)
}

/// Splits a body into text and, when it is binary, its exact bytes.
#[must_use]
pub fn body_content(headers: &HeaderMap, body: &[u8]) -> BodyContent {
    let content_type = headers
        .get(CONTENT_TYPE)
        .map(|v| String::from_utf8_lossy(v.as_bytes()).to_ascii_lowercase())
        .unwrap_or_default();
    let mime = content_type.split(';').next().unwrap_or_default().trim();

    if !body.is_empty() && is_binary(mime, body) {
        return BodyContent {
            text: String::from_utf8_lossy(body).into_owned(),
            base64: Some(base64::engine::general_purpose::STANDARD.encode(body)),
        };
    }
    let text = match declared_charset(&content_type) {
        Some(encoding) => encoding.decode(body).0.into_owned(),
        None => String::from_utf8_lossy(body).into_owned(),
    };
    BodyContent { text, base64: None }
}

fn declared_charset(content_type: &str) -> Option<&'static encoding_rs::Encoding> {
    content_type.split(';').skip(1).find_map(|param| {
        let (name, value) = param.split_once('=')?;
        (name.trim() == "charset")
            .then(|| encoding_rs::Encoding::for_label(value.trim().trim_matches('"').as_bytes()))?
    })
}

fn is_text_mime(mime: &str) -> bool {
    mime.starts_with("text/")
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
        || matches!(
            mime,
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/x-ndjson"
                | "application/x-www-form-urlencoded"
        )
}

fn is_media_mime(mime: &str) -> bool {
    ["image/", "audio/", "video/", "font/"]
        .iter()
        .any(|prefix| mime.starts_with(prefix))
        || matches!(mime, "application/pdf" | "application/zip")
}

/// The declared type decides where it is clear; the bytes decide the rest, so text served as
/// `application/octet-stream` stays readable and a mislabelled download is not mangled.
fn is_binary(mime: &str, body: &[u8]) -> bool {
    if is_text_mime(mime) {
        // Text in a legacy or 16-bit charset, unless the bytes say it is not text at all.
        let utf16 = body.starts_with(&[0xff, 0xfe]) || body.starts_with(&[0xfe, 0xff]);
        return !utf16 && std::str::from_utf8(body).is_err() && body.contains(&0);
    }
    is_media_mime(mime) || body.contains(&0) || std::str::from_utf8(body).is_err()
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderName, HeaderValue};
    use std::io::Write;

    const LIMIT: usize = 1024 * 1024;

    fn headers(rows: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in rows {
            map.append(
                HeaderName::from_bytes(name.as_bytes()).expect("header name"),
                HeaderValue::from_bytes(value.as_bytes()).expect("header value"),
            );
        }
        map
    }

    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(data).expect("gzip");
        enc.finish().expect("gzip")
    }

    fn decode(encoding: &str, body: &[u8]) -> Result<Option<Vec<u8>>, DecodeError> {
        decode_content(&headers(&[("content-encoding", encoding)]), body, LIMIT)
    }

    #[test]
    fn repeated_headers_are_all_kept() {
        let map = collect_headers(&headers(&[
            ("set-cookie", "sid=1; Expires=Wed, 01 Jan 2031 00:00:00 GMT"),
            ("vary", "Accept"),
            ("set-cookie", "theme=dark"),
            ("vary", "Origin"),
        ]));
        assert_eq!(
            map["set-cookie"],
            "sid=1; Expires=Wed, 01 Jan 2031 00:00:00 GMT\ntheme=dark"
        );
        assert_eq!(map["vary"], "Accept, Origin");
    }

    #[test]
    fn non_ascii_header_values_are_kept() {
        let map = collect_headers(&headers(&[("x-name", "r\u{e9}sum\u{e9}")]));
        assert_eq!(map["x-name"], "r\u{e9}sum\u{e9}");
    }

    #[test]
    fn decodes_every_supported_encoding() {
        let text = b"hello hello hello";
        assert_eq!(decode("gzip", &gzip(text)).unwrap().unwrap(), text);
        assert_eq!(decode("X-GZIP", &gzip(text)).unwrap().unwrap(), text);

        let mut zlib = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        zlib.write_all(text).unwrap();
        assert_eq!(decode("deflate", &zlib.finish().unwrap()).unwrap().unwrap(), text);
        let mut raw = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        raw.write_all(text).unwrap();
        assert_eq!(decode("deflate", &raw.finish().unwrap()).unwrap().unwrap(), text);

        let mut br = Vec::new();
        brotli::CompressorWriter::new(&mut br, 4096, 5, 22).write_all(text).unwrap();
        assert_eq!(decode("br", &br).unwrap().unwrap(), text);

        let zstd = ruzstd::encoding::compress_to_vec(
            &text[..],
            ruzstd::encoding::CompressionLevel::Fastest,
        );
        assert_eq!(decode("zstd", &zstd).unwrap().unwrap(), text);
        // Produced by the reference zstd library (Node's zlib.zstdCompressSync).
        let reference = b"\x28\xb5\x2f\xfd\x20\x0a\x51\x00\x00hello zstd";
        assert_eq!(decode("zstd", reference).unwrap().unwrap(), b"hello zstd");
    }

    #[test]
    fn stacked_encodings_are_undone_in_reverse() {
        let mut br = Vec::new();
        brotli::CompressorWriter::new(&mut br, 4096, 5, 22).write_all(b"twice").unwrap();
        assert_eq!(decode("br, gzip", &gzip(&br)).unwrap().unwrap(), b"twice");
    }

    #[test]
    fn plain_and_empty_bodies_are_left_alone() {
        assert_eq!(decode_content(&HeaderMap::new(), b"x", LIMIT).unwrap(), None);
        assert_eq!(decode("identity", b"x").unwrap(), None);
        // HEAD and 304 announce an encoding without sending a body.
        assert_eq!(decode("gzip", b"").unwrap(), None);
    }

    #[test]
    fn reports_corrupt_unknown_and_oversized_bodies() {
        assert!(matches!(decode("gzip", b"not gzip"), Err(DecodeError::Invalid { .. })));
        let mut cut = gzip(&[b'a'; 5000]);
        cut.truncate(cut.len() - 6);
        assert!(matches!(decode("gzip", &cut), Err(DecodeError::Invalid { .. })));
        assert!(matches!(decode("zstd", b"not zstd"), Err(DecodeError::Invalid { .. })));
        assert!(matches!(decode("compress", b"x"), Err(DecodeError::Unsupported(e)) if e == "compress"));

        let gz = headers(&[("content-encoding", "gzip")]);
        let bomb = gzip(&[0u8; 1001]);
        assert!(matches!(decode_content(&gz, &bomb, 1000), Err(DecodeError::TooLarge(1000))));
        assert_eq!(decode_content(&gz, &bomb, 1001).unwrap().unwrap().len(), 1001);
    }

    fn content(content_type: &str, body: &[u8]) -> BodyContent {
        body_content(&headers(&[("content-type", content_type)]), body)
    }

    #[test]
    fn binary_bodies_keep_their_exact_bytes() {
        let png = b"\x89PNG\r\n\x1a\n\x00\xff";
        for content_type in ["image/png", "application/octet-stream", "text/plain", ""] {
            let encoded = content(content_type, png).base64.expect(content_type);
            let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
            assert_eq!(bytes, png, "{content_type}");
        }
        // A PDF can be plain ASCII and is still a file, not text.
        assert!(content("application/pdf", b"%PDF-1.4").base64.is_some());
    }

    #[test]
    fn text_bodies_stay_text() {
        for (content_type, body) in [
            ("application/json; charset=utf-8", "{\"a\":\"\u{e9}\"}"),
            ("application/octet-stream", "plain log line"),
            ("application/problem+json", "{}"),
            ("image/svg+xml", "<svg/>"),
            ("", "ok"),
            ("image/png", ""),
        ] {
            let expected = BodyContent { text: body.to_owned(), base64: None };
            assert_eq!(content(content_type, body.as_bytes()), expected, "{content_type}");
        }
    }

    #[test]
    fn declared_charsets_are_decoded() {
        let latin1 = content("text/html; charset=\"ISO-8859-1\"", b"caf\xe9");
        assert_eq!(latin1, BodyContent { text: "caf\u{e9}".into(), base64: None });
        let utf16 = content("text/plain; charset=utf-16", b"\xff\xfeh\x00i\x00");
        assert_eq!(utf16, BodyContent { text: "hi".into(), base64: None });
        // Undeclared legacy text is shown as well as possible, not treated as a download.
        assert_eq!(content("text/plain", b"caf\xe9").base64, None);
    }
}
