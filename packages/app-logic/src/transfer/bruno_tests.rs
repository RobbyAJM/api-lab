use super::model::Severity;
use super::request::{Auth, BodyType};
use super::tests::{codes, read, request, rows, value, warnings};
use super::*;
use crate::js::json;

/// The files of `fixtures/shop-bruno`, as a folder picker names them.
macro_rules! shop {
    ($($path:literal),* $(,)?) => {
        [$(($path, include_str!(concat!("fixtures/shop-bruno/", $path)))),*]
    };
}

const SHOP: [(&str, &str); 15] = shop![
    "Bodies/broken.yml",
    "Bodies/file.yml",
    "Bodies/form.yml",
    "Bodies/graphql.yml",
    "Bodies/multipart.yml",
    "Bodies/variants.yml",
    "Orders/Deep/call.yml",
    "Orders/Deep/socket.yml",
    "Orders/first.yml",
    "Orders/folder.yml",
    "Orders/list orders.yml",
    "docker-compose.yml",
    "environments/Base.yml",
    "environments/Staging.yml",
    "opencollection.yml",
];

fn files(list: &[(&str, &str)], folder: &str) -> Vec<SourceFile> {
    list.iter()
        .map(|(path, text)| SourceFile {
            name: format!("{folder}{path}"),
            text: (*text).to_owned(),
        })
        .collect()
}

fn shop() -> Import {
    read_files(&files(&SHOP, "shop/"))
}

fn names(import: &Import) -> Vec<String> {
    let collection = &import.bundle.collections[0];
    (0..collection.endpoints.len())
        .map(|i| collection.endpoint_path(i)[1..].join("/"))
        .collect()
}

/// One request in a single-file collection.
fn one(request: &str) -> Import {
    read(&[&format!(
        "opencollection: 1.0.0\nitems:\n  - info: {{name: R, type: http}}\n{request}"
    )])
}

#[test]
fn a_folder_becomes_one_collection() {
    let import = shop();
    assert_eq!(import.files.len(), 1);
    let summary = &import.files[0];
    assert_eq!(summary.name, "shop");
    assert_eq!(summary.format, Some("Bruno"));
    assert_eq!(summary.error, None);
    assert_eq!(summary.requests, 8);
    assert_eq!(summary.sources.len(), SHOP.len());
    assert_eq!(import.bundle.collections[0].name, "Bruno shop");
    // Folders by number, `Bodies` has none; then by number in the folder.
    assert_eq!(
        names(&import),
        [
            "Orders and returns/Deep/Call",
            "Orders and returns/first",
            "Orders and returns/List orders",
            "Bodies/Form",
            "Bodies/Multipart",
            "Bodies/GraphQL",
            "Bodies/Variants",
            "Bodies/File"
        ]
    );
    let found: Vec<_> = import
        .warnings
        .iter()
        .filter(|w| w.severity == Severity::Lost)
        .map(|w| (w.path.join("/"), w.code))
        .collect();
    assert_eq!(
        found,
        [
            (
                "Bruno shop/Orders and returns/Deep/Socket".to_owned(),
                "protocol_unsupported"
            ),
            ("Bruno shop/Bodies/broken.yml".to_owned(), "file_unreadable")
        ]
    );
    assert_eq!(
        codes(&import, "Bruno shop"),
        [
            "certificate",
            "proxy",
            "file_foreign",
            "variables_environment"
        ]
    );
}

#[test]
fn the_same_files_without_folders_and_in_one_file_read_alike() {
    // Files picked one by one have no path; other systems separate folders differently.
    let windows: Vec<SourceFile> = files(&SHOP, "shop/")
        .into_iter()
        .map(|f| SourceFile {
            name: f.name.replace('/', "\\"),
            text: f.text,
        })
        .collect();
    assert_eq!(read_files(&windows).bundle, shop().bundle);

    let mut list = files(&SHOP, "");
    let main = list.pop().unwrap();
    list.insert(0, main);
    let others: Vec<usize> = (1..list.len()).collect();
    let doc = bruno_files::assemble(&list, 0, &others).unwrap().doc;
    let single = read(&[&json::stringify(&doc)]);
    assert_eq!(single.files[0].format, Some("Bruno"));
    assert_eq!(single.bundle, shop().bundle);
}

