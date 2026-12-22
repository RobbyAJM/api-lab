use super::model::{Endpoint, Protocol, Severity};
use super::request::{Auth, BodyType, Request};
use super::*;
use crate::js::json::{self, Value};

const SHOP: &str = include_str!("fixtures/shop.postman_collection.json");
const STAGING: &str = include_str!("fixtures/staging.postman_environment.json");

fn read(texts: &[&str]) -> Import {
    let files: Vec<SourceFile> = texts
        .iter()
        .enumerate()
        .map(|(i, text)| SourceFile {
            name: format!("file{i}"),
            text: (*text).to_owned(),
        })
        .collect();
    read_files(&files)
}

fn endpoint<'a>(import: &'a Import, name: &str) -> &'a Endpoint {
    import
        .bundle
        .collections
        .iter()
        .flat_map(|c| &c.endpoints)
        .find(|e| e.name == name)
        .unwrap_or_else(|| panic!("no request {name}"))
}

fn request(import: &Import, name: &str) -> Request {
    Request::from_config(&endpoint(import, name).config)
}

/// `(severity, code, detail)` of the warnings whose path ends with `name`.
fn warnings<'a>(import: &'a Import, name: &str) -> Vec<(Severity, &'a str, &'a str)> {
    import
        .warnings
        .iter()
        .filter(|w| w.path.last().is_some_and(|p| p == name))
        .map(|w| (w.severity, w.code, w.detail.as_str()))
        .collect()
}

fn codes<'a>(import: &'a Import, name: &str) -> Vec<&'a str> {
    warnings(import, name).into_iter().map(|w| w.1).collect()
}

fn value(import: &Import, environment: &str, key: &str) -> Option<String> {
    import
        .bundle
        .environments
        .iter()
        .find(|e| e.name == environment)?
        .variables
        .iter()
        .find(|v| v.key == key)?
        .value
        .clone()
}

fn collection_of(items: &str) -> String {
    format!(
        r#"{{"info":{{"name":"C","schema":"https://schema.getpostman.com/json/collection/v2.1.0/collection.json"}},"item":{items}}}"#
    )
}

fn rows(list: &[request::Row]) -> Vec<(&str, &str, &str, bool)> {
    list.iter()
        .map(|r| {
            (
                r.name.as_str(),
                r.value.as_str(),
                r.description.as_str(),
                r.enabled,
            )
        })
        .collect()
}

#[test]
fn reads_the_tree_in_order() {
    let import = read(&[SHOP]);
    assert_eq!(import.files[0].format, Some("Postman v2.1"));
    assert_eq!(import.files[0].requests, 17);
    let collection = &import.bundle.collections[0];
    assert_eq!(collection.name, "Shop API");
    let folders: Vec<_> = collection
        .folders
        .iter()
        .map(|f| (f.name.as_str(), f.parent, f.sort_order))
        .collect();
    assert_eq!(
        folders,
        [
            ("Orders", None, 0),
            ("Bodies", None, 1),
            ("Auth kinds", None, 2)
        ]
    );
    assert!(collection
        .endpoints
        .iter()
        .all(|e| e.protocol == Protocol::Http));
    let scripted = endpoint(&import, "Scripted");
    assert_eq!((scripted.folder, scripted.sort_order), (None, 3));
    assert_eq!(endpoint(&import, "Export").sort_order, 1);
}

