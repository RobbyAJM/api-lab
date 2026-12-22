//! Tests of the writers and of the API Lab reader.

use super::export::{self, Exported, FileFormat, Options};
use super::model::{Bundle, Collection, Environment, Severity};
use super::request::Request;
use super::saved::{SavedCollection, SavedEnvironment};
use super::{read_files, Import, SourceFile};
use crate::js::json::{self, Value};

const SHOP: &str = include_str!("fixtures/shop.postman_collection.json");
const SCHEMA: &str = include_str!("fixtures/postman-v2.1.0.schema.json");

/// In every place meant for a secret of [`FULL`].
const MARK: &str = "planted-marker";

/// All three protocols, with every kind of secret, as the server returns it.
const FULL: &str = r#"{
  "id": "db-collection", "workspace_id": "db-workspace", "name": "Orders / API",
  "settings": {
    "auth": { "auth_type": "bearer", "token": "planted-marker", "password": "planted-marker" },
    "headers": [
      { "key": "X-Api-Key", "value": "planted-marker", "enabled": true },
      { "key": "X-Trace", "value": "on", "enabled": true, "description": "trace" },
      { "key": "X-Off", "value": "off", "enabled": false }
    ],
    "timeout_ms": 5000,
    "description": "All orders",
    "scripts": { "pre_request": { "code": "a();\nb();", "priority": 5 }, "before_response": { "code": "c();", "priority": 0 } },
    "swagger_sources": { "f-spec": { "base_url": "https://u:planted-marker@spec.test", "swagger_path": "/v3.json?token=planted-marker", "spec_auth": { "auth_type": "basic", "username": "u", "password": "planted-marker" } } },
    "grpc_sources": { "f-grpc": { "server_address": "grpc.test:443", "use_tls": true, "spec_auth": { "auth_type": "custom", "header_name": "X-Key", "header_value": "planted-marker" } } }
  },
  "folders": [
    { "id": "f-spec", "name": "Spec", "sort_order": 0, "settings": {} },
    { "id": "f-in", "parent_folder_id": "f-spec", "name": "Inner", "sort_order": 0, "settings": { "headers": [{ "key": "X-Inner", "value": "1", "enabled": true }], "auth": { "auth_type": "none" } } },
    { "id": "f-grpc", "name": "Rpc", "sort_order": 1, "settings": null }
  ],
  "endpoints": [
    { "id": "e1", "collection_id": "db-collection", "folder_id": "f-in", "name": "List", "protocol": "http", "sort_order": 0,
      "effective_url": "https://u:planted-marker@spec.test/orders/:id?api_key=planted-marker&q=a%20b",
      "config": {
        "method": "GET", "url": "http://old.test/orders/:id?api_key=planted-marker&q=a%20b", "swagger_path": "/orders/{id}",
        "query_params": [["api_key", "planted-marker", "", true], ["q", "a b", "text", true], ["token", "planted-marker", "", false]],
        "path_variables": [["id", "42", "the id", true], ["session", "planted-marker", "", true]],
        "headers": { "Authorization": "Bearer planted-marker", "x-inner": "own" },
        "headers_list": [["Authorization", "Bearer planted-marker", "", true], ["x-inner", "own", "", true], ["Cookie", "a=planted-marker", "", false]],
        "body_type": "json", "body": "",
        "auth": { "auth_type": "basic", "username": "me", "password": "planted-marker", "token": "planted-marker" },
        "made_up_key": { "kept": [1, 2.5, null, true] },
        "script_priorities": { "post_response": -3 },
        "before_response_script": "late();",
        "post_response_script": "pm.test('ok', () => {});" },
      "saved_response": { "status_code": 201, "response_headers": { "Content-Type": "application/json", "Set-Cookie": "a=1\nb=2" }, "response_body": "{}", "response_time_ms": 12 } },
    { "id": "e2", "folder_id": null, "name": "Create", "protocol": "http", "sort_order": 0,
      "config": { "method": "POST", "url": "{{base}}/orders", "body_type": "json", "body": "{\n  \"id\": {{id}}\n}", "headers": {}, "auth": { "auth_type": "inherit" } } },
    { "id": "e3", "folder_id": "f-grpc", "name": "Call", "protocol": "grpc", "sort_order": 0,
      "config": { "server_address": "grpc.test:443", "service": "a.B", "method": "C", "use_tls": true, "stream_type": "unary",
        "metadata": { "authorization": "planted-marker" }, "metadata_list": [["authorization", "planted-marker", "", true]],
        "auth": { "auth_type": "bearer", "token": "planted-marker" }, "payload": { "id": 1 } } },
    { "id": "e4", "folder_id": null, "name": "Session", "protocol": "fix", "sort_order": 1,
      "config": { "host": "fix.test", "port": 9000, "username": "u", "password": "planted-marker", "message_draft": "35=D" } }
  ]
}"#;

