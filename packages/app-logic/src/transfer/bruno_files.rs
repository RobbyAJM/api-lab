//! A Bruno collection is a folder: `opencollection.yml`, one file for each request,
//! `folder.yml` in folders, and `environments/`. This finds the collections among the picked
//! files and brings each into the shape of a single-file export, which has the same content
//! nested in `items`.

use std::collections::{BTreeMap, HashMap};

use super::{yaml, SourceFile};
use crate::js::json::{Object, Value};

/// Deeper folders are read as if they were at this level, so that reading them ends.
const MAX_LEVELS: usize = 60;

const ROOT_FILES: [&str; 2] = ["opencollection.yml", "opencollection.yaml"];
const FOLDER_FILES: [&str; 2] = ["folder.yml", "folder.yaml"];

/// Splits a path from any system into its folder and file name.
fn split(path: &str) -> (&str, &str) {
    path.rsplit_once(['/', '\\']).unwrap_or(("", path))
}

fn is_yaml(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".yml") || lower.ends_with(".yaml")
}

fn is_root(path: &str) -> bool {
    ROOT_FILES.contains(&split(path).1)
}

/// The closest folder above `path` that is a collection.
fn root_of<'a>(path: &'a str, roots: &HashMap<&str, usize>) -> Option<&'a str> {
    let mut dir = split(path).0;
    loop {
        if roots.contains_key(dir) {
            return Some(dir);
        }
        if dir.is_empty() {
            return None;
        }
        dir = split(dir).0;
    }
}

fn collection_roots<'a>(paths: impl Iterator<Item = &'a str>) -> HashMap<&'a str, usize> {
    let mut roots = HashMap::new();
    for (at, path) in paths.enumerate() {
        if is_root(path) {
            roots.entry(split(path).0).or_insert(at);
        }
    }
    roots
}

/// Which files of a picked folder are worth reading: those of the Bruno collections in it.
/// Without one, the file that shows an older Bruno collection, or the exports that are
/// directly in the folder.
#[must_use]
pub fn files_of_folder(paths: &[String]) -> Vec<usize> {
    let is_hidden = |path: &str| {
        split(path)
            .0
            .split(['/', '\\'])
            // The picked folder itself may have any name.
            .skip(1)
            .any(|dir| dir.starts_with('.') || dir == "node_modules")
    };
    let visible: Vec<(usize, &str)> = paths
        .iter()
        .map(String::as_str)
        .enumerate()
        .filter(|(_, path)| !is_hidden(path))
        .collect();
    let roots = collection_roots(visible.iter().map(|(_, path)| *path));
    let indexes = |keep: &dyn Fn(&str) -> bool| -> Vec<usize> {
        visible
            .iter()
            .filter(|(_, path)| keep(path))
            .map(|(at, _)| *at)
            .collect()
    };
    if !roots.is_empty() {
        return indexes(&|path| is_yaml(path) && root_of(path, &roots).is_some());
    }
    let legacy = indexes(&|path| split(path).1 == "bruno.json");
    if !legacy.is_empty() {
        return legacy;
    }
    indexes(&|path| {
        let depth = split(path).0.split(['/', '\\']).count();
        depth <= 1 && (is_yaml(path) || path.to_ascii_lowercase().ends_with(".json"))
    })
}

/// What is read as one: a file, or the files of a Bruno collection.
pub enum Source {
    File(usize),
    Folder {
        /// The collection's folder, or its main file when the paths are not known.
        name: String,
        /// Position of `opencollection.yml`.
        main: usize,
        others: Vec<usize>,
    },
}

impl Source {
    /// Positions of the files.
    pub fn files(&self) -> Vec<usize> {
        match self {
            Source::File(at) => vec![*at],
            Source::Folder { main, others, .. } => {
                let mut all = vec![*main];
                all.extend(others);
                all.sort_unstable();
                all
            }
        }
    }
}

/// Finds the files that belong together, in the order they were picked.
pub fn group(files: &[SourceFile]) -> Vec<Source> {
    let roots = collection_roots(files.iter().map(|f| f.name.as_str()));
    let mut members: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut sources = Vec::new();
    for (at, file) in files.iter().enumerate() {
        let root = root_of(&file.name, &roots)
            .filter(|_| is_yaml(&file.name) && !super::detect::is_other_yaml(&file.text));
        match root {
            Some(dir) if roots[dir] == at => sources.push(Source::Folder {
                name: dir.to_owned(),
                main: at,
                others: Vec::new(),
            }),
            Some(dir) => members.entry(dir).or_default().push(at),
            None => sources.push(Source::File(at)),
        }
    }
    for source in &mut sources {
        if let Source::Folder { name, main, others } = source {
            *others = members.remove(name.as_str()).unwrap_or_default();
            if name.is_empty() {
                name.clone_from(&files[*main].name);
            }
        }
    }
    sources
}