#[test]
fn reads_url_params_headers_and_examples() {
    let import = read(&[SHOP]);
    let search = request(&import, "Search");
    assert_eq!(search.url, "{{base-url}}/orders/:order_id/lines");
    assert_eq!(
        endpoint(&import, "Search")
            .config
            .get("url")
            .and_then(Value::as_str),
        Some(
            "{{base-url}}/orders/:order_id/lines?q=a%20b&size={{page.size}}&api_key={{order-key}}"
        )
    );
    assert_eq!(
        rows(&search.query),
        [
            ("q", "a b", "text", true),
            ("size", "{{page.size}}", "", true),
            ("debug", "", "", false),
            ("api_key", "{{order-key}}", "", true),
        ]
    );
    assert_eq!(
        rows(&search.path_variables),
        [("order_id", "42", "the order", true)]
    );
    assert_eq!(
        rows(&search.headers)[..2],
        [
            ("Accept", "application/json", "wanted type", true),
            ("X-Old", "1", "", false)
        ]
    );
    assert_eq!(search.description, "Finds orders");
    assert_eq!(search.auth, Auth::Inherit);

    let example = endpoint(&import, "Search").example.as_ref().unwrap();
    assert_eq!((example.status_code, example.response_time_ms), (200, 12));
    assert_eq!(
        example.headers.get("Set-Cookie").and_then(Value::as_str),
        Some("a=1\nb=2")
    );
    assert_eq!(
        codes(&import, "Search"),
        ["path_variable_renamed", "header_repeated", "examples_extra"]
    );

    let scripted = request(&import, "Scripted");
    assert_eq!(scripted.method, "DELETE");
    assert_eq!(scripted.url, "https://api.example.test:8443/a/:id");
    assert_eq!(rows(&scripted.path_variables), [("id", "7", "", true)]);
    assert_eq!(
        rows(&request(&import, "None").query),
        [("x", "1", "", true)]
    );
}

#[test]
fn configs_have_the_shape_the_editor_saves() {
    let import = read(&[SHOP]);
    let config = &endpoint(&import, "Search").config;
    let keys: Vec<&str> = config.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        [
            "method",
            "url",
            "query_params",
            "path_variables",
            "headers",
            "headers_list",
            "header_descriptions",
            "header_disabled",
            "body_type",
            "body",
            "auth",
            "pre_request_script",
            "before_response_script",
            "post_request_script",
            "post_response_script",
            "description"
        ]
    );
    assert_eq!(
        json::stringify(config.get("header_disabled").unwrap()),
        r#"{"X-Old":true}"#
    );
    assert_eq!(
        json::stringify(config.get("path_variables").unwrap()),
        r#"[["order_id","42","the order",true]]"#
    );
    // Reading a config back and writing it again changes nothing.
    for endpoint in &import.bundle.collections[0].endpoints {
        assert_eq!(
            Request::from_config(&endpoint.config).into_config(),
            endpoint.config,
            "{}",
            endpoint.name
        );
    }
}

#[test]
fn reads_every_body_type() {
    let import = read(&[SHOP]);
    let json = request(&import, "Json");
    assert_eq!(json.body_type, BodyType::Json);
    assert!(json.body.contains("{{$guid}}"));

    let xml = request(&import, "Xml");
    assert_eq!((xml.body_type, xml.body.as_str()), (BodyType::Text, "<a/>"));
    assert_eq!(xml.header("content-type").unwrap().value, "application/xml");

    let plain = request(&import, "Plain json header");
    assert_eq!(plain.body_type, BodyType::Json);
    assert_eq!(plain.headers.len(), 2);

    let form = request(&import, "Form");
    assert_eq!(form.body_type, BodyType::Form);
    assert_eq!(form.body, "a%20b=1%262&t={{access-token}}");
    assert_eq!(
        codes(&import, "Form"),
        ["form_rows_disabled", "form_descriptions"]
    );

    let upload = request(&import, "Upload");
    let fields: Vec<_> = upload
        .multipart
        .iter()
        .map(|f| {
            (
                f.name.as_str(),
                f.value.as_str(),
                f.filename.as_deref(),
                f.enabled,
            )
        })
        .collect();
    assert_eq!(
        fields,
        [
            ("title", "hi", None, true),
            ("files", "", Some("one.png"), false),
            ("files", "", Some("two.png"), false),
            ("skip", "x", None, false),
        ]
    );
    assert_eq!(codes(&import, "Upload"), ["file_missing", "file_missing"]);

    let binary = request(&import, "Binary");
    assert_eq!(
        (binary.body_type, binary.body.as_str()),
        (BodyType::Binary, "")
    );
    assert!(warnings(&import, "Binary")[0].2.contains("(data.bin)"));

    let graphql = request(&import, "GraphQL");
    assert_eq!(graphql.body_type, BodyType::Json);
    assert_eq!(
        graphql.body,
        "{\n  \"query\": \"query Q($id: ID!) {\\n  order(id: $id) { id }\\n}\",\n  \"variables\": {\"id\": {{count}}},\n  \"operationName\": \"Q\"\n}"
    );
    assert_eq!(request(&import, "Disabled body").body_type, BodyType::None);
    assert_eq!(codes(&import, "Disabled body"), ["body_disabled"]);
}

