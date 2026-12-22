use serde_json::json;

use super::console::{
    console_variable_rows, failure_auto_open, format_bytes, output_header_entries,
    request_header_entries, step_status_summary,
};
use super::history::{
    build_history_copy_text, build_run_payload, compute_run_delta, extract_protocols,
    format_run_duration, parse_run_summary, sanitize_step_target_label, RunContext,
};
use super::variables::{
    apply_rule, build_catalog, compute_persistent_updates, describe_rule, format_persistent_update,
};
use crate::js::json::Value;

fn v(value: serde_json::Value) -> Value {
    serde_json::from_value(value).expect("valid JSON value")
}

fn to_json<T: serde::Serialize>(value: &T) -> serde_json::Value {
    serde_json::to_value(value).expect("serializable")
}

fn step(overrides: serde_json::Value) -> Value {
    let mut base = json!({
        "id": "step_1",
        "nodeId": "n_http",
        "nodeLabel": "Create Order",
        "nodeType": "http_request",
        "status": "passed",
        "durationMs": 180,
        "assertions": [],
        "logs": []
    });
    for (key, value) in overrides.as_object().expect("object") {
        base[key] = value.clone();
    }
    v(base)
}

fn run(overrides: serde_json::Value) -> Value {
    let mut base = json!({
        "id": "run_1",
        "triggered_by": "user_1",
        "triggered_by_user": { "id": "user_1", "name": "Robby Alvian", "email": "robby@example.com" },
        "workflow_version": 4,
        "workflow_is_draft": false,
        "environment_id": "env_1",
        "environment_name": "Staging",
        "client_version": "0.12.0",
        "mode": "test",
        "status": "passed",
        "total_steps": 2,
        "passed_assertions": 3,
        "failed_assertions": 0,
        "duration_ms": 240,
        "summary": { "steps": [] },
        "started_at": "2026-12-02T10:00:00.000Z",
        "finished_at": "2026-12-02T10:00:00.240Z"
    });
    for (key, value) in overrides.as_object().expect("object") {
        base[key] = value.clone();
    }
    v(base)
}

mod run_history {
    use super::*;

    #[test]
    fn target_labels_drop_query_strings_and_credentials() {
        let label = |request: serde_json::Value| sanitize_step_target_label(Some(&v(request)));
        assert_eq!(
            label(json!({
                "protocol": "http", "method": "post",
                "url": "https://api.example.com/v1/orders?api_key=supersecret&token=xyz#frag"
            })),
            Some("POST https://api.example.com/v1/orders".to_owned())
        );
        assert_eq!(
            label(json!({
                "protocol": "grpc", "server_address": "localhost:50051",
                "service": "orders.OrderService", "grpc_method": "Create"
            })),
            Some("gRPC orders.OrderService/Create".to_owned())
        );
        assert_eq!(
            label(json!({ "protocol": "grpc", "server_address": "h:1" })),
            Some("gRPC h:1".to_owned())
        );
        assert_eq!(
            label(json!({ "protocol": "grpc" })),
            Some("gRPC".to_owned())
        );
        assert_eq!(
            label(json!({
                "protocol": "fix", "fix_host": "127.0.0.1", "fix_port": "9876",
                "sender_comp_id": "CLIENT1", "target_comp_id": "BROKER1",
                "fix_message": "8=FIX.4.4|554=secretpassword|"
            })),
            Some("FIX 127.0.0.1:9876 · CLIENT1 → BROKER1".to_owned())
        );
        assert_eq!(
            label(json!({ "protocol": "fix", "target_comp_id": "B" })),
            Some("FIX ? → B".to_owned())
        );
        assert_eq!(
            label(json!({ "protocol": "http", "url": "  " })),
            Some("GET".to_owned())
        );
        assert_eq!(label(json!({ "protocol": "ws" })), None);
        assert_eq!(sanitize_step_target_label(Some(&Value::Null)), None);

        let long = format!("https://h/{}", "p".repeat(300));
        let clamped = label(json!({ "protocol": "http", "url": long })).expect("label");
        assert_eq!(clamped.encode_utf16().count(), 180);
        assert!(clamped.ends_with('…'));
    }

    #[test]
    fn payload_keeps_snapshot_root_cause_and_only_env_keys() {
        let result = v(json!({
            "mode": "test", "status": "failed", "durationMs": 540.4, "totalSteps": 2,
            "passedAssertions": 1, "failedAssertions": 1,
            "startedAt": "2026-12-02T10:00:00.000Z", "finishedAt": "2026-12-02T10:00:00.540Z",
            "environmentUpdates": { "order_id": "123", "auth_token": "super_secret_value" },
            "steps": [
                {
                    "nodeId": "n_http", "nodeLabel": "Create Order", "nodeType": "http_request",
                    "status": "passed", "durationMs": 180,
                    "request": { "protocol": "http", "method": "POST", "url": "https://api.test/orders?key=123" },
                    "output": { "protocol": "http", "status_code": 201, "status_text": "Created", "response_time_ms": 180 },
                    "assertions": [{ "name": "Status is 201", "passed": true }]
                },
                {
                    "nodeId": "n_grpc", "nodeLabel": "Verify Ledger", "nodeType": "grpc_unary",
                    "status": "failed", "durationMs": 360, "error": "gRPC 14 UNAVAILABLE",
                    "request": { "protocol": "grpc", "service": "ledger.Service", "grpc_method": "Verify" },
                    "output": { "protocol": "grpc", "status_code": 14, "status_message": "UNAVAILABLE" },
                    "assertions": [{ "name": "Ledger synced", "passed": false, "error": "Expected ok" }]
                }
            ]
        }));
        let context = RunContext {
            workflow_version: Some(v(json!(4))),
            workflow_is_draft: Some(v(json!(true))),
            environment_id: Some(v(json!("env_1"))),
            environment_name: Some(v(json!(" Staging "))),
            client_version: Some(v(json!("0.12.0"))),
            node_types: vec![
                Some("start".into()),
                Some("http_request".into()),
                Some("grpc_unary".into()),
            ],
            edge_count: 2,
            stop_on_failure: Some(v(json!(true))),
        };
        let payload = to_json(&build_run_payload(&context, &result, None));
        assert_eq!(payload["workflow_version"], 4.0);
        assert_eq!(payload["workflow_is_draft"], true);
        assert_eq!(payload["environment_name"], "Staging");
        assert_eq!(payload["client_version"], "0.12.0");
        assert_eq!(payload["duration_ms"], 540.0);
        let meta = &payload["summary"]["meta"];
        assert_eq!(meta["protocols"], json!(["http", "grpc"]));
        assert_eq!(meta["passedSteps"], 1.0);
        assert_eq!(meta["failedSteps"], 1.0);
        assert_eq!(meta["nodeCount"], 3.0);
        assert_eq!(meta["edgeCount"], 2.0);
        assert_eq!(meta["stopOnFailure"], true);
        assert_eq!(meta["firstErrorNodeId"], "n_grpc");
        assert_eq!(meta["firstErrorNodeLabel"], "Verify Ledger");
        assert_eq!(meta["firstErrorMessage"], "gRPC 14 UNAVAILABLE");
        assert_eq!(meta["envSyncedKeys"], json!(["auth_token", "order_id"]));
        assert!(meta.get("triggerCount").is_none());
        let text = payload.to_string();
        assert!(!text.contains("super_secret_value"));
        assert!(!text.contains("key=123"));
        let steps = &payload["summary"]["steps"];
        assert_eq!(steps[0]["targetLabel"], "POST https://api.test/orders");
        assert_eq!(steps[0]["statusCodeLabel"], "201 Created");
        assert_eq!(steps[1]["statusCodeLabel"], "gRPC 14 UNAVAILABLE");
        assert_eq!(steps[1]["assertionsFailed"], 1.0);
        assert_eq!(steps[1]["failedAssertions"], json!(["Ledger synced"]));

        // Explicit synced keys win; live runs record the trigger count.
        let live = v(json!({ "mode": "live", "steps": [
            { "status": "passed", "triggerIndex": 3, "durationMs": 1, "assertions": [] }
        ]}));
        let payload = to_json(&build_run_payload(
            &RunContext::default(),
            &live,
            Some(vec!["b".into(), "B".into(), "a".into()]),
        ));
        assert_eq!(
            payload["summary"]["meta"]["envSyncedKeys"],
            json!(["B", "a", "b"])
        );
        assert_eq!(payload["summary"]["meta"]["triggerCount"], 3.0);
        assert_eq!(payload["environment_id"], serde_json::Value::Null);
        assert_eq!(payload["environment_name"], serde_json::Value::Null);
    }