#[test]
fn reads_a_request() {
    let import = shop();
    let list = request(&import, "List orders");
    assert_eq!(list.method, "GET");
    assert_eq!(list.url, "{{host}}/orders/:id");
    // The table repeats the URL's query, so it counts once.
    assert_eq!(
        rows(&list.query),
        [
            ("from", "url", "", true),
            ("x", "a b", "Why", true),
            ("skip", "1", "", false)
        ]
    );
    assert_eq!(rows(&list.path_variables), [("id", "7", "", true)]);
    assert_eq!(list.auth, Auth::Inherit);
    assert_eq!(list.description, "Lists **orders**.");
    assert_eq!(
        codes(&import, "List orders"),
        [
            "tags",
            "request_variables",
            "assertion_disabled",
            "assertion_by_hand",
            "script_bruno",
            "request_setting",
            "request_setting",
            "examples_extra"
        ]
    );
    // Without a table, the URL's query counts. A request without auth has none.
    let first = request(&import, "first");
    assert_eq!(rows(&first.query)[0], ("a", "1", "", true));
    assert_eq!(first.auth, Auth::None);
    // A folder without it passes on that of the collection.
    let auth = |name: &str| {
        let folders = &import.bundle.collections[0].folders;
        let folder = folders.iter().find(|f| f.name == name).unwrap();
        folder.settings.get("auth").map(json::stringify)
    };
    assert_eq!(
        auth("Orders and returns").as_deref(),
        Some(r#"{"auth_type":"basic","username":"jane","password":"{{token}}"}"#)
    );
    assert_eq!(auth("Bodies"), None);
    assert_eq!(codes(&import, "first"), ["template_unsupported"]);
}

#[test]
fn scripts_are_comments_and_assertions_are_tests() {
    let import = shop();
    let list = request(&import, "List orders");
    assert_eq!(
        list.scripts.pre_request,
        "pm.variables.set(\"mine\", \"{{only}}\");\n\n\
         // From Bruno, not converted. Rewrite it with pm.* and remove the comment marks.\n\
         // // stamp\n\
         // req.setHeader(\"X-Time\", Date.now());"
    );
    assert_eq!(
        list.scripts.post_response,
        "pm.environment.set(\"token\", pm.response.json().token);\n\n\
         pm.test(\"res.status eq 200\", () => { pm.expect(pm.response.code).to.equal(200); });\n\n\
         pm.test(\"res.body.items[0].name isString\", () => { pm.expect(pm.response.json().items[0].name).to.be.a(\"string\"); });\n\n\
         // Assertion from Bruno: res('items.name') contains a\n\n\
         // From Bruno, not converted. Rewrite it with pm.* and remove the comment marks.\n\
         // bru.setVar(\"token\", res.body.token);\n\
         //\n\
         // console.log(\"done\");\n\n\
         // From Bruno, not converted. Rewrite it with pm.* and remove the comment marks.\n\
         // test(\"ok\", () => expect(res.status).to.equal(200));"
    );
    // Nothing of Bruno's in it: it can run.
    assert_eq!(
        json::stringify(&Value::Object(
            import.bundle.collections[0].settings.clone()
        )),
        r#"{"auth":{"auth_type":"bearer","token":"{{token}}"},"description":"Orders and stock\n\nRead me first.","scripts":{"pre_request":{"code":"console.log('starting');","priority":0}},"headers":[{"key":"X-App","value":"lab","enabled":true},{"key":"X-Off","value":"1","enabled":false}]}"#
    );
}

#[test]
fn every_operator_becomes_a_test_api_lab_can_run() {
    for (operator, value, expected) in [
        ("eq", "abc", r#"pm.expect(X).to.equal("abc")"#),
        ("eq", "'200'", r#"pm.expect(X).to.equal("200")"#),
        ("eq", "", r#"pm.expect(X).to.equal("")"#),
        ("neq", "null", "pm.expect(X).to.not.equal(null)"),
        ("gt", "1.50", "pm.expect(X > 1.5).to.be.true"),
        ("gte", "1", "pm.expect(X >= 1).to.be.true"),
        ("lt", "-1", "pm.expect(X < -1).to.be.true"),
        ("lte", "1", "pm.expect(X <= 1).to.be.true"),
        ("between", "1, 5", "pm.expect(X >= 1 && X <= 5).to.be.true"),
        ("in", "[a, 2]", r#"pm.expect(X).to.be.oneOf(["a", 2])"#),
        (
            "notIn",
            "a,b",
            r#"pm.expect(X).to.not.be.oneOf(["a", "b"])"#,
        ),
        ("contains", "a", r#"pm.expect(X).to.include("a")"#),
        ("notContains", "a", r#"pm.expect(X).to.not.include("a")"#),
        (
            "startsWith",
            "1",
            r#"pm.expect(String(X).startsWith("1")).to.be.true"#,
        ),
        (
            "endsWith",
            "z",
            r#"pm.expect(String(X).endsWith("z")).to.be.true"#,
        ),
        (
            "matches",
            "^a/b",
            r#"pm.expect(new RegExp("^a/b").test(X)).to.be.true"#,
        ),
        (
            "matches",
            "/^a/gi",
            r#"pm.expect(new RegExp("^a", "i").test(X)).to.be.true"#,
        ),
        (
            "notMatches",
            "a",
            r#"pm.expect(!new RegExp("a").test(X)).to.be.true"#,
        ),
        ("length", "3", "pm.expect(X.length).to.equal(3)"),
        (
            "isEmpty",
            "",
            "pm.expect(Object.keys(X).length).to.equal(0)",
        ),
        (
            "isNotEmpty",
            "",
            "pm.expect(Object.keys(X).length).to.not.equal(0)",
        ),
        ("isNull", "", "pm.expect(X).to.equal(null)"),
        ("isUndefined", "", "pm.expect(X).to.equal(undefined)"),
        ("isDefined", "", "pm.expect(X).to.not.equal(undefined)"),
        ("isTruthy", "", "pm.expect(!!X).to.be.true"),
        ("isFalsy", "", "pm.expect(!X).to.be.true"),
        ("isNumber", "", r#"pm.expect(X).to.be.a("number")"#),
        ("isString", "", r#"pm.expect(X).to.be.a("string")"#),
        ("isBoolean", "", r#"pm.expect(X).to.be.a("boolean")"#),
        ("isArray", "", r#"pm.expect(X).to.be.a("array")"#),
        ("isJson", "", r#"pm.expect(X).to.be.a("object")"#),
    ] {
        let code = bruno_script::assertion("res.body.x", operator, value).expect(operator);
        let expected = expected.replace('X', "pm.response.json().x");
        assert!(
            code.ends_with(&format!("() => {{ {expected}; }});")),
            "{code}"
        );
        assert!(scripts::check(&code).is_empty(), "{code}");
    }
    for (expression, operator, value) in [
        ("res.body.x", "eq", "{{x}}"),
        ("res.body.x", "sometimes", ""),
        ("res.body.x", "gt", "many"),
        ("res.body.x; evil()", "isNull", ""),
        ("res.body", "contains", "a"),
        ("res.getBody()", "isNull", ""),
        ("bru.getVar('a')", "eq", "1"),
    ] {
        assert_eq!(
            bruno_script::assertion(expression, operator, value),
            None,
            "{expression} {operator} {value}"
        );
    }
    for (text, expected) in [
        (
            "res.headers['content-type']",
            Some(r#"pm.response.headers.get("content-type")"#),
        ),
        (
            "res.headers.etag",
            Some(r#"pm.response.headers.get("etag")"#),
        ),
        (
            "res.body['a-b'][2].c",
            Some(r#"pm.response.json()["a-b"][2].c"#),
        ),
        ("res.responseTime", Some("pm.response.responseTime")),
        ("res.bodyx", None),
        ("res.body.", None),
        ("res.body[", None),
        ("res.body['a", None),
    ] {
        assert_eq!(
            bruno_script::expression(text).as_deref(),
            expected,
            "{text}"
        );
    }
}

#[test]
fn reads_every_body_type() {
    let import = shop();
    let form = request(&import, "Form");
    assert_eq!(form.body_type, BodyType::Form);
    assert_eq!(form.body, "a%20b={{shared}}%26");
    assert_eq!(
        codes(&import, "Form"),
        ["form_rows_disabled", "form_descriptions"]
    );
    let multipart = request(&import, "Multipart");
    assert!(multipart.headers.is_empty());
    let fields: Vec<_> = multipart
        .multipart
        .iter()
        .map(|f| (f.name.as_str(), f.enabled, f.filename.as_deref()))
        .collect();
    assert_eq!(
        fields,
        [
            ("text", true, None),
            ("file", false, Some("a.png")),
            ("file", false, Some("b.png"))
        ]
    );
    assert_eq!(
        codes(&import, "Multipart"),
        ["file_missing", "file_missing"]
    );
    let graphql = request(&import, "GraphQL");
    assert_eq!(graphql.method, "POST");
    assert_eq!(
        graphql.body,
        "{\n  \"query\": \"query A { a }\",\n  \"variables\": {\"id\": {{count}}}\n}"
    );
    let variants = request(&import, "Variants");
    assert_eq!(variants.body, "<a/>");
    assert_eq!(
        rows(&variants.headers),
        [("Content-Type", "application/xml", "", true)]
    );
    assert_eq!(codes(&import, "Variants"), ["variants"]);
    let file = request(&import, "File");
    assert_eq!(file.body_type, BodyType::Binary);
    assert_eq!(
        rows(&file.headers),
        [("Content-Type", "application/octet-stream", "", true)]
    );
    assert!(warnings(&import, "File")[0].2.contains("(data.bin)"));
}

#[test]
fn reads_grpc_requests() {
    let import = shop();
    let endpoint = &import.bundle.collections[0].endpoints[0];
    let field = |key: &str| json::stringify(endpoint.config.get(key).unwrap());
    assert_eq!(field("server_address"), r#""grpcb.example.test:9000""#);
    assert_eq!(field("use_tls"), "true");
    assert_eq!(field("service"), r#""shop.v1.Orders""#);
    assert_eq!(field("method"), r#""Watch""#);
    assert_eq!(field("stream_type"), r#""omni_stream""#);
    assert_eq!(field("payload"), r#""{\"id\": \"{{count}}\"}""#);
    assert_eq!(field("metadata_list"), r#"[["x-key","{{token}}","",true]]"#);
    assert_eq!(
        field("auth"),
        r#"{"auth_type":"basic","username":"jane","password":"not-a-real-password"}"#
    );
    assert_eq!(codes(&import, "Call"), ["variants", "grpc_schema"]);

    for (url, address, tls) in [
        ("grpcs://a.test:1", "a.test:1", "true"),
        ("grpc://a.test:1", "http://a.test:1", "false"),
        ("localhost:1", "localhost:1", "false"),
    ] {
        let import = read(&[&format!(
            "opencollection: 1.0.0\nitems:\n  - info: {{name: G, type: grpc}}\n    grpc: {{url: '{url}', method: a.B/C}}\n"
        )]);
        let config = &import.bundle.collections[0].endpoints[0].config;
        let field = |key: &str| text_of(config.get(key));
        assert_eq!(field("server_address"), address);
        assert_eq!(field("use_tls"), tls);
    }
}

fn text_of(value: Option<&Value>) -> String {
    reader::text(value)
}

#[test]
fn environments_have_what_they_extend_and_the_collection() {
    let import = shop();
    let environments: Vec<&str> = import
        .bundle
        .environments
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(environments, ["Base", "Staging"]);
    for (environment, key, expected) in [
        ("Staging", "host", Some("https://staging.example.test")),
        ("Staging", "count", Some("3")),
        ("Staging", "timeout", Some("30")),
        (
            "Staging",
            "user",
            Some(r#"{"name": "jane", "tags": ["a", "b"]}"#),
        ),
        ("Staging", "user.name", Some("jane")),
        ("Staging", "user.tags.1", Some("b")),
        ("Staging", "token", None),
        ("Staging", "gone", None),
        ("Staging", "region", Some("base")),
        ("Base", "host", Some("https://base.example.test")),
        // From the folder; `region` and `count` have other values elsewhere.
        ("Base", "only", Some("here")),
        ("Base", "count", Some("3")),
    ] {
        assert_eq!(
            value(&import, environment, key).as_deref(),
            expected,
            "{environment} {key}"
        );
    }
    let blank: Vec<&str> = import.bundle.environments[1]
        .variables
        .iter()
        .filter(|v| v.is_sensitive)
        .map(|v| v.key.as_str())
        .collect();
    assert_eq!(blank, ["token", "vaulted"]);
    assert_eq!(
        codes(&import, "Staging"),
        ["variable_disabled", "value_left_out", "secret_provider"]
    );
    assert_eq!(
        codes(&import, "Orders and returns"),
        ["folder_variable_conflict", "folder_variable_conflict"]
    );

    let alone = read(&["name: Mine\nvariables:\n  - {name: a, value: '1'}\n"]);
    assert_eq!(alone.files[0].format, Some("Bruno environment"));
    assert_eq!(value(&alone, "Mine", "a").as_deref(), Some("1"));

    let circle = read(&["opencollection: 1.0.0\nconfig:\n  environments:\n    - {name: A, extends: B, variables: [{name: a, value: '1'}]}\n    - {name: B, extends: A, variables: [{name: b, value: '2'}]}\nitems:\n  - {info: {name: R}, http: {url: 'https://x.test'}}\n"]);
    assert_eq!(value(&circle, "A", "b").as_deref(), Some("2"));
    assert_eq!(codes(&circle, "A"), ["environment_parent"]);
}

#[test]
fn every_auth_type_is_read_or_reported() {
    let custom = |name: &str, value: &str| Auth::Custom {
        name: name.to_owned(),
        value: value.to_owned(),
    };
    let bearer = |token: &str| Auth::Bearer {
        token: token.to_owned(),
    };
    for (auth, expected, code) in [
        ("inherit", Auth::Inherit, ""),
        ("{type: none}", Auth::None, ""),
        ("{type: bearer, token: t}", bearer("t"), ""),
        ("{type: bearer, bearer: {token: t}}", bearer("t"), ""),
        (
            "{type: apikey, key: X-K, value: v, placement: header}",
            custom("X-K", "v"),
            "",
        ),
        (
            "{type: oauth2, flow: client_credentials}",
            bearer(""),
            "oauth2_token",
        ),
        (
            "{type: oauth2, tokenConfig: {placement: {header: Token}}}",
            custom("Authorization", "Token"),
            "oauth2_token",
        ),
        (
            "{type: digest, username: u}",
            Auth::None,
            "auth_unsupported",
        ),
        ("{type: ntlm}", Auth::None, "auth_unsupported"),
        ("{type: oauth1}", Auth::None, "auth_unsupported"),
        ("{type: awsv4}", Auth::None, "auth_unsupported"),
        ("{type: wsse}", Auth::None, "auth_unsupported"),
        ("{type: later}", Auth::None, "auth_unsupported"),
    ] {
        let import = one(&format!(
            "    http: {{url: 'https://x.test', auth: {auth}}}\n"
        ));
        assert_eq!(request(&import, "R").auth, expected, "{auth}");
        assert_eq!(codes(&import, "R").join(" "), code, "{auth}");
    }
    let import = one("    http: {url: 'https://x.test', auth: {type: apikey, key: api_key, value: v, placement: query}}\n");
    assert_eq!(
        rows(&request(&import, "R").query),
        [("api_key", "v", "", true)]
    );
}

#[test]
fn only_the_files_of_a_collection_are_read_from_a_folder() {
    let pick = |paths: &[&str]| -> Vec<String> {
        let paths: Vec<String> = paths.iter().map(|p| (*p).to_owned()).collect();
        bruno_files::files_of_folder(&paths)
            .into_iter()
            .map(|at| paths[at].clone())
            .collect()
    };
    assert_eq!(
        pick(&[
            "repo/README.md",
            "repo/ci.yml",
            "repo/api/opencollection.yml",
            "repo/api/a.yml",
            "repo/api/x/b.YAML",
            "repo/api/package.json",
            "repo/api/.git/c.yml",
            "repo/api/node_modules/d/opencollection.yml",
        ]),
        [
            "repo/api/opencollection.yml",
            "repo/api/a.yml",
            "repo/api/x/b.YAML"
        ]
    );
    assert_eq!(pick(&["old/bruno.json", "old/a.bru"]), ["old/bruno.json"]);
    assert_eq!(
        pick(&["x/a.json", "x/b.yaml", "x/c.txt", "x/y/d.json"]),
        ["x/a.json", "x/b.yaml"]
    );
    assert!(pick(&[]).is_empty());
}

#[test]
fn collections_next_to_each_other_stay_apart() {
    let root = |name: &str| format!("opencollection: 1.0.0\ninfo: {{name: {name}}}\n");
    let item = |name: &str| format!("info: {{name: {name}}}\nhttp: {{url: 'https://x.test'}}\n");
    let (a, b) = (root("A"), root("B"));
    let (ra, rb) = (item("RA"), item("RB"));
    let import = read_files(&files(
        &[
            ("w/a/one.yml", &ra),
            ("w/b/opencollection.yml", &b),
            ("w/a/opencollection.yml", &a),
            ("w/b/one.yml", &rb),
            (
                "w/other.yaml",
                "type: collection.insomnia.rest/5.0\nname: I\n",
            ),
        ],
        "",
    ));
    let seen: Vec<_> = import
        .files
        .iter()
        .map(|f| (f.name.as_str(), f.requests, f.sources.clone()))
        .collect();
    assert_eq!(
        seen,
        [
            ("w/b", 1, vec![1, 3]),
            ("w/a", 1, vec![0, 2]),
            ("w/other.yaml", 0, vec![4])
        ]
    );
}

#[test]
fn files_that_are_no_collection_say_what_to_do() {
    for (text, part) in [
        (
            r#"{"version":"1","name":"x","type":"collection"}"#,
            "Migrate to YML",
        ),
        ("meta {\n  name: x\n}\n", "Migrate to YML"),
        (r#"{"version":"1","name":"x","items":[]}"#, "folder instead"),
        (
            "info: {name: x}\nhttp: {url: x}\n",
            "folder of the collection",
        ),
        (
            "opencollection: 1.0.0\ninfo: {name: x}\n",
            "folder of the collection",
        ),
        ("name: x\nvariables: {a: 1}\n", "not a list"),
        ("opencollection: [\n", "not valid YAML"),
    ] {
        let import = read(&[text]);
        let error = import.files[0].error.as_deref().unwrap_or_default();
        assert!(error.contains(part), "{text}: {error}");
    }
    let only = files(&[("opencollection.yml", "opencollection: 1.0.0\n")], "c/");
    let error = read_files(&only).files[0].error.clone().unwrap();
    assert!(error.contains("Only the settings"), "{error}");
}

/// Every place of the collection gets every kind of wrong value, and every file is cut off.
#[test]
fn damaged_files_never_panic() {
    let list = files(&SHOP, "");
    let main = list.len() - 1;
    let others: Vec<usize> = (0..main).collect();
    let doc = bruno_files::assemble(&list, main, &others).unwrap().doc;
    super::tests::damage(&json::stringify(&doc));
    for (at, (_, text)) in SHOP.iter().enumerate() {
        for end in (0..text.len())
            .step_by(29)
            .filter(|end| text.is_char_boundary(*end))
        {
            let mut damaged = files(&SHOP, "shop/");
            damaged[at].text.truncate(end);
            let _ = read_files(&damaged);
        }
    }
    // A path with far more folders than a stack allows.
    let deep = format!("{}r.yml", "a/".repeat(50_000));
    let import = read_files(&files(
        &[
            ("opencollection.yml", "opencollection: 1.0.0\n"),
            (&deep, "http: {url: 'https://x.test'}\n"),
        ],
        "c/",
    ));
    assert_eq!(import.files[0].requests, 1);
}

#[test]
fn five_thousand_files() {
    let mut list = vec![SourceFile {
        name: "big/opencollection.yml".to_owned(),
        text: "opencollection: 1.0.0\n".to_owned(),
    }];
    for i in 0..5000 {
        list.push(SourceFile {
            name: format!("big/f{}/r{i}.yml", i % 50),
            text: format!("info: {{name: R{i}, seq: {i}}}\nhttp:\n  url: 'https://x.test/{i}?a=1'\nruntime:\n  scripts:\n    - type: tests\n      code: test('a', () => expect(res.status).to.equal(200));\n"),
        });
    }
    assert_eq!(read_files(&list).files[0].requests, 5000);
}
