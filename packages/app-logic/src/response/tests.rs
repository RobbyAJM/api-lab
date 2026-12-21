use super::*;
use crate::js::json::parse;

fn json(text: &str) -> Value {
    parse(text).unwrap_or_else(|e| panic!("bad fixture {text}: {e:?}"))
}

fn num(n: f64) -> Value {
    Value::Number(n)
}

#[test]
fn sizes_and_times() {
    assert_eq!(format_size(0.0), "0 B");
    assert_eq!(format_size(-5.0), "0 B");
    assert_eq!(format_size(f64::NAN), "0 B");
    assert_eq!(format_size(512.0), "512 B");
    assert_eq!(format_size(0.5), "0.5 B");
    assert_eq!(format_size(1024.0), "1.0 KB");
    assert_eq!(format_size(1657.0), "1.6 KB");
    assert_eq!(format_size(10240.0), "10 KB");
    assert_eq!(format_size(1024.0 * 1024.0 * 2.5), "2.50 MB");

    assert_eq!(format_elapsed(0.0), "0 ms");
    assert_eq!(format_elapsed(313.34), "313 ms");
    assert_eq!(format_elapsed(999.0), "999 ms");
    assert_eq!(format_elapsed(999.5), "1000 ms");
    assert_eq!(format_elapsed(1200.0), "1.2s");
    assert_eq!(format_elapsed(10500.0), "11s");
}

#[test]
fn status_colors_by_tier() {
    let tier = |code: f64| http_status_colors(code).dot_class;
    assert_eq!(tier(200.0), "bg-emerald-400");
    assert_eq!(tier(302.0), "bg-blue-400");
    assert_eq!(tier(404.0), "bg-amber-400");
    assert_eq!(tier(500.0), "bg-red-400");
    assert_eq!(tier(0.0), "bg-zinc-400");
    assert_eq!(tier(f64::NAN), "bg-zinc-400");
    assert!(http_status_colors(500.0).badge_class.contains("red"));
}

#[test]
fn http_and_grpc_status_badges() {
    let ok = status_badge("http", &num(200.0), Some("OK"));
    assert_eq!(
        ok,
        StatusBadge {
            label: "200 OK".to_owned(),
            is_success: true,
            is_warning: false,
            is_error: false
        }
    );
    let missing = status_badge("http", &num(404.0), Some("Not Found"));
    assert!(missing.is_error && !missing.is_success);
    assert!(status_badge("http", &num(301.0), None).is_warning);
    assert_eq!(status_badge("http", &num(0.0), Some("")).label, "0");
    assert!(status_badge("http", &num(0.0), None).is_error);

    assert_eq!(status_badge("grpc", &num(0.0), Some("OK")).label, "0 OK");
    let unavailable = status_badge("grpc", &num(14.0), Some("Unavailable"));
    assert_eq!(unavailable.label, "14 UNAVAILABLE");
    assert!(unavailable.is_error && !unavailable.is_success);
    assert_eq!(
        status_badge("grpc", &num(99.0), Some("Teapot")).label,
        "99 Teapot"
    );
}

#[test]
fn grpc_status_labels() {
    assert_eq!(grpc_status_label(&num(0.0), None), "OK");
    assert_eq!(
        grpc_status_label(
            &num(14.0),
            Some("Connection failed: raw rust error string...")
        ),
        "UNAVAILABLE"
    );
    assert_eq!(grpc_status_label(&num(5.0), None), "NOT_FOUND");
    assert_eq!(grpc_status_label(&num(16.0), None), "UNAUTHENTICATED");
    assert_eq!(grpc_status_label(&num(999.0), None), "CODE_999");
    assert_eq!(grpc_status_label(&num(999.0), Some("short")), "short");
    assert_eq!(
        grpc_status_label(&num(999.0), Some(&"x".repeat(25))),
        "CODE_999"
    );
    assert_eq!(grpc_status_label(&num(999.0), Some("a\nb")), "CODE_999");
    assert_eq!(grpc_status_label(&num(999.0), Some("{}")), "CODE_999");
    assert_eq!(grpc_status_label(&num(1.5), None), "CODE_1.5");
}

#[test]
fn friendly_errors_by_kind() {
    let raw = r#"Connection error: failed to connect to gRPC server: transport error (ConnectError("tcp connect error", 127.0.0.1:9091, Os { code: 10061, kind: ConnectionRefused }))"#;
    let refused = friendly_error(raw, Some(&num(14.0)));
    assert_eq!(refused.title, "Connection Refused");
    assert!(refused.summary.contains("actively refused"));
    assert_eq!(refused.details.as_deref(), Some(raw));

    assert_eq!(
        friendly_error("failed to lookup address information", None).title,
        "Host Unreachable"
    );
    assert_eq!(
        friendly_error("context deadline exceeded", Some(&num(4.0))).title,
        "Deadline Exceeded"
    );
    assert_eq!(
        friendly_error("whatever", Some(&num(4.0))).title,
        "Deadline Exceeded"
    );
    assert_eq!(
        friendly_error("tls handshake failed: invalid peer cert", None).title,
        "TLS Handshake Failed"
    );
}

