//! Ported from apps/desktop/src/utils/swaggerSync.test.ts, swaggerSyncDedupe.test.ts and
//! endpointIdentity.test.ts (the planning cases; execution stays tested in TypeScript).

use serde_json::{json, Value as Json};

use super::folders::Folder;
use super::identity::{
    customization_score, find_duplicate_endpoints, grpc_endpoint_key, http_endpoint_key,
    merge_user_customizations, normalize_route_path, preference_order, route_path_similarity,
    MOVED_ROUTE_SIMILARITY_THRESHOLD,
};
use super::payload::reconcile_http_payload;
use super::swagger::{
    match_swagger_endpoints, plan_swagger_sync, MatchReason, RemovalReason, SwaggerSyncPlan,
};
use crate::js::json::{self, Value};
use crate::openapi::types::{ParsedHttpEndpoint, ParsedSwaggerService, ParsedSwaggerSpec};

const ROOT: &str = "root";
const BASE: &str = "{{BASE_URL}}";

fn v(value: &Json) -> Value {
    json::parse(&value.to_string()).expect("test value")
}

fn j<T: serde::Serialize>(value: &T) -> Json {
    serde_json::to_value(value).expect("serializable")
}

/// `{ ...base, ...overrides }`
fn spread(base: Json, overrides: &Json) -> Json {
    let mut base = base;
    if let (Some(target), Some(extra)) = (base.as_object_mut(), overrides.as_object()) {
        for (key, value) in extra {
            target.insert(key.clone(), value.clone());
        }
    }
    base
}

fn folder(id: &str, name: &str, parent: Option<&str>) -> Folder {
    Folder {
        id: id.into(),
        name: name.into(),
        parent_folder_id: parent.map(Into::into),
    }
}

fn existing(id: &str, folder_id: &str, method: &str, path: &str, extra: Json, cfg: Json) -> Value {
    let config = spread(
        json!({ "method": method, "url": format!("{BASE}{path}"), "swagger_path": path, "body": "", "headers": {}, "query_params": [] }),
        &cfg,
    );
    let name = extra.get("name").cloned().unwrap_or_else(|| json!(path));
    let endpoint = json!({
        "id": id, "collection_id": "c", "folder_id": folder_id, "name": name, "protocol": "http", "config": config,
        "sort_order": 0, "version": 1, "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
    });
    v(&spread(endpoint, &extra))
}

fn plain(id: &str, folder_id: &str, method: &str, path: &str) -> Value {
    existing(id, folder_id, method, path, json!({}), json!({}))
}

fn op(method: &str, path: &str, tag: &str, operation_id: Option<&str>) -> ParsedHttpEndpoint {
    ParsedHttpEndpoint {
        name: operation_id.unwrap_or(path).into(),
        method: method.into(),
        path: path.into(),
        route_path: Some(path.into()),
        full_url: format!("{BASE}{path}"),
        service_tag: tag.into(),
        operation_id: operation_id.map(Value::from),
        body_type: "none".into(),
        ..ParsedHttpEndpoint::default()
    }
}

/// `{ ...op(...), routePath, fullUrl }`
fn routed(mut fep: ParsedHttpEndpoint, route: &str, full_url: &str) -> ParsedHttpEndpoint {
    fep.route_path = Some(route.into());
    fep.full_url = full_url.into();
    fep
}

fn spec(ops: &[ParsedHttpEndpoint]) -> ParsedSwaggerSpec {
    let mut services: Vec<ParsedSwaggerService> = Vec::new();
    for o in ops {
        match services.iter_mut().find(|s| s.name == o.service_tag) {
            Some(s) => s.endpoints.push(o.clone()),
            None => services.push(ParsedSwaggerService {
                name: o.service_tag.clone(),
                endpoints: vec![o.clone()],
            }),
        }
    }
    ParsedSwaggerSpec {
        services,
        ..ParsedSwaggerSpec::default()
    }
}

fn spec_from(value: Json) -> ParsedSwaggerSpec {
    serde_json::from_value(value).expect("spec")
}

fn fresh_ops(spec: &ParsedSwaggerSpec) -> Vec<&ParsedHttpEndpoint> {
    spec.services.iter().flat_map(|s| &s.endpoints).collect()
}

fn id(ep: &Value) -> String {
    ep.get("id").map(Value::to_display).unwrap_or_default()
}

fn folders() -> Vec<Folder> {
    vec![
        folder(ROOT, "Manager API", None),
        folder("f-auth", "Auth", Some(ROOT)),
    ]
}

fn plan(fs: &[Folder], eps: &[Value], fresh: &ParsedSwaggerSpec) -> SwaggerSyncPlan {
    plan_swagger_sync(ROOT, fs, eps, fresh)
}

fn is_empty(plan: &SwaggerSyncPlan) -> bool {
    plan.services_to_create.is_empty()
        && plan.services_to_delete.is_empty()
        && plan.endpoints_to_create.is_empty()
        && plan.endpoints_to_delete.is_empty()
        && plan.endpoints_to_update.is_empty()
}

fn deletes(plan: &SwaggerSyncPlan) -> Vec<(String, RemovalReason)> {
    plan.endpoints_to_delete
        .iter()
        .map(|d| (d.endpoint_id.clone(), d.reason))
        .collect()
}

fn created_paths(plan: &SwaggerSyncPlan, fresh: &ParsedSwaggerSpec) -> Vec<String> {
    let ops = fresh_ops(fresh);
    plan.endpoints_to_create
        .iter()
        .map(|c| ops[c.endpoint].path.clone())
        .collect()
}

fn cfg(update: &super::swagger::EndpointUpdate) -> Json {
    j(&update.new_config)
}

// ---- endpointIdentity ------------------------------------------------------------------

fn ident_ep(id: &str, config: Json, extra: Json) -> Value {
    let endpoint = json!({
        "id": id, "collection_id": "c", "folder_id": "f", "name": id, "protocol": "http", "config": config,
        "sort_order": 0, "version": 1, "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
    });
    v(&spread(endpoint, &extra))
}

#[test]
fn normalize_route_path_strips_base_query_slashes_case_and_param_names() {
    assert_eq!(
        normalize_route_path("{{BASE_URL}}/Manager/API/v1/users/{id}/?x=1"),
        "/manager/api/v1/users/{}"
    );
    assert_eq!(
        normalize_route_path("http://localhost:9090/manager/api/v1/users/:userId"),
        "/manager/api/v1/users/{}"
    );
    assert_eq!(
        normalize_route_path("manager//api/v1/auth/login"),
        "/manager/api/v1/auth/login"
    );
    assert_eq!(normalize_route_path(""), "/");
}

#[test]
fn http_endpoint_key_prefers_swagger_path_and_normalizes_method() {
    let a = ident_ep(
        "a",
        json!({ "method": "post", "url": "{{BASE_URL}}/manager/api/v1/auth/login" }),
        json!({}),
    );
    let b = ident_ep(
        "b",
        json!({ "method": "POST", "url": "http://other/x", "swagger_path": "/manager/api/v1/auth/login/" }),
        json!({}),
    );
    assert_eq!(http_endpoint_key(&a), "POST /manager/api/v1/auth/login");
    assert_eq!(http_endpoint_key(&a), http_endpoint_key(&b));
}

#[test]
fn grpc_endpoint_key_uses_service_and_method_falling_back_to_name() {
    let a = ident_ep(
        "a",
        json!({ "service": "pkg.Auth", "method": "Login" }),
        json!({ "protocol": "grpc", "name": "Renamed" }),
    );
    let b = ident_ep(
        "b",
        json!({}),
        json!({ "protocol": "grpc", "name": "Login" }),
    );
    assert_eq!(grpc_endpoint_key(&a, None), "pkg.Auth/Login");
    assert_eq!(grpc_endpoint_key(&b, Some("pkg.Auth")), "pkg.Auth/Login");
}

#[test]
fn preference_customizations_win_then_newest() {
    let plain = ident_ep(
        "plain",
        json!({ "method": "GET" }),
        json!({ "updated_at": "2026-06-01T00:00:00Z" }),
    );
    let custom = ident_ep(
        "custom",
        json!({ "method": "GET", "auth": { "auth_type": "bearer", "token": "t" } }),
        json!({}),
    );
    assert!(customization_score(&custom) > customization_score(&plain));
    assert_eq!(preference_order(&[plain, custom], &[0, 1]), vec![1, 0]);

    let older = ident_ep(
        "older",
        json!({ "method": "GET" }),
        json!({ "updated_at": "2026-01-01T00:00:00Z" }),
    );
    let newer = ident_ep(
        "newer",
        json!({ "method": "GET" }),
        json!({ "updated_at": "2026-03-01T00:00:00Z" }),
    );
    assert_eq!(preference_order(&[older, newer], &[0, 1])[0], 1);
}

