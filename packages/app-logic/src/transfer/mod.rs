//! Brings collections and environments of other tools into API Lab, and writes them to files.
//!
//! [`read_files`] turns files into one [`Bundle`] plus a list of [`Warning`]s. Nothing is
//! dropped without a warning.

mod api_lab;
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
mod export_tests;
#[cfg(test)]
mod insomnia_tests;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

use crate::js::json::Value;
use detect::Format;
use model::{Bundle, Place, Report, Warning};

/// A file the user picked.
#[derive(Debug, Clone, Deserialize)]
pub struct SourceFile {
    pub name: String,
    pub text: String,
}

/// What a file turned out to be.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileSummary {
    pub name: String,
    /// e.g. `Postman v2.1`; `None` when the file cannot be read.
    pub format: Option<&'static str>,
    pub requests: usize,
    pub variables: usize,
    pub error: Option<String>,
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
    for file in files {
        let warnings = report.warnings.len();
        let mut summary = FileSummary {
            name: file.name.clone(),
            format: None,
            requests: 0,
            variables: 0,
            error: None,
        };
        if let Err(error) = read_file(
            &file.text,
            &mut bundle,
            &mut loose,
            &mut report,
            &mut summary,
        ) {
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

fn read_file(
    text: &str,
    bundle: &mut Bundle,
    loose: &mut variables::Loose,
    report: &mut Report,
    summary: &mut FileSummary,
) -> Result<(), String> {
    let (format, doc) = detect::detect(text)?;
    summary.format = Some(format.label());
    report.path.clear();
    report.place = Place::default();
    match format {
        Format::ApiLab => {
            let read = api_lab::read(&doc, report)?;
            let first = (bundle.collections.len(), bundle.environments.len());
            api_lab::report_blanks(&read, first, report);
            summary.requests = read.collections.iter().map(|c| c.endpoints.len()).sum();
            summary.variables = read.environments.iter().map(|e| e.variables.len()).sum();
            bundle.collections.extend(read.collections);
            bundle.environments.extend(read.environments);
        }
        Format::Insomnia5 | Format::Insomnia4 => {
            let mut to = insomnia::Target {
                bundle,
                loose,
                report,
            };
            let counts = read_insomnia(format, &doc, &mut to)?;
            summary.requests = counts.requests;
            summary.variables = counts.variables;
        }
        Format::PostmanCollection21 | Format::PostmanCollection20 => {
            let index = bundle.collections.len();
            report.place.collection = Some(index);
            let (collection, variables) = postman::read_collection(&doc, report)?;
            summary.requests = collection.endpoints.len();
            summary.variables = variables.len();
            bundle.collections.push(collection);
            loose.collections.push((index, variables));
        }
        Format::PostmanEnvironment => {
            report.place.environment = Some(bundle.environments.len());
            let environment = postman::read_environment(&doc, report);
            summary.variables = environment.variables.len();
            bundle.environments.push(environment);
        }
        Format::PostmanGlobals => {
            let globals = postman::read_environment(&doc, report).variables;
            summary.variables = globals.len();
            loose.globals.extend(globals);
        }
    }
    Ok(())
}

fn read_insomnia(
    format: Format,
    doc: &Value,
    to: &mut insomnia::Target<'_>,
) -> Result<insomnia::Counts, String> {
    if format == Format::Insomnia5 {
        let kind = doc.get("type").and_then(Value::as_str).unwrap_or_default();
        return Ok(if insomnia::check_type(kind)? {
            insomnia::read_environments(doc, to)
        } else {
            insomnia::read_collection(doc, to)
        });
    }
    let (docs, unreachable) = insomnia_v4::to_v5(doc);
    let mut total = insomnia::Counts::default();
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
