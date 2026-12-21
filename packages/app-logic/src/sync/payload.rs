//! Request payloads across a sync: keep what the user typed, take the schema's new
//! fields, and describe the difference.
//!
//! Keys are an object's own keys (TypeScript's `key in object` would also see
//! `Object.prototype` names such as `constructor`).

use serde::Serialize;

use crate::js::json::{stringify, Object, Value};

fn is_plain_object(value: &Value) -> bool {
    matches!(value, Value::Object(_))
}

/// Reconciles a stored payload with a freshly generated one: values the user set are kept,
/// new schema keys are added and removed ones dropped. `changed` says whether the shape moved.
#[must_use]
pub fn reconcile_http_payload(current: &Value, fresh: &Value) -> (Value, bool) {
    let (Value::Object(cur), Value::Object(fr)) = (current, fresh) else {
        let current_empty = match current {
            Value::Null => true,
            Value::String(s) => s.is_empty(),
            Value::Object(o) => o.is_empty(),
            Value::Array(a) => a.is_empty(),
            _ => false,
        };
        return if current_empty {
            (fresh.clone(), true)
        } else {
            (current.clone(), false)
        };
    };

    let mut changed = false;
    let mut result = Object::new();
    for (key, fresh_val) in fr.iter() {
        match cur.get(key) {
            Some(cur_val) if cur_val.is_object_like() && fresh_val.is_object_like() => {
                let (nested, nested_changed) = reconcile_http_payload(cur_val, fresh_val);
                changed |= nested_changed;
                result.insert(key.clone(), nested);
            }
            Some(cur_val) => result.insert(key.clone(), cur_val.clone()),
            None => {
                result.insert(key.clone(), fresh_val.clone());
                changed = true;
            }
        }
    }
    if cur.keys().any(|k| !fr.contains_key(k)) {
        changed = true;
    }
    (Value::Object(result), changed)
}

/// Dot-notated field paths added, removed and changed between two payloads.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PayloadFieldDiff {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub changed: Vec<String>,
}

impl PayloadFieldDiff {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.changed.is_empty()
    }
}

/// The field-level difference between two payloads (objects are compared key by key,
/// everything else by its JSON text).
#[must_use]
pub fn compute_payload_field_diff(old: &Value, new: &Value) -> PayloadFieldDiff {
    let mut diff = PayloadFieldDiff::default();
    diff_into(old, new, "", &mut diff);
    diff
}

fn join(prefix: &str, key: &str) -> String {
    if prefix.is_empty() {
        key.to_owned()
    } else {
        format!("{prefix}.{key}")
    }
}

fn diff_into(old: &Value, new: &Value, prefix: &str, diff: &mut PayloadFieldDiff) {
    if !old.is_object_like() || !new.is_object_like() {
        if stringify(old) != stringify(new) {
            diff.changed.push(if prefix.is_empty() {
                "value".to_owned()
            } else {
                prefix.to_owned()
            });
        }
        return;
    }
    for (key, old_val) in old.entries() {
        let path = join(prefix, &key);
        match new.member(&key) {
            None => diff.removed.push(path),
            Some(new_val) if is_plain_object(old_val) && is_plain_object(new_val) => {
                diff_into(old_val, new_val, &path, diff)
            }
            Some(new_val) => {
                if stringify(old_val) != stringify(new_val) {
                    diff.changed.push(path);
                }
            }
        }
    }
    for (key, _) in new.entries() {
        if old.member(&key).is_none() {
            diff.added.push(join(prefix, &key));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::json::parse;

    fn reconcile(current: &str, fresh: &str) -> (String, bool) {
        let (value, changed) =
            reconcile_http_payload(&parse(current).unwrap(), &parse(fresh).unwrap());
        (stringify(&value), changed)
    }

    #[test]
    fn keeps_user_values_adds_and_prunes_keys() {
        assert_eq!(
            reconcile(
                r#"{"name":"mine","old":1,"nested":{"a":"x"}}"#,
                r#"{"name":"Sample","nested":{"a":"s","b":2},"new":true}"#
            ),
            (
                r#"{"name":"mine","nested":{"a":"x","b":2},"new":true}"#.to_owned(),
                true
            )
        );
        assert_eq!(
            reconcile(r#"{"a":1}"#, r#"{"a":2}"#),
            (r#"{"a":1}"#.to_owned(), false)
        );
        assert_eq!(
            reconcile(r#"{"a":[1]}"#, r#"{"a":{"b":1}}"#),
            (r#"{"a":[1]}"#.to_owned(), false)
        );
        assert_eq!(
            reconcile(r#"{"a":[]}"#, r#"{"a":{"b":1}}"#),
            (r#"{"a":{"b":1}}"#.to_owned(), true)
        );
    }

    #[test]
    fn non_objects_fall_back_to_fresh_only_when_empty() {
        assert_eq!(
            reconcile("null", r#"{"a":1}"#),
            (r#"{"a":1}"#.to_owned(), true)
        );
        assert_eq!(reconcile(r#""""#, "[1]"), ("[1]".to_owned(), true));
        assert_eq!(reconcile("{}", r#""text""#), (r#""text""#.to_owned(), true));
        assert_eq!(
            reconcile(r#""raw body""#, r#"{"a":1}"#),
            (r#""raw body""#.to_owned(), false)
        );
        assert_eq!(reconcile("0", r#"{"a":1}"#), ("0".to_owned(), false));
    }

    #[test]
    fn diffs_fields_by_path() {
        let diff = compute_payload_field_diff(
            &parse(r#"{"a":1,"b":{"c":1,"d":2},"e":[1],"gone":true}"#).unwrap(),
            &parse(r#"{"a":2,"b":{"c":1,"x":0},"e":[1],"f":null}"#).unwrap(),
        );
        assert_eq!(diff.added, ["b.x", "f"]);
        assert_eq!(diff.removed, ["b.d", "gone"]);
        assert_eq!(diff.changed, ["a"]);
        let scalar = compute_payload_field_diff(&parse("1").unwrap(), &parse(r#""1""#).unwrap());
        assert_eq!(scalar.changed, ["value"]);
        assert!(
            compute_payload_field_diff(&parse("[1,2]").unwrap(), &parse("[1,2]").unwrap())
                .is_empty()
        );
        assert_eq!(
            compute_payload_field_diff(&parse("[1,2]").unwrap(), &parse("[1]").unwrap()).removed,
            ["1"]
        );
    }
}