#[test]
fn find_duplicate_endpoints_groups_by_key_and_reports_non_preferred_members() {
    let eps = [
        ident_ep(
            "a",
            json!({ "method": "POST", "swagger_path": "/manager/api/v1/auth/login" }),
            json!({}),
        ),
        ident_ep(
            "b",
            json!({ "method": "POST", "swagger_path": "/manager/api/v1/auth/login", "pre_request_script": "x()" }),
            json!({}),
        ),
        ident_ep(
            "c",
            json!({ "method": "GET", "swagger_path": "/manager/api/v1/auth/login" }),
            json!({}),
        ),
    ];
    let keys: Vec<String> = eps.iter().map(http_endpoint_key).collect();
    let groups = find_duplicate_endpoints(&eps, &keys);
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].keep, 1);
    assert_eq!(groups[0].duplicates, vec![0]);
}

#[test]
fn merge_user_customizations_adopts_missing_user_data_only() {
    let dup = ident_ep(
        "dup",
        json!({ "auth": { "auth_type": "basic", "username": "u" }, "post_response_script": "check()" }),
        json!({}),
    );
    let kept = v(
        &json!({ "method": "GET", "auth": { "auth_type": "inherit" }, "post_response_script": "mine()" }),
    );
    let (config, merged) = merge_user_customizations(&kept, &[dup], &[0]);
    let config = j(&config);
    assert_eq!(
        config["auth"],
        json!({ "auth_type": "basic", "username": "u" })
    );
    assert_eq!(config["post_response_script"], "mine()");
    assert_eq!(merged, vec!["auth"]);
}

#[test]
fn route_similarity_reordered_prefix_is_a_move_different_action_is_not() {
    assert!(
        (route_path_similarity("/api/v1/manager/auth/login", "/manager/api/v1/auth/login") - 1.0)
            .abs()
            < f64::EPSILON
    );
    assert!(
        route_path_similarity("/api/v1/manager/auth/login", "/manager/api/v1/auth/logout")
            < MOVED_ROUTE_SIMILARITY_THRESHOLD
    );
    assert!(route_path_similarity("/users/{id}", "/users") < MOVED_ROUTE_SIMILARITY_THRESHOLD);
}

#[test]
fn reconcile_preserves_user_edits_adds_new_fields_and_drops_removed_ones() {
    let current = v(
        &json!({ "login": "user_edited_value", "password": "my_secret_password", "obsoleteField": "to_be_dropped" }),
    );
    let fresh = v(
        &json!({ "login": "schema_default", "password": "schema_default", "newField": "new_value" }),
    );
    let (updated, changed) = reconcile_http_payload(&current, &fresh);
    assert!(changed);
    assert_eq!(
        j(&updated),
        json!({ "login": "user_edited_value", "password": "my_secret_password", "newField": "new_value" })
    );
}

// ---- swaggerSyncDedupe -----------------------------------------------------------------

#[test]
fn path_rename_without_operation_id_updates_the_moved_endpoint_in_place() {
    let old = existing(
        "ep-old",
        "f-auth",
        "POST",
        "/api/v1/manager/auth/login",
        json!({}),
        json!({ "post_response_script": "pm.env.set(\"token\", res.token)" }),
    );
    let fresh = spec(&[op("POST", "/manager/api/v1/auth/login", "Auth", None)]);
    let p = plan(&folders(), &[old], &fresh);

    assert!(p.endpoints_to_create.is_empty() && p.endpoints_to_delete.is_empty());
    assert_eq!(p.endpoints_to_update.len(), 1);
    let u = &p.endpoints_to_update[0];
    assert_eq!(u.endpoint, 0);
    assert_eq!(u.matched_by, Some(MatchReason::Similarity));
    assert_eq!(cfg(u)["swagger_path"], "/manager/api/v1/auth/login");
    assert_eq!(cfg(u)["url"], format!("{BASE}/manager/api/v1/auth/login"));
    assert_eq!(
        cfg(u)["post_response_script"],
        "pm.env.set(\"token\", res.token)"
    );
    assert_eq!(u.new_name.as_deref(), Some("/manager/api/v1/auth/login"));
}

#[test]
fn operation_id_match_keeps_the_endpoint_across_a_path_change() {
    let old = existing(
        "ep-login",
        "f-auth",
        "POST",
        "/v1/login",
        json!({ "name": "managerLogin" }),
        json!({ "auth": { "auth_type": "bearer", "token": "{{T}}" } }),
    );
    let fresh = spec(&[op(
        "POST",
        "/manager/api/v1/auth/sign-in",
        "Auth",
        Some("managerLogin"),
    )]);
    let p = plan(&folders(), &[old], &fresh);

    assert!(p.endpoints_to_create.is_empty() && p.endpoints_to_delete.is_empty());
    assert_eq!(p.endpoints_to_update.len(), 1);
    let u = &p.endpoints_to_update[0];
    assert_eq!(u.matched_by, Some(MatchReason::OperationId));
    assert_eq!(cfg(u)["operation_id"], "managerLogin");
    assert_eq!(
        cfg(u)["auth"],
        json!({ "auth_type": "bearer", "token": "{{T}}" })
    );
    assert_eq!(u.new_name, None);
}

#[test]
fn true_duplicates_keep_the_customized_entry_and_merge_the_rest() {
    let eps = [
        existing(
            "dup-plain",
            "f-auth",
            "POST",
            "/manager/api/v1/auth/login",
            json!({ "updated_at": "2026-05-01T00:00:00Z" }),
            json!({ "pre_request_script": "setup()" }),
        ),
        existing(
            "dup-custom",
            "f-auth",
            "POST",
            "/manager/api/v1/auth/login",
            json!({}),
            json!({ "auth": { "auth_type": "basic", "username": "admin", "password": "x" } }),
        ),
        existing(
            "dup-legacy",
            "f-auth",
            "POST",
            "/api/v1/manager/auth/login",
            json!({ "name": "Legacy login" }),
            json!({ "swagger_path": "/manager/api/v1/auth/login/" }),
        ),
    ];
    let p = plan(
        &folders(),
        &eps,
        &spec(&[op("POST", "/manager/api/v1/auth/login", "Auth", None)]),
    );

    assert!(p.endpoints_to_create.is_empty());
    let mut removed: Vec<&str> = p
        .endpoints_to_delete
        .iter()
        .map(|d| d.endpoint_id.as_str())
        .collect();
    removed.sort_unstable();
    assert_eq!(removed, ["dup-legacy", "dup-plain"]);
    for d in &p.endpoints_to_delete {
        assert_eq!(d.reason, RemovalReason::Duplicate);
        assert_eq!(d.duplicate_of_id.as_deref(), Some("dup-custom"));
    }
    let u = p
        .endpoints_to_update
        .iter()
        .find(|u| id(&eps[u.endpoint]) == "dup-custom")
        .expect("kept endpoint receives merged data");
    assert_eq!(cfg(u)["pre_request_script"], "setup()");
    assert_eq!(
        cfg(u)["auth"],
        json!({ "auth_type": "basic", "username": "admin", "password": "x" })
    );
    assert_eq!(
        u.merged_keys.as_deref(),
        Some(&["pre_request_script".to_owned()][..])
    );
    assert_eq!(u.merged_duplicates.as_ref().map(Vec::len), Some(2));
}

#[test]
fn duplicates_without_customizations_keep_the_newest() {
    let eps = [
        existing(
            "older",
            "f-auth",
            "GET",
            "/users",
            json!({ "updated_at": "2026-01-01T00:00:00Z" }),
            json!({}),
        ),
        existing(
            "newer",
            "f-auth",
            "GET",
            "/users",
            json!({ "updated_at": "2026-04-01T00:00:00Z" }),
            json!({}),
        ),
    ];
    let p = plan(
        &folders(),
        &eps,
        &spec(&[op("GET", "/users", "Auth", None)]),
    );
    let found: Vec<(&str, RemovalReason, Option<&str>)> = p
        .endpoints_to_delete
        .iter()
        .map(|d| {
            (
                d.endpoint_id.as_str(),
                d.reason,
                d.duplicate_of_id.as_deref(),
            )
        })
        .collect();
    assert_eq!(found, [("older", RemovalReason::Duplicate, Some("newer"))]);
    assert!(p.endpoints_to_update.is_empty());
}

#[test]
fn operations_gone_from_the_spec_are_flagged_stale() {
    let eps = [
        plain("keep", "f-auth", "GET", "/me"),
        plain("gone", "f-auth", "DELETE", "/sessions/{id}"),
    ];
    let p = plan(&folders(), &eps, &spec(&[op("GET", "/me", "Auth", None)]));
    assert_eq!(deletes(&p), [("gone".to_owned(), RemovalReason::Stale)]);
    assert!(p.endpoints_to_update.is_empty() && p.endpoints_to_create.is_empty());
}

#[test]
fn identical_spec_produces_an_empty_plan() {
    let eps = [
        plain("a", "f-auth", "POST", "/manager/api/v1/auth/login"),
        plain("b", "f-auth", "GET", "/manager/api/v1/users/{id}"),
    ];
    let fresh = spec(&[
        op("POST", "/manager/api/v1/auth/login", "Auth", None),
        op("GET", "/manager/api/v1/users/{id}", "Auth", None),
    ]);
    assert!(is_empty(&plan(&folders(), &eps, &fresh)));
}

