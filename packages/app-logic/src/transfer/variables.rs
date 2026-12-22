//! Where imported collection variables go, and which variables the requests will miss.

use std::collections::BTreeSet;

use template::builtin::is_builtin;

use super::model::{clean_name, Bundle, Collection, Environment, Place, Report, Variable};
use crate::js::json::Value;

/// Variables that do not belong to an environment in the tool they come from.
#[derive(Debug, Default)]
pub struct Loose {
    /// Position of the collection in the bundle, and its variables.
    pub collections: Vec<(usize, Vec<Variable>)>,
    pub globals: Vec<Variable>,
}

/// Adds collection variables and globals to every environment that does not define them, as
/// an environment wins over a collection and a collection over globals. Without an
/// environment, each collection gets one of its own.
///
/// They cannot stay in an environment of their own next to others: only one is active.
pub fn merge(bundle: &mut Bundle, loose: Loose, report: &mut Report) {
    let Loose {
        collections,
        globals,
    } = loose;
    if bundle.environments.is_empty() {
        for (index, variables) in collections {
            if variables.is_empty() {
                continue;
            }
            let name = bundle.collections[index].name.clone();
            at_collection(report, index, &name);
            let mut variables = variables;
            add_missing(&mut variables, &globals);
            let env_name = clean_name(&format!("{name} variables"), "Variables", report);
            report.info(
                "variables_environment",
                format!("Its variables are in the new environment \"{env_name}\". Select it before sending."),
            );
            bundle.environments.push(Environment {
                name: env_name,
                variables,
            });
        }
        if bundle.environments.is_empty() && !globals.is_empty() {
            bundle.environments.push(Environment {
                name: "Globals".to_owned(),
                variables: globals,
            });
        }
        return;
    }

    let own: Vec<BTreeSet<String>> = bundle
        .environments
        .iter()
        .map(|e| e.variables.iter().map(|v| v.key.clone()).collect())
        .collect();
    for (index, variables) in &collections {
        if variables.is_empty() {
            continue;
        }
        let name = bundle.collections[*index].name.clone();
        at_collection(report, *index, &name);
        let mut conflicts: BTreeSet<&str> = BTreeSet::new();
        for (environment, own) in bundle.environments.iter_mut().zip(&own) {
            for variable in variables {
                match environment.variables.iter().find(|v| v.key == variable.key) {
                    None => environment.variables.push(variable.clone()),
                    Some(existing) => {
                        if !own.contains(&variable.key) && existing.value != variable.value {
                            conflicts.insert(&variable.key);
                        }
                    }
                }
            }
        }
        report.info(
            "variables_environment",
            format!(
                "Its {} variables were added to the imported environments that did not define them.",
                variables.len()
            ),
        );
        if !conflicts.is_empty() {
            report.manual(
                "collection_variable_conflict",
                format!(
                    "Another imported collection has a different value for {}. The environments keep the first one.",
                    listed(conflicts)
                ),
            );
        }
    }
    for environment in &mut bundle.environments {
        add_missing(&mut environment.variables, &globals);
    }
}

fn add_missing(variables: &mut Vec<Variable>, more: &[Variable]) {
    for variable in more {
        if !variables.iter().any(|v| v.key == variable.key) {
            variables.push(variable.clone());
        }
    }
}

fn at_collection(report: &mut Report, index: usize, name: &str) {
    report.path = vec![name.to_owned()];
    report.place = Place {
        collection: Some(index),
        ..Place::default()
    };
}