fn saved(text: &str) -> SavedCollection {
    json::from_str(text).unwrap()
}

fn options(format: FileFormat, include_secrets: bool) -> Options {
    Options {
        format,
        include_secrets,
        folder_id: None,
        app_version: "0.1.0".into(),
    }
}

fn export_full(format: FileFormat, include_secrets: bool) -> Exported {
    export::collection(saved(FULL), &options(format, include_secrets))
}

fn read(text: &str) -> Import {
    let import = read_files(&[SourceFile {
        name: "file.json".into(),
        text: text.to_owned(),
    }]);
    assert_eq!(import.files[0].error, None, "{text}");
    import
}

fn error(text: &str) -> String {
    read_files(&[SourceFile {
        name: "file.json".into(),
        text: text.to_owned(),
    }])
    .files[0]
        .error
        .clone()
        .expect("an error")
}

fn codes(exported: &Exported, name: &str) -> Vec<(Severity, &'static str)> {
    exported
        .warnings
        .iter()
        .filter(|w| w.path.last().is_some_and(|last| last == name))
        .map(|w| (w.severity, w.code))
        .collect()
}

/// The item with this name in a Postman file.
fn item(doc: &Value, name: &str) -> Value {
    fn find(items: &Value, name: &str) -> Option<Value> {
        items.as_array()?.iter().find_map(|item| {
            if item.get("name").and_then(Value::as_str) == Some(name) {
                return Some(item.clone());
            }
            find(item.get("item")?, name)
        })
    }
    find(doc.get("item").unwrap(), name).unwrap_or_else(|| panic!("no item {name}"))
}

fn at<'a>(value: &'a Value, path: &str) -> &'a Value {
    path.split('.').fold(value, |value, key| {
        match key.parse::<usize>() {
            Ok(index) => value.as_array().and_then(|a| a.get(index)),
            Err(_) => value.get(key),
        }
        .unwrap_or_else(|| panic!("no {key} of {path} in {value:?}"))
    })
}

fn text(value: &Value, path: &str) -> String {
    json::stringify(at(value, path))
}

/// Exports a bundle's collection as if it had been saved.
fn as_saved(collection: &Collection) -> SavedCollection {
    use super::saved::{SavedEndpoint, SavedFolder, SavedResponse};
    let id = |key: u32| format!("folder-{key}");
    SavedCollection {
        name: collection.name.clone(),
        settings: Some(collection.settings.clone()),
        folders: collection
            .folders
            .iter()
            .map(|f| SavedFolder {
                id: id(f.key),
                parent_folder_id: f.parent.map(id),
                name: f.name.clone(),
                grpc_url: f.grpc_url.clone(),
                swagger_url: f.swagger_url.clone(),
                settings: Some(f.settings.clone()),
                sort_order: f.sort_order,
            })
            .collect(),
        endpoints: collection
            .endpoints
            .iter()
            .map(|e| SavedEndpoint {
                folder_id: e.folder.map(id),
                name: e.name.clone(),
                protocol: e.protocol,
                config: Some(e.config.clone()),
                sort_order: e.sort_order,
                effective_url: None,
                saved_response: e.example.clone().map(|x| SavedResponse {
                    status_code: x.status_code,
                    response_headers: x.headers,
                    response_body: x.body,
                    response_time_ms: x.response_time_ms,
                }),
            })
            .collect(),
    }
}