#[derive(Default)]
struct Dir {
    settings: Option<Value>,
    folders: BTreeMap<String, Dir>,
    /// Name of the file without its ending, and its content.
    requests: Vec<(String, Value)>,
}

/// A collection put together from its files.
pub struct Assembled {
    pub doc: Value,
    /// Files that could not be read, and why.
    pub unreadable: Vec<(String, String)>,
    /// Files that are something else.
    pub foreign: Vec<String>,
}

/// Puts the files of a collection into one document.
///
/// # Errors
///
/// A message for the user, when the main file cannot be read.
pub fn assemble(files: &[SourceFile], main: usize, others: &[usize]) -> Result<Assembled, String> {
    let root = split(&files[main].name).0;
    let mut doc = yaml::parse(&files[main].text)?;
    if doc.as_object().is_none() {
        return Err("The file opencollection.yml is empty or damaged.".to_owned());
    }
    let mut top = Dir::default();
    let mut environments = Vec::new();
    let mut unreadable = Vec::new();
    let mut foreign = Vec::new();
    let mut sorted = others.to_vec();
    sorted.sort_by(|a, b| files[*a].name.cmp(&files[*b].name));
    for at in sorted {
        let file = &files[at];
        let relative = file.name[root.len()..].trim_start_matches(['/', '\\']);
        let content = match yaml::parse(&file.text) {
            Ok(content) => content,
            Err(error) => {
                unreadable.push((relative.to_owned(), error));
                continue;
            }
        };
        let (dir, name) = split(relative);
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        let has = |key: &str| content.get(key).is_some_and(|v| !v.is_null());
        if dir == "environments" && !has("info") {
            environments.push(named(content, stem));
            continue;
        }
        let is_folder = FOLDER_FILES.contains(&name);
        let is_item = has("info") || super::bruno::REQUEST_KEYS.iter().any(|key| has(key));
        if !is_folder && !is_item {
            foreign.push(relative.to_owned());
            continue;
        }
        let mut place = &mut top;
        for part in dir
            .split(['/', '\\'])
            .filter(|part| !part.is_empty())
            .take(MAX_LEVELS)
        {
            place = place.folders.entry(part.to_owned()).or_default();
        }
        if is_folder {
            place.settings = Some(content);
        } else {
            place.requests.push((stem.to_owned(), content));
        }
    }

    let found = into_items(top);
    if let Some(map) = doc.as_object_mut() {
        extend(map, "items", found);
        if !environments.is_empty() {
            let mut config = match map.remove("config") {
                Some(Value::Object(config)) => config,
                _ => Object::new(),
            };
            extend(&mut config, "environments", environments);
            map.insert("config", Value::Object(config));
        }
    }
    Ok(Assembled {
        doc,
        unreadable,
        foreign,
    })
}

fn extend(map: &mut Object, key: &str, more: Vec<Value>) {
    let mut list = match map.remove(key) {
        Some(Value::Array(list)) => list,
        _ => Vec::new(),
    };
    list.extend(more);
    map.insert(key, Value::Array(list));
}

/// `value` with a name, if it has none.
fn named(mut value: Value, name: &str) -> Value {
    if let Some(map) = value.as_object_mut() {
        if !map.get("name").is_some_and(Value::is_truthy) {
            map.insert("name", Value::from(name));
        }
    }
    value
}

fn with_info_name(value: Value, name: &str) -> Object {
    let mut map = match value {
        Value::Object(map) => map,
        _ => Object::new(),
    };
    let info = match map.remove("info") {
        Some(info @ Value::Object(_)) => info,
        _ => Value::Object(Object::new()),
    };
    map.insert("info", named(info, name));
    map
}

fn into_items(dir: Dir) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::with_capacity(dir.folders.len() + dir.requests.len());
    for (name, mut folder) in dir.folders {
        let settings = folder.settings.take().unwrap_or(Value::Null);
        let mut map = with_info_name(settings, &name);
        map.insert("items", Value::Array(into_items(folder)));
        items.push(Value::Object(map));
    }
    for (name, request) in dir.requests {
        items.push(Value::Object(with_info_name(request, &name)));
    }
    items
}
