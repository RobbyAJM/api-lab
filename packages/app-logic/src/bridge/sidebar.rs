//! The sidebar tree: breadcrumb reveal, inline rename, duplicate naming and placement, and
//! the breadcrumb menu. Folders arrive as `{ id, parent_folder_id, reflection, swagger }`.

use super::{input, ok, respond};
use crate::sidebar::{self, Folder, Segment, Sortable};

fn folders(json: &str) -> Result<Vec<Folder>, String> {
    input::<Vec<Folder>>(json, "folders")
}

#[must_use]
pub fn sidebar_folder_id_path(folders_json: &str, folder_id: Option<String>) -> String {
    respond(folders(folders_json).map(|f| sidebar::folder_id_path(&f, folder_id.as_deref())))
}

#[must_use]
pub fn sidebar_reveal_plan(
    collection_id: &str,
    folders_json: &str,
    folder_id: Option<String>,
) -> String {
    respond(
        folders(folders_json)
            .map(|f| sidebar::plan_reveal(collection_id, &f, folder_id.as_deref())),
    )
}

#[must_use]
pub fn sidebar_validate_rename(value: &str, current_name: &str) -> String {
    ok(&sidebar::validate_rename(value, current_name))
}

/// `sibling_names_json`: `["name", ...]`; `now`: `Date.now()`.
#[must_use]
pub fn sidebar_duplicate_name(name: &str, sibling_names_json: &str, now: f64) -> String {
    respond(
        input::<Vec<String>>(sibling_names_json, "sibling names")
            .map(|names| sidebar::duplicate_name(name, &names, now)),
    )
}

/// `siblings_json`: `[{ id, name, sort_order }, ...]`.
#[must_use]
pub fn sidebar_duplicate_placement(
    siblings_json: &str,
    original_id: &str,
    copy_name: &str,
) -> String {
    respond(
        input::<Vec<Sortable>>(siblings_json, "siblings")
            .map(|s| sidebar::plan_duplicate_placement(&s, original_id, copy_name)),
    )
}

/// `segment_json`: `{ kind: "collection" }` or `{ kind: "folder", folderId }`.
#[must_use]
pub fn sidebar_breadcrumb_menu(
    segment_json: &str,
    folders_json: &str,
    endpoint_folder_id: Option<String>,
) -> String {
    respond((|| {
        let segment = input::<Segment>(segment_json, "breadcrumb segment")?;
        Ok(sidebar::breadcrumb_menu(
            &segment,
            &folders(folders_json)?,
            endpoint_folder_id.as_deref(),
        ))
    })())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(json: &str) -> serde_json::Value {
        serde_json::from_str(json).unwrap_or_default()
    }

    const FOLDERS: &str = r#"[{"id":"r","parent_folder_id":null,"reflection":false,"swagger":true},{"id":"c","parent_folder_id":"r"}]"#;

    #[test]
    fn decodes_folders_and_segments() {
        assert_eq!(
            parsed(&sidebar_folder_id_path(FOLDERS, Some("c".to_owned())))["value"],
            serde_json::json!(["r", "c"])
        );
        assert_eq!(
            parsed(&sidebar_reveal_plan("col", FOLDERS, Some("c".to_owned())))["value"],
            serde_json::json!({"expandKeys": ["collection:col", "folder:r", "folder:c"], "selectKey": "folder:c"})
        );
        assert_eq!(parsed(&sidebar_reveal_plan("col", "{", None))["ok"], false);
        assert_eq!(
            parsed(&sidebar_validate_rename(" a ", "a"))["value"],
            serde_json::json!({"ok": true, "name": "a", "changed": false})
        );
        assert_eq!(
            parsed(&sidebar_duplicate_name("a", r#"["a (copy)"]"#, 0.0))["value"],
            "a (copy 2)"
        );
        let placement = parsed(&sidebar_duplicate_placement(
            r#"[{"id":"x","name":"X","sort_order":3}]"#,
            "x",
            "X (copy)",
        ));
        assert_eq!(
            placement["value"],
            serde_json::json!({"sortOrder": 3.0, "siblingUpdates": []})
        );
        let menu = parsed(&sidebar_breadcrumb_menu(
            r#"{"kind":"collection","collectionId":"col"}"#,
            FOLDERS,
            Some("c".to_owned()),
        ));
        assert_eq!(
            menu["value"][0],
            serde_json::json!({"id": "sync-swagger", "label": "Sync Swagger", "action": {"type": "sync-swagger", "folderId": "r"}})
        );
        let folder_menu = parsed(&sidebar_breadcrumb_menu(
            r#"{"kind":"folder","collectionId":"col","folderId":"c"}"#,
            FOLDERS,
            None,
        ));
        assert_eq!(
            folder_menu["value"][0]["action"],
            serde_json::json!({"type": "folder-settings", "variant": "folder", "folderId": "c"})
        );
        assert_eq!(
            parsed(&sidebar_breadcrumb_menu(
                r#"{"kind":"workflow"}"#,
                FOLDERS,
                None
            ))["ok"],
            false
        );
    }
}
