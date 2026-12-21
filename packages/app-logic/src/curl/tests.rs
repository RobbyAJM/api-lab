use super::*;
use crate::js::json;

fn parse_ok(cmd: &str) -> ParsedCurlRequest {
    parse_curl_command(cmd).unwrap_or_else(|e| panic!("expected ok for {cmd:?}, got error: {e}"))
}

fn rows(pairs: &[(&str, &str)]) -> Vec<(String, String, String, bool)> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned(), String::new(), true))
        .collect()
}

fn pairs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

fn key_values(rows: &[(String, String, String, bool)]) -> Vec<(String, String)> {
    rows.iter()
        .map(|(k, v, ..)| (k.clone(), v.clone()))
        .collect()
}

fn json_eq(text: &str, expected: &str) {
    assert_eq!(json::parse(text).unwrap(), json::parse(expected).unwrap());
}

#[test]
fn detects_curl_commands_and_rejects_plain_urls_and_text() {
    for yes in [
        "curl https://x.dev",
        "  curl -X POST https://x.dev",
        "$ curl https://x.dev",
        "curl.exe https://x.dev",
        "CURL https://x.dev",
        "/usr/bin/curl https://x.dev",
        "C:\\tools\\curl.exe https://x.dev",
        "curl\\\n  https://x.dev",
    ] {
        assert!(looks_like_curl_command(yes), "{yes:?}");
    }
    for no in [
        "https://x.dev/curl",
        "curly braces",
        "curl",
        "",
        "curl.exefoo x",
        "$curl x",
    ] {
        assert!(!looks_like_curl_command(no), "{no:?}");
    }
}

