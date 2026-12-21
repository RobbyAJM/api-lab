//! Reconciles a gRPC folder tree with the services a server exposes through reflection:
//! which service folders and methods are created, updated (payload, stream type, server
//! address) or deleted as stale or duplicate.
//!
//! Endpoints are the workspace API's JSON objects and services the reflection summaries
//! (`{ name, methods: [{ name, stream_type, request_fields: [{ name, field_type }] }] }`);
//! both are referred to by index into the slices the caller passes.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::js::json::{stringify, Object, Value};
use crate::js::trim;

use super::folders::{descendant_folder_ids_in_order, Folder};
use super::identity::{
    config, config_truthy, find_duplicate_endpoints, merge_user_customizations, text,
};
use super::payload::{compute_payload_field_diff, PayloadFieldDiff};

/// Dot path of a folder below `root_folder_id`, e.g. `grpc.health.v1.Health`.
#[must_use]
pub fn folder_dot_path(
    folder_id: &str,
    root_folder_id: &str,
    folders_by_id: &HashMap<&str, &Folder>,
) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let mut current = folders_by_id.get(folder_id);
    while let Some(folder) = current.filter(|f| f.id != root_folder_id) {
        parts.push(&folder.name);
        match folder.parent_folder_id.as_deref().filter(|p| !p.is_empty()) {
            Some(parent) => current = folders_by_id.get(parent),
            None => break,
        }
    }
    parts.reverse();
    parts.join(".")
}

/// `new Map(folders.map(f => [f.id, f]))`: the last folder with an id wins.
#[must_use]
pub fn folders_by_id(folders: &[Folder]) -> HashMap<&str, &Folder> {
    folders.iter().map(|f| (f.id.as_str(), f)).collect()
}

fn folder_id_of(ep: &Value) -> Option<&str> {
    ep.get("folder_id").and_then(Value::as_str)
}

fn configured_service(ep: &Value) -> Option<&str> {
    config(ep).get("service").and_then(Value::as_str)
}

/// The folder (index) that holds a service: the folder whose dot path is the service name,
/// else the folder of an endpoint configured for the service.
#[must_use]
pub fn find_service_folder(
    service_name: &str,
    root_folder_id: &str,
    folders: &[Folder],
    endpoints: &[Value],
) -> Option<usize> {
    let by_id = folders_by_id(folders);
    let index_of = |id: &str| {
        by_id
            .get(id)
            .and_then(|f| folders.iter().rposition(|g| std::ptr::eq(g, *f)))
    };
    let descendants: Vec<String> = descendant_folder_ids_in_order(folders, root_folder_id)
        .into_iter()
        .filter(|id| id != root_folder_id)
        .collect();

    for id in &descendants {
        if by_id.contains_key(id.as_str())
            && folder_dot_path(id, root_folder_id, &by_id) == service_name
        {
            return index_of(id);
        }
    }
    let inside: HashSet<&str> = descendants.iter().map(String::as_str).collect();
    endpoints
        .iter()
        .find(|ep| {
            folder_id_of(ep).is_some_and(|f| !f.is_empty() && inside.contains(f))
                && configured_service(ep) == Some(service_name)
        })
        .and_then(|ep| index_of(folder_id_of(ep).unwrap_or_default()))
}

