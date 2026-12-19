use super::*;

fn folder(id: &str, parent: Option<&str>) -> Folder {
    Folder {
        id: id.to_owned(),
        parent_folder_id: parent.map(str::to_owned),
        ..Folder::default()
    }
}

/// NuTrade → AuthAPI → V2, plus a sibling root.
fn tree() -> Vec<Folder> {
    vec![
        folder("f-nutrade", None),
        folder("f-auth", Some("f-nutrade")),
        folder("f-auth-v2", Some("f-auth")),
        folder("f-other", None),
    ]
}

#[test]
fn folder_paths_run_root_to_target() {
    let folders = tree();
    assert_eq!(
        folder_id_path(&folders, Some("f-auth")),
        ["f-nutrade", "f-auth"]
    );
    assert_eq!(
        folder_id_path(&folders, Some("f-auth-v2")),
        ["f-nutrade", "f-auth", "f-auth-v2"]
    );
    assert_eq!(folder_id_path(&folders, Some("f-other")), ["f-other"]);
    assert!(folder_id_path(&folders, Some("nope")).is_empty());
    assert!(folder_id_path(&folders, None).is_empty());
    assert!(folder_id_path(&folders, Some("")).is_empty());
    assert!(folder_id_path(&[], Some("f-auth")).is_empty());
}

#[test]
fn folder_paths_survive_cycles_and_dangling_parents() {
    let cyclic = [folder("a", Some("b")), folder("b", Some("a"))];
    assert_eq!(folder_id_path(&cyclic, Some("a")), ["b", "a"]);
    assert_eq!(
        folder_id_path(&[folder("x", Some("ghost"))], Some("x")),
        ["x"]
    );
    assert_eq!(folder_id_path(&[folder("s", Some("s"))], Some("s")), ["s"]);
    // An empty parent id is no parent.
    assert_eq!(folder_id_path(&[folder("r", Some(""))], Some("r")), ["r"]);
}

#[test]
fn reveal_expands_down_to_the_clicked_folder() {
    let folders = tree();
    let plan = plan_reveal("c1", &folders, Some("f-auth"));
    assert_eq!(
        plan.expand_keys,
        ["collection:c1", "folder:f-nutrade", "folder:f-auth"]
    );
    assert_eq!(plan.select_key, "folder:f-auth");

    let plan = plan_reveal("c1", &folders, Some("f-nutrade"));
    assert_eq!(plan.expand_keys, ["collection:c1", "folder:f-nutrade"]);
    assert_eq!(plan.select_key, "folder:f-nutrade");

    for folder_id in [None, Some("ghost")] {
        let plan = plan_reveal("c1", &folders, folder_id);
        assert_eq!(plan.expand_keys, ["collection:c1"]);
        assert_eq!(plan.select_key, "collection:c1");
    }
}

#[test]
fn rename_trims_and_reports_changes() {
    assert_eq!(
        validate_rename("  Login v2 ", "Login"),
        RenameValidation::Valid {
            ok: true,
            name: "Login v2".to_owned(),
            changed: true
        }
    );
    assert_eq!(
        validate_rename(" Login ", " Login\t"),
        RenameValidation::Valid {
            ok: true,
            name: "Login".to_owned(),
            changed: false
        }
    );
    for empty in ["", "   ", "\u{a0}\n"] {
        assert_eq!(
            validate_rename(empty, "Login"),
            RenameValidation::Invalid {
                ok: false,
                error: "Name cannot be empty".to_owned()
            }
        );
    }
}

#[test]
fn rename_length_counts_utf16_units() {
    assert!(matches!(
        validate_rename(&"x".repeat(MAX_NAME_LENGTH), "a"),
        RenameValidation::Valid { .. }
    ));
    assert_eq!(
        validate_rename(&"x".repeat(MAX_NAME_LENGTH + 1), "a"),
        RenameValidation::Invalid {
            ok: false,
            error: "Name must be 200 characters or fewer".to_owned()
        }
    );
    // Each emoji is two UTF-16 units.
    assert!(matches!(
        validate_rename(&"😀".repeat(100), "a"),
        RenameValidation::Valid { .. }
    ));
    assert!(matches!(
        validate_rename(&"😀".repeat(101), "a"),
        RenameValidation::Invalid { .. }
    ));
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|&n| n.to_owned()).collect()
}

