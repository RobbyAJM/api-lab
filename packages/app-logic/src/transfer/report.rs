//! The warning list as text.

use std::fmt::Write;

use serde::Deserialize;

use super::model::Severity;

/// The part of a [`super::model::Warning`] that is shown.
#[derive(Debug, Clone, Deserialize)]
pub struct Line {
    pub severity: Severity,
    pub path: Vec<String>,
    pub detail: String,
}

/// Markdown with a section per severity, the most important first.
#[must_use]
pub fn markdown(title: &str, lines: &[Line]) -> String {
    let mut out = format!("# {title}\n");
    for (severity, heading) in [
        (Severity::Lost, "Lost"),
        (Severity::Manual, "Needs attention"),
        (Severity::Info, "Info"),
    ] {
        let of_kind: Vec<&Line> = lines.iter().filter(|l| l.severity == severity).collect();
        if of_kind.is_empty() {
            continue;
        }
        let _ = write!(out, "\n## {heading} ({})\n\n", of_kind.len());
        for line in of_kind {
            let _ = writeln!(out, "- {}: {}", line.path.join(" / "), line.detail);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_by_severity() {
        let line = |severity, name: &str| Line {
            severity,
            path: vec!["C".into(), name.into()],
            detail: "d".into(),
        };
        assert_eq!(
            markdown(
                "Import",
                &[
                    line(Severity::Info, "a"),
                    line(Severity::Lost, "b"),
                    line(Severity::Info, "c")
                ]
            ),
            "# Import\n\n## Lost (1)\n\n- C / b: d\n\n## Info (2)\n\n- C / a: d\n- C / c: d\n"
        );
        assert_eq!(markdown("Import", &[]), "# Import\n");
    }
}
