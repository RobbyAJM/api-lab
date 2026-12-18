//! Ported from apps/desktop/src/utils/swaggerParser.test.ts.

use std::collections::HashSet;

use serde_json::json;

use super::parser::{
    derive_base_url, find_matching_swagger_endpoint, parse_swagger_spec,
    resolve_swagger_sample_params, resolve_swagger_sample_result, CurrentRow, SampleContext,
};
use super::sample::{
    generate_sample_from_schema, generate_sample_from_specification, generate_smart_boolean_sample,
    generate_smart_number_sample, generate_smart_string_sample,
};
use super::schema::{extract_swagger_specification, resolve_inline_enum, resolve_ref};
use super::types::{ParsedHttpEndpoint, ParsedSwaggerSpec, SwaggerEndpointSpecification};
use super::url::extract_url_pathname;
use crate::js::json::{self, Value};

fn doc(json_text: &str) -> Value {
    json::parse(json_text).expect("test document")
}

fn to_json<T: serde::Serialize>(value: &T) -> serde_json::Value {
    serde_json::to_value(value).expect("serializable")
}

fn from_json<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> T {
    serde_json::from_value(value).expect("deserializable")
}

fn endpoints(parsed: &ParsedSwaggerSpec) -> Vec<&ParsedHttpEndpoint> {
    parsed.services.iter().flat_map(|s| &s.endpoints).collect()
}

fn ctx<'a>(method: &'a str, url: &'a str, name: &'a str) -> SampleContext<'a> {
    SampleContext {
        method,
        url,
        endpoint_name: name,
        doc: None,
        source_url: None,
        matched: None,
        specification: None,
    }
}

fn sample(schema: &str, root: &Value) -> serde_json::Value {
    to_json(&generate_sample_from_schema(
        &doc(schema),
        root,
        &HashSet::new(),
        0,
        None,
    ))
}

#[test]
fn resolves_internal_refs() {
    let root = doc(
        r#"{"definitions":{"User":{"type":"object","properties":{"id":{"type":"string"}}}},
            "components":{"schemas":{"Role":{"type":"string","enum":["admin","user"]},"a/b~c":{"type":"integer"}}}}"#,
    );
    assert_eq!(
        to_json(resolve_ref("#/definitions/User", &root).unwrap()),
        json!({"type":"object","properties":{"id":{"type":"string"}}})
    );
    assert_eq!(
        to_json(resolve_ref("#/components/schemas/Role", &root).unwrap()),
        json!({"type":"string","enum":["admin","user"]})
    );
    assert_eq!(
        to_json(resolve_ref("#/components/schemas/a~1b~0c", &root).unwrap()),
        json!({"type":"integer"})
    );
    assert!(resolve_ref("#/definitions/NonExistent", &root).is_none());
}

