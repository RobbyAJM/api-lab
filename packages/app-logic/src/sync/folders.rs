//! Collection folders as the sync planners see them.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_folder_id: Option<String>,
}

/// The folder and every folder below it.
#[must_use]
pub fn descendant_folder_ids(folders: &[Folder], target: &str) -> HashSet<String> {
    descendant_folder_ids_in_order(folders, target)
        .into_iter()
        .collect()
}

/// The folder and every folder below it, in the order they were reached (the target first).
#[must_use]
pub fn descendant_folder_ids_in_order(folders: &[Folder], target: &str) -> Vec<String> {
    let mut order = vec![target.to_owned()];
    let mut seen = HashSet::from([target.to_owned()]);
    let mut added = true;
    while added {
        added = false;
        for folder in folders {
            let parent_inside = folder
                .parent_folder_id
                .as_ref()
                .is_some_and(|p| !p.is_empty() && seen.contains(p));
            if parent_inside && seen.insert(folder.id.clone()) {
                order.push(folder.id.clone());
                added = true;
            }
        }
    }
    order
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(id: &str, parent: Option<&str>) -> Folder {
        Folder {
            id: id.into(),
            name: id.into(),
            parent_folder_id: parent.map(Into::into),
        }
    }

    #[test]
    fn collects_nested_folders_in_any_order() {
        let folders = [
            folder("c", Some("b")),
            folder("b", Some("a")),
            folder("a", None),
            folder("x", None),
        ];
        let ids = descendant_folder_ids(&folders, "a");
        assert_eq!(ids, HashSet::from(["a".to_owned(), "b".into(), "c".into()]));
        assert_eq!(
            descendant_folder_ids(&folders, "missing"),
            HashSet::from(["missing".to_owned()])
        );
        assert_eq!(
            descendant_folder_ids_in_order(&folders, "a"),
            ["a", "b", "c"]
        );
    }
}