#[test]
fn tag_change_moves_the_endpoint_to_the_new_service_folder() {
    let ep = existing(
        "ep",
        "f-auth",
        "GET",
        "/manager/api/v1/profile",
        json!({}),
        json!({ "post_response_script": "x" }),
    );
    let p = plan(
        &folders(),
        &[ep],
        &spec(&[op("GET", "/manager/api/v1/profile", "Profile", None)]),
    );

    // The Auth service disappears; its matched endpoint must survive the folder deletion.
    let removed: Vec<&str> = p
        .services_to_delete
        .iter()
        .map(|s| s.service_name.as_str())
        .collect();
    assert_eq!(removed, ["Auth"]);
    let created: Vec<(&str, usize)> = p
        .services_to_create
        .iter()
        .map(|s| (s.name.as_str(), s.endpoints.len()))
        .collect();
    assert_eq!(created, [("Profile", 0)]);
    assert!(p.endpoints_to_delete.is_empty());
    assert_eq!(p.endpoints_to_update.len(), 1);
    let u = &p.endpoints_to_update[0];
    assert_eq!(u.target_service_name.as_deref(), Some("Profile"));
    assert_eq!(
        j(&u.diff_summary.folder_change),
        json!({ "old": "Auth", "new": "Profile" })
    );
}

#[test]
fn endpoints_in_user_subfolders_are_matched_never_recreated() {
    let mut fs = folders();
    fs.push(folder("f-sub", "Favourites", Some("f-auth")));
    let p = plan(
        &fs,
        &[plain("ep", "f-sub", "GET", "/me")],
        &spec(&[op("GET", "/me", "Auth", None)]),
    );
    assert!(is_empty(&p));
}

#[test]
fn similarity_match_is_skipped_when_ambiguous() {
    let fresh = spec(&[
        op("POST", "/b/a/c/login", "Auth", None),
        op("POST", "/c/b/a/login", "Auth", None),
    ]);
    let p = plan(
        &folders(),
        &[plain("a", "f-auth", "POST", "/a/b/c/login")],
        &fresh,
    );
    // Two equally similar candidates for one stale endpoint: no guess.
    assert!(p.endpoints_to_update.is_empty());
    assert_eq!(p.endpoints_to_create.len(), 2);
    assert_eq!(deletes(&p), [("a".to_owned(), RemovalReason::Stale)]);
}

#[test]
fn after_applying_a_plan_no_two_endpoints_share_method_and_route() {
    let eps = [
        plain("x1", "f-auth", "POST", "/api/v1/manager/auth/login"),
        plain("x2", "f-auth", "POST", "/manager/api/v1/auth/login"),
        plain("x3", "f-auth", "POST", "/manager/api/v1/auth/login/"),
    ];
    let fresh = spec(&[
        op("POST", "/manager/api/v1/auth/login", "Auth", None),
        op("POST", "/manager/api/v1/auth/logout", "Auth", None),
    ]);
    let p = plan(&folders(), &eps, &fresh);

    let mut state: Vec<Value> = Vec::new();
    for (i, ep) in eps.iter().enumerate() {
        if p.endpoints_to_delete
            .iter()
            .any(|d| d.endpoint_id == id(ep))
        {
            continue;
        }
        let mut ep = j(ep);
        if let Some(u) = p.endpoints_to_update.iter().find(|u| u.endpoint == i) {
            ep["config"] = cfg(u);
        }
        state.push(v(&ep));
    }
    let ops = fresh_ops(&fresh);
    for c in &p.endpoints_to_create {
        let o = ops[c.endpoint];
        state.push(plain(
            &format!("new-{}", o.path),
            &c.folder_id,
            &o.method,
            o.route_path.as_deref().unwrap_or(&o.path),
        ));
    }
    let mut keys: Vec<String> = state.iter().map(http_endpoint_key).collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "POST /manager/api/v1/auth/login",
            "POST /manager/api/v1/auth/logout"
        ]
    );
}

#[test]
fn matching_is_one_to_one() {
    let a = existing(
        "a",
        "f-auth",
        "GET",
        "/users/me",
        json!({ "name": "getUser" }),
        json!({}),
    );
    let ops = [
        op("GET", "/users/{id}", "Auth", Some("getUser")),
        op("GET", "/users/me", "Auth", None),
    ];
    let result = match_swagger_endpoints(&[a], &ops.iter().collect::<Vec<_>>());
    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.unmatched_fresh.len(), 1);
}

/// Combined specs (several services merged into one document) reuse short operationIds such
/// as `List` and `Get`; endpoints generated from them are named after the operationId, so
/// names collide too.
fn shared_op_id_fixture() -> (Vec<ParsedHttpEndpoint>, Vec<Folder>) {
    let ops = vec![
        op(
            "GET",
            "/client/api/v1/bank-accounts",
            "ClientBankAccountAPI",
            Some("List"),
        ),
        op(
            "GET",
            "/client/api/v1/deal/list",
            "ClientDealAPI",
            Some("List"),
        ),
        op(
            "GET",
            "/client/api/v1/minting-requests",
            "ClientMintingAPI",
            Some("List"),
        ),
        op(
            "GET",
            "/client/api/v1/wallet",
            "ClientWalletAPI",
            Some("Get"),
        ),
        op("GET", "/client/api/v1/kyc/me", "ClientKycAPI", Some("Get")),
        op(
            "POST",
            "/client/api/v1/deposits",
            "ClientDepositAPI",
            Some("Submit"),
        ),
        op(
            "POST",
            "/client/api/v1/withdrawals",
            "ClientWithdrawalAPI",
            Some("Submit"),
        ),
    ];
    let mut fs = vec![folder(ROOT, "Client API", None)];
    for o in &ops {
        if !fs.iter().any(|f| f.name == o.service_tag) {
            fs.push(folder(
                &format!("f-{}", o.service_tag),
                &o.service_tag,
                Some(ROOT),
            ));
        }
    }
    (ops, fs)
}

fn generated(
    ops: &[ParsedHttpEndpoint],
    store_operation_id: bool,
    ids: &[&str],
    created: &[String],
) -> Vec<Value> {
    ops.iter()
        .enumerate()
        .map(|(i, o)| {
            let cfg = if store_operation_id {
                json!({ "operation_id": j(&o.operation_id) })
            } else {
                json!({})
            };
            let extra =
                json!({ "name": o.name, "created_at": created[i], "updated_at": created[i] });
            existing(
                ids[i],
                &format!("f-{}", o.service_tag),
                &o.method,
                &o.path,
                extra,
                cfg,
            )
        })
        .collect()
}

const IDS: [&str; 7] = ["a", "b", "c", "d", "e", "f", "g"];

fn blank_times(n: usize) -> Vec<String> {
    vec![String::new(); n]
}

#[test]
fn shared_operation_ids_unchanged_spec_yields_an_empty_plan_in_every_order() {
    let (ops, fs) = shared_op_id_fixture();
    let id_orders = [
        IDS,
        ["g", "f", "e", "d", "c", "b", "a"],
        ["c", "a", "b", "e", "d", "g", "f"],
    ];
    let same_time = vec!["2026-01-01T00:00:00Z".to_owned(); ops.len()];
    let reversed_time: Vec<String> = (0..ops.len())
        .map(|i| format!("2026-01-01T00:00:{:02}Z", 59 - i))
        .collect();
    for store in [true, false] {
        for ids in &id_orders {
            for created in [&same_time, &reversed_time] {
                let eps = generated(&ops, store, ids, created);
                let mut reversed = eps.clone();
                reversed.reverse();
                for list in [eps, reversed] {
                    assert!(
                        is_empty(&plan(&fs, &list, &spec(&ops))),
                        "store={store} ids={ids:?}"
                    );
                }
            }
        }
    }
}

#[test]
fn shared_operation_ids_match_each_endpoint_to_its_own_route() {
    let (ops, _) = shared_op_id_fixture();
    let eps = generated(
        &ops,
        false,
        &["g", "f", "e", "d", "c", "b", "a"],
        &vec!["2026-01-01T00:00:00Z".to_owned(); ops.len()],
    );
    let result = match_swagger_endpoints(&eps, &ops.iter().collect::<Vec<_>>());
    assert_eq!(result.matches.len(), ops.len());
    for m in &result.matches {
        assert_eq!(
            http_endpoint_key(&eps[m.existing]),
            format!("{} {}", ops[m.fresh].method, ops[m.fresh].path)
        );
        assert_eq!(m.matched_by, MatchReason::Path);
        assert!(m.duplicates.is_empty());
    }
}

#[test]
fn shared_operation_ids_removed_op_is_stale_and_new_one_created_nothing_re_paired() {
    let (ops, fs) = shared_op_id_fixture();
    let eps = generated(&ops, true, &IDS, &blank_times(ops.len()));
    // Keep the Minting service alive with another op so only the endpoint goes stale.
    let mut fresh: Vec<ParsedHttpEndpoint> = ops
        .iter()
        .filter(|o| o.path != "/client/api/v1/minting-requests")
        .cloned()
        .collect();
    fresh.push(op(
        "GET",
        "/client/api/v1/minting-requests/{id}",
        "ClientMintingAPI",
        Some("Get"),
    ));
    fresh.push(op(
        "GET",
        "/client/api/v1/payouts",
        "ClientBankAccountAPI",
        Some("List"),
    ));
    let fresh = spec(&fresh);
    let p = plan(&fs, &eps, &fresh);

    assert!(p.endpoints_to_update.is_empty() && p.services_to_delete.is_empty());
    assert_eq!(deletes(&p), [("c".to_owned(), RemovalReason::Stale)]);
    let mut created = created_paths(&p, &fresh);
    created.sort();
    assert_eq!(
        created,
        [
            "/client/api/v1/minting-requests/{id}",
            "/client/api/v1/payouts"
        ]
    );
}

