//! API Lab's own file format: a [`Bundle`] with a header that says what it is.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use super::model::{clean_name, listed, Bundle, Collection, Place, Report, MAX_FOLDER_DEPTH};
use super::request::Auth;
use crate::js::json::{Object, Value};

pub const FORMAT: &str = "api-lab.collection";

/// Raise it when an older reader would misread the file, not for a new optional field.
pub const VERSION: u32 = 1;

#[derive(Serialize)]
struct Written<'a> {
    format: &'a str,
    format_version: u32,
    exported_with: &'a str,
    bundle: &'a Bundle,
}

/// The file's text, with keys in a fixed order and two spaces of indentation.
#[must_use]
pub fn write(bundle: &Bundle, app_version: &str) -> String {
    let mut text = serde_json::to_string_pretty(&Written {
        format: FORMAT,
        format_version: VERSION,
        exported_with: app_version,
        bundle,
    })
    // Text and numbers only: nothing here can fail to be written.
    .unwrap_or_default();
    text.push('\n');
    text
}

/// Reads a file whose `format` is [`FORMAT`].
///
/// # Errors
///
/// When a newer version wrote it, or its content does not fit together.
pub fn read(doc: &Value, report: &mut Report) -> Result<Bundle, String> {
    match doc.get("format_version").and_then(Value::as_f64) {
        Some(v) if v > f64::from(VERSION) => {
            return Err("A newer version of API Lab wrote this file. Update API Lab.".to_owned())
        }
        Some(v) if v >= 1.0 => {}
        _ => return Err("The file does not say which format version it has.".to_owned()),
    }
    let mut bundle = doc
        .get("bundle")
        .ok_or_else(|| "it has no content".to_owned())
        .and_then(|bundle| {
            serde_json::to_string(bundle)
                .map_err(|e| e.to_string())
                .and_then(|text| crate::js::json::from_str::<Bundle>(&text))
        })
        .map_err(|e| format!("The API Lab file is damaged: {e}."))?;
    for collection in &mut bundle.collections {
        check_folders(collection)
            .map_err(|e| format!("The API Lab file is damaged: {} {e}.", collection.name))?;
        collection.name = clean_name(&collection.name, "Imported collection", report);
        for folder in &mut collection.folders {
            folder.name = clean_name(&folder.name, "Untitled folder", report);
        }
        for endpoint in &mut collection.endpoints {
            endpoint.name = clean_name(&endpoint.name, "Untitled request", report);
        }
    }
    for environment in &mut bundle.environments {
        environment.name = clean_name(&environment.name, "Imported environment", report);
    }
    Ok(bundle)
}

/// Every folder must exist once and lead to the top, or the server refuses the import.
fn check_folders(collection: &Collection) -> Result<(), String> {
    let parents: HashMap<u32, Option<u32>> = collection
        .folders
        .iter()
        .map(|f| (f.key, f.parent))
        .collect();
    if parents.len() != collection.folders.len() {
        return Err("lists a folder twice".to_owned());
    }
    for folder in &collection.folders {
        let mut seen = HashSet::new();
        let mut current = Some(folder.key);
        while let Some(key) = current {
            if !seen.insert(key) {
                return Err(format!("has a folder inside itself ({})", folder.name));
            }
            current = *parents
                .get(&key)
                .ok_or_else(|| format!("misses the folder that {} is in", folder.name))?;
        }
        if seen.len() > MAX_FOLDER_DEPTH {
            return Err(format!(
                "has folders more than {MAX_FOLDER_DEPTH} levels deep"
            ));
        }
    }
    match collection
        .endpoints
        .iter()
        .find(|e| e.folder.is_some_and(|f| !parents.contains_key(&f)))
    {
        Some(endpoint) => Err(format!("misses the folder that {} is in", endpoint.name)),
        None => Ok(()),
    }
}

/// Reports what the export left blank. The positions are those in the whole import, where this
/// bundle starts at `first`.
pub fn report_blanks(bundle: &Bundle, first: (usize, usize), report: &mut Report) {
    for (index, collection) in bundle.collections.iter().enumerate() {
        let place = Place {
            collection: Some(first.0 + index),
            ..Place::default()
        };
        blank_auth(
            &collection.settings,
            vec![collection.name.clone()],
            place,
            report,
        );
        for (at, folder) in collection.folders.iter().enumerate() {
            blank_auth(
                &folder.settings,
                collection.folder_path(at),
                Place {
                    folder: Some(folder.key),
                    ..place
                },
                report,
            );
        }
        for (at, endpoint) in collection.endpoints.iter().enumerate() {
            blank_auth(
                &endpoint.config,
                collection.endpoint_path(at),
                Place {
                    folder: endpoint.folder,
                    endpoint: Some(at),
                    ..place
                },
                report,
            );
        }
    }
    for (index, environment) in bundle.environments.iter().enumerate() {
        let blank: Vec<&str> = environment
            .variables
            .iter()
            .filter(|v| v.value.is_none())
            .map(|v| v.key.as_str())
            .collect();
        if !blank.is_empty() {
            report.path = vec![environment.name.clone()];
            report.place = Place {
                environment: Some(first.1 + index),
                ..Place::default()
            };
            report.manual(
                "value_left_out",
                format!(
                    "The file leaves out the value of {}. Enter it in the environment.",
                    listed(blank)
                ),
            );
        }
    }
}

fn blank_auth(settings: &Object, path: Vec<String>, place: Place, report: &mut Report) {
    let what = match Auth::from_value(settings.get("auth")) {
        Auth::Bearer { token } if token.trim().is_empty() => "token",
        Auth::Basic { username, password } if password.is_empty() && !username.is_empty() => {
            "password"
        }
        Auth::Custom { name, value } if value.trim().is_empty() && !name.trim().is_empty() => {
            "header value"
        }
        _ => return,
    };
    report.path = path;
    report.place = place;
    report.manual(
        "auth_left_out",
        format!("The file leaves out the {what} of the authorization. Enter it again."),
    );
}