#[test]
fn samples_primitives_and_enums() {
    let root = doc("{}");
    assert_eq!(sample(r#"{"type":"string"}"#, &root), json!("sample_value"));
    assert_eq!(
        sample(r#"{"type":"string","format":"date-time"}"#, &root),
        json!("2026-10-30T12:00:00Z")
    );
    assert_eq!(
        sample(r#"{"type":"string","enum":["PENDING","ACTIVE"]}"#, &root),
        json!("PENDING")
    );
    assert_eq!(sample(r#"{"type":"integer"}"#, &root), json!(100));
    assert_eq!(sample(r#"{"type":"boolean"}"#, &root), json!(true));
}

#[test]
fn samples_objects_arrays_and_nested_schemas() {
    let schema = r#"{"type":"object","properties":{
        "id":{"type":"integer","default":101},
        "username":{"type":"string","example":"robby"},
        "tags":{"type":"array","items":{"type":"string","example":"dev"}},
        "profile":{"type":"object","properties":{"bio":{"type":"string","default":"engineer"}}}}}"#;
    assert_eq!(
        sample(schema, &doc("{}")),
        json!({"id":101,"username":"robby","tags":["dev"],"profile":{"bio":"engineer"}})
    );
}

#[test]
fn samples_circular_references_without_recursing_forever() {
    let root = doc(r##"{"definitions":{"Node":{"type":"object","properties":{
            "name":{"type":"string","default":"root"},"child":{"$ref":"#/definitions/Node"}}}}}"##);
    let node = root.get("definitions").and_then(|d| d.get("Node")).unwrap();
    assert_eq!(
        to_json(&generate_sample_from_schema(
            node,
            &root,
            &HashSet::new(),
            0,
            None
        )),
        json!({"name":"root","child":{"name":"root","child":{}}})
    );
}

#[test]
fn derives_base_url_from_host_base_path_and_servers() {
    let swagger2 = doc(
        r#"{"swagger":"2.0","host":"api.nutrade.com:8443","basePath":"/api/v1","schemes":["https"]}"#,
    );
    assert_eq!(
        derive_base_url(&swagger2, "http://localhost:9090/swagger.json", None),
        "https://api.nutrade.com:8443/api/v1"
    );

    let openapi3 = doc(r#"{"openapi":"3.0.0","servers":[{"url":"https://gateway.internal/v2"}]}"#);
    assert_eq!(
        derive_base_url(&openapi3, "http://localhost:9090/openapi.json", None),
        "https://gateway.internal/v2"
    );

    let fallback = doc(r#"{"swagger":"2.0","basePath":"/v1"}"#);
    assert_eq!(
        derive_base_url(
            &fallback,
            "http://localhost:9090/swagger/combined/nutrade.swagger.json",
            None
        ),
        "http://localhost:9090/v1"
    );

    let relative = doc(r#"{"openapi":"3.0.0","servers":[{"url":"api/"}]}"#);
    assert_eq!(
        derive_base_url(&relative, "https://x.dev:8443/openapi.json", None),
        "https://x.dev:8443/api"
    );
    assert_eq!(
        derive_base_url(&relative, "bad host/openapi.json", None),
        "http://localhost/api"
    );
}

#[test]
fn custom_base_url_wins_over_a_localhost_host() {
    let with_localhost = doc(
        r#"{"swagger":"2.0","host":"localhost","paths":{"/client/api/v1/login":{"post":{"operationId":"Login","tags":["ClientAuthAPI"]}}}}"#,
    );
    assert_eq!(
        derive_base_url(
            &with_localhost,
            "http://localhost:8080/swagger.json",
            Some("localhost:8080")
        ),
        "http://localhost:8080"
    );
    assert_eq!(
        derive_base_url(
            &with_localhost,
            "{{BASE_URL}}/swagger.json",
            Some("{{BASE_URL}}")
        ),
        "{{BASE_URL}}"
    );

    let no_host = doc(r#"{"swagger":"2.0"}"#);
    assert_eq!(
        derive_base_url(&no_host, "localhost:8080/swagger.json", None),
        "http://localhost:8080"
    );
    assert_eq!(
        derive_base_url(&no_host, "{{BASE_URL}}/swagger.json", None),
        "{{BASE_URL}}"
    );

    let parsed = parse_swagger_spec(
        &with_localhost,
        "{{BASE_URL}}/swagger.json",
        Some("{{BASE_URL}}"),
    );
    let login = endpoints(&parsed)[0];
    assert_eq!(login.full_url, "{{BASE_URL}}/client/api/v1/login");
    assert_eq!(login.route_path.as_deref(), Some("/client/api/v1/login"));

    let with_base_path = doc(r#"{"swagger":"2.0","basePath":"/api","paths":{"/x":{"get":{}}}}"#);
    let parsed = parse_swagger_spec(&with_base_path, "", Some("https://gw.dev"));
    assert_eq!(parsed.base_url, "https://gw.dev/api");
    assert_eq!(endpoints(&parsed)[0].route_path.as_deref(), Some("/api/x"));
    let parsed = parse_swagger_spec(&with_base_path, "", Some("https://gw.dev/api/"));
    assert_eq!(endpoints(&parsed)[0].route_path.as_deref(), Some("/x"));
}

#[test]
fn parses_swagger2_tags_parameters_and_payloads() {
    let d = doc(
        r##"{"swagger":"2.0","info":{"title":"NuTrade Service APIs","version":"v1"},
        "paths":{
          "/manager/api/v1/users":{
            "get":{"operationId":"ListUsers","tags":["UserAPI"],"parameters":[
              {"in":"query","name":"page","default":"1"},{"in":"query","name":"page_size","default":"50"}]},
            "post":{"operationId":"CreateUser","tags":["UserAPI"],"parameters":[
              {"in":"body","name":"body","schema":{"$ref":"#/definitions/CreateUserRequest"}},
              {"in":"header","name":"Idempotency-Key","default":"test-uuid","description":"Retry key"}]}},
          "/manager/api/v1/auth/login":{
            "post":{"operationId":"Login","tags":["AuthAPI"],"parameters":[
              {"in":"body","name":"body","schema":{"type":"object","properties":{
                "email":{"type":"string","example":"admin@nutrade.com"},"password":{"type":"string"}}}}]}}},
        "definitions":{"CreateUserRequest":{"type":"object","properties":{
          "login":{"type":"string","default":"100020"},"name":{"type":"string","default":"John Doe"}}}}}"##,
    );
    let parsed = parse_swagger_spec(&d, "http://localhost:9090/swagger.json", None);
    assert_eq!(parsed.title, Value::from("NuTrade Service APIs"));
    assert_eq!(parsed.version, Value::from("v1"));
    assert_eq!(parsed.total_endpoints, 3);
    let names: Vec<&str> = parsed.services.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, ["AuthAPI", "UserAPI"]);

    let login = &parsed.services[0].endpoints[0];
    assert_eq!(
        (
            login.name.as_str(),
            login.method.as_str(),
            login.body_type.as_str()
        ),
        ("Login", "POST", "json")
    );
    assert_eq!(
        login.body,
        "{\n  \"email\": \"admin@nutrade.com\",\n  \"password\": \"secret_token_123\"\n}"
    );

    let users = &parsed.services[1].endpoints;
    assert_eq!(users.len(), 2);
    let list = users.iter().find(|e| e.method == "GET").unwrap();
    assert_eq!(
        list.query_params,
        [vec!["page", "1"], vec!["page_size", "50"]]
    );
    let create = users.iter().find(|e| e.method == "POST").unwrap();
    assert_eq!(
        create.headers.get("Idempotency-Key").map(String::as_str),
        Some("test-uuid")
    );
    assert_eq!(
        create
            .header_descriptions
            .as_ref()
            .and_then(|d| d.get("Idempotency-Key"))
            .map(String::as_str),
        Some("Retry key")
    );
    assert_eq!(
        create.body,
        "{\n  \"login\": \"100020\",\n  \"name\": \"John Doe\"\n}"
    );
}

#[test]
fn parses_openapi3_request_bodies() {
    let d = doc(
        r#"{"openapi":"3.0.0","info":{"title":"OpenAPI Store"},"servers":[{"url":"https://store.example.com/api"}],
        "paths":{"/products/{id}":{"put":{"operationId":"UpdateProduct","tags":["Products"],"requestBody":{"content":{
          "application/json":{"schema":{"type":"object","properties":{
            "name":{"type":"string","example":"Laptop"},"price":{"type":"number","default":999}}}}}}}}}}"#,
    );
    let parsed = parse_swagger_spec(&d, "https://store.example.com/openapi.json", None);
    assert_eq!(parsed.version, Value::from("1.0"));
    assert_eq!(parsed.services.len(), 1);
    assert_eq!(parsed.services[0].name, "Products");
    let ep = &parsed.services[0].endpoints[0];
    assert_eq!(
        (ep.name.as_str(), ep.method.as_str()),
        ("UpdateProduct", "PUT")
    );
    assert_eq!(ep.full_url, "https://store.example.com/api/products/:id");
    assert_eq!(ep.body_type, "json");
    assert_eq!(ep.body, "{\n  \"name\": \"Laptop\",\n  \"price\": 999\n}");
}

#[test]
fn extracts_request_and_response_specification() {
    let d = doc(
        r##"{"swagger":"2.0","paths":{"/trade/spot":{"post":{"operationId":"TradeSpotRequest","tags":["TradeAPI"],
          "parameters":[{"in":"body","name":"body","schema":{"$ref":"#/definitions/TradeSpotRequest"}}],
          "responses":{"200":{"schema":{"$ref":"#/definitions/TradeResponse"}}}}}},
        "definitions":{
          "TradeSpotRequest":{"type":"object","properties":{"login":{"type":"integer","format":"uint64"},"symbol":{"type":"string"},
            "side":{"type":"string"},"_volume":{"oneOf":[{"type":"number"}]}}},
          "TradeResponse":{"type":"object","properties":{"code":{"type":"integer","format":"int32"},"message":{"type":"string"},
            "details":{"$ref":"#/definitions/TradeDetails"},"_order_value":{"x-oneof":true}}},
          "TradeDetails":{"type":"object","properties":{"order_id":{"type":"string"}}},
          "Unrelated":{"type":"object","properties":{"x":{"type":"string"}}}}}"##,
    );
    let parsed = parse_swagger_spec(&d, "http://localhost:9090/swagger.json", None);
    let spec = endpoints(&parsed)[0].specification.clone().unwrap();
    assert_eq!(spec.request_type_name.as_deref(), Some("TradeSpotRequest"));
    assert_eq!(spec.response_type_name.as_deref(), Some("TradeResponse"));
    assert_eq!(
        to_json(&spec.request_fields),
        json!([{"name":"login","type":"uint64","required":false},{"name":"symbol","type":"string","required":false},
               {"name":"side","type":"string","required":false},{"name":"_volume","type":"OneOf","required":false}])
    );
    assert_eq!(
        to_json(&spec.response_fields),
        json!([{"name":"code","type":"int32","required":false},{"name":"message","type":"string","required":false},
               {"name":"details","type":"TradeDetails","required":false},{"name":"_order_value","type":"OneOf","required":false}])
    );
    let schemas = spec.schemas.unwrap();
    assert_eq!(
        to_json(&schemas.get("TradeDetails")),
        json!([{"name":"order_id","type":"string","required":false}])
    );
    assert!(
        !schemas.contains_key("Unrelated"),
        "only reachable schemas are kept"
    );
}

#[test]
fn specification_collects_enums_required_and_dto_details() {
    let d = doc(r##"{"openapi":"3.0.0","components":{"schemas":{
          "Status":{"type":"string","enum":["ON","OFF"]},
          "Base":{"properties":{"id":{"type":"string","example":"b1"}},"required":["id"]},
          "Order":{"allOf":[{"$ref":"#/components/schemas/Base"}],"properties":{
            "status":{"$ref":"#/components/schemas/Status"},"kind":{"type":"string","enum":[]},"qty":{"type":"integer","default":2},
            "parent":{"$ref":"#/components/schemas/Order"}},"required":["qty"]},
          "OrderList":{"type":"array","items":{"$ref":"#/components/schemas/Order"}}}}}"##);
    let operation = doc(
        r##"{"requestBody":{"$ref":"#/components/requestBodies/Missing"},
             "parameters":[{"in":"query","name":"status","schema":{"$ref":"#/components/schemas/Status"}},
                           {"in":"query","name":"mode","schema":{"enum":["a","b"]}}],
             "responses":{"404":{"description":"x"},"default":{"content":{"*/*":{"schema":{"$ref":"#/components/schemas/OrderList"}}}}}}"##,
    );
    let params: Vec<&Value> = operation
        .get("parameters")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .collect();
    let spec = extract_swagger_specification(&operation, &d, &params);
    assert_eq!(spec.request_type_name.as_deref(), Some("Parameters"));
    assert_eq!(
        to_json(&spec.request_fields),
        json!([{"name":"status","type":"Status","required":false,"enum":["ON","OFF"]},
               {"name":"mode","type":"enum","required":false,"enum":["a","b"]}])
    );
    assert_eq!(spec.response_type_name.as_deref(), Some("OrderList"));
    assert_eq!(
        to_json(&spec.response_fields),
        json!([{"name":"id","type":"string","required":true},{"name":"status","type":"Status","required":false,"enum":["ON","OFF"]},
               {"name":"kind","type":"string","required":false},{"name":"qty","type":"int32","required":true},
               {"name":"parent","type":"Order","required":false}])
    );
    assert_eq!(
        to_json(&spec.schemas.as_ref().and_then(|s| s.get("Order"))),
        json!([{"name":"id","type":"string","required":true,"example":"b1"},
               {"name":"status","type":"enum","required":false,"enum":["ON","OFF"]},
               {"name":"kind","type":"string","required":false},
               {"name":"qty","type":"int32","required":true,"default":2},
               {"name":"parent","type":"Order","required":false}])
    );
    assert_eq!(
        to_json(&spec.enums),
        json!({"Status":["ON","OFF"],"enum":["ON","OFF"]})
    );
}

