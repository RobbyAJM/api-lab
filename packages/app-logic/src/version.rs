//! Whether the desktop app and the server it is connected to work together.
//!
//! The app updates itself while servers are upgraded by hand, so different versions are normal.
//! The results are warnings for the user, never a reason to refuse: a server built from source
//! between two releases is newer than the version it reports.

use semver::{BuildMetadata, Prerelease, Version};
use serde::Serialize;

/// The side that has to be updated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Outdated {
    Server,
    App,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mismatch {
    pub outdated: Outdated,
    pub message: String,
}

/// A version as `major.minor.patch`, or `None` when it says nothing about the build.
///
/// `0.1.0` is what servers up to 0.1.298 reported when they were built without git tags, and
/// `0.0.0` is the app's own fallback. No release with a version endpoint had either number.
fn parse(raw: &str) -> Option<Version> {
    let raw = raw.trim();
    let mut version = Version::parse(raw.strip_prefix(['v', 'V']).unwrap_or(raw)).ok()?;
    // `0.1.298-5-gabc123` was built after 0.1.298, but SemVer would sort it before.
    version.pre = Prerelease::EMPTY;
    version.build = BuildMetadata::EMPTY;
    let placeholder = version == Version::new(0, 1, 0) || version == Version::new(0, 0, 0);
    (!placeholder).then_some(version)
}

/// How the app and its server do not match, or `None` when they do or a version is unknown.
/// `min_server` is the oldest server this app works with.
#[must_use]
pub fn server_mismatch(app: &str, server: &str, min_server: &str) -> Option<Mismatch> {
    let (app, server, min_server) = (parse(app)?, parse(server)?, parse(min_server)?);
    if server < min_server {
        return Some(Mismatch {
            outdated: Outdated::Server,
            message: format!(
                "This server ({server}) may be too old for API Lab {app}. \
                 Upgrade it to {min_server} or later."
            ),
        });
    }
    (server.major > app.major).then(|| Mismatch {
        outdated: Outdated::App,
        message: format!("This server ({server}) is newer than your app ({app}). Update API Lab."),
    })
}

/// What to do before installing `update`, or `None` when the connected server is new enough or a
/// version is unknown. `min_server` is the oldest server the update works with.
#[must_use]
pub fn update_warning(update: &str, min_server: &str, server: &str) -> Option<String> {
    let (update, min_server, server) = (parse(update)?, parse(min_server)?, parse(server)?);
    (server < min_server).then(|| {
        format!(
            "Version {update} needs server {min_server} or later. Yours is {server}. \
             Upgrade the server first."
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outdated(app: &str, server: &str, min_server: &str) -> Option<Outdated> {
        server_mismatch(app, server, min_server).map(|m| m.outdated)
    }

    #[test]
    fn matching_versions_say_nothing() {
        for server in ["0.1.298", "1.0.0", "1.4.2", "v1.0.0", " 1.0.0\n"] {
            assert_eq!(outdated("1.0.0", server, "0.1.298"), None, "{server}");
        }
        assert_eq!(outdated("0.1.298", "0.1.298", "0.1.298"), None);
        // An older major is fine as long as the app still supports it.
        assert_eq!(outdated("3.0.0", "2.5.0", "2.0.0"), None);
    }

    #[test]
    fn a_server_below_the_minimum_is_too_old() {
        assert_eq!(
            server_mismatch("1.0.0", "0.1.283", "0.1.298"),
            Some(Mismatch {
                outdated: Outdated::Server,
                message: "This server (0.1.283) may be too old for API Lab 1.0.0. \
                          Upgrade it to 0.1.298 or later."
                    .to_owned(),
            })
        );
        // Numbers, not text: 0.1.99 is older than 0.1.298.
        assert_eq!(
            outdated("1.0.0", "0.1.99", "0.1.298"),
            Some(Outdated::Server)
        );
    }

    #[test]
    fn a_server_of_a_higher_major_needs_a_newer_app() {
        assert_eq!(
            server_mismatch("1.9.0", "2.0.0", "0.1.298"),
            Some(Mismatch {
                outdated: Outdated::App,
                message: "This server (2.0.0) is newer than your app (1.9.0). Update API Lab."
                    .to_owned(),
            })
        );
        assert_eq!(outdated("1.0.0", "1.9.9", "0.1.298"), None);
    }

    #[test]
    fn unknown_versions_say_nothing() {
        for unknown in ["", "unknown", "1.0", "0.1.0", "0.0.0", "v"] {
            assert_eq!(
                outdated("1.0.0", unknown, "0.1.298"),
                None,
                "server {unknown}"
            );
            assert_eq!(outdated(unknown, "2.0.0", "0.1.298"), None, "app {unknown}");
            assert_eq!(
                outdated("1.0.0", "0.1.283", unknown),
                None,
                "minimum {unknown}"
            );
            assert_eq!(update_warning("2.0.0", unknown, "1.4.2"), None);
            assert_eq!(update_warning("2.0.0", "2.0.0", unknown), None);
        }
    }

    #[test]
    fn a_build_after_a_release_counts_as_that_release() {
        assert_eq!(outdated("1.0.0", "0.1.298-5-gabc123", "0.1.298"), None);
        assert_eq!(outdated("1.0.0", "0.1.298+abc123", "0.1.298"), None);
        assert_eq!(
            outdated("1.0.0", "0.1.283-5-gabc123", "0.1.298"),
            Some(Outdated::Server)
        );
    }

    #[test]
    fn an_update_says_when_the_server_goes_first() {
        assert_eq!(
            update_warning("2.0.0", "2.0.0", "1.4.2").as_deref(),
            Some(
                "Version 2.0.0 needs server 2.0.0 or later. Yours is 1.4.2. \
                 Upgrade the server first."
            )
        );
        assert_eq!(update_warning("1.5.0", "0.1.298", "1.4.2"), None);
        assert_eq!(update_warning("2.0.0", "2.0.0", "2.0.0"), None);
    }
}