    #[test]
    fn payload_caps_steps_errors_and_assertion_names() {
        let steps: Vec<serde_json::Value> = (0..60)
            .map(|i| json!({
                "nodeId": format!("n{i}"), "nodeLabel": "Step", "status": "failed", "durationMs": -4,
                "error": "e".repeat(700),
                "assertions": (0..7).map(|j| json!({ "name": format!("a{j}"), "passed": false })).collect::<Vec<_>>()
            }))
            .collect();
        let payload = to_json(&build_run_payload(
            &RunContext::default(),
            &v(json!({ "steps": steps })),
            None,
        ));
        let saved = payload["summary"]["steps"].as_array().expect("steps");
        assert_eq!(saved.len(), 50);
        assert_eq!(saved[0]["durationMs"], 0.0);
        assert_eq!(
            saved[0]["error"]
                .as_str()
                .expect("error")
                .encode_utf16()
                .count(),
            500
        );
        assert_eq!(
            saved[0]["failedAssertions"]
                .as_array()
                .expect("names")
                .len(),
            5
        );
        assert_eq!(payload["summary"]["meta"]["failedSteps"], 60.0);
        assert_eq!(payload["workflow_version"], serde_json::Value::Null);

        // An assertion failure supplies the step error when the step has none.
        let payload = to_json(&build_run_payload(
            &RunContext::default(),
            &v(json!({ "steps": [
                { "status": "failed", "assertions": [{ "name": "Body ok", "passed": false }] }
            ]})),
            None,
        ));
        assert_eq!(
            payload["summary"]["meta"]["firstErrorMessage"],
            "Assertion failed: Body ok"
        );
    }

    #[test]
    fn protocols_come_from_steps_else_the_definition() {
        let steps = [
            v(json!({ "nodeType": "fix_send" })),
            v(json!({ "output": { "protocol": "grpc" } })),
            v(json!({ "request": { "protocol": "http" }, "nodeType": "grpc_unary" })),
            v(json!({ "nodeType": "fix_session" })),
        ];
        assert_eq!(extract_protocols(&steps, None), ["fix", "grpc", "http"]);
        let types = [
            Some("start".to_owned()),
            Some("grpc_stream".to_owned()),
            None,
            Some("http_request".to_owned()),
        ];
        assert_eq!(extract_protocols(&[], Some(&types)), ["grpc", "http"]);
    }