#[test]
fn duplicate_names_count_up_and_reuse_the_base() {
    assert_eq!(
        duplicate_name("Login", &names(&["Login", "Logout"]), 0.0),
        "Login (copy)"
    );
    assert_eq!(
        duplicate_name("Login", &names(&["Login", "Login (copy)"]), 0.0),
        "Login (copy 2)"
    );
    assert_eq!(
        duplicate_name(
            "Login",
            &names(&["Login (copy)", " Login (copy 2) ", "Login (copy 3)"]),
            0.0
        ),
        "Login (copy 4)"
    );
    assert_eq!(
        duplicate_name("Login (copy)", &names(&["Login", "Login (copy)"]), 0.0),
        "Login (copy 2)"
    );
    assert_eq!(
        duplicate_name("Login (copy 2)", &names(&["Login (copy 2)"]), 0.0),
        "Login (copy)"
    );
    assert_eq!(duplicate_name("   ", &[], 0.0), "Untitled (copy)");
}

#[test]
fn copy_suffixes_follow_the_regex() {
    assert_eq!(strip_copy_suffix("Login (copy)"), "Login");
    assert_eq!(strip_copy_suffix("Login (copy 12)"), "Login");
    assert_eq!(strip_copy_suffix("Login\t(copy 7)"), "Login");
    assert_eq!(strip_copy_suffix("Login\u{a0}(copy)"), "Login");
    assert_eq!(strip_copy_suffix("Login (copy x)"), "Login (copy x)");
    assert_eq!(strip_copy_suffix("Login(copy)"), "Login(copy)");
    assert_eq!(strip_copy_suffix("Login (copy5)"), "Login (copy5)");
    assert_eq!(strip_copy_suffix("Login (copy 1 2)"), "Login (copy 1 2)");
    // Nothing left but the suffix: the whole name is the base.
    assert_eq!(duplicate_name(" (copy)", &[], 0.0), "(copy) (copy)");
}

#[test]
fn duplicate_names_fall_back_to_the_clock() {
    let taken: Vec<String> = std::iter::once("A (copy)".to_owned())
        .chain((2..10_000).map(|i| format!("A (copy {i})")))
        .collect();
    assert_eq!(
        duplicate_name("A", &taken, 1_700_000_000_000.0),
        "A (copy 1700000000000)"
    );
}

fn ep(id: &str, name: &str, sort_order: f64) -> Sortable {
    Sortable {
        id: id.to_owned(),
        name: name.to_owned(),
        sort_order,
    }
}

/// Sibling ids in sidebar order once the plan is applied and the copy inserted.
fn order_with_copy(
    siblings: &[Sortable],
    original_id: &str,
    copy_name: &str,
) -> (Placement, Vec<String>) {
    let plan = plan_duplicate_placement(siblings, original_id, copy_name);
    let mut all: Vec<Sortable> = siblings
        .iter()
        .map(|s| {
            let order = plan
                .sibling_updates
                .iter()
                .find(|u| u.id == s.id)
                .map_or(s.sort_order, |u| u.sort_order);
            Sortable {
                sort_order: order,
                ..s.clone()
            }
        })
        .collect();
    all.push(ep("copy", copy_name, plan.sort_order));
    all.sort_by(compare_endpoint_order);
    (plan, all.into_iter().map(|s| s.id).collect())
}