#[test]
fn reads_every_auth_type() {
    let import = read(&[SHOP]);
    let auth = |name: &str| request(&import, name).auth;
    let custom = |name: &str, value: &str| Auth::Custom {
        name: name.into(),
        value: value.into(),
    };
    assert_eq!(auth("None"), Auth::None);
    assert_eq!(
        auth("Basic"),
        Auth::Basic {
            username: "{{user}}".into(),
            password: "literal-password".into()
        }
    );
    assert_eq!(auth("Key header"), custom("X-Api-Key", "literal-key"));
    assert_eq!(auth("Key query"), Auth::None);
    assert_eq!(
        rows(&request(&import, "Key query").query),
        [("k", "v", "", true)]
    );
    assert_eq!(
        auth("OAuth"),
        Auth::Bearer {
            token: "tok".into()
        }
    );
    assert_eq!(auth("OAuth prefix"), custom("Authorization", "Token tok"));
    assert_eq!(codes(&import, "OAuth"), ["oauth2_token"]);
    assert_eq!(auth("Export"), Auth::None);
    assert_eq!(
        warnings(&import, "Export")
            .iter()
            .map(|w| (w.0, w.1))
            .collect::<Vec<_>>(),
        [
            (Severity::Manual, "method_unsupported"),
            (Severity::Lost, "auth_unsupported"),
            (Severity::Manual, "request_setting"),
        ]
    );

    let collection = &import.bundle.collections[0];
    assert_eq!(
        json::stringify(collection.settings.get("auth").unwrap()),
        r#"{"auth_type":"bearer","token":"{{access-token}}"}"#
    );
    // A key in the query is on the requests; the collection's token must not come back.
    assert_eq!(
        json::stringify(collection.folders[0].settings.get("auth").unwrap()),
        r#"{"auth_type":"none"}"#
    );
    assert!(collection.folders[1].settings.get("auth").is_none());
}

#[test]
fn unsupported_auth_is_reported_for_every_type() {
    for kind in [
        "awsv4", "digest", "hawk", "ntlm", "oauth1", "edgegrid", "jwt", "asap", "new",
    ] {
        let import = read(&[&collection_of(&format!(
            r#"[{{"name":"R","request":{{"url":"https://x.test","auth":{{"type":"{kind}"}}}}}}]"#
        ))]);
        assert_eq!(request(&import, "R").auth, Auth::None, "{kind}");
        assert_eq!(codes(&import, "R"), ["auth_unsupported"], "{kind}");
        assert_eq!(warnings(&import, "R")[0].0, Severity::Lost);
    }
}