#[test]
fn tokenizes_quotes_escapes_and_bash_continuations() {
    assert_eq!(
        tokenize_shell_command(r#"curl 'a b' "c \"d\"" e\ f $'g\nh'"#).unwrap(),
        ["curl", "a b", "c \"d\"", "e f", "g\nh"]
    );
    assert_eq!(
        tokenize_shell_command("curl \\\n  -H \"A: 1\" \\\r\n  https://x").unwrap(),
        ["curl", "-H", "A: 1", "https://x"]
    );
    assert_eq!(
        tokenize_shell_command(r#"curl "it's" 'say "hi"'"#).unwrap(),
        ["curl", "it's", "say \"hi\""]
    );
    assert_eq!(tokenize_shell_command("curl ''").unwrap(), ["curl", ""]);
    assert_eq!(
        tokenize_shell_command(r"curl $'\x41\x7\q'").unwrap(),
        ["curl", "A\u{7}\\q"]
    );
}

#[test]
fn tokenizes_powershell_backtick_continuations() {
    assert_eq!(
        tokenize_shell_command("curl.exe `\n  -X PUT `\n  https://x").unwrap(),
        ["curl.exe", "-X", "PUT", "https://x"]
    );
}

#[test]
fn reports_unterminated_quotes() {
    assert_eq!(
        tokenize_shell_command("curl 'oops").unwrap_err(),
        "Unterminated single quote"
    );
    assert_eq!(
        tokenize_shell_command("curl \"oops").unwrap_err(),
        "Unterminated double quote"
    );
    assert_eq!(
        tokenize_shell_command("curl $'oops").unwrap_err(),
        "Unterminated $'...' quote"
    );
}

#[test]
fn simple_get_with_query_params() {
    let r = parse_ok("curl https://api.example.com/users?page=2&q=hello%20world");
    assert_eq!(r.method, "GET");
    assert_eq!(
        r.url,
        "https://api.example.com/users?page=2&q=hello%20world"
    );
    assert_eq!(r.query_params, rows(&[("page", "2"), ("q", "hello world")]));
    assert_eq!(r.body_type, "none");
    assert_eq!(r.auth, CurlAuth::None);
}

#[test]
fn request_header_and_url_options() {
    let r = parse_ok(
        r#"curl --request PATCH --url 'https://x.dev/items/1' -H 'Accept: application/json' --header "X-Trace:  abc ""#,
    );
    assert_eq!(r.method, "PATCH");
    assert_eq!(r.url, "https://x.dev/items/1");
    assert_eq!(
        r.headers,
        rows(&[("Accept", "application/json"), ("X-Trace", "abc")])
    );
}

#[test]
fn attached_short_option_values() {
    let r = parse_ok("curl -XDELETE -H'X-A: 1' -sSLk https://x.dev");
    assert_eq!(r.method, "DELETE");
    assert_eq!(r.headers, rows(&[("X-A", "1")]));
    assert!(r.insecure);
    assert!(r.follow_redirects);
    assert!(r.warnings.is_empty());
}

#[test]
fn json_body_with_explicit_content_type_is_pretty_printed() {
    let r = parse_ok(
        r#"curl -X POST https://x.dev/users -H 'Content-Type: application/json' -d '{"name":"Jane","age":3}'"#,
    );
    assert_eq!(r.method, "POST");
    assert_eq!(r.body_type, "json");
    assert_eq!(r.body, "{\n  \"name\": \"Jane\",\n  \"age\": 3\n}");
    // The runner sets Content-Type for JSON bodies, so it is dropped.
    assert!(r.headers.is_empty());
}

#[test]
fn json_body_is_inferred_and_implies_post() {
    let r = parse_ok(r#"curl https://x.dev --data-raw '[1,2,{"a":null}]'"#);
    assert_eq!(r.method, "POST");
    assert_eq!(r.body_type, "json");
    json_eq(&r.body, r#"[1, 2, {"a": null}]"#);
}

#[test]
fn json_content_type_with_invalid_json_keeps_the_raw_body() {
    let r =
        parse_ok(r#"curl https://x.dev -H 'content-type: application/json' -d '{"a": {{ID}}}'"#);
    assert_eq!(r.body_type, "json");
    assert_eq!(r.body, r#"{"a": {{ID}}}"#);
}

#[test]
fn json_flag_sets_body_and_accept_header() {
    let r = parse_ok(r#"curl --json '{"a":1}' https://x.dev"#);
    assert_eq!(r.method, "POST");
    assert_eq!(r.body_type, "json");
    assert_eq!(r.headers, rows(&[("Accept", "application/json")]));
}

#[test]
fn key_value_data_is_a_form_and_multiple_parts_are_joined() {
    let r = parse_ok("curl https://x.dev/login -d user=jane -d 'pass=s3cret'");
    assert_eq!(r.method, "POST");
    assert_eq!(r.body_type, "form");
    assert_eq!(r.body, "user=jane&pass=s3cret");
}

#[test]
fn data_urlencode_encodes_values() {
    let r = parse_ok("curl https://x.dev --data-urlencode 'q=a b&c' --data-urlencode 'raw text'");
    assert_eq!(r.body_type, "form");
    assert_eq!(r.body, "q=a%20b%26c&raw%20text");
    assert_eq!(encode_curl_data_urlencode("=x y"), "x%20y");
    assert_eq!(encode_curl_data_urlencode("name@file.txt"), "name@file.txt");
    assert_eq!(encode_curl_data_urlencode("@file.txt"), "@file.txt");
    assert_eq!(encode_curl_data_urlencode("a=b@c"), "a=b%40c");
}

#[test]
fn explicit_content_types_decide_form_or_text() {
    let form = parse_ok(
        "curl https://x.dev -H 'Content-Type: application/x-www-form-urlencoded' -d 'not a pair'",
    );
    assert_eq!(form.body_type, "form");
    assert!(form.headers.is_empty());

    let xml = parse_ok("curl https://x.dev -H 'Content-Type: text/xml' --data-binary '<a>1</a>'");
    assert_eq!(xml.body_type, "text");
    assert_eq!(xml.body, "<a>1</a>");
    assert_eq!(xml.headers, rows(&[("Content-Type", "text/xml")]));
}

#[test]
fn plain_text_body_without_content_type() {
    let r = parse_ok("curl https://x.dev -d 'hello world'");
    assert_eq!(r.body_type, "text");
    assert_eq!(r.body, "hello world");
}

#[test]
fn file_data_reference_warns() {
    let r = parse_ok("curl https://x.dev -d @body.json");
    assert_eq!(r.body, "@body.json");
    assert!(r
        .warnings
        .iter()
        .any(|w| w.contains("@body.json cannot be read")));
}

#[test]
fn multipart_fields_with_files_and_types() {
    let r = parse_ok(
        "curl https://x.dev/upload -F 'title=My doc' -F 'file=@/tmp/report.pdf;type=application/pdf' --form-string 'raw=@literal' -F 'note=hi;type=text/plain' -H 'Content-Type: multipart/form-data; boundary=x'",
    );
    assert_eq!(r.method, "POST");
    assert_eq!(r.body_type, "multipart");
    let field = |name: &str, value: &str, filename: Option<&str>, content_type: Option<&str>| {
        CurlMultipartField {
            name: name.to_owned(),
            value: value.to_owned(),
            enabled: true,
            filename: filename.map(str::to_owned),
            content_type: content_type.map(str::to_owned),
        }
    };
    assert_eq!(
        r.multipart_fields,
        vec![
            field("title", "My doc", None, None),
            field("file", "", Some("report.pdf"), Some("application/pdf")),
            field("raw", "@literal", None, None),
            field("note", "hi", None, Some("text/plain")),
        ]
    );
    assert!(r.headers.is_empty());
    assert!(r.warnings.iter().any(|w| w.contains("file")));
}

#[test]
fn basic_auth_with_and_without_password() {
    assert_eq!(
        parse_ok("curl -u jane:p:ss https://x.dev").auth,
        CurlAuth::Basic {
            username: "jane".into(),
            password: "p:ss".into()
        }
    );
    assert_eq!(
        parse_ok("curl --user jane https://x.dev").auth,
        CurlAuth::Basic {
            username: "jane".into(),
            password: String::new()
        }
    );
}

#[test]
fn bearer_header_becomes_bearer_auth() {
    let r = parse_ok("curl https://x.dev -H 'Authorization: Bearer abc.def' -H 'X-A: 1'");
    assert_eq!(
        r.auth,
        CurlAuth::Bearer {
            token: "abc.def".into()
        }
    );
    assert_eq!(r.headers, rows(&[("X-A", "1")]));

    let oauth = parse_ok("curl --oauth2-bearer tok https://x.dev -H 'Authorization: Bearer other'");
    assert_eq!(
        oauth.auth,
        CurlAuth::Bearer {
            token: "tok".into()
        }
    );
    assert_eq!(oauth.headers.len(), 1);
}

#[test]
fn get_mode_moves_data_into_the_query_string() {
    let r = parse_ok("curl -G https://x.dev/search?lang=en -d q=apis --data-urlencode 'tag=a b'");
    assert_eq!(r.method, "GET");
    assert_eq!(r.body_type, "none");
    assert_eq!(r.url, "https://x.dev/search?lang=en&q=apis&tag=a%20b");
    assert_eq!(
        key_values(&r.query_params),
        pairs(&[("lang", "en"), ("q", "apis"), ("tag", "a b")])
    );
}

#[test]
fn head_compressed_and_insecure() {
    let r = parse_ok("curl -I --compressed -k https://x.dev");
    assert_eq!(r.method, "HEAD");
    assert!(r.compressed);
    assert!(r.insecure);
}

#[test]
fn agent_referer_and_cookie_become_headers() {
    let r =
        parse_ok("curl -A 'Agent/1' -e https://ref.dev -b 'sid=1; x=2' -b jar.txt https://x.dev");
    assert_eq!(
        r.headers,
        rows(&[
            ("User-Agent", "Agent/1"),
            ("Referer", "https://ref.dev"),
            ("Cookie", "sid=1; x=2")
        ])
    );
    assert!(r
        .warnings
        .contains(&"Cookie file jar.txt ignored".to_owned()));
}

#[test]
fn multi_line_bash_command_from_chrome() {
    let cmd = [
        "curl 'https://api.example.com/v1/orders?limit=10' \\",
        "  -H 'accept: application/json' \\",
        "  -H 'authorization: Bearer tok123' \\",
        r#"  --data-raw $'{"note":"it\'s ok"}' \"#,
        "  --compressed",
    ]
    .join("\n");
    let r = parse_ok(&cmd);
    assert_eq!(r.method, "POST");
    assert_eq!(r.url, "https://api.example.com/v1/orders?limit=10");
    assert_eq!(
        r.auth,
        CurlAuth::Bearer {
            token: "tok123".into()
        }
    );
    assert_eq!(r.headers, rows(&[("accept", "application/json")]));
    assert_eq!(r.body_type, "json");
    json_eq(&r.body, r#"{"note": "it's ok"}"#);
    assert!(r.compressed);
}

#[test]
fn windows_cmd_carets_from_chrome() {
    let cmd = [
        r#"curl ^"https://api.example.com/v1/items?a=1^&b=2^" ^"#,
        r#"  -H ^"content-type: application/json^" ^"#,
        r#"  -H ^"x-pct: 50^%^" ^"#,
        r#"  --data-raw ^"^{^\^"name^\^":^\^"Jane Doe^\^"^}^" ^"#,
        "  --compressed",
    ]
    .join("\r\n");
    let r = parse_ok(&cmd);
    assert_eq!(r.method, "POST");
    assert_eq!(r.url, "https://api.example.com/v1/items?a=1&b=2");
    assert_eq!(
        key_values(&r.query_params),
        pairs(&[("a", "1"), ("b", "2")])
    );
    assert_eq!(r.headers, rows(&[("x-pct", "50%")]));
    assert_eq!(r.body_type, "json");
    json_eq(&r.body, r#"{"name": "Jane Doe"}"#);
}

#[test]
fn windows_cmd_with_plain_quotes_and_continuations() {
    let r = parse_ok("curl -X PUT ^\n  \"https://x.dev/a\" ^\n  -H \"X-A: 1\"");
    assert_eq!(r.method, "PUT");
    assert_eq!(r.url, "https://x.dev/a");
    assert_eq!(r.headers, rows(&[("X-A", "1")]));
}

#[test]
fn long_options_with_equals_and_end_of_options() {
    let r = parse_ok("curl --request=PUT --header=X-A:1 -- https://x.dev");
    assert_eq!(r.method, "PUT");
    assert_eq!(r.url, "https://x.dev");
    assert_eq!(r.headers, rows(&[("X-A", "1")]));
}

#[test]
fn value_flags_do_not_swallow_the_url_and_unknown_flags_warn() {
    let r = parse_ok("curl -o out.json --max-time 5 -Z --weird -W https://x.dev extra");
    assert_eq!(r.url, "https://x.dev");
    assert_eq!(r.method, "GET");
    assert_eq!(
        r.warnings,
        ["Unknown option -W ignored", "Extra argument ignored: extra"]
    );
}

#[test]
fn explicit_method_wins_over_data_implied_post() {
    assert_eq!(parse_ok("curl -X PUT -d a=1 https://x.dev").method, "PUT");
}

#[test]
fn malformed_input_is_rejected() {
    let cases = [
        ("https://x.dev", "Not a cURL command"),
        ("curl 'https://x.dev", "Unterminated"),
        ("curl -X", "requires a value"),
        ("curl -H", "requires a value"),
        ("curl -X POST -H \"A: 1\"", "No URL"),
        ("curl --data", "requires a value"),
        ("curlx https://x", "Not a cURL command"),
    ];
    for (cmd, expected) in cases {
        let err = parse_curl_command(cmd).unwrap_err();
        assert!(err.contains(expected), "{cmd:?}: {err}");
    }
}

#[test]
fn malformed_header_is_skipped_with_a_warning() {
    let r = parse_ok("curl -H 'NoColonHere' -H 'X-Empty;' https://x.dev");
    assert_eq!(r.headers, rows(&[("X-Empty", "")]));
    assert!(r.warnings.iter().any(|w| w.contains("NoColonHere")));
}

#[test]
fn keeps_variables_in_url_and_headers() {
    let r = parse_ok("curl '{{BASE_URL}}/users/{{ID}}?x={{X}}' -H 'X-Key: {{KEY}}'");
    assert_eq!(r.url, "{{BASE_URL}}/users/{{ID}}?x={{X}}");
    assert_eq!(r.query_params, rows(&[("x", "{{X}}")]));
    assert_eq!(r.headers, rows(&[("X-Key", "{{KEY}}")]));
}

#[test]
fn serializes_in_the_shape_the_editor_reads() {
    let r = parse_ok("curl -u a:b -F 'f=@x.png' https://x.dev?q=1");
    let value: serde_json::Value = serde_json::to_value(&r).unwrap();
    assert_eq!(
        value["queryParams"],
        serde_json::json!([["q", "1", "", true]])
    );
    assert_eq!(value["bodyType"], "multipart");
    assert_eq!(value["followRedirects"], false);
    assert_eq!(
        value["auth"],
        serde_json::json!({"auth_type": "basic", "username": "a", "password": "b"})
    );
    assert_eq!(
        value["multipartFields"][0],
        serde_json::json!({"name": "f", "value": "", "enabled": true, "filename": "x.png"})
    );
    assert_eq!(
        serde_json::to_value(CurlAuth::None).unwrap(),
        serde_json::json!({"auth_type": "none"})
    );
}

// --- export ---

fn request(
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
    body_type: Option<&str>,
) -> CurlExportRequest {
    CurlExportRequest {
        method: Some(method.to_owned()),
        url: url.to_owned(),
        headers: pairs(headers),
        query_params: Vec::new(),
        body: body.map(str::to_owned),
        body_type: body_type.map(str::to_owned),
    }
}

#[test]
fn shell_quoting() {
    assert_eq!(shell_quote("it's"), r"'it'\''s'");
}

#[test]
fn query_params_replace_the_url_query_and_keep_templates() {
    assert_eq!(
        curl_url("{{BASE}}/x?old=1", &pairs(&[("q", "a b"), ("t", "{{T}}")])),
        "{{BASE}}/x?q=a%20b&t={{T}}"
    );
    assert_eq!(
        curl_url("https://x.test/a?keep=1", &[]),
        "https://x.test/a?keep=1"
    );
    assert_eq!(
        curl_url(
            "https://example.test/items?old=1#details",
            &pairs(&[("page", "2")])
        ),
        "https://example.test/items?page=2#details"
    );
}

#[test]
fn get_without_body() {
    let req = request(
        "get",
        "https://x.test",
        &[("Accept", "*/*")],
        None,
        Some("none"),
    );
    assert_eq!(
        build_curl_command(&req, &[]).unwrap(),
        "curl 'https://x.test' \\\n  -H 'Accept: */*'"
    );
}

#[test]
fn json_body_gets_a_content_type_and_request_headers_win() {
    let req = request(
        "POST",
        "https://x.test/o",
        &[("X-A", "req")],
        Some(r#"{"a":"it's"}"#),
        Some("json"),
    );
    let cmd = build_curl_command(
        &req,
        &pairs(&[("Authorization", "Bearer {{TOKEN}}"), ("X-A", "auth")]),
    )
    .unwrap();
    assert_eq!(
        cmd,
        [
            "curl -X POST 'https://x.test/o'",
            "-H 'Authorization: Bearer {{TOKEN}}'",
            "-H 'X-A: req'",
            "-H 'Content-Type: application/json'",
            r#"--data-raw '{"a":"it'\''s"}'"#,
        ]
        .join(" \\\n  ")
    );
    assert!(parse_curl_command(&cmd).is_ok());
}

#[test]
fn missing_body_type_defaults_to_json() {
    let req = CurlExportRequest {
        url: "https://x.test".into(),
        body: Some("{}".into()),
        ..Default::default()
    };
    let cmd = build_curl_command(&req, &[]).unwrap();
    assert!(cmd.starts_with("curl -X GET 'https://x.test'"));
    assert!(cmd.contains("-H 'Content-Type: application/json'"));
}

#[test]
fn multipart_and_binary_reference_files() {
    let multipart = request(
        "POST",
        "https://x.test",
        &[],
        Some(
            r#"[{"name":"note","value":"hi"},{"name":"file","filename":"a.png","content_type":"image/png","data":"AAAA"},{"name":"off","value":"x","enabled":false},{"name":" ","value":"blank"},{"name":"n","value":5}]"#,
        ),
        Some("multipart"),
    );
    let cmd = build_curl_command(&multipart, &[]).unwrap();
    assert!(cmd.contains("--form-string 'note=hi'"));
    assert!(cmd.contains("-F 'file=@a.png;type=image/png'"));
    assert!(cmd.contains("--form-string 'n=5'"));
    assert!(!cmd.contains("AAAA"));
    assert!(!cmd.contains("off="));
    assert!(!cmd.contains("blank"));

    let binary = request(
        "PUT",
        "https://x.test",
        &[],
        Some(r#"{"filename":"dump.bin","data":"QUJD"}"#),
        Some("binary"),
    );
    assert!(build_curl_command(&binary, &[])
        .unwrap()
        .ends_with("--data-binary '@dump.bin'"));

    let raw = request(
        "PUT",
        "https://x.test",
        &[],
        Some("not json"),
        Some("binary"),
    );
    assert!(build_curl_command(&raw, &[])
        .unwrap()
        .ends_with("--data-binary 'not json'"));

    let broken = request(
        "POST",
        "https://x.test",
        &[],
        Some("[oops"),
        Some("multipart"),
    );
    assert!(build_curl_command(&broken, &[])
        .unwrap()
        .ends_with("--data-raw '[oops'"));
}

#[test]
fn header_merge_method_check_and_literal_form_values() {
    assert_eq!(
        merge_headers(&[
            &pairs(&[("X-Team", "extra"), ("Accept", "*/*")]),
            &pairs(&[("x-team", "request")])
        ]),
        pairs(&[("x-team", "request"), ("Accept", "*/*")])
    );
    let req = request(
        "POST",
        "https://x.test",
        &[("x-team", "req")],
        Some(r#"[{"name":"p","value":"@/etc/passwd"}]"#),
        Some("multipart"),
    );
    let cmd = build_curl_command(&req, &pairs(&[("X-Team", "extra")])).unwrap();
    assert_eq!(cmd.to_lowercase().matches("x-team").count(), 1);
    assert!(cmd.contains("--form-string 'p=@/etc/passwd'"));

    let bad = request("GET; rm -rf ~", "https://x.test", &[], None, None);
    assert!(build_curl_command(&bad, &[])
        .unwrap_err()
        .contains("not a valid HTTP method"));
    let search = request("M-SEARCH", "https://x.test", &[], None, None);
    assert!(build_curl_command(&search, &[])
        .unwrap()
        .contains("-X 'M-SEARCH'"));
}
