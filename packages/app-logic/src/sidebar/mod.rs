//! Sidebar tree logic: revealing a breadcrumb segment, validating an inline rename, naming and
//! placing a duplicated endpoint, and the breadcrumb's right-click menu.

#[cfg(test)]
mod tests;

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::js::collate::locale_compare;
use crate::js::is_space;
use crate::js::trim;

/// The fields of a folder the sidebar logic reads.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Default)]
#[serde(default)]
pub struct Folder {
    pub id: String,
    pub parent_folder_id: Option<String>,
    /// A gRPC Reflection folder (`isReflectionFolder`).
    pub reflection: bool,
    /// A Swagger folder (`isSwaggerFolder`).
    pub swagger: bool,
}

fn non_empty(id: Option<&str>) -> Option<&str> {
    id.filter(|id| !id.is_empty())
}

/// Folder ids from the root folder down to `folder_id`, inclusive. Stops at an unknown parent
/// or a cycle; with duplicate ids the last folder wins.
#[must_use]
pub fn folder_id_path(folders: &[Folder], folder_id: Option<&str>) -> Vec<String> {
    let Some(folder_id) = non_empty(folder_id) else {
        return Vec::new();
    };
    let by_id: HashMap<&str, &Folder> = folders.iter().map(|f| (f.id.as_str(), f)).collect();
    if !by_id.contains_key(folder_id) {
        return Vec::new();
    }
    let mut path = Vec::new();
    let mut visited = HashSet::new();
    let mut current = Some(folder_id);
    while let Some(id) = current {
        if !visited.insert(id) {
            break;
        }
        let Some(node) = by_id.get(id) else {
            break;
        };
        path.push(node.id.clone());
        current = non_empty(node.parent_folder_id.as_deref());
    }
    path.reverse();
    path
}

/// `<kind>:<id>`: collections and folders share one id space.
#[must_use]
pub fn item_key(kind: &str, id: &str) -> String {
    format!("{kind}:{id}")
}

/// What revealing a breadcrumb segment does in the sidebar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealPlan {
    /// The collection, the ancestor folders and the target folder, all to expand.
    pub expand_keys: Vec<String>,
    /// The item to select and scroll into view.
    pub select_key: String,
}

/// Expands every ancestor down to the clicked folder (inclusive) so its children show; with no
/// folder only the collection is expanded and selected.
#[must_use]
pub fn plan_reveal(collection_id: &str, folders: &[Folder], folder_id: Option<&str>) -> RevealPlan {
    let collection_key = item_key("collection", collection_id);
    let path = folder_id_path(folders, folder_id);
    let select_key = path
        .last()
        .map_or_else(|| collection_key.clone(), |id| item_key("folder", id));
    let mut expand_keys = vec![collection_key];
    expand_keys.extend(path.iter().map(|id| item_key("folder", id)));
    RevealPlan {
        expand_keys,
        select_key,
    }
}

/// Longest name a sidebar item may have, in UTF-16 units.
pub const MAX_NAME_LENGTH: usize = 200;

/// The outcome of an inline rename.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum RenameValidation {
    Valid {
        ok: bool,
        name: String,
        changed: bool,
    },
    Invalid {
        ok: bool,
        error: String,
    },
}

/// Empty and over-long names are refused; an unchanged name is valid but not `changed`.
#[must_use]
pub fn validate_rename(value: &str, current_name: &str) -> RenameValidation {
    let name = trim(value);
    if name.is_empty() {
        return RenameValidation::Invalid {
            ok: false,
            error: "Name cannot be empty".to_owned(),
        };
    }
    if name.encode_utf16().count() > MAX_NAME_LENGTH {
        return RenameValidation::Invalid {
            ok: false,
            error: format!("Name must be {MAX_NAME_LENGTH} characters or fewer"),
        };
    }
    RenameValidation::Valid {
        ok: true,
        name: name.to_owned(),
        changed: name != trim(current_name),
    }
}