#[test]
fn placement_reuses_the_original_slot_when_names_allow() {
    let siblings = [
        ep("login", "Login", 0.0),
        ep("logout", "Logout", 0.0),
        ep("me", "Me", 0.0),
    ];
    let (plan, ids) = order_with_copy(&siblings, "login", "Login (copy)");
    assert_eq!(
        plan,
        Placement {
            sort_order: 0.0,
            sibling_updates: vec![]
        }
    );
    assert_eq!(ids, ["login", "copy", "logout", "me"]);

    let siblings = [
        ep("a", "Alpha", 2.0),
        ep("login", "Login", 4.0),
        ep("next", "Next", 4.0),
        ep("z", "Zed", 9.0),
    ];
    let (plan, ids) = order_with_copy(&siblings, "login", "Login (copy)");
    assert_eq!(
        plan,
        Placement {
            sort_order: 4.0,
            sibling_updates: vec![]
        }
    );
    assert_eq!(ids, ["a", "login", "copy", "next", "z"]);
}

#[test]
fn placement_renumbers_when_a_name_sorts_in_between() {
    let siblings = [
        ep("login", "Login", 0.0),
        ep("login-a", "Login (a)", 0.0),
        ep("next", "Next", 1.0),
    ];
    let (plan, ids) = order_with_copy(&siblings, "login", "Login (copy)");
    assert_eq!(ids, ["login", "copy", "login-a", "next"]);
    assert_eq!(
        plan,
        Placement {
            sort_order: 1.0,
            sibling_updates: vec![
                SortUpdate {
                    id: "login-a".to_owned(),
                    sort_order: 2.0
                },
                SortUpdate {
                    id: "next".to_owned(),
                    sort_order: 3.0
                },
            ],
        }
    );
}

#[test]
fn placement_always_lands_right_after_the_original() {
    let cases = [
        vec![
            ep("o", "Alpha", 3.0),
            ep("b", "Beta", 4.0),
            ep("c", "Gamma", 4.0),
        ],
        vec![
            ep("a", "A", 0.0),
            ep("o", "B", 0.0),
            ep("c", "B (b)", 0.0),
            ep("d", "C", 1.0),
        ],
        vec![ep("o", "Last", 9.0)],
        vec![
            ep("x", "X", 2.0),
            ep("o", "O", 2.0),
            ep("y", "O (copz)", 3.0),
            ep("z", "Z", 3.0),
        ],
    ];
    for siblings in cases {
        let original = siblings
            .iter()
            .find(|s| s.id == "o")
            .map(|s| s.name.clone())
            .unwrap_or_default();
        let sibling_names: Vec<String> = siblings.iter().map(|s| s.name.clone()).collect();
        let name = duplicate_name(&original, &sibling_names, 0.0);
        let (_, ids) = order_with_copy(&siblings, "o", &name);
        let at = ids
            .iter()
            .position(|id| id == "o")
            .map_or(usize::MAX, |i| i + 1);
        assert_eq!(ids.get(at).map(String::as_str), Some("copy"), "{ids:?}");
    }
}

#[test]
fn placement_for_an_unknown_original_appends() {
    let plan = plan_duplicate_placement(&[ep("a", "A", 2.0), ep("b", "B", 7.0)], "ghost", "X");
    assert_eq!(
        plan,
        Placement {
            sort_order: 8.0,
            sibling_updates: vec![]
        }
    );
    assert_eq!(plan_duplicate_placement(&[], "ghost", "X").sort_order, 1.0);
}

#[test]
fn endpoint_order_is_sort_order_then_name() {
    let mut list = [
        ep("b", "B", 1.0),
        ep("a", "A", 1.0),
        ep("z", "Z", 0.0),
        ep("l", "a", 1.0),
    ];
    list.sort_by(compare_endpoint_order);
    assert_eq!(
        list.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
        ["z", "l", "a", "b"]
    );
}

fn kinds(id: &str, parent: Option<&str>, reflection: bool, swagger: bool) -> Folder {
    Folder {
        reflection,
        swagger,
        ..folder(id, parent)
    }
}

fn labels(items: &[MenuItem]) -> Vec<&str> {
    items.iter().map(|i| i.id).collect()
}

