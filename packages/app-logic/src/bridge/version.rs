//! Whether the app and its server match.

use super::ok;
use crate::version;

/// `{ outdated: "server" | "app", message }`, or `null` when there is nothing to say.
#[must_use]
pub fn version_server_mismatch(app: &str, server: &str, min_server: &str) -> String {
    ok(&version::server_mismatch(app, server, min_server))
}

/// The warning to show with an available update, or `null`.
#[must_use]
pub fn version_update_warning(update: &str, min_server: &str, server: &str) -> String {
    ok(&version::update_warning(update, min_server, server))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_as_the_ui_reads_them() {
        assert_eq!(
            version_server_mismatch("1.0.0", "2.0.0", "0.1.298"),
            r#"{"ok":true,"value":{"outdated":"app","message":"This server (2.0.0) is newer than your app (1.0.0). Update API Lab."}}"#
        );
        assert_eq!(
            version_server_mismatch("1.0.0", "1.0.0", "0.1.298"),
            r#"{"ok":true,"value":null}"#
        );
        assert_eq!(
            version_update_warning("1.1.0", "0.1.298", "1.0.0"),
            r#"{"ok":true,"value":null}"#
        );
    }
}