#[test]
fn keeps_scripts_unchanged_and_flags_unsupported_calls() {
    let import = read(&[SHOP]);
    let scripted = request(&import, "Scripted");
    assert_eq!(
        scripted.scripts.pre_request,
        "pm.environment.set('count', 3);"
    );
    assert!(scripted.scripts.post_response.contains("\npm.sendRequest("));
    let details: Vec<&str> = warnings(&import, "Scripted").iter().map(|w| w.2).collect();
    assert!(details.contains(&"Post-response script. Line 2: pm.sendRequest is not available. Use a workflow to run several requests."), "{details:?}");
    assert!(details
        .iter()
        .any(|d| d.starts_with("Post-response script. Line 3: the assertion .exist")));

    let settings = &import.bundle.collections[0].settings;
    assert_eq!(
        json::stringify(settings.get("scripts").unwrap()),
        r#"{"pre_request":{"code":"// collection\npm.collectionVariables.set('trace', '1');","priority":0},"post_response":{"code":"pm.test('fast', () => pm.expect(pm.response.responseTime).to.be.below(900));","priority":0}}"#
    );
    assert_eq!(
        settings.get("description").and_then(Value::as_str),
        Some("Sample shop")
    );
    assert_eq!(
        codes(&import, "Orders"),
        [
            "api_key_in_query",
            "script_api",
            "script_api",
            "folder_variable_conflict"
        ]
    );
}

#[test]
fn reports_what_it_does_not_know() {
    let import = read(&[SHOP]);
    let scripted = codes(&import, "Scripted");
    assert!(scripted.contains(&"field_unknown"));
    assert!(scripted.contains(&"proxy"));
    assert_eq!(
        warnings(&import, "Broken"),
        [(
            Severity::Lost,
            "item_unreadable",
            "This entry has no request."
        )]
    );

    let import = read(&[&collection_of(
        r#"[{"name":"R","request":{"url":{"raw":"x.test","query":[{"key":"","value":"v"}]},"certificate":{"name":"c"},
            "body":{"mode":"cbor"}},
            "protocolProfileBehavior":{"strictSSL":false,"maxRedirects":3,"disableCookies":false,"disabledSystemHeaders":{"accept":true}},
            "event":[{"listen":"test","disabled":true,"script":{"exec":["x"]}},{"listen":"other","script":{"exec":["x"]}},{"listen":"test","script":{"src":"a.js"}}],
            "response":[{"name":"img","code":200,"header":[{"key":"Content-Type","value":"image/png"}],"body":""}]}]"#,
    )]);
    assert_eq!(
        codes(&import, "R"),
        [
            "script_disabled",
            "script_unsupported",
            "script_external",
            "query_without_name",
            "body_unsupported",
            "certificate",
            "request_setting",
            "request_setting",
            "request_setting",
            "example_binary",
        ]
    );
}

#[test]
fn every_request_of_a_fixture_is_imported() {
    fn names(item: &Value, out: &mut Vec<String>) {
        for item in item
            .get("item")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if item.get("request").is_some() {
                out.push(item.get("name").unwrap().to_display());
            }
            names(item, out);
        }
    }
    let mut expected = Vec::new();
    names(&json::parse(SHOP).unwrap(), &mut expected);
    let import = read(&[SHOP]);
    let actual: Vec<_> = import.bundle.collections[0]
        .endpoints
        .iter()
        .map(|e| e.name.clone())
        .collect();
    assert_eq!(actual, expected);
}