#[test]
fn converts_path_templates_and_extracts_path_parameters() {
    let d = doc(
        r#"{"swagger":"2.0","host":"httpbin.org","basePath":"","schemes":["https"],"paths":{
          "/manager/api/v1/emergency-contact-status/{id}":{"get":{"summary":"Get Emergency Contact Status","tags":["EmergencyAPI"],
            "parameters":[{"name":"id","in":"path","required":true,"type":"string","description":"Contact identifier","default":"123"},
                          {"name":"verbose","in":"query","type":"boolean","description":"Include full logs","default":"true"}]}}}}"#,
    );
    let parsed = parse_swagger_spec(&d, "https://httpbin.org/swagger.json", None);
    let ep = endpoints(&parsed)[0];
    assert_eq!(ep.path, "/manager/api/v1/emergency-contact-status/:id");
    assert_eq!(
        ep.full_url,
        "https://httpbin.org/manager/api/v1/emergency-contact-status/:id"
    );
    assert_eq!(
        ep.path_variables.as_deref(),
        Some(
            &[vec![
                "id".to_owned(),
                "123".into(),
                "Contact identifier".into()
            ]][..]
        )
    );
    assert_eq!(
        ep.query_params,
        [vec!["verbose", "true", "Include full logs"]]
    );
    assert_eq!(ep.name, "/manager/api/v1/emergency-contact-status/{id}");
    assert_eq!(
        ep.summary,
        Some(Value::from("Get Emergency Contact Status"))
    );
    assert_eq!(
        ep.specification.as_ref().unwrap().summary,
        Some(Value::from("Get Emergency Contact Status"))
    );
}