#[test]
fn shared_operation_ids_removing_every_op_of_a_service_drops_the_folder() {
    let (ops, fs) = shared_op_id_fixture();
    let eps = generated(&ops, true, &IDS, &blank_times(ops.len()));
    let fresh: Vec<ParsedHttpEndpoint> = ops
        .iter()
        .filter(|o| o.path != "/client/api/v1/minting-requests")
        .cloned()
        .collect();
    let p = plan(&fs, &eps, &spec(&fresh));

    assert!(
        p.endpoints_to_update.is_empty()
            && p.endpoints_to_create.is_empty()
            && p.endpoints_to_delete.is_empty()
    );
    let removed: Vec<(&str, RemovalReason)> = p
        .services_to_delete
        .iter()
        .map(|s| (s.service_name.as_str(), s.reason))
        .collect();
    assert_eq!(removed, [("ClientMintingAPI", RemovalReason::Stale)]);
}

#[test]
fn shared_operation_ids_brand_new_op_reusing_one_is_created() {
    let (ops, fs) = shared_op_id_fixture();
    let eps = generated(&ops, true, &IDS, &blank_times(ops.len()));
    let mut fresh = ops.clone();
    fresh.push(op(
        "GET",
        "/client/api/v1/payouts",
        "ClientBankAccountAPI",
        Some("List"),
    ));
    let fresh = spec(&fresh);
    let p = plan(&fs, &eps, &fresh);
    assert!(p.endpoints_to_update.is_empty() && p.endpoints_to_delete.is_empty());
    assert_eq!(created_paths(&p, &fresh), ["/client/api/v1/payouts"]);
}

#[test]
fn shared_operation_ids_duplicates_are_still_detected_per_route() {
    let (ops, fs) = shared_op_id_fixture();
    let mut eps = generated(&ops, false, &IDS, &blank_times(ops.len()));
    let mut deal = j(&eps[1]);
    deal["id"] = json!("b-copy");
    deal["config"]["pre_request_script"] = json!("x()");
    let mut wallet = j(&eps[3]);
    wallet["id"] = json!("d-copy");
    wallet["folder_id"] = json!("f-ClientKycAPI");
    eps.push(v(&deal));
    eps.push(v(&wallet));
    let p = plan(&fs, &eps, &spec(&ops));

    let mut dupes: Vec<(String, RemovalReason, Option<String>)> = p
        .endpoints_to_delete
        .iter()
        .map(|d| (d.endpoint_id.clone(), d.reason, d.duplicate_of_id.clone()))
        .collect();
    dupes.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        dupes,
        [
            (
                "b".to_owned(),
                RemovalReason::Duplicate,
                Some("b-copy".to_owned())
            ),
            (
                "d-copy".to_owned(),
                RemovalReason::Duplicate,
                Some("d".to_owned())
            )
        ]
    );
    assert!(p.endpoints_to_create.is_empty());
    // Only the endpoints that absorbed a duplicate are touched.
    assert!(p
        .endpoints_to_update
        .iter()
        .all(|u| u.merged_duplicates.as_ref().is_some_and(|d| !d.is_empty())));
}

#[test]
fn unique_operation_id_still_follows_a_path_rename() {
    let (ops, fs) = shared_op_id_fixture();
    let mut with_unique = ops.clone();
    with_unique.push(op(
        "GET",
        "/api/v1/health-check",
        "ClientDealAPI",
        Some("HealthCheck"),
    ));
    let ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
    let eps = generated(&with_unique, true, &ids, &blank_times(with_unique.len()));
    let mut fresh = ops.clone();
    fresh.push(op(
        "GET",
        "/api/v2/healthz",
        "ClientDealAPI",
        Some("HealthCheck"),
    ));
    let p = plan(&fs, &eps, &spec(&fresh));

    assert!(p.endpoints_to_create.is_empty() && p.endpoints_to_delete.is_empty());
    assert_eq!(p.endpoints_to_update.len(), 1);
    let u = &p.endpoints_to_update[0];
    assert_eq!(id(&eps[u.endpoint]), "h");
    assert_eq!(u.matched_by, Some(MatchReason::OperationId));
    assert_eq!(cfg(u)["swagger_path"], "/api/v2/healthz");
}

fn users_folders() -> Vec<Folder> {
    vec![
        folder(ROOT, "R", None),
        folder("f-users", "Users", Some(ROOT)),
    ]
}

/// basePath `/api` with routes `/api/users` and `/users`: their stored routes are
/// `/api/api/users` and `/api/users`, so the second one's canonical route equals the first
/// one's raw-path alias. Aliases must not fold them into one match.
#[test]
fn base_path_alias_overlap_keeps_both_endpoints() {
    let op_a = routed(
        op("GET", "/api/users", "Users", Some("listApiUsers")),
        "/api/api/users",
        &format!("{BASE}/api/api/users"),
    );
    let op_b = routed(
        op("GET", "/users", "Users", Some("listUsers")),
        "/api/users",
        &format!("{BASE}/api/users"),
    );
    for store in [true, false] {
        for order in [[op_a.clone(), op_b.clone()], [op_b.clone(), op_a.clone()]] {
            let stored = |fep: &ParsedHttpEndpoint| {
                if store {
                    json!({ "operation_id": j(&fep.operation_id) })
                } else {
                    json!({})
                }
            };
            let eps = [
                existing(
                    "a",
                    "f-users",
                    "GET",
                    "/api/api/users",
                    json!({ "name": op_a.name }),
                    stored(&op_a),
                ),
                existing(
                    "b",
                    "f-users",
                    "GET",
                    "/api/users",
                    json!({ "name": op_b.name }),
                    stored(&op_b),
                ),
            ];
            assert!(
                is_empty(&plan(&users_folders(), &eps, &spec(&order))),
                "store={store} first={}",
                order[0].path
            );
        }
    }
}

#[test]
fn base_path_alias_overlap_pairs_each_endpoint_with_its_own_route() {
    let op_a = routed(
        op("GET", "/api/users", "Users", None),
        "/api/api/users",
        &format!("{BASE}/api/api/users"),
    );
    let op_b = routed(
        op("GET", "/users", "Users", None),
        "/api/users",
        &format!("{BASE}/api/users"),
    );
    let eps = [
        plain("a", "f", "GET", "/api/api/users"),
        plain("b", "f", "GET", "/api/users"),
    ];
    let ops = [op_a, op_b];
    let result = match_swagger_endpoints(&eps, &ops.iter().collect::<Vec<_>>());
    let pairs: Vec<(&str, String, MatchReason, usize)> = result
        .matches
        .iter()
        .map(|m| {
            (
                ops[m.fresh].path.as_str(),
                id(&eps[m.existing]),
                m.matched_by,
                m.duplicates.len(),
            )
        })
        .collect();
    assert_eq!(
        pairs,
        [
            ("/api/users", "a".to_owned(), MatchReason::Path, 0),
            ("/users", "b".to_owned(), MatchReason::Path, 0)
        ]
    );
}

#[test]
fn path_alias_still_matches_a_legacy_endpoint_stored_without_the_base_path() {
    let fresh = routed(
        op("GET", "/users", "Users", Some("listUsers")),
        "/api/users",
        &format!("{BASE}/api/users"),
    );
    let legacy = existing(
        "old",
        "f-users",
        "GET",
        "/users",
        json!({ "name": "Users list" }),
        json!({ "url": format!("{BASE}/api/users") }),
    );
    let p = plan(&users_folders(), &[legacy], &spec(&[fresh]));
    assert!(p.endpoints_to_create.is_empty() && p.endpoints_to_delete.is_empty());
    assert_eq!(p.endpoints_to_update.len(), 1);
    assert_eq!(p.endpoints_to_update[0].endpoint, 0);
    assert_eq!(cfg(&p.endpoints_to_update[0])["swagger_path"], "/api/users");
}