    #[test]
    fn parses_legacy_and_malformed_summaries() {
        let legacy = run(json!({ "status": "failed", "summary": { "steps": [{
            "nodeId": "n1", "nodeLabel": "Legacy Step", "status": "failed", "durationMs": 90,
            "error": "Timeout", "assertionsPassed": 0, "assertionsFailed": 1
        }]}}));
        let parsed = to_json(&parse_run_summary(&legacy));
        assert_eq!(parsed["steps"].as_array().map(Vec::len), Some(1));
        assert_eq!(parsed["failedSteps"], 1.0);
        assert_eq!(parsed["firstFailure"]["nodeLabel"], "Legacy Step");
        assert_eq!(parsed["firstFailure"]["message"], "Timeout");

        let messy = run(json!({ "summary": {
            "meta": { "protocols": ["grpc", "bogus", "grpc"], "passedSteps": 9 },
            "steps": [null, 5, "x", { "nodeId": 7, "status": 0, "durationMs": "slow", "error": "  ", "assertionsFailed": 2, "protocol": "http" }]
        }}));
        let parsed = to_json(&parse_run_summary(&messy));
        let steps = parsed["steps"].as_array().expect("steps");
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0]["nodeId"], "7");
        assert_eq!(steps[0]["nodeLabel"], "7");
        assert_eq!(steps[0]["status"], "passed");
        assert_eq!(steps[0]["durationMs"], 0.0);
        assert!(steps[0].get("error").is_none());
        assert_eq!(parsed["passedSteps"], 9.0);
        assert_eq!(parsed["protocols"], json!(["grpc", "http"]));
        assert_eq!(parsed["firstFailure"], serde_json::Value::Null);

        let failed_assertions = run(
            json!({ "summary": { "steps": [{ "nodeId": "", "status": "failed", "assertionsFailed": 2 }] } }),
        );
        let parsed = to_json(&parse_run_summary(&failed_assertions));
        assert_eq!(
            parsed["firstFailure"],
            json!({ "nodeLabel": "Step", "message": "2 assertion(s) failed" })
        );

        let meta_failure = run(json!({ "summary": { "meta": { "firstErrorNodeLabel": "X" } } }));
        assert_eq!(
            to_json(&parse_run_summary(&meta_failure))["firstFailure"],
            json!({ "nodeLabel": "X", "message": "Failed" })
        );
        assert_eq!(
            to_json(&parse_run_summary(&run(json!({ "summary": "text" }))))["steps"],
            json!([])
        );
    }

    #[test]
    fn formats_durations() {
        let cases = [
            (145.0, "145ms"),
            (999.4, "999ms"),
            (999.5, "1.00s"),
            (1240.0, "1.24s"),
            (15_200.0, "15.2s"),
            (59_999.6, "60m"),
            (60_000.0, "1m"),
            (74_000.0, "1m 14s"),
            (3_600_000.0, "1h"),
            (3_660_000.0, "1h 1m"),
            (-1.0, "0ms"),
            (f64::NAN, "0ms"),
            (f64::INFINITY, "0ms"),
        ];
        for (ms, expected) in cases {
            if expected == "60m" {
                // 59_999.6 rounds to 60_000, which is one minute.
                assert_eq!(format_run_duration(ms), "1m");
            } else {
                assert_eq!(format_run_duration(ms), expected, "{ms}");
            }
        }
    }

    #[test]
    fn computes_deltas_between_runs_of_the_same_mode() {
        let prev = run(json!({ "status": "passed", "duration_ms": 200 }));
        let curr = run(json!({ "status": "failed", "duration_ms": 350 }));
        let delta = to_json(&compute_run_delta(&curr, Some(&prev)));
        assert_eq!(delta["durationDeltaMs"], 150.0);
        assert_eq!(delta["durationDeltaLabel"], "+150ms");
        assert_eq!(delta["isSlower"], true);
        assert_eq!(delta["statusTransition"], "regressed");

        let recovered = to_json(&compute_run_delta(&prev, Some(&curr)));
        assert_eq!(recovered["durationDeltaLabel"], "-150ms");
        assert_eq!(recovered["statusTransition"], "recovered");
        let same = to_json(&compute_run_delta(&prev, Some(&prev)));
        assert_eq!(same["durationDeltaLabel"], "±0ms");
        assert_eq!(same["statusTransition"], serde_json::Value::Null);

        let live = run(json!({ "mode": "live" }));
        assert!(compute_run_delta(&live, Some(&prev)).is_none());
        assert!(compute_run_delta(&curr, None).is_none());
    }

    #[test]
    fn builds_the_markdown_report() {
        let report = build_history_copy_text(&run(json!({
            "workflow_is_draft": true,
            "status": "failed",
            "summary": {
                "meta": { "envSyncedKeys": ["token"], "protocols": ["http"] },
                "steps": [
                    { "nodeLabel": "Login", "status": "passed", "durationMs": 12, "targetLabel": "POST https://x", "statusCodeLabel": "200 OK" },
                    { "nodeLabel": "Fetch", "status": "failed", "durationMs": 7, "error": "Boom" },
                    { "nodeLabel": "Later", "status": "skipped", "durationMs": 0 }
                ]
            }
        })));
        let expected = [
            "### Workflow Run — FAILED",
            "- **Version:** v4 (draft)",
            "- **Executed By:** Robby Alvian <robby@example.com>",
            "- **Mode:** TEST",
            "- **Environment:** Staging",
            "- **Duration:** 240ms",
            "- **Steps:** 2 (1 passed, 1 failed)",
            "- **Assertions:** 3/3",
            "- **Started:** 2026-12-02T10:00:00.000Z",
            "- **Finished:** 2026-12-02T10:00:00.240Z",
            "- **Client Version:** v0.12.0",
            "- **Protocols:** HTTP",
            "- **Env Vars Updated:** token",
            "- **Root Cause:** [Fetch] Boom",
            "",
            "#### Steps",
            "1. [PASS] **Login** (POST https://x · 200 OK · 12ms)",
            "2. [FAIL] **Fetch** (7ms) — Boom",
            "3. [SKIPPED] **Later** (0ms)",
        ]
        .join("\n");
        assert_eq!(report, expected);

        let bare = build_history_copy_text(&run(json!({
            "workflow_version": null, "triggered_by_user": null, "environment_name": "",
            "finished_at": null, "client_version": null
        })));
        assert!(bare.contains("- **Version:** unknown"));
        assert!(bare.contains("- **Executed By:** Unknown user"));
        assert!(bare.contains("- **Environment:** No environment"));
        assert!(!bare.contains("Finished"));
    }
}

mod console {
    use super::*;

    #[test]
    fn summarizes_step_status_codes_durations_and_sizes() {
        let http = step(json!({
            "status": "failed", "durationMs": 245,
            "output": { "protocol": "http", "status_code": 500, "status_text": "Internal Server Error", "response_time_ms": 238, "response_size_bytes": 2048 }
        }));
        let summary = to_json(&step_status_summary(&http));
        assert_eq!(
            summary,
            json!({
                "statusLabel": "FAILED", "statusCodeLabel": "500 Internal Server Error",
                "tone": "fail", "durationLabel": "238ms", "sizeLabel": "2.0 KB"
            })
        );

        let grpc = step(
            json!({ "output": { "protocol": "grpc", "status_code": 14, "status_message": "UNAVAILABLE" } }),
        );
        assert_eq!(
            to_json(&step_status_summary(&grpc))["statusCodeLabel"],
            "gRPC 14 UNAVAILABLE"
        );
        let fix = step(json!({ "output": { "protocol": "fix", "status_text": "35=W" } }));
        assert_eq!(
            to_json(&step_status_summary(&fix))["statusCodeLabel"],
            "35=W"
        );
        let null_code = step(json!({ "output": { "protocol": "http", "status_code": null } }));
        assert_eq!(
            to_json(&step_status_summary(&null_code))["statusCodeLabel"],
            "null"
        );
        let bare = step(json!({ "status": "running", "durationMs": 12.5 }));
        assert_eq!(
            to_json(&step_status_summary(&bare)),
            json!({
                "statusLabel": "RUNNING", "statusCodeLabel": null, "tone": "neutral", "durationLabel": "13ms", "sizeLabel": null
            })
        );
    }

    #[test]
    fn formats_byte_sizes() {
        assert_eq!(format_bytes(Some(512.0)).as_deref(), Some("512 B"));
        assert_eq!(format_bytes(Some(2048.0)).as_deref(), Some("2.0 KB"));
        assert_eq!(
            format_bytes(Some(1024.0 * 1024.0 * 1.5)).as_deref(),
            Some("1.50 MB")
        );
        assert_eq!(format_bytes(None), None);
        assert_eq!(format_bytes(Some(-1.0)), None);
        assert_eq!(format_bytes(Some(f64::NAN)), None);
    }