#[test]
fn an_api_lab_file_reads_back_the_same() {
    let exported = export_full(FileFormat::ApiLab, true);
    assert_eq!(exported.file_name, "Orders _ API.api-lab.json");
    assert_eq!(exported.requests, 4);
    let import = read(&exported.text);
    assert_eq!(import.files[0].format, Some("API Lab"));
    let (expected, _) = saved(FULL).into_collection(None);
    assert_eq!(import.bundle.collections.len(), 1);
    assert_eq!(import.bundle.collections[0], expected);

    // And once more, byte for byte.
    let again = export::collection(
        as_saved(&import.bundle.collections[0]),
        &options(FileFormat::ApiLab, true),
    );
    assert_eq!(again.text, exported.text);

    // Every config is what the server had, unknown keys included.
    let original = json::parse(FULL).unwrap();
    for (i, endpoint) in expected.endpoints.iter().enumerate() {
        assert_eq!(
            Value::Object(endpoint.config.clone()),
            *at(&original, &format!("endpoints.{i}.config"))
        );
    }
}

#[test]
fn an_api_lab_file_has_no_database_ids_and_is_easy_to_compare() {
    let text = export_full(FileFormat::ApiLab, true).text;
    for id in ["db-", "f-spec", "f-grpc", "f-in", "\"e1\""] {
        assert!(!text.contains(id), "{id}");
    }
    assert!(text.starts_with("{\n  \"format\": \"api-lab.collection\",\n  \"format_version\": 1,\n  \"exported_with\": \"0.1.0\",\n  \"bundle\": {\n"), "{}", &text[..200]);
    assert!(text.ends_with("}\n"));

    let doc = json::parse(&text).unwrap();
    let folder = |i: usize| text_of(&doc, &format!("bundle.collections.0.folders.{i}"));
    assert_eq!(
        folder(0),
        r#"{"key":0,"parent":null,"name":"Spec","settings":{"swagger_base_url":"https://u:planted-marker@spec.test","swagger_path":"/v3.json?token=planted-marker","spec_auth":{"auth_type":"basic","username":"u","password":"planted-marker"}},"sort_order":0}"#
    );
    assert_eq!(
        folder(2),
        r#"{"key":2,"parent":null,"name":"Rpc","grpc_url":"grpc.test:443","settings":{"grpc_use_tls":true,"spec_auth":{"auth_type":"custom","header_name":"X-Key","header_value":"planted-marker"}},"sort_order":1}"#
    );
}

fn text_of(doc: &Value, path: &str) -> String {
    text(doc, path)
}

#[test]
fn no_secret_is_written_by_default() {
    for format in [FileFormat::ApiLab, FileFormat::Postman] {
        let shared = export_full(format, true);
        assert!(shared.text.contains(MARK));
        assert!(!shared.warnings.iter().any(|w| w.code == "secrets_blank"));

        let exported = export_full(format, false);
        assert!(!exported.text.contains(MARK), "{}", exported.text);
        assert!(!json::stringify(
            &json::parse(&serde_json::to_string(&exported.warnings).unwrap()).unwrap()
        )
        .contains(MARK));
        assert_eq!(
            codes(&exported, "List")
                .iter()
                .filter(|(_, code)| *code == "secrets_blank")
                .count(),
            1
        );
    }
    let blank = export_full(FileFormat::ApiLab, false);
    let detail = &blank
        .warnings
        .iter()
        .find(|w| w.path.last().unwrap() == "List")
        .unwrap()
        .detail;
    assert_eq!(
        detail,
        "Left blank: Authorization, Cookie, api_key, password, session, token."
    );
    // What is not a secret stays, and so do the places of those that were.
    let request =
        Request::from_config(&read(&blank.text).bundle.collections[0].endpoints[0].config);
    assert_eq!(request.query.len(), 3);
    assert_eq!(request.query[1].value, "a b");
    assert_eq!(request.path_variables[0].value, "42");
    assert_eq!(request.header("authorization").unwrap().value, "");
}

#[test]
fn templates_are_not_secrets() {
    let collection = r#"{ "name": "C", "settings": { "auth": { "auth_type": "bearer", "token": "{{TOKEN}}" } },
      "endpoints": [{ "name": "R", "protocol": "http", "config": { "url": "https://x.test?key={{KEY}}", "headers_list": [["Authorization", "Bearer {{TOKEN}}", "", true]] } }] }"#;
    let exported = export::collection(saved(collection), &options(FileFormat::ApiLab, false));
    assert_eq!(exported.warnings, []);
    for kept in [r#""token": "{{TOKEN}}""#, "key={{KEY}}", "Bearer {{TOKEN}}"] {
        assert!(exported.text.contains(kept), "{kept}");
    }
}