#[test]
fn v2_0_stores_auth_and_urls_differently() {
    let import = read(&[r#"{
        "info": {"name": "Old", "schema": "https://schema.getpostman.com/json/collection/v2.0.0/collection.json"},
        "item": [
            {"name": "A", "request": {"auth": {"type": "basic", "basic": {"username": "u", "password": "p"}},
             "method": "GET", "header": [{"key": "A", "value": "1"}], "url": "https://x.test/:id?a=1&b=%2F"}},
            {"name": "B", "request": "https://y.test"},
            {"name": "C", "request": {"url": "https://z.test", "auth": {"type": "bearer", "bearer": {"token": "{{t}}"}}, "body": {"mode": "urlencoded", "urlencoded": "a=1&b=2"}}}
        ]}"#]);
    assert_eq!(import.files[0].format, Some("Postman v2.0"));
    let a = request(&import, "A");
    assert_eq!(
        a.auth,
        Auth::Basic {
            username: "u".into(),
            password: "p".into()
        }
    );
    assert_eq!(rows(&a.query), [("a", "1", "", true), ("b", "/", "", true)]);
    assert_eq!(rows(&a.path_variables), [("id", "", "", true)]);
    assert_eq!(request(&import, "B").url, "https://y.test");
    assert_eq!(request(&import, "C").body, "a=1&b=2");
    assert_eq!(
        request(&import, "C").auth,
        Auth::Bearer {
            token: "{{t}}".into()
        }
    );
}

#[test]
fn collection_variables_join_the_imported_environment() {
    let import = read(&[SHOP, STAGING]);
    assert_eq!(import.bundle.environments.len(), 1);
    let staging = |key: &str| value(&import, "staging", key);
    // The environment wins over the collection, which wins over its folders.
    assert_eq!(staging("host").as_deref(), Some("staging.example.test"));
    assert_eq!(staging("base-url").as_deref(), Some("https://{{host}}/v1"));
    assert_eq!(staging("page.size").as_deref(), Some("20"));
    assert_eq!(staging("region").as_deref(), Some("eu"));
    assert_eq!(staging("user").as_deref(), Some("second"));
    assert_eq!(staging("off"), None);
    let token = import.bundle.environments[0]
        .variables
        .iter()
        .find(|v| v.key == "access-token")
        .unwrap();
    assert!(token.is_sensitive);
    assert_eq!(
        codes(&import, "staging"),
        ["variable_repeated", "variable_disabled", "variable_name"]
    );
    assert!(codes(&import, "Shop API").contains(&"variable_unmarked_secret"));
}

#[test]
fn a_collection_alone_gets_an_environment() {
    let import = read(&[SHOP]);
    assert_eq!(import.bundle.environments[0].name, "Shop API variables");
    assert_eq!(
        value(&import, "Shop API variables", "host").as_deref(),
        Some("shop.example.test")
    );
    let nothing = read(&[&collection_of("[]")]);
    assert!(nothing.bundle.environments.is_empty());
}

#[test]
fn collections_with_different_values_are_reported() {
    let with = |name: &str, value: &str| {
        format!(
            r#"{{"info":{{"name":"{name}"}},"item":[],"variable":[{{"key":"url","value":"{value}"}},{{"key":"mine","value":"1"}}]}}"#
        )
    };
    let import = read(&[&with("One", "a"), &with("Two", "b"), STAGING]);
    assert_eq!(value(&import, "staging", "url").as_deref(), Some("a"));
    assert!(!codes(&import, "One").contains(&"collection_variable_conflict"));
    let two = warnings(&import, "Two");
    let conflict = two
        .iter()
        .find(|w| w.1 == "collection_variable_conflict")
        .unwrap();
    assert!(conflict.2.contains("url") && !conflict.2.contains("mine"));

    let import = read(&[&with("One", "a"), &with("Two", "b")]);
    assert_eq!(value(&import, "One variables", "url").as_deref(), Some("a"));
    assert_eq!(value(&import, "Two variables", "url").as_deref(), Some("b"));
}

#[test]
fn globals_come_last() {
    let globals = r#"{"name":"My Globals","_postman_variable_scope":"globals","values":[{"key":"host","value":"g"},{"key":"g","value":"1"}]}"#;
    let import = read(&[globals, STAGING]);
    assert_eq!(import.files[0].format, Some("Postman globals"));
    assert_eq!(
        value(&import, "staging", "host").as_deref(),
        Some("staging.example.test")
    );
    assert_eq!(value(&import, "staging", "g").as_deref(), Some("1"));
    let alone = read(&[globals]);
    assert_eq!(value(&alone, "Globals", "host").as_deref(), Some("g"));
}

#[test]
fn warns_about_variables_that_will_not_resolve() {
    let import = read(&[SHOP, STAGING]);
    let json = warnings(&import, "Json");
    assert_eq!(json.len(), 1);
    assert!(json[0].2.contains("{{$randomFirstName}}"));
    let shop = warnings(&import, "Shop API");
    let missing = shop
        .iter()
        .find(|w| w.1 == "variables_undefined")
        .unwrap()
        .2;
    // `count` is set by a script; the others have values.
    assert!(missing.contains("order-key"));
    for name in ["count", "host", "access-token", "base-url"] {
        assert!(!missing.contains(name), "{missing}");
    }
}

#[test]
fn names_that_do_not_fit_are_changed() {
    let long = "n".repeat(300);
    let import = read(&[&collection_of(&format!(
        r#"[{{"name":"{long}","item":[{{"name":"  ","request":{{"url":"x.test"}}}}]}},{{"item":[]}}]"#
    ))]);
    let collection = &import.bundle.collections[0];
    assert_eq!(collection.folders[0].name.len(), 255);
    assert_eq!(collection.folders[1].name, "Untitled folder");
    assert_eq!(collection.endpoints[0].name, "Untitled request");
    assert_eq!(import.warnings[0].code, "name_shortened");
}

#[test]
fn deep_folders_are_flattened_with_a_warning() {
    let mut item = r#"{"name":"R","request":{"url":"https://x.test"}}"#.to_owned();
    for depth in (1..=25).rev() {
        item = format!(r#"{{"name":"F{depth}","item":[{item}]}}"#);
    }
    let import = read(&[&collection_of(&format!("[{item}]"))]);
    let collection = &import.bundle.collections[0];
    assert_eq!(collection.folders.len(), 20);
    assert_eq!(collection.endpoints[0].folder, Some(19));
    assert_eq!(
        import
            .warnings
            .iter()
            .filter(|w| w.code == "folder_too_deep")
            .count(),
        5
    );
}

#[test]
fn files_that_cannot_be_read_say_why_and_do_not_stop_the_others() {
    let cases = [
        ("", "empty"),
        ("{\"info\":", "not valid JSON"),
        ("hello", "not JSON"),
        ("[]", "Unknown file"),
        ("{}", "Unknown file"),
        (r#"{"requests":[],"order":[]}"#, "v1 collection"),
        (r#"{"collections":[],"environments":[]}"#, "backup"),
        (r#"{"openapi":"3.0.0"}"#, "Generate Swagger"),
        ("swagger: '2.0'", "Generate Swagger"),
        ("$kind: collection\nname: x", "v2.1 JSON"),
        (
            r#"{"info":{"schema":"https://schema.postman.com/json/collection/v3.0.0/"},"item":[]}"#,
            "version is not supported",
        ),
    ];
    for (text, expected) in cases {
        let import = read(&[text, STAGING]);
        let error = import.files[0].error.clone().unwrap_or_default();
        assert!(error.contains(expected), "{text}: {error}");
        assert_eq!(import.files[1].error, None);
        assert_eq!(import.bundle.environments.len(), 1);
        assert!(import.bundle.collections.is_empty());
    }
    // A byte order mark, and the wrapper of the Postman API.
    let wrapped = format!("\u{feff}{{\"collection\":{SHOP}}}");
    assert_eq!(read(&[&wrapped]).files[0].requests, 17);
}

/// Every value of the fixtures replaced by every kind of value, and every truncation.
#[test]
fn damaged_files_never_panic() {
    fn mutate(value: &Value, at: &mut usize, with: &Value) -> Value {
        if *at == 0 {
            *at = usize::MAX;
            return with.clone();
        }
        *at = at.wrapping_sub(usize::from(*at != usize::MAX));
        match value {
            Value::Array(items) => {
                Value::Array(items.iter().map(|v| mutate(v, at, with)).collect())
            }
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(k, v)| (k.clone(), mutate(v, at, with)))
                    .collect(),
            ),
            other => other.clone(),
        }
    }
    let replacements = [
        Value::Null,
        Value::Bool(true),
        Value::Number(-1.5),
        Value::from("x"),
        Value::Array(vec![Value::Null, Value::from("y"), Value::Array(vec![])]),
        json::parse(r#"{"key":{},"item":[{}],"raw":5}"#).unwrap(),
    ];
    for fixture in [SHOP, STAGING] {
        let doc = json::parse(fixture).unwrap();
        for with in &replacements {
            for position in 0.. {
                let mut at = position;
                let damaged = mutate(&doc, &mut at, with);
                if at != usize::MAX {
                    break;
                }
                let _ = read(&[&json::stringify(&damaged)]);
            }
        }
        for end in (0..fixture.len())
            .step_by(97)
            .filter(|&i| fixture.is_char_boundary(i))
        {
            let _ = read(&[&fixture[..end]]);
        }
    }
    let nested = format!(
        "{}{}",
        r#"{"info":{},"item":["#.repeat(5000),
        "]}".repeat(5000)
    );
    assert!(read(&[&nested]).files[0].error.is_some());
}

#[test]
fn five_thousand_requests() {
    let items: Vec<String> = (0..5000)
        .map(|i| format!(r#"{{"name":"R{i}","event":[{{"listen":"test","script":{{"exec":["pm.test('ok', () => pm.expect(pm.response.code).to.equal(200));"]}}}}],"request":{{"method":"POST","header":[{{"key":"A","value":"{{{{x}}}}"}}],"url":{{"raw":"https://x.test/{i}?a=1"}},"body":{{"mode":"raw","raw":"{{}}","options":{{"raw":{{"language":"json"}}}}}}}}}}"#))
        .collect();
    let import = read(&[&collection_of(&format!("[{}]", items.join(",")))]);
    assert_eq!(import.files[0].requests, 5000);
}

mod script_checker {
    use super::super::scripts::{check, without_text};

    fn found(code: &str) -> Vec<(String, Vec<usize>)> {
        check(code).into_iter().map(|i| (i.what, i.lines)).collect()
    }

    fn names(code: &str) -> Vec<String> {
        check(code).into_iter().map(|i| i.what).collect()
    }

    #[test]
    fn flags_every_documented_gap() {
        let cases = [
            ("pm.sendRequest('x')", "pm.sendRequest"),
            ("await pm . sendRequest({})", "pm.sendRequest"),
            ("pm.cookies.get('a')", "pm.cookies"),
            ("pm.iterationData.get('a')", "pm.iterationData"),
            ("pm.info.requestName", "pm.info"),
            ("pm.visualizer.set('x')", "pm.visualizer"),
            (
                "pm.execution.setNextRequest('x')",
                "pm.execution.setNextRequest",
            ),
            ("postman.setNextRequest(null)", "postman.setNextRequest"),
            ("postman.setEnvironmentVariable('a', 1)", "postman"),
            ("const m = require('crypto-js')", "require"),
            ("pm.environment.unset('a')", "pm.environment.unset"),
            (
                "pm.collectionVariables.clear()",
                "pm.collectionVariables.clear",
            ),
            ("pm.globals.set('a', 1)", "pm.globals"),
            ("pm.response.to.be.ok", "pm.response.to….be.ok"),
            (
                "pm.response.to.have.header('a')",
                "pm.response.to….have.header",
            ),
            (
                "pm.response.to.not.have.jsonBody('a')",
                "pm.response.to….not.have.jsonBody",
            ),
            ("pm.expect(a).to.exist", "the assertion .exist"),
            (
                "pm.expect(f(a, [1])).to.be.an('array').that.is.not.empty",
                "the assertion .empty",
            ),
            (
                "pm.expect(a).to\n  .have.lengthOf(3)",
                "the assertion .lengthOf",
            ),
            ("tests['x'] = true", "tests"),
            ("JSON.parse(responseBody)", "responseBody"),
            ("responseCode.code === 200", "responseCode"),
            ("CryptoJS.SHA256('x')", "CryptoJS"),
            ("_.get(a, 'b')", "_"),
            ("pm.brandNew()", "pm.brandNew"),
            ("pm.request.headers.each(h => h)", "pm.request.headers.each"),
        ];
        for (code, expected) in cases {
            assert_eq!(names(code), [expected], "{code}");
        }
    }

    #[test]
    fn leaves_supported_code_alone() {
        for code in [
            "pm.environment.set('a', pm.variables.get('b'))",
            "pm.collectionVariables.has('a'); pm.environment.toObject(); pm.variables.replaceIn('{{a}}')",
            "pm.response.to.have.status(200); pm.response.to.not.be.status('OK')",
            "pm.expect(a).to.be.an('array').and.not.include(3)",
            "pm.expect(a).to.deep.equal({ b: 1 }); pm.expect(a).to.be.true; pm.expect(a).to.eq(1)",
            "pm.request.url.query.each(p => p); pm.request.headers.upsert({ key: 'a', value: 'b' })",
            "pm.response.headers.get('X')",
            "const tests = {}; tests['x'] = 1; let responseBody = '';",
            "const require = 1; data.tests.x; x.responseBody; ({ responseBody: 1 })",
            "// pm.sendRequest('x')\n/* pm.cookies\n pm.info */ 'pm.vault' + \"pm.info\" + `pm.globals`",
            "const re = /pm.sendRequest['\"]/g; const half = a / 2 / pm.response.code;",
            "'it\\'s pm.info'",
        ] {
            assert_eq!(names(code), [] as [String; 0], "{code}");
        }
    }

    #[test]
    fn counts_lines_past_text_and_comments() {
        let code = "/* a\n b */\nconst s = `x\ny ${pm.info.iteration} pm.cookies`;\npm.info.x; pm.info.y;\n\npm.info.z;\npm.cookies.get(\"é\");";
        assert_eq!(
            found(code),
            [
                ("pm.info".to_owned(), vec![4, 5, 7]),
                ("pm.cookies".to_owned(), vec![8])
            ]
        );
        let many = "pm.info;\n".repeat(9);
        assert_eq!(
            check(&many)[0].describe(),
            "Lines 1, 2, 3, 4, 5, …: pm.info is not available."
        );
    }

    #[test]
    fn blanking_keeps_offsets_and_lines() {
        for code in [
            "a 'é\\'' b /* ü */ c `t ${ {a: `n`} } é` /r[/]e/ d",
            "'unterminated\nnext",
            "`open ${ a",
            "/* open",
            "/ab",
            "x = \"\\",
        ] {
            let bare = without_text(code);
            assert_eq!(bare.len(), code.len(), "{code}");
            assert_eq!(bare.matches('\n').count(), code.matches('\n').count());
        }
        assert!(without_text("`${pm.info}`").contains("pm.info"));
    }
}

mod secret_names {
    use super::super::secrets::{is_template_only, looks_secret};

    #[test]
    fn values_that_reveal_nothing_are_not_secrets() {
        assert!(looks_secret("api_key", "abc"));
        for (name, value) in [
            ("api_key", ""),
            ("api_key", " {{k}} "),
            ("token_url", "https://x.test/token"),
            ("session_timeout", "30"),
            ("use_auth", "true"),
            ("host", "abc"),
        ] {
            assert!(!looks_secret(name, value), "{name}={value}");
        }
        assert!(is_template_only("{{a}} {{b}}"));
        assert!(!is_template_only("x{{a}}"));
        assert!(!is_template_only("{{a}}x"));
        assert!(!is_template_only("{{a}}x{{b}}"));
        assert!(!is_template_only(""));
    }
}