/// Field names whose `field_type` marks a protobuf map (`map<...>` or `...Entry[]`).
fn map_field_names(method: &Value) -> HashSet<String> {
    let Some(fields) = method.get("request_fields").and_then(Value::as_array) else {
        return HashSet::new();
    };
    fields
        .iter()
        .filter(|rf| {
            let kind = rf
                .get("field_type")
                .filter(|t| t.is_truthy())
                .map(Value::to_display)
                .unwrap_or_default()
                .to_lowercase();
            kind.starts_with("map") || kind.contains("entry[]")
        })
        .filter_map(|rf| rf.get("name").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

/// A sample map value: a single `key` / `key_<n>` entry.
fn looks_like_sample_map(value: &Value) -> bool {
    let Value::Object(map) = value else {
        return false;
    };
    let mut keys = map.keys();
    match (keys.next(), keys.next()) {
        (Some(key), None) => {
            key == "key"
                || key
                    .strip_prefix("key_")
                    .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        }
        _ => false,
    }
}

/// `freshVal[Object.keys(freshVal)[0]]` when that is an object.
fn sample_entry_template(fresh: &Value) -> Option<&Object> {
    let first = match fresh {
        Value::Object(map) => map.values().next(),
        Value::Array(items) => items.first(),
        _ => None,
    };
    first.and_then(Value::as_object)
}

/// Reconciles a stored payload with a fresh reflection sample: values the user set are kept,
/// new fields added, removed ones dropped. Map fields keep the user's own entries (each
/// reconciled against the sample entry) instead of the sample's placeholder keys.
#[must_use]
pub fn reconcile_payload(
    existing: &Value,
    fresh: &Value,
    map_fields: &HashSet<String>,
) -> (Value, bool) {
    let (Value::Object(old), Value::Object(new)) = (existing, fresh) else {
        return (fresh.clone(), stringify(existing) != stringify(fresh));
    };
    let mut changed = old.keys().any(|k| !new.contains_key(k));
    let mut updated = Object::new();
    for (key, fresh_val) in new.iter() {
        let Some(old_val) = old.get(key) else {
            updated.insert(key.clone(), fresh_val.clone());
            changed = true;
            continue;
        };
        let is_map = map_fields.contains(key) || looks_like_sample_map(fresh_val);
        let value = match (old_val, fresh_val) {
            (Value::Object(entries), _) if is_map => match sample_entry_template(fresh_val) {
                Some(template) => {
                    let template = Value::Object(template.clone());
                    let mut reconciled = Object::new();
                    for (entry_key, entry_val) in entries.iter() {
                        let (nested, nested_changed) =
                            reconcile_payload(entry_val, &template, map_fields);
                        changed |= nested_changed;
                        reconciled.insert(entry_key.clone(), nested);
                    }
                    Value::Object(reconciled)
                }
                // Primitive map entries (int, string, bool): keep the user's entries.
                None => old_val.clone(),
            },
            (Value::Object(_), Value::Object(_)) => {
                let (nested, nested_changed) = reconcile_payload(old_val, fresh_val, map_fields);
                changed |= nested_changed;
                nested
            }
            _ => old_val.clone(),
        };
        updated.insert(key.clone(), value);
    }
    (Value::Object(updated), changed)
}

/// Identity of a gRPC method endpoint inside its service: the configured RPC method, else the name.
#[must_use]
pub fn grpc_method_identity(ep: &Value) -> String {
    let raw = config_truthy(ep, "method").or_else(|| ep.get("name").filter(|n| n.is_truthy()));
    trim(&raw.map(Value::to_display).unwrap_or_default()).to_owned()
}

/// JavaScript `===` for JSON values (objects and arrays are never equal: no shared references).
fn strictly_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(_) | Value::Array(_), _) | (_, Value::Object(_) | Value::Array(_)) => false,
        _ => a == b,
    }
}

