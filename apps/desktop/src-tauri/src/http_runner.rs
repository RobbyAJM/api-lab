use std::collections::HashMap;
use std::time::Instant;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use reqwest::Method;
use rust_core::dto::{HttpExecutionRequest, HttpExecutionResponse};
use rust_core::variable::substitute_variables;

use crate::http_body;

#[must_use]
pub fn normalize_http_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let lower = trimmed.to_ascii_lowercase();
    let with_scheme = if lower.starts_with("http://") || lower.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };

    let Some(scheme_idx) = with_scheme.find("://") else {
        return with_scheme;
    };
    let after_scheme = &with_scheme[scheme_idx + 3..];
    let Some(slash_idx) = after_scheme.find('/') else {
        return with_scheme;
    };

    let authority = &with_scheme[..scheme_idx + 3 + slash_idx];
    let rest = &after_scheme[slash_idx..];
    let (path_part, suffix) = match rest.find(['?', '#']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    let trimmed_leading = path_part.trim_start_matches('/');
    format!("{authority}/{trimmed_leading}{suffix}")
}

/// True when two URLs share scheme, host and (effective) port.
pub fn is_same_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Follows redirects only while they stay on the original request's origin. A cross-origin
/// redirect stops and returns the 3xx response, so custom credential headers are never
/// forwarded to another origin (reqwest only strips standard sensitive headers).
pub fn same_origin_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        let same = attempt
            .previous()
            .first()
            .map(|origin| is_same_origin(origin, attempt.url()))
            .unwrap_or(false);
        if same {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

pub async fn run_http(
    req: HttpExecutionRequest,
    variables: HashMap<String, String>,
) -> HttpExecutionResponse {
    let start = Instant::now();

    // Variable interpolation
    let url = match substitute_variables(&req.url, &variables) {
        Ok(u) => normalize_http_url(&u),
        Err(e) => {
            return HttpExecutionResponse {
                status_code: 0,
                status_text: "Variable Error".into(),
                response_time_ms: 0,
                response_size_bytes: 0,
                headers: HashMap::new(),
                body: String::new(),
                body_base64: None,
                error: Some(e.to_string()),
            };
        }
    };

    let mut interpolated_headers = HashMap::new();
    for (k, v) in req.headers {
        let key = match substitute_variables(&k, &variables) {
            Ok(k) => k,
            Err(e) => {
                return HttpExecutionResponse {
                    status_code: 0,
                    status_text: "Variable Error".into(),
                    response_time_ms: 0,
                    response_size_bytes: 0,
                    headers: HashMap::new(),
                    body: String::new(),
                    body_base64: None,
                    error: Some(e.to_string()),
                };
            }
        };
        let val = match substitute_variables(&v, &variables) {
            Ok(v) => v,
            Err(e) => {
                return HttpExecutionResponse {
                    status_code: 0,
                    status_text: "Variable Error".into(),
                    response_time_ms: 0,
                    response_size_bytes: 0,
                    headers: HashMap::new(),
                    body: String::new(),
                    body_base64: None,
                    error: Some(e.to_string()),
                };
            }
        };
        interpolated_headers.insert(key, val);
    }

    let mut interpolated_query = Vec::new();
    for (k, v) in req.query_params {
        let key = match substitute_variables(&k, &variables) {
            Ok(k) => k,
            Err(e) => {
                return HttpExecutionResponse {
                    status_code: 0,
                    status_text: "Variable Error".into(),
                    response_time_ms: 0,
                    response_size_bytes: 0,
                    headers: HashMap::new(),
                    body: String::new(),
                    body_base64: None,
                    error: Some(e.to_string()),
                };
            }
        };
        let val = match substitute_variables(&v, &variables) {
            Ok(v) => v,
            Err(e) => {
                return HttpExecutionResponse {
                    status_code: 0,
                    status_text: "Variable Error".into(),
                    response_time_ms: 0,
                    response_size_bytes: 0,
                    headers: HashMap::new(),
                    body: String::new(),
                    body_base64: None,
                    error: Some(e.to_string()),
                };
            }
        };
        interpolated_query.push((key, val));
    }

    let btype = req.body_type.as_deref().unwrap_or("json");
    let interpolated_body = if let Some(body_str) = req.body {
        if matches!(btype, "multipart" | "binary") {
            // Interpolate metadata/text fields per-part below instead of regex-scanning Base64 file blobs.
            Some(body_str)
        } else {
            match substitute_variables(&body_str, &variables) {
                Ok(b) => Some(b),
                Err(e) => {
                    return HttpExecutionResponse {
                        status_code: 0,
                        status_text: "Variable Error".into(),
                        response_time_ms: 0,
                        response_size_bytes: 0,
                        headers: HashMap::new(),
                        body: String::new(),
                        body_base64: None,
                        error: Some(e.to_string()),
                    };
                }
            }
        }
    } else {
        None
    };

    // Client with default TLS cert verification
    let timeout_ms = req.timeout_ms.unwrap_or(30_000);
    let mut client_builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(timeout_ms));
    if req.same_origin_redirects.unwrap_or(false) {
        client_builder = client_builder.redirect(same_origin_redirect_policy());
    }

    let client = match client_builder.build() {
        Ok(c) => c,
        Err(e) => {
            return HttpExecutionResponse {
                status_code: 0,
                status_text: "Client Error".into(),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                headers: HashMap::new(),
                body: String::new(),
                body_base64: None,
                error: Some(format!("Failed to build HTTP client: {e}")),
            };
        }
    };

    let method = match req.method.to_uppercase().as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        "HEAD" => Method::HEAD,
        "OPTIONS" => Method::OPTIONS,
        other => {
            return HttpExecutionResponse {
                status_code: 0,
                status_text: "Invalid Method".into(),
                response_time_ms: 0,
                response_size_bytes: 0,
                headers: HashMap::new(),
                body: String::new(),
                body_base64: None,
                error: Some(format!("Unsupported HTTP method: {other}")),
            };
        }
    };

    let base_url = if !interpolated_query.is_empty() {
        url.split_once('?').map(|(base, _)| base).unwrap_or(&url)
    } else {
        &url
    };

    let mut request_builder = client.request(method, base_url).query(&interpolated_query);

    // Apply headers
    let mut header_map = HeaderMap::new();
    for (k, v) in interpolated_headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(&v),
        ) {
            header_map.insert(name, val);
        }
    }
    // A Content-Type the user (or a script) set wins: the body-type default is only a fallback.
    let user_content_type = header_map.contains_key(CONTENT_TYPE);
    request_builder = request_builder.headers(header_map);

    // Apply Auth
    if let Some(auth) = req.auth {
        match auth.auth_type.to_lowercase().as_str() {
            "bearer" => {
                if let Some(token) = auth.token {
                    let sub_token = substitute_variables(&token, &variables).unwrap_or(token);
                    request_builder = request_builder.bearer_auth(sub_token);
                }
            }
            "basic" => {
                let user = auth.username.unwrap_or_default();
                let sub_user = substitute_variables(&user, &variables).unwrap_or(user);
                let pass = auth.password.unwrap_or_default();
                let sub_pass = substitute_variables(&pass, &variables).unwrap_or(pass);
                request_builder = request_builder.basic_auth(sub_user, Some(sub_pass));
            }
            "custom" => {
                if let (Some(name), Some(val)) = (auth.header_name, auth.header_value) {
                    let sub_name = substitute_variables(&name, &variables).unwrap_or(name);
                    let sub_val = substitute_variables(&val, &variables).unwrap_or(val);
                    if let (Ok(n), Ok(v)) = (
                        HeaderName::from_bytes(sub_name.as_bytes()),
                        HeaderValue::from_str(&sub_val),
                    ) {
                        request_builder = request_builder.header(n, v);
                    }
                }
            }
            _ => {}
        }
    }

    // Apply Body
    if let Some(body) = interpolated_body {
        match btype {
            "json" | "form" => {
                if let Some(content_type) = automatic_content_type(btype, user_content_type) {
                    request_builder = request_builder.header(CONTENT_TYPE, content_type);
                }
                request_builder = request_builder.body(body);
            }
            "multipart" => {
                let fields: Vec<serde_json::Value> = match serde_json::from_str(&body) {
                    Ok(fields) => fields,
                    Err(e) => {
                        return HttpExecutionResponse {
                            status_code: 0,
                            status_text: "Invalid Multipart Body".into(),
                            response_time_ms: start.elapsed().as_millis() as u64,
                            response_size_bytes: 0,
                            headers: HashMap::new(),
                            body: String::new(),
                            body_base64: None,
                            error: Some(format!("Multipart body must be valid JSON: {e}")),
                        };
                    }
                };
                let form = match build_multipart_form(&fields, &variables) {
                    Ok(form) => form,
                    Err((status_text, err_msg)) => {
                        return HttpExecutionResponse {
                            status_code: 0,
                            status_text: status_text.into(),
                            response_time_ms: start.elapsed().as_millis() as u64,
                            response_size_bytes: 0,
                            headers: HashMap::new(),
                            body: String::new(),
                            body_base64: None,
                            error: Some(err_msg),
                        };
                    }
                };
                request_builder = request_builder.multipart(form);
            }
            "binary" => {
                let (encoded, content_type) = match serde_json::from_str::<serde_json::Value>(&body) {
                    Ok(file) if file.get("data").is_some() => (
                        file.get("data").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                        file.get("content_type")
                            .and_then(|v| v.as_str())
                            .map(|ct| substitute_variables(ct, &variables).unwrap_or_else(|_| ct.to_string())),
                    ),
                    _ => (body, None),
                };
                let bytes = match base64::Engine::decode(
                    &base64::engine::general_purpose::STANDARD,
                    encoded.as_bytes(),
                ) {
                    Ok(bytes) => bytes,
                    Err(e) => {
                        return HttpExecutionResponse {
                            status_code: 0,
                            status_text: "Invalid Binary Body".into(),
                            response_time_ms: start.elapsed().as_millis() as u64,
                            response_size_bytes: 0,
                            headers: HashMap::new(),
                            body: String::new(),
                            body_base64: None,
                            error: Some(format!("Binary body must be valid Base64: {e}")),
                        };
                    }
                };
                if let Some(content_type) = content_type.filter(|_| !user_content_type) {
                    request_builder = request_builder.header(CONTENT_TYPE, content_type);
                }
                request_builder = request_builder.body(bytes);
            }
            _ => {
                request_builder = request_builder.body(body);
            }
        }
    }

    match request_builder.send().await {
        Ok(res) => {
            let status = res.status();
            let status_code = status.as_u16();
            let status_text = status.canonical_reason().unwrap_or("").to_string();

            let raw_headers = res.headers().clone();
            let headers = http_body::collect_headers(&raw_headers);

            match res.bytes().await {
                Ok(bytes) => {
                    let elapsed = start.elapsed().as_millis() as u64;
                    let decoded = http_body::decode_content(
                        &raw_headers,
                        &bytes,
                        http_body::MAX_DECODED_BODY_BYTES,
                    );
                    // An undecodable body is still returned, exactly as received.
                    let (decoded, error) = match decoded {
                        Ok(decoded) => (decoded, None),
                        Err(e) => (None, Some(format!("Failed to decode response body: {e}"))),
                    };
                    let body = decoded.as_deref().unwrap_or(&bytes);
                    let content = http_body::body_content(&raw_headers, body);
                    HttpExecutionResponse {
                        status_code,
                        status_text,
                        response_time_ms: elapsed,
                        response_size_bytes: body.len(),
                        headers,
                        body: content.text,
                        body_base64: content.base64,
                        error,
                    }
                }
                Err(e) => HttpExecutionResponse {
                    status_code,
                    status_text,
                    response_time_ms: start.elapsed().as_millis() as u64,
                    response_size_bytes: 0,
                    headers,
                    body: String::new(),
                    body_base64: None,
                    error: Some(format!("Failed to read response body: {e}")),
                },
            }
        }
        Err(e) => HttpExecutionResponse {
            status_code: 0,
            status_text: "Request Failed".into(),
            response_time_ms: start.elapsed().as_millis() as u64,
            response_size_bytes: 0,
            headers: HashMap::new(),
            body: String::new(),
            body_base64: None,
            error: Some(format!("{e}")),
        },
    }
}