    #[test]
    fn sorts_header_entries_and_joins_lists() {
        let output = v(json!({ "headers": {
            "x-trace-id": "abc-123", "content-type": "application/json", "set-cookie": ["a=1", "b=2"], "Empty": null
        }}));
        let rows = output_header_entries(Some(&output));
        let expected: Vec<(String, String)> = [
            ("content-type", "application/json"),
            ("Empty", ""),
            ("set-cookie", "a=1, b=2"),
            ("x-trace-id", "abc-123"),
        ]
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
        assert_eq!(rows, expected);
        let grpc = v(json!({ "metadata": { "grpc-status": "14" } }));
        assert_eq!(
            output_header_entries(Some(&grpc)),
            [("grpc-status".to_owned(), "14".to_owned())]
        );
        assert!(output_header_entries(Some(&Value::Null)).is_empty());
        let cookies = v(json!({ "headers": { "set-cookie": "a=1; Path=/\nb=2" } }));
        assert_eq!(
            output_header_entries(Some(&cookies)),
            [
                ("set-cookie".to_owned(), "a=1; Path=/".to_owned()),
                ("set-cookie".to_owned(), "b=2".to_owned()),
            ]
        );

        let request = v(
            json!({ "protocol": "http", "headers": { "Idempotency-Key": "uuid-123", "Content-Type": "application/json" } }),
        );
        assert_eq!(
            request_header_entries(Some(&request)),
            [
                ("Content-Type".to_owned(), "application/json".to_owned()),
                ("Idempotency-Key".to_owned(), "uuid-123".to_owned()),
            ]
        );
        let grpc_request = v(
            json!({ "protocol": "grpc", "headers": { "ignored": "x" }, "metadata": { "x-idem": "g-1", "authorization": "Bearer tok" } }),
        );
        assert_eq!(
            request_header_entries(Some(&grpc_request)),
            [
                ("authorization".to_owned(), "Bearer tok".to_owned()),
                ("x-idem".to_owned(), "g-1".to_owned()),
            ]
        );
    }

    #[test]
    fn builds_variable_rows_environment_first() {
        let vars = v(
            json!({ "Z_LOCAL": "1", "A_LOCAL": "2", "IDEMPOTENCY_KEY": "uuid-9", "AUTH_TOKEN": "jwt-1" }),
        );
        let entries = v(json!({
            "IDEMPOTENCY_KEY": { "key": "IDEMPOTENCY_KEY", "value": "uuid-9", "scope": "environment", "source": "Pre-script · Create Order", "syncedToEnvironment": true },
            "AUTH_TOKEN": { "key": "AUTH_TOKEN", "value": "jwt-1", "scope": "environment", "source": "Post-script · Login", "syncedToEnvironment": false },
            "Z_LOCAL": { "key": "Z_LOCAL", "value": "1", "scope": "local", "source": "Extract · Login" },
            "s1::TOKEN": { "key": "TOKEN", "value": "scoped", "scope": "local", "startNodeId": "s1", "startNodeLabel": "Start B" },
            "s2::TOKEN": { "key": "TOKEN", "value": "other", "scope": "local", "startNodeId": "s2", "startNodeLabel": "Start A" }
        }));
        let (vars, entries) = (
            vars.as_object().expect("vars"),
            entries.as_object().expect("entries"),
        );
        let rows = console_variable_rows(vars, entries, "all");
        let summary: Vec<(String, String, String)> = rows
            .iter()
            .map(|r| (r.key.clone(), r.value.to_display(), r.source.to_display()))
            .collect();
        let expected: Vec<(String, String, String)> = [
            ("AUTH_TOKEN", "jwt-1", "Post-script · Login"),
            ("IDEMPOTENCY_KEY", "uuid-9", "Pre-script · Create Order"),
            ("A_LOCAL", "2", "Workflow"),
            ("TOKEN", "other", "Workflow"),
            ("TOKEN", "scoped", "Workflow"),
            ("Z_LOCAL", "1", "Extract · Login"),
        ]
        .iter()
        .map(|(a, b, c)| ((*a).to_owned(), (*b).to_owned(), (*c).to_owned()))
        .collect();
        assert_eq!(summary, expected);
        assert_eq!(rows[3].start_node_label, Some(v(json!("Start A"))));
        assert_eq!(rows[0].synced_to_environment, Some(v(json!(false))));

        let env_only: Vec<String> = console_variable_rows(vars, entries, "environment")
            .into_iter()
            .map(|r| r.key)
            .collect();
        assert_eq!(env_only, ["AUTH_TOKEN", "IDEMPOTENCY_KEY"]);
        let local_only: Vec<String> = console_variable_rows(vars, entries, "local")
            .into_iter()
            .map(|r| r.key)
            .collect();
        assert_eq!(local_only, ["A_LOCAL", "TOKEN", "TOKEN", "Z_LOCAL"]);
    }

    #[test]
    fn opens_once_per_failure_on_the_root_cause() {
        let steps = json!([
            { "id": "step_display", "status": "failed" },
            { "id": "step_http", "status": "failed" },
            { "id": "step_ok", "status": "passed" }
        ]);
        let decide = |runtime: serde_json::Value, last: Option<&str>| {
            to_json(&failure_auto_open(&v(runtime), last))
        };
        let closed = json!({ "shouldOpen": false, "autoOpenKey": null, "failedStepId": null });
        assert_eq!(
            decide(
                json!({ "runId": null, "mode": "test", "status": "idle", "steps": [] }),
                None
            ),
            closed
        );
        assert_eq!(
            decide(
                json!({ "runId": "ok", "mode": "test", "status": "passed", "steps": [{ "id": "a", "status": "passed" }] }),
                None
            ),
            closed
        );

        let first = decide(
            json!({ "runId": "run_fail_1", "mode": "test", "status": "failed", "steps": steps }),
            None,
        );
        assert_eq!(
            first,
            json!({ "shouldOpen": true, "autoOpenKey": "run:run_fail_1", "failedStepId": "step_http" })
        );
        let repeat = decide(
            json!({ "runId": "run_fail_1", "mode": "test", "status": "failed", "steps": steps }),
            Some("run:run_fail_1"),
        );
        assert_eq!(repeat["shouldOpen"], false);
        assert_eq!(repeat["failedStepId"], "step_http");
        let next = decide(
            json!({ "runId": "run_fail_2", "mode": "test", "status": "failed", "steps": steps }),
            Some("run:run_fail_1"),
        );
        assert_eq!(next["shouldOpen"], true);

        let live1 = decide(
            json!({ "runId": "live_1", "mode": "live", "status": "running", "steps": [steps[1]] }),
            None,
        );
        assert_eq!(
            live1,
            json!({ "shouldOpen": true, "autoOpenKey": "live:step_http", "failedStepId": "step_http" })
        );
        let live2 = decide(
            json!({ "runId": "live_1", "mode": "live", "status": "running", "steps": steps }),
            Some("live:step_http"),
        );
        assert_eq!(live2["failedStepId"], "step_display");
        assert_eq!(live2["shouldOpen"], true);

        // A failed run with no failed step still opens, keyed by the run.
        let no_step = decide(
            json!({ "startedAt": "t0", "mode": "test", "status": "error", "steps": [] }),
            None,
        );
        assert_eq!(
            no_step,
            json!({ "shouldOpen": true, "autoOpenKey": "run:t0", "failedStepId": null })
        );
    }
}

