//! The global script chain and the stored forms of its scripts. Collections and folders
//! arrive with only the fields the chain reads (`id`, `name`, `parent_folder_id`,
//! `settings.scripts`); endpoint configs with only their script keys.

use serde::{Deserialize, Serialize};

use super::{input, respond};
use crate::js::json::{Object, Value};
use crate::script_chain::{self as chain, Entry, Form, Level, Phase};

fn phase(name: &str) -> Result<Phase, String> {
    Phase::from_key(name).ok_or_else(|| format!("Unknown script phase {name:?}"))
}

fn value(json: &str, what: &str) -> Result<Value, String> {
    input::<Value>(json, what)
}

/// `folders_json`: `[{ id, parent_folder_id }, ...]` → indices of the folders from the root
/// down to `folder_id`. The chain needs only those, so the editor sends only their scripts.
#[must_use]
pub fn script_chain_folder_ancestry(folders_json: &str, folder_id: Option<String>) -> String {
    respond(
        input::<Vec<Value>>(folders_json, "folders")
            .map(|f| chain::folder_ancestry(&f, folder_id.as_deref())),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveInput {
    #[serde(default)]
    collection: Option<Value>,
    #[serde(default)]
    folders: Vec<Value>,
    #[serde(default)]
    folder_id: Option<String>,
    #[serde(default)]
    request_script: Option<Value>,
    phase: Phase,
}

/// `{ collection?, folders, folderId?, requestScript?, phase }` → the chain in run order.
#[must_use]
pub fn script_chain_resolve(input_json: &str) -> String {
    respond(input::<ResolveInput>(input_json, "script chain").map(|i| {
        chain::resolve(
            i.collection.as_ref(),
            &i.folders,
            i.folder_id.as_deref(),
            i.request_script.as_ref(),
            i.phase,
        )
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveAllInput {
    #[serde(default)]
    collection: Option<Value>,
    #[serde(default)]
    folders: Vec<Value>,
    #[serde(default)]
    folder_id: Option<String>,
    #[serde(default)]
    request_scripts: Option<Value>,
    #[serde(default)]
    disabled_ids: Option<Vec<String>>,
}

#[derive(Serialize, Default)]
struct Chains {
    pre_request: Vec<Entry>,
    before_response: Vec<Entry>,
    post_response: Vec<Entry>,
}

/// `{ collection?, folders, folderId?, requestScripts, disabledIds? }` → a chain per phase.
#[must_use]
pub fn script_chain_resolve_all(input_json: &str) -> String {
    respond(
        input::<ResolveAllInput>(input_json, "script chains").map(|i| {
            let mut out = Chains::default();
            let disabled = i.disabled_ids.unwrap_or_default();
            for (phase, entries) in chain::resolve_all(
                i.collection.as_ref(),
                &i.folders,
                i.folder_id.as_deref(),
                i.request_scripts.as_ref(),
                &disabled,
            ) {
                match phase {
                    Phase::PreRequest => out.pre_request = entries,
                    Phase::BeforeResponse => out.before_response = entries,
                    Phase::PostResponse => out.post_response = entries,
                }
            }
            out
        }),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewInput {
    #[serde(default)]
    collection: Option<Value>,
    #[serde(default)]
    folders: Vec<Value>,
    level: Level,
    draft: Form,
    phase: Phase,
}

/// `{ collection?, folders, level, draft, phase }` → the chain a settings dialog previews.
#[must_use]
pub fn script_chain_preview(input_json: &str) -> String {
    respond(
        input::<PreviewInput>(input_json, "script chain preview").map(|i| {
            chain::preview(
                i.collection.as_ref(),
                &i.folders,
                &i.level,
                &i.draft,
                i.phase,
            )
        }),
    )
}

/// `value_json`: any JSON value.
#[must_use]
pub fn script_chain_normalize_priority(value_json: &str) -> String {
    respond(value(value_json, "priority").map(|v| chain::normalize_priority(Some(&v))))
}

fn priorities_object(list: Vec<(Phase, f64)>) -> Object {
    list.into_iter()
        .map(|(p, n)| (p.key().to_owned(), Value::Number(n)))
        .collect()
}

/// `config_json`: `{ script_priorities }`.
#[must_use]
pub fn script_chain_priorities(config_json: &str) -> String {
    respond(
        value(config_json, "endpoint config")
            .map(|c| priorities_object(chain::priorities(Some(&c)))),
    )
}

/// `config_json`: `{ script_priorities }` → the new `script_priorities`, or `null` to remove it.
#[must_use]
pub fn script_chain_with_request_priority(
    config_json: &str,
    phase_name: &str,
    priority_json: &str,
) -> String {
    respond((|| {
        let config = value(config_json, "endpoint config")?;
        let priority = value(priority_json, "priority")?;
        Ok(chain::with_request_priority(
            Some(&config),
            phase(phase_name)?,
            Some(&priority),
        ))
    })())
}

/// `priorities_json`: `{ [phase]: priority }` → the new `script_priorities`, or `null`.
#[must_use]
pub fn script_chain_with_priorities(priorities_json: &str) -> String {
    respond(value(priorities_json, "priorities").map(|p| chain::with_priorities(Some(&p))))
}

#[derive(Serialize)]
struct RequestScript {
    code: String,
    priority: f64,
}

/// `config_json`: the endpoint config's script keys → `{ code, priority }` or `null`.
#[must_use]
pub fn script_chain_request_script(config_json: &str, phase_name: &str) -> String {
    respond((|| {
        let config = value(config_json, "endpoint config")?;
        Ok(
            chain::request_script(Some(&config), phase(phase_name)?).map(|s| RequestScript {
                code: s.code,
                priority: s.priority,
            }),
        )
    })())
}

/// `settings_json`: collection / folder settings (or `null`) → the editable form.
#[must_use]
pub fn script_chain_form_from_settings(settings_json: &str) -> String {
    respond(value(settings_json, "settings").map(|s| chain::form_from_settings(Some(&s))))
}

/// `form_json`: the editable form → the stored `scripts` value, or `null`.
#[must_use]
pub fn script_chain_build_settings(form_json: &str) -> String {
    respond(input::<Form>(form_json, "script form").map(|f| chain::build_settings(&f)))
}

#[must_use]
pub fn script_chain_priority_input_text(draft: Option<String>, stored: Option<f64>) -> String {
    chain::priority_input_text(draft.as_deref(), stored)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(json: &str) -> serde_json::Value {
        serde_json::from_str(json).unwrap_or_default()
    }

    #[test]
    fn resolves_chains_from_projected_sources() {
        let folders = r#"[{"id":"root"},{"id":"leaf","parent_folder_id":"root"},{"id":"x"}]"#;
        assert_eq!(
            parsed(&script_chain_folder_ancestry(
                folders,
                Some("leaf".to_owned())
            ))["value"],
            serde_json::json!([0, 1])
        );
        assert_eq!(
            parsed(&script_chain_folder_ancestry(folders, None))["value"],
            serde_json::json!([])
        );

        let input = r#"{"collection":{"id":"c","name":"C","settings":{"scripts":{"pre_request":{"code":"c()","priority":-1}}}},
            "folders":[{"id":"root","name":"R","settings":{"scripts":{"pre_request":{"code":"r()"}}}}],
            "folderId":"root","requestScript":{"code":"q()","priority":"2"},"phase":"pre_request"}"#;
        let chain = parsed(&script_chain_resolve(input));
        assert_eq!(
            chain["value"][0],
            serde_json::json!({
                "id": "request:request:pre_request", "sourceType": "request", "sourceId": "request",
                "sourceName": "Request", "code": "q()", "priority": 2.0, "depth": 2
            })
        );
        assert_eq!(chain["value"][2]["sourceType"], "collection");
        assert_eq!(
            parsed(&script_chain_resolve(r#"{"phase":"later"}"#))["ok"],
            false
        );

        let all = parsed(&script_chain_resolve_all(
            r#"{"collection":null,"folders":[],"requestScripts":{"post_response":{"code":"p()"}},"disabledIds":null}"#,
        ));
        assert_eq!(all["value"]["pre_request"], serde_json::json!([]));
        assert_eq!(
            all["value"]["post_response"][0]["id"],
            "request:request:post_response"
        );

        let preview = parsed(&script_chain_preview(
            r#"{"folders":[],"level":{"type":"collection"},"draft":{"pre_request":{"code":"n()","priority":"3"}},"phase":"pre_request"}"#,
        ));
        assert_eq!(preview["value"][0]["sourceName"], "Collection");
        assert_eq!(preview["value"][0]["priority"], 3.0);
        let folder_preview = parsed(&script_chain_preview(
            r#"{"folders":[{"id":"f","name":"F"}],"level":{"type":"folder","folderId":"f"},"draft":{"pre_request":{"code":"d()","priority":"0"}},"phase":"pre_request"}"#,
        ));
        assert_eq!(folder_preview["value"][0]["id"], "folder:f:pre_request");
    }

    #[test]
    fn edits_stored_script_forms() {
        assert_eq!(
            parsed(&script_chain_normalize_priority(r#"" -4 ""#))["value"],
            -4.0
        );
        assert_eq!(
            parsed(&script_chain_priorities(
                r#"{"script_priorities":{"post_response":"2","pre_request":1}}"#
            ))["value"],
            serde_json::json!({"pre_request": 1, "post_response": 2})
        );
        assert_eq!(
            parsed(&script_chain_with_request_priority(
                r#"{"script_priorities":{"pre_request":1}}"#,
                "pre_request",
                "0"
            ))["value"],
            serde_json::Value::Null
        );
        assert_eq!(
            parsed(&script_chain_with_request_priority("{}", "nope", "1"))["ok"],
            false
        );
        assert_eq!(
            parsed(&script_chain_with_priorities(r#"{"before_response":"5"}"#))["value"],
            serde_json::json!({"before_response": 5})
        );
        assert_eq!(
            parsed(&script_chain_request_script(
                r#"{"post_request_script":"old()"}"#,
                "post_response"
            ))["value"],
            serde_json::json!({"code": "old()", "priority": 0.0})
        );
        assert_eq!(
            parsed(&script_chain_request_script("{}", "pre_request"))["value"],
            serde_json::Value::Null
        );
        let form = parsed(&script_chain_form_from_settings(
            r#"{"scripts":{"pre_request":{"code":"a()","priority":"7"}}}"#,
        ));
        assert_eq!(
            form["value"]["pre_request"],
            serde_json::json!({"code": "a()", "priority": "7"})
        );
        assert_eq!(
            form["value"]["post_response"],
            serde_json::json!({"code": "", "priority": "0"})
        );
        assert_eq!(
            parsed(&script_chain_build_settings(
                r#"{"pre_request":{"code":"a()","priority":"x"},"before_response":{"code":" "}}"#
            ))["value"],
            serde_json::json!({"pre_request": {"code": "a()", "priority": 0}})
        );
        assert_eq!(
            parsed(&script_chain_build_settings("{}"))["value"],
            serde_json::Value::Null
        );
        assert_eq!(
            script_chain_priority_input_text(Some("-".to_owned()), None),
            "-"
        );
    }
}