/// Generated with Base URL `{{BASE_URL}}/api` the parser stores raw routes; synced with
/// `{{BASE_URL}}` the fresh routes gain the basePath while the effective URLs stay put.
/// Stored A's route then equals fresh B's: it must not swap the two endpoints.
#[test]
fn base_url_change_moving_the_base_path_keeps_each_endpoint_on_its_operation() {
    let fresh_a = routed(
        op("GET", "/api/users", "Users", Some("A")),
        "/api/api/users",
        "{{BASE_URL}}/api/api/users",
    );
    let fresh_b = routed(
        op("GET", "/users", "Users", Some("B")),
        "/api/users",
        "{{BASE_URL}}/api/users",
    );
    for store in [true, false] {
        let op_id = |name: &str| {
            if store {
                json!({ "operation_id": name })
            } else {
                json!({})
            }
        };
        let stored_a = existing(
            "a",
            "f-users",
            "GET",
            "/api/users",
            json!({ "name": "A" }),
            spread(
                json!({ "url": "{{BASE_URL}}/api/api/users", "pre_request_script": "a()" }),
                &op_id("A"),
            ),
        );
        let stored_b = existing(
            "b",
            "f-users",
            "GET",
            "/users",
            json!({ "name": "B" }),
            spread(
                json!({ "url": "{{BASE_URL}}/api/users", "pre_request_script": "b()" }),
                &op_id("B"),
            ),
        );
        let eps = [stored_a, stored_b];
        for order in [
            [fresh_a.clone(), fresh_b.clone()],
            [fresh_b.clone(), fresh_a.clone()],
        ] {
            let result = match_swagger_endpoints(&eps, &order.iter().collect::<Vec<_>>());
            let mut pairs: Vec<(String, String)> = result
                .matches
                .iter()
                .map(|m| (order[m.fresh].name.clone(), id(&eps[m.existing])))
                .collect();
            pairs.sort();
            assert_eq!(
                pairs,
                [
                    ("A".to_owned(), "a".to_owned()),
                    ("B".to_owned(), "b".to_owned())
                ],
                "store={store}"
            );
            let p = plan(&users_folders(), &eps, &spec(&order));
            assert!(p.endpoints_to_delete.is_empty() && p.endpoints_to_create.is_empty());
            assert!(
                p.endpoints_to_update.iter().all(|u| u.new_name.is_none()),
                "store={store}: no renames"
            );
        }
    }
}

#[test]
fn legacy_raw_path_copy_of_a_matched_operation_is_merged_not_stale() {
    let fresh = routed(
        op("GET", "/users", "Users", Some("B")),
        "/api/users",
        "https://h/api/users",
    );
    let eps = [
        existing(
            "canon",
            "f-users",
            "GET",
            "/api/users",
            json!({ "name": "B" }),
            json!({ "url": "https://h/api/users", "operation_id": "B" }),
        ),
        existing(
            "legacy",
            "f-users",
            "GET",
            "/users",
            json!({ "name": "B" }),
            json!({ "url": "https://h/api/users", "operation_id": "B", "post_response_script": "keep-me()" }),
        ),
    ];
    let p = plan(&users_folders(), &eps, &spec(&[fresh]));

    assert_eq!(
        deletes(&p),
        [("legacy".to_owned(), RemovalReason::Duplicate)]
    );
    assert!(p.endpoints_to_create.is_empty());
    assert_eq!(p.endpoints_to_update.len(), 1);
    let u = &p.endpoints_to_update[0];
    assert_eq!(id(&eps[u.endpoint]), "canon");
    assert_eq!(cfg(u)["post_response_script"], "keep-me()");
    assert_eq!(
        u.merged_keys.as_deref(),
        Some(&["post_response_script".to_owned()][..])
    );
}

#[test]
fn leftover_alias_with_a_contradicting_operation_id_is_not_folded_into_the_match() {
    let fresh = routed(
        op("GET", "/users", "Users", Some("B")),
        "/api/users",
        "https://h/api/users",
    );
    let eps = [
        existing(
            "canon",
            "f-users",
            "GET",
            "/api/users",
            json!({ "name": "B" }),
            json!({ "url": "https://h/api/users", "operation_id": "B" }),
        ),
        existing(
            "other",
            "f-users",
            "GET",
            "/users",
            json!({ "name": "gone" }),
            json!({ "url": "https://h/old", "operation_id": "removedOp" }),
        ),
    ];
    assert_eq!(
        deletes(&plan(&users_folders(), &eps, &spec(&[fresh]))),
        [("other".to_owned(), RemovalReason::Stale)]
    );
}

#[test]
fn route_alias_beats_a_display_name_that_points_at_another_operation() {
    let users = routed(
        op("GET", "/users", "Users", Some("listUsers")),
        "/api/users",
        "https://h/api/users",
    );
    let teams = routed(
        op("GET", "/teams", "Users", Some("listTeams")),
        "/api/teams",
        "https://h/api/teams",
    );
    // Raw stored route, obsolete operation_id, and a name equal to the other operation.
    let legacy = existing(
        "u",
        "f-users",
        "GET",
        "/users",
        json!({ "name": "listTeams" }),
        json!({ "url": "https://h/api/users", "operation_id": "oldUsersId", "pre_request_script": "users()" }),
    );
    let fresh = spec(&[users, teams]);
    let p = plan(&users_folders(), &[legacy], &fresh);

    assert_eq!(p.endpoints_to_update.len(), 1);
    assert_eq!(cfg(&p.endpoints_to_update[0])["swagger_path"], "/api/users");
    assert_eq!(p.endpoints_to_update[0].matched_by, Some(MatchReason::Path));
    assert_eq!(created_paths(&p, &fresh), ["/teams"]);
    assert!(p.endpoints_to_delete.is_empty());
}

// ---- swaggerSync -----------------------------------------------------------------------

fn endpoint(id: &str, folder_id: &str, name: &str, config: Json) -> Value {
    v(&json!({
        "id": id, "collection_id": "coll-1", "folder_id": folder_id, "name": name, "protocol": "http", "config": config,
        "sort_order": 0, "version": 1, "created_at": "", "updated_at": "",
    }))
}

fn fresh_endpoint(
    name: &str,
    method: &str,
    path: &str,
    full_url: &str,
    tag: &str,
    extra: &Json,
) -> Json {
    spread(
        json!({ "name": name, "method": method, "path": path, "fullUrl": full_url, "serviceTag": tag, "queryParams": [], "headers": {}, "bodyType": "none", "body": "" }),
        extra,
    )
}

#[test]
fn plan_identifies_additions_deletions_and_updates() {
    let root = "root-swagger";
    let fs = [
        folder(root, "NuTrade APIs", None),
        folder("folder-auth", "AuthAPI", Some(root)),
        folder("folder-deprecated", "DeprecatedAPI", Some(root)),
    ];
    let eps = [
        endpoint(
            "ep-login",
            "folder-auth",
            "Login",
            json!({ "method": "POST", "url": "http://localhost:9090/api/v1/auth/login", "body": "{\"email\":\"old@nutrade.com\"}" }),
        ),
        endpoint(
            "ep-obsolete",
            "folder-auth",
            "ObsoleteEndpoint",
            json!({ "method": "GET", "url": "http://localhost:9090/api/v1/auth/obsolete" }),
        ),
    ];
    let host = "http://localhost:9090";
    let fresh = spec_from(json!({ "services": [
        { "name": "AuthAPI", "endpoints": [
            fresh_endpoint("Login", "POST", "/api/v1/auth/login", &format!("{host}/api/v1/auth/login"), "AuthAPI",
                &json!({ "bodyType": "json", "body": "{\"email\":\"\",\"rememberMe\":true}" })),
            fresh_endpoint("Register", "POST", "/api/v1/auth/register", &format!("{host}/api/v1/auth/register"), "AuthAPI",
                &json!({ "bodyType": "json", "body": "{\"email\":\"\",\"password\":\"\"}" })),
        ]},
        { "name": "TradeAPI", "endpoints": [fresh_endpoint("TradeSpot", "POST", "/api/v1/trade/spot", &format!("{host}/api/v1/trade/spot"), "TradeAPI", &json!({}))] },
    ]}));
    let p = plan_swagger_sync(root, &fs, &eps, &fresh);

    assert_eq!(
        p.services_to_delete
            .iter()
            .map(|s| s.service_name.as_str())
            .collect::<Vec<_>>(),
        ["DeprecatedAPI"]
    );
    assert_eq!(
        p.services_to_create
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>(),
        ["TradeAPI"]
    );
    assert_eq!(
        p.endpoints_to_delete
            .iter()
            .map(|d| d.endpoint_name.as_str())
            .collect::<Vec<_>>(),
        ["ObsoleteEndpoint"]
    );
    let ops = fresh_ops(&fresh);
    assert_eq!(
        p.endpoints_to_create
            .iter()
            .map(|c| ops[c.endpoint].name.as_str())
            .collect::<Vec<_>>(),
        ["Register"]
    );
    assert_eq!(p.endpoints_to_update.len(), 1);
    let u = &p.endpoints_to_update[0];
    assert_eq!(id(&eps[u.endpoint]), "ep-login");
    let body: Json =
        serde_json::from_str(cfg(u)["body"].as_str().expect("body text")).expect("body JSON");
    assert_eq!(body["email"], "old@nutrade.com");
    assert_eq!(body["rememberMe"], true);
}

#[test]
fn plan_renames_an_endpoint_named_after_its_legacy_summary() {
    let root = "root-swagger";
    let fs = [folder("f-auth", "AuthAPI", Some(root))];
    let eps = [endpoint(
        "ep-login",
        "f-auth",
        "Logs user into system",
        json!({ "method": "POST", "url": "https://api.example.com/auth/login", "summary": "Logs user into system" }),
    )];
    let fresh = spec_from(json!({ "services": [{ "name": "AuthAPI", "endpoints": [
        fresh_endpoint("loginUser", "POST", "/auth/login", "https://api.example.com/auth/login", "AuthAPI", &json!({ "summary": "Logs user into system" })),
    ]}]}));
    let p = plan_swagger_sync(root, &fs, &eps, &fresh);
    assert_eq!(p.endpoints_to_update.len(), 1);
    assert_eq!(
        p.endpoints_to_update[0].new_name.as_deref(),
        Some("loginUser")
    );
}