#[test]
fn friendly_errors_fall_back_to_the_first_line() {
    let plain = friendly_error("  boom  ", Some(&num(13.0)));
    assert_eq!(
        plain,
        FriendlyError {
            title: "INTERNAL".to_owned(),
            summary: "boom".to_owned(),
            details: None
        }
    );
    let multi = friendly_error("first line\nsecond", None);
    assert_eq!(multi.title, "Execution Error");
    assert_eq!(multi.summary, "first line");
    assert_eq!(multi.details.as_deref(), Some("first line\nsecond"));
    let long = friendly_error(&"y".repeat(130), None);
    assert_eq!(long.summary, format!("{}...", "y".repeat(120)));
    assert_eq!(long.details, Some("y".repeat(130)));
    let empty = friendly_error("", None);
    assert_eq!(
        empty.summary,
        "An unexpected error occurred during execution."
    );
    assert_eq!(empty.details, None);
}

#[test]
fn variables_substitute_with_a_case_insensitive_fallback() {
    let vars = json(r#"{"NUCONNECTOR_GRPC_URL":"127.0.0.1:3100","ApiKey":"secret_123","n":5}"#);
    let sub = |text: &str| substitute_variables(text, Some(&vars));
    assert_eq!(sub("{{NUCONNECTOR_GRPC_URL}}"), "127.0.0.1:3100");
    assert_eq!(
        sub("http://{{nuconnector_grpc_url}}/api"),
        "http://127.0.0.1:3100/api"
    );
    assert_eq!(sub("Bearer {{ apikey }}"), "Bearer secret_123");
    assert_eq!(sub("{{\u{a0}ApiKey\t}}"), "secret_123");
    assert_eq!(sub("{{MISSING_VAR}}"), "{{MISSING_VAR}}");
    assert_eq!(sub("{{n}}"), "5");
    assert_eq!(sub("{{{ApiKey}}}"), "{secret_123}");
    assert_eq!(sub("{{a b}} {{}} {{ApiKey"), "{{a b}} {{}} {{ApiKey");
    assert_eq!(substitute_variables("{{x}}", None), "{{x}}");
    assert_eq!(substitute_variables("{{x}}", Some(&json("{}"))), "{{x}}");
}

#[test]
fn addresses_from_transport_errors() {
    let raw = r#"failed to connect to gRPC server: transport error (ConnectError("tcp connect error", 127.0.0.1:3100, Os { code: 10061 }))"#;
    assert_eq!(address_from_error(raw).as_deref(), Some("127.0.0.1:3100"));
    assert_eq!(
        address_from_error("connect error: failed to connect to 192.168.1.50:8080: timed out")
            .as_deref(),
        Some("192.168.1.50:8080")
    );
    assert_eq!(
        address_from_error("Failed To Connect: LOCALHOST:50051").as_deref(),
        Some("LOCALHOST:50051")
    );
    assert_eq!(
        address_from_error("tcp connect error [::1]:50051").as_deref(),
        Some("[::1]:50051")
    );
    // A digit before the address ends the lazy `\D*?`; the plain IPv4 search still finds it.
    assert_eq!(
        address_from_error("connect error 9 then 10.0.0.1:80").as_deref(),
        Some("10.0.0.1:80")
    );
    // A four-digit group is not IPv4, and `\b` keeps the match from starting mid-number.
    assert_eq!(address_from_error("1234.5.6.7:80"), None);
    assert_eq!(
        address_from_error("x 1.22.333.4:9").as_deref(),
        Some("1.22.333.4:9")
    );
    assert_eq!(
        address_from_error("connect error localhost:").as_deref(),
        None
    );
    assert_eq!(address_from_error("nothing here").as_deref(), None);
    assert_eq!(address_from_error("").as_deref(), None);
}

const EN: Separators<'static> = EN_SEPARATORS;

#[test]
fn trace_bodies_hide_file_bytes() {
    assert_eq!(trace_body(None, Some("none"), EN), "  (empty)");
    assert_eq!(
        trace_body(Some(&json(r#""""#)), Some("json"), EN),
        "  (empty)"
    );
    assert_eq!(
        trace_body(Some(&json(r#""x""#)), Some("none"), EN),
        "  (empty)"
    );

    let body = json(r#""{\"key\":\"val\",\"num\":123}""#);
    assert_eq!(
        trace_body(Some(&body), Some("json"), EN),
        "  {\n    \"key\": \"val\",\n    \"num\": 123\n  }"
    );
    assert_eq!(
        trace_body(Some(&json(r#""not json\nline""#)), Some("json"), EN),
        "  not json\n  line"
    );

    let multipart = json(
        r#""[{\"name\":\"fileUpload\",\"filename\":\"sample.pdf\",\"data\":\"QUJDREVGR0g=\",\"content_type\":\"application/pdf\"},{\"name\":\"description\",\"value\":\"My doc\"},{\"name\":\" \",\"value\":5}]""#,
    );
    assert_eq!(
        trace_body(Some(&multipart), Some("multipart"), EN),
        "  - fileUpload: filename=\"sample.pdf\", filesize=9 B (9 bytes), type=application/pdf\n  - description: \"My doc\"\n  - (unnamed): 5"
    );
    assert_eq!(
        trace_body(Some(&json(r#""[]""#)), Some("multipart"), EN),
        "  (empty multipart)"
    );
    assert_eq!(
        trace_body(Some(&json(r#""oops""#)), Some("multipart"), EN),
        "  (empty multipart)"
    );

    let binary =
        json(r#""{\"filename\":\"avatar.png\",\"filesize\":1536,\"content_type\":\"image/png\"}""#);
    assert_eq!(
        trace_body(Some(&binary), Some("binary"), EN),
        "  filename=\"avatar.png\", filesize=1.5 KB (1,536 bytes), type=image/png"
    );
    assert_eq!(
        trace_body(Some(&json(r#""raw""#)), Some("binary"), EN),
        "  (binary data)"
    );
    assert_eq!(
        trace_body(Some(&json(r#""line1\nline2""#)), Some("text"), EN),
        "  line1\n  line2"
    );
}

#[test]
fn byte_counts_use_the_locale_separators() {
    let de = Separators {
        group: ".",
        decimal: ",",
    };
    assert_eq!(grouped(&num(1_234_567.0), EN), "1,234,567");
    assert_eq!(grouped(&num(1_234_567.0), de), "1.234.567");
    assert_eq!(grouped(&num(12.5), de), "12,5");
    assert_eq!(grouped(&num(0.12345), EN), "0.123");
    assert_eq!(grouped(&num(-1536.0), EN), "-1,536");
    assert_eq!(grouped(&num(999.0), EN), "999");
    assert_eq!(grouped(&num(f64::INFINITY), EN), "\u{221e}");
    assert_eq!(grouped(&num(f64::NAN), EN), "NaN");
    assert_eq!(grouped(&json(r#""abc""#), EN), "abc");
}

fn trace(protocol: &str, config: &str, response: &str, executed: &str, variables: &str) -> String {
    let (config, response, executed, variables) = (
        json(config),
        json(response),
        json(executed),
        json(variables),
    );
    copy_trace(&TraceInput {
        protocol,
        config: &config,
        response: Some(&response).filter(|r| !r.is_null()),
        executed: Some(&executed).filter(|e| !e.is_null()),
        variables: Some(&variables).filter(|v| !v.is_null()),
        now: "2026-12-18T00:00:00.000Z",
        separators: EN,
    })
}

#[test]
fn http_trace() {
    let text = trace(
        "http",
        r#"{"url":"https://httpbin.org/post","method":"POST","body_type":"multipart","body":"[{\"name\":\"avatar\",\"filename\":\"profile.jpg\",\"data\":\"base64bytesdata12345\",\"content_type\":\"image/jpeg\"}]","query_params":[["redirect","true"],["",""]],"headers":{"X-Custom-Header":"TestValue"}}"#,
        r#"{"status_code":0,"status_text":"Execution Failed","error":"Failed to connect to host: connection refused"}"#,
        r#"{"timestamp":"2026-10-26T12:00:00.000Z","http":{"url":"https://httpbin.org/post","method":"post","bodyType":"multipart","body":"[{\"name\":\"avatar\",\"filename\":\"profile.jpg\",\"data\":\"base64bytesdata12345\",\"content_type\":\"image/jpeg\"}]"}}"#,
        "null",
    );
    assert_eq!(
        text,
        [
            "Endpoint: https://httpbin.org/post",
            "HTTP Method: POST",
            "Time: 2026-10-26T12:00:00.000Z",
            "Status: 0 Execution Failed",
            "Request Body:",
            "  - avatar: filename=\"profile.jpg\", filesize=15 B (15 bytes), type=image/jpeg",
            "Request Param:",
            "  redirect: true",
            "Request Header:",
            "  X-Custom-Header: TestValue",
            "Error: Connection Refused - Unable to reach the gRPC server. Target host actively refused the connection.",
            "Details:",
            "Failed to connect to host: connection refused",
        ]
        .join("\n")
    );
}

#[test]
fn http_trace_fills_unknown_variables_from_the_error_and_shows_the_body_before_scripts() {
    let text = trace(
        "http",
        r#"{"url":"http://{{HOST}}/v1?a={{other}}","headers":{"{{K}}":"{{v}}"}}"#,
        r#"{"status_code":0,"error":"tcp connect error 10.1.2.3:8443"}"#,
        r#"{"timestamp":"t","http":{"url":"","body":"opaque","bodyType":"text","bodyBeforeScripts":"{\"a\":1}","bodyTypeBeforeScripts":"json"}}"#,
        r#"{"k":"Key","V":"Val"}"#,
    );
    assert!(
        text.starts_with(
            "Endpoint: http://10.1.2.3:8443/v1?a=10.1.2.3:8443\nHTTP Method: GET\nTime: t\n"
        ),
        "{text}"
    );
    assert!(
        text.contains(
            "Request Body:\n  opaque\n\nRequest Body (before scripts):\n  {\n    \"a\": 1\n  }\n"
        ),
        "{text}"
    );
    assert!(
        text.contains("Request Param:\n  (none)\nRequest Header:\n  Key: Val\n"),
        "{text}"
    );
}

#[test]
fn grpc_trace() {
    let text = trace(
        "grpc",
        r#"{"server_address":"{{NUCONNECTOR_GRPC_URL}}","service":"api.UserService","method":"GetUser","metadata":{"authorization":"Bearer token123"},"payload":{"id":42}}"#,
        r#"{"status_code":14,"status_message":"Unavailable","error":"failed to connect to all addresses"}"#,
        "null",
        r#"{"NUCONNECTOR_GRPC_URL":"127.0.0.1:3100"}"#,
    );
    assert_eq!(
        text,
        [
            "Endpoint: 127.0.0.1:3100",
            "Protocol: gRPC",
            "RPC Service: api.UserService",
            "RPC Method: GetUser",
            "Time: 2026-12-18T00:00:00.000Z",
            "Status: 14 UNAVAILABLE",
            "Request Body:",
            "  {",
            "    \"id\": 42",
            "  }",
            "Request Header:",
            "  authorization: Bearer token123",
            "Error: Connection Refused - Unable to reach the gRPC server. Target host actively refused the connection.",
            "Details:",
            "failed to connect to all addresses",
        ]
        .join("\n")
    );
}

#[test]
fn grpc_trace_without_a_response_or_payload() {
    let text = trace(
        "grpc",
        r#"{"server_address":"{{X}}","payload":null}"#,
        "null",
        "null",
        "null",
    );
    assert_eq!(text, "Endpoint: {{X}}\nProtocol: gRPC\nTime: 2026-12-18T00:00:00.000Z\nStatus: 14 UNAVAILABLE\nRequest Body:\n  (empty)\nRequest Header:\n  (none)");
    let fallback = trace(
        "grpc",
        r#"{"server_address":"{{X}}","payload":"raw\ntext"}"#,
        r#"{"status_code":0,"error":"Failed to connect: ConnectError(\"tcp connect error\", 127.0.0.1:3100)"}"#,
        "null",
        "{}",
    );
    assert!(
        fallback.starts_with("Endpoint: 127.0.0.1:3100\n"),
        "{fallback}"
    );
    assert!(
        fallback.contains("Status: 0 OK\nRequest Body:\n  raw\n  text\n"),
        "{fallback}"
    );
}

#[test]
fn body_before_scripts_only_when_changed() {
    assert_eq!(
        body_before_scripts(Some("a"), Some("json"), Some("a"), Some("json")),
        BodyBeforeScripts::default()
    );
    assert_eq!(
        body_before_scripts(None, None, Some(""), None),
        BodyBeforeScripts::default()
    );
    assert_eq!(
        body_before_scripts(
            Some("{\"a\":1}"),
            Some("json"),
            Some("opaque"),
            Some("text")
        ),
        BodyBeforeScripts {
            body_before_scripts: Some("{\"a\":1}".to_owned()),
            body_type_before_scripts: Some("json".to_owned())
        }
    );
    assert_eq!(
        body_before_scripts(None, None, Some("x"), None),
        BodyBeforeScripts {
            body_before_scripts: Some(String::new()),
            body_type_before_scripts: None
        }
    );
}
