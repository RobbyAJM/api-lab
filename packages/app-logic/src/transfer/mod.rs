//! Brings collections and environments of other tools into API Lab, and writes them to files.
//!
//! [`read_files`] turns files into one [`Bundle`] plus a list of [`Warning`]s. Nothing is
//! dropped without a warning.

mod api_lab;
mod bruno;
pub mod bruno_files;
mod bruno_script;
pub mod detect;
pub mod export;
mod hints;
mod insomnia;
mod insomnia_text;
mod insomnia_v4;
pub mod model;
mod postman;
mod postman_write;
pub mod prepare;
mod reader;
pub mod report;
pub mod request;
pub mod saved;
pub mod scripts;
pub mod secrets;
mod variables;
mod yaml;

#[cfg(test)]
mod bruno_tests;
#[cfg(test)]
mod export_tests;
#[cfg(test)]
mod insomnia_tests;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

use crate::js::json::Value;
use bruno_files::Source;
use detect::Format;
use model::{listed, Bundle, Place, Report, Warning};
use reader::{items, Counts, Target};

/// A file the user picked.
#[derive(Debug, Clone, Deserialize)]
pub struct SourceFile {
    pub name: String,
    pub text: String,
}

/// What a file, or the files of a collection, turned out to be.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileSummary {
    pub name: String,
    /// e.g. `Postman v2.1`; `None` when the file cannot be read.
    pub format: Option<&'static str>,
    pub requests: usize,
    pub variables: usize,
    pub error: Option<String>,
    /// Positions of its files among those that were read.
    pub sources: Vec<usize>,
}

impl FileSummary {
    fn count(&mut self, counts: Counts) {
        self.requests = counts.requests;
        self.variables = counts.variables;
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Import {
    pub files: Vec<FileSummary>,
    pub bundle: Bundle,
    pub warnings: Vec<Warning>,
}

/// Reads every file into one bundle. A file that cannot be read has its error in
/// [`FileSummary::error`] and does not stop the others.
#[must_use]
pub fn read_files(files: &[SourceFile]) -> Import {
    let mut bundle = Bundle::default();
    let mut loose = variables::Loose::default();
    let mut report = Report::default();
    let mut summaries = Vec::with_capacity(files.len());
    for source in bruno_files::group(files) {
        let warnings = report.warnings.len();
        let mut summary = FileSummary {
            name: String::new(),
            format: None,
            requests: 0,
            variables: 0,
            error: None,
            sources: source.files(),
        };
        let mut to = Target {
            bundle: &mut bundle,
            loose: &mut loose,
            report: &mut report,
        };
        let read = match source {
            Source::File(at) => {
                summary.name.clone_from(&files[at].name);
                read_file(&files[at].text, &mut to, &mut summary)
            }
            Source::Folder { name, main, others } => {
                summary.name = name;
                read_folder(files, main, &others, &mut to, &mut summary)
            }
        };
        if let Err(error) = read {
            report.warnings.truncate(warnings);
            summary.error = Some(error);
        }
        summaries.push(summary);
    }
    variables::merge(&mut bundle, loose, &mut report);
    variables::check(&bundle, &mut report);
    Import {
        files: summaries,
        bundle,
        warnings: report.warnings,
    }
}

fn read_file(text: &str, to: &mut Target<'_>, summary: &mut FileSummary) -> Result<(), String> {
    let (format, doc) = detect::detect(text)?;
    summary.format = Some(format.label());
    to.report.path.clear();
    to.report.place = Place::default();
    match format {
        Format::ApiLab => {
            let read = api_lab::read(&doc, to.report)?;
            let first = (to.bundle.collections.len(), to.bundle.environments.len());
            api_lab::report_blanks(&read, first, to.report);
            summary.requests = read.collections.iter().map(|c| c.endpoints.len()).sum();
            summary.variables = read.environments.iter().map(|e| e.variables.len()).sum();
            to.bundle.collections.extend(read.collections);
            to.bundle.environments.extend(read.environments);
        }
        Format::Insomnia5 | Format::Insomnia4 => {
            summary.count(read_insomnia(format, &doc, to)?);
        }
        Format::Bruno => {
            if items(doc.get("items")).is_empty() {
                return Err("This file has only the settings of a Bruno collection. Choose the folder of the collection instead.".to_owned());
            }
            summary.count(bruno::read_collection(&doc, to));
        }
        Format::BrunoEnvironment => {
            if doc.get("variables").and_then(Value::as_array).is_none() {
                return Err("The variables of this file are not a list.".to_owned());
            }
            summary.count(bruno::read_environment(&doc, to));
        }
        Format::PostmanCollection21 | Format::PostmanCollection20 => {
            let index = to.bundle.collections.len();
            to.report.place.collection = Some(index);
            let (collection, variables) = postman::read_collection(&doc, to.report)?;
            summary.requests = collection.endpoints.len();
            summary.variables = variables.len();
            to.bundle.collections.push(collection);
            to.loose.collections.push((index, variables));
        }
        Format::PostmanEnvironment => {
            to.report.place.environment = Some(to.bundle.environments.len());
            let environment = postman::read_environment(&doc, to.report);
            summary.variables = environment.variables.len();
            to.bundle.environments.push(environment);
        }
        Format::PostmanGlobals => {
            let globals = postman::read_environment(&doc, to.report).variables;
            summary.variables = globals.len();
            to.loose.globals.extend(globals);
        }
    }
    Ok(())
}

/// Reads a Bruno collection from the files of its folder.
fn read_folder(
    files: &[SourceFile],
    main: usize,
    others: &[usize],
    to: &mut Target<'_>,
    summary: &mut FileSummary,
) -> Result<(), String> {
    summary.format = Some(Format::Bruno.label());
    let read = bruno_files::assemble(files, main, others)?;
    if others.is_empty() && items(read.doc.get("items")).is_empty() {
        return Err("Only the settings of this Bruno collection were found. Choose the folder of the collection instead.".to_owned());
    }
    to.report.path.clear();
    to.report.place = Place::default();
    let index = to.bundle.collections.len();
    summary.count(bruno::read_collection(&read.doc, to));

    to.report.place = Place {
        collection: Some(index),
        ..Place::default()
    };
    let name = to.bundle.collections[index].name.clone();
    for (file, error) in read.unreadable {
        to.report.path = vec![name.clone(), file];
        to.report.lost("file_unreadable", error);
    }
    if !read.foreign.is_empty() {
        to.report.path = vec![name];
        to.report.info(
            "file_foreign",
            format!(
                "These files are not part of the collection and were not read: {}.",
                listed(read.foreign.iter().map(String::as_str))
            ),
        );
    }
    Ok(())
}

fn read_insomnia(format: Format, doc: &Value, to: &mut Target<'_>) -> Result<Counts, String> {
    if format == Format::Insomnia5 {
        let kind = doc.get("type").and_then(Value::as_str).unwrap_or_default();
        return Ok(if insomnia::check_type(kind)? {
            insomnia::read_environments(doc, to)
        } else {
            insomnia::read_collection(doc, to)
        });
    }
    let (docs, unreachable) = insomnia_v4::to_v5(doc);
    let mut total = Counts::default();
    for doc in &docs {
        let counts = insomnia::read_collection(doc, to);
        total.requests += counts.requests;
        total.variables += counts.variables;
    }
    if unreachable > 0 {
        to.report.lost(
            "item_unreadable",
            format!("{unreachable} entries are in no reachable folder and were left out."),
        );
    }
    Ok(total)
}
