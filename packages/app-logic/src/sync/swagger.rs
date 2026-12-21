//! Reconciles a Swagger folder's endpoints with a freshly parsed spec: which endpoints
//! are updated in place, moved, merged as duplicates, deleted as stale, or created.
//!
//! Existing endpoints are the workspace API's JSON objects and are referred to by index
//! into the slice the caller passes; spec operations by index in service order.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::js::json::{self, Object, Value};
use crate::js::trim;
use crate::openapi::types::{ParsedHttpEndpoint, ParsedSwaggerSpec};
use crate::openapi::url::{extract_url_pathname, match_path_segments};
use crate::url_query::decode_query_component;

use super::folders::{descendant_folder_ids, Folder};
use super::identity::{
    config, config_text, config_truthy, endpoint_route_path, find_duplicate_endpoints,
    http_endpoint_key, http_identity_key, merge_user_customizations, normalize_route_path,
    preference_order, route_path_similarity, text, MOVED_ROUTE_SIMILARITY_THRESHOLD,
};
use super::payload::{compute_payload_field_diff, reconcile_http_payload, PayloadFieldDiff};

/// `fep.operationId?.trim()`, when non-empty.
fn fresh_operation_id(fep: &ParsedHttpEndpoint) -> Option<&str> {
    fep.operation_id
        .as_ref()
        .and_then(Value::as_str)
        .map(trim)
        .filter(|s| !s.is_empty())
}

/// Normalized route of a spec operation (relative to the folder Base URL).
#[must_use]
pub fn fresh_route_path(fep: &ParsedHttpEndpoint) -> String {
    let raw = fep
        .route_path
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(str::to_owned)
        .or_else(|| (!fep.path.is_empty()).then(|| fep.path.clone()))
        .unwrap_or_else(|| extract_url_pathname(&fep.full_url));
    normalize_route_path(&raw)
}

/// `METHOD /normalized/route` of a spec operation.
#[must_use]
pub fn fresh_endpoint_key(fep: &ParsedHttpEndpoint) -> String {
    http_identity_key(Some(&fep.method), &fresh_route_path(fep))
}

fn fresh_path_candidates(fep: &ParsedHttpEndpoint) -> [String; 3] {
    [
        fresh_route_path(fep),
        normalize_route_path(&fep.path),
        normalize_route_path(&extract_url_pathname(&fep.full_url)),
    ]
}

fn existing_path_candidates(ep: &Value) -> Vec<String> {
    let mut out = vec![endpoint_route_path(ep)];
    if config_truthy(ep, "url").is_some() {
        out.push(normalize_route_path(&extract_url_pathname(&config_text(
            ep, "url",
        ))));
    }
    out
}

fn same_method(ep: &Value, fep: &ParsedHttpEndpoint) -> bool {
    config_text(ep, "method").to_uppercase() == fep.method.to_uppercase()
}

fn stored_operation_id(ep: &Value) -> String {
    config_truthy(ep, "operation_id")
        .map(|v| trim(&v.to_display()).to_owned())
        .unwrap_or_default()
}

fn matches_by_operation_id(ep: &Value, fep: &ParsedHttpEndpoint) -> bool {
    let Some(op_id) = fresh_operation_id(fep) else {
        return false;
    };
    if config_truthy(ep, "operation_id").is_some() {
        return stored_operation_id(ep) == op_id;
    }
    text(ep, "name") == op_id
}

/// Values that occur more than once: such operationIds or names cannot identify one
/// operation (combined specs reuse short operationIds like `List` across services).
#[must_use]
pub fn find_ambiguous_values<'a>(values: impl Iterator<Item = Option<&'a str>>) -> HashSet<String> {
    let mut seen = HashSet::new();
    let mut ambiguous = HashSet::new();
    for value in values.flatten().map(trim).filter(|v| !v.is_empty()) {
        if !seen.insert(value) {
            ambiguous.insert(value.to_owned());
        }
    }
    ambiguous
}

fn matches_by_method_and_path(ep: &Value, fep: &ParsedHttpEndpoint) -> bool {
    if !same_method(ep, fep) {
        return false;
    }
    let fresh = fresh_path_candidates(fep);
    existing_path_candidates(ep)
        .iter()
        .any(|p| fresh.contains(p))
}

fn matches_by_canonical_route(ep: &Value, fep: &ParsedHttpEndpoint) -> bool {
    http_endpoint_key(ep) == fresh_endpoint_key(fep)
}