#[test]
fn environments_never_have_local_values() {
    let environment = |format, include_secrets| {
        let saved: SavedEnvironment = json::from_str(
            r#"{ "name": "staging", "variables": [
              { "key": "host", "value": "x.test", "is_sensitive": false, "local_value": "local-marker", "has_local": true },
              { "key": "PIN", "value": "planted-marker", "is_sensitive": true, "local_value": "local-marker", "has_local": true },
              { "key": "client_secret", "value": "planted-marker", "is_sensitive": false },
              { "key": "note", "value": "ghp_0123456789abcdefghij", "is_sensitive": false }
            ] }"#,
        )
        .unwrap();
        export::environment(saved, &options(format, include_secrets))
    };
    for format in [FileFormat::ApiLab, FileFormat::Postman] {
        let blank = environment(format, false);
        assert!(!blank.text.contains(MARK));
        assert!(!blank.text.contains("local-marker"));
        assert_eq!(
            codes(&blank, "staging"),
            [
                (Severity::Info, "local_values"),
                (Severity::Info, "secrets_blank"),
                (Severity::Manual, "value_secret"),
            ]
        );
        assert_eq!(blank.variables, 4);

        let full = environment(format, true);
        assert_eq!(full.text.matches(MARK).count(), 2);
        assert!(!full.text.contains("local-marker"));
    }
    assert_eq!(
        environment(FileFormat::Postman, false).file_name,
        "staging.postman_environment.json"
    );

    let import = read(&environment(FileFormat::ApiLab, false).text);
    let Environment { name, variables } = &import.bundle.environments[0];
    assert_eq!(name, "staging");
    assert_eq!(variables[0].value.as_deref(), Some("x.test"));
    assert_eq!(variables[1].value, None);
    assert!(variables[1].is_sensitive);
    assert_eq!(import.warnings[0].code, "value_left_out");
    assert!(import.warnings[0].detail.contains("PIN, client_secret"));

    let import = read(&environment(FileFormat::Postman, true).text);
    assert_eq!(import.files[0].format, Some("Postman environment"));
    assert_eq!(
        import.bundle.environments[0].variables[1].value.as_deref(),
        Some(MARK)
    );
    assert!(import.bundle.environments[0].variables[1].is_sensitive);
}

#[test]
fn blank_authorization_is_reported_when_it_comes_back() {
    let import = read(&export_full(FileFormat::ApiLab, false).text);
    let missing: Vec<_> = import
        .warnings
        .iter()
        .filter(|w| w.code == "auth_left_out")
        .map(|w| (w.path.join("/"), w.place.endpoint))
        .collect();
    assert_eq!(
        missing,
        [
            ("Orders / API".to_owned(), None),
            ("Orders / API/Spec/Inner/List".to_owned(), Some(0)),
            ("Orders / API/Rpc/Call".to_owned(), Some(2)),
        ]
    );
}

#[test]
fn a_folder_keeps_what_its_requests_inherit() {
    let mut options = options(FileFormat::ApiLab, true);
    options.folder_id = Some("f-in".into());
    let exported = export::collection(saved(FULL), &options);
    assert_eq!(exported.file_name, "Orders _ API - Inner.api-lab.json");
    let Bundle { collections, .. } = read(&exported.text).bundle;
    let names: Vec<&str> = collections[0]
        .folders
        .iter()
        .map(|f| f.name.as_str())
        .collect();
    assert_eq!(names, ["Spec", "Inner"]);
    assert_eq!(collections[0].folders[1].parent, Some(0));
    assert_eq!(collections[0].endpoints.len(), 1);
    assert!(collections[0].settings.contains_key("auth"));

    options.folder_id = Some("f-spec".into());
    let exported = export::collection(saved(FULL), &options);
    assert_eq!(exported.requests, 1);
}

