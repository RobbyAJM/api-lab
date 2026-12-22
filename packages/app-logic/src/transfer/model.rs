//! What every reader produces and every writer consumes, and the warnings that go with it.

use serde::{Deserialize, Serialize};

use crate::js::json::Object;

/// Collections and environments taken from, or going to, a file.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Bundle {
    #[serde(default)]
    pub collections: Vec<Collection>,
    #[serde(default)]
    pub environments: Vec<Environment>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Collection {
    pub name: String,
    #[serde(default)]
    pub settings: Object,
    #[serde(default)]
    pub folders: Vec<Folder>,
    #[serde(default)]
    pub endpoints: Vec<Endpoint>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Folder {
    /// Identifies the folder inside its collection in this file; never a database id.
    pub key: u32,
    #[serde(default)]
    pub parent: Option<u32>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grpc_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swagger_url: Option<String>,
    #[serde(default)]
    pub settings: Object,
    #[serde(default)]
    pub sort_order: i32,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    #[default]
    Http,
    Grpc,
    Fix,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Endpoint {
    /// [`Folder::key`] of the folder it is in; `None` at the top of the collection.
    #[serde(default)]
    pub folder: Option<u32>,
    pub name: String,
    pub protocol: Protocol,
    /// Exactly what the editor of this protocol saves.
    #[serde(default)]
    pub config: Object,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<Example>,
}

/// A saved response.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Example {
    pub status_code: i32,
    #[serde(default)]
    pub headers: Object,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub response_time_ms: i32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Environment {
    pub name: String,
    #[serde(default)]
    pub variables: Vec<Variable>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Variable {
    pub key: String,
    /// `None`: the file names the variable but leaves its value out.
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub is_sensitive: bool,
}

impl Collection {
    /// Names from the collection down to a folder.
    #[must_use]
    pub fn folder_path(&self, at: usize) -> Vec<String> {
        self.path_to(Some(self.folders[at].key))
    }

    /// Names from the collection down to a request.
    #[must_use]
    pub fn endpoint_path(&self, at: usize) -> Vec<String> {
        let endpoint = &self.endpoints[at];
        let mut path = self.path_to(endpoint.folder);
        path.push(endpoint.name.clone());
        path
    }

    fn path_to(&self, mut folder: Option<u32>) -> Vec<String> {
        let mut path = Vec::new();
        while let Some(found) = folder.and_then(|key| self.folders.iter().find(|f| f.key == key)) {
            if path.len() >= self.folders.len() {
                break;
            }
            path.push(found.name.clone());
            folder = found.parent;
        }
        path.push(self.name.clone());
        path.reverse();
        path
    }
}

/// How much a warning matters, least first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    /// Carried over in another form; nothing to do.
    Info,
    /// The user has to finish or check something.
    Manual,
    /// Could not be carried over.
    Lost,
}

/// The item a warning is about, as positions in the [`Bundle`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Place {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collection: Option<usize>,
    /// A [`Folder::key`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Warning {
    /// Stable name of the kind of warning, e.g. `auth_unsupported`.
    pub code: &'static str,
    pub severity: Severity,
    /// Names from the collection (or environment) down to the item.
    pub path: Vec<String>,
    pub detail: String,
    #[serde(flatten)]
    pub place: Place,
}

/// Collects warnings for the item being read.
#[derive(Debug, Default)]
pub struct Report {
    pub warnings: Vec<Warning>,
    pub place: Place,
    pub path: Vec<String>,
}

impl Report {
    pub fn info(&mut self, code: &'static str, detail: impl Into<String>) {
        self.add(Severity::Info, code, detail);
    }

    pub fn manual(&mut self, code: &'static str, detail: impl Into<String>) {
        self.add(Severity::Manual, code, detail);
    }

    pub fn lost(&mut self, code: &'static str, detail: impl Into<String>) {
        self.add(Severity::Lost, code, detail);
    }

    fn add(&mut self, severity: Severity, code: &'static str, detail: impl Into<String>) {
        self.warnings.push(Warning {
            code,
            severity,
            path: self.path.clone(),
            detail: detail.into(),
            place: self.place,
        });
    }
}

/// Longest name the server stores.
pub const MAX_NAME_CHARS: usize = 255;

/// Most folders inside each other the server accepts.
pub const MAX_FOLDER_DEPTH: usize = 20;

/// A trimmed name that fits the database, or `fallback` when there is none.
pub fn clean_name(raw: &str, fallback: &str, report: &mut Report) -> String {
    let name = raw.trim();
    if name.is_empty() {
        return fallback.to_owned();
    }
    if name.chars().count() <= MAX_NAME_CHARS {
        return name.to_owned();
    }
    report.info(
        "name_shortened",
        format!("The name was longer than {MAX_NAME_CHARS} characters and was shortened."),
    );
    let short: String = name.chars().take(MAX_NAME_CHARS).collect();
    short.trim_end().to_owned()
}

/// `a, b, c and 4 more`.
#[must_use]
pub fn listed<'a>(names: impl IntoIterator<Item = &'a str>) -> String {
    const SHOWN: usize = 12;
    let names: Vec<&str> = names.into_iter().collect();
    if names.len() <= SHOWN {
        return names.join(", ");
    }
    format!(
        "{} and {} more",
        names[..SHOWN].join(", "),
        names.len() - SHOWN
    )
}
