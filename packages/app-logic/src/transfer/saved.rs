//! Turns what the server stores into a [`Collection`] without database ids.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;

use super::model::{Collection, Endpoint, Environment, Example, Folder, Protocol, Variable};
use crate::js::json::{Object, Value};

/// A collection as the API returns it. Unknown fields are ignored.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SavedCollection {
    pub name: String,
    #[serde(default)]
    pub settings: Option<Object>,
    #[serde(default)]
    pub folders: Vec<SavedFolder>,
    #[serde(default)]
    pub endpoints: Vec<SavedEndpoint>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SavedFolder {
    pub id: String,
    #[serde(default)]
    pub parent_folder_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub grpc_url: Option<String>,
    #[serde(default)]
    pub swagger_url: Option<String>,
    #[serde(default)]
    pub settings: Option<Object>,
    #[serde(default)]
    pub sort_order: i32,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SavedEndpoint {
    #[serde(default)]
    pub folder_id: Option<String>,
    pub name: String,
    pub protocol: Protocol,
    #[serde(default)]
    pub config: Option<Object>,
    #[serde(default)]
    pub sort_order: i32,
    /// The URL that is sent, when a Swagger folder gives it another base than `config` has.
    #[serde(default)]
    pub effective_url: Option<String>,
    #[serde(default)]
    pub saved_response: Option<SavedResponse>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SavedResponse {
    pub status_code: i32,
    #[serde(default)]
    pub response_headers: Object,
    #[serde(default)]
    pub response_body: String,
    #[serde(default)]
    pub response_time_ms: i32,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SavedEnvironment {
    pub name: String,
    #[serde(default)]
    pub variables: Vec<SavedVariable>,
}

/// The Local value is not part of it: it must never reach a file.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SavedVariable {
    pub key: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub is_sensitive: bool,
    /// The user has a Local value for it.
    #[serde(default)]
    pub has_local: bool,
}

impl SavedCollection {
    /// The collection, or only `folder` of it. A single folder keeps the collection and the
    /// folders above it, since its requests take auth, headers and scripts from them.
    ///
    /// The second list has [`SavedEndpoint::effective_url`] for each request.
    #[must_use]
    pub fn into_collection(self, folder: Option<&str>) -> (Collection, Vec<Option<String>>) {
        let mut settings = self.settings.unwrap_or_default();
        let kept = folder.map(|id| family(&self.folders, id));
        let keys: HashMap<&str, u32> = self
            .folders
            .iter()
            .filter(|f| kept.as_ref().is_none_or(|k| k.all.contains(f.id.as_str())))
            .zip(0..)
            .map(|(f, key)| (f.id.as_str(), key))
            .collect();
        let sources = ["swagger_sources", "grpc_sources"].map(|key| settings.remove(key));

        let folders = self
            .folders
            .iter()
            .filter_map(|saved| {
                let mut folder = Folder {
                    key: *keys.get(saved.id.as_str())?,
                    parent: saved
                        .parent_folder_id
                        .as_deref()
                        .and_then(|id| keys.get(id).copied()),
                    name: saved.name.clone(),
                    grpc_url: saved.grpc_url.clone().filter(|u| !u.trim().is_empty()),
                    swagger_url: saved.swagger_url.clone().filter(|u| !u.trim().is_empty()),
                    settings: saved.settings.clone().unwrap_or_default(),
                    sort_order: saved.sort_order,
                };
                let source = |i: usize| {
                    sources[i]
                        .as_ref()
                        .and_then(|all| all.get(&saved.id))
                        .and_then(Value::as_object)
                };
                if let Some(source) = source(0) {
                    take_swagger_source(&mut folder, source);
                }
                if let Some(source) = source(1) {
                    take_grpc_source(&mut folder, source);
                }
                Some(folder)
            })
            .collect();

        let (endpoints, urls) = self
            .endpoints
            .into_iter()
            .filter(|e| {
                kept.as_ref().is_none_or(|k| {
                    e.folder_id
                        .as_deref()
                        .is_some_and(|id| k.inside.contains(id))
                })
            })
            .map(|saved| {
                let endpoint = Endpoint {
                    folder: saved
                        .folder_id
                        .as_deref()
                        .and_then(|id| keys.get(id).copied()),
                    name: saved.name,
                    protocol: saved.protocol,
                    config: saved.config.unwrap_or_default(),
                    sort_order: saved.sort_order,
                    example: saved.saved_response.map(|r| Example {
                        status_code: r.status_code,
                        headers: r.response_headers,
                        body: r.response_body,
                        response_time_ms: r.response_time_ms,
                    }),
                };
                (endpoint, saved.effective_url)
            })
            .unzip();
        let collection = Collection {
            name: self.name,
            settings,
            folders,
            endpoints,
        };
        (collection, urls)
    }
}

struct Family<'a> {
    /// The folder and those in it.
    inside: HashSet<&'a str>,
    /// Those, and the folders above it.
    all: HashSet<&'a str>,
}

fn family<'a>(folders: &'a [SavedFolder], id: &'a str) -> Family<'a> {
    let parents: HashMap<&str, Option<&str>> = folders
        .iter()
        .map(|f| (f.id.as_str(), f.parent_folder_id.as_deref()))
        .collect();
    let above = |start: &'a str| {
        let mut chain = vec![start];
        while let Some(parent) = parents.get(chain[chain.len() - 1]).copied().flatten() {
            if chain.contains(&parent) {
                break;
            }
            chain.push(parent);
        }
        chain
    };
    let inside: HashSet<&str> = folders
        .iter()
        .map(|f| f.id.as_str())
        .filter(|f| above(f).contains(&id))
        .collect();
    let mut all = inside.clone();
    all.extend(above(id));
    Family { inside, all }
}