#[test]
fn names_endpoints_by_operation_id_first() {
    let d = doc(
        r#"{"swagger":"2.0","host":"httpbin.org","basePath":"","paths":{"/users/{id}":{"get":{"operationId":" getUserById ","summary":"Retrieve User by ID","tags":["Users"]}}}}"#,
    );
    let parsed = parse_swagger_spec(&d, "https://httpbin.org/swagger.json", None);
    let ep = endpoints(&parsed)[0];
    assert_eq!(ep.name, "getUserById");
    assert_eq!(ep.operation_id, Some(Value::from(" getUserById ")));
    assert_eq!(ep.summary, Some(Value::from("Retrieve User by ID")));
}

#[test]
fn sorts_services_and_skips_non_operations() {
    let d = doc(
        r#"{"paths":{"/a":{"parameters":[],"trace":{"tags":["T"]},"GET":{"tags":["zeta"]},"post":{"tags":["Alpha"]},"x-ext":{}},
                     "/b":{"delete":{"tags":[]}},"/c":null}}"#,
    );
    let parsed = parse_swagger_spec(&d, "", None);
    let names: Vec<&str> = parsed.services.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, ["Alpha", "Default", "zeta"]);
    assert_eq!(parsed.total_endpoints, 3);
    assert_eq!(parsed.title, Value::from("Swagger API"));
    assert_eq!(parsed.base_url, "http://localhost");
}

#[test]
fn detects_form_and_multipart_bodies() {
    let d = doc(
        r#"{"openapi":"3.0.0","info":{"title":"Upload API"},"servers":[{"url":"https://api.example.com"}],"paths":{
          "/login":{"post":{"operationId":"loginUser","requestBody":{"content":{"application/x-www-form-urlencoded":{"schema":{
            "type":"object","properties":{"username":{"type":"string"},"password":{"type":"string"}}}}}}}},
          "/upload":{"post":{"operationId":"uploadFile","requestBody":{"content":{"multipart/form-data":{"schema":{
            "type":"object","properties":{"title":{"type":"string"},"file":{"type":"string","format":"binary"}}}}}}}},
          "/csv":{"post":{"operationId":"csv","requestBody":{"content":{"text/csv":{"schema":{"type":"string"}}}}}}}}"#,
    );
    let parsed = parse_swagger_spec(&d, "https://api.example.com/openapi.json", None);
    let all = endpoints(&parsed);
    let login = all.iter().find(|e| e.name == "loginUser").unwrap();
    assert_eq!(login.body_type, "form");
    assert_eq!(login.body, "username=janedoe&password=secret_token_123");
    let upload = all.iter().find(|e| e.name == "uploadFile").unwrap();
    assert_eq!(upload.body_type, "multipart");
    let fields: serde_json::Value = serde_json::from_str(&upload.body).unwrap();
    assert_eq!(
        fields,
        json!([{"name":"title","value":"Sample Title","enabled":true},
               {"name":"file","value":"","enabled":true,"filename":"sample.txt","content_type":"text/plain"}])
    );
    let csv = all.iter().find(|e| e.name == "csv").unwrap();
    assert_eq!(
        (csv.body_type.as_str(), csv.body.as_str()),
        ("json", "\"sample_value\"")
    );

    let doc_ctx = |url, name| SampleContext {
        doc: Some(&d),
        source_url: Some("https://api.example.com/openapi.json"),
        ..ctx("POST", url, name)
    };
    let form = resolve_swagger_sample_result(
        &doc_ctx("https://api.example.com/login", "loginUser"),
        Some("form"),
    )
    .unwrap();
    assert_eq!(
        (form.body_type.as_str(), form.body.as_str()),
        ("form", "username=janedoe&password=secret_token_123")
    );
    let multi = resolve_swagger_sample_result(
        &doc_ctx("https://api.example.com/upload", "uploadFile"),
        Some("multipart"),
    )
    .unwrap();
    assert_eq!(multi.body_type, "multipart");
    assert_eq!(
        multi
            .multipart_fields
            .as_ref()
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(2)
    );
}

