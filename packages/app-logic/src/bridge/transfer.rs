//! Import and export of collections.

use serde::Serialize;

use super::{input, ok, respond};
use crate::transfer::model::{Bundle, Warning};
use crate::transfer::prepare::{self, About, Choice, Outline};
use crate::transfer::report::{self, Line};
use crate::transfer::{read_files, FileSummary, SourceFile};

#[derive(Serialize)]
struct Read {
    files: Vec<FileSummary>,
    outline: Outline,
    warnings: Vec<Warning>,
    /// Given back to [`transfer_prepare`] as it is.
    bundle: Bundle,
}

/// `files_json`: `[{ name, text }]`.
#[must_use]
pub fn transfer_read(files_json: &str) -> String {
    respond(input::<Vec<SourceFile>>(files_json, "files").map(|files| {
        let import = read_files(&files);
        Read {
            outline: prepare::outline(&import.bundle),
            files: import.files,
            warnings: import.warnings,
            bundle: import.bundle,
        }
    }))
}

/// The body of the import request, and where the item of each warning ends up.
#[must_use]
pub fn transfer_prepare(bundle_json: &str, choice_json: &str, warnings_json: &str) -> String {
    respond((|| {
        let bundle: Bundle = input(bundle_json, "import")?;
        let choice: Choice = input(choice_json, "choice")?;
        let warnings: Vec<About> = input(warnings_json, "warnings")?;
        Ok(prepare::prepare(&bundle, &choice, &warnings))
    })())
}

/// The warnings as Markdown, for the clipboard.
#[must_use]
pub fn transfer_report(title: &str, warnings_json: &str) -> String {
    match input::<Vec<Line>>(warnings_json, "warnings") {
        Ok(lines) => ok(&report::markdown(title, &lines)),
        Err(error) => super::err(&error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::json::{self, Value};

    fn value(response: &str) -> Value {
        let response = json::parse(response).unwrap();
        assert_eq!(response.get("ok"), Some(&Value::Bool(true)), "{response:?}");
        response.get("value").unwrap().clone()
    }

    #[test]
    fn what_is_read_can_be_prepared_and_reported() {
        let files = r#"[{"name":"a.json","text":"{\"info\":{\"name\":\"C\"},\"item\":[{\"name\":\"R\",\"request\":{\"url\":\"https://x.test\",\"auth\":{\"type\":\"hawk\"}}}]}"}]"#;
        let read = value(&transfer_read(files));
        let part = |key: &str| json::stringify(read.get(key).unwrap());
        let prepared = value(&transfer_prepare(
            &part("bundle"),
            r#"{"collections":[{"index":0}],"environments":[]}"#,
            &part("warnings"),
        ));
        assert_eq!(
            json::stringify(prepared.get("places").unwrap()),
            r#"[{"collection":0,"endpoint":0}]"#
        );
        let report = value(&transfer_report("Import", &part("warnings")));
        assert!(report.as_str().unwrap().contains("- C / R: "));
    }

    #[test]
    fn wrong_input_is_an_error() {
        assert!(transfer_read("{}").contains(r#""ok":false"#));
        assert!(transfer_prepare("[]", "{}", "[]").contains(r#""ok":false"#));
        assert!(transfer_report("", "1").contains(r#""ok":false"#));
    }
}