fn has_text(object: &Object, key: &str) -> bool {
    object
        .get(key)
        .and_then(Value::as_str)
        .is_some_and(|t| !t.trim().is_empty())
}

/// Copies `from` of the source to `to` of the folder, unless the folder has its own.
fn take(settings: &mut Object, to: &str, source: &Object, from: &str) {
    if !settings.contains_key(to) {
        if let Some(value) = source.get(from).filter(|v| !v.is_null()) {
            settings.insert(to, value.clone());
        }
    }
}

/// Older versions keep a folder's sync source in the collection, by the folder's database id.
fn take_swagger_source(folder: &mut Folder, source: &Object) {
    if !has_text(&folder.settings, "swagger_base_url") {
        if has_text(source, "base_url") {
            folder.settings.remove("swagger_base_url");
            take(&mut folder.settings, "swagger_base_url", source, "base_url");
        } else if folder.swagger_url.is_none() && has_text(source, "swagger_url") {
            folder.swagger_url = source
                .get("swagger_url")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
    }
    take(&mut folder.settings, "swagger_path", source, "swagger_path");
    take(&mut folder.settings, "spec_auth", source, "spec_auth");
}

fn take_grpc_source(folder: &mut Folder, source: &Object) {
    if folder.grpc_url.is_none() && has_text(source, "server_address") {
        folder.grpc_url = source
            .get("server_address")
            .and_then(Value::as_str)
            .map(str::to_owned);
    }
    take(&mut folder.settings, "grpc_use_tls", source, "use_tls");
    take(&mut folder.settings, "spec_auth", source, "spec_auth");
}

impl From<SavedEnvironment> for Environment {
    fn from(saved: SavedEnvironment) -> Self {
        Environment {
            name: saved.name,
            variables: saved
                .variables
                .into_iter()
                .map(|v| Variable {
                    key: v.key,
                    value: Some(v.value),
                    is_sensitive: v.is_sensitive,
                })
                .collect(),
        }
    }
}