#[test]
fn swagger2_form_data_parameters() {
    let d = doc(r#"{"swagger":"2.0","paths":{
          "/form":{"post":{"parameters":[{"in":"formData","name":"name","type":"string"},{"in":"formData","name":"n","type":"integer","default":0},
                                         {"in":"formData","name":"10","type":"string","example":"ten"}]}},
          "/file":{"post":{"parameters":[{"in":"formData","name":"doc","type":"file"}]}}}}"#);
    let parsed = parse_swagger_spec(&d, "", None);
    let all = endpoints(&parsed);
    assert_eq!(
        (all[0].body_type.as_str(), all[0].body.as_str()),
        ("form", "10=ten&name=Sample%20Name&n=0")
    );
    let spec = all[0].specification.as_ref().unwrap();
    assert_eq!(spec.request_type_name.as_deref(), Some("FormData"));
    assert_eq!(spec.request_fields[1].kind, "integer");
    assert_eq!(all[1].body_type, "multipart");
    let fields: serde_json::Value = serde_json::from_str(&all[1].body).unwrap();
    assert_eq!(
        fields,
        json!([{"name":"doc","value":"doc_sample","enabled":true}])
    );
}

#[test]
fn sample_payload_from_document_or_matched_endpoint() {
    let d = doc(
        r#"{"swagger":"2.0","host":"api.example.com","paths":{"/items":{"post":{"operationId":"CreateItem","parameters":[
          {"name":"body","in":"body","schema":{"type":"object","properties":{"title":{"type":"string","example":"Book"}}}}]}}}}"#,
    );
    let ctx_doc = SampleContext {
        doc: Some(&d),
        source_url: Some("https://api.example.com/swagger.json"),
        ..ctx("POST", "https://api.example.com/items", "CreateItem")
    };
    assert_eq!(
        resolve_swagger_sample_result(&ctx_doc, None).unwrap().body,
        "{\n  \"title\": \"Book\"\n}"
    );

    let direct = SampleContext {
        matched: Some(from_json(
            json!({"name":"test","method":"GET","path":"/test","fullUrl":"http://test","bodyType":"json","body":"{\"direct\":true}"}),
        )),
        ..ctx("GET", "/test", "test")
    };
    assert_eq!(
        resolve_swagger_sample_result(&direct, None).unwrap().body,
        "{\"direct\":true}"
    );
    // With a target type the stored body is re-shaped.
    assert_eq!(
        resolve_swagger_sample_result(&direct, Some("form"))
            .unwrap()
            .body,
        "direct=true"
    );
    assert!(resolve_swagger_sample_result(&ctx("GET", "/", "x"), None).is_none());
}

#[test]
fn stored_form_and_multipart_bodies_are_reshaped() {
    let form_ep = SampleContext {
        matched: Some(from_json(
            json!({"bodyType":"form","body":"?a=1&b=x+y&a=2&c=%ZZ"}),
        )),
        ..ctx("POST", "/", "x")
    };
    let as_json = resolve_swagger_sample_result(&form_ep, Some("json")).unwrap();
    assert_eq!(
        as_json.body,
        "{\n  \"a\": \"2\",\n  \"b\": \"x y\",\n  \"c\": \"%ZZ\"\n}"
    );

    let multipart_ep = SampleContext {
        matched: Some(from_json(
            json!({"bodyType":"multipart","body":"[{\"name\":\"f\",\"value\":\"1\"}]"}),
        )),
        ..ctx("POST", "/", "x")
    };
    let untouched = resolve_swagger_sample_result(&multipart_ep, None).unwrap();
    assert_eq!(untouched.body_type, "multipart");
    assert_eq!(
        to_json(&untouched.multipart_fields),
        json!([{"name":"f","value":"1"}])
    );
    let kept = resolve_swagger_sample_result(&multipart_ep, Some("multipart")).unwrap();
    assert_eq!(
        kept.body,
        "[\n  {\n    \"name\": \"f\",\n    \"value\": \"1\"\n  }\n]"
    );
}

#[test]
fn smart_samples_follow_field_names() {
    let s = |name| generate_smart_string_sample(Some(name), None, None);
    assert_eq!(s("email"), Value::from("user@example.com"));
    assert_eq!(s("user_email"), Value::from("user@example.com"));
    assert_eq!(s("id"), Value::from("id_1001"));
    assert_eq!(s("user_id"), Value::from("id_1001"));
    assert_eq!(s("name"), Value::from("Sample Name"));
    assert_eq!(s("first_name"), Value::from("Jane"));
    assert_eq!(s("avatar_url"), Value::from("https://example.com/api"));
    assert_eq!(s("phone_number"), Value::from("+15550199"));
    assert_eq!(
        s("unknown_custom_field"),
        Value::from("unknown_custom_field_sample")
    );

    let n = |name| generate_smart_number_sample(Some(name), None, None, None);
    assert_eq!(n("page"), Value::Number(1.0));
    assert_eq!(n("limit"), Value::Number(20.0));
    assert_eq!(n("price"), Value::Number(49.99));
    assert_eq!(n("user_id"), Value::Number(1001.0));
    assert_eq!(n("count"), Value::Number(5.0));

    assert!(generate_smart_boolean_sample(Some("is_active")));
    assert!(!generate_smart_boolean_sample(Some("is_deleted")));
}

