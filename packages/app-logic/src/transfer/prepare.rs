//! Turns what was read, and what the user chose in the dialog, into the request for the server.

use std::collections::{BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::model::{Bundle, Collection, Environment, Place, Variable, MAX_NAME_CHARS};
use super::secrets::{literal, looks_secret, visit_collection, Kind, Slot};
use crate::js::json::Value;

/// What the dialog shows to choose from.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Outline {
    pub collections: Vec<CollectionOutline>,
    pub environments: Vec<EnvironmentOutline>,
    /// Literal secrets in requests and settings, and variables that look like one but are
    /// not marked: what [`Choice::protect_secrets`] acts on.
    pub literal_secrets: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CollectionOutline {
    pub name: String,
    pub requests: usize,
    /// Those that are in no folder.
    pub loose_requests: usize,
    /// Top-level folders.
    pub folders: Vec<FolderOutline>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FolderOutline {
    pub key: u32,
    pub name: String,
    /// Subfolders included.
    pub requests: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EnvironmentOutline {
    pub name: String,
    pub variables: usize,
    /// Marked as secret in the file and with a value.
    pub secrets: usize,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Choice {
    pub collections: Vec<CollectionChoice>,
    /// Positions in [`Bundle::environments`].
    pub environments: Vec<usize>,
    /// Save secret values for the whole workspace instead of as the user's Local values.
    #[serde(default)]
    pub share_secrets: bool,
    /// Move literal secrets into sensitive variables, and mark variables that look like one.
    #[serde(default)]
    pub protect_secrets: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CollectionChoice {
    /// Position in [`Bundle::collections`].
    pub index: usize,
    /// Keys of the top-level folders to leave out.
    #[serde(default)]
    pub without_folders: Vec<u32>,
    /// Leave out the requests that are in no folder.
    #[serde(default)]
    pub without_loose: bool,
}

/// Body of `POST /workspaces/{workspace_id}/import`.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ImportBody {
    pub collections: Vec<Collection>,
    pub environments: Vec<EnvironmentBody>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EnvironmentBody {
    pub name: String,
    pub variables: Vec<VariableBody>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VariableBody {
    pub key: String,
    pub value: String,
    pub is_sensitive: bool,
    pub local_value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Prepared {
    pub body: ImportBody,
    /// For each warning, where its item is in `body` (and so in the server's answer), or `None`
    /// when the item is left out or the warning no longer applies.
    pub places: Vec<Option<Place>>,
    /// Variables that now hold what was literal in a request.
    pub moved: Vec<String>,
    /// Variables that were not marked as secret and now are.
    pub marked: Vec<String>,
}

/// The part of a [`super::model::Warning`] that decides whether it is still true.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct About {
    #[serde(default)]
    pub code: String,
    #[serde(flatten)]
    pub place: Place,
}

/// Code of the warning that [`Choice::protect_secrets`] settles.
pub const UNMARKED_SECRET: &str = "variable_unmarked_secret";

#[must_use]
pub fn outline(bundle: &Bundle) -> Outline {
    let mut literal_secrets = bundle
        .environments
        .iter()
        .flat_map(|e| &e.variables)
        .filter(|v| is_unmarked_secret(v))
        .count();
    let collections = bundle
        .collections
        .iter()
        .map(|collection| {
            visit_collection(&mut collection.clone(), &mut |slot| {
                literal_secrets += usize::from(literal(slot.value).is_some());
                None
            });
            let roots = roots(collection);
            let count = |root: Option<u32>| {
                collection
                    .endpoints
                    .iter()
                    .filter(|e| e.folder.and_then(|f| roots.get(&f).copied()) == root)
                    .count()
            };
            CollectionOutline {
                name: collection.name.clone(),
                requests: collection.endpoints.len(),
                loose_requests: count(None),
                folders: collection
                    .folders
                    .iter()
                    .filter(|f| f.parent.is_none())
                    .map(|f| FolderOutline {
                        key: f.key,
                        name: f.name.clone(),
                        requests: count(Some(f.key)),
                    })
                    .collect(),
            }
        })
        .collect();
    Outline {
        collections,
        environments: bundle
            .environments
            .iter()
            .map(|e| EnvironmentOutline {
                name: e.name.clone(),
                variables: e.variables.len(),
                secrets: e
                    .variables
                    .iter()
                    .filter(|v| v.is_sensitive && v.value.as_deref().is_some_and(|v| !v.is_empty()))
                    .count(),
            })
            .collect(),
        literal_secrets,
    }
}

/// The top-level folder each folder is in, itself included.
fn roots(collection: &Collection) -> HashMap<u32, u32> {
    let parents: HashMap<u32, Option<u32>> = collection
        .folders
        .iter()
        .map(|f| (f.key, f.parent))
        .collect();
    parents
        .keys()
        .map(|&key| {
            let mut root = key;
            for _ in 0..parents.len() {
                match parents.get(&root).copied().flatten() {
                    Some(parent) => root = parent,
                    None => break,
                }
            }
            (key, root)
        })
        .collect()
}

fn is_unmarked_secret(variable: &Variable) -> bool {
    !variable.is_sensitive
        && looks_secret(&variable.key, variable.value.as_deref().unwrap_or_default())
}

/// Builds the request for what was chosen.
#[must_use]
pub fn prepare(bundle: &Bundle, choice: &Choice, warnings: &[About]) -> Prepared {
    let mut collections = Vec::new();
    // Position in the bundle of each collection sent, and of its requests.
    let mut sources: Vec<(usize, Vec<usize>)> = Vec::new();
    for chosen in &choice.collections {
        if let Some(collection) = bundle.collections.get(chosen.index) {
            let (collection, endpoints) = keep(collection, chosen);
            collections.push(collection);
            sources.push((chosen.index, endpoints));
        }
    }
    let chosen_environments: Vec<usize> = choice
        .environments
        .iter()
        .copied()
        .filter(|&i| i < bundle.environments.len())
        .collect();
    let mut environments: Vec<Environment> = chosen_environments
        .iter()
        .map(|&i| bundle.environments[i].clone())
        .collect();

    let mut moved = Vec::new();
    let mut marked = BTreeSet::new();
    if choice.protect_secrets {
        for variable in environments.iter_mut().flat_map(|e| &mut e.variables) {
            if is_unmarked_secret(variable) {
                variable.is_sensitive = true;
                marked.insert(variable.key.clone());
            }
        }
        moved = move_secrets(&mut collections, &mut environments);
    }

    let places = warnings
        .iter()
        .map(|about| {
            if choice.protect_secrets && about.code == UNMARKED_SECRET {
                return None;
            }
            locate(about.place, &sources, &chosen_environments, &collections)
        })
        .collect();
    Prepared {
        body: ImportBody {
            collections,
            environments: environments
                .into_iter()
                .map(|e| environment_body(e, choice.share_secrets))
                .collect(),
        },
        places,
        moved,
        marked: marked.into_iter().collect(),
    }
}

/// The chosen part of a collection, and the positions its requests had.
fn keep(collection: &Collection, choice: &CollectionChoice) -> (Collection, Vec<usize>) {
    let roots = roots(collection);
    let keeps = |folder: u32| {
        roots
            .get(&folder)
            .is_some_and(|root| !choice.without_folders.contains(root))
    };
    let (sources, endpoints) = collection
        .endpoints
        .iter()
        .enumerate()
        .filter(|(_, e)| e.folder.map_or(!choice.without_loose, keeps))
        .map(|(i, e)| (i, e.clone()))
        .unzip();
    let kept = Collection {
        name: collection.name.clone(),
        settings: collection.settings.clone(),
        folders: collection
            .folders
            .iter()
            .filter(|f| keeps(f.key))
            .cloned()
            .collect(),
        endpoints,
    };
    (kept, sources)
}

fn locate(
    place: Place,
    sources: &[(usize, Vec<usize>)],
    environments: &[usize],
    collections: &[Collection],
) -> Option<Place> {
    let mut found = Place::default();
    if let Some(environment) = place.environment {
        found.environment = Some(environments.iter().position(|&e| e == environment)?);
    }
    if let Some(collection) = place.collection {
        let at = sources.iter().position(|(c, _)| *c == collection)?;
        found.collection = Some(at);
        if let Some(endpoint) = place.endpoint {
            found.endpoint = Some(sources[at].1.binary_search(&endpoint).ok()?);
        }
        if let Some(folder) = place.folder {
            collections[at].folders.iter().find(|f| f.key == folder)?;
            found.folder = Some(folder);
        }
    }
    Some(found)
}

fn environment_body(environment: Environment, share_secrets: bool) -> EnvironmentBody {
    EnvironmentBody {
        name: environment.name,
        variables: environment
            .variables
            .into_iter()
            .map(|variable| {
                let value = variable.value.unwrap_or_default();
                let is_private = variable.is_sensitive && !share_secrets && !value.is_empty();
                let (value, local_value) = if is_private {
                    (String::new(), Some(value))
                } else {
                    (value, None)
                };
                VariableBody {
                    key: variable.key,
                    value,
                    is_sensitive: variable.is_sensitive,
                    local_value,
                }
            })
            .collect(),
    }
}

/// Replaces literal secrets with variables, the same secret with the same one, and defines
/// those in every environment. Returns their names.
fn move_secrets(
    collections: &mut [Collection],
    environments: &mut Vec<Environment>,
) -> Vec<String> {
    let mut names = Names::new(collections, environments);
    // Secret → variable, in the order found.
    let mut variables: Vec<(String, String)> = Vec::new();
    let mut known: HashMap<String, String> = HashMap::new();
    for collection in collections.iter_mut() {
        visit_collection(collection, &mut |slot| {
            let (prefix, secret) = literal(slot.value)?;
            let name = match known.get(secret) {
                Some(name) => name.clone(),
                None => {
                    let name = names.free(&suggested_name(slot));
                    variables.push((secret.to_owned(), name.clone()));
                    known.insert(secret.to_owned(), name.clone());
                    name
                }
            };
            Some(format!("{prefix}{{{{{name}}}}}"))
        });
    }
    if variables.is_empty() {
        return Vec::new();
    }
    if environments.is_empty() {
        let name = collections.first().map_or("", |c| c.name.as_str());
        environments.push(Environment {
            name: format!("{name} variables")
                .chars()
                .take(MAX_NAME_CHARS)
                .collect(),
            variables: Vec::new(),
        });
    }
    for environment in environments {
        environment
            .variables
            .extend(variables.iter().map(|(secret, name)| Variable {
                key: name.clone(),
                value: Some(secret.clone()),
                is_sensitive: true,
            }));
    }
    variables.into_iter().map(|(_, name)| name).collect()
}

fn suggested_name(slot: Slot<'_>) -> String {
    match slot.kind {
        Kind::FixPassword => return "fix_password".to_owned(),
        Kind::UrlPassword => return slot.name.to_owned(),
        Kind::Auth | Kind::Header | Kind::Query | Kind::Path => {}
    }
    let lower = slot.name.trim().to_ascii_lowercase();
    if matches!(lower.as_str(), "token" | "authorization") {
        return "auth_token".to_owned();
    }
    let name: String = lower
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .take(60)
        .collect();
    match name.trim_matches('_') {
        "" => "secret".to_owned(),
        name => name.to_owned(),
    }
}

/// Variable names that are taken: defined ones, and those a request or script uses, which must
/// not suddenly get a value.
struct Names {
    /// In lowercase.
    taken: HashSet<String>,
    /// The number to try next for a name, so that thousands of `auth_token`s stay fast.
    next: HashMap<String, usize>,
}

impl Names {
    fn new(collections: &[Collection], environments: &[Environment]) -> Self {
        let mut taken: HashSet<String> = environments
            .iter()
            .flat_map(|e| &e.variables)
            .map(|v| v.key.to_lowercase())
            .collect();
        for collection in collections {
            let settings = std::iter::once(&collection.settings)
                .chain(collection.folders.iter().map(|f| &f.settings))
                .chain(collection.endpoints.iter().map(|e| &e.config));
            for object in settings {
                for (key, value) in object.iter() {
                    collect_names(value, &mut taken);
                    if key == "scripts" || key.ends_with("_script") {
                        collect_words(value, &mut taken);
                    }
                }
            }
        }
        for value in environments
            .iter()
            .flat_map(|e| &e.variables)
            .filter_map(|v| v.value.as_deref())
        {
            taken.extend(
                template::tokens(value)
                    .iter()
                    .map(|t| t.name.to_lowercase()),
            );
        }
        Self {
            taken,
            next: HashMap::new(),
        }
    }

    fn free(&mut self, name: &str) -> String {
        let mut free = name.to_owned();
        let next = self.next.entry(name.to_owned()).or_insert(1);
        if *next > 1 {
            free = format!("{name}_{next}");
        }
        while !self.taken.insert(free.to_lowercase()) {
            *next += 1;
            free = format!("{name}_{next}");
        }
        *next += 1;
        free
    }
}

/// Every word of a script: any of them may be the name of a variable.
fn collect_words(value: &Value, words: &mut HashSet<String>) {
    match value {
        Value::String(text) => words.extend(
            text.split(|c: char| !(c.is_alphanumeric() || c == '_'))
                .filter(|word| !word.is_empty())
                .map(str::to_lowercase),
        ),
        Value::Object(map) => map.values().for_each(|v| collect_words(v, words)),
        _ => {}
    }
}

fn collect_names(value: &Value, names: &mut HashSet<String>) {
    match value {
        Value::String(text) => {
            names.extend(template::tokens(text).iter().map(|t| t.name.to_lowercase()))
        }
        Value::Array(items) => items.iter().for_each(|v| collect_names(v, names)),
        Value::Object(map) => map.values().for_each(|v| collect_names(v, names)),
        _ => {}
    }
}
