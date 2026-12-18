//! URL helpers for Swagger/OpenAPI folders: base URLs with `{{VAR}}` templates, spec paths
//! and route matching.

use crate::js;

/// `/^https?:\/\//i`
fn has_http_scheme(s: &str) -> bool {
    let lower = s.get(..8).unwrap_or(s).to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// `{id}` path templates become `:id` (`{{VAR}}` templates are left alone).
#[must_use]
pub fn convert_swagger_path_to_api_path(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = String::with_capacity(path.len());
    let mut i = 0;
    let mut literal_start = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' && (i == 0 || bytes[i - 1] != b'{') {
            let name_len = bytes[i + 1..]
                .iter()
                .take_while(|b| b.is_ascii_alphanumeric() || **b == b'_')
                .count();
            let close = i + 1 + name_len;
            if name_len > 0
                && bytes.get(close) == Some(&b'}')
                && bytes.get(close + 1) != Some(&b'}')
            {
                out.push_str(&path[literal_start..i]);
                out.push(':');
                out.push_str(&path[i + 1..close]);
                i = close + 1;
                literal_start = i;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&path[literal_start..]);
    out
}

/// Normalizes a Base URL template while preserving `{{VAR}}` placeholders. Bare `host:port`
/// values default to `http://`, and trailing slashes are removed.
#[must_use]
pub fn normalize_base_url_template(base_url: &str) -> String {
    let clean = js::trim(base_url);
    if clean.is_empty() {
        return String::new();
    }
    let with_scheme = if !has_http_scheme(clean) && !clean.starts_with("{{") {
        format!("http://{clean}")
    } else {
        clean.to_owned()
    };
    with_scheme.trim_end_matches('/').to_owned()
}

/// Combines a Base URL (with ports and `{{VAR}}` templates) and a Swagger JSON path.
#[must_use]
pub fn combine_swagger_url(base_url: &str, path: &str) -> String {
    let clean_base = normalize_base_url_template(base_url);
    let clean_path = js::trim(path).trim_start_matches('/');
    if clean_base.is_empty() {
        return if clean_path.is_empty() {
            String::new()
        } else {
            format!("/{clean_path}")
        };
    }
    if clean_path.is_empty() {
        return clean_base;
    }
    format!("{clean_base}/{clean_path}")
}

/// Splits a combined Swagger URL into its Base URL and Swagger JSON path.
#[must_use]
pub fn split_swagger_url(swagger_url: &str) -> (String, String) {
    let trimmed = js::trim(swagger_url);
    if trimmed.is_empty() {
        return (String::new(), String::new());
    }
    if has_http_scheme(trimmed) {
        let scheme_end = trimmed.find("://").map_or(0, |i| i + 3);
        return match trimmed[scheme_end..].find('/') {
            None => (trimmed.trim_end_matches('/').to_owned(), String::new()),
            Some(rel) => {
                let slash = scheme_end + rel;
                (
                    trimmed[..slash].to_owned(),
                    trimmed[slash + 1..].trim_start_matches('/').to_owned(),
                )
            }
        };
    }
    if trimmed.starts_with('/') {
        return (String::new(), trimmed.trim_start_matches('/').to_owned());
    }
    match trimmed.find('/') {
        None => (trimmed.to_owned(), String::new()),
        Some(slash) => (
            trimmed[..slash].to_owned(),
            trimmed[slash + 1..].trim_start_matches('/').to_owned(),
        ),
    }
}

/// Normalizes a URL after `{{VAR}}` substitution: adds `http://` when the scheme is missing
/// and collapses duplicate slashes between authority and path. Unresolved leading
/// templates are left untouched.
#[must_use]
pub fn normalize_substituted_http_url(raw_url: &str) -> String {
    let trimmed = js::trim(raw_url);
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("{{") {
        return trimmed.to_owned();
    }
    let effective = if has_http_scheme(trimmed) {
        trimmed.to_owned()
    } else {
        format!("http://{trimmed}")
    };
    let Some(scheme_idx) = effective.find("://") else {
        return effective;
    };
    let after_scheme = &effective[scheme_idx + 3..];
    let Some(slash) = after_scheme.find('/') else {
        return effective;
    };
    let authority = &effective[..scheme_idx + 3 + slash];
    let rest = &after_scheme[slash..];
    let (path_part, suffix) = match rest.find(['?', '#']) {
        Some(q) => (&rest[..q], &rest[q..]),
        None => (rest, ""),
    };
    let clean_path = if path_part.starts_with('/') {
        format!("/{}", path_part.trim_start_matches('/'))
    } else {
        path_part.to_owned()
    };
    format!("{authority}{clean_path}{suffix}")
}

fn strip_trailing_slashes_or_root(s: &str) -> String {
    let stripped = s.trim_end_matches('/');
    if stripped.is_empty() {
        "/".to_owned()
    } else {
        stripped.to_owned()
    }
}

/// The path of a URL (no scheme, host, query or hash; no trailing slash), `/` when none.
#[must_use]
pub fn extract_url_pathname(url: &str) -> String {
    let trimmed = js::trim(url);
    if trimmed.is_empty() {
        return "/".to_owned();
    }
    let without_query = match trimmed.find(['?', '#']) {
        Some(q) => &trimmed[..q],
        None => trimmed,
    };
    if without_query.is_empty() {
        return "/".to_owned();
    }
    if let Some(scheme_idx) = without_query.find("://") {
        let after_scheme = &without_query[scheme_idx + 3..];
        return match after_scheme.find('/') {
            None => "/".to_owned(),
            Some(slash) => strip_trailing_slashes_or_root(&after_scheme[slash..]),
        };
    }
    if without_query.starts_with('/') {
        return strip_trailing_slashes_or_root(without_query);
    }
    match without_query.find('/') {
        None => {
            if without_query.contains("{{")
                || without_query.contains(':')
                || without_query.contains('.')
            {
                "/".to_owned()
            } else {
                format!("/{without_query}")
            }
        }
        Some(slash) => strip_trailing_slashes_or_root(&without_query[slash..]),
    }
}

/// True when `actual` matches the path template `pattern` (`{id}` or `:id` segments match
/// anything; literal segments compare case-insensitively).
#[must_use]
pub fn match_path_segments(pattern: &str, actual: &str) -> bool {
    let norm_pattern = strip_trailing_slashes_or_root(&convert_swagger_path_to_api_path(pattern));
    let norm_actual = strip_trailing_slashes_or_root(actual);
    if norm_pattern == norm_actual {
        return true;
    }
    let p_segs: Vec<&str> = norm_pattern.split('/').filter(|s| !s.is_empty()).collect();
    let a_segs: Vec<&str> = norm_actual.split('/').filter(|s| !s.is_empty()).collect();
    if p_segs.len() != a_segs.len() {
        return false;
    }
    p_segs.iter().zip(&a_segs).all(|(p, a)| {
        p.starts_with(':')
            || (p.starts_with('{') && p.ends_with('}'))
            || p.to_lowercase() == a.to_lowercase()
    })
}

/// `new URL(url).origin` for http(s) URLs; `None` where the URL constructor would throw.
#[must_use]
pub fn http_origin(url: &str) -> Option<String> {
    let scheme_end = url.find("://")?;
    let scheme = url[..scheme_end].to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let rest = &url[scheme_end + 3..];
    let authority = &rest[..rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len())];
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    let (host, port) = if let Some(stripped) = host_port.strip_prefix('[') {
        let end = stripped.find(']')?;
        let host = &host_port[..end + 2];
        let after = &stripped[end + 1..];
        (host, after.strip_prefix(':'))
    } else {
        match host_port.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (host_port, None),
        }
    };
    let forbidden =
        |c: char| c.is_whitespace() || "<>^|%\"#/?@\\[]".contains(c) && !host.starts_with('[');
    if host.is_empty() || host.chars().any(forbidden) {
        return None;
    }
    let default_port = if scheme == "http" { 80 } else { 443 };
    let port = match port {
        None | Some("") => None,
        Some(p) => {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let n: u32 = p.parse().ok()?;
            if n > 65535 {
                return None;
            }
            (n != default_port).then_some(n)
        }
    };
    let host = host.to_lowercase();
    Some(match port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_path_templates() {
        assert_eq!(
            convert_swagger_path_to_api_path("/users/{id}/posts/{post_id}"),
            "/users/:id/posts/:post_id"
        );
        assert_eq!(
            convert_swagger_path_to_api_path("{{BASE}}/x/{id}"),
            "{{BASE}}/x/:id"
        );
        assert_eq!(
            convert_swagger_path_to_api_path("/a/{b-c}/{}"),
            "/a/{b-c}/{}"
        );
        assert_eq!(convert_swagger_path_to_api_path(""), "");
    }

    #[test]
    fn base_urls_and_spec_paths() {
        assert_eq!(
            normalize_base_url_template(" localhost:8080/ "),
            "http://localhost:8080"
        );
        assert_eq!(
            normalize_base_url_template("HTTPS://x.dev//"),
            "HTTPS://x.dev"
        );
        assert_eq!(normalize_base_url_template("{{BASE}}/"), "{{BASE}}");
        assert_eq!(normalize_base_url_template("  "), "");
        assert_eq!(
            combine_swagger_url("localhost:9090", "/v2/api-docs"),
            "http://localhost:9090/v2/api-docs"
        );
        assert_eq!(combine_swagger_url("", "docs.json"), "/docs.json");
        assert_eq!(combine_swagger_url("", ""), "");
        assert_eq!(combine_swagger_url("{{B}}", ""), "{{B}}");
        assert_eq!(
            split_swagger_url("https://x.dev:8443//v3/api-docs"),
            ("https://x.dev:8443".into(), "v3/api-docs".into())
        );
        assert_eq!(
            split_swagger_url("https://x.dev/"),
            ("https://x.dev".into(), String::new())
        );
        assert_eq!(
            split_swagger_url("https://x.dev"),
            ("https://x.dev".into(), String::new())
        );
        assert_eq!(
            split_swagger_url("{{BASE}}/swagger.json"),
            ("{{BASE}}".into(), "swagger.json".into())
        );
        assert_eq!(
            split_swagger_url("/swagger.json"),
            (String::new(), "swagger.json".into())
        );
        assert_eq!(
            split_swagger_url("localhost:8080"),
            ("localhost:8080".into(), String::new())
        );
    }

    #[test]
    fn normalizes_substituted_urls() {
        assert_eq!(
            normalize_substituted_http_url("localhost:8080//api/login?a=1//"),
            "http://localhost:8080/api/login?a=1//"
        );
        assert_eq!(normalize_substituted_http_url("{{BASE}}//x"), "{{BASE}}//x");
        assert_eq!(
            normalize_substituted_http_url("https://x.dev"),
            "https://x.dev"
        );
        assert_eq!(normalize_substituted_http_url(""), "");
    }

    #[test]
    fn extracts_pathnames() {
        assert_eq!(
            extract_url_pathname("https://x.dev/api/users/?q=1"),
            "/api/users"
        );
        assert_eq!(extract_url_pathname("https://x.dev"), "/");
        assert_eq!(extract_url_pathname("{{BASE}}/api/x"), "/api/x");
        assert_eq!(extract_url_pathname("{{BASE}}"), "/");
        assert_eq!(extract_url_pathname("localhost:8080"), "/");
        assert_eq!(extract_url_pathname("users"), "/users");
        assert_eq!(extract_url_pathname("/"), "/");
        assert_eq!(extract_url_pathname("?x"), "/");
    }

    #[test]
    fn matches_path_templates() {
        assert!(match_path_segments("/users/{id}", "/users/42"));
        assert!(match_path_segments("/users/:id/", "/Users/42"));
        assert!(!match_path_segments("/users/{id}", "/users/42/posts"));
        assert!(!match_path_segments("/users/me", "/users/42"));
        assert!(match_path_segments("/", ""));
    }

    #[test]
    fn computes_origins_like_the_url_constructor() {
        assert_eq!(
            http_origin("http://LocalHost:80/x").as_deref(),
            Some("http://localhost")
        );
        assert_eq!(
            http_origin("https://u:p@x.dev:8443/a?b").as_deref(),
            Some("https://x.dev:8443")
        );
        assert_eq!(
            http_origin("http://[::1]:9000/").as_deref(),
            Some("http://[::1]:9000")
        );
        assert_eq!(http_origin("http://bad host/"), None);
        assert_eq!(http_origin("http://x:99999/"), None);
        assert_eq!(http_origin("ftp://x/"), None);
    }
}