mod persistent_variables {
    use super::*;

    fn rule(step: serde_json::Value) -> Value {
        v(json!({ "type": "increment", "step": step }))
    }

    fn definition(variables: serde_json::Value, start_vars: serde_json::Value) -> Value {
        let nodes: Vec<serde_json::Value> = start_vars
            .as_object()
            .expect("object")
            .iter()
            .map(|(id, vars)| json!({ "id": id, "type": "start", "data": { "label": id, "variables": vars } }))
            .collect();
        v(json!({ "nodes": nodes, "edges": [], "variables": variables }))
    }

    #[test]
    fn increments_numbers_and_refuses_others() {
        assert_eq!(apply_rule("4", Some(&rule(json!(1)))), Ok("5".to_owned()));
        assert_eq!(apply_rule("", Some(&rule(json!(2)))), Ok("2".to_owned()));
        assert_eq!(apply_rule("10", Some(&rule(json!(-3)))), Ok("7".to_owned()));
        assert_eq!(
            apply_rule("0.1", Some(&rule(json!(0.2)))),
            Ok("0.3".to_owned())
        );
        assert_eq!(
            apply_rule(" 7 ", Some(&rule(json!("2")))),
            Ok("9".to_owned())
        );
        assert_eq!(
            apply_rule("0x10", Some(&rule(json!(1)))),
            Ok("17".to_owned())
        );
        assert_eq!(
            apply_rule("abc", Some(&rule(json!(1)))),
            Err("\"abc\" is not a number".to_owned())
        );
        assert_eq!(
            apply_rule("Infinity", Some(&rule(json!(1)))),
            Err("\"Infinity\" is not a number".to_owned())
        );
        assert_eq!(
            apply_rule("1", Some(&rule(json!(0)))),
            Err("step is 0".to_owned())
        );
        assert_eq!(
            apply_rule("1", Some(&rule(json!("x")))),
            Err("step is 0".to_owned())
        );
        assert_eq!(
            apply_rule("1", Some(&v(json!({ "type": "other" })))),
            Err("unknown rule".to_owned())
        );
        assert_eq!(apply_rule("1", None), Err("no rule".to_owned()));
        assert_eq!(
            apply_rule("1", Some(&Value::Null)),
            Err("no rule".to_owned())
        );
    }

    #[test]
    fn describes_rules() {
        assert_eq!(
            describe_rule(Some(&rule(json!(1)))).as_deref(),
            Some("+1 per run")
        );
        assert_eq!(
            describe_rule(Some(&rule(json!(-2)))).as_deref(),
            Some("-2 per run")
        );
        assert_eq!(
            describe_rule(Some(&rule(json!(0.5)))).as_deref(),
            Some("+0.5 per run")
        );
        assert_eq!(describe_rule(Some(&rule(json!(0)))), None);
        assert_eq!(describe_rule(Some(&Value::Null)), None);
        assert_eq!(describe_rule(None), None);
    }

    #[test]
    fn applies_rules_to_enabled_persistent_variables_only() {
        let d = definition(
            json!([
                { "id": "p", "key": "counter", "value": "1", "type": "persistent", "rule": { "type": "increment", "step": 1 } },
                { "id": "t", "key": "temp", "value": "1", "rule": { "type": "increment", "step": 1 } },
                { "id": "off", "key": "off", "value": "1", "enabled": false, "type": "persistent", "rule": { "type": "increment", "step": 1 } }
            ]),
            json!({}),
        );
        let result = to_json(&compute_persistent_updates(&d, &[]));
        assert_eq!(
            result,
            json!({
                "updates": [{ "itemId": "p", "key": "counter", "previous": "1", "next": "2", "reason": "rule" }],
                "warnings": []
            })
        );
    }

    #[test]
    fn the_last_script_write_beats_the_rule() {
        let d = definition(
            json!([{ "id": "p", "key": "counter", "value": "1", "type": "persistent", "rule": { "type": "increment", "step": 1 } }]),
            json!({}),
        );
        let sets = [
            v(json!({ "key": "counter", "value": "50" })),
            v(json!({ "key": " counter ", "value": "100" })),
        ];
        let updates = compute_persistent_updates(&d, &sets).updates;
        assert_eq!(updates.len(), 1);
        assert_eq!(
            (updates[0].next.as_str(), updates[0].reason),
            ("100", "script")
        );

        // A script writing the same value records no update and skips the rule.
        let same = [v(json!({ "key": "counter", "value": "1" }))];
        assert!(compute_persistent_updates(&d, &same).updates.is_empty());
    }

    #[test]
    fn ignores_temporary_and_unknown_keys() {
        let d = definition(
            json!([{ "id": "t", "key": "temp", "value": "1" }]),
            json!({}),
        );
        let sets = [
            v(json!({ "key": "temp", "value": "2" })),
            v(json!({ "key": "nope", "value": "x" })),
        ];
        assert!(compute_persistent_updates(&d, &sets).updates.is_empty());
    }

    #[test]
    fn routes_start_scoped_writes_to_the_start_variable_first() {
        let d = definition(
            json!([{ "id": "wf", "key": "token", "value": "w", "type": "persistent" }]),
            json!({ "s1": [{ "id": "s1v", "key": "token", "value": "a", "type": "persistent" }], "s2": [] }),
        );
        let sets = [
            v(json!({ "key": "token", "value": "from-s1", "startNodeId": "s1" })),
            v(json!({ "key": "token", "value": "from-s2", "startNodeId": "s2" })),
        ];
        let updates: Vec<(String, Option<String>, String)> = compute_persistent_updates(&d, &sets)
            .updates
            .into_iter()
            .map(|u| (u.item_id.to_display(), u.start_node_id, u.next))
            .collect();
        assert_eq!(
            updates,
            [
                ("wf".to_owned(), None, "from-s2".to_owned()),
                (
                    "s1v".to_owned(),
                    Some("s1".to_owned()),
                    "from-s1".to_owned()
                ),
            ]
        );
    }

    #[test]
    fn later_duplicates_win_and_failed_rules_warn() {
        let d = definition(
            json!([
                { "id": "first", "key": "n", "value": "1", "type": "persistent", "rule": { "type": "increment", "step": 1 } },
                { "id": "second", "key": "n", "value": "abc", "type": "persistent", "rule": { "type": "increment", "step": 1 } },
                { "id": "zero", "key": "z", "value": "1", "type": "persistent", "rule": { "type": "increment", "step": 0 } }
            ]),
            json!({}),
        );
        let result = compute_persistent_updates(&d, &[]);
        assert!(result.updates.is_empty());
        assert_eq!(
            result.warnings,
            ["Rule for \"n\" skipped: \"abc\" is not a number"]
        );
    }