#[test]
fn offline_specification_samples_in_every_body_type() {
    let spec: SwaggerEndpointSpecification = from_json(json!({
        "summary":"Offline Endpoint","requestTypeName":"CreateUserDto","responseFields":[],
        "requestFields":[{"name":"name","type":"string","required":true},{"name":"email","type":"string","required":true},
                         {"name":"age","type":"int32","required":false},{"name":"is_active","type":"boolean","required":false}]}));
    let offline = SampleContext {
        specification: Some(spec),
        ..ctx("POST", "http://localhost/users", "createUser")
    };

    let as_json = resolve_swagger_sample_result(&offline, Some("json")).unwrap();
    assert_eq!(as_json.body_type, "json");
    let body: serde_json::Value = serde_json::from_str(&as_json.body).unwrap();
    assert_eq!(
        body,
        json!({"name":"Sample Name","email":"user@example.com","age":100,"is_active":true})
    );

    let form = resolve_swagger_sample_result(&offline, Some("form")).unwrap();
    assert_eq!(
        form.body,
        "name=Sample%20Name&email=user%40example.com&age=100&is_active=true"
    );

    let multi = resolve_swagger_sample_result(&offline, Some("multipart")).unwrap();
    assert_eq!(
        multi
            .multipart_fields
            .as_ref()
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(4)
    );

    let text = resolve_swagger_sample_result(&offline, Some("text")).unwrap();
    assert_eq!(text.body_type, "json");
}

#[test]
fn specification_samples_nest_structs_enums_arrays_and_stop_cycles() {
    let spec: SwaggerEndpointSpecification = from_json(json!({
        "requestTypeName":"CreateOrderRequest","responseFields":[],
        "requestFields":[{"name":"order_id","type":"string"},{"name":"status","type":"OrderStatus"},
          {"name":"total_amount","type":"double"},{"name":"is_gift","type":"boolean"},{"name":"tags","type":"string[]"},
          {"name":"customer","type":"CustomerDto"},{"name":"items","type":"OrderItemDto[]"}],
        "schemas":{
          "CustomerDto":[{"name":"customer_id","type":"int64"},{"name":"name","type":"string"},
                         {"name":"address","type":"AddressDto"},{"name":"parent_customer","type":"CustomerDto"}],
          "AddressDto":[{"name":"street","type":"string"},{"name":"zip_code","type":"int32"}],
          "OrderItemDto":[{"name":"item_id","type":"string"},{"name":"quantity","type":"int32"},{"name":"unit_price","type":"double"}]},
        "enums":{"OrderStatus":["PENDING","PROCESSING","DELIVERED"]}}));
    assert_eq!(
        to_json(&generate_sample_from_specification(&spec)),
        json!({"order_id":"id_1001","status":"PENDING","total_amount":5,"is_gift":true,"tags":["tags_sample"],
               "customer":{"customer_id":1001,"name":"Sample Name","address":{"street":"street_sample","zip_code":200},"parent_customer":{}},
               "items":[{"item_id":"id_1001","quantity":5,"unit_price":49.99}]})
    );
}

#[test]
fn specification_beats_a_stale_endpoint_body() {
    let stale = SampleContext {
        matched: Some(from_json(json!({
            "name":"CreateOrder","method":"POST","path":"/orders","fullUrl":"http://localhost/orders","bodyType":"json",
            "body":"{\"stale_field\":\"wrong_struct\"}",
            "specification":{"requestTypeName":"CreateOrderDto","responseFields":[],
              "requestFields":[{"name":"order_number","type":"string"},{"name":"item_count","type":"int32"}]}}))),
        ..ctx("POST", "http://localhost/orders", "CreateOrder")
    };
    let result = resolve_swagger_sample_result(&stale, None).unwrap();
    assert_eq!(result.body_type, "json");
    let body: serde_json::Value = serde_json::from_str(&result.body).unwrap();
    assert_eq!(
        body,
        json!({"order_number":"order_number_sample","item_count":5})
    );
}

fn rows(result: &[(String, String, String, bool)]) -> Vec<(&str, &str, &str, bool)> {
    result
        .iter()
        .map(|(k, v, d, e)| (k.as_str(), v.as_str(), d.as_str(), *e))
        .collect()
}

#[test]
fn offline_specification_params_split_path_and_query() {
    let spec: SwaggerEndpointSpecification = from_json(json!({
        "requestTypeName":"Parameters","responseFields":[],
        "requestFields":[{"name":"id","type":"string"},{"name":"page","type":"int32"},
                         {"name":"role","type":"enum","enum":["admin","viewer"]},{"name":"state","type":"State","description":"Filter"}],
        "enums":{"State":["OPEN"]}}));
    let offline = SampleContext {
        specification: Some(spec),
        ..ctx("GET", "http://localhost/users/:id", "getUser")
    };
    let current = [CurrentRow {
        name: "page".into(),
        description: Some("Page".into()),
        enabled: false,
    }];
    let result = resolve_swagger_sample_params(&offline, &current, &[]);
    assert_eq!(rows(&result.path_variables), [("id", "1001", "", true)]);
    assert_eq!(
        rows(&result.query_params),
        [
            ("page", "1", "Page", false),
            ("role", "admin", "", true),
            ("state", "OPEN", "Filter", true)
        ]
    );
}