fn operation_ids_compatible(ep: &Value, fep: &ParsedHttpEndpoint) -> bool {
    let stored = stored_operation_id(ep);
    let fresh = fresh_operation_id(fep).unwrap_or("");
    stored.is_empty() || fresh.is_empty() || stored == fresh
}

fn url_route_key(method: Option<&str>, url: &str) -> String {
    http_identity_key(method, &normalize_route_path(&extract_url_pathname(url)))
}

/// `veto(ep, fep)`: the endpoint carries positive evidence that it belongs to another
/// operation of the spec: its stored `operation_id` is another operation's unique
/// operationId, or its URL pathname is exactly another operation's (and not this one's).
pub struct OwnershipVeto {
    op_id_owner: HashMap<String, usize>,
    url_owners: HashMap<String, Vec<usize>>,
}

impl OwnershipVeto {
    #[must_use]
    pub fn new(fresh: &[&ParsedHttpEndpoint], ambiguous_op_ids: &HashSet<String>) -> Self {
        let mut op_id_owner = HashMap::new();
        let mut url_owners: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, fep) in fresh.iter().enumerate() {
            if let Some(op_id) =
                fresh_operation_id(fep).filter(|id| !ambiguous_op_ids.contains(*id))
            {
                op_id_owner.insert(op_id.to_owned(), i);
            }
            url_owners
                .entry(url_route_key(Some(&fep.method), &fep.full_url))
                .or_default()
                .push(i);
        }
        Self {
            op_id_owner,
            url_owners,
        }
    }

    /// True when `ep` provably belongs to an operation other than `fresh_index`.
    #[must_use]
    pub fn belongs_elsewhere(&self, ep: &Value, fresh_index: usize) -> bool {
        let stored = stored_operation_id(ep);
        if let Some(&owner) = self.op_id_owner.get(&stored).filter(|_| !stored.is_empty()) {
            if owner != fresh_index {
                return true;
            }
        }
        if config_truthy(ep, "url").is_none() {
            return false;
        }
        let method = config_truthy(ep, "method").map(Value::to_display);
        let key = url_route_key(method.as_deref(), &config_text(ep, "url"));
        self.url_owners
            .get(&key)
            .is_some_and(|owners| !owners.contains(&fresh_index))
    }
}

fn trailing_slashes_or_root(path: &str) -> String {
    let stripped = path.trim_end_matches('/');
    if stripped.is_empty() {
        "/".to_owned()
    } else {
        stripped.to_owned()
    }
}