#[test]
fn plan_matches_endpoints_whose_url_has_query_parameters_and_keeps_them() {
    let root = "folder-root";
    let fs = [
        folder(root, "Swagger APIs", None),
        folder("folder-user", "UserAPI", Some(root)),
    ];
    let eps = [endpoint(
        "ep-get-user",
        "folder-user",
        "getUser",
        json!({
            "method": "GET", "url": "https://api.example.com/users/123?detailed=true&view=full",
            "query_params": [["detailed", "true"], ["view", "full"]], "body": "",
        }),
    )];
    let fresh = spec_from(json!({ "services": [{ "name": "UserAPI", "endpoints": [
        fresh_endpoint("getUser", "GET", "/users/123", "https://api.example.com/users/123", "UserAPI", &json!({ "summary": "Updated summary from spec" })),
    ]}]}));
    let p = plan_swagger_sync(root, &fs, &eps, &fresh);
    // Must not become a delete + create.
    assert!(p.endpoints_to_delete.is_empty() && p.endpoints_to_create.is_empty());
    assert_eq!(p.endpoints_to_update.len(), 1);
    let config = cfg(&p.endpoints_to_update[0]);
    assert_eq!(
        config["url"],
        "https://api.example.com/users/123?detailed=true&view=full"
    );
    assert_eq!(config["query_params"].as_array().map(Vec::len), Some(2));
}

#[test]
fn plan_fills_diff_details_for_updates_and_creates() {
    let root = "root-swagger";
    let fs = [
        folder(root, "APIs", None),
        folder("folder-user", "UserAPI", Some(root)),
    ];
    let eps = [
        endpoint(
            "ep-user-profile",
            "folder-user",
            "UserProfile",
            json!({
                "method": "GET", "url": "http://api.local/v1/users/profile", "headers": { "X-Old-Header": "val" },
                "query_params": [["legacy_page", "1"]], "body": "{\"bio\":\"developer\",\"deprecatedField\":\"remove_me\"}",
            }),
        ),
        endpoint(
            "ep-user-status",
            "folder-user",
            "LegacyStatusName",
            json!({ "method": "GET", "url": "http://api.local/v1/users/status", "headers": {}, "query_params": [], "body": "" }),
        ),
    ];
    let fresh = spec_from(json!({ "services": [{ "name": "UserAPI", "endpoints": [
        fresh_endpoint("UserProfile", "PATCH", "/v2/users/profile", "http://api.local/v2/users/profile", "UserAPI", &json!({
            "summary": "Updated profile endpoint", "queryParams": [["filter", "active"]], "headers": { "X-New-Header": "val" },
            "bodyType": "json", "body": "{\"bio\":\"default bio\",\"newRole\":\"admin\"}",
        })),
        fresh_endpoint("UserStatus", "GET", "/v1/users/status", "http://api.local/v1/users/status", "UserAPI", &json!({})),
        fresh_endpoint("CreateUser", "POST", "/v2/users", "http://api.local/v2/users", "UserAPI",
            &json!({ "headers": { "Content-Type": "application/json" }, "bodyType": "json", "body": "{\"username\":\"guest\"}" })),
    ]}]}));
    let p = plan_swagger_sync(root, &fs, &eps, &fresh);

    assert_eq!(p.endpoints_to_create.len(), 1);
    let create = &p.endpoints_to_create[0];
    assert_eq!(fresh_ops(&fresh)[create.endpoint].name, "CreateUser");
    assert_eq!(j(&create.payload), json!({ "username": "guest" }));

    assert_eq!(p.endpoints_to_update.len(), 2);
    let profile = p
        .endpoints_to_update
        .iter()
        .find(|u| id(&eps[u.endpoint]) == "ep-user-profile")
        .expect("profile update");
    let diff = j(&profile.diff_summary);
    assert_eq!(
        diff["methodChange"],
        json!({ "old": "GET", "new": "PATCH" })
    );
    assert_eq!(
        diff["urlChange"],
        json!({ "old": "http://api.local/v1/users/profile", "new": "http://api.local/v2/users/profile" })
    );
    assert_eq!(
        diff["queryParamsDiff"],
        json!({ "added": ["filter"], "removed": ["legacy_page"] })
    );
    assert_eq!(
        diff["headersDiff"],
        json!({ "added": ["X-New-Header"], "removed": ["X-Old-Header"] })
    );
    assert_eq!(diff["bodyDiff"]["added"], json!(["newRole"]));
    assert_eq!(diff["bodyDiff"]["removed"], json!(["deprecatedField"]));
    assert_eq!(
        diff["oldBody"],
        json!({ "bio": "developer", "deprecatedField": "remove_me" })
    );
    assert_eq!(
        diff["newBody"],
        json!({ "bio": "developer", "newRole": "admin" })
    );

    let status = p
        .endpoints_to_update
        .iter()
        .find(|u| id(&eps[u.endpoint]) == "ep-user-status")
        .expect("status update");
    assert_eq!(status.new_name.as_deref(), Some("UserStatus"));
    assert_eq!(
        j(&status.diff_summary)["nameChange"],
        json!({ "old": "LegacyStatusName", "new": "UserStatus" })
    );
}

#[test]
fn plan_reports_no_diff_for_a_get_endpoint_missing_its_summary() {
    let root = "root-swagger";
    let fs = [
        folder(root, "Swagger APIs", None),
        folder("folder-anything", "Anything", Some(root)),
    ];
    let eps = [endpoint(
        "ep-anything-get",
        "folder-anything",
        "get_anything_get",
        json!({ "method": "GET", "url": "https://httpbin.dmuth.org/anything", "headers": {}, "query_params": [], "body": "" }),
    )];
    let fresh = spec_from(json!({ "services": [{ "name": "Anything", "endpoints": [
        fresh_endpoint("get_anything_get", "GET", "/anything", "https://httpbin.dmuth.org/anything", "Anything",
            &json!({ "summary": "Returns anything that is passed into the request." })),
    ]}]}));
    assert!(is_empty(&plan_swagger_sync(root, &fs, &eps, &fresh)));
}

#[test]
fn plan_reports_no_diff_when_only_payload_values_were_edited() {
    let root = "root-swagger";
    let fs = [
        folder(root, "Swagger APIs", None),
        folder("folder-auth", "Auth", Some(root)),
    ];
    let eps = [endpoint(
        "ep-login",
        "folder-auth",
        "Login",
        json!({
            "method": "POST", "url": "https://api.example.com/login", "summary": "Login endpoint",
            "headers": { "Content-Type": "application/json" }, "query_params": [],
            "body": "{\"email\":\"user@example.com\",\"password\":\"secretpassword123\"}",
        }),
    )];
    let fresh = spec_from(json!({ "services": [{ "name": "Auth", "endpoints": [
        fresh_endpoint("Login", "POST", "/login", "https://api.example.com/login", "Auth", &json!({
            "summary": "Login endpoint", "headers": { "Content-Type": "application/json" }, "bodyType": "json",
            "body": "{\"email\":\"\",\"password\":\"\"}",
        })),
    ]}]}));
    assert!(plan_swagger_sync(root, &fs, &eps, &fresh)
        .endpoints_to_update
        .is_empty());
}

#[test]
fn plan_moves_broken_localhost_urls_to_the_base_url_variable_keeping_user_data() {
    let root = "root-nutrade";
    let fs = [
        folder(root, "NuTrade", None),
        folder("folder-client-auth", "ClientAuthAPI", Some(root)),
    ];
    // The name differs from the spec, so matching relies on the pathname across the Base URL change.
    let eps = [endpoint(
        "ep-login",
        "folder-client-auth",
        "Renamed Login Endpoint",
        json!({
            "method": "POST", "url": "http://localhost/client/api/v1/login?source=web", "query_params": [["source", "web"]],
            "body": "{\"email\":\"saved@nutrade.com\",\"password\":\"secret\"}",
        }),
    )];
    let fresh = spec_from(
        json!({ "services": [{ "name": "ClientAuthAPI", "endpoints": [
            fresh_endpoint("Login", "POST", "/client/api/v1/login", "{{BASE_URL}}/client/api/v1/login", "ClientAuthAPI",
                &json!({ "routePath": "/client/api/v1/login", "bodyType": "json", "body": "{\"email\":\"\",\"password\":\"\"}" })),
        ]}]}),
    );
    let p = plan_swagger_sync(root, &fs, &eps, &fresh);
    assert!(p.endpoints_to_delete.is_empty() && p.endpoints_to_create.is_empty());
    assert_eq!(p.endpoints_to_update.len(), 1);
    let u = &p.endpoints_to_update[0];
    let config = cfg(u);
    assert_eq!(config["url"], "{{BASE_URL}}/client/api/v1/login?source=web");
    assert_eq!(config["swagger_path"], "/client/api/v1/login");
    let body: Json =
        serde_json::from_str(config["body"].as_str().expect("body text")).expect("body JSON");
    assert_eq!(body["email"], "saved@nutrade.com");
    assert_eq!(
        j(&u.diff_summary)["urlChange"],
        json!({ "old": "http://localhost/client/api/v1/login", "new": "{{BASE_URL}}/client/api/v1/login" })
    );
}