/// Content-Type added for a body type when the request does not already set one
/// (header names are case-insensitive, so `Content-Type` and `content-type` both count).
/// Adding it unconditionally would send two Content-Type headers.
fn automatic_content_type(body_type: &str, user_content_type: bool) -> Option<&'static str> {
    if user_content_type {
        return None;
    }
    match body_type {
        "json" => Some("application/json"),
        "form" => Some("application/x-www-form-urlencoded"),
        _ => None,
    }
}

fn build_multipart_form(
    fields: &[serde_json::Value],
    variables: &HashMap<String, String>,
) -> Result<reqwest::multipart::Form, (&'static str, String)> {
    let mut form = reqwest::multipart::Form::new();
    for field in fields {
        if field.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
            continue;
        }
        let Some(raw_name) = field.get("name").and_then(|v| v.as_str()) else {
            return Err((
                "Invalid Multipart Body",
                "Each multipart field must have string name and value".into(),
            ));
        };
        let name = substitute_variables(raw_name, variables)
            .map_err(|e| ("Variable Error", e.to_string()))?;

        if let Some(data) = field.get("data").and_then(|v| v.as_str()) {
            let bytes = base64::Engine::decode(
                &base64::engine::general_purpose::STANDARD,
                data.as_bytes(),
            )
            .map_err(|e| (
                "Invalid Multipart Body",
                format!("Multipart file must be valid Base64: {e}"),
            ))?;
            let mut part = reqwest::multipart::Part::bytes(bytes);
            if let Some(raw_filename) = field.get("filename").and_then(|v| v.as_str()) {
                let filename = substitute_variables(raw_filename, variables)
                    .map_err(|e| ("Variable Error", e.to_string()))?;
                part = part.file_name(filename);
            }
            if let Some(raw_ct) = field.get("content_type").and_then(|v| v.as_str()) {
                let ct = substitute_variables(raw_ct, variables)
                    .map_err(|e| ("Variable Error", e.to_string()))?;
                part = part.mime_str(&ct).map_err(|_| {
                    (
                        "Invalid Multipart Body",
                        format!("Invalid multipart content type: {ct}"),
                    )
                })?;
            }
            form = form.part(name, part);
        } else if let Some(raw_value) = field.get("value").and_then(|v| v.as_str()) {
            let value = substitute_variables(raw_value, variables)
                .map_err(|e| ("Variable Error", e.to_string()))?;
            form = form.text(name, value);
        } else {
            return Err((
                "Invalid Multipart Body",
                "Each multipart field must have string value or file data".into(),
            ));
        }
    }
    Ok(form)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_http_url_adds_scheme_and_collapses_duplicate_slashes() {
        assert_eq!(
            normalize_http_url("localhost:8080/client/api/v1/login"),
            "http://localhost:8080/client/api/v1/login"
        );
        assert_eq!(
            normalize_http_url("http://localhost:8080//client/api/v1/login"),
            "http://localhost:8080/client/api/v1/login"
        );
        assert_eq!(
            normalize_http_url("https://staging.example.com///v1/auth?redirect=https://app.local/cb"),
            "https://staging.example.com/v1/auth?redirect=https://app.local/cb"
        );
        assert_eq!(
            normalize_http_url("localhost:8080"),
            "http://localhost:8080"
        );
        assert_eq!(normalize_http_url("   "), "");
    }

    #[tokio::test]
    async fn test_undefined_variable_returns_error() {
        let req = HttpExecutionRequest {
            url: "https://example.com/{{MISSING_VAR}}".into(),
            method: "GET".into(),
            headers: HashMap::new(),
            query_params: Vec::new(),
            body: None,
            body_type: None,
            auth: None,
            timeout_ms: Some(1000),
            same_origin_redirects: None,
        };
        let vars = HashMap::new();
        let res = run_http(req, vars).await;
        assert!(res.error.is_some());
        assert!(res.error.unwrap().contains("undefined variable"));
    }

    #[test]
    fn test_build_multipart_form_interpolates_text_without_scanning_base64() {
        let fields = vec![
            serde_json::json!({
                "name": "user_id",
                "value": "{{USER_ID}}",
                "enabled": true
            }),
            serde_json::json!({
                "name": "avatar",
                "filename": "{{FILE_PREFIX}}_id.png",
                "content_type": "image/png",
                "data": base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    b"fake-png-bytes",
                ),
                "enabled": true
            }),
            serde_json::json!({
                "name": "disabled_field",
                "value": "{{MISSING_SHOULD_NOT_ERROR}}",
                "enabled": false
            }),
        ];
        let vars = HashMap::from([
            ("USER_ID".to_string(), "usr_123".to_string()),
            ("FILE_PREFIX".to_string(), "kyc".to_string()),
        ]);
        let form = build_multipart_form(&fields, &vars);
        assert!(form.is_ok());
    }

    #[test]
    fn test_automatic_content_type_only_without_user_header() {
        assert_eq!(automatic_content_type("json", false), Some("application/json"));
        assert_eq!(automatic_content_type("form", false), Some("application/x-www-form-urlencoded"));
        assert_eq!(automatic_content_type("json", true), None);
        assert_eq!(automatic_content_type("text", false), None);
    }

    /// Accepts one HTTP/1.1 request on a local socket and returns its raw bytes.
    async fn capture_one_request(listener: tokio::net::TcpListener) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut sock, _) = listener.accept().await.expect("accept");
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = sock.read(&mut chunk).await.expect("read");
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&buf).to_string();
            if let Some(head_end) = text.find("\r\n\r\n") {
                let len = text[..head_end]
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length").then(|| v.trim().parse::<usize>().ok())?
                    })
                    .unwrap_or(0);
                if buf.len() >= head_end + 4 + len {
                    break;
                }
            }
        }
        sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok")
            .await
            .expect("write");
        String::from_utf8_lossy(&buf).to_string()
    }

    fn content_type_lines(raw: &str) -> Vec<String> {
        raw.split("\r\n\r\n")
            .next()
            .unwrap_or_default()
            .lines()
            .filter(|l| l.to_ascii_lowercase().starts_with("content-type:"))
            .map(|l| l.to_string())
            .collect()
    }

    async fn send_and_capture(headers: HashMap<String, String>, body: &str, body_type: &str) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(capture_one_request(listener));
        let req = HttpExecutionRequest {
            url: format!("http://{addr}/submit"),
            method: "POST".into(),
            headers,
            query_params: Vec::new(),
            body: Some(body.to_string()),
            body_type: Some(body_type.to_string()),
            auth: None,
            timeout_ms: Some(5000),
            same_origin_redirects: None,
        };
        let res = run_http(req, HashMap::new()).await;
        assert_eq!(res.status_code, 200, "{:?}", res.error);
        server.await.expect("server task")
    }

    #[tokio::test]
    async fn test_user_content_type_is_sent_once_and_body_verbatim() {
        // Script-built opaque body: no braces, so variable substitution is a no-op.
        let body = "demo-payload_01.part-two_02";
        let headers = HashMap::from([
            ("Content-Type".to_string(), "text/plain".to_string()),
            ("X-Demo-Flag".to_string(), "on".to_string()),
        ]);
        let raw = send_and_capture(headers, body, "json").await;
        let ct = content_type_lines(&raw);
        assert_eq!(ct.len(), 1, "exactly one content-type: {ct:?}");
        assert!(ct[0].to_ascii_lowercase().ends_with("text/plain"), "{ct:?}");
        assert!(raw.ends_with(body), "body sent byte-for-byte: {raw}");

        let raw_text = send_and_capture(
            HashMap::from([("content-type".to_string(), "text/plain".to_string())]),
            body,
            "text",
        )
        .await;
        assert_eq!(content_type_lines(&raw_text).len(), 1);
        assert!(raw_text.ends_with(body));
    }

    #[tokio::test]
    async fn test_json_body_without_user_header_gets_default_content_type() {
        let raw = send_and_capture(HashMap::new(), "{\"a\":1}", "json").await;
        let ct = content_type_lines(&raw);
        assert_eq!(ct.len(), 1, "{ct:?}");
        assert!(ct[0].to_ascii_lowercase().ends_with("application/json"));
    }

    #[tokio::test]
    async fn test_script_query_is_sent_exactly_without_inline_leftovers() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(capture_one_request(listener));
        let (token, sig) = ("AbC-_09xyz", "f00d_-beef");
        let req = HttpExecutionRequest {
            // The inline query is still in the URL (editor shape); the script replaced the rows.
            url: format!("http://{addr}/v1/positions?page=1&limit=20"),
            method: "GET".into(),
            headers: HashMap::from([("X-Demo-Flag".to_string(), "on".to_string())]),
            query_params: vec![("token".into(), token.into()), ("sig".into(), sig.into())],
            body: None,
            body_type: Some("none".into()),
            auth: None,
            timeout_ms: Some(5000),
            same_origin_redirects: None,
        };
        let res = run_http(req, HashMap::from([("page".to_string(), "x".to_string())])).await;
        assert_eq!(res.status_code, 200, "{:?}", res.error);
        let raw = server.await.expect("server task");
        let request_line = raw.lines().next().unwrap_or_default();
        assert_eq!(
            request_line,
            format!("GET /v1/positions?token={token}&sig={sig} HTTP/1.1"),
            "'-' and '_' need no percent-encoding and nothing is re-substituted"
        );
    }

    /// Serves one request with a fixed raw HTTP response; returns the request head.
    async fn respond_once(listener: tokio::net::TcpListener, response: String) -> String {
        respond_once_on(&listener, response).await
    }

    fn redirect_to(location: &str) -> String {
        format!("HTTP/1.1 302 Found\r\nlocation: {location}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
    }

    fn spec_request(url: String) -> HttpExecutionRequest {
        HttpExecutionRequest {
            url,
            method: "GET".into(),
            headers: HashMap::from([("X-API-KEY".to_string(), "secret".to_string())]),
            query_params: Vec::new(),
            body: None,
            body_type: Some("none".into()),
            auth: None,
            timeout_ms: Some(5000),
            same_origin_redirects: Some(true),
        }
    }

    #[test]
    fn same_origin_compares_scheme_host_and_effective_port() {
        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        assert!(is_same_origin(&u("https://a.test/x"), &u("https://a.test:443/y")));
        assert!(!is_same_origin(&u("https://a.test/x"), &u("http://a.test/x")));
        assert!(!is_same_origin(&u("https://a.test/x"), &u("https://b.test/x")));
        assert!(!is_same_origin(&u("http://a.test:8080/"), &u("http://a.test:8081/")));
    }

    #[tokio::test]
    async fn same_origin_redirects_stop_at_cross_origin_hop() {
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let other = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let other_addr = other.local_addr().expect("addr");
        let origin_addr = origin.local_addr().expect("addr");
        let server = tokio::spawn(respond_once(origin, redirect_to(&format!("http://{other_addr}/leak"))));

        let res = run_http(spec_request(format!("http://{origin_addr}/swagger.json")), HashMap::new()).await;
        assert_eq!(res.status_code, 302, "{:?}", res.error);
        server.await.expect("server task");

        // The other origin must never have been contacted.
        let contacted = tokio::time::timeout(std::time::Duration::from_millis(200), other.accept()).await;
        assert!(contacted.is_err(), "credentials forwarded to another origin");
    }

    #[tokio::test]
    async fn same_origin_redirects_follow_within_origin() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let first = respond_once_on(&listener, redirect_to("/final.json")).await;
            let second = respond_once_on(
                &listener,
                "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}".to_string(),
            )
            .await;
            (first, second)
        });

        let res = run_http(spec_request(format!("http://{addr}/swagger.json")), HashMap::new()).await;
        assert_eq!(res.status_code, 200, "{:?}", res.error);
        let (_, second) = server.await.expect("server task");
        assert!(second.starts_with("GET /final.json"));
        assert!(second.to_lowercase().contains("x-api-key: secret"));
    }

    /// Sends one GET to a local server answering with `head` (header lines) and `body`.
    async fn fetch(head: &str, body: &[u8]) -> (HttpExecutionResponse, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut raw = format!(
            "HTTP/1.1 200 OK\r\n{head}content-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        raw.extend_from_slice(body);
        let server = tokio::spawn(async move { respond_once_on(&listener, raw).await });
        let res = run_http(spec_request(format!("http://{addr}/")), HashMap::new()).await;
        (res, server.await.expect("server task"))
    }

    #[tokio::test]
    async fn compressed_response_is_decoded_and_its_headers_are_kept() {
        use std::io::Write;
        let json = br#"{"ok":true}"#;
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(json).expect("gzip");
        let gz = enc.finish().expect("gzip");

        let (res, sent) = fetch("content-type: application/json\r\ncontent-encoding: gzip\r\n", &gz).await;
        assert_eq!(res.error, None);
        assert_eq!(res.body.as_bytes(), json);
        assert_eq!(res.body_base64, None);
        assert_eq!(res.response_size_bytes, json.len());
        assert_eq!(res.headers["content-encoding"], "gzip");
        assert_eq!(res.headers["content-length"], gz.len().to_string());
        assert!(!sent.to_lowercase().contains("accept-encoding"), "no header the user did not set");
    }

    #[tokio::test]
    async fn undecodable_response_keeps_its_status_and_bytes() {
        let (res, _) = fetch("content-encoding: gzip\r\n", b"\x00\x01oops").await;
        assert_eq!(res.status_code, 200);
        assert!(res.error.expect("error").contains("Failed to decode response body"));
        assert_eq!(res.body_base64.as_deref(), Some("AAFvb3Bz"));
    }

    #[tokio::test]
    async fn every_cookie_and_binary_byte_reaches_the_ui() {
        let (res, _) = fetch(
            "content-type: image/png\r\nset-cookie: a=1\r\nset-cookie: b=2\r\n",
            b"\x89PNG\x00",
        )
        .await;
        assert_eq!(res.headers["set-cookie"], "a=1\nb=2");
        assert_eq!(res.body_base64.as_deref(), Some("iVBORwA="));
        assert_eq!(res.response_size_bytes, 5);
    }

    /// Serves one request on a shared listener with a fixed raw HTTP response.
    async fn respond_once_on(listener: &tokio::net::TcpListener, response: impl AsRef<[u8]>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut sock, _) = listener.accept().await.expect("accept");
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        while !String::from_utf8_lossy(&buf).contains("\r\n\r\n") {
            let n = sock.read(&mut chunk).await.expect("read");
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        sock.write_all(response.as_ref()).await.expect("write");
        String::from_utf8_lossy(&buf).to_string()
    }
}
