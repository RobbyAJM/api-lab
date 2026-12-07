//! Guards the `migrations/` directory against duplicate version prefixes.
//!
//! sqlx keys `_sqlx_migrations` by the numeric prefix alone, so two files sharing a
//! version (e.g. `20261207030000_a.sql` and `20261207030000_b.sql`) make one of them
//! look "already applied" on any database that ran the other first. That silently
//! skips the schema change and later breaks compile-time `sqlx::query!` checks and
//! `sqlx::migrate!().run()` (checksum mismatch).

use std::collections::BTreeMap;
use std::path::Path;

fn migration_versions(dir: &Path) -> BTreeMap<i64, Vec<String>> {
    let mut versions: BTreeMap<i64, Vec<String>> = BTreeMap::new();
    for entry in std::fs::read_dir(dir).expect("migrations directory is readable") {
        let name = entry
            .expect("migration entry is readable")
            .file_name()
            .to_string_lossy()
            .into_owned();
        let Some(stem) = name.strip_suffix(".sql") else {
            continue;
        };
        let Some((version, _description)) = stem.split_once('_') else {
            continue;
        };
        if let Ok(version) = version.parse::<i64>() {
            versions.entry(version).or_default().push(name);
        }
    }
    versions
}

#[test]
fn migration_versions_are_unique() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    let versions = migration_versions(&dir);
    assert!(!versions.is_empty(), "no migrations found in {}", dir.display());

    let duplicates: Vec<_> = versions
        .into_iter()
        .filter(|(_, files)| files.len() > 1)
        .collect();
    assert!(
        duplicates.is_empty(),
        "duplicate migration versions (sqlx tracks by version only): {duplicates:?}"
    );
}