#[test]
fn document_params_use_formats_and_enum_defaults() {
    let d = doc(
        r#"{"swagger":"2.0","paths":{"/manager/api/v1/users/query/cursor":{
          "parameters":[{"in":"header","name":"X-Trace"}],
          "get":{"operationId":"QueryCursor","summary":"Paginate User with Cursor","tags":["UserAPI"],
            "responses":{"200":{"description":"A successful response."}},
            "parameters":[{"in":"query","name":"cursor","required":false,"type":"string"},
              {"format":"uint64","in":"query","name":"limit","required":false,"type":"string"},
              {"format":"uint64","in":"query","name":"group_id","required":false,"type":"string","description":"Group"},
              {"default":"SORT_DIRECTION_UNSPECIFIED","enum":["SORT_DIRECTION_UNSPECIFIED","SORT_DIRECTION_ASC","SORT_DIRECTION_DESC"],
               "in":"query","name":"sort_direction","required":false,"type":"string"}]}}}}"#,
    );
    let with_doc = SampleContext {
        doc: Some(&d),
        source_url: Some("https://api.example.com/swagger.json"),
        ..ctx(
            "GET",
            "https://api.example.com/manager/api/v1/users/query/cursor",
            "QueryCursor",
        )
    };
    let result = resolve_swagger_sample_params(&with_doc, &[], &[]);
    assert_eq!(
        rows(&result.query_params),
        [
            ("cursor", "cur_1001", "", true),
            ("limit", "20", "", true),
            ("group_id", "1001", "Group", true),
            ("sort_direction", "SORT_DIRECTION_UNSPECIFIED", "", true)
        ]
    );
    assert!(result.path_variables.is_empty());

    let parsed = parse_swagger_spec(&d, "https://api.example.com/swagger.json", None);
    let spec = endpoints(&parsed)[0].specification.clone().unwrap();
    let sort = spec
        .request_fields
        .iter()
        .find(|f| f.name == "sort_direction")
        .unwrap();
    assert_eq!(sort.kind, "enum");
    assert_eq!(
        sort.enum_values.as_deref(),
        Some(
            &[
                "SORT_DIRECTION_UNSPECIFIED".to_owned(),
                "SORT_DIRECTION_ASC".into(),
                "SORT_DIRECTION_DESC".into()
            ][..]
        )
    );
}

#[test]
fn endpoint_and_current_rows_params() {
    let from_endpoint = SampleContext {
        matched: Some(from_json(
            json!({"path":"/u/:id","fullUrl":"http://x/u/:id","queryParams":[["q",""],["limit","5","Max"]],
                                        "pathVariables":[["id"," "]]}),
        )),
        ..ctx("GET", "http://x/u/1", "x")
    };
    let current = [CurrentRow {
        name: "q".into(),
        description: Some("Query".into()),
        enabled: false,
    }];
    let result = resolve_swagger_sample_params(&from_endpoint, &current, &[]);
    assert_eq!(
        rows(&result.query_params),
        [
            ("q", "q_sample", "Query", false),
            ("limit", "5", "Max", true)
        ]
    );
    assert_eq!(rows(&result.path_variables), [("id", "1001", "", true)]);

    let only_rows = ctx("GET", "http://x", "x");
    let current = [CurrentRow::from_values(&[
        Value::from("page"),
        Value::from("9"),
    ])];
    let vars = [CurrentRow::from_values(&[
        Value::from("user_id"),
        Value::from(""),
        Value::Null,
        Value::Bool(false),
    ])];
    let result = resolve_swagger_sample_params(&only_rows, &current, &vars);
    assert_eq!(rows(&result.query_params), [("page", "1", "", true)]);
    assert_eq!(
        rows(&result.path_variables),
        [("user_id", "1001", "", false)]
    );
}

fn spec_from(endpoints: serde_json::Value) -> ParsedSwaggerSpec {
    from_json(
        json!({"title":"T","version":"1","baseUrl":"https://api.example.com","totalEndpoints":0,
                     "services":[{"name":"S","endpoints":endpoints}]}),
    )
}

fn found<'a>(
    parsed: &'a ParsedSwaggerSpec,
    method: &str,
    url: &str,
    name: &str,
) -> Option<&'a str> {
    find_matching_swagger_endpoint(parsed, method, url, name).map(|ep| ep.path.as_str())
}

#[test]
fn matching_avoids_prefix_collisions() {
    let parsed = spec_from(json!([
        {"name":"RootEndpoint","method":"POST","path":"/","fullUrl":"https://api.example.com/","serviceTag":"S","queryParams":[],"headers":{},"bodyType":"json","body":"{\"root\":true}"},
        {"name":"CreateUser","method":"POST","path":"/users","fullUrl":"https://api.example.com/users","serviceTag":"S","queryParams":[],"headers":{},"bodyType":"json","body":"{\"user\":true}"},
        {"name":"SearchUsers","method":"POST","path":"/users/search","fullUrl":"https://api.example.com/users/search","serviceTag":"S","queryParams":[],"headers":{},"bodyType":"json","body":"{\"search\":true}"}
    ]));
    let hit = find_matching_swagger_endpoint(
        &parsed,
        "POST",
        "https://api.example.com/users/search",
        "SearchUsers",
    )
    .unwrap();
    assert_eq!(
        (hit.name.as_str(), hit.body.as_str()),
        ("SearchUsers", "{\"search\":true}")
    );
    assert_eq!(
        found(
            &parsed,
            "post",
            "https://api.example.com/users",
            "CreateUser"
        ),
        Some("/users")
    );
    assert_eq!(
        found(
            &parsed,
            "POST",
            "https://api.example.com/users/?x=1",
            "other"
        ),
        Some("/users")
    );
}