/// Legacy fallback: the spec path template matches a concrete path the user typed.
fn matches_by_path_template(ep: &Value, fep: &ParsedHttpEndpoint) -> bool {
    if !same_method(ep, fep) {
        return false;
    }
    let current = match config_truthy(ep, "swagger_path") {
        Some(path) => trailing_slashes_or_root(&path.to_display()),
        None => extract_url_pathname(&config_text(ep, "url")),
    };
    let fresh_raw = match fep.route_path.as_deref().filter(|p| !p.is_empty()) {
        Some(route) => route.to_owned(),
        None => extract_url_pathname(&fep.full_url),
    };
    match_path_segments(&trailing_slashes_or_root(&fresh_raw), &current)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MatchReason {
    OperationId,
    Path,
    Name,
    Similarity,
}

/// An existing endpoint paired with a spec operation; `duplicates` are other endpoints of
/// the same operation.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointMatch {
    pub existing: usize,
    pub fresh: usize,
    pub matched_by: MatchReason,
    pub duplicates: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchResult {
    pub matches: Vec<EndpointMatch>,
    pub unmatched_existing: Vec<usize>,
    pub unmatched_fresh: Vec<usize>,
}

/// Matches existing endpoints to spec operations one-to-one, in tiers: canonical method +
/// route; unique operationId; method + path alias; unique name; path template; and route
/// similarity when unambiguous. Every tier but operationId skips endpoints that provably
/// belong to another operation. Among several candidates the most customized (then newest)
/// wins; candidates with the operation's canonical identity are its duplicates.
#[must_use]
pub fn match_swagger_endpoints(existing: &[Value], fresh: &[&ParsedHttpEndpoint]) -> MatchResult {
    let mut in_pool = vec![true; existing.len()];
    let mut matched: Vec<Option<EndpointMatch>> = vec![None; fresh.len()];

    let ambiguous_op_ids = find_ambiguous_values(fresh.iter().map(|f| fresh_operation_id(f)));
    let ambiguous_names = find_ambiguous_values(fresh.iter().map(|f| Some(f.name.as_str())));
    let veto = OwnershipVeto::new(fresh, &ambiguous_op_ids);

    let mut run_tier =
        |reason: MatchReason, predicate: &dyn Fn(&Value, &ParsedHttpEndpoint) -> bool| {
            for (fi, fep) in fresh.iter().enumerate() {
                if matched[fi].is_some() {
                    continue;
                }
                let candidates: Vec<usize> = (0..existing.len())
                    .filter(|&ei| {
                        in_pool[ei]
                            && predicate(&existing[ei], fep)
                            && (reason == MatchReason::OperationId
                                || !veto.belongs_elsewhere(&existing[ei], fi))
                    })
                    .collect();
                if candidates.is_empty() {
                    continue;
                }
                let sorted = preference_order(existing, &candidates);
                let keep = sorted[0];
                in_pool[keep] = false;
                let fresh_key = fresh_endpoint_key(fep);
                let mut duplicates = Vec::new();
                for &other in &sorted[1..] {
                    let canonical = matches!(reason, MatchReason::OperationId | MatchReason::Path);
                    if canonical && http_endpoint_key(&existing[other]) == fresh_key {
                        duplicates.push(other);
                        in_pool[other] = false;
                    }
                }
                matched[fi] = Some(EndpointMatch {
                    existing: keep,
                    fresh: fi,
                    matched_by: reason,
                    duplicates,
                });
            }
        };

    run_tier(MatchReason::Path, &matches_by_canonical_route);
    run_tier(MatchReason::OperationId, &|ep, fep| {
        !ambiguous_op_ids.contains(fresh_operation_id(fep).unwrap_or(""))
            && matches_by_operation_id(ep, fep)
    });
    run_tier(MatchReason::Path, &matches_by_method_and_path);
    run_tier(MatchReason::Name, &|ep, fep| {
        !ambiguous_names.contains(trim(&fep.name)) && text(ep, "name") == fep.name
    });
    run_tier(MatchReason::Path, &matches_by_path_template);

    // Similarity: mutual best, unambiguous pairs only.
    let mut scored: Vec<(usize, usize, f64)> = Vec::new();
    for (fi, fep) in fresh.iter().enumerate() {
        if matched[fi].is_some() {
            continue;
        }
        for (ei, ep) in existing.iter().enumerate() {
            if !in_pool[ei] || !same_method(ep, fep) || veto.belongs_elsewhere(ep, fi) {
                continue;
            }
            let score = route_path_similarity(&endpoint_route_path(ep), &fresh_route_path(fep));
            if score >= MOVED_ROUTE_SIMILARITY_THRESHOLD {
                scored.push((ei, fi, score));
            }
        }
    }
    scored.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
    let mut used_fresh = vec![false; fresh.len()];
    for &(ei, fi, score) in &scored {
        if used_fresh[fi] || !in_pool[ei] {
            continue;
        }
        let tied_for_fresh = scored
            .iter()
            .any(|&(e, f, s)| f == fi && s == score && in_pool[e] && e != ei);
        let tied_for_existing = scored
            .iter()
            .any(|&(e, f, s)| e == ei && s == score && !used_fresh[f] && f != fi);
        if tied_for_fresh || tied_for_existing {
            continue;
        }
        used_fresh[fi] = true;
        in_pool[ei] = false;
        matched[fi] = Some(EndpointMatch {
            existing: ei,
            fresh: fi,
            matched_by: MatchReason::Similarity,
            duplicates: Vec::new(),
        });
    }

    let mut matches: Vec<EndpointMatch> = matched.iter().flatten().cloned().collect();

    // Leftovers that collapse onto a matched operation are its duplicates, not stale.
    let mut match_by_key: HashMap<String, usize> = HashMap::new();
    for (mi, m) in matches.iter().enumerate() {
        match_by_key.insert(fresh_endpoint_key(fresh[m.fresh]), mi);
    }
    for ei in 0..existing.len() {
        if !in_pool[ei] {
            continue;
        }
        let ep = &existing[ei];
        let target = match_by_key
            .get(&http_endpoint_key(ep))
            .copied()
            .or_else(|| {
                matches.iter().position(|c| {
                    let fep = fresh[c.fresh];
                    matches_by_method_and_path(ep, fep)
                        && operation_ids_compatible(ep, fep)
                        && !veto.belongs_elsewhere(ep, c.fresh)
                })
            });
        if let Some(mi) = target {
            matches[mi].duplicates.push(ei);
            in_pool[ei] = false;
        }
    }

    let matched_fresh: HashSet<usize> = matches.iter().map(|m| m.fresh).collect();
    MatchResult {
        unmatched_existing: (0..existing.len()).filter(|&i| in_pool[i]).collect(),
        unmatched_fresh: (0..fresh.len())
            .filter(|i| !matched_fresh.contains(i))
            .collect(),
        matches,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Change {
    pub old: Value,
    pub new: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct KeysDiff {
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method_change: Option<Change>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url_change: Option<Change>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name_change: Option<Change>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary_change: Option<Change>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query_params_diff: Option<KeysDiff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers_diff: Option<KeysDiff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_diff: Option<PayloadFieldDiff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_body: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_body: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_change: Option<Change>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedDuplicate {
    pub endpoint_id: String,
    pub endpoint_name: String,
}

/// An existing endpoint to update (and maybe move); `endpoint` indexes the input.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointUpdate {
    pub endpoint: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_name: Option<String>,
    pub new_config: Value,
    pub diff_summary: DiffSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_by: Option<MatchReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_folder_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_service_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_duplicates: Option<Vec<MergedDuplicate>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_keys: Option<Vec<String>>,
}

/// `JSON.parse(text)`, or the text itself when it is not JSON.
fn parse_or_text(text: &str) -> Value {
    json::parse(text).unwrap_or_else(|_| Value::String(text.to_owned()))
}

/// `new URLSearchParams(query).keys()`, without repeats.
fn search_param_keys(query: &str) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    for part in query.split('&').filter(|p| !p.is_empty()) {
        let key = decode_query_component(part.split_once('=').map_or(part, |(k, _)| k));
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys
}

/// `url.split('?')[1]`
fn second_split_part(url: &str) -> Option<&str> {
    url.split('?').nth(1)
}

/// Query parameter names from rows (`[name, ...]` or `{ key }`), else from the URL.
fn query_param_keys(params: Option<&Value>, url: &str) -> Vec<String> {
    if let Some(rows) = params.and_then(Value::as_array).filter(|r| !r.is_empty()) {
        return row_keys(rows);
    }
    match second_split_part(url).filter(|q| !q.is_empty()) {
        Some(query) => search_param_keys(query),
        None => Vec::new(),
    }
}

fn row_keys(rows: &[Value]) -> Vec<String> {
    rows.iter()
        .filter_map(|row| match row {
            Value::Array(cells) => cells
                .first()
                .filter(|c| c.is_truthy())
                .map(Value::to_display),
            Value::Object(o) => o
                .get("key")
                .filter(|k| k.is_truthy())
                .map(Value::to_display),
            _ => None,
        })
        .collect()
}

fn header_keys(headers: Option<&Value>) -> Vec<String> {
    match headers {
        Some(Value::Array(rows)) => row_keys(rows),
        Some(Value::Object(o)) => o.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

fn keys_diff(old: &[String], new: &[String]) -> Option<KeysDiff> {
    let added: Vec<String> = new.iter().filter(|k| !old.contains(k)).cloned().collect();
    let removed: Vec<String> = old.iter().filter(|k| !new.contains(k)).cloned().collect();
    (!added.is_empty() || !removed.is_empty()).then_some(KeysDiff { added, removed })
}

fn nullish(value: Option<&Value>) -> Option<&Value> {
    value.filter(|v| !v.is_null())
}

fn to_value<T: Serialize>(value: &T) -> Value {
    serde_json::to_string(value)
        .ok()
        .and_then(|text| json::parse(&text).ok())
        .unwrap_or(Value::Null)
}

/// Sets `key` to `value`, or removes it when there is none (TypeScript assigns `undefined`).
fn set_or_remove(config: &mut Object, key: &str, value: Option<Value>) {
    match value {
        Some(value) => config.insert(key, value),
        None => {
            config.remove(key);
        }
    }
}

fn config_object(ep: &Value) -> Object {
    match config(ep) {
        Value::Object(o) => o.clone(),
        Value::Array(_) => config(ep)
            .entries()
            .into_iter()
            .map(|(k, v)| (k, v.clone()))
            .collect(),
        _ => Object::new(),
    }
}

/// The update for a matched endpoint, or `None` when nothing differs.
fn build_endpoint_update(
    ep_index: usize,
    ep: &Value,
    fep: &ParsedHttpEndpoint,
) -> Option<EndpointUpdate> {
    let cfg = config(ep);
    let stored_body = cfg.get("body").filter(|b| b.is_truthy());
    let cur_payload = match stored_body {
        Some(Value::String(body)) => parse_or_text(body),
        Some(other) => parse_or_text(&other.to_display()),
        None => Value::Object(Object::new()),
    };

    let mut updated_payload = cur_payload.clone();
    let mut changed = false;
    let mut body_diff = PayloadFieldDiff::default();
    if !fep.body.is_empty() {
        let fresh_payload = parse_or_text(&fep.body);
        let (reconciled, did_change) = reconcile_http_payload(&cur_payload, &fresh_payload);
        body_diff = compute_payload_field_diff(&cur_payload, &reconciled);
        updated_payload = reconciled;
        changed = did_change;
    }

    let cur_url = config_text(ep, "url");
    let cur_base_and_path = cur_url.split('?').next().unwrap_or("").to_owned();
    let fresh_base_and_path = fep.full_url.split('?').next().unwrap_or("").to_owned();
    let name = text(ep, "name");
    let name_changed = name != fep.name;
    let url_changed = cur_base_and_path != fresh_base_and_path;
    let cur_method = cfg.get("method").filter(|m| !m.is_null());
    let method_changed =
        cur_method.map(|m| m.to_display().to_uppercase()) != Some(fep.method.to_uppercase());
    let cur_summary = cfg.get("summary").filter(|s| s.is_truthy());
    let fresh_summary = fep.summary.as_ref().filter(|s| s.is_truthy());
    let summary_changed = matches!((cur_summary, fresh_summary), (Some(a), Some(b)) if a != b);

    let fresh_query: Value = Value::Array(
        fep.query_params
            .iter()
            .map(|row| Value::Array(row.iter().map(|c| Value::String(c.clone())).collect()))
            .collect(),
    );
    let query_params_diff = keys_diff(
        &query_param_keys(cfg.get("query_params"), &cur_url),
        &query_param_keys(Some(&fresh_query), &fep.full_url),
    );
    let fresh_headers = to_value(&fep.headers);
    let headers_diff = keys_diff(
        &header_keys(cfg.get("headers")),
        &header_keys(Some(&fresh_headers)),
    );

    let has_meaningful_payload = !fep.body.is_empty()
        || stored_body.is_some_and(|b| b.as_str().is_none_or(|s| s != "{}" && !s.is_empty()));

    if !changed
        && !url_changed
        && !method_changed
        && !summary_changed
        && !name_changed
        && query_params_diff.is_none()
        && headers_diff.is_none()
    {
        return None;
    }

    let query_suffix = if cur_url.contains('?') {
        format!("?{}", second_split_part(&cur_url).unwrap_or(""))
    } else {
        String::new()
    };
    let mut new_config = config_object(ep);
    new_config.insert(
        "url",
        Value::String(format!("{fresh_base_and_path}{query_suffix}")),
    );
    let route = fep.route_path.clone().unwrap_or_else(|| fep.path.clone());
    new_config.insert("swagger_path", Value::String(route));
    new_config.insert("method", Value::String(fep.method.clone()));
    // `fresh ?? stored`: a stored `null` is kept.
    set_or_remove(
        &mut new_config,
        "summary",
        nullish(fep.summary.as_ref())
            .or(cfg.get("summary"))
            .cloned(),
    );
    let specification = fep
        .specification
        .as_ref()
        .map(to_value)
        .or_else(|| cfg.get("specification").cloned());
    set_or_remove(&mut new_config, "specification", specification);
    let keep_query = cfg.get("query_params").and_then(|q| match q {
        Value::Array(a) => (!a.is_empty()).then_some(q),
        Value::String(s) => (!s.is_empty()).then_some(q),
        _ => None,
    });
    new_config.insert("query_params", keep_query.cloned().unwrap_or(fresh_query));
    set_or_remove(
        &mut new_config,
        "path_variables",
        fep.path_variables.as_ref().map(to_value),
    );
    new_config.insert("headers", fresh_headers);
    set_or_remove(
        &mut new_config,
        "header_descriptions",
        fep.header_descriptions.as_ref().map(to_value),
    );
    new_config.insert("body_type", Value::String(fep.body_type.clone()));
    let body = if fep.body.is_empty() {
        stored_body
            .map(|b| (*b).clone())
            .unwrap_or_else(|| Value::from(""))
    } else if updated_payload.is_object_like() {
        Value::String(json::stringify_pretty(&updated_payload, "  "))
    } else if updated_payload.is_truthy() {
        Value::String(updated_payload.to_display())
    } else {
        Value::from("")
    };
    new_config.insert("body", body);
    if let Some(op_id) = fep.operation_id.as_ref().filter(|o| o.is_truthy()) {
        new_config.insert("operation_id", op_id.clone());
    }

    let diff_summary = DiffSummary {
        method_change: method_changed.then(|| Change {
            old: cfg
                .get("method")
                .filter(|m| m.is_truthy())
                .cloned()
                .unwrap_or_else(|| Value::from("GET")),
            new: Value::String(fep.method.clone()),
        }),
        url_change: url_changed.then_some(Change {
            old: Value::String(cur_base_and_path),
            new: Value::String(fresh_base_and_path),
        }),
        name_change: name_changed.then(|| Change {
            old: Value::String(name.clone()),
            new: Value::String(fep.name.clone()),
        }),
        summary_change: summary_changed.then(|| Change {
            old: cur_summary.cloned().unwrap_or(Value::Null),
            new: fresh_summary.cloned().unwrap_or(Value::Null),
        }),
        query_params_diff,
        headers_diff,
        body_diff: (!body_diff.is_empty()).then_some(body_diff),
        old_body: has_meaningful_payload.then(|| cur_payload.clone()),
        new_body: has_meaningful_payload.then_some(updated_payload),
        folder_change: None,
    };

    Some(EndpointUpdate {
        endpoint: ep_index,
        new_name: name_changed.then(|| fep.name.clone()),
        new_config: Value::Object(new_config),
        diff_summary,
        matched_by: None,
        target_folder_id: None,
        target_service_name: None,
        merged_duplicates: None,
        merged_keys: None,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RemovalReason {
    Stale,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDelete {
    pub folder_id: String,
    pub service_name: String,
    pub reason: RemovalReason,
}

/// A service folder to create, with the new operations (indices) that go in it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ServiceCreate {
    pub name: String,
    pub endpoints: Vec<usize>,
}

/// A new operation (index) to create in an existing service folder.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointCreate {
    pub folder_id: String,
    pub service_name: String,
    pub endpoint: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointDelete {
    pub endpoint_id: String,
    pub endpoint_name: String,
    pub reason: RemovalReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_of_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_of_name: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwaggerSyncPlan {
    pub services_to_delete: Vec<ServiceDelete>,
    pub services_to_create: Vec<ServiceCreate>,
    pub endpoints_to_create: Vec<EndpointCreate>,
    pub endpoints_to_delete: Vec<EndpointDelete>,
    pub endpoints_to_update: Vec<EndpointUpdate>,
}

fn delete_item(ep: &Value, reason: RemovalReason, duplicate_of: Option<&Value>) -> EndpointDelete {
    let method = config_text(ep, "method").to_uppercase();
    EndpointDelete {
        endpoint_id: text(ep, "id"),
        endpoint_name: text(ep, "name"),
        reason,
        method: (!method.is_empty()).then_some(method),
        path: endpoint_route_path(ep),
        duplicate_of_id: duplicate_of.map(|k| text(k, "id")),
        duplicate_of_name: duplicate_of.map(|k| text(k, "name")),
    }
}

/// Plans the reconciliation of a Swagger root folder's subtree with a fresh spec. Matching
/// covers the whole subtree, so endpoints that moved between tags, live in user subfolders
/// or changed path upstream are updated in place; a final pass leaves no two endpoints with
/// the same method and route.
#[must_use]
pub fn plan_swagger_sync(
    root_folder_id: &str,
    folders: &[Folder],
    existing: &[Value],
    fresh_spec: &ParsedSwaggerSpec,
) -> SwaggerSyncPlan {
    let subtree = descendant_folder_ids(folders, root_folder_id);
    let service_folders: Vec<&Folder> = folders
        .iter()
        .filter(|f| f.parent_folder_id.as_deref() == Some(root_folder_id))
        .collect();
    let service_folder_ids: HashSet<&str> = service_folders.iter().map(|f| f.id.as_str()).collect();
    let fresh_services: HashSet<&str> = fresh_spec
        .services
        .iter()
        .map(|s| s.name.as_str())
        .collect();

    let folder_of = |ep: &Value| {
        ep.get("folder_id")
            .filter(|f| f.is_truthy())
            .map(Value::to_display)
    };
    let http: Vec<usize> = (0..existing.len())
        .filter(|&i| {
            existing[i].get("protocol").and_then(Value::as_str) != Some("grpc")
                && folder_of(&existing[i]).is_some_and(|f| subtree.contains(&f))
        })
        .collect();
    let http_endpoints: Vec<Value> = http.iter().map(|&i| existing[i].clone()).collect();

    // Canonical folder per service name; same-name siblings are duplicate folders.
    let mut direct_count: HashMap<String, usize> = HashMap::new();
    for ep in &http_endpoints {
        if let Some(folder) = folder_of(ep) {
            *direct_count.entry(folder).or_default() += 1;
        }
    }
    let count = |id: &str| direct_count.get(id).copied().unwrap_or(0);
    let mut canonical: HashMap<&str, &Folder> = HashMap::new();
    for sf in &service_folders {
        let replace = canonical
            .get(sf.name.as_str())
            .is_none_or(|cur| count(&sf.id) > count(&cur.id));
        if replace {
            canonical.insert(&sf.name, sf);
        }
    }

    let mut plan = SwaggerSyncPlan::default();
    for sf in &service_folders {
        if !fresh_services.contains(sf.name.as_str()) {
            plan.services_to_delete.push(ServiceDelete {
                folder_id: sf.id.clone(),
                service_name: sf.name.clone(),
                reason: RemovalReason::Stale,
            });
        } else if canonical.get(sf.name.as_str()).map(|f| f.id.as_str()) != Some(sf.id.as_str()) {
            plan.services_to_delete.push(ServiceDelete {
                folder_id: sf.id.clone(),
                service_name: sf.name.clone(),
                reason: RemovalReason::Duplicate,
            });
        }
    }
    let mut doomed: HashSet<String> = HashSet::new();
    for s in &plan.services_to_delete {
        doomed.extend(descendant_folder_ids(folders, &s.folder_id));
    }

    let mut fresh_all: Vec<&ParsedHttpEndpoint> = Vec::new();
    let mut service_of_fresh: Vec<&str> = Vec::new();
    for s in &fresh_spec.services {
        for fep in &s.endpoints {
            fresh_all.push(fep);
            service_of_fresh.push(&s.name);
        }
    }
    let result = match_swagger_endpoints(&http_endpoints, &fresh_all);

    let mut deleted: HashSet<String> = HashSet::new();
    let mut push_delete = |plan: &mut SwaggerSyncPlan, item: EndpointDelete| {
        if deleted.insert(item.endpoint_id.clone()) {
            plan.endpoints_to_delete.push(item);
        }
    };

    for m in &result.matches {
        let ep = &http_endpoints[m.existing];
        let fep = fresh_all[m.fresh];
        let service_name = service_of_fresh[m.fresh];
        let target = canonical.get(service_name).copied();
        let cur_folder_id = folder_of(ep).unwrap_or_default();
        let cur_folder = folders.iter().find(|f| f.id == cur_folder_id);
        let in_wrong_service_folder = service_folder_ids.contains(cur_folder_id.as_str())
            && cur_folder.is_some_and(|f| f.name != service_name);
        let must_move = doomed.contains(&cur_folder_id)
            || (in_wrong_service_folder
                && target.map(|t| t.id.as_str()) != Some(cur_folder_id.as_str()));

        let mut update = build_endpoint_update(http[m.existing], ep, fep);
        let mut merged_keys = Vec::new();
        if !m.duplicates.is_empty() {
            let kept = update.as_ref().map_or_else(
                || Value::Object(config_object(ep)),
                |u| u.new_config.clone(),
            );
            let (config, keys) = merge_user_customizations(&kept, &http_endpoints, &m.duplicates);
            merged_keys = keys;
            if !merged_keys.is_empty() {
                match update.as_mut() {
                    Some(u) => u.new_config = config,
                    None => update = Some(empty_update(http[m.existing], config)),
                }
            }
        }
        if must_move && update.is_none() {
            update = Some(empty_update(
                http[m.existing],
                Value::Object(config_object(ep)),
            ));
        }

        if let Some(mut u) = update {
            u.matched_by = Some(m.matched_by);
            if must_move {
                match target.filter(|t| !doomed.contains(&t.id)) {
                    Some(t) => u.target_folder_id = Some(t.id.clone()),
                    None => u.target_service_name = Some(service_name.to_owned()),
                }
                u.diff_summary.folder_change = Some(Change {
                    old: Value::String(cur_folder.map(|f| f.name.clone()).unwrap_or_default()),
                    new: Value::from(service_name),
                });
            }
            if !m.duplicates.is_empty() {
                u.merged_duplicates = Some(
                    m.duplicates
                        .iter()
                        .map(|&d| MergedDuplicate {
                            endpoint_id: text(&http_endpoints[d], "id"),
                            endpoint_name: text(&http_endpoints[d], "name"),
                        })
                        .collect(),
                );
                if !merged_keys.is_empty() {
                    u.merged_keys = Some(merged_keys);
                }
            }
            plan.endpoints_to_update.push(u);
        }

        for &d in &m.duplicates {
            push_delete(
                &mut plan,
                delete_item(&http_endpoints[d], RemovalReason::Duplicate, Some(ep)),
            );
        }
    }

    let mut kept_leftovers = Vec::new();
    for &ei in &result.unmatched_existing {
        let ep = &http_endpoints[ei];
        let folder = folder_of(ep).unwrap_or_default();
        if doomed.contains(&folder) {
            continue;
        }
        if service_folder_ids.contains(folder.as_str()) {
            push_delete(&mut plan, delete_item(ep, RemovalReason::Stale, None));
        } else {
            kept_leftovers.push(ei);
        }
    }

    // Final dedupe over everything that survives the sync.
    let mut final_key: HashMap<String, String> = HashMap::new();
    for m in &result.matches {
        final_key.insert(
            text(&http_endpoints[m.existing], "id"),
            fresh_endpoint_key(fresh_all[m.fresh]),
        );
    }
    let matched_ids: HashSet<String> = result
        .matches
        .iter()
        .map(|m| text(&http_endpoints[m.existing], "id"))
        .collect();
    let survivors: Vec<Value> = result
        .matches
        .iter()
        .map(|m| m.existing)
        .chain(kept_leftovers.iter().copied())
        .map(|i| http_endpoints[i].clone())
        .collect();
    let keys: Vec<String> = survivors
        .iter()
        .map(|ep| {
            final_key
                .get(&text(ep, "id"))
                .cloned()
                .unwrap_or_else(|| http_endpoint_key(ep))
        })
        .collect();
    for group in find_duplicate_endpoints(&survivors, &keys) {
        let members: Vec<&Value> = std::iter::once(group.keep)
            .chain(group.duplicates.iter().copied())
            .map(|i| &survivors[i])
            .collect();
        let keep = members
            .iter()
            .find(|ep| matched_ids.contains(&text(ep, "id")))
            .copied()
            .unwrap_or(members[0]);
        for dup in &members {
            if text(dup, "id") == text(keep, "id") {
                continue;
            }
            push_delete(
                &mut plan,
                delete_item(dup, RemovalReason::Duplicate, Some(keep)),
            );
        }
    }

    // New operations: into the existing service folder, or a new one.
    let mut new_by_service: HashMap<&str, Vec<usize>> = HashMap::new();
    for &fi in &result.unmatched_fresh {
        let fep = fresh_all[fi];
        let service_name = service_of_fresh[fi];
        match canonical
            .get(service_name)
            .filter(|f| !doomed.contains(&f.id))
        {
            Some(folder) => plan.endpoints_to_create.push(EndpointCreate {
                folder_id: folder.id.clone(),
                service_name: service_name.to_owned(),
                endpoint: fi,
                payload: (!fep.body.is_empty()).then(|| parse_or_text(&fep.body)),
            }),
            None => new_by_service.entry(service_name).or_default().push(fi),
        }
    }
    let moved_into_new: HashSet<String> = plan
        .endpoints_to_update
        .iter()
        .filter_map(|u| u.target_service_name.clone())
        .collect();
    for s in &fresh_spec.services {
        if canonical
            .get(s.name.as_str())
            .is_some_and(|f| !doomed.contains(&f.id))
        {
            continue;
        }
        let new_endpoints = new_by_service
            .get(s.name.as_str())
            .cloned()
            .unwrap_or_default();
        if !new_endpoints.is_empty() || moved_into_new.contains(&s.name) {
            plan.services_to_create.push(ServiceCreate {
                name: s.name.clone(),
                endpoints: new_endpoints,
            });
        }
    }

    plan
}

fn empty_update(endpoint: usize, new_config: Value) -> EndpointUpdate {
    EndpointUpdate {
        endpoint,
        new_name: None,
        new_config,
        diff_summary: DiffSummary::default(),
        matched_by: None,
        target_folder_id: None,
        target_service_name: None,
        merged_duplicates: None,
        merged_keys: None,
    }
}

/// The warning for a sync that kept folders it meant to delete, or `None`.
#[must_use]
pub fn kept_folders_warning(kept_folder_ids: &[String], folders: &[Folder]) -> Option<String> {
    if kept_folder_ids.is_empty() {
        return None;
    }
    let names: Vec<&str> = kept_folder_ids
        .iter()
        .map(|id| {
            folders
                .iter()
                .find(|f| f.id == *id)
                .map_or(id.as_str(), |f| f.name.as_str())
        })
        .collect();
    let n = names.len();
    Some(format!(
        "Kept {n} folder{} ({}): an endpoint the sync keeps could not be moved out, and deleting the folder would delete it. Run the sync again.",
        if n == 1 { "" } else { "s" },
        names.join(", ")
    ))
}
