use super::model::Severity;
use super::request::{Auth, BodyType};
use super::tests::{codes, endpoint, read, request, rows, value, warnings};
use super::*;
use crate::js::json;

const V5: &str = include_str!("fixtures/shop.insomnia.yaml");
const V4: &str = include_str!("fixtures/shop.insomnia_v4.json");

fn names(import: &Import) -> Vec<String> {
    let collection = &import.bundle.collections[0];
    (0..collection.endpoints.len())
        .map(|i| collection.endpoint_path(i)[1..].join("/"))
        .collect()
}

#[test]
fn reads_the_tree_in_insomnias_order() {
    let import = read(&[V5]);
    assert_eq!(import.files[0].error, None);
    assert_eq!(import.files[0].format, Some("Insomnia v5"));
    assert_eq!(import.files[0].requests, 11);
    assert_eq!(
        names(&import),
        [
            "First/Path",
            "First/Own auth",
            "First/Call",
            "Second",
            "Bodies/Form",
            "Bodies/Form again",
            "Bodies/Multipart",
            "Bodies/Binary",
            "Bodies/GraphQL",
            "Bodies/Xml",
            "Bodies/Raw"
        ]
    );
    let collection = &import.bundle.collections[0];
    assert_eq!(collection.name, "Shop API");
    assert_eq!(
        json::stringify(&Value::Object(collection.settings.clone())),
        r#"{"description":"Orders and stock"}"#
    );
    assert_eq!(codes(&import, "Socket"), ["protocol_unsupported"]);
    assert_eq!(codes(&import, "Events"), ["protocol_unsupported"]);
    assert_eq!(
        codes(&import, "Shop API"),
        ["cookies", "unit_tests", "api_spec", "variables_environment"]
    );
}