fn truthy_or<'a>(value: Option<&'a Value>, fallback: &'a Value) -> &'a Value {
    value.filter(|v| v.is_truthy()).unwrap_or(fallback)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDelete {
    pub folder_id: String,
    pub service_name: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MethodCreate {
    pub folder_id: String,
    pub service_name: String,
    pub method_name: String,
    pub stream_type: Value,
    pub payload: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DeleteReason {
    Stale,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MethodDelete {
    pub endpoint_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method_name: Option<Value>,
    pub reason: DeleteReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_of_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedDuplicate {
    pub endpoint_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method_name: Option<Value>,
}

/// An existing endpoint to update; `endpoint` indexes the input.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MethodUpdate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_overrides: Option<Object>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_duplicates: Option<Vec<MergedDuplicate>>,
    pub endpoint: usize,
    pub new_payload: Value,
    pub new_stream_type: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_server_address: Option<String>,
    pub old_payload: Value,
    pub old_stream_type: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_server_address: Option<Value>,
    pub diff: PayloadFieldDiff,
}

/// `servicesToCreate` holds indices into the fresh services.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflectionSyncPlan {
    pub services_to_delete: Vec<ServiceDelete>,
    pub services_to_create: Vec<usize>,
    pub methods_to_create: Vec<MethodCreate>,
    pub methods_to_delete: Vec<MethodDelete>,
    pub methods_to_update: Vec<MethodUpdate>,
}

fn method_name(ep: &Value) -> Option<Value> {
    ep.get("name").cloned()
}

struct Merge {
    overrides: Object,
    duplicates: Vec<usize>,
}

/// Plans the reconciliation of a reflection root folder with the services a server exposes.
/// Service folders are found by dot path (case-sensitive) or by their endpoints' configured
/// service. `fresh_payloads` holds sample requests keyed `service/method`.
#[must_use]
pub fn plan_reflection_sync(
    root_folder_id: &str,
    folders: &[Folder],
    endpoints: &[Value],
    services: &[Value],
    fresh_payloads: &Value,
    target_server_address: Option<&str>,
) -> ReflectionSyncPlan {
    let by_id = folders_by_id(folders);
    let descendant_ids: HashSet<String> = descendant_folder_ids_in_order(folders, root_folder_id)
        .into_iter()
        .filter(|id| id != root_folder_id)
        .collect();
    let descendant_folders: Vec<&Folder> = folders
        .iter()
        .filter(|f| descendant_ids.contains(&f.id))
        .collect();
    let parent_ids: HashSet<&str> = descendant_folders
        .iter()
        .filter_map(|f| f.parent_folder_id.as_deref().filter(|p| !p.is_empty()))
        .collect();

    let service_name = |s: &Value| {
        s.get("name")
            .map(Value::to_display)
            .unwrap_or_else(|| "undefined".into())
    };
    let mut fresh_by_name: HashMap<String, usize> = HashMap::new();
    for (i, s) in services.iter().enumerate() {
        fresh_by_name.insert(service_name(s), i);
    }

    // Service name -> folder, in first-seen order.
    let mut service_folders: Vec<(String, &Folder)> = Vec::new();
    let mut recognized: HashSet<&str> = HashSet::new();
    for s in services {
        let name = service_name(s);
        if let Some(fi) = find_service_folder(&name, root_folder_id, folders, endpoints) {
            let folder = &folders[fi];
            match service_folders.iter_mut().find(|(n, _)| *n == name) {
                Some(entry) => entry.1 = folder,
                None => service_folders.push((name, folder)),
            }
            recognized.insert(&folder.id);
        }
    }

    let mut plan = ReflectionSyncPlan::default();

    // 1. Service folders (holding endpoints, or leaves) whose service is gone.
    let mut inspected: HashSet<&str> = HashSet::new();
    for sf in &descendant_folders {
        if recognized.contains(sf.id.as_str()) || inspected.contains(sf.id.as_str()) {
            continue;
        }
        let folder_endpoints: Vec<&Value> = endpoints
            .iter()
            .filter(|e| folder_id_of(e) == Some(sf.id.as_str()))
            .collect();
        let dot_path = Value::String(folder_dot_path(&sf.id, root_folder_id, &by_id));
        let ep_service = folder_endpoints
            .iter()
            .find_map(|e| config(e).get("service").filter(|s| s.is_truthy()));
        let inferred = truthy_or(ep_service, &dot_path);
        let is_service_folder =
            !folder_endpoints.is_empty() || !parent_ids.contains(sf.id.as_str());
        let known = inferred
            .as_str()
            .is_some_and(|name| fresh_by_name.contains_key(name));
        if is_service_folder && inferred.is_truthy() && !known {
            plan.services_to_delete.push(ServiceDelete {
                folder_id: sf.id.clone(),
                service_name: inferred.clone(),
            });
            inspected.insert(&sf.id);
        }
    }

    // 2. New services.
    let mapped: HashSet<&str> = service_folders.iter().map(|(n, _)| n.as_str()).collect();
    plan.services_to_create = (0..services.len())
        .filter(|&i| !mapped.contains(service_name(&services[i]).as_str()))
        .collect();

    // 3. Methods of existing services.
    let empty_object = Value::Object(Object::new());
    let clean_target = target_server_address.map(trim).filter(|a| !a.is_empty());
    for (name, sf) in &service_folders {
        let Some(&service_index) = fresh_by_name.get(name) else {
            continue;
        };
        let service = &services[service_index];

        // Endpoints in the service folder, plus strays elsewhere in the subtree configured
        // for the same service (e.g. left behind by an earlier sync).
        let pool: Vec<usize> = (0..endpoints.len())
            .filter(|&i| {
                let e = &endpoints[i];
                let folder = folder_id_of(e);
                e.get("protocol").and_then(Value::as_str) != Some("http")
                    && (folder == Some(sf.id.as_str())
                        || (folder.is_some_and(|f| !f.is_empty() && descendant_ids.contains(f))
                            && configured_service(e) == Some(name)))
            })
            .collect();
        let pool_endpoints: Vec<Value> = pool.iter().map(|&i| endpoints[i].clone()).collect();
        let keys: Vec<String> = pool_endpoints.iter().map(grpc_method_identity).collect();

        // Dedupe by method identity, keeping the most customized (then newest) entry.
        let mut duplicate_ids: HashSet<String> = HashSet::new();
        let mut merges: HashMap<String, Merge> = HashMap::new();
        for group in find_duplicate_endpoints(&pool_endpoints, &keys) {
            let keep = &pool_endpoints[group.keep];
            let kept_config = truthy_or(keep.get("config"), &empty_object);
            let (merged, merged_keys) =
                merge_user_customizations(kept_config, &pool_endpoints, &group.duplicates);
            let mut overrides = Object::new();
            for key in &merged_keys {
                overrides.insert(key.clone(), merged.get(key).cloned().unwrap_or(Value::Null));
            }
            merges.insert(
                text(keep, "id"),
                Merge {
                    overrides,
                    duplicates: group.duplicates.clone(),
                },
            );
            for &d in &group.duplicates {
                let dup = &pool_endpoints[d];
                duplicate_ids.insert(text(dup, "id"));
                plan.methods_to_delete.push(MethodDelete {
                    endpoint_id: text(dup, "id"),
                    method_name: method_name(dup),
                    reason: DeleteReason::Duplicate,
                    duplicate_of_id: Some(text(keep, "id")),
                });
            }
        }

        let kept: Vec<usize> = (0..pool.len())
            .filter(|&k| !duplicate_ids.contains(&text(&pool_endpoints[k], "id")))
            .collect();
        let mut by_identity: HashMap<String, usize> = HashMap::new();
        for &k in &kept {
            by_identity.insert(keys[k].clone(), k);
        }
        let methods: &[Value] = service
            .get("methods")
            .and_then(Value::as_array)
            .map_or(&[], Vec::as_slice);
        let method_names: HashSet<String> = methods
            .iter()
            .map(|m| m.get("name").map(Value::to_display).unwrap_or_default())
            .collect();

        // Stale methods (only inside the service folder; strays elsewhere are left alone).
        for &k in &kept {
            let ep = &pool_endpoints[k];
            if folder_id_of(ep) == Some(sf.id.as_str()) && !method_names.contains(&keys[k]) {
                plan.methods_to_delete.push(MethodDelete {
                    endpoint_id: text(ep, "id"),
                    method_name: method_name(ep),
                    reason: DeleteReason::Stale,
                    duplicate_of_id: None,
                });
            }
        }

        let unary = Value::from("unary");
        for method in methods {
            let m_name = method
                .get("name")
                .map(Value::to_display)
                .unwrap_or_default();
            let stream_type = truthy_or(method.get("stream_type"), &unary).clone();
            let fresh_payload = truthy_or(
                fresh_payloads.get(&format!("{name}/{m_name}")),
                &empty_object,
            );
            let Some(&k) = by_identity.get(&m_name) else {
                plan.methods_to_create.push(MethodCreate {
                    folder_id: sf.id.clone(),
                    service_name: name.clone(),
                    method_name: m_name,
                    stream_type,
                    payload: fresh_payload.clone(),
                });
                continue;
            };
            let ep = &pool_endpoints[k];
            let ep_config = config(ep);
            let current_payload = truthy_or(ep_config.get("payload"), &empty_object);
            let (new_payload, changed) =
                reconcile_payload(current_payload, fresh_payload, &map_field_names(method));
            let current_stream = truthy_or(ep_config.get("stream_type"), &unary);
            let old_address = ep_config.get("server_address");
            let address_changed =
                clean_target.is_some_and(|t| old_address.and_then(Value::as_str) != Some(t));
            let merge = merges.get(&text(ep, "id"));
            let has_overrides = merge.is_some_and(|m| !m.overrides.is_empty());
            if changed
                || !strictly_equal(current_stream, &stream_type)
                || address_changed
                || has_overrides
            {
                plan.methods_to_update.push(MethodUpdate {
                    config_overrides: merge.filter(|_| has_overrides).map(|m| m.overrides.clone()),
                    merged_duplicates: merge.map(|m| {
                        m.duplicates
                            .iter()
                            .map(|&d| MergedDuplicate {
                                endpoint_id: text(&pool_endpoints[d], "id"),
                                method_name: method_name(&pool_endpoints[d]),
                            })
                            .collect()
                    }),
                    endpoint: pool[k],
                    diff: compute_payload_field_diff(current_payload, &new_payload),
                    new_payload,
                    new_stream_type: stream_type,
                    new_server_address: clean_target.map(str::to_owned),
                    old_payload: current_payload.clone(),
                    old_stream_type: current_stream.clone(),
                    old_server_address: old_address.cloned(),
                });
            }
        }
    }

    plan
}