/// `name` without a ` (copy)` / ` (copy N)` suffix (`/\s\(copy(?: \d+)?\)$/`).
fn strip_copy_suffix(name: &str) -> &str {
    let Some(inner) = name.strip_suffix(')') else {
        return name;
    };
    let without_digits = inner.trim_end_matches(|c: char| c.is_ascii_digit());
    let head = if without_digits.len() < inner.len() {
        match without_digits.strip_suffix(' ') {
            Some(head) => head,
            None => return name,
        }
    } else {
        inner
    };
    let Some(head) = head.strip_suffix("(copy") else {
        return name;
    };
    match head.chars().next_back() {
        Some(c) if is_space(c) => &head[..head.len() - c.len_utf8()],
        _ => name,
    }
}

/// A unique name for a duplicate among its siblings: `Login (copy)`, then `Login (copy 2)`, …
/// Duplicating a copy reuses its base name. `now` names the copy once 10 000 are taken.
#[must_use]
pub fn duplicate_name(name: &str, sibling_names: &[String], now: f64) -> String {
    let trimmed = match trim(name) {
        "" => "Untitled",
        t => t,
    };
    let base = match strip_copy_suffix(trimmed) {
        "" => trimmed,
        b => b,
    };
    let taken: HashSet<&str> = sibling_names.iter().map(|n| trim(n)).collect();
    let first = format!("{base} (copy)");
    if !taken.contains(first.as_str()) {
        return first;
    }
    for i in 2..10_000 {
        let candidate = format!("{base} (copy {i})");
        if !taken.contains(candidate.as_str()) {
            return candidate;
        }
    }
    format!("{base} (copy {})", crate::js::number::to_js_string(now))
}

/// An endpoint as the sidebar orders it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Sortable {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub sort_order: f64,
}

/// Sidebar order: `sort_order` ascending, then name.
#[must_use]
pub fn compare_endpoint_order(a: &Sortable, b: &Sortable) -> Ordering {
    if a.sort_order != b.sort_order {
        // `a.sort_order - b.sort_order`: a NaN difference counts as equal.
        return (a.sort_order - b.sort_order)
            .partial_cmp(&0.0)
            .unwrap_or(Ordering::Equal);
    }
    locale_compare(&a.name, &b.name)
}

/// A sibling whose `sort_order` changes.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SortUpdate {
    pub id: String,
    pub sort_order: f64,
}

/// Where a duplicated endpoint goes.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    pub sort_order: f64,
    pub sibling_updates: Vec<SortUpdate>,
}

const COPY_PLACEHOLDER_ID: &str = "__api_lab_copy__";

fn sorted<'a>(items: impl IntoIterator<Item = &'a Sortable>) -> Vec<&'a Sortable> {
    let mut ordered: Vec<&Sortable> = items.into_iter().collect();
    ordered.sort_by(|a, b| compare_endpoint_order(a, b));
    ordered
}

/// Places a duplicated endpoint right after the original within its parent. Sharing the
/// original's `sort_order` touches no sibling and works unless another name sorts between the
/// two; otherwise every sibling is renumbered with the copy after the original.
#[must_use]
pub fn plan_duplicate_placement(
    siblings: &[Sortable],
    original_id: &str,
    copy_name: &str,
) -> Placement {
    let Some(original) = siblings.iter().find(|s| s.id == original_id) else {
        let max = siblings
            .iter()
            .fold(0.0, |m: f64, s| crate::js::number::js_max(m, s.sort_order));
        return Placement {
            sort_order: max + 1.0,
            sibling_updates: Vec::new(),
        };
    };
    let copy = Sortable {
        id: COPY_PLACEHOLDER_ID.to_owned(),
        name: copy_name.to_owned(),
        sort_order: original.sort_order,
    };
    let ordered = sorted(siblings.iter().chain(std::iter::once(&copy)));
    let lands_after = ordered
        .iter()
        .position(|s| s.id == original_id)
        .and_then(|i| ordered.get(i + 1))
        .is_some_and(|next| next.id == copy.id);
    if lands_after {
        return Placement {
            sort_order: original.sort_order,
            sibling_updates: Vec::new(),
        };
    }

    let ordered = sorted(siblings);
    let insert_at = ordered
        .iter()
        .position(|s| s.id == original_id)
        .map_or(0, |i| i + 1);
    let mut sibling_updates = Vec::new();
    for (index, item) in ordered.iter().enumerate() {
        let slot = if index < insert_at { index } else { index + 1 };
        #[allow(clippy::cast_precision_loss, clippy::float_cmp)]
        // sidebar positions are small integers
        if item.sort_order != slot as f64 {
            sibling_updates.push(SortUpdate {
                id: item.id.clone(),
                sort_order: slot as f64,
            });
        }
    }
    #[allow(clippy::cast_precision_loss)]
    Placement {
        sort_order: insert_at as f64,
        sibling_updates,
    }
}

