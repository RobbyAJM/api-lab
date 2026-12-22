mod spec_completion {
    use crate::editor::spec::*;
    use crate::editor::Utf16;
    use crate::js::json::{parse, Value};

    fn grpc() -> Value {
        let input = parse(
            r#"{
              "requestFields": [
                {"name": "symbol", "field_type": "string"},
                {"name": "quantity", "field_type": "int32"},
                {"name": "side", "field_type": "OrderSide"},
                {"name": "address", "field_type": "Address"},
                {"name": "legs", "field_type": "Leg[]"},
                {"name": "tags", "field_type": "string[]"},
                {"name": "sides", "field_type": "OrderSide[]"},
                {"name": "routing", "field_type": "OneOf"}
              ],
              "schemas": {
                "trading.v1.Address": [
                  {"name": "street", "field_type": "string"},
                  {"name": "city", "field_type": "string"},
                  {"name": "country", "field_type": "Country"}
                ],
                "Address": [
                  {"name": "street", "field_type": "string"},
                  {"name": "city", "field_type": "string"},
                  {"name": "country", "field_type": "Country"}
                ],
                "Leg": [
                  {"name": "leg_id", "field_type": "string"},
                  {"name": "side", "field_type": "OrderSide"},
                  {"name": "ratio", "field_type": "double"}
                ]
              }
            }"#,
        )
        .unwrap();
        let mut model = grpc_model(&input).unwrap();
        let enums = parse(
            r#"{"OrderSide": ["ORDER_SIDE_UNSPECIFIED", "BUY", "SELL"], "Country": ["US", "SG", "ID"]}"#,
        );
        if let Value::Object(o) = &mut model {
            o.insert("enums", enums.unwrap());
        }
        model
    }

    fn http() -> Value {
        parse(
            r#"{
              "fields": [
                {"name": "name", "type": "string", "required": true, "description": "Display name"},
                {"name": "status", "type": "string", "enum": ["active", "disabled"]},
                {"name": "role", "type": "Role"},
                {"name": "owner", "type": "User"},
                {"name": "members", "type": "User[]"}
              ],
              "schemas": {"User": [{"name": "id", "type": "int64"}, {"name": "email", "type": "string"}]},
              "enums": {"Role": ["admin", "viewer"]},
              "style": "openapi"
            }"#,
        )
        .unwrap()
    }

    fn labels(items: &[CompletionItem]) -> Vec<&str> {
        items.iter().map(|i| i.label.as_str()).collect()
    }

    fn names(fields: &[Value]) -> Vec<&str> {
        fields
            .iter()
            .filter_map(|f| f.get("name").and_then(Value::as_str))
            .collect()
    }

    fn key(name: &str) -> PathSegment {
        PathSegment::Key(name.to_owned())
    }

    /// `|` marks the caret.
    fn ctx_at(marked: &str) -> (String, usize, Option<JsonContext>) {
        let cursor = marked.find('|').unwrap();
        let text = marked.replacen('|', "", 1);
        let ctx = analyze_json_context(&text, cursor).unwrap();
        (text, cursor, ctx)
    }

    fn ctx(marked: &str) -> JsonContext {
        ctx_at(marked).2.unwrap()
    }

    fn field<'a>(model: &'a Value, name: &str) -> &'a Value {
        model
            .get("fields")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .find(|f| f.get("name").and_then(Value::as_str) == Some(name))
            .unwrap()
    }

    #[test]
    fn parses_repeated_and_array_types() {
        let t = |raw: &str| {
            let SpecType { base, repeated } = parse_spec_type(raw);
            (base, repeated)
        };
        assert_eq!(t("Leg[]"), ("Leg".to_owned(), true));
        assert_eq!(t("repeated string"), ("string".to_owned(), true));
        assert_eq!(t("REPEATED\t Order"), ("Order".to_owned(), true));
        assert_eq!(t("repeatedX"), ("repeatedX".to_owned(), false));
        assert_eq!(t("int32"), ("int32".to_owned(), false));
        assert_eq!(t("array"), (String::new(), true));
        assert_eq!(t(" Item [] "), ("Item".to_owned(), true));
        assert_eq!(t(""), (String::new(), false));
    }

    #[test]
    fn formats_proto_style_types() {
        let m = grpc();
        let f = |name: &str| format_field_type(field(&m, name), &m);
        assert_eq!(f("symbol"), "string");
        assert_eq!(f("quantity"), "int32");
        assert_eq!(f("side"), "enum OrderSide");
        assert_eq!(f("address"), "message Address");
        assert_eq!(f("legs"), "repeated message Leg");
        assert_eq!(f("tags"), "repeated string");
        assert_eq!(f("sides"), "repeated enum OrderSide");
        assert_eq!(f("routing"), "oneof");
    }

    #[test]
    fn formats_openapi_style_types() {
        let m = http();
        let f = |name: &str| format_field_type(field(&m, name), &m);
        assert_eq!(f("status"), "enum");
        assert_eq!(f("role"), "enum Role");
        assert_eq!(f("owner"), "object User");
        assert_eq!(f("members"), "object User[]");
    }

    #[test]
    fn schema_and_enum_lookup_tries_qualified_and_short_names() {
        let m = parse(
            r#"{"fields": [], "schemas": {"Order": [{"name": "id"}], ".pkg.Item": [{"name": "sku"}]},
                "enums": {"Side": ["BUY"], "kind": ["A", "B"], "Empty": []}}"#,
        )
        .unwrap();
        let f = |json: &str| parse(json).unwrap();
        assert_eq!(
            names(field_schema(&f(r#"{"name": "o", "type": "pkg.v1.Order"}"#), &m).unwrap()),
            ["id"]
        );
        assert_eq!(
            names(field_schema(&f(r#"{"name": "i", "type": "pkg.Item"}"#), &m).unwrap()),
            ["sku"]
        );
        assert!(field_schema(&f(r#"{"name": "x", "type": "OneOf"}"#), &m).is_none());
        assert_eq!(
            field_enum(&f(r#"{"name": "s", "type": "a.b.Side"}"#), &m),
            Some(vec!["BUY".to_owned()])
        );
        // A bare `enum` type falls back to the enum named like the field.
        assert_eq!(
            field_enum(&f(r#"{"name": "kind", "type": "enum"}"#), &m).unwrap(),
            ["A", "B"]
        );
        // An empty hit does not fall through to the short name.
        assert_eq!(
            field_enum(&f(r#"{"name": "e", "type": "Empty"}"#), &m),
            None
        );
        // The field's own values win and are stringified.
        assert_eq!(
            field_enum(
                &f(r#"{"name": "n", "type": "Side", "enum": [1, null, true]}"#),
                &m
            )
            .unwrap(),
            ["1", "null", "true"]
        );
    }

    #[test]
    fn resolves_fields_through_nested_messages_and_arrays() {
        let m = grpc();
        assert_eq!(
            names(fields_at_path(&m, &[key("address")]).unwrap()),
            ["street", "city", "country"]
        );
        assert_eq!(
            names(fields_at_path(&m, &[key("legs"), PathSegment::Index(0)]).unwrap()),
            ["leg_id", "side", "ratio"]
        );
        assert_eq!(
            names(fields_at_path(&m, &[PathSegment::Index(2)]).unwrap())[..2],
            ["symbol", "quantity"]
        );
        assert!(fields_at_path(&m, &[key("symbol")]).is_none());
        assert!(fields_at_path(&m, &[key("nope")]).is_none());
        let side = field_at_path(&m, &[key("legs"), PathSegment::Index(1), key("side")]).unwrap();
        assert_eq!(side.get("name").and_then(Value::as_str), Some("side"));
        let sides = field_at_path(&m, &[key("sides"), PathSegment::Index(3)]).unwrap();
        assert_eq!(sides.get("name").and_then(Value::as_str), Some("sides"));
        assert!(field_at_path(&m, &[PathSegment::Index(0)]).is_none());
    }

    #[test]
    fn key_position_inside_a_partially_typed_quoted_key() {
        let JsonContext::Key {
            path,
            prefix,
            existing_keys,
            ..
        } = ctx("{\n  \"symbol\": \"AAPL\",\n  \"qu|\"\n}")
        else {
            panic!("expected a key context");
        };
        assert!(path.is_empty());
        assert_eq!(prefix, "qu");
        assert!(existing_keys.contains(&"symbol".to_owned()));
    }

    #[test]
    fn bare_keys_and_empty_key_slots() {
        let JsonContext::Key {
            prefix,
            replace_start,
            replace_end,
            ..
        } = ctx(r#"{ "symbol": "x", si| }"#)
        else {
            panic!("expected a key context");
        };
        assert_eq!(
            (prefix.as_str(), replace_start, replace_end),
            ("si", 17, 19)
        );
        let JsonContext::Key {
            prefix,
            replace_start,
            replace_end,
            ..
        } = ctx(r#"{ "symbol": "x", | }"#)
        else {
            panic!("expected a key context");
        };
        assert_eq!((prefix.as_str(), replace_start, replace_end), ("", 17, 17));
    }

    #[test]
    fn existing_keys_include_later_keys_but_not_the_typed_one() {
        let JsonContext::Key {
            mut existing_keys, ..
        } = ctx(r#"{ "a|", "quantity": 1, "address": { "city": "x" }, "side": "BUY" }"#)
        else {
            panic!("expected a key context");
        };
        existing_keys.sort();
        assert_eq!(existing_keys, ["address", "quantity", "side"]);
    }

    #[test]
    fn nested_object_and_array_paths() {
        let JsonContext::Key {
            path,
            existing_keys,
            ..
        } = ctx(r#"{ "address": { "street": "1 Main", "c| } }"#)
        else {
            panic!("expected a key context");
        };
        assert_eq!(path, [key("address")]);
        assert_eq!(existing_keys, ["street"]);
        let JsonContext::Key { path, .. } = ctx(r#"{ "legs": [ { "leg_id": "a" }, { "| } ] }"#)
        else {
            panic!("expected a key context");
        };
        assert_eq!(path, [key("legs"), PathSegment::Index(1)]);
    }

    #[test]
    fn value_positions() {
        let JsonContext::Value { path, prefix, .. } = ctx(r#"{ "side": "B|" }"#) else {
            panic!()
        };
        assert_eq!((path, prefix.as_str()), (vec![key("side")], "B"));
        let JsonContext::Value { prefix, .. } = ctx(r#"{ "side": | }"#) else {
            panic!()
        };
        assert_eq!(prefix, "");
        let JsonContext::Value { path, prefix, .. } = ctx(r#"{ "address": { "country": S| } }"#)
        else {
            panic!()
        };
        assert_eq!(
            (path, prefix.as_str()),
            (vec![key("address"), key("country")], "S")
        );
        let JsonContext::Value {
            path, key: owner, ..
        } = ctx(r#"{ "sides": ["BUY", "| ] }"#)
        else {
            panic!()
        };
        assert_eq!(path, [key("sides"), PathSegment::Index(1)]);
        assert_eq!(owner.as_deref(), Some("sides"));
    }

    #[test]
    fn nothing_in_comments_after_values_or_outside_containers() {
        for marked in [
            "{ // \"si|\n }",
            r#"{ "a": 1 | }"#,
            "|{ }",
            r#"{ "a"| : 1 }"#,
            "{ /* x| */ }",
            r#"{ "a": {{V|AR}} }"#,
        ] {
            assert_eq!(ctx_at(marked).2, None, "{marked}");
        }
    }

    #[test]
    fn template_variables_are_values() {
        let JsonContext::Key { existing_keys, .. } = ctx(r#"{ "quantity": {{QTY}}, "s| }"#) else {
            panic!()
        };
        assert_eq!(existing_keys, ["quantity"]);
        // Whitespace inside braces is not a template variable: `{` opens an object.
        let JsonContext::Key { path, .. } = ctx(r#"{ "q": {{ x| }"#) else {
            panic!()
        };
        assert_eq!(path, [key("q"), key("")]);
    }

    #[test]
    fn an_invalid_key_after_the_caret_is_an_error_like_json_parse() {
        assert!(analyze_json_context(r#"{ "a", "b\x": 1 }"#, 3).is_err());
        // Before the caret it is unquoted leniently.
        let (_, _, found) = ctx_at(r#"{ "b\x": 1, "|" }"#);
        let Some(JsonContext::Key { existing_keys, .. }) = found else {
            panic!()
        };
        assert_eq!(existing_keys, [r"b\x"]);
    }

    #[test]
    fn offsets_are_utf16_units() {
        let text = "{ \"😀\": 1, \"s\" }";
        let caret = "{ \"😀\": 1, \"s".encode_utf16().count();
        let Some(JsonContext::Key {
            replace_start,
            replace_end,
            existing_keys,
            ..
        }) = analyze_json_context(text, caret).unwrap()
        else {
            panic!("expected a key context")
        };
        // The quoted key spans units 11..14; the emoji before it is two units.
        assert_eq!((replace_start, replace_end), (11, 14));
        assert_eq!(existing_keys, ["😀"]);
    }

    #[test]
    fn suggests_unused_fields_prefix_matches_first() {
        let m = grpc();
        let items = json_completions(&m, &ctx(r#"{ "symbol": "x", "s| }"#));
        assert_eq!(labels(&items), ["side", "sides", "address", "legs", "tags"]);
        assert_eq!(items[0].detail.as_deref(), Some("enum OrderSide"));
        assert_eq!(items[0].kind, "field");
    }

    #[test]
    fn suggests_nested_fields_and_enum_values() {
        let m = grpc();
        let nested = json_completions(&m, &ctx(r#"{ "legs": [{ "| }] }"#));
        assert_eq!(labels(&nested), ["leg_id", "side", "ratio"]);
        assert_eq!(nested[2].detail.as_deref(), Some("double"));
        let values = json_completions(&m, &ctx(r#"{ "legs": [{ "side": "S|" }] }"#));
        assert_eq!(labels(&values), ["SELL", "ORDER_SIDE_UNSPECIFIED"]);
        assert_eq!(
            (values[0].kind, values[0].detail.as_deref()),
            ("enum", Some("OrderSide"))
        );
        assert!(json_completions(&m, &ctx(r#"{ "symbol": "A|" }"#)).is_empty());
        // Nothing left when the only match is already typed.
        assert!(json_completions(&m, &ctx(r#"{ "side": "SELL|" }"#)).is_empty());
    }

    #[test]
    fn inserts_keys_and_values() {
        let apply = |marked: &str, label: &str| {
            let (text, _, found) = ctx_at(marked);
            let edit = apply_json_completion(&text, &found.unwrap(), label);
            let units = Utf16::new(&edit.text);
            format!(
                "{}|{}",
                units.slice(0, edit.cursor),
                units.slice(edit.cursor, units.len())
            )
        };
        assert_eq!(
            apply("{\n  \"qu|\"\n}", "quantity"),
            "{\n  \"quantity\": |\n}"
        );
        assert_eq!(apply("{ sy| }", "symbol"), r#"{ "symbol": | }"#);
        assert_eq!(apply(r#"{ "sy|": 1 }"#, "symbol"), r#"{ "symbol": |1 }"#);
        assert_eq!(apply(r#"{ "sy|"	:	1 }"#, "symbol"), "{ \"symbol\": |1 }");
        assert_eq!(apply(r#"{ "side": "B|" }"#, "BUY"), r#"{ "side": "BUY"| }"#);
        assert_eq!(apply(r#"{ "side": | }"#, "SELL"), r#"{ "side": "SELL"| }"#);
        assert_eq!(
            apply(r#"{ "side": | }"#, "a\"😀"),
            r#"{ "side": "a\"😀"| }"#
        );
    }

    #[test]
    fn keys_after_stop_at_the_closing_brace_and_skip_nested_keys() {
        let text = Utf16::new(r#""a": { "inner": 1 }, "b": [ { "x": 2 } ] }, "outer": 3"#);
        assert_eq!(object_keys_after(&text, 0).unwrap(), ["a", "b"]);
        let commented = Utf16::new("// \"x\": 1\n /* \"y\": 2 */ \"z\" : 3");
        assert_eq!(object_keys_after(&commented, 0).unwrap(), ["z"]);
    }

    #[test]
    fn string_literals_parse_like_json_parse() {
        let p = |s: &str| parse_string_literal(&s.encode_utf16().collect::<Vec<_>>());
        assert_eq!(p(r#""a\"b\\c\/\n\u00fc""#).unwrap(), "a\"b\\c/\nü");
        assert_eq!(p(r#""\ud83d\ude00""#).unwrap(), "😀");
        for bad in [r#""\x""#, "\"tab\t\"", r#""\u12""#, r#""abc"#, r#""a"b""#] {
            assert!(p(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn filters_prefix_before_substring() {
        assert_eq!(
            filter_labels(&["created_at", "id", "status_id"], "id", 50),
            [1, 2]
        );
        assert_eq!(
            filter_labels(&["created_at", "id", "status_id"], "", 50),
            [0, 1, 2]
        );
        assert_eq!(filter_labels(&["ID", "aid", "Idx"], "id", 50), [0, 2, 1]);
        assert_eq!(filter_labels(&["a", "ab", "abc"], "a", 2), [0, 1]);
        assert!(filter_labels(&["exact", "other"], "exact", 50).is_empty());
        assert_eq!(filter_labels(&["Exact"], "exact", 50), [0]);
    }

    #[test]
    fn flat_suggestions_exclude_used_names_and_list_enum_values() {
        let m = http();
        let names = flat_field_names(&m, "", &["name".to_owned()]);
        assert_eq!(labels(&names), ["status", "role", "owner", "members"]);
        assert_eq!(names[1].detail.as_deref(), Some("enum Role"));
        let typing = flat_field_names(&m, "na", &["na".to_owned()]);
        assert_eq!(labels(&typing), ["name"]);
        assert_eq!(
            (typing[0].required, typing[0].description.as_deref()),
            (Some(true), Some("Display name"))
        );
        assert_eq!(
            labels(&flat_enum_values(&m, "status")),
            ["active", "disabled"]
        );
        assert_eq!(labels(&flat_enum_values(&m, "role")), ["admin", "viewer"]);
        assert!(flat_enum_values(&m, "name").is_empty());
        assert!(flat_enum_values(&m, "").is_empty());
    }

    #[test]
    fn derives_schemas_and_enum_types_from_a_sample() {
        let payload = parse(r#"{"side": "BUY", "qty": 1, "price": 1.5, "ok": true, "address": {"city": "x"}, "legs": [{"ratio": 1}], "tags": []}"#).unwrap();
        let enums = parse(r#"{"OrderSide": ["BUY", "SELL"]}"#).unwrap();
        let mut model = model_from_sample(&payload, Some(&enums), "proto");
        if let Value::Object(o) = &mut model {
            o.insert("enums", enums);
        }
        let fields = model.get("fields").and_then(Value::as_array).unwrap();
        let types: Vec<(String, String)> = fields
            .iter()
            .map(|f| {
                (
                    f.get("name").unwrap().to_display(),
                    format_field_type(f, &model),
                )
            })
            .collect();
        let expected = [
            ("side", "enum OrderSide"),
            ("qty", "int32"),
            ("price", "double"),
            ("ok", "bool"),
            ("address", "message Address"),
            ("legs", "repeated message Legs"),
            ("tags", "repeated any"),
        ];
        assert_eq!(types, expected.map(|(a, b)| (a.to_owned(), b.to_owned())));
        assert_eq!(
            names(fields_at_path(&model, &[key("legs"), PathSegment::Index(0)]).unwrap()),
            ["ratio"]
        );
    }

    #[test]
    fn sample_type_names_are_pascal_case_and_unique() {
        let payload = parse(r#"{"order_line-item x": {"a": {}}, "a": {"b": 1}}"#).unwrap();
        let model = model_from_sample(&payload, None, "openapi");
        let schemas: Vec<String> = model
            .get("schemas")
            .unwrap()
            .entries()
            .into_iter()
            .map(|(k, _)| k)
            .collect();
        // Nested schemas are recorded before their parent.
        assert_eq!(schemas, ["A", "OrderLineItemX", "A2"]);
        // A string in two enums is not typed as either.
        let enums = parse(r#"{"X": ["BUY"], "Y": ["BUY"]}"#).unwrap();
        let ambiguous =
            model_from_sample(&parse(r#"{"s": "BUY"}"#).unwrap(), Some(&enums), "proto");
        assert_eq!(
            ambiguous
                .get("fields")
                .unwrap()
                .member("0")
                .unwrap()
                .get("type")
                .unwrap()
                .as_str(),
            Some("string")
        );
    }

    #[test]
    fn grpc_model_falls_back_to_the_sample_payload() {
        assert!(grpc_model(&parse("{}").unwrap()).is_none());
        let m = grpc_model(&parse(r#"{"samplePayload": {"a": 1}}"#).unwrap()).unwrap();
        assert_eq!(
            names(m.get("fields").and_then(Value::as_array).unwrap()),
            ["a"]
        );
        assert!(
            grpc_model(&parse(r#"{"requestFields": [], "samplePayload": []}"#).unwrap()).is_none()
        );
    }

    #[test]
    fn caret_line_and_column() {
        assert_eq!(caret_line_column("{\n  \"ab", 7, 2), (1, 5));
        assert_eq!(caret_line_column("\tx", 2, 4), (0, 5));
        assert_eq!(caret_line_column("a\t", 2, 4), (0, 4));
        // Columns count code points; offsets count UTF-16 units.
        assert_eq!(caret_line_column("😀x", 3, 2), (0, 2));
        assert_eq!(caret_line_column("ab\ncd", 99, 2), (1, 2));
    }
}

mod script_completion {
    use crate::editor::script::*;
    use crate::editor::spec::CompletionItem;
    use crate::editor::Utf16;

    const ALL_CONTEXTS: [&str; 9] = [
        "http-pre",
        "http-before-response",
        "http-post",
        "grpc-pre",
        "grpc-before-response",
        "grpc-post",
        "workflow-script",
        "workflow-evaluate",
        "workflow-display",
    ];

    /// Completes `src` where `|` marks the caret.
    fn complete(src: &str, context: &str, vars: &[&str]) -> (String, Option<ScriptCompletions>) {
        let cursor = src.find('|').unwrap();
        let text = src.replacen('|', "", 1);
        let vars: Vec<String> = vars.iter().map(|v| (*v).to_owned()).collect();
        let result = completions(&text, cursor, context, &vars, builtin_catalog());
        (text, result)
    }

    fn labels(src: &str, context: &str) -> Option<Vec<String>> {
        labels_with(src, context, &[])
    }

    fn labels_with(src: &str, context: &str, vars: &[&str]) -> Option<Vec<String>> {
        complete(src, context, vars)
            .1
            .map(|r| r.items.into_iter().map(|i| i.label).collect())
    }

    fn member_paths(parent: &str, context: &str) -> Vec<&'static str> {
        members(parent, context, builtin_catalog())
            .into_iter()
            .map(|e| e.path.as_str())
            .collect()
    }

    fn has(list: &Option<Vec<String>>, label: &str) -> bool {
        list.as_ref().is_some_and(|l| l.iter().any(|x| x == label))
    }

    #[test]
    fn every_entry_parent_exists_in_each_of_its_contexts() {
        for entry in builtin_catalog() {
            let Some(dot) = entry.path.rfind('.') else {
                continue;
            };
            let parent = &entry.path[..dot];
            // `pm.expect()` is the call result of the `pm.expect` method.
            let lookup = parent.strip_suffix("()").unwrap_or(parent);
            let contexts: Vec<&str> = entry.contexts.as_ref().map_or(ALL_CONTEXTS.to_vec(), |c| {
                c.iter().map(String::as_str).collect()
            });
            for ctx in contexts {
                assert!(
                    find_entry(lookup, ctx, builtin_catalog()).is_some(),
                    "{} has no parent {lookup} in {ctx}",
                    entry.path
                );
            }
        }
    }

    #[test]
    fn entries_have_signature_doc_and_known_contexts() {
        for entry in builtin_catalog() {
            assert!(!entry.signature.trim().is_empty(), "{}", entry.path);
            assert!(!entry.doc.trim().is_empty(), "{}", entry.path);
            for ctx in entry.contexts.iter().flatten() {
                assert!(
                    ALL_CONTEXTS.contains(&ctx.as_str()),
                    "{}: {ctx}",
                    entry.path
                );
            }
        }
    }

    #[test]
    fn pm_members_depend_on_context() {
        let names = |ctx| member_paths("pm", ctx);
        assert!(names("http-pre").contains(&"pm.request"));
        assert!(!names("http-pre").contains(&"pm.response"));
        assert!(names("http-post").contains(&"pm.response"));
        assert!(names("workflow-evaluate").contains(&"pm.response"));
        assert!(!names("workflow-evaluate").contains(&"pm.request"));
        for p in ["pm.environment", "pm.expect", "pm.test", "pm.variables"] {
            assert!(names("http-post").contains(&p), "{p}");
        }
    }

    #[test]
    fn http_and_grpc_request_members() {
        let http = member_paths("pm.request", "http-pre");
        let grpc = member_paths("pm.request", "grpc-pre");
        assert!(http.contains(&"pm.request.headers") && !http.contains(&"pm.request.metadata"));
        assert!(grpc.contains(&"pm.request.metadata") && grpc.contains(&"pm.request.payload"));
        assert!(!grpc.contains(&"pm.request.headers"));
        assert!(grpc.contains(&"pm.request.body"));
    }

    #[test]
    fn pre_request_override_members() {
        let req = member_paths("pm.request", "http-pre");
        for p in [
            "pm.request.method",
            "pm.request.url",
            "pm.request.bodyType",
            "pm.request.body",
        ] {
            assert!(req.contains(&p), "{p}");
        }
        let body = member_paths("pm.request.body", "http-pre");
        for p in [
            "pm.request.body.raw",
            "pm.request.body.mode",
            "pm.request.body.update",
        ] {
            assert!(body.contains(&p), "{p}");
        }
        let headers = member_paths("pm.request.headers", "http-pre");
        for m in ["upsert", "add", "remove", "get", "set"] {
            assert!(
                headers.contains(&format!("pm.request.headers.{m}").as_str()),
                "{m}"
            );
        }
        let meta = member_paths("pm.request.metadata", "grpc-pre");
        for m in ["upsert", "add", "remove"] {
            assert!(
                meta.contains(&format!("pm.request.metadata.{m}").as_str()),
                "{m}"
            );
        }
    }

    #[test]
    fn request_url_query_api() {
        let url = member_paths("pm.request.url", "http-pre");
        for m in ["query", "getQueryString", "getPath"] {
            assert!(url.contains(&format!("pm.request.url.{m}").as_str()), "{m}");
        }
        let query = member_paths("pm.request.url.query", "http-pre");
        for m in [
            "all", "get", "toObject", "add", "upsert", "remove", "clear", "count",
        ] {
            assert!(
                query.contains(&format!("pm.request.url.query.{m}").as_str()),
                "{m}"
            );
        }
    }

    #[test]
    fn context_and_replace_in_exist_in_request_phases() {
        for ctx in ["http-pre", "http-before-response", "http-post", "grpc-pre"] {
            assert!(member_paths("pm", ctx).contains(&"pm.context"), "{ctx}");
            assert!(
                member_paths("pm.variables", ctx).contains(&"pm.variables.replaceIn"),
                "{ctx}"
            );
        }
        assert!(!member_paths("pm", "workflow-evaluate").contains(&"pm.context"));
    }

    #[test]
    fn before_response_exposes_a_writable_response() {
        let pm = member_paths("pm", "http-before-response");
        for p in ["pm.response", "pm.request", "pm.test"] {
            assert!(pm.contains(&p), "{p}");
        }
        let response = member_paths("pm.response", "http-before-response");
        assert!(
            response.contains(&"pm.response.setBody") && response.contains(&"pm.response.body")
        );
        let headers = member_paths("pm.response.headers", "http-before-response");
        for m in ["upsert", "set", "remove", "get"] {
            assert!(
                headers.contains(&format!("pm.response.headers.{m}").as_str()),
                "{m}"
            );
        }
        assert!(
            member_paths("pm.response", "grpc-before-response").contains(&"pm.response.metadata")
        );
        // After Response keeps pm.response read-only.
        assert!(!member_paths("pm.response", "http-post").contains(&"pm.response.setBody"));
        assert!(!member_paths("pm.response.headers", "http-post")
            .contains(&"pm.response.headers.upsert"));
        assert!(
            member_paths("pm.response.headers", "http-post").contains(&"pm.response.headers.get")
        );
    }

    #[test]
    fn any_context_dedupes_labels() {
        let methods = member_paths("pm.request", "any")
            .into_iter()
            .filter(|p| *p == "pm.request.method")
            .count();
        assert_eq!(methods, 1);
    }

    #[test]
    fn language_chains_collapse() {
        assert_eq!(
            normalize_path("pm.expect().to.not.be", "http-post"),
            "pm.expect()"
        );
        assert_eq!(
            normalize_path("pm.expect().to.not.be", "workflow-evaluate"),
            "pm.expect().to.be"
        );
        assert_eq!(
            normalize_path("pm.response.to.not.have", "http-post"),
            "pm.response.to"
        );
        assert_eq!(
            normalize_path("pm.environment", "http-post"),
            "pm.environment"
        );
        assert_eq!(normalize_path("pm.expect()x", "http-post"), "pm.expect()x");
    }

    #[test]
    fn signature_types() {
        assert_eq!(
            signature_type("get(key: string): string | undefined", EntryKind::Method),
            "string | undefined"
        );
        assert_eq!(signature_type("above(n: number)", EntryKind::Method), "fn");
        assert_eq!(
            signature_type("code: number", EntryKind::Property),
            "number"
        );
        assert_eq!(
            signature_type("pm.response", EntryKind::Namespace),
            "namespace"
        );
        assert_eq!(signature_type("console", EntryKind::Global), "global");
        assert_eq!(signature_type("not", EntryKind::Property), "");
    }

    #[test]
    fn a_replacement_catalog_is_used_as_given() {
        let mut catalog = builtin_catalog().to_vec();
        catalog.push(Entry {
            path: "pm.sandbox".into(),
            kind: EntryKind::Namespace,
            signature: "pm.sandbox".into(),
            doc: "Test API.".into(),
            contexts: Some(vec!["workflow-evaluate".into()]),
        });
        catalog.push(Entry {
            path: "pm.sandbox.display".into(),
            kind: EntryKind::Namespace,
            signature: "display".into(),
            doc: "Display.".into(),
            contexts: Some(vec!["workflow-evaluate".into()]),
        });
        let run = |src: &str, ctx: &str, catalog: &[Entry]| {
            let cursor = src.find('|').unwrap();
            completions(&src.replacen('|', "", 1), cursor, ctx, &[], catalog)
                .map(|r| r.items.into_iter().map(|i| i.label).collect::<Vec<_>>())
        };
        assert_eq!(
            run("pm.sandbox.|", "workflow-evaluate", &catalog),
            Some(vec!["display".to_owned()])
        );
        assert!(!run("pm.|", "http-pre", &catalog)
            .unwrap()
            .contains(&"sandbox".to_owned()));
        assert_eq!(
            run("pm.sandbox.|", "workflow-evaluate", builtin_catalog()),
            None
        );
    }

    #[test]
    fn workflow_variables_in_workflow_contexts_only() {
        assert_eq!(
            labels("pm.workflow.|", "workflow-script"),
            Some(vec!["variables".to_owned()])
        );
        assert_eq!(
            labels("pm.workflow.variables.|", "workflow-evaluate").unwrap(),
            ["get", "set", "has", "toObject"]
        );
        assert_eq!(
            labels_with(
                "pm.workflow.variables.set('|",
                "workflow-script",
                &["counter"]
            )
            .unwrap(),
            ["counter"]
        );
        assert!(!has(&labels("pm.|", "http-pre"), "workflow"));
        assert!(has(&labels("pm.|", "workflow-script"), "workflow"));
    }

    #[test]
    fn scan_state_tracks_strings_templates_and_comments() {
        let state = |text: &str, offset: usize| scan_state(&Utf16::new(text), offset);
        assert_eq!(state("const a = \"x", 12), (Mode::Str(b'"'), Some(10)));
        assert_eq!(state("const a = \"x\"; b", 16), (Mode::Code, None));
        assert_eq!(state("// pm.", 6).0, Mode::LineComment);
        assert_eq!(state("/* pm.", 6).0, Mode::BlockComment);
        assert_eq!(state("/* pm. */ pm.", 13).0, Mode::Code);
        assert_eq!(state("`a ${pm.", 8).0, Mode::Code);
        assert_eq!(state("`a ${ {x:1} } b", 15).0, Mode::Str(b'`'));
        assert_eq!(state("'it\\'s", 6).0, Mode::Str(b'\''));
        assert_eq!(state("'a\nb", 4).0, Mode::Code);
    }

    #[test]
    fn member_chains() {
        let chain = |text: &str, dot: usize| read_member_chain(&Utf16::new(text), dot);
        assert_eq!(chain("pm.response.", 11).as_deref(), Some("pm.response"));
        assert_eq!(
            chain("pm.expect(body.items[0]).to.", 27).as_deref(),
            Some("pm.expect().to")
        );
        assert_eq!(
            chain("pm.expect(')', \"(\").to.", 22).as_deref(),
            Some("pm.expect().to")
        );
        assert_eq!(
            chain("pm . environment .", 17).as_deref(),
            Some("pm.environment")
        );
        assert_eq!(chain("pm?.response?.", 13).as_deref(), Some("pm.response"));
        assert_eq!(chain("arr[0].", 6), None);
        assert_eq!(chain("x).", 2), None);
        assert_eq!(chain("1a.", 2), None);
    }

    #[test]
    fn member_completion_ranks_and_ranges() {
        let (text, result) = complete("pm.res|", "http-post", &[]);
        let result = result.unwrap();
        assert_eq!(result.kind, "member");
        assert_eq!(
            (result.items[0].label.as_str(), result.items[0].kind),
            ("response", "namespace")
        );
        assert_eq!(
            (result.replace_start, result.replace_end, text.as_str()),
            (3, 6, "pm.res")
        );
        // "e" prefixes environment/expect; "test" only contains it.
        let l = labels("pm.e|", "http-post").unwrap();
        assert_eq!(l[..2], ["environment", "expect"]);
        assert!(l.iter().position(|x| x == "test").unwrap() > 1);
        let (_, range) = complete("pm.envi|ronment.get", "http-pre", &[]);
        let range = range.unwrap();
        assert_eq!((range.replace_start, range.replace_end), (3, 14));
    }

    #[test]
    fn member_completion_by_context() {
        assert!(!has(&labels("pm.|", "http-pre"), "response"));
        assert!(has(&labels("pm.|", "http-pre"), "request"));
        let (_, result) = complete("pm.environment.|", "http-pre", &[]);
        let items = result.unwrap().items;
        let get = items.iter().find(|i| i.label == "get").unwrap();
        assert_eq!(get.kind, "method");
        assert_eq!(
            get.signature.as_deref(),
            Some("get(key: string): string | undefined")
        );
        assert!(get.description.is_some());
        assert_eq!(get.detail.as_deref(), Some("string | undefined"));
    }

    #[test]
    fn expect_and_response_chains() {
        let hook = labels("pm.expect(x).to.be.|", "http-post");
        assert!(has(&hook, "equal") && has(&hook, "above"));
        assert_eq!(
            labels("pm.expect(x).to.|", "workflow-evaluate").unwrap(),
            ["not", "equal", "eql", "include", "be", "have"]
        );
        assert_eq!(
            labels("pm.expect(x).to.not.have.|", "workflow-evaluate").unwrap(),
            ["property", "lengthOf"]
        );
        assert!(has(&labels("pm.response.to.have.|", "http-post"), "status"));
        assert_eq!(labels("pm.response.to.|", "workflow-evaluate"), None);
        assert!(has(
            &labels("request.http.|", "workflow-evaluate"),
            "status"
        ));
        assert_eq!(labels("request.|", "http-pre"), None);
    }

    #[test]
    fn nothing_for_unknown_chains_comments_and_numbers() {
        for src in ["foo.|", "// pm.|", "const x = 1.|", "'pm.|", "/* pm.| */"] {
            assert_eq!(labels(src, "any"), None, "{src}");
        }
        assert_eq!(labels("pm.response.json().|", "http-post"), None);
        assert!(labels("a1.|", "any").is_none());
        assert!(labels("x = 9.|", "any").is_none());
    }

    #[test]
    fn root_completion() {
        let pre = labels("|", "http-pre");
        assert!(has(&pre, "pm") && has(&pre, "console"));
        assert!(!has(&pre, "response") && !has(&pre, "prev"));
        let evaluate = labels("|", "workflow-evaluate");
        assert!(has(&evaluate, "prev") && has(&evaluate, "nodes"));
        assert_eq!(labels("con|", "http-post").unwrap(), ["console"]);
        assert!(complete("const res|", "http-post", &[]).1.is_none());
        assert!(complete("function res|", "http-post", &[]).1.is_none());
        assert!(complete("x = res|", "http-post", &[]).1.is_some());
        assert!(complete("a.const res|", "http-post", &[]).1.is_some());
        assert!(complete("9x|", "any", &[]).1.is_none());
    }

    #[test]
    fn variable_names_inside_variable_calls() {
        let vars = ["BASE_URL", "API_KEY", "AUTH_TOKEN", "API_KEY"];
        let (_, result) = complete("pm.environment.get('A|')", "http-pre", &vars);
        let result = result.unwrap();
        assert_eq!(result.kind, "variable");
        let names: Vec<&str> = result.items.iter().map(|i| i.label.as_str()).collect();
        assert_eq!(names, ["API_KEY", "AUTH_TOKEN", "BASE_URL"]);
        assert_eq!((result.replace_start, result.replace_end), (20, 21));
        assert_eq!(
            labels_with("pm.variables.set(\"|", "http-pre", &vars).unwrap(),
            ["API_KEY", "AUTH_TOKEN", "BASE_URL"]
        );
        assert_eq!(
            labels_with("pm . workflow . variables . has ( `|", "any", &["x"]).unwrap(),
            ["x"]
        );
        assert_eq!(
            labels_with("pm.collectionVariables.get('|", "http-pre", &vars).unwrap(),
            ["API_KEY", "AUTH_TOKEN", "BASE_URL"]
        );
        assert_eq!(labels_with("console.log('|')", "http-pre", &vars), None);
        assert_eq!(
            labels_with("xpm.environment.get('|')", "http-pre", &vars),
            None
        );
        assert_eq!(
            labels_with("$pm.environment.get('|')", "http-pre", &vars).map(|l| l.len()),
            Some(3)
        );
        assert_eq!(
            labels_with("pm.environment.get(`a\nb|", "http-pre", &vars),
            None
        );
        assert_eq!(
            labels_with("pm.environment.get(`${a}b|", "http-pre", &vars),
            None
        );
        assert_eq!(labels("pm.environment.get('|')", "http-pre"), Some(vec![]));
    }

    #[test]
    fn applying_methods_properties_and_variables() {
        let apply = |src: &str, label: &str, ctx: &str, vars: &[&str]| {
            let (text, result) = complete(src, ctx, vars);
            let result = result.unwrap();
            let item: &CompletionItem = result.items.iter().find(|i| i.label == label).unwrap();
            let edit = apply_completion(
                &text,
                result.replace_start,
                result.replace_end,
                &item.label,
                item.kind == "method",
                item.signature.as_deref(),
            );
            let units = Utf16::new(&edit.text);
            format!(
                "{}|{}",
                units.slice(0, edit.cursor),
                units.slice(edit.cursor, units.len())
            )
        };
        assert_eq!(
            apply("pm.res|", "response", "http-post", &[]),
            "pm.response|"
        );
        assert_eq!(
            apply("pm.environment.g|", "get", "http-post", &[]),
            "pm.environment.get(|)"
        );
        assert_eq!(
            apply("pm.response.j|", "json", "http-post", &[]),
            "pm.response.json()|"
        );
        assert_eq!(
            apply("pm.environment.g|(\"A\")", "get", "http-post", &[]),
            "pm.environment.get(|\"A\")"
        );
        assert_eq!(
            apply("pm.envi|ronment", "environment", "http-post", &[]),
            "pm.environment|"
        );
        assert_eq!(
            apply(
                "pm.environment.get('BA|')",
                "BASE_URL",
                "http-pre",
                &["BASE_URL"]
            ),
            "pm.environment.get('BASE_URL|')"
        );
        let no_signature = apply_completion("x", 0, 1, "run", true, None);
        assert_eq!(
            (no_signature.text.as_str(), no_signature.cursor),
            ("run()", 5)
        );
        let spaced = apply_completion("😀x", 2, 3, "go", true, Some("go( \t)"));
        assert_eq!((spaced.text.as_str(), spaced.cursor), ("😀go()", 6));
    }

    #[test]
    fn display_scripts_get_input_and_display() {
        let sorted = |parent: &str, ctx: &str| {
            let mut paths = member_paths(parent, ctx);
            paths.sort_unstable();
            paths
        };
        assert_eq!(
            sorted("pm.workflow", "workflow-display"),
            [
                "pm.workflow.display",
                "pm.workflow.input",
                "pm.workflow.variables"
            ]
        );
        assert_eq!(
            sorted("pm.workflow.input", "workflow-display"),
            [
                "pm.workflow.input.get",
                "pm.workflow.input.json",
                "pm.workflow.input.text"
            ]
        );
        assert_eq!(
            sorted("pm.workflow.display", "workflow-display"),
            ["pm.workflow.display.clear", "pm.workflow.display.show"]
        );
        assert!(!member_paths("pm.workflow", "workflow-evaluate").contains(&"pm.workflow.display"));
        assert!(member_paths("pm", "workflow-display").contains(&"pm.environment"));
        assert!(has(
            &labels("pm.workflow.display.|", "workflow-display"),
            "show"
        ));
        assert!(has(
            &labels("pm.workflow.input.|", "workflow-display"),
            "json"
        ));
    }
}

mod script_dictionary {
    use std::collections::HashSet;

    use crate::editor::dictionary::*;
    use crate::editor::script::builtin_catalog;

    /// APIs documented before the completion catalog offers them. Remove each path once its
    /// completion entry lands; the last test fails on stale items.
    const UPCOMING_NOT_IN_COMPLETIONS: [&str; 0] = [];

    fn entries() -> Vec<&'static Entry> {
        all_entries(SCRIPT_DICTIONARY).collect()
    }

    fn section(id: &str) -> &'static Section {
        SCRIPT_DICTIONARY.iter().find(|s| s.id == id).unwrap()
    }

    fn entry(id: &str) -> &'static Entry {
        all_entries(SCRIPT_DICTIONARY).find(|e| e.id == id).unwrap()
    }

    fn ids(found: &[FilteredSection]) -> Vec<&'static str> {
        found
            .iter()
            .flat_map(|f| {
                let section = &SCRIPT_DICTIONARY[f.section];
                f.entries.iter().flatten().map(|&i| section.entries[i].id)
            })
            .collect()
    }

    fn section_ids(found: &[FilteredSection]) -> Vec<&'static str> {
        found
            .iter()
            .map(|f| SCRIPT_DICTIONARY[f.section].id)
            .collect()
    }

    const PHASE_IDS: [&str; 4] = ["pre", "before-response", "after-response", "workflow"];

    #[test]
    fn every_entry_is_complete() {
        assert!(entries().len() > 40);
        for e in entries() {
            assert!(!e.id.trim().is_empty(), "entry without id: {}", e.signature);
            for (what, text) in [
                ("signature", e.signature),
                ("description", e.description),
                ("example", e.example),
            ] {
                assert!(!text.trim().is_empty(), "{}: empty {what}", e.id);
            }
            assert!(!e.phases.is_empty() && !e.protocols.is_empty(), "{}", e.id);
            for p in e.phases {
                assert!(
                    PHASES.iter().any(|(id, _)| id == p),
                    "{}: unknown phase {p}",
                    e.id
                );
            }
            for p in e.protocols {
                assert!(
                    PROTOCOLS.iter().any(|(id, _)| id == p),
                    "{}: unknown protocol {p}",
                    e.id
                );
            }
        }
    }

    #[test]
    fn ids_are_unique() {
        let ids: HashSet<&str> = entries().iter().map(|e| e.id).collect();
        assert_eq!(ids.len(), entries().len());
        let sections: HashSet<&str> = SCRIPT_DICTIONARY.iter().map(|s| s.id).collect();
        assert_eq!(sections.len(), SCRIPT_DICTIONARY.len());
    }

    #[test]
    fn covers_execution_order_every_phase_and_examples_per_phase() {
        assert!(section("basics").notes.unwrap_or_default().len() >= 5);
        for phase in PHASE_IDS {
            assert!(
                entries().iter().any(|e| e.phases.contains(&phase)),
                "no entries for {phase}"
            );
            assert!(
                entries()
                    .iter()
                    .any(|e| e.kind == Some("recipe") && e.phases.contains(&phase)),
                "no example for {phase}"
            );
        }
    }

    #[test]
    fn scope_line_omits_parts_that_cover_everything() {
        let all = ["http", "grpc"];
        assert_eq!(format_scope(&PHASE_IDS, &all), "");
        assert_eq!(
            format_scope(&["before-response"], &all[..]),
            "Before Response"
        );
        assert_eq!(format_scope(&PHASE_IDS[..], &["grpc"]), "gRPC");
        assert_eq!(
            format_scope(&["workflow", "pre"], &["http"]),
            "Pre Request, Workflow · HTTP"
        );
        assert_eq!(format_scope(&["bogus"], &["ws"]), " · ");
    }

    #[test]
    fn index_label_is_the_bare_api_name() {
        assert_eq!(
            entry_label("pm.variables.get(key: string): string | undefined", false),
            "pm.variables.get"
        );
        assert_eq!(
            entry_label("pm.request.body = string | object", false),
            "pm.request.body"
        );
        assert_eq!(
            entry_label("pm.context: Record<string, any>", false),
            "pm.context"
        );
        assert_eq!(
            entry_label("Workflow: carry a cursor", true),
            "Workflow: carry a cursor"
        );
        assert_eq!(entry_label("(x)", false), "(x)");
    }

    #[test]
    fn prose_stays_short_enough_to_read() {
        for s in SCRIPT_DICTIONARY {
            assert!(
                s.description.chars().count() <= DESCRIPTION_LIMIT,
                "{} intro",
                s.id
            );
            for n in s.notes.unwrap_or_default() {
                assert!(n.chars().count() <= DESCRIPTION_LIMIT, "{} note: {n}", s.id);
            }
        }
        for e in entries() {
            assert!(
                e.description.chars().count() <= DESCRIPTION_LIMIT,
                "{} description",
                e.id
            );
        }
    }

    #[test]
    fn protocol_filter_drops_only_the_other_protocol() {
        let grpc = ids(&filter(SCRIPT_DICTIONARY, "", Some("grpc")));
        assert!(grpc.contains(&"pm.request.payload") && grpc.contains(&"pm.test"));
        assert!(!grpc.contains(&"pm.request.body.update"));
        assert!(!ids(&filter(SCRIPT_DICTIONARY, "", Some("http"))).contains(&"pm.request.payload"));
        let everything = ids(&filter(SCRIPT_DICTIONARY, "", None));
        assert_eq!(everything.len(), entries().len());
        assert_eq!(ids(&filter(SCRIPT_DICTIONARY, "", Some("all"))), everything);
    }

    #[test]
    fn text_filter_is_case_insensitive_and_matches_every_term() {
        let found = filter(SCRIPT_DICTIONARY, "UPSERT  headers", None);
        let found_ids = ids(&found);
        assert!(
            found_ids.contains(&"pm.request.headers.upsert")
                && found_ids.contains(&"pm.response.headers.upsert")
        );
        assert!(found
            .iter()
            .all(|f| f.entries.as_ref().is_some_and(|e| !e.is_empty())));
        assert!(filter(SCRIPT_DICTIONARY, "zzzz-no-such-thing", None).is_empty());
        assert!(matches_entry(
            entry("pm.request.payload"),
            "PAYLOAD",
            Some("grpc")
        ));
        assert!(!matches_entry(
            entry("pm.request.payload"),
            "",
            Some("http")
        ));
        assert!(matches_entry(entry("pm.request.payload"), "", Some("all")));
    }

    #[test]
    fn basics_stays_visible_without_a_query_and_matches_its_prose() {
        let basics =
            |query: &str| section_ids(&filter(SCRIPT_DICTIONARY, query, None)).contains(&"basics");
        assert!(basics(""));
        assert!(basics("priority"));
        assert!(!basics("toObject"));
        let kept = filter(SCRIPT_DICTIONARY, "", None);
        assert_eq!(
            kept.iter()
                .find(|f| SCRIPT_DICTIONARY[f.section].id == "basics")
                .unwrap()
                .entries,
            None
        );
    }

    #[test]
    fn markdown_contains_every_signature_description_and_example() {
        let md = dictionary_markdown(&builtin_views());
        assert!(md.starts_with("# API Lab Script Dictionary"));
        assert!(md.ends_with('\n'));
        for s in SCRIPT_DICTIONARY {
            assert!(md.contains(&format!("## {}", s.title)), "{}", s.title);
        }
        for e in entries() {
            for text in [e.signature, e.description, e.example] {
                assert!(md.contains(text), "{}", e.id);
            }
        }
    }

    #[test]
    fn code_fences_are_balanced_and_survive_backticks() {
        assert!(entries().iter().any(|e| e.example.contains('`')));
        let mut odd = EntryView::from(entry("pm.test"));
        odd.example = "const s = ```x```;".to_owned();
        let md = entry_markdown(&odd, 3);
        assert!(md.lines().any(|l| l == "````js") && md.lines().any(|l| l == "````"));
        odd.signature = "`tick` x".to_owned();
        assert!(entry_markdown(&odd, 3).starts_with("### `` `tick` x ``\n"));
        odd.example = "  ".to_owned();
        assert!(!entry_markdown(&odd, 1).contains("```"));
        let fences = dictionary_markdown(&builtin_views())
            .lines()
            .filter(|l| l.starts_with("```"))
            .count();
        assert_eq!(fences % 2, 0);
    }

    #[test]
    fn section_markdown_lists_phases_and_protocols_per_entry() {
        let md = section_markdown(&SectionView::from(section("request")), 2);
        assert!(md.lines().any(|l| l == "## Request"));
        assert!(md.lines().any(|l| l.starts_with("### `pm.request.payload")));
        assert!(md.contains("Protocols: gRPC."));
        assert!(md.contains("Phases: Pre Request, Before Response, After Response, Workflow."));
        let basics = section_markdown(&SectionView::from(section("basics")), 2);
        assert!(basics.contains("\n1. Pre Request") && basics.contains("\n- Chain:"));
    }

    #[test]
    fn every_catalog_path_has_a_dictionary_entry() {
        let documented: HashSet<&str> = entries()
            .iter()
            .flat_map(|e| e.paths.iter().copied())
            .collect();
        let missing: Vec<&str> = builtin_catalog()
            .iter()
            .map(|e| e.path.as_str())
            .filter(|p| !documented.contains(p))
            .collect();
        assert!(
            missing.is_empty(),
            "add dictionary entries (paths) for: {}",
            missing.join(", ")
        );
    }

    #[test]
    fn every_documented_pm_path_exists_in_the_catalog() {
        let catalog: HashSet<&str> = builtin_catalog().iter().map(|e| e.path.as_str()).collect();
        let documented: HashSet<&str> = entries()
            .iter()
            .flat_map(|e| e.paths.iter().copied())
            .collect();
        let mut extra: Vec<&str> = documented
            .iter()
            .copied()
            .filter(|p| {
                p.starts_with("pm")
                    && !catalog.contains(p)
                    && !UPCOMING_NOT_IN_COMPLETIONS.contains(p)
            })
            .collect();
        extra.sort_unstable();
        assert!(
            extra.is_empty(),
            "unknown pm paths documented: {}",
            extra.join(", ")
        );
        let stale: Vec<&str> = UPCOMING_NOT_IN_COMPLETIONS
            .iter()
            .copied()
            .filter(|p| catalog.contains(p) || !documented.contains(p))
            .collect();
        assert!(
            stale.is_empty(),
            "remove from UPCOMING_NOT_IN_COMPLETIONS: {}",
            stale.join(", ")
        );
    }

    #[test]
    fn encrypted_payloads_recipe_documents_global_script_priorities() {
        let s = section("recipe-encrypted-payloads");
        let mut prose = vec![s.description];
        prose.extend(s.notes.unwrap_or_default());
        let prose = prose.join("\n");
        for needle in [
            "-100",
            "priority (e.g. 100)",
            "Negative priorities are allowed",
        ] {
            assert!(prose.contains(needle), "{needle}");
        }
        assert!(SCRIPT_DICTIONARY.iter().any(|s| s.id == "web-apis"));
        for id in [
            "pm.context",
            "pm.variables.replaceIn",
            "web.crypto.subtle",
            "web.base64",
        ] {
            assert!(entries().iter().any(|e| e.id == id), "{id}");
        }
        let md = dictionary_markdown(&builtin_views());
        assert!(md.contains("## Encrypted payloads"));
        for e in s.entries {
            assert!(
                md.contains(&format!("```js\n{}\n```", e.example)),
                "recipe {} not verbatim",
                e.id
            );
        }
        for note in s.notes.unwrap_or_default() {
            assert!(md.contains(note));
        }
    }
}
