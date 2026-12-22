//! Insomnia v4 exports (one flat list of resources) in the shape of v5 files.

use std::collections::{HashMap, HashSet};

use super::reader::{items, text};
use crate::js::json::{Object, Value};

/// Folders deeper than this are read as if they were at this level, which is far below what
/// the server accepts. It keeps the recursion short.
const MAX_DEPTH: usize = 60;

/// One v5 document for each workspace in the file, and how many entries were in none.
pub fn to_v5(doc: &Value) -> (Vec<Value>, usize) {
    let resources = items(doc.get("resources"));
    let ids: HashSet<String> = resources.iter().map(|r| text(r.get("_id"))).collect();
    let mut tree = Tree {
        children: HashMap::new(),
        used: HashSet::new(),
    };
    let mut workspaces: Vec<Value> = Vec::new();
    let mut orphans: Vec<&Value> = Vec::new();
    for resource in resources {
        let parent = text(resource.get("parentId"));
        if kind(resource) == "workspace" {
            workspaces.push(resource.clone());
        } else if ids.contains(&parent) {
            tree.children.entry(parent).or_default().push(resource);
        } else {
            orphans.push(resource);
        }
    }
    if workspaces.is_empty() {
        workspaces.push(object([("_id", Value::from("\0"))]));
    }
    let first = text(workspaces[0].get("_id"));
    tree.children.entry(first).or_default().extend(orphans);

    let docs = workspaces.iter().map(|w| tree.document(w)).collect();
    let left = tree
        .children
        .values()
        .flatten()
        .filter(|r| is_item(r) && !tree.used.contains(&std::ptr::from_ref::<Value>(r)))
        .count();
    (docs, left)
}

struct Tree<'a> {
    children: HashMap<String, Vec<&'a Value>>,
    /// By identity: a damaged file may repeat ids or leave them out.
    used: HashSet<*const Value>,
}

impl<'a> Tree<'a> {
    fn of(&self, id: &str) -> Vec<&'a Value> {
        self.children.get(id).cloned().unwrap_or_default()
    }

    fn document(&mut self, workspace: &Value) -> Value {
        let id = text(workspace.get("_id"));
        let inside = self.of(&id);
        let of_kind =
            |wanted: &'static str| inside.iter().copied().filter(move |r| kind(r) == wanted);

        let environments: Vec<&Value> = of_kind("environment").collect();
        let environments = environments.split_first().map(|(base, more)| {
            let mut sub = self.of(&text(base.get("_id")));
            sub.retain(|r| kind(r) == "environment");
            sub.extend(more);
            let sub = sub.into_iter().map(environment).collect();
            with(environment(base), "subEnvironments", Value::Array(sub))
        });
        let suites = of_kind("unit_test_suite")
            .map(|suite| {
                let tests = self.of(&text(suite.get("_id")));
                object([("tests", Value::Array(tests.into_iter().cloned().collect()))])
            })
            .collect();
        let spec = of_kind("api_spec").next().map(|spec| {
            object([(
                "contents",
                spec.get("contents").cloned().unwrap_or(Value::Null),
            )])
        });
        let jar = of_kind("cookie_jar").next().cloned();
        let certificates = of_kind("client_certificate").cloned().collect();
        object([
            ("name", field(workspace, "name")),
            ("meta", meta(workspace)),
            ("collection", Value::Array(self.items(&id, 0))),
            ("environments", environments.unwrap_or(Value::Null)),
            ("testSuites", Value::Array(suites)),
            ("spec", spec.unwrap_or(Value::Null)),
            ("cookieJar", jar.unwrap_or(Value::Null)),
            ("certificates", Value::Array(certificates)),
        ])
    }

    fn items(&mut self, parent: &str, depth: usize) -> Vec<Value> {
        let mut out = Vec::new();
        let mut waiting: Vec<&Value> = self.of(parent);
        waiting.reverse();
        while let Some(resource) = waiting.pop() {
            if !is_item(resource) || !self.used.insert(std::ptr::from_ref(resource)) {
                continue;
            }
            let id = text(resource.get("_id"));
            if kind(resource) == "request_group" {
                if depth >= MAX_DEPTH {
                    waiting.extend(self.of(&id).into_iter().rev());
                    continue;
                }
                let children = Value::Array(self.items(&id, depth + 1));
                out.push(with(item(resource), "children", children));
            } else {
                out.push(item(resource));
            }
        }
        out
    }
}

fn kind(resource: &Value) -> &str {
    resource
        .get("_type")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

fn is_item(resource: &Value) -> bool {
    matches!(
        kind(resource),
        "request" | "request_group" | "grpc_request" | "websocket_request" | "socketio_request"
    )
}

fn field(value: &Value, key: &str) -> Value {
    value.get(key).cloned().unwrap_or(Value::Null)
}

fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
    Value::Object(
        fields
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect::<Object>(),
    )
}

fn with(mut value: Value, key: &str, field: Value) -> Value {
    if let Some(map) = value.as_object_mut() {
        map.insert(key, field);
    }
    value
}

fn meta(resource: &Value) -> Value {
    object([
        ("id", field(resource, "_id")),
        ("sortKey", field(resource, "metaSortKey")),
        ("description", field(resource, "description")),
    ])
}

fn environment(resource: &Value) -> Value {
    with(resource.clone(), "meta", meta(resource))
}

/// A request or folder. Fields that did not change keep their place.
fn item(resource: &Value) -> Value {
    const MOVED: [&str; 15] = [
        "_id",
        "parentId",
        "modified",
        "created",
        "metaSortKey",
        "isPrivate",
        "description",
        "preRequestScript",
        "afterResponseScript",
        "settingStoreCookies",
        "settingSendCookies",
        "settingDisableRenderRequestBody",
        "settingEncodeUrl",
        "settingFollowRedirects",
        "settingRebuildPath",
    ];
    let mut out: Object = resource
        .as_object()
        .into_iter()
        .flat_map(Object::iter)
        .filter(|(key, _)| !MOVED.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    out.insert("meta", meta(resource));
    out.insert(
        "scripts",
        object([
            ("preRequest", field(resource, "preRequestScript")),
            ("afterResponse", field(resource, "afterResponseScript")),
        ]),
    );
    let raw_body = resource.get("settingDisableRenderRequestBody") == Some(&Value::Bool(true));
    out.insert(
        "settings",
        object([
            ("renderRequestBody", Value::Bool(!raw_body)),
            ("encodeUrl", field(resource, "settingEncodeUrl")),
            ("followRedirects", field(resource, "settingFollowRedirects")),
        ]),
    );
    Value::Object(out)
}