    #[test]
    fn formats_updates_for_the_console() {
        assert_eq!(
            format_persistent_update("counter", "1", "2", "rule"),
            "counter: 1 → 2 (rule)"
        );
        assert_eq!(
            format_persistent_update("seen", "", "x", "script"),
            "seen: <empty> → x (set by script)"
        );
    }
}

mod catalog {
    use super::*;

    fn definition() -> Value {
        v(json!({
            "nodes": [
                { "id": "s1", "type": "start", "data": { "label": "Login flow", "variables": [
                    { "id": "sv1", "key": "user", "value": "alice" },
                    { "id": "sv2", "key": "off", "value": "x", "enabled": false }
                ]}},
                { "id": "login", "type": "http_request", "data": { "label": "Login", "extractors": [
                    { "id": "x1", "variable": "token", "source": "body.json.token" },
                    { "id": "x2", "variable": "", "source": "body.json.ignored" }
                ]}},
                { "id": "delay", "type": "transform", "data": { "label": "Wait", "transform_mode": "delay", "extractors": [
                    { "id": "x3", "variable": "nope", "source": "x" }
                ]}}
            ],
            "edges": [],
            "variables": [
                { "id": "w1", "key": "base", "value": "https://api" },
                { "id": "w2", "key": "counter", "value": "3", "type": "persistent", "rule": { "type": "increment", "step": 1 } }
            ]
        }))
    }

    fn by_key(groups: &serde_json::Value) -> serde_json::Map<String, serde_json::Value> {
        groups
            .as_array()
            .expect("groups")
            .iter()
            .flat_map(|g| g["entries"].as_array().expect("entries").iter())
            .map(|e| (e["key"].as_str().expect("key").to_owned(), e.clone()))
            .collect()
    }

    #[test]
    fn lists_workflow_start_and_extracted_variables_before_a_run() {
        let groups = to_json(&build_catalog(&definition(), None));
        let shape: Vec<serde_json::Value> = groups
            .as_array()
            .expect("groups")
            .iter()
            .map(|g| {
                json!([
                    g["origin"],
                    g["label"],
                    g["entries"]
                        .as_array()
                        .expect("entries")
                        .iter()
                        .map(|e| e["key"].clone())
                        .collect::<Vec<_>>()
                ])
            })
            .collect();
        assert_eq!(
            shape,
            [
                json!(["workflow", "Workflow", ["base", "counter"]]),
                json!(["start", "Login flow", ["user"]]),
                json!(["extracted", "Login", ["token"]]),
            ]
        );
        let counter = &groups[0]["entries"][1];
        assert_eq!(counter["type"], "persistent");
        assert_eq!(counter["rule"], json!({ "type": "increment", "step": 1 }));
        assert_eq!(counter["itemRef"], json!({ "index": 1 }));
        assert_eq!(groups[0]["entries"][0]["rule"], serde_json::Value::Null);
        let user = &groups[1]["entries"][0];
        assert_eq!(user["id"], "start:s1:sv1");
        assert_eq!(user["itemRef"], json!({ "nodeIndex": 0, "index": 0 }));
        assert_eq!(user["sourceNodeLabel"], "Login flow");
        let token = &groups[2]["entries"][0];
        assert_eq!(token["pending"], true);
        assert_eq!(token["value"], "");
        assert_eq!(token["note"], "Filled when Login runs");
        assert_eq!(token["sourcePath"], "body.json.token");
    }

    #[test]
    fn uses_last_run_values_for_temporary_and_extracted_variables() {
        let runtime = v(json!({
            "variables": { "base": "https://override", "counter": "99", "token": "abc", "extra": "1" },
            "variableEntries": {
                "s1::user": { "key": "user", "value": "bob", "scope": "local", "source": "Login flow", "startNodeId": "s1" },
                "s1::token": { "key": "token", "value": "abc", "scope": "local", "source": "Extract · Login", "startNodeId": "s1" },
                "s1::extra": { "key": "extra", "value": "1", "scope": "local", "source": "Post-script · Login", "startNodeId": "s1" },
                "envOnly": { "key": "envOnly", "value": "e", "scope": "environment", "source": "Post-script · Login" }
            },
            "nodeStates": { "login": { "status": "passed" } }
        }));
        let entries = by_key(&to_json(&build_catalog(&definition(), Some(&runtime))));
        assert_eq!(entries["base"]["value"], "https://override");
        assert!(entries["base"].get("lastRunValue").is_none());
        // Persistent: the definition holds the written-back value; the last run is shown aside.
        assert_eq!(entries["counter"]["value"], "3");
        assert_eq!(entries["counter"]["lastRunValue"], "99");
        assert_eq!(entries["user"]["value"], "bob");
        assert_eq!(entries["token"]["value"], "abc");
        assert_eq!(entries["token"]["pending"], false);
        assert_eq!(entries["extra"]["origin"], "script");
        assert_eq!(entries["extra"]["sourceNodeLabel"], "Login");
        assert_eq!(entries["extra"]["sourceDetail"], "Post-script · Login");
        assert!(
            !entries.contains_key("envOnly"),
            "environment updates are not workflow variables"
        );
    }

    #[test]
    fn notes_extractors_that_found_nothing() {
        let runtime = v(json!({ "nodeStates": { "login": { "status": "failed" } } }));
        let entries = by_key(&to_json(&build_catalog(&definition(), Some(&runtime))));
        assert_eq!(entries["token"]["pending"], true);
        assert_eq!(entries["token"]["note"], "Not found in the last Login run");

        // A node that ran keeps the flat run value when no entry names it.
        let runtime = v(
            json!({ "variables": { "token": "flat" }, "nodeStates": { "login": { "status": "listening" } } }),
        );
        let entries = by_key(&to_json(&build_catalog(&definition(), Some(&runtime))));
        assert_eq!(entries["token"]["value"], "flat");
    }
}

mod extractor_assist {
    use super::*;
    use crate::workflow::extractor::{
        format_value_preview, parse_path_segments, path_suggestions, rank_suggestions,
        suggest_variable_name, RankInput,
    };

    fn paths(output: serde_json::Value) -> Vec<String> {
        path_suggestions(&v(output))
            .into_iter()
            .map(|s| s.path)
            .collect()
    }

