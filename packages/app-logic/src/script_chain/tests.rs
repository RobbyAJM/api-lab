use super::*;
use crate::js::json::{parse, stringify};

fn json(text: &str) -> Value {
    parse(text).unwrap_or_else(|e| panic!("bad fixture {text}: {e:?}"))
}

fn folder(id: &str, parent: Option<&str>, settings: &str) -> Value {
    let parent = parent.map_or_else(|| "null".to_owned(), |p| format!("\"{p}\""));
    json(&format!(
        r#"{{"id":"{id}","name":"{}","parent_folder_id":{parent},"settings":{settings}}}"#,
        id.to_uppercase()
    ))
}

fn pre(code: &str, priority: &str) -> String {
    format!(r#"{{"scripts":{{"pre_request":{{"code":"{code}","priority":{priority}}}}}}}"#)
}

fn col(settings: &str) -> Value {
    json(&format!(
        r#"{{"id":"c","name":"Payments","settings":{settings}}}"#
    ))
}

fn ids(chain: &[Entry]) -> Vec<&str> {
    chain.iter().map(|e| e.id.as_str()).collect()
}

fn codes(chain: &[Entry]) -> Vec<&str> {
    chain.iter().map(|e| e.code.as_str()).collect()
}

fn priorities_of(chain: &[Entry]) -> Vec<f64> {
    chain.iter().map(|e| e.priority).collect()
}

fn request(code: &str, priority: &str) -> Value {
    json(&format!(r#"{{"code":"{code}","priority":{priority}}}"#))
}

#[test]
fn chains_every_level_in_hierarchy_order_at_equal_priority() {
    let folders = [
        folder("root", None, &pre("root()", "null")),
        folder("mid", Some("root"), &pre("mid()", "null")),
        folder("leaf", Some("mid"), &pre("leaf()", "null")),
    ];
    let chain = resolve(
        Some(&col(&pre("col()", "null"))),
        &folders,
        Some("leaf"),
        Some(&request("req()", "null")),
        Phase::PreRequest,
    );
    assert_eq!(
        ids(&chain),
        [
            "collection:c:pre_request",
            "folder:root:pre_request",
            "folder:mid:pre_request",
            "folder:leaf:pre_request",
            "request:request:pre_request"
        ]
    );
    assert_eq!(
        chain.iter().map(|e| e.depth).collect::<Vec<_>>(),
        [0, 1, 2, 3, 4]
    );
    assert_eq!(
        codes(&chain),
        ["col()", "root()", "mid()", "leaf()", "req()"]
    );
    assert_eq!(chain[0].source_name, "Payments");
    assert_eq!(chain[1].source_name, "ROOT");
    assert_eq!(
        (
            chain[4].source_type,
            chain[4].source_id.as_str(),
            chain[4].source_name.as_str()
        ),
        (SourceType::Request, "request", "Request")
    );
}

#[test]
fn higher_priority_runs_first_and_ties_break_by_depth() {
    let folders = [
        folder("root", None, &pre("root()", "5")),
        folder("leaf", Some("root"), &pre("leaf()", "10")),
    ];
    let chain = resolve(
        Some(&col(&pre("col()", "-1"))),
        &folders,
        Some("leaf"),
        Some(&request("req()", "7")),
        Phase::PreRequest,
    );
    assert_eq!(codes(&chain), ["leaf()", "req()", "root()", "col()"]);
    assert_eq!(priorities_of(&chain), [10.0, 7.0, 5.0, -1.0]);

    let folders = [
        folder("root", None, &pre("root()", "3")),
        folder("leaf", Some("root"), &pre("leaf()", "1")),
    ];
    let chain = resolve(
        Some(&col(&pre("col()", "1"))),
        &folders,
        Some("leaf"),
        Some(&request("req()", "3")),
        Phase::PreRequest,
    );
    assert_eq!(codes(&chain), ["root()", "req()", "col()", "leaf()"]);
}

#[test]
fn negative_priorities_run_after_the_default() {
    let folders = [
        folder("root", None, &pre("root()", "null")),
        folder("leaf", Some("root"), &pre("leaf()", "-5")),
    ];
    let chain = resolve(
        Some(&col(&pre("encrypt()", "-100"))),
        &folders,
        Some("leaf"),
        Some(&request("req()", "null")),
        Phase::PreRequest,
    );
    assert_eq!(codes(&chain), ["root()", "req()", "leaf()", "encrypt()"]);
    assert_eq!(priorities_of(&chain), [0.0, 0.0, -5.0, -100.0]);

    let tie = resolve(
        Some(&col(&pre("c()", "-3"))),
        &[folder("a", None, &pre("a()", "-3"))],
        Some("a"),
        Some(&request("r()", "-3")),
        Phase::PreRequest,
    );
    assert_eq!(codes(&tie), ["c()", "a()", "r()"]);
}

#[test]
fn garbage_and_fractional_priorities_are_zero() {
    let folders = [folder("a", None, &pre("a()", "\"abc\""))];
    let chain = resolve(
        Some(&col(&pre("col()", "null"))),
        &folders,
        Some("a"),
        Some(&request("req()", "0.5")),
        Phase::PreRequest,
    );
    assert_eq!(priorities_of(&chain), [0.0, 0.0, 0.0]);
    assert_eq!(codes(&chain), ["col()", "a()", "req()"]);

    let folders = [folder("a", None, &pre("a()", "2.7"))];
    let chain = resolve(
        Some(&col(&pre("col()", "-1"))),
        &folders,
        Some("a"),
        Some(&request("req()", "0.5")),
        Phase::PreRequest,
    );
    assert_eq!(codes(&chain), ["a()", "req()", "col()"]);
}

#[test]
fn ancestry_is_order_independent_and_safe() {
    let mut folders: Vec<Value> = (0..12)
        .map(|i| {
            folder(
                &format!("f{i}"),
                (i > 0).then(|| format!("f{}", i - 1)).as_deref(),
                &pre(&format!("f{i}()"), "null"),
            )
        })
        .collect();
    folders.reverse();
    let chain = resolve(None, &folders, Some("f11"), None, Phase::PreRequest);
    assert_eq!(
        chain
            .iter()
            .map(|e| e.source_id.clone())
            .collect::<Vec<_>>(),
        (0..12).map(|i| format!("f{i}")).collect::<Vec<_>>()
    );
    assert_eq!(chain[11].depth, 12);

    // A missing parent stops the walk; an unknown folder leaves collection + request.
    let chain = resolve(
        Some(&col(&pre("col()", "null"))),
        &[folder("leaf", Some("gone"), &pre("leaf()", "null"))],
        Some("leaf"),
        None,
        Phase::PreRequest,
    );
    assert_eq!(
        chain
            .iter()
            .map(|e| e.source_id.as_str())
            .collect::<Vec<_>>(),
        ["c", "leaf"]
    );
    let chain = resolve(
        Some(&col(&pre("col()", "null"))),
        &[],
        Some("nope"),
        Some(&request("req()", "null")),
        Phase::PreRequest,
    );
    assert_eq!(
        chain.iter().map(|e| e.source_type).collect::<Vec<_>>(),
        [SourceType::Collection, SourceType::Request]
    );
    assert_eq!(chain[1].depth, 1);

    // Cycles end, each folder once.
    let cyclic = [
        folder("a", Some("b"), &pre("a()", "null")),
        folder("b", Some("a"), &pre("b()", "null")),
    ];
    assert_eq!(folder_ancestry(&cyclic, Some("a")), [1, 0]);
    assert_eq!(
        folder_ancestry(&[folder("s", Some("s"), "null")], Some("s")),
        [0]
    );
    assert!(folder_ancestry(&cyclic, Some("")).is_empty());
    assert!(folder_ancestry(&cyclic, None).is_empty());

    // Duplicate ids: the last folder wins, as a `Map` keyed by id does.
    let dupes = [
        folder("a", None, &pre("first()", "null")),
        folder("a", None, &pre("second()", "null")),
    ];
    assert_eq!(
        codes(&resolve(None, &dupes, Some("a"), None, Phase::PreRequest)),
        ["second()"]
    );
}

#[test]
fn empty_scripts_are_skipped_and_phases_kept_apart() {
    let folders = [
        folder("root", None, &pre("   \\n\\t ", "null")),
        folder(
            "mid",
            Some("root"),
            r#"{"scripts":{"pre_request":{"code":""}}}"#,
        ),
        folder("leaf", Some("mid"), r#"{"scripts":{"pre_request":null}}"#),
        folder(
            "x",
            Some("leaf"),
            r#"{"scripts":{"pre_request":{"code":42}}}"#,
        ),
    ];
    assert!(resolve(
        Some(&col(&pre(" ", "null"))),
        &folders,
        Some("x"),
        Some(&request("  ", "null")),
        Phase::PreRequest
    )
    .is_empty());

    let settings = r#"{"scripts":{"pre_request":{"code":"pre()"},"before_response":{"code":"before()","priority":2},"post_response":{"code":"post()"}}}"#;
    let before = resolve(Some(&col(settings)), &[], None, None, Phase::BeforeResponse);
    assert_eq!(ids(&before), ["collection:c:before_response"]);
    assert_eq!(priorities_of(&before), [2.0]);
    let post = resolve(
        Some(&col(settings)),
        &[],
        None,
        Some(&request("reqPost()", "null")),
        Phase::PostResponse,
    );
    assert_eq!(
        ids(&post),
        [
            "collection:c:post_response",
            "request:request:post_response"
        ]
    );

    let only_request = resolve(
        None,
        &[],
        None,
        Some(&request("r()", "1")),
        Phase::PreRequest,
    );
    assert_eq!(ids(&only_request), ["request:request:pre_request"]);
    assert_eq!(only_request[0].depth, 1);
}

#[test]
fn resolve_all_drops_disabled_entries_per_phase() {
    let folders = [
        folder("root", None, &pre("root()", "null")),
        folder("leaf", Some("root"), &pre("leaf()", "null")),
    ];
    let requests = json(
        r#"{"pre_request":{"code":"req()"},"post_response":{"code":"post()","priority":"2"}}"#,
    );
    let disabled = [
        "folder:root:pre_request".to_owned(),
        "request:request:pre_request".to_owned(),
        "collection:c:post_response".to_owned(),
    ];
    let chains = resolve_all(
        Some(&col(&pre("col()", "null"))),
        &folders,
        Some("leaf"),
        Some(&requests),
        &disabled,
    );
    assert_eq!(chains.iter().map(|(p, _)| *p).collect::<Vec<_>>(), PHASES);
    assert_eq!(
        ids(&chains[0].1),
        ["collection:c:pre_request", "folder:leaf:pre_request"]
    );
    assert!(chains[1].1.is_empty());
    assert_eq!(ids(&chains[2].1), ["request:request:post_response"]);
    assert_eq!(chains[2].1[0].priority, 2.0);
}

#[test]
fn normalize_priority_matches_number_is_integer() {
    let n = |text: &str| normalize_priority(Some(&json(text)));
    assert_eq!(n("3"), 3.0);
    assert_eq!(n("-100"), -100.0);
    assert_eq!(n(r#""-100""#), -100.0);
    assert_eq!(n(r#"" -3 ""#), -3.0);
    assert_eq!(n("-2.5"), 0.0);
    assert_eq!(n(r#""1.5""#), 0.0);
    assert_eq!(n(r#""""#), 0.0);
    assert_eq!(n(r#""-""#), 0.0);
    assert_eq!(n(r#""abc""#), 0.0);
    assert_eq!(n(r#"" ""#), 0.0);
    assert_eq!(n(r#""0x10""#), 16.0);
    assert_eq!(n(r#""1e3""#), 1000.0);
    assert_eq!(n("null"), 0.0);
    assert_eq!(n("true"), 0.0);
    assert_eq!(n("[7]"), 0.0);
    assert_eq!(normalize_priority(None), 0.0);
    assert!(normalize_priority(Some(&Value::Number(-0.0))).is_sign_positive());
    assert_eq!(normalize_priority(Some(&Value::Number(f64::INFINITY))), 0.0);
}

#[test]
fn settings_scripts_need_code() {
    assert_eq!(
        script_setting(Some(&json(&pre("x()", "4"))), Phase::PreRequest),
        Some(Script {
            code: "x()".to_owned(),
            priority: 4.0
        })
    );
    assert_eq!(
        script_setting(Some(&json(&pre("x()", "null"))), Phase::PostResponse),
        None
    );
    assert_eq!(script_setting(None, Phase::PreRequest), None);
    assert_eq!(
        script_setting(
            Some(&json(r#"{"scripts":{"pre_request":"x()"}}"#)),
            Phase::PreRequest
        ),
        None
    );
    assert_eq!(
        script_setting(Some(&json(r#""scripts""#)), Phase::PreRequest),
        None
    );
}

fn object_json(object: Option<Object>) -> String {
    object.map_or_else(|| "null".to_owned(), |o| stringify(&Value::Object(o)))
}

#[test]
fn request_priorities_read_and_write() {
    let config = json(
        r#"{"pre_request_script":"pre()","before_response_script":"  ","post_request_script":"legacyPost()","script_priorities":{"pre_request":4,"before_response":"x","post_response":"2"}}"#,
    );
    assert_eq!(
        priorities(Some(&config)),
        [(Phase::PreRequest, 4.0), (Phase::PostResponse, 2.0)]
    );
    let mixed = json(
        r#"{"script_priorities":{"pre_request":-100,"before_response":1.5,"post_response":"-7"}}"#,
    );
    assert_eq!(
        priorities(Some(&mixed)),
        [(Phase::PreRequest, -100.0), (Phase::PostResponse, -7.0)]
    );
    assert!(priorities(None).is_empty());
    assert!(priorities(Some(&json(r#"{"script_priorities":"nope"}"#))).is_empty());
    assert!(priorities(Some(&json(r#"{"script_priorities":{"pre_request":""}}"#))).is_empty());
    assert_eq!(
        priorities(Some(&json(r#"{"script_priorities":{"pre_request":true}}"#))),
        [(Phase::PreRequest, 1.0)]
    );
    assert_eq!(request_priority(Some(&config), Phase::BeforeResponse), 0.0);

    assert_eq!(
        object_json(with_request_priority(
            Some(&json("{}")),
            Phase::PreRequest,
            Some(&json(r#""2.5""#))
        )),
        "null"
    );
    assert_eq!(
        object_json(with_request_priority(
            Some(&json("{}")),
            Phase::BeforeResponse,
            Some(&json(r#""9""#))
        )),
        r#"{"before_response":9}"#
    );
    assert_eq!(
        object_json(with_request_priority(
            Some(&json(r#"{"script_priorities":{"before_response":9}}"#)),
            Phase::BeforeResponse,
            Some(&json("0"))
        )),
        "null"
    );
    // A new phase goes after the existing ones, as a property assignment would.
    assert_eq!(
        object_json(with_request_priority(
            Some(&json(r#"{"script_priorities":{"post_response":1}}"#)),
            Phase::PreRequest,
            Some(&json("-3"))
        )),
        r#"{"post_response":1,"pre_request":-3}"#
    );
    assert_eq!(
        object_json(with_priorities(Some(&json(
            r#"{"post_response":2,"pre_request":"x","before_response":"4"}"#
        )))),
        r#"{"before_response":4,"post_response":2}"#
    );
    assert_eq!(
        object_json(with_priorities(Some(&json(r#"{"pre_request":0}"#)))),
        "null"
    );
    assert_eq!(object_json(with_priorities(None)), "null");
}

#[test]
fn request_script_lookup_with_legacy_key() {
    let config = json(
        r#"{"pre_request_script":"pre()","before_response_script":"  ","post_request_script":"legacyPost()","script_priorities":{"pre_request":4,"post_response":"2"}}"#,
    );
    assert_eq!(
        request_script(Some(&config), Phase::PreRequest),
        Some(Script {
            code: "pre()".to_owned(),
            priority: 4.0
        })
    );
    assert_eq!(request_script(Some(&config), Phase::BeforeResponse), None);
    assert_eq!(
        request_script(Some(&config), Phase::PostResponse),
        Some(Script {
            code: "legacyPost()".to_owned(),
            priority: 2.0
        })
    );
    let both = json(r#"{"post_response_script":"p()","post_request_script":"old()"}"#);
    assert_eq!(
        request_script(Some(&both), Phase::PostResponse),
        Some(Script {
            code: "p()".to_owned(),
            priority: 0.0
        })
    );
    assert_eq!(
        request_script(
            Some(&json(r#"{"pre_request_script":5}"#)),
            Phase::PreRequest
        ),
        None
    );
    assert_eq!(request_script(None, Phase::PreRequest), None);
}

fn entry(code: &str, priority: &str) -> Option<FormEntry> {
    Some(FormEntry {
        code: code.to_owned(),
        priority: Value::String(priority.to_owned()),
    })
}

#[test]
fn settings_form_round_trip() {
    let existing = json(
        r#"{"auth":{"auth_type":"bearer"},"swagger_base_url":"http://x","scripts":{"pre_request":{"code":"old()","priority":2},"post_response":{"code":"p()"}}}"#,
    );
    let mut form = form_from_settings(Some(&existing));
    assert_eq!(form.pre_request, entry("old()", "2"));
    assert_eq!(form.before_response, entry("", "0"));
    assert_eq!(form.post_response, entry("p()", "0"));
    assert_eq!(count_configured(&form), 2);

    form.before_response = entry("b()", "-1");
    form.post_response = entry("   ", "5");
    let next = with_settings(Some(&existing), &form);
    assert_eq!(
        stringify(&Value::Object(next)),
        r#"{"auth":{"auth_type":"bearer"},"swagger_base_url":"http://x","scripts":{"pre_request":{"code":"old()","priority":2},"before_response":{"code":"b()","priority":-1}}}"#
    );

    let empty = form_from_settings(None);
    assert_eq!(build_settings(&empty), None);
    assert!(!with_settings(Some(&existing), &empty).contains_key("scripts"));
    assert!(with_settings(None, &empty).is_empty());
    // A form entry's priority may arrive as a number.
    let numeric = Form {
        pre_request: Some(FormEntry {
            code: "x".to_owned(),
            priority: Value::Number(3.0),
        }),
        ..Form::default()
    };
    assert_eq!(
        object_json(build_settings(&numeric)),
        r#"{"pre_request":{"code":"x","priority":3}}"#
    );
}

#[test]
fn preview_applies_the_draft_at_its_level() {
    let folders = [
        folder("root", None, &pre("root()", "1")),
        folder("leaf", Some("root"), &pre("savedLeaf()", "null")),
    ];
    let draft = Form {
        pre_request: entry("draftLeaf()", "2"),
        ..form_from_settings(None)
    };
    let chain = preview(
        Some(&col(&pre("col()", "null"))),
        &folders,
        &Level::Folder {
            folder_id: "leaf".to_owned(),
        },
        &draft,
        Phase::PreRequest,
    );
    assert_eq!(
        chain
            .iter()
            .map(|e| (e.source_id.as_str(), e.code.as_str()))
            .collect::<Vec<_>>(),
        [("leaf", "draftLeaf()"), ("root", "root()"), ("c", "col()")]
    );

    let col_draft = Form {
        pre_request: entry("newCol()", "0"),
        ..form_from_settings(None)
    };
    let chain = preview(
        Some(&col(&pre("col()", "null"))),
        &folders,
        &Level::Collection,
        &col_draft,
        Phase::PreRequest,
    );
    assert_eq!(codes(&chain), ["newCol()"]);
    let chain = preview(None, &[], &Level::Collection, &col_draft, Phase::PreRequest);
    assert_eq!(chain[0].source_name, "Collection");
    assert_eq!(chain[0].id, "collection::pre_request");
    assert!(preview(
        None,
        &[],
        &Level::Collection,
        &form_from_settings(None),
        Phase::PreRequest
    )
    .is_empty());
}

#[test]
fn priority_input_keeps_a_draft_that_means_the_stored_value() {
    assert_eq!(priority_input_text(Some("-"), Some(0.0)), "-");
    assert_eq!(priority_input_text(Some("-1"), Some(-1.0)), "-1");
    assert_eq!(priority_input_text(Some("01"), Some(1.0)), "01");
    assert_eq!(priority_input_text(Some("5"), Some(1.0)), "1");
    assert_eq!(priority_input_text(None, None), "0");
    assert_eq!(priority_input_text(Some("x"), None), "x");
    assert_eq!(priority_input_text(Some("x"), Some(2.0)), "2");
}

#[test]
fn phases_round_trip_by_key() {
    for phase in PHASES {
        assert_eq!(Phase::from_key(phase.key()), Some(phase));
    }
    assert_eq!(Phase::from_key("post_request"), None);
    assert_eq!(
        entry_id(SourceType::Folder, "f1", Phase::BeforeResponse),
        "folder:f1:before_response"
    );
}