// ---- grpcReflectionSync / grpcReflectionDedupe -----------------------------------------

mod grpc {
    use std::collections::HashSet;

    use serde_json::{json, Value as Json};

    use super::{folder, id, j, spread, v};
    use crate::js::json::Value;
    use crate::sync::folders::Folder;
    use crate::sync::grpc::{
        folder_dot_path, folders_by_id, plan_reflection_sync, reconcile_payload, DeleteReason,
        ReflectionSyncPlan,
    };
    use crate::sync::payload::compute_payload_field_diff;

    const ROOT: &str = "root";

    fn grpc_ep(id: &str, folder_id: &str, name: &str, cfg: &Json, extra: &Json) -> Value {
        let config = spread(
            json!({ "service": "pkg.Auth", "method": name, "stream_type": "unary", "payload": {} }),
            cfg,
        );
        let endpoint = json!({
            "id": id, "collection_id": "c", "folder_id": folder_id, "name": name, "protocol": "grpc", "config": config,
            "sort_order": 0, "version": 1, "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
        });
        v(&spread(endpoint, extra))
    }

    fn endpoint(id: &str, folder_id: &str, name: &str, config: Json) -> Value {
        v(&json!({
            "id": id, "collection_id": "c", "folder_id": folder_id, "name": name, "protocol": "grpc", "config": config,
            "sort_order": 0, "version": 1, "created_at": "", "updated_at": "",
        }))
    }

    fn auth_folders() -> Vec<Folder> {
        vec![
            folder(ROOT, "Root", None),
            folder("f-pkg", "pkg", Some(ROOT)),
            folder("f-auth", "Auth", Some("f-pkg")),
        ]
    }

    fn auth_services() -> Vec<Value> {
        vec![v(
            &json!({ "name": "pkg.Auth", "methods": [{ "name": "Login", "input_type": "Req", "output_type": "Res", "stream_type": "unary" }] }),
        )]
    }

    fn plan(
        root: &str,
        fs: &[Folder],
        eps: &[Value],
        services: &[Value],
        payloads: &Json,
        target: Option<&str>,
    ) -> ReflectionSyncPlan {
        plan_reflection_sync(root, fs, eps, services, &v(payloads), target)
    }

    fn deletes(p: &ReflectionSyncPlan) -> Vec<(String, DeleteReason)> {
        p.methods_to_delete
            .iter()
            .map(|m| (m.endpoint_id.clone(), m.reason))
            .collect()
    }

    fn login_payload() -> Json {
        json!({ "pkg.Auth/Login": {} })
    }

    #[test]
    fn reconcile_keeps_existing_values_appends_new_fields_and_drops_removed_ones() {
        let existing = v(
            &json!({ "login": "200010", "old_deprecated_field": "delete_me", "profile": { "bio": "Developer", "legacy_age": 30 } }),
        );
        let fresh = v(&json!({
            "login": "random_user_99", "new_auth_code": "code_generated_123",
            "profile": { "bio": "Sample bio", "avatar_url": "https://example.com/avatar.png" },
        }));
        let (updated, changed) = reconcile_payload(&existing, &fresh, &HashSet::new());
        assert!(changed);
        assert_eq!(
            j(&updated),
            json!({ "login": "200010", "new_auth_code": "code_generated_123", "profile": { "bio": "Developer", "avatar_url": "https://example.com/avatar.png" } })
        );
    }

    #[test]
    fn reconcile_keeps_map_fields_with_dynamic_keys_without_false_diff() {
        let existing = v(
            &json!({ "title": "Test", "map_value": { "key_57": 123, "custom_user_key": 456 }, "mapped_string_value": { "key_14": "hello" } }),
        );
        let fresh = v(
            &json!({ "title": "Random Sample Title", "map_value": { "key_46": 999 }, "mapped_string_value": { "key": "sample" } }),
        );
        let known: HashSet<String> =
            ["map_value".to_owned(), "mapped_string_value".to_owned()].into();
        let (updated, changed) = reconcile_payload(&existing, &fresh, &known);
        assert!(!changed);
        assert_eq!(j(&updated), j(&existing));
    }

    #[test]
    fn reconcile_reconciles_message_map_entries_against_the_sample_entry() {
        // Detected without a field type: a single `key_<n>` entry whose value is a message.
        let existing =
            v(&json!({ "users": { "alice": { "age": 3, "old": true }, "bob": { "age": 4 } } }));
        let fresh = v(&json!({ "users": { "key_1": { "age": 0, "email": "" } } }));
        let (updated, changed) = reconcile_payload(&existing, &fresh, &HashSet::new());
        assert!(changed);
        assert_eq!(
            j(&updated),
            json!({ "users": { "alice": { "age": 3, "email": "" }, "bob": { "age": 4, "email": "" } } })
        );
        // Not a sample map (`key_` needs digits): replaced shape-wise like any message.
        let (_, changed) = reconcile_payload(
            &v(&json!({ "m": { "a": 1 } })),
            &v(&json!({ "m": { "key_": 1 } })),
            &HashSet::new(),
        );
        assert!(changed);
    }

    #[test]
    fn payload_field_diff_reports_added_removed_and_changed_nested_paths() {
        // Raw JSON keeps key order (`json!` sorts keys).
        let old = crate::js::json::parse(
            r#"{"user":"alice","old_secret":"123","meta":{"version":1,"deprecated_tag":"legacy"}}"#,
        )
        .expect("old");
        let new = crate::js::json::parse(
            r#"{"user":"alice","meta":{"version":1,"new_tag":"v2"},"permissions":["read"]}"#,
        )
        .expect("new");
        let diff = compute_payload_field_diff(&old, &new);
        assert_eq!(diff.added, ["meta.new_tag", "permissions"]);
        assert_eq!(diff.removed, ["old_secret", "meta.deprecated_tag"]);
        assert!(diff.changed.is_empty());
    }

    #[test]
    fn folder_dot_path_rebuilds_the_case_sensitive_path() {
        let fs = vec![
            folder("root", "Root", None),
            folder("f-grpc", "grpc", Some("root")),
            folder("f-health", "Health", Some("f-grpc")),
            folder("f-v1", "v1", Some("f-health")),
            folder("f-leaf", "Health", Some("f-v1")),
        ];
        let by_id = folders_by_id(&fs);
        assert_eq!(
            folder_dot_path("f-leaf", "root", &by_id),
            "grpc.Health.v1.Health"
        );
        assert_eq!(folder_dot_path("f-v1", "root", &by_id), "grpc.Health.v1");
        assert_eq!(folder_dot_path("f-grpc", "root", &by_id), "grpc");
        assert_eq!(folder_dot_path("root", "root", &by_id), "");
    }

    #[test]
    fn plans_service_additions_deletions_and_method_updates() {
        let root = "root-grp";
        let fs = [
            folder(root, "Services", None),
            folder("f-auth", "nutrade.AuthAPI", Some(root)),
            folder("f-deprecated", "nutrade.DeprecatedService", Some(root)),
        ];
        let eps = [
            endpoint(
                "ep-login",
                "f-auth",
                "Login",
                json!({
                    "server_address": "localhost:9091", "service": "nutrade.AuthAPI", "method": "Login", "payload": { "login": "200010", "old_field": "old" },
                }),
            ),
            endpoint(
                "ep-old-method",
                "f-auth",
                "RemovedMethod",
                json!({ "server_address": "localhost:9091", "service": "nutrade.AuthAPI", "method": "RemovedMethod", "payload": {} }),
            ),
        ];
        let services = [
            v(&json!({ "name": "nutrade.AuthAPI", "methods": [
                { "name": "Login", "input_type": "LoginReq", "output_type": "LoginRes", "stream_type": "unary" },
                { "name": "Register", "input_type": "RegisterReq", "output_type": "RegisterRes", "stream_type": "unary" },
            ]})),
            v(
                &json!({ "name": "nutrade.TradeAPI", "methods": [{ "name": "TradeSpot", "input_type": "TradeReq", "output_type": "TradeRes", "stream_type": "unary" }] }),
            ),
        ];
        let payloads = json!({
            "nutrade.AuthAPI/Login": { "login": "sample", "password": "new_password" },
            "nutrade.AuthAPI/Register": { "email": "new@example.com" },
            "nutrade.TradeAPI/TradeSpot": { "symbol": "XAUIDR" },
        });
        let p = plan(root, &fs, &eps, &services, &payloads, None);

        assert_eq!(
            p.services_to_delete
                .iter()
                .map(|s| j(&s.service_name))
                .collect::<Vec<_>>(),
            [json!("nutrade.DeprecatedService")]
        );
        assert_eq!(p.services_to_create, [1]);
        let created: Vec<&str> = p
            .methods_to_create
            .iter()
            .map(|m| m.method_name.as_str())
            .collect();
        assert_eq!(created, ["Register"]);
        assert_eq!(
            j(&p.methods_to_create[0].payload),
            json!({ "email": "new@example.com" })
        );
        assert_eq!(
            deletes(&p),
            [("ep-old-method".to_owned(), DeleteReason::Stale)]
        );
        assert_eq!(p.methods_to_update.len(), 1);
        let u = &p.methods_to_update[0];
        assert_eq!(u.endpoint, 0);
        assert_eq!(
            j(&u.new_payload),
            json!({ "login": "200010", "password": "new_password" })
        );
        assert_eq!(u.diff.added, ["password"]);
        assert_eq!(u.diff.removed, ["old_field"]);
        assert_eq!(u.new_server_address, None);
    }