#[test]
fn shared_operation_ids_resolve_by_url() {
    let ep = |name: &str, path: &str| {
        json!({"name":name,"operationId":name,"method":"GET","path":path,"fullUrl":format!("https://api.example.com{path}"),
               "serviceTag":"S","queryParams":[],"headers":{},"bodyType":"none","body":""})
    };
    let parsed = spec_from(json!([
        ep("List", "/client/api/v1/bank-accounts"),
        ep("List", "/client/api/v1/deal/list"),
        ep("Unique", "/client/api/v1/wallet")
    ]));
    assert_eq!(
        found(
            &parsed,
            "GET",
            "https://api.example.com/client/api/v1/deal/list",
            "List"
        ),
        Some("/client/api/v1/deal/list")
    );
    assert_eq!(
        found(&parsed, "GET", "https://api.example.com/nope", "List"),
        None
    );
    assert_eq!(
        found(&parsed, "GET", "https://api.example.com/nope", "Unique"),
        Some("/client/api/v1/wallet")
    );
    assert_eq!(
        found(&parsed, "POST", "https://api.example.com/nope", "Unique"),
        Some("/client/api/v1/wallet")
    );
}

const TEMPLATE_DOC: &str = r#"{"swagger":"2.0","host":"h","basePath":"/api","schemes":["https"],"paths":{
  "/users/{id}":{"get":{"operationId":"Get","tags":["U"],"parameters":[{"name":"id","in":"path","required":true,"type":"string"}],"responses":{"200":{"description":"ok"}}}},
  "/teams/{id}":{"get":{"operationId":"Get","tags":["T"],"parameters":[{"name":"id","in":"path","required":true,"type":"string"}],"responses":{"200":{"description":"ok"}}}}}}"#;

#[test]
fn template_fallback_includes_the_spec_base_path() {
    let parsed = parse_swagger_spec(&doc(TEMPLATE_DOC), "https://h/swagger.json", None);
    assert_eq!(
        found(&parsed, "GET", "https://h/api/users/42", "Get"),
        Some("/users/:id")
    );
    assert_eq!(
        found(&parsed, "GET", "https://h/api/teams/7", "Get"),
        Some("/teams/:id")
    );
    assert_eq!(
        found(&parsed, "GET", "{{BASE_URL}}/api/teams/7", "Get"),
        Some("/teams/:id")
    );
    assert_eq!(
        found(&parsed, "GET", "https://h/users/42", "Get"),
        Some("/users/:id")
    );
    assert_eq!(found(&parsed, "GET", "https://h/api/orgs/1", "Get"), None);
}

#[test]
fn exact_full_pathname_beats_an_earlier_template() {
    let d = doc(
        r#"{"swagger":"2.0","host":"h","basePath":"/api","schemes":["https"],"paths":{
          "/users/{id}":{"get":{"operationId":"getUser","tags":["U"],"parameters":[{"name":"id","in":"path","required":true,"type":"string"}]}},
          "/users/me":{"get":{"operationId":"me","tags":["U"]}}}}"#,
    );
    let parsed = parse_swagger_spec(&d, "https://h/swagger.json", None);
    assert_eq!(
        found(
            &parsed,
            "GET",
            "https://other/api/users/me",
            "Saved request"
        ),
        Some("/users/me")
    );
    assert_eq!(
        found(
            &parsed,
            "GET",
            "https://other/api/users/42",
            "Saved request"
        ),
        Some("/users/:id")
    );
}

#[test]
fn url_pathnames_with_templates_and_ports() {
    assert_eq!(
        extract_url_pathname("{{BASE_URL}}/client/api/v1/login"),
        "/client/api/v1/login"
    );
    assert_eq!(
        extract_url_pathname("{{BASE_URL}}/client/api/v1/login?a=1"),
        "/client/api/v1/login"
    );
    assert_eq!(extract_url_pathname("{{BASE_URL}}"), "/");
    assert_eq!(
        extract_url_pathname("http://{{HOST}}:{{PORT}}/v1/users/"),
        "/v1/users"
    );
    assert_eq!(
        extract_url_pathname("localhost:8080/client/api/v1/login"),
        "/client/api/v1/login"
    );
    assert_eq!(
        extract_url_pathname("https://api.example.com:8443/v2/orders"),
        "/v2/orders"
    );
}

#[test]
fn root_request_fields_keep_inline_enums() {
    let operation = doc(
        r#"{"requestBody":{"content":{"application/json":{"schema":{"type":"object","properties":{
          "status":{"type":"string","enum":["active","disabled"]},
          "tags":{"type":"array","items":{"type":"string","enum":["a","b"]}},
          "name":{"type":"string"}}}}}}}"#,
    );
    let spec =
        extract_swagger_specification(&operation, &doc(r#"{"openapi":"3.0.0","paths":{}}"#), &[]);
    let enum_of = |name: &str| {
        spec.request_fields
            .iter()
            .find(|f| f.name == name)
            .and_then(|f| f.enum_values.clone())
    };
    assert_eq!(
        enum_of("status"),
        Some(vec!["active".to_owned(), "disabled".into()])
    );
    assert_eq!(enum_of("tags"), Some(vec!["a".to_owned(), "b".into()]));
    assert_eq!(enum_of("name"), None);
    assert_eq!(spec.request_fields[1].kind, "string[]");
    assert_eq!(resolve_inline_enum(&doc(r##"{"$ref":"#/x"}"##)), None);
}