#[test]
fn collection_menu_lists_the_sync_kinds_it_has() {
    let plain = [folder("f", None)];
    let items = breadcrumb_menu(&Segment::Collection, &plain, None);
    assert_eq!(labels(&items), ["settings"]);
    assert_eq!(items[0].action, MenuAction::CollectionSettings);

    let mixed = [
        kinds("f-sw", None, false, true),
        kinds("f-rf", None, true, false),
    ];
    let items = breadcrumb_menu(&Segment::Collection, &mixed, None);
    assert_eq!(
        labels(&items),
        ["sync-swagger", "sync-reflection", "settings"]
    );
    assert_eq!(
        items[0].action,
        MenuAction::SyncSwagger {
            folder_id: "f-sw".to_owned()
        }
    );
    assert_eq!(
        items[1].action,
        MenuAction::SyncReflection {
            folder_id: "f-rf".to_owned()
        }
    );
    assert_eq!(items[0].label, "Sync Swagger");

    // Only root folders count.
    let nested = [
        folder("root", None),
        kinds("inner", Some("root"), false, true),
    ];
    assert_eq!(
        labels(&breadcrumb_menu(&Segment::Collection, &nested, None)),
        ["settings"]
    );
}

#[test]
fn sync_prefers_the_root_on_the_endpoint_path() {
    let folders = [
        kinds("f-sw1", None, false, true),
        kinds("f-sw2", None, false, true),
        folder("leaf", Some("f-sw2")),
        folder("plain", None),
    ];
    let items = breadcrumb_menu(&Segment::Collection, &folders, Some("leaf"));
    assert_eq!(
        items[0].action,
        MenuAction::SyncSwagger {
            folder_id: "f-sw2".to_owned()
        }
    );
    // The endpoint's root is not a swagger root: the first swagger root wins.
    let items = breadcrumb_menu(&Segment::Collection, &folders, Some("plain"));
    assert_eq!(
        items[0].action,
        MenuAction::SyncSwagger {
            folder_id: "f-sw1".to_owned()
        }
    );
}

#[test]
fn folder_menu_opens_the_matching_dialog() {
    let folders = [
        folder("f-auth", None),
        kinds("f-sw", None, false, true),
        kinds("f-rf", None, true, true),
    ];
    let menu = |id: &str| {
        breadcrumb_menu(
            &Segment::Folder {
                folder_id: id.to_owned(),
            },
            &folders,
            None,
        )
    };
    for (id, variant) in [
        ("f-auth", SettingsVariant::Folder),
        ("f-sw", SettingsVariant::Swagger),
        ("f-rf", SettingsVariant::Reflection),
    ] {
        let items = menu(id);
        assert_eq!(labels(&items), ["settings"]);
        assert_eq!(
            items[0].action,
            MenuAction::FolderSettings {
                variant,
                folder_id: id.to_owned()
            }
        );
    }
    assert!(menu("ghost").is_empty());
}

#[test]
fn menu_actions_serialize_like_the_ui_expects() {
    let json = |a: &MenuAction| serde_json::to_string(a).unwrap_or_default();
    assert_eq!(
        json(&MenuAction::CollectionSettings),
        r#"{"type":"collection-settings"}"#
    );
    assert_eq!(
        json(&MenuAction::SyncSwagger {
            folder_id: "f".to_owned()
        }),
        r#"{"type":"sync-swagger","folderId":"f"}"#
    );
    assert_eq!(
        json(&MenuAction::FolderSettings {
            variant: SettingsVariant::Reflection,
            folder_id: "f".to_owned()
        }),
        r#"{"type":"folder-settings","variant":"reflection","folderId":"f"}"#
    );
    let segment: Segment = serde_json::from_str(r#"{"kind":"collection","collectionId":"c"}"#)
        .unwrap_or(Segment::Folder {
            folder_id: String::new(),
        });
    assert_eq!(segment, Segment::Collection);
    let segment: Segment =
        serde_json::from_str(r#"{"kind":"folder","collectionId":"c","folderId":"f"}"#)
            .unwrap_or(Segment::Collection);
    assert_eq!(
        segment,
        Segment::Folder {
            folder_id: "f".to_owned()
        }
    );
    let rename = serde_json::to_string(&validate_rename("", "")).unwrap_or_default();
    assert_eq!(rename, r#"{"ok":false,"error":"Name cannot be empty"}"#);
}