// ---------------------------------------------------------------------------
// Breadcrumb context menu
// ---------------------------------------------------------------------------

/// Which settings dialog a folder uses (the sidebar folder menu makes the same choice).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SettingsVariant {
    Reflection,
    Swagger,
    Folder,
}

#[must_use]
pub fn settings_variant(folder: &Folder) -> SettingsVariant {
    if folder.reflection {
        SettingsVariant::Reflection
    } else if folder.swagger {
        SettingsVariant::Swagger
    } else {
        SettingsVariant::Folder
    }
}

/// What a breadcrumb menu item does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum MenuAction {
    SyncSwagger {
        #[serde(rename = "folderId")]
        folder_id: String,
    },
    SyncReflection {
        #[serde(rename = "folderId")]
        folder_id: String,
    },
    CollectionSettings,
    FolderSettings {
        variant: SettingsVariant,
        #[serde(rename = "folderId")]
        folder_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MenuItem {
    pub id: &'static str,
    pub label: &'static str,
    pub action: MenuAction,
}

/// A breadcrumb segment that was right-clicked.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Segment {
    Collection,
    Folder {
        #[serde(rename = "folderId")]
        folder_id: String,
    },
}

fn settings_item(action: MenuAction) -> MenuItem {
    MenuItem {
        id: "settings",
        label: "Settings",
        action,
    }
}

/// The right-click menu of a breadcrumb segment. A collection offers Sync Swagger / Sync
/// Reflection for the kinds of root folder it has (preferring the root on the endpoint's own
/// path), then Settings; a folder offers its Settings dialog.
#[must_use]
pub fn breadcrumb_menu(
    segment: &Segment,
    folders: &[Folder],
    endpoint_folder_id: Option<&str>,
) -> Vec<MenuItem> {
    if let Segment::Folder { folder_id } = segment {
        let Some(folder) = folders.iter().find(|f| &f.id == folder_id) else {
            return Vec::new();
        };
        return vec![settings_item(MenuAction::FolderSettings {
            variant: settings_variant(folder),
            folder_id: folder.id.clone(),
        })];
    }

    let roots: Vec<&Folder> = folders
        .iter()
        .filter(|f| non_empty(f.parent_folder_id.as_deref()).is_none())
        .collect();
    let endpoint_root = folder_id_path(folders, endpoint_folder_id)
        .into_iter()
        .next();
    let pick = |matches: fn(&Folder) -> bool| -> Option<&Folder> {
        let own = roots.iter().find(|f| Some(&f.id) == endpoint_root.as_ref());
        if let Some(own) = own.filter(|f| matches(f)) {
            return Some(own);
        }
        roots.iter().copied().find(|f| matches(f))
    };

    let mut items = Vec::new();
    if let Some(root) = pick(|f| f.swagger) {
        items.push(MenuItem {
            id: "sync-swagger",
            label: "Sync Swagger",
            action: MenuAction::SyncSwagger {
                folder_id: root.id.clone(),
            },
        });
    }
    if let Some(root) = pick(|f| f.reflection) {
        items.push(MenuItem {
            id: "sync-reflection",
            label: "Sync Reflection",
            action: MenuAction::SyncReflection {
                folder_id: root.id.clone(),
            },
        });
    }
    items.push(settings_item(MenuAction::CollectionSettings));
    items
}