    #[test]
    fn suggests_body_array_special_key_header_and_status_paths() {
        // Parsed from text: `json!` would sort the keys, and JS key order matters here.
        let output = crate::js::json::parse(
            r#"{
                "protocol": "http", "status_code": 200, "status_text": "OK", "response_time_ms": 42,
                "headers": { "x-request-id": "req_77", "content-type": "application/json" },
                "body": {
                    "ok": true, "access-token": "jwt_secret_123",
                    "user": { "id": 9, "name": "Alex" },
                    "roles": ["admin", "trader", "ops", "extra_4th"]
                }
            }"#,
        )
        .expect("valid JSON");
        let suggestions = path_suggestions(&output);
        let rows: Vec<(String, String, &str, String)> = suggestions
            .into_iter()
            .map(|s| (s.path, s.leaf_key, s.value_type, s.preview_value))
            .collect();
        let expected = [
            ("body.json.ok", "ok", "boolean", "true"),
            (
                "body.json[\"access-token\"]",
                "access-token",
                "string",
                "\"jwt_secret_123\"",
            ),
            ("body.json.user.id", "id", "number", "9"),
            ("body.json.user.name", "name", "string", "\"Alex\""),
            ("body.json.roles", "roles", "array", "[4 items]"),
            ("body.json.roles[0]", "roles", "string", "\"admin\""),
            ("body.json.roles[1]", "roles", "string", "\"trader\""),
            ("body.json.roles[2]", "roles", "string", "\"ops\""),
            (
                "headers.content-type",
                "content-type",
                "string",
                "\"application/json\"",
            ),
            (
                "headers.x-request-id",
                "x-request-id",
                "string",
                "\"req_77\"",
            ),
            ("status_code", "status_code", "number", "200"),
            ("status_text", "status_text", "string", "\"OK\""),
            ("response_time_ms", "response_time_ms", "number", "42"),
        ];
        let expected: Vec<(String, String, &str, String)> = expected
            .iter()
            .map(|(p, l, t, v)| ((*p).to_owned(), (*l).to_owned(), *t, (*v).to_owned()))
            .collect();
        assert_eq!(rows, expected);
    }

    #[test]
    fn grpc_fix_root_arrays_and_text_bodies() {
        let grpc = paths(json!({
            "protocol": "grpc", "status_code": 0, "status_message": "OK",
            "metadata": { "x-grpc-trace": "tr_1" }, "body": { "session": { "jwt": "grpc_jwt" } }
        }));
        assert_eq!(
            grpc,
            [
                "body.session.jwt",
                "metadata.x-grpc-trace",
                "status_code",
                "status_message"
            ]
        );

        let fix = paths(json!({ "protocol": "fix", "fix_message": {
            "fields": [["35", "W"], ["55", "XAUUSD"], ["270", "3650.1"], ["270", "3650.5"]],
            "message_type": "W"
        }}));
        assert_eq!(
            fix,
            ["tag.35", "tag.55", "tag.270", "tag.270[1]", "msg_type"]
        );

        let root_array =
            paths(json!({ "protocol": "http", "body": [{ "id": "row_1", "label": "First" }] }));
        assert_eq!(root_array, ["body.json[0].id", "body.json[0].label"]);

        // JSON text is parsed; other text is offered whole.
        assert_eq!(
            paths(json!({ "body": null, "body_text": " {\"a\":{}} " })),
            ["body.json.a"]
        );
        assert_eq!(
            paths(json!({ "body": "", "body_text": "pong" })),
            ["body.text"]
        );
        assert_eq!(
            paths(json!({ "body": "42", "body_text": "" })),
            Vec::<String>::new()
        );
    }

    #[test]
    fn caps_depth_and_count() {
        let mut deep = json!("leaf");
        for _ in 0..8 {
            deep = json!({ "k": deep, "n": 1 });
        }
        let deep_paths = paths(json!({ "body": deep }));
        assert_eq!(
            deep_paths.last().map(String::as_str),
            Some("body.json.k.k.k.k.k.k.k")
        );
        assert!(deep_paths.contains(&"body.json.k.k.k.k.k.n".to_owned()));

        let wide: serde_json::Map<String, serde_json::Value> =
            (0..400).map(|i| (format!("f{i}"), json!(i))).collect();
        assert_eq!(
            path_suggestions(&v(json!({ "body": wide, "status_code": 1 }))).len(),
            250
        );
    }

    #[test]
    fn previews_values_on_one_line() {
        assert_eq!(format_value_preview(None, 72), "undefined");
        assert_eq!(format_value_preview(Some(&v(json!(null))), 72), "null");
        assert_eq!(
            format_value_preview(Some(&v(json!("a\n\t b"))), 72),
            "\"a b\""
        );
        assert_eq!(
            format_value_preview(Some(&v(json!("abcdef"))), 3),
            "\"abc…\""
        );
        assert_eq!(format_value_preview(Some(&v(json!([1]))), 72), "[1 item]");
        assert_eq!(
            format_value_preview(Some(&v(json!({ "a": 1, "b": 2 }))), 72),
            "{2 keys}"
        );
        assert_eq!(format_value_preview(Some(&v(json!(1e21))), 72), "1e+21");
    }

    #[test]
    fn ranks_by_tokens_matched_then_score() {
        let suggestions = path_suggestions(&v(json!({
            "protocol": "http", "status_code": 200, "headers": { "x-request-id": "req_1" },
            "body": { "data": { "accessToken": "tok_abc", "refreshToken": "ref_xyz" }, "meta": { "requestId": "m_1" } }
        })));
        let inputs: Vec<RankInput> = suggestions
            .iter()
            .map(|s| RankInput {
                path: s.path.clone(),
                leaf_key: s.leaf_key.clone(),
                category: s.category,
                preview_value: s.preview_value.clone(),
            })
            .collect();
        let ranked: Vec<&str> = rank_suggestions(&inputs, "data token")
            .into_iter()
            .map(|i| suggestions[i].path.as_str())
            .collect();
        assert_eq!(
            ranked,
            ["body.json.data.accessToken", "body.json.data.refreshToken"]
        );
        let request: Vec<&str> = rank_suggestions(&inputs, " REQUEST ")
            .into_iter()
            .map(|i| suggestions[i].path.as_str())
            .collect();
        assert_eq!(
            request,
            ["body.json.meta.requestId", "headers.x-request-id"]
        );
        assert_eq!(rank_suggestions(&inputs, "  ").len(), inputs.len());
        assert!(rank_suggestions(&inputs, "nothing").is_empty());
    }

    #[test]
    fn splits_paths_like_the_resolver() {
        let split = |p: &str| parse_path_segments(p);
        assert_eq!(split("a.b[0][\"c d\"]"), ["a", "b", "0", "c d"]);
        assert_eq!(split("a..b"), ["a", "b"]);
        assert_eq!(split("x[ 'q' ].y"), ["x", "q", "y"]);
        assert_eq!(split("x[]"), ["x"]);
        assert_eq!(split("a[unclosed"), ["a", "[unclosed"]);
    }

    #[test]
    fn derives_snake_case_variable_names() {
        let cases = [
            ("body.json.data.accessToken", "access_token"),
            ("body.json.users[0].email", "email"),
            ("body.json.items[0]", "items"),
            ("headers.x-request-id", "x_request_id"),
            ("tag.270[1]", "tag_270"),
            ("tag.55", "tag_55"),
            ("tag.", ""),
            ("tag.[1]", ""),
            ("tag.1[2]x", "tag_1[2]x"),
            ("body.json.HTTPResponseCode", "httpresponse_code"),
            ("body.json.v2Name", "v2_name"),
            ("123", "123"),
            ("Ünïcode.naméValue", "nam_value"),
            ("  ", ""),
        ];
        for (path, expected) in cases {
            assert_eq!(suggest_variable_name(path), expected, "{path}");
        }
    }
}