/// `a, b, c and 4 more`.
fn listed<'a>(names: impl IntoIterator<Item = &'a str>) -> String {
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

/// Warns about templates that will not resolve: built-ins API Lab does not have, names it
/// cannot write, and variables no imported environment defines. A request with an undefined
/// variable is not sent, where Postman sends the text as it is.
pub fn check(bundle: &Bundle, report: &mut Report) {
    for (index, environment) in bundle.environments.iter().enumerate() {
        report.path = vec![environment.name.clone()];
        report.place = Place {
            environment: Some(index),
            ..Place::default()
        };
        let odd: Vec<&str> = environment
            .variables
            .iter()
            .map(|v| v.key.as_str())
            .filter(|key| !template::is_valid_name(key))
            .collect();
        if !odd.is_empty() {
            report.manual(
                "variable_name",
                format!(
                    "Rename {}: a name can have letters, digits, _, . and -. Until then its {{{{…}}}} is sent as text.",
                    listed(odd)
                ),
            );
        }
    }

    let defined: BTreeSet<String> = bundle
        .environments
        .iter()
        .flat_map(|e| &e.variables)
        .map(|v| v.key.to_lowercase())
        .collect();
    for (index, collection) in bundle.collections.iter().enumerate() {
        check_collection(index, collection, &defined, bundle, report);
    }
}

fn check_collection(
    index: usize,
    collection: &Collection,
    defined: &BTreeSet<String>,
    bundle: &Bundle,
    report: &mut Report,
) {
    let mut used: BTreeSet<String> = BTreeSet::new();
    let mut scripts = String::new();
    let mut unknown: BTreeSet<String> = BTreeSet::new();

    at_collection(report, index, &collection.name);
    let mut settings = vec![&collection.settings];
    settings.extend(collection.folders.iter().map(|f| &f.settings));
    for settings in settings {
        for (key, value) in settings.iter() {
            match key.as_str() {
                "description" => {}
                "scripts" => each_text(value, &mut |t| add_script(&mut scripts, t)),
                _ => each_text(value, &mut |t| collect(t, &mut used, &mut unknown)),
            }
        }
    }
    warn_unknown(&unknown, report);

    for (at, endpoint) in collection.endpoints.iter().enumerate() {
        unknown.clear();
        for (key, value) in endpoint.config.iter() {
            if key.ends_with("_script") {
                each_text(value, &mut |t| add_script(&mut scripts, t));
            // The maps repeat the lists.
            } else if !matches!(
                key.as_str(),
                "description" | "headers" | "header_descriptions"
            ) {
                each_text(value, &mut |t| collect(t, &mut used, &mut unknown));
            }
        }
        if !unknown.is_empty() {
            report.path = endpoint_path(collection, at);
            report.place = Place {
                collection: Some(index),
                folder: endpoint.folder,
                endpoint: Some(at),
                environment: None,
            };
            warn_unknown(&unknown, report);
        }
    }

    // Values that lead to other variables.
    for variable in bundle.environments.iter().flat_map(|e| &e.variables) {
        if used.contains(&variable.key) {
            if let Some(value) = &variable.value {
                collect(value, &mut used, &mut unknown);
            }
        }
    }
    let missing: Vec<&str> = used
        .iter()
        .filter(|name| !defined.contains(&name.to_lowercase()))
        // A script may set it before it is needed.
        .filter(|name| {
            !["\"", "'", "`"]
                .iter()
                .any(|q| scripts.contains(&format!("{q}{name}{q}")))
        })
        .map(String::as_str)
        .collect();
    if !missing.is_empty() {
        at_collection(report, index, &collection.name);
        report.manual(
            "variables_undefined",
            format!(
                "Not defined in the imported files: {}. Define them in your environment: API Lab does not send a request with an undefined variable.",
                listed(missing)
            ),
        );
    }
}

fn add_script(scripts: &mut String, code: &str) {
    scripts.push_str(code);
    scripts.push('\n');
}

fn warn_unknown(unknown: &BTreeSet<String>, report: &mut Report) {
    if !unknown.is_empty() {
        report.manual(
            "builtin_unknown",
            format!(
                "Replace {}: API Lab has no such built-in variable, and a request that uses one is not sent.",
                listed(unknown.iter().map(String::as_str))
            ),
        );
    }
}

fn collect(text: &str, used: &mut BTreeSet<String>, unknown: &mut BTreeSet<String>) {
    for token in template::tokens(text) {
        if !token.name.starts_with('$') {
            used.insert(token.name.to_owned());
        } else if !is_builtin(token.name) {
            unknown.insert(format!("{{{{{}}}}}", token.name));
        }
    }
}

fn each_text(value: &Value, visit: &mut impl FnMut(&str)) {
    match value {
        Value::String(text) => visit(text),
        Value::Array(items) => items.iter().for_each(|v| each_text(v, visit)),
        Value::Object(map) => map.iter().for_each(|(_, v)| each_text(v, visit)),
        _ => {}
    }
}

/// Collection, folder and request names down to an endpoint.
#[must_use]
pub fn endpoint_path(collection: &Collection, endpoint: usize) -> Vec<String> {
    let endpoint = &collection.endpoints[endpoint];
    let mut path = vec![endpoint.name.clone()];
    let mut folder = endpoint.folder;
    while let Some(found) = folder.and_then(|key| collection.folders.iter().find(|f| f.key == key))
    {
        if path.len() > collection.folders.len() {
            break;
        }
        path.push(found.name.clone());
        folder = found.parent;
    }
    path.push(collection.name.clone());
    path.reverse();
    path
}