#[test]
fn reads_a_request() {
    let import = read(&[V5]);
    let second = request(&import, "Second");
    assert_eq!(second.method, "POST");
    assert_eq!(second.url, "{{base-url}}/second");
    assert_eq!(
        rows(&second.query),
        [
            ("from", "url", "", true),
            ("x", "a b", "", true),
            ("q", "{{auth.user}}", "Who", true),
            ("off", "1", "", false)
        ]
    );
    assert_eq!(second.headers[1].value, "{% uuid 'v4' %}");
    assert_eq!(second.body_type, BodyType::Json);
    assert_eq!(
        second.body,
        "{\n  \"id\": \"{{id}}\", \"n\": {{ _.count | default(1) }}\n}"
    );
    assert_eq!(
        second.auth,
        Auth::Bearer {
            token: "{{token}}".to_owned()
        }
    );
    assert_eq!(
        second.scripts.pre_request,
        "// insomnia.environment is not code here\npm.environment.set(\"id\", \"insomnia.x\");\npm.baseEnvironment.set(\"a\", 1);"
    );
    assert_eq!(
        second.scripts.post_response,
        "pm.test(\"ok\", () => pm.expect(pm.response.code).to.equal(200));"
    );
    let example = endpoint(&import, "Second").example.as_ref().unwrap();
    assert_eq!(example.status_code, 201);
    assert_eq!(example.body, r#"{"raw":"{{ _.kept }}"}"#);

    let warnings = warnings(&import, "Second");
    let details: Vec<&str> = warnings.iter().map(|w| w.2).collect();
    assert_eq!(
        codes(&import, "Second"),
        ["script_api", "template_unsupported", "request_setting"]
    );
    assert!(
        details[0].contains("Line 3: pm.baseEnvironment"),
        "{details:?}"
    );
    assert!(
        details[1].contains("{% uuid %}, {{ _.count | default(1) }}"),
        "{details:?}"
    );
}

#[test]
fn folders_pass_on_auth_headers_scripts_and_variables() {
    let import = read(&[V5]);
    let folder = &import.bundle.collections[0].folders[0];
    assert_eq!(
        json::stringify(&Value::Object(folder.settings.clone())),
        r#"{"auth":{"auth_type":"none"},"description":"A folder","scripts":{"pre_request":{"code":"pm.variables.get(\"a\");","priority":0}},"headers":[{"key":"X-Tenant","value":"{{tenant}}","enabled":true},{"key":"X-Off","value":"1","enabled":false}]}"#
    );
    // The key goes in the query of every request that inherits it.
    let path = request(&import, "Path");
    assert_eq!(rows(&path.query), [("api_key", "not-a-real-key", "", true)]);
    assert_eq!(path.url, "https://shop.example.test/a/:id/b/:line_no");
    assert_eq!(
        rows(&path.path_variables),
        [("id", "7", "", true), ("line_no", "{{count}}", "", true)]
    );
    assert_eq!(request(&import, "Own auth").auth, Auth::None);
    assert!(request(&import, "Own auth").query.is_empty());

    assert_eq!(value(&import, "Staging", "only").as_deref(), Some("here"));
    let conflicts: Vec<&str> = warnings(&import, "First")
        .into_iter()
        .filter(|w| w.1 == "folder_variable_conflict")
        .map(|w| w.2)
        .collect();
    assert_eq!(conflicts.len(), 1);
    assert!(conflicts[0].starts_with("region"), "{conflicts:?}");
}

#[test]
fn reads_every_body_type() {
    let import = read(&[V5]);
    for name in ["Form", "Form again"] {
        let form = request(&import, name);
        assert_eq!(form.body_type, BodyType::Form);
        assert_eq!(form.body, "a%20b={{x}}%26");
        assert_eq!(
            codes(&import, name),
            ["form_rows_disabled", "form_descriptions"]
        );
    }
    let multipart = request(&import, "Multipart");
    assert_eq!(multipart.body_type, BodyType::Multipart);
    // A Content-Type without a boundary would break the request.
    assert!(multipart.headers.is_empty());
    let fields: Vec<_> = multipart
        .multipart
        .iter()
        .map(|f| (f.name.as_str(), f.enabled, f.filename.as_deref()))
        .collect();
    assert_eq!(
        fields,
        [("text", true, None), ("file", false, Some("photo.png"))]
    );
    assert_eq!(codes(&import, "Multipart"), ["file_missing"]);
    assert_eq!(request(&import, "Binary").body_type, BodyType::Binary);
    assert!(warnings(&import, "Binary")[0].2.contains("(data.bin)"));
    let graphql = request(&import, "GraphQL");
    assert_eq!(graphql.body_type, BodyType::Json);
    assert_eq!(
        graphql.body,
        "{\n  \"query\": \"query A($id: ID) {\\n  a\\n}\",\n  \"variables\": {\n    \"id\": \"{{id}}\"\n  },\n  \"operationName\": \"A\"\n}"
    );
    let xml = request(&import, "Xml");
    assert_eq!(xml.body_type, BodyType::Text);
    assert_eq!(
        rows(&xml.headers),
        [("Content-Type", "application/xml", "", true)]
    );
    assert_eq!(
        codes(&import, "Raw"),
        ["request_setting", "request_setting"]
    );
}

#[test]
fn reads_grpc_requests() {
    let import = read(&[V5, V4]);
    let calls: Vec<&model::Endpoint> = import
        .bundle
        .collections
        .iter()
        .flat_map(|c| &c.endpoints)
        .filter(|e| e.name == "Call")
        .collect();
    let field = |at: usize, key: &str| json::stringify(calls[at].config.get(key).unwrap());
    // Without a scheme API Lab would use TLS for this host, Insomnia does not.
    assert_eq!(
        field(0, "server_address"),
        r#""http://grpcb.example.test:9000""#
    );
    assert_eq!(field(0, "use_tls"), "false");
    assert_eq!(field(0, "service"), r#""shop.v1.Orders""#);
    assert_eq!(field(0, "method"), r#""Get""#);
    assert_eq!(field(0, "payload"), r#""{\"id\": \"{{id}}\"}""#);
    assert_eq!(
        field(0, "metadata_list"),
        r#"[["x-key","{{token}}","",true]]"#
    );
    assert_eq!(field(1, "server_address"), r#""{{host}}:443""#);
    assert_eq!(field(1, "use_tls"), "true");
    assert_eq!(field(1, "payload"), r#""{}""#);
    assert_eq!(
        codes(&import, "Call"),
        ["grpc_schema", "grpc_method", "grpc_schema"]
    );
}

#[test]
fn environments_are_flat_and_have_the_base_values() {
    let import = read(&[V5]);
    let environments: Vec<&str> = import
        .bundle
        .environments
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(environments, ["Staging", "Table"]);
    for (environment, key, expected) in [
        ("Staging", "auth.user", Some("jane")),
        ("Staging", "auth.roles.1", Some("buyer")),
        ("Staging", "count", Some("3")),
        ("Staging", "region", Some("eu")),
        // It added to the base value.
        (
            "Staging",
            "base-url",
            Some("https://shop.example.test/staging"),
        ),
        ("Staging", "token", Some("not-a-real-token")),
        ("Staging", "vault.pin", None),
        ("Table", "region", Some("base")),
        ("Table", "nested.a.b", Some("true")),
        ("Table", "vault.hidden", None),
        ("Table", "gone", None),
        ("Table", "token", None),
    ] {
        assert_eq!(
            value(&import, environment, key).as_deref(),
            expected,
            "{environment} {key}"
        );
    }
    let sensitive = |name: &str| {
        let environment = import.bundle.environments.iter().find(|e| e.name == name);
        let mut keys: Vec<&str> = environment
            .unwrap()
            .variables
            .iter()
            .filter(|v| v.is_sensitive)
            .map(|v| v.key.as_str())
            .collect();
        keys.sort_unstable();
        keys
    };
    assert_eq!(sensitive("Staging"), ["token", "vault.pin"]);
    assert_eq!(sensitive("Table"), ["token", "vault.hidden"]);
    assert_eq!(codes(&import, "Staging"), ["value_left_out"]);
    assert_eq!(
        codes(&import, "Table"),
        ["variable_disabled", "value_left_out"]
    );
    assert!(!json::stringify(
        &json::from_str(&serde_json::to_string(&import.bundle).unwrap()).unwrap()
    )
    .contains("ciphertext"));
}

#[test]
fn v4_exports_read_the_same_way() {
    let import = read(&[V4]);
    assert_eq!(import.files[0].format, Some("Insomnia v4"));
    assert_eq!(import.files[0].requests, 4);
    let collections: Vec<&str> = import
        .bundle
        .collections
        .iter()
        .map(|c| c.name.as_str())
        .collect();
    assert_eq!(collections, ["Old shop", "Other"]);
    assert_eq!(names(&import), ["Folder/First", "Folder/Second", "Call"]);

    let first = request(&import, "First");
    assert_eq!(first.description, "Lists things");
    assert_eq!(first.url, "{{host}}/a/:id");
    assert_eq!(rows(&first.path_variables), [("id", "7", "", true)]);
    assert_eq!(first.body, r#"{"t":"{{nested.t}}"}"#);
    assert_eq!(rows(&first.query), [("q", "1", "", false)]);
    assert_eq!(first.scripts.pre_request, "pm.environment.get('host');");
    assert_eq!(
        codes(&import, "First"),
        ["auth_encoding", "template_unsupported"]
    );
    assert_eq!(request(&import, "Second").auth, Auth::Inherit);
    assert!(codes(&import, "Second").is_empty());
    assert_eq!(codes(&import, "Socket"), ["protocol_unsupported"]);
    assert_eq!(value(&import, "Staging", "nested.t").as_deref(), Some("1"));
    assert_eq!(value(&import, "Staging", "inner").as_deref(), Some("x"));
    assert_eq!(
        value(&import, "Staging", "host").as_deref(),
        Some("https://staging.example.test")
    );
}

#[test]
fn every_auth_type_is_read_or_reported() {
    let read_one = |auth: &str| {
        let import = read(&[&format!(
            "type: collection.insomnia.rest/5.0\ncollection:\n  - name: R\n    url: https://x.test\n    method: GET\n    authentication: {auth}\n"
        )]);
        let codes: Vec<String> = codes(&import, "R").into_iter().map(str::to_owned).collect();
        (request(&import, "R"), codes.join(" "))
    };
    let custom = |name: &str, value: &str| Auth::Custom {
        name: name.to_owned(),
        value: value.to_owned(),
    };
    let bearer = |token: &str| Auth::Bearer {
        token: token.to_owned(),
    };
    for (auth, expected, code) in [
        ("{}", Auth::Inherit, ""),
        ("{type: none}", Auth::None, ""),
        (
            "{type: bearer, token: t, disabled: true}",
            Auth::None,
            "auth_disabled",
        ),
        (
            "{type: bearer, token: t, prefix: Token}",
            custom("Authorization", "Token t"),
            "",
        ),
        (
            "{type: bearer, token: t, prefix: NO_PREFIX}",
            custom("Authorization", "t"),
            "",
        ),
        ("{type: apikey, key: X-K, value: v}", custom("X-K", "v"), ""),
        (
            "{type: apikey, key: k, value: v, addTo: cookie}",
            custom("Cookie", "k=v"),
            "",
        ),
        (
            "{type: oauth2, grantType: password, accessToken: t}",
            bearer("t"),
            "oauth2_token",
        ),
        (
            "{type: digest, username: u}",
            Auth::None,
            "auth_unsupported",
        ),
        ("{type: ntlm}", Auth::None, "auth_unsupported"),
        (
            "{type: hawk, id: a, key: b, algorithm: sha256}",
            Auth::None,
            "auth_unsupported",
        ),
        ("{type: oauth1}", Auth::None, "auth_unsupported"),
        ("{type: iam}", Auth::None, "auth_unsupported"),
        ("{type: netrc}", Auth::None, "auth_unsupported"),
        ("{type: asap}", Auth::None, "auth_unsupported"),
        ("{type: later}", Auth::None, "auth_unsupported"),
    ] {
        let (request, codes) = read_one(auth);
        assert_eq!(request.auth, expected, "{auth}");
        assert_eq!(codes, code, "{auth}");
    }
    let (request, codes) = read_one("{type: apikey, key: api_key, value: v, addTo: queryParams}");
    assert_eq!(rows(&request.query), [("api_key", "v", "", true)]);
    assert_eq!(codes, "api_key_in_query");
}

#[test]
fn files_with_only_environments_join_the_others() {
    let global = "type: environment.insomnia.rest/5.0\nname: Globals\nenvironments:\n  name: Base\n  data: {shared: g, region: g}\n  subEnvironments:\n    - name: Work\n      data: {a: 1}\n";
    let import = read(&[V5, global]);
    assert_eq!(import.files[1].variables, 3);
    assert_eq!(value(&import, "Staging", "shared").as_deref(), Some("g"));
    assert_eq!(value(&import, "Staging", "region").as_deref(), Some("eu"));
    assert_eq!(value(&import, "Work", "a").as_deref(), Some("1"));

    let alone =
        read(&["type: environment.insomnia.rest/5.0\nname: Mine\nenvironments:\n  data: {a: 1}\n"]);
    assert_eq!(value(&alone, "Mine", "a").as_deref(), Some("1"));
}

#[test]
fn other_files_say_what_they_are() {
    for (text, part) in [
        ("type: mock.insomnia.rest/5.0\nname: M\n", "mock server"),
        ("type: mcpClient.insomnia/5.0\nname: M\n", "MCP client"),
        (
            "type: collection.insomnia.rest/6.0\nname: M\n",
            "version 6.0",
        ),
        (
            "type: collection.insomnia.rest/5.0\ncollection: [\n",
            "not valid YAML",
        ),
        (
            r#"{"_type":"export","__export_format":2,"resources":[]}"#,
            "not supported",
        ),
        ("hello", "Insomnia exports"),
    ] {
        let import = read(&[text]);
        let error = import.files[0].error.as_deref().unwrap_or_default();
        assert!(error.contains(part), "{text}: {error}");
        assert!(import.bundle.collections.is_empty());
    }
}

#[test]
fn a_variable_that_needs_itself_is_flagged() {
    let import = read(&["type: collection.insomnia.rest/5.0\nenvironments:\n  data: {}\n  subEnvironments:\n    - name: E\n      data: {a: '{{ _.a }}/x'}\n"]);
    assert_eq!(warnings(&import, "E")[0].0, Severity::Manual);
    assert_eq!(codes(&import, "E"), ["variable_self"]);
}

/// Every place of both fixtures gets every kind of wrong value; requests that are still
/// requests must not disappear without a warning.
#[test]
fn damaged_files_never_panic() {
    let v5 = json::stringify(&yaml::parse(V5).unwrap());
    for text in [v5.as_str(), V4] {
        super::tests::damage(text);
    }
    for end in (0..V5.len())
        .step_by(37)
        .filter(|at| V5.is_char_boundary(*at))
    {
        let _ = read(&[&V5[..end]]);
    }
}

#[test]
fn v4_folders_that_contain_each_other_end() {
    let import = read(&[r#"{"_type":"export","__export_format":4,"resources":[
        {"_id":"a","_type":"request_group","parentId":"b","name":"A"},
        {"_id":"b","_type":"request_group","parentId":"a","name":"B"},
        {"_id":"r","_type":"request","parentId":"a","name":"R"},
        {"_type":"request","parentId":"gone","name":"X","url":"https://x.test","method":"GET"},
        {"_type":"request","parentId":"gone","name":"Y","url":"https://x.test","method":"GET"}]}"#]);
    assert_eq!(import.files[0].requests, 2);
    let lost: Vec<_> = import
        .warnings
        .iter()
        .filter(|w| w.severity == Severity::Lost)
        .map(|w| w.detail.as_str())
        .collect();
    assert_eq!(
        lost,
        ["3 entries are in no reachable folder and were left out."]
    );

    // A chain of folders far deeper than a stack allows.
    let mut resources = vec![r#"{"_id":"f0","_type":"request_group","parentId":null}"#.to_owned()];
    for i in 1..20_000 {
        resources.push(format!(
            r#"{{"_id":"f{i}","_type":"request_group","parentId":"f{}"}}"#,
            i - 1
        ));
    }
    resources.push(r#"{"_id":"r","_type":"request","parentId":"f19999","name":"Deep"}"#.to_owned());
    let import = read(&[&format!(
        r#"{{"_type":"export","__export_format":4,"resources":[{}]}}"#,
        resources.join(",")
    )]);
    assert_eq!(import.files[0].requests, 1);
}
