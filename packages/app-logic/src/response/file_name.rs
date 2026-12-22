//! File name offered when a response body is saved to disk.

use crate::js::uri::decode_uri_component;

const FALLBACK_STEM: &str = "response";
const MAX_NAME_CHARS: usize = 120;

/// The server's `Content-Disposition` name, else the last URL path segment, else `response`;
/// an extension matching the content type is added when the name has none.
#[must_use]
pub fn response_file_name(content_disposition: &str, content_type: &str, url: &str) -> String {
    let name = disposition_file_name(content_disposition)
        .and_then(|n| sanitize(&n))
        .or_else(|| url_file_name(url).and_then(|n| sanitize(&n)))
        .unwrap_or_else(|| FALLBACK_STEM.to_owned());
    if has_extension(&name) {
        return name;
    }
    format!("{name}.{}", extension_for(content_type))
}

/// `filename*` (RFC 5987, UTF-8) wins over `filename`, as RFC 6266 asks.
fn disposition_file_name(header: &str) -> Option<String> {
    let mut plain = None;
    for param in split_params(header).into_iter().skip(1) {
        let Some((name, value)) = param.split_once('=') else {
            continue;
        };
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "filename*" => {
                let mut parts = value.splitn(3, '\'');
                let charset = parts.next().unwrap_or_default();
                let encoded = parts.nth(1).unwrap_or_default();
                if charset.eq_ignore_ascii_case("utf-8") && !encoded.is_empty() {
                    if let Some(decoded) = decode_uri_component(encoded) {
                        return Some(decoded);
                    }
                }
            }
            "filename" => plain = Some(unquote(value)),
            _ => {}
        }
    }
    plain
}

/// Splits on `;` outside quoted strings.
fn split_params(header: &str) -> Vec<&str> {
    let mut params = Vec::new();
    let (mut start, mut quoted, mut escaped) = (0, false, false);
    for (i, c) in header.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            ';' if !quoted => {
                params.push(&header[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    params.push(&header[start..]);
    params
}

fn unquote(value: &str) -> String {
    let Some(inner) = value.strip_prefix('"') else {
        return value.to_owned();
    };
    let inner = inner.strip_suffix('"').unwrap_or(inner);
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        out.extend(if c == '\\' { chars.next() } else { Some(c) });
    }
    out
}

fn url_file_name(url: &str) -> Option<String> {
    let path = url.split(['?', '#']).next().unwrap_or_default();
    let path = path.split_once("://").map_or(path, |(_, rest)| rest);
    let (_host, path) = path.split_once('/')?;
    let segment = path.rsplit('/').next().unwrap_or_default();
    // An unresolved `{{variable}}` is not a name.
    (!segment.is_empty() && !segment.contains("{{"))
        .then(|| decode_uri_component(segment).unwrap_or_else(|| segment.to_owned()))
}

/// Keeps the last path component and drops characters file systems reject.
fn sanitize(name: &str) -> Option<String> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let clean = clean.trim().trim_end_matches('.').trim_start_matches('.');
    // Trim from the front of a long name so its extension survives.
    let skip = clean.chars().count().saturating_sub(MAX_NAME_CHARS);
    let clean: String = clean.chars().skip(skip).collect();
    (!clean.is_empty()).then_some(clean)
}

fn has_extension(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty()
            && (1..=8).contains(&ext.len())
            && ext.bytes().all(|b| b.is_ascii_alphanumeric())
            && ext.bytes().any(|b| b.is_ascii_alphabetic())
    })
}

fn extension_for(content_type: &str) -> &'static str {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/avif" => "avif",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
        "audio/mpeg" => "mp3",
        "audio/wav" => "wav",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "font/woff2" => "woff2",
        "application/pdf" => "pdf",
        "application/zip" => "zip",
        "application/gzip" | "application/x-gzip" => "gz",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "text/html" => "html",
        "text/csv" => "csv",
        "application/json" => "json",
        "application/xml" | "text/xml" => "xml",
        m if m.ends_with("+json") => "json",
        m if m.ends_with("+xml") => "xml",
        m if m.starts_with("text/") => "txt",
        _ => "bin",
    }
}

#[cfg(test)]
mod tests {
    use super::response_file_name;

    #[test]
    fn prefers_the_content_disposition_name() {
        let name = |cd: &str| response_file_name(cd, "application/pdf", "https://a.test/x/raw");
        assert_eq!(name(r#"attachment; filename="q3; final.pdf""#), "q3; final.pdf");
        assert_eq!(name("attachment; filename=plain.pdf"), "plain.pdf");
        assert_eq!(
            name("attachment; filename=\"old.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf"),
            "résumé.pdf"
        );
        assert_eq!(name(r#"attachment; filename="a\"b.pdf""#), "a_b.pdf");
        assert_eq!(name("attachment; filename=invoice"), "invoice.pdf");
        assert_eq!(name("inline"), "raw.pdf");
    }

    #[test]
    fn never_keeps_a_path_or_reserved_characters() {
        let name = |cd: &str| response_file_name(cd, "", "");
        assert_eq!(name(r#"attachment; filename="../../etc/pass.txt""#), "pass.txt");
        assert_eq!(
            name("attachment; filename*=UTF-8''..%5C..%5Cevil%3A1.txt"),
            "evil_1.txt"
        );
        assert_eq!(name(r#"attachment; filename="..""#), "response.bin");
        let long = name(&format!("attachment; filename={}.pdf", "a".repeat(500)));
        assert_eq!(long.len(), 120);
        assert!(long.ends_with(".pdf"));
    }

    #[test]
    fn falls_back_to_the_url_then_the_content_type() {
        let name = |ct: &str, url: &str| response_file_name("", ct, url);
        assert_eq!(name("image/png", "https://a.test/img/logo.png?v=2"), "logo.png");
        assert_eq!(name("image/png", "https://a.test/avatars/42"), "42.png");
        assert_eq!(name("image/png", "https://a.test/my%20cat"), "my cat.png");
        assert_eq!(name("application/zip", "https://a.test"), "response.zip");
        assert_eq!(name("application/zip", "https://a.test/"), "response.zip");
        assert_eq!(name("application/hal+json; charset=utf-8", "a.test/v1.0"), "v1.0.json");
        assert_eq!(name("", "{{BASE}}/{{FILE}}"), "response.bin");
    }
}