mod auto_layout {
    use crate::workflow::layout::{
        auto_layout, LayoutEdge, LayoutNode, LayoutOptions, LoopFrame, NodeUpdate, Point,
    };

    const FRAME: LoopFrame = LoopFrame {
        top: 64.0,
        right: 32.0,
        bottom: 32.0,
        left: 32.0,
        min_width: 320.0,
        min_height: 200.0,
    };

    fn node(id: &str, kind: &str, parent: Option<&str>, size: (f64, f64)) -> LayoutNode {
        LayoutNode {
            id: id.to_owned(),
            kind: Some(kind.to_owned()),
            parent_id: parent.map(str::to_owned),
            y: Some(0.0),
            width: Some(size.0),
            height: Some(size.1),
        }
    }

    fn edge(source: &str, target: &str) -> LayoutEdge {
        LayoutEdge {
            source: Some(source.to_owned()),
            target: Some(target.to_owned()),
        }
    }

    fn position(update: Option<NodeUpdate>) -> Point {
        update.and_then(|u| u.position).expect("positioned")
    }

    #[test]
    fn layers_a_branching_graph_left_to_right() {
        let nodes = [
            node("start", "start", None, (240.0, 100.0)),
            node("step1", "http_request", None, (320.0, 160.0)),
            node("step2a", "http_request", None, (320.0, 160.0)),
            node("step2b", "grpc_unary", None, (320.0, 160.0)),
            node("assert", "assert", None, (280.0, 120.0)),
        ];
        let edges = [
            edge("start", "step1"),
            edge("step1", "step2a"),
            edge("step1", "step2b"),
            edge("step2a", "assert"),
            edge("step2b", "assert"),
        ];
        let at: Vec<Point> = auto_layout(&nodes, &edges, LayoutOptions::default(), FRAME)
            .into_iter()
            .map(position)
            .collect();
        // Columns at 80, 80+240+84, then +320+84 each; each is centred on the tallest (372).
        let expected = [
            (80.0, 236.0),
            (404.0, 206.0),
            (808.0, 100.0),
            (808.0, 312.0),
            (1212.0, 226.0),
        ];
        assert_eq!(at, expected.map(|(x, y)| Point { x, y }));
    }

    #[test]
    fn resized_nodes_never_overlap() {
        let nodes = [
            node("start", "start", None, (280.0, 140.0)),
            node("eval1", "evaluate", None, (560.0, 420.0)),
            node("eval2", "evaluate", None, (480.0, 360.0)),
            node("disp", "display", None, (400.0, 260.0)),
        ];
        let edges = [
            edge("start", "eval1"),
            edge("start", "eval2"),
            edge("eval1", "disp"),
            edge("eval2", "disp"),
        ];
        let at: Vec<Point> = auto_layout(&nodes, &edges, LayoutOptions::default(), FRAME)
            .into_iter()
            .map(position)
            .collect();
        assert!(at[3].x >= at[1].x + 560.0 + 40.0);
        assert_eq!(at[1].x, at[2].x);
        assert!(at[2].y >= at[1].y + 420.0 + 20.0);
    }

    #[test]
    fn keeps_loop_children_inside_and_sizes_the_loop() {
        let nodes = [
            node("start", "start", None, (240.0, 100.0)),
            node("L", "loop", None, (560.0, 320.0)),
            node("c1", "http_request", Some("L"), (320.0, 160.0)),
            node("c2", "http_request", Some("L"), (320.0, 160.0)),
            node("done", "display", None, (280.0, 120.0)),
            node("orphan", "display", Some("gone"), (280.0, 120.0)),
        ];
        let edges = [edge("start", "L"), edge("c1", "c2"), edge("L", "done")];
        let updates = auto_layout(&nodes, &edges, LayoutOptions::default(), FRAME);
        assert_eq!(
            updates[2],
            Some(NodeUpdate {
                position: Some(Point { x: 32.0, y: 64.0 }),
                width: None,
                height: None
            })
        );
        assert_eq!(position(updates[3]), Point { x: 436.0, y: 64.0 });
        // 436 + 320 + 32 right padding; 64 + 160 + 32 bottom padding.
        let loop_update = updates[1].expect("loop");
        assert_eq!(
            (loop_update.width, loop_update.height),
            (Some(788.0), Some(256.0))
        );
        // The orphan is a top-level root (column 0, 280 wide); the resized loop sets the
        // offset of the column after it.
        assert_eq!(position(updates[1]).x, 80.0 + 280.0 + 84.0);
        assert_eq!(position(updates[4]).x, 444.0 + 788.0 + 84.0);
        assert_eq!(position(updates[5]).x, 80.0);
    }

    #[test]
    fn options_gaps_cycles_and_empty_input() {
        let nodes = [
            node("a", "start", None, (240.0, 100.0)),
            node("b", "http_request", None, (240.0, 100.0)),
        ];
        let options = LayoutOptions {
            start_x: Some(0.0),
            start_y: Some(0.0),
            horizontal_gap: Some(10.0),
            vertical_gap: Some(5.0),
            column_gap: Some(500.0),
        };
        let at: Vec<Point> = auto_layout(&nodes, &[edge("a", "b")], options, FRAME)
            .into_iter()
            .map(position)
            .collect();
        assert_eq!(at, [Point { x: 0.0, y: 0.0 }, Point { x: 500.0, y: 0.0 }]);

        // A cycle with no root lands in the first column, ordered by id.
        let cyclic: Vec<Point> = auto_layout(
            &nodes,
            &[edge("a", "b"), edge("b", "a"), edge("a", "a")],
            LayoutOptions::default(),
            FRAME,
        )
        .into_iter()
        .map(position)
        .collect();
        assert_eq!(
            cyclic,
            [Point { x: 80.0, y: 100.0 }, Point { x: 80.0, y: 252.0 }]
        );
        assert!(auto_layout(&[], &[], LayoutOptions::default(), FRAME).is_empty());
    }
}