#[test]
fn files_that_do_not_fit_together_are_refused() {
    let file = |version: &str, content: &str| {
        format!(
            r#"{{"format":"api-lab.collection","format_version":{version},"bundle":{content}}}"#
        )
    };
    assert_eq!(
        error(&file("2", "{}")),
        "A newer version of API Lab wrote this file. Update API Lab."
    );
    assert!(error(&file("null", "{}")).contains("version"));
    assert!(error(r#"{"format":"api-lab.collection","format_version":1}"#).contains("damaged"));
    assert!(error(&file("1", r#"{"collections":[{"name":1}]}"#)).contains("damaged"));
    let folders = |folders: &str, endpoints: &str| {
        error(&file(
            "1",
            &format!(
                r#"{{"collections":[{{"name":"C","folders":{folders},"endpoints":{endpoints}}}]}}"#
            ),
        ))
    };
    assert!(folders(
        r#"[{"key":0,"parent":1,"name":"A"},{"key":1,"parent":0,"name":"B"}]"#,
        "[]"
    )
    .contains("inside itself"));
    assert!(folders(r#"[{"key":0,"name":"A"},{"key":0,"name":"B"}]"#, "[]").contains("twice"));
    assert!(folders(r#"[{"key":0,"parent":7,"name":"A"}]"#, "[]").contains("misses"));
    assert!(folders("[]", r#"[{"folder":3,"name":"R","protocol":"http"}]"#).contains("misses"));
}

// ------------------------------------------------------------------------------------ Postman

#[test]
fn postman_gets_urls_in_parts_and_the_base_of_a_swagger_folder() {
    let exported = export_full(FileFormat::Postman, false);
    let doc = json::parse(&exported.text).unwrap();
    let list = item(&doc, "List");
    assert_eq!(
        text(&list, "request.url"),
        r#"{"raw":"https://u:@spec.test/orders/:id?api_key=&q=a%20b","protocol":"https","host":["u:@spec","test"],"path":["orders",":id"],"query":[{"key":"api_key","value":""},{"key":"q","value":"a%20b","description":"text"},{"key":"token","value":"","disabled":true}],"variable":[{"key":"id","value":"42","description":"the id"}]}"#
    );
    assert_eq!(
        text(&item(&doc, "Create"), "request.url"),
        r#"{"raw":"{{base}}/orders","host":["{{base}}"],"path":["orders"]}"#
    );

    let url = |url: &str| {
        let collection = format!(
            r#"{{"name":"C","endpoints":[{{"name":"R","protocol":"http","config":{{"url":{}}}}}]}}"#,
            json::quote(url)
        );
        let exported = export::collection(saved(&collection), &options(FileFormat::Postman, true));
        text(
            &item(&json::parse(&exported.text).unwrap(), "R"),
            "request.url",
        )
    };
    assert_eq!(
        url("http://localhost:8080/a//b/#top"),
        r#"{"raw":"http://localhost:8080/a//b/#top","protocol":"http","host":["localhost"],"port":"8080","path":["a","","b",""],"hash":"top"}"#
    );
    assert_eq!(
        url("localhost:{{port}}/{id}"),
        r#"{"raw":"localhost:{{port}}/:id","host":["localhost:{{port}}"],"path":[":id"],"variable":[{"key":"id","value":""}]}"#
    );
    assert_eq!(url(""), r#"{"raw":""}"#);
}

#[test]
fn default_headers_are_copied_by_the_same_rules_as_when_sending() {
    let doc = json::parse(&export_full(FileFormat::Postman, true).text).unwrap();
    // The inner folder's list replaces the collection's; the request's own header wins.
    assert_eq!(
        text(&item(&doc, "List"), "request.header"),
        r#"[{"key":"Authorization","value":"Bearer planted-marker"},{"key":"x-inner","value":"own"},{"key":"Cookie","value":"a=planted-marker","disabled":true}]"#
    );
    assert_eq!(
        text(&item(&doc, "Create"), "request.header"),
        r#"[{"key":"X-Api-Key","value":"planted-marker"},{"key":"X-Trace","value":"on","description":"trace"}]"#
    );
}

#[test]
fn what_postman_cannot_hold_is_listed() {
    let exported = export_full(FileFormat::Postman, true);
    use Severity::{Info, Lost, Manual};
    assert_eq!(exported.requests, 2);
    assert_eq!(codes(&exported, "Call"), [(Lost, "protocol_unsupported")]);
    assert_eq!(
        codes(&exported, "Session"),
        [(Lost, "protocol_unsupported")]
    );
    assert_eq!(
        codes(&exported, "List"),
        [(Lost, "before_response"), (Manual, "script_priority")]
    );
    assert_eq!(
        codes(&exported, "Orders / API"),
        [
            (Info, "timeout"),
            (Manual, "script_priority"),
            (Lost, "before_response"),
            (Info, "headers_copied"),
        ]
    );
    assert_eq!(codes(&exported, "Rpc"), [(Info, "sync_source")]);
    assert!(!exported.text.contains("late();"));

    let doc = json::parse(&exported.text).unwrap();
    assert_eq!(
        text(&doc, "event"),
        r#"[{"listen":"prerequest","script":{"type":"text/javascript","exec":["a();","b();"]}}]"#
    );
    assert_eq!(
        text(&doc, "auth"),
        r#"{"type":"bearer","bearer":[{"key":"token","value":"planted-marker","type":"string"}]}"#
    );
    assert_eq!(text(&item(&doc, "Inner"), "auth"), r#"{"type":"noauth"}"#);
    // Requests above folders where the order is the same.
    assert_eq!(text(&doc, "item.0.name"), "\"Create\"");
    // An example keeps each cookie.
    assert_eq!(
        text(&item(&doc, "List"), "response.0.header"),
        r#"[{"key":"Content-Type","value":"application/json"},{"key":"Set-Cookie","value":"a=1"},{"key":"Set-Cookie","value":"b=2"}]"#
    );
}

#[test]
fn postman_gets_every_body_type() {
    let export = |config: &str| {
        let collection = format!(
            r#"{{"name":"C","endpoints":[{{"name":"R","protocol":"http","config":{{"url":"https://x.test",{config}}}}}]}}"#
        );
        let exported = export::collection(saved(&collection), &options(FileFormat::Postman, true));
        let item = item(&json::parse(&exported.text).unwrap(), "R");
        let codes: Vec<_> = exported.warnings.iter().map(|w| w.code).collect();
        (item, codes)
    };
    let (get, codes) = export(r#""method":"GET","body_type":"json","body":"{} // note""#);
    assert_eq!(
        text(&get, "request.body"),
        r#"{"mode":"raw","raw":"{} // note","options":{"raw":{"language":"json"}}}"#
    );
    assert_eq!(
        text(&get, "protocolProfileBehavior"),
        r#"{"disableBodyPruning":true}"#
    );
    assert_eq!(codes, ["json_comments"]);

    let (form, _) = export(r#""method":"POST","body_type":"form","body":"a=1&b=x%20y&c={{v}}""#);
    assert_eq!(
        text(&form, "request.body.urlencoded"),
        r#"[{"key":"a","value":"1","type":"text"},{"key":"b","value":"x y","type":"text"},{"key":"c","value":"{{v}}","type":"text"}]"#
    );
    let (whole, _) = export(r#""method":"POST","body_type":"form","body":"{{form}}""#);
    assert_eq!(text(&whole, "request.body.raw"), r#""{{form}}""#);
    assert_eq!(
        text(&whole, "request.header"),
        r#"[{"key":"Content-Type","value":"application/x-www-form-urlencoded"}]"#
    );

    let (upload, codes) = export(
        r#""method":"POST","body_type":"multipart","body":"[{\"name\":\"n\",\"value\":\"v\",\"enabled\":false},{\"name\":\"f\",\"filename\":\"a.png\",\"data\":\"QUJD\",\"content_type\":\"image/png\"}]""#,
    );
    assert_eq!(
        text(&upload, "request.body.formdata"),
        r#"[{"key":"n","value":"v","type":"text","disabled":true},{"key":"f","type":"file","src":"a.png","contentType":"image/png"}]"#
    );
    assert_eq!(codes, ["file_missing"]);

    let (binary, codes) = export(
        r#""method":"PUT","body_type":"binary","body":"{\"filename\":\"a.bin\",\"data\":\"QUJD\"}""#,
    );
    assert_eq!(
        text(&binary, "request.body"),
        r#"{"mode":"file","file":{"src":"a.bin"}}"#
    );
    assert_eq!(codes, ["file_missing"]);

    let (xml, _) = export(
        r#""method":"POST","body_type":"text","body":"<a/>","headers_list":[["A","1","",true],["Content-Type","application/xml","",true],["a","2","",true]]"#,
    );
    assert_eq!(text(&xml, "request.body.options.raw.language"), r#""xml""#);
    assert_eq!(
        text(&xml, "request.header.0"),
        r#"{"key":"A","value":"1","disabled":true}"#
    );
}

#[test]
fn a_postman_collection_survives_the_way_there_and_back() {
    let first = read(SHOP);
    let exported = export::collection(
        as_saved(&first.bundle.collections[0]),
        &options(FileFormat::Postman, true),
    );
    let second = read(&exported.text);
    let (a, b) = (&first.bundle.collections[0], &second.bundle.collections[0]);
    assert_eq!(a.settings, b.settings);
    assert_eq!(a.folders, b.folders);
    assert_eq!(a.endpoints.len(), b.endpoints.len());
    for (a, b) in a.endpoints.iter().zip(&b.endpoints) {
        assert_eq!((&a.name, a.folder), (&b.name, b.folder));
        let (mut before, mut after) = (
            Request::from_config(&a.config),
            Request::from_config(&b.config),
        );
        // Only the last of a repeated header is sent, so the others come back turned off.
        for request in [&mut before, &mut after] {
            request.headers.iter_mut().for_each(|h| h.enabled = true);
        }
        assert_eq!(before, after, "{}", a.name);
        assert_eq!(a.example, b.example, "{}", a.name);
    }
}

#[test]
fn postman_files_follow_the_published_schema() {
    let schema = json::parse(SCHEMA).unwrap();
    let shop = export::collection(
        as_saved(&read(SHOP).bundle.collections[0]),
        &options(FileFormat::Postman, true),
    );
    for text in [
        shop.text,
        export_full(FileFormat::Postman, true).text,
        export_full(FileFormat::Postman, false).text,
    ] {
        let doc = json::parse(&text).unwrap();
        assert_eq!(schema::check(&schema, &schema, &doc, "$"), Ok(()));
    }
    // The check does find mistakes.
    let wrong = json::parse(
        r#"{"info":{"name":"C","schema":"s"},"item":[{"request":{"url":{"port":80}}}]}"#,
    )
    .unwrap();
    assert!(schema::check(&schema, &schema, &wrong, "$").is_err());
}

/// The part of JSON Schema draft 4 that Postman's schema uses.
mod schema {
    use super::{json, Value};

    pub fn check(root: &Value, schema: &Value, value: &Value, at: &str) -> Result<(), String> {
        if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
            let name = reference.strip_prefix("#/definitions/").unwrap();
            let target = root.get("definitions").and_then(|d| d.get(name)).unwrap();
            return check(root, target, value, at);
        }
        if let Some(kind) = schema.get("type") {
            let kinds: Vec<&str> = match kind {
                Value::Array(kinds) => kinds.iter().filter_map(Value::as_str).collect(),
                kind => vec![kind.as_str().unwrap()],
            };
            if !kinds.iter().any(|kind| is(value, kind)) {
                return Err(format!("{at}: not {kinds:?}"));
            }
        }
        if let Some(Value::Array(allowed)) = schema.get("enum") {
            if !allowed.contains(value) {
                return Err(format!("{at}: {} is not allowed", json::stringify(value)));
            }
        }
        for (key, exactly_one) in [("oneOf", true), ("anyOf", false)] {
            if let Some(Value::Array(options)) = schema.get(key) {
                let results: Vec<_> = options
                    .iter()
                    .map(|option| check(root, option, value, at))
                    .collect();
                let matching = results.iter().filter(|r| r.is_ok()).count();
                if matching == 0 || (exactly_one && matching > 1) {
                    return Err(format!("{at}: {matching} of {key}: {results:?}"));
                }
            }
        }
        if let (Some(required), Value::Object(object)) = (schema.get("required"), value) {
            for key in required
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
            {
                if !object.contains_key(key) {
                    return Err(format!("{at}: {key} is missing"));
                }
            }
        }
        if let (Some(Value::Object(properties)), Value::Object(object)) =
            (schema.get("properties"), value)
        {
            for (key, value) in object.iter() {
                if let Some(schema) = properties.get(key) {
                    check(root, schema, value, &format!("{at}.{key}"))?;
                }
            }
        }
        if let (Some(items), Value::Array(values)) = (schema.get("items"), value) {
            for (i, value) in values.iter().enumerate() {
                check(root, items, value, &format!("{at}[{i}]"))?;
            }
        }
        Ok(())
    }

    fn is(value: &Value, kind: &str) -> bool {
        match (kind, value) {
            ("integer", Value::Number(n)) => n.fract() == 0.0,
            ("object", Value::Object(_))
            | ("array", Value::Array(_))
            | ("string", Value::String(_))
            | ("number", Value::Number(_))
            | ("boolean", Value::Bool(_))
            | ("null", Value::Null) => true,
            _ => false,
        }
    }
}

// -------------------------------------------------------------------------------------- hints

mod hints {
    use super::super::hints::{describe, in_code, in_fix, in_form, token_shape};
    use super::{export, options, saved, FileFormat};

    fn found(code: &str) -> Vec<(usize, String)> {
        in_code(code)
            .into_iter()
            .map(|h| (h.line, h.what))
            .collect()
    }

    #[test]
    fn finds_literals_with_a_telling_name() {
        for code in [
            r#"const token = "abc123";"#,
            r#"{ "token" : "abc123" }"#,
            r"pm.environment.set('token', 'abc123')",
            r"token: `abc123`",
            r#"{ "Authorization": "Bearer abc123" }"#,
        ] {
            assert_eq!(found(code).len(), 1, "{code}");
        }
        assert_eq!(
            found("a();\n\nx = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc'"),
            [(3, "a JSON Web Token".to_owned())]
        );
        assert_eq!(
            found("-----BEGIN RSA PRIVATE KEY-----\nx"),
            [(1, "a private key".to_owned())]
        );
    }

    #[test]
    fn leaves_ordinary_code_alone() {
        for code in [
            r#"pm.environment.set("token", data.token);"#,
            r#"pm.request.headers.upsert({ key: "X-Trace", value: "abcdef" });"#,
            r#"{ "password": "{{PASSWORD}}", "token": "string", "secret": "" }"#,
            r#"{ "author": "somebody", "is_private": "true" }"#,
            r#"pick(data, "token", "expires")"#,
            r#"const token = pm.environment.get("ACCESS");"#,
            r#"throw new Error("token: missing in the response");"#,
            r#""token": "unfinished"#,
        ] {
            let hints = found(code);
            if code.ends_with("unfinished") {
                assert_eq!(hints.len(), 1);
            } else {
                assert_eq!(hints, [], "{code}");
            }
        }
        assert_eq!(token_shape("a eyJ short"), None);
    }

    #[test]
    fn forms_and_fix_messages() {
        assert_eq!(in_form("user=a&password=hunter22&token={{T}}").len(), 1);
        assert_eq!(
            in_fix("35=A|553=me|554=hunter22|10=1")[0].what,
            "Password (554)"
        );
        assert_eq!(in_fix("35=A\u{1}554={{P}}\u{1}"), []);
        let many = in_code(&"token = 'abc123';\n".repeat(6));
        assert_eq!(
            describe(&many),
            "line 1: token; line 2: token; line 3: token; line 4: token and 2 more"
        );
    }

    #[test]
    fn an_export_names_the_script_or_body_but_not_the_value() {
        let collection = r#"{ "name": "C", "settings": { "scripts": { "post_response": { "code": "x();\napi_key = 'planted-marker'" } } },
          "endpoints": [
            { "name": "R", "protocol": "http", "config": { "url": "https://x.test", "body_type": "json", "body": "{\"client_secret\": \"planted-marker\"}", "headers_list": [["X-Other", "ghp_0123456789abcdefghijkl", "", true]] } },
            { "name": "F", "protocol": "http", "config": { "url": "https://x.test", "body_type": "multipart", "body": "[{\"name\":\"password\",\"value\":\"planted-marker\"}]" } }
          ] }"#;
        let exported = export::collection(saved(collection), &options(FileFormat::ApiLab, false));
        let details: Vec<&str> = exported
            .warnings
            .iter()
            .map(|w| w.detail.as_str())
            .collect();
        assert_eq!(
            details,
            [
                "The Post-response script may contain a credential (line 2: api_key). It is exported as it is.",
                "The body may contain a credential (line 1: client_secret). It is exported as it is.",
                "A value in headers looks like a GitHub token. It is exported as it is.",
                "The body may contain a credential (line 1: password). It is exported as it is.",
            ]
        );
        assert_eq!(
            export::collection(saved(collection), &options(FileFormat::ApiLab, true)).warnings,
            []
        );
    }
}

#[test]
fn a_collection_postman_can_hold_nothing_of_is_still_a_valid_file() {
    let collection =
        r#"{ "name": " ", "endpoints": [{ "name": "S", "protocol": "fix", "config": {} }] }"#;
    let exported = export::collection(saved(collection), &options(FileFormat::Postman, false));
    assert_eq!(exported.file_name, "collection.postman_collection.json");
    assert_eq!(exported.requests, 0);
    let import = read(&exported.text);
    assert_eq!(import.bundle.collections[0].endpoints.len(), 0);
}