    #[test]
    fn reconciles_nested_multi_level_service_folders() {
        let root = "root-nutrade";
        let fs = [
            folder(root, "NuTrade", None),
            folder("f-nutrade", "nutrade", Some(root)),
            folder("f-client", "Client", Some("f-nutrade")),
            folder("f-account", "ClientAccountAPI", Some("f-client")),
            folder("f-auth", "ClientAuthAPI", Some("f-client")),
        ];
        let eps = [
            endpoint(
                "ep-get-account",
                "f-account",
                "GetAccount",
                json!({
                    "server_address": "localhost:9091", "service": "nutrade.Client.ClientAccountAPI", "method": "GetAccount", "payload": { "id": "123" },
                }),
            ),
            endpoint(
                "ep-login",
                "f-auth",
                "Login",
                json!({ "server_address": "localhost:9091", "service": "nutrade.Client.ClientAuthAPI", "method": "Login", "payload": {} }),
            ),
        ];
        let services = [
            v(
                &json!({ "name": "nutrade.Client.ClientAccountAPI", "methods": [
                    { "name": "GetAccount", "input_type": "GetAccountRequest", "output_type": "GetAccountResponse" },
                    { "name": "UpdateAccount", "input_type": "UpdateAccountRequest", "output_type": "UpdateAccountResponse" },
                ]}),
            ),
            v(
                &json!({ "name": "grpc.Health.v1.Health", "methods": [{ "name": "Check", "input_type": "HealthCheckRequest", "output_type": "HealthCheckResponse" }] }),
            ),
        ];
        let payloads = json!({
            "nutrade.Client.ClientAccountAPI/GetAccount": { "id": "123" },
            "nutrade.Client.ClientAccountAPI/UpdateAccount": { "name": "New Name" },
            "grpc.Health.v1.Health/Check": {},
        });
        let p = plan(root, &fs, &eps, &services, &payloads, None);

        assert_eq!(p.services_to_delete.len(), 1);
        assert_eq!(
            j(&p.services_to_delete[0].service_name),
            json!("nutrade.Client.ClientAuthAPI")
        );
        assert_eq!(p.services_to_delete[0].folder_id, "f-auth");
        assert_eq!(p.services_to_create, [1]);
        assert_eq!(p.methods_to_create.len(), 1);
        assert_eq!(
            (
                p.methods_to_create[0].folder_id.as_str(),
                p.methods_to_create[0].method_name.as_str()
            ),
            ("f-account", "UpdateAccount")
        );
        assert_eq!(j(&p.methods_to_create[0].stream_type), json!("unary"));
        assert!(p.methods_to_delete.is_empty());
        assert!(p.methods_to_update.is_empty());
    }

    #[test]
    fn a_stale_server_address_triggers_an_update_to_the_target() {
        let root = "root-grpc";
        let fs = [
            folder(root, "Services", None),
            folder("f-order", "OrderService", Some(root)),
        ];
        let eps = [endpoint(
            "ep-get-order",
            "f-order",
            "GetOrder",
            json!({
                "server_address": "dev.grpc.internal:50051", "service": "OrderService", "method": "GetOrder", "stream_type": "unary", "payload": { "order_id": "123" },
            }),
        )];
        let services = [v(
            &json!({ "name": "OrderService", "methods": [{ "name": "GetOrder", "input_type": "A", "output_type": "B", "stream_type": "unary" }] }),
        )];
        let payloads = json!({ "OrderService/GetOrder": { "order_id": "123" } });

        // Payload and stream type are unchanged: only the address differs.
        let p = plan(
            root,
            &fs,
            &eps,
            &services,
            &payloads,
            Some(" {{LOCAL_GRPC_URL}} "),
        );
        assert_eq!(p.methods_to_update.len(), 1);
        let u = &p.methods_to_update[0];
        assert_eq!(u.new_server_address.as_deref(), Some("{{LOCAL_GRPC_URL}}"));
        assert_eq!(
            u.old_server_address.as_ref().map(j),
            Some(json!("dev.grpc.internal:50051"))
        );
        assert!(u.diff.is_empty());

        for same in [None, Some("   "), Some("dev.grpc.internal:50051")] {
            assert!(
                plan(root, &fs, &eps, &services, &payloads, same)
                    .methods_to_update
                    .is_empty(),
                "{same:?}"
            );
        }
    }

    #[test]
    fn duplicate_methods_are_removed_and_the_customized_one_kept_and_merged() {
        let eps = [
            grpc_ep(
                "plain",
                "f-auth",
                "Login",
                &json!({ "metadata": {} }),
                &json!({ "updated_at": "2026-06-01T00:00:00Z" }),
            ),
            grpc_ep(
                "custom",
                "f-auth",
                "Login",
                &json!({ "auth": { "auth_type": "bearer", "token": "t" } }),
                &json!({}),
            ),
            grpc_ep(
                "scripted",
                "f-auth",
                "Login copy",
                &json!({ "method": "Login", "post_response_script": "ok()" }),
                &json!({}),
            ),
        ];
        let p = plan(
            ROOT,
            &auth_folders(),
            &eps,
            &auth_services(),
            &login_payload(),
            None,
        );

        assert!(p.methods_to_create.is_empty());
        let mut dupes: Vec<&str> = p
            .methods_to_delete
            .iter()
            .filter(|m| m.reason == DeleteReason::Duplicate)
            .map(|m| m.endpoint_id.as_str())
            .collect();
        dupes.sort_unstable();
        assert_eq!(dupes, ["plain", "scripted"]);
        assert!(p
            .methods_to_delete
            .iter()
            .all(|m| m.reason == DeleteReason::Duplicate
                && m.duplicate_of_id.as_deref() == Some("custom")));
        let u = p
            .methods_to_update
            .iter()
            .find(|u| id(&eps[u.endpoint]) == "custom")
            .expect("kept endpoint is updated");
        assert_eq!(
            j(&u.config_overrides),
            json!({ "post_response_script": "ok()" })
        );
        assert_eq!(u.merged_duplicates.as_ref().map(Vec::len), Some(2));
    }

    #[test]
    fn a_renamed_endpoint_matches_by_its_configured_method() {
        let renamed = grpc_ep(
            "renamed",
            "f-auth",
            "My login",
            &json!({ "method": "Login" }),
            &json!({}),
        );
        let p = plan(
            ROOT,
            &auth_folders(),
            &[renamed],
            &auth_services(),
            &login_payload(),
            None,
        );
        assert!(p.methods_to_create.is_empty() && p.methods_to_delete.is_empty());
    }

    #[test]
    fn a_stale_method_is_removed_and_nothing_else_changes() {
        let eps = [
            grpc_ep("login", "f-auth", "Login", &json!({}), &json!({})),
            grpc_ep("old", "f-auth", "Logout", &json!({}), &json!({})),
        ];
        let p = plan(
            ROOT,
            &auth_folders(),
            &eps,
            &auth_services(),
            &login_payload(),
            None,
        );
        assert_eq!(deletes(&p), [("old".to_owned(), DeleteReason::Stale)]);
        assert!(p.methods_to_update.is_empty() && p.methods_to_create.is_empty());
    }

    #[test]
    fn a_stray_copy_elsewhere_in_the_tree_is_a_duplicate() {
        let mut fs = auth_folders();
        fs.push(folder("f-misc", "Misc", Some(ROOT)));
        let eps = [
            grpc_ep(
                "kept",
                "f-auth",
                "Login",
                &json!({ "pre_request_script": "a()" }),
                &json!({}),
            ),
            grpc_ep("stray", "f-misc", "Login", &json!({}), &json!({})),
        ];
        let p = plan(ROOT, &fs, &eps, &auth_services(), &login_payload(), None);
        assert_eq!(deletes(&p), [("stray".to_owned(), DeleteReason::Duplicate)]);
        // A stray configured for another service is left alone, and Misc is not a service folder.
        let other = grpc_ep(
            "other",
            "f-misc",
            "Login",
            &json!({ "service": "pkg.Other" }),
            &json!({}),
        );
        let p = plan(
            ROOT,
            &fs,
            &[eps[0].clone(), other],
            &auth_services(),
            &login_payload(),
            None,
        );
        assert!(p.methods_to_delete.is_empty());
        assert_eq!(
            p.services_to_delete
                .iter()
                .map(|s| j(&s.service_name))
                .collect::<Vec<_>>(),
            [json!("pkg.Other")]
        );
    }
}
