//! Writes a collection, a folder or an environment to a file, without its secrets unless asked.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use super::hints::{self, Hint};
use super::model::{listed, Bundle, Collection, Environment, Place, Protocol, Report, Warning};
use super::saved::{SavedCollection, SavedEnvironment};
use super::secrets::{literal, looks_secret, visit_config, visit_folder, visit_settings, Slot};
use super::{api_lab, postman_write};
use crate::js::json::{self, Object, Value};
use crate::script_chain::{request_script, script_setting, Phase};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileFormat {
    ApiLab,
    Postman,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Options {
    pub format: FileFormat,
    /// Write secret values. Local values are never written.
    #[serde(default)]
    pub include_secrets: bool,
    /// Export only this folder of the collection.
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub app_version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Exported {
    pub text: String,
    pub file_name: String,
    pub warnings: Vec<Warning>,
    /// Requests in the file.
    pub requests: usize,
    /// Variables in the file.
    pub variables: usize,
}

/// Exports a collection, or one folder of it.
#[must_use]
pub fn collection(saved: SavedCollection, options: &Options) -> Exported {
    let folder = options.folder_id.as_deref();
    let name = match saved.folders.iter().find(|f| Some(f.id.as_str()) == folder) {
        Some(folder) => format!("{} - {}", saved.name, folder.name),
        None => saved.name.clone(),
    };
    let (mut collection, urls) = saved.into_collection(folder);
    let is_postman = options.format == FileFormat::Postman;
    if is_postman {
        for (endpoint, url) in collection.endpoints.iter_mut().zip(urls) {
            if let Some(url) = url {
                endpoint.config.insert("url", Value::from(url));
            }
        }
    }
    let mut report = Report::default();
    if !options.include_secrets {
        blank_secrets(&mut collection, is_postman, &mut report);
    }
    if !is_postman {
        report_files(&collection, &mut report);
    }

    let requests = collection
        .endpoints
        .iter()
        .filter(|e| !is_postman || e.protocol == Protocol::Http)
        .count();
    let (text, extension) = if is_postman {
        (
            postman_write::write_collection(&collection, &mut report),
            "postman_collection.json",
        )
    } else {
        let bundle = Bundle {
            collections: vec![collection],
            environments: Vec::new(),
        };
        (
            api_lab::write(&bundle, &options.app_version),
            "api-lab.json",
        )
    };
    Exported {
        text,
        file_name: file_name(&name, "collection", extension),
        warnings: report.warnings,
        requests,
        variables: 0,
    }
}

/// Exports an environment, with its Shared values.
#[must_use]
pub fn environment(saved: SavedEnvironment, options: &Options) -> Exported {
    let mut report = Report {
        path: vec![saved.name.clone()],
        place: Place {
            environment: Some(0),
            ..Place::default()
        },
        ..Report::default()
    };
    let local: Vec<String> = saved
        .variables
        .iter()
        .filter(|v| v.has_local)
        .map(|v| v.key.clone())
        .collect();
    let mut environment = Environment::from(saved);
    if !local.is_empty() {
        report.info(
            "local_values",
            format!(
                "Your Local values are never exported. These variables have one: {}.",
                listed(local.iter().map(String::as_str))
            ),
        );
    }
    if !options.include_secrets {
        let mut blank = Vec::new();
        for variable in &mut environment.variables {
            let value = variable.value.as_deref().unwrap_or_default();
            let is_secret = variable.is_sensitive || looks_secret(&variable.key, value);
            if is_secret {
                if !value.is_empty() {
                    blank.push(variable.key.clone());
                }
                variable.value = None;
            }
        }
        if !blank.is_empty() {
            report.info(
                "secrets_blank",
                format!("Left blank: {}.", listed(blank.iter().map(String::as_str))),
            );
        }
        for variable in &environment.variables {
            if let Some(what) = variable.value.as_deref().and_then(hints::token_shape) {
                report.manual(
                    "value_secret",
                    format!("The value of {} looks like {what}. It is exported as it is. Mark the variable as sensitive to leave it out.", variable.key),
                );
            }
        }
    }
    let variables = environment.variables.len();
    let name = environment.name.clone();
    let (text, extension) = match options.format {
        FileFormat::Postman => (
            postman_write::write_environment(&environment),
            "postman_environment.json",
        ),
        FileFormat::ApiLab => {
            let bundle = Bundle {
                collections: Vec::new(),
                environments: vec![environment],
            };
            (
                api_lab::write(&bundle, &options.app_version),
                "api-lab.json",
            )
        }
    };
    Exported {
        text,
        file_name: file_name(&name, "environment", extension),
        warnings: report.warnings,
        requests: 0,
        variables,
    }
}

/// Empties every place meant for a secret, and names scripts and bodies that may have one.
fn blank_secrets(collection: &mut Collection, is_postman: bool, report: &mut Report) {
    let place = Place {
        collection: Some(0),
        ..Place::default()
    };
    report.path = vec![collection.name.clone()];
    report.place = place;
    blank(report, |visit| {
        visit_settings(&mut collection.settings, visit)
    });
    settings_hints(&collection.settings, report);

    for at in 0..collection.folders.len() {
        report.path = collection.folder_path(at);
        report.place = Place {
            folder: Some(collection.folders[at].key),
            ..place
        };
        blank(report, |visit| {
            visit_folder(&mut collection.folders[at], visit)
        });
        settings_hints(&collection.folders[at].settings, report);
    }
    for at in 0..collection.endpoints.len() {
        if is_postman && collection.endpoints[at].protocol != Protocol::Http {
            continue;
        }
        report.path = collection.endpoint_path(at);
        report.place = Place {
            folder: collection.endpoints[at].folder,
            endpoint: Some(at),
            ..place
        };
        let endpoint = &mut collection.endpoints[at];
        blank(report, |visit| {
            visit_config(endpoint.protocol, &mut endpoint.config, visit)
        });
        request_hints(endpoint.protocol, &endpoint.config, report);
    }
}

fn blank(report: &mut Report, walk: impl FnOnce(&mut dyn FnMut(Slot<'_>) -> Option<String>)) {
    let mut names: BTreeSet<String> = BTreeSet::new();
    walk(&mut |slot| {
        literal(slot.value)?;
        names.insert(slot.name.to_owned());
        Some(String::new())
    });
    if !names.is_empty() {
        report.info(
            "secrets_blank",
            format!("Left blank: {}.", listed(names.iter().map(String::as_str))),
        );
    }
}

const PHASES: [(Phase, &str); 3] = [
    (Phase::PreRequest, "The Pre-request script"),
    (Phase::BeforeResponse, "The Before Response script"),
    (Phase::PostResponse, "The Post-response script"),
];

fn hint(what: &str, found: &[Hint], report: &mut Report) {
    if !found.is_empty() {
        report.manual(
            "text_secret",
            format!(
                "{what} may contain a credential ({}). It is exported as it is.",
                hints::describe(found)
            ),
        );
    }
}

fn settings_hints(settings: &Object, report: &mut Report) {
    let value = Value::Object(settings.clone());
    for (phase, what) in PHASES {
        if let Some(script) = script_setting(Some(&value), phase) {
            hint(what, &hints::in_code(&script.code), report);
        }
    }
    other_hints(settings, &["scripts"], report);
}

fn request_hints(protocol: Protocol, config: &Object, report: &mut Report) {
    let value = Value::Object(config.clone());
    for (phase, what) in PHASES {
        if let Some(script) = request_script(Some(&value), phase) {
            hint(what, &hints::in_code(&script.code), report);
        }
    }
    let text = |key: &str| config.get(key).and_then(Value::as_str).unwrap_or_default();
    match protocol {
        Protocol::Http => {
            let body = text("body");
            let found = match text("body_type") {
                "none" | "binary" => Vec::new(),
                "form" => hints::in_form(body),
                "multipart" => multipart_hints(body),
                _ => hints::in_code(body),
            };
            hint("The body", &found, report);
        }
        Protocol::Grpc => {
            let payload = match config.get("payload") {
                Some(Value::String(text)) => text.clone(),
                Some(other) => json::stringify(other),
                None => String::new(),
            };
            hint("The message", &hints::in_code(&payload), report);
        }
        Protocol::Fix => hint("The message", &hints::in_fix(text("message_draft")), report),
    }
    other_hints(
        config,
        &[
            "pre_request_script",
            "before_response_script",
            "post_request_script",
            "post_response_script",
            "body",
            "payload",
            "message_draft",
        ],
        report,
    );
}

/// Fields of a multipart body, by name. The content of files is not read.
fn multipart_hints(body: &str) -> Vec<Hint> {
    super::request::multipart_fields(body)
        .iter()
        .filter(|f| f.filename.is_none())
        .flat_map(|f| {
            hints::in_code(&format!(
                "{}: {}",
                json::quote(&f.name),
                json::quote(&f.value)
            ))
        })
        .collect()
}

/// Values in ordinary fields that have the shape of a well-known token.
fn other_hints(object: &Object, checked: &[&str], report: &mut Report) {
    for (key, value) in object
        .iter()
        .filter(|(k, _)| !checked.contains(&k.as_str()))
    {
        // The maps repeat the lists.
        let repeats = matches!(key.as_str(), "headers" | "metadata")
            && object.contains_key(&format!("{key}_list"));
        if repeats || (key == "query_params" && object.contains_key("url")) {
            continue;
        }
        if let Some(what) = shape_in(value) {
            let field = key.trim_end_matches("_list").replace('_', " ");
            report.manual(
                "text_secret",
                format!("A value in {field} looks like {what}. It is exported as it is."),
            );
        }
    }
}

fn shape_in(value: &Value) -> Option<&'static str> {
    match value {
        Value::String(text) => hints::token_shape(text),
        Value::Array(items) => items.iter().find_map(shape_in),
        Value::Object(map) => map.values().find_map(shape_in),
        _ => None,
    }
}

/// An API Lab file contains the attached files, which nothing else shows.
fn report_files(collection: &Collection, report: &mut Report) {
    for (at, endpoint) in collection.endpoints.iter().enumerate() {
        if endpoint.protocol != Protocol::Http {
            continue;
        }
        let body = endpoint
            .config
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let names: Vec<String> = match endpoint.config.get("body_type").and_then(Value::as_str) {
            Some("multipart") => super::request::multipart_fields(body)
                .into_iter()
                .filter_map(|f| f.filename)
                .collect(),
            Some("binary") => json::parse(body)
                .ok()
                .and_then(|file| Some(file.get("filename")?.as_str()?.to_owned()))
                .into_iter()
                .collect(),
            _ => continue,
        };
        if !names.is_empty() {
            report.path = collection.endpoint_path(at);
            report.place = Place {
                collection: Some(0),
                folder: endpoint.folder,
                endpoint: Some(at),
                environment: None,
            };
            report.info(
                "files_included",
                format!(
                    "The export contains the attached file: {}.",
                    listed(names.iter().map(String::as_str))
                ),
            );
        }
    }
}

/// `<name>.<extension>` with a name every system accepts.
fn file_name(name: &str, fallback: &str, extension: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .take(100)
        .collect();
    let clean = clean.trim_matches([' ', '.']);
    let clean = if clean.is_empty() { fallback } else { clean };
    format!("{clean}.{extension}")
}
