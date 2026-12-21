//! The Advanced Message Builder: dictionary messages expanded into wire-ordered schemas,
//! and structured drafts created from them, hydrated from raw text, re-targeted to
//! another MsgType, serialized and validated.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::rc::Rc;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::dictionary::{is_envelope_component, FieldDefinition, FixDictionary, Member, Reqd};
use super::parsed::{parse_for_display, Node};
use super::session::{is_admin_message_type, parse_draft_fields, validate_draft};
use super::text::{
    ends_with_ignore_ascii_case, format_message_name, is_digits, underscores_to_spaces,
};
use super::{COMMON_APP_MESSAGE_TYPES, SESSION_ENVELOPE_TAGS};
use crate::js::collate::locale_compare;
use crate::js::number::{string_to_number, to_js_string};
use crate::js::trim;

/// A tag number as the builder holds it (a JavaScript number).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Tag(pub f64);

impl Tag {
    fn of(tag: u32) -> Self {
        Self(f64::from(tag))
    }

    fn is(self, tag: u32) -> bool {
        self.0 == f64::from(tag)
    }

    fn is_envelope(self) -> bool {
        SESSION_ENVELOPE_TAGS.iter().any(|&t| self.is(t))
    }
}

impl Eq for Tag {}

impl Hash for Tag {
    fn hash<H: Hasher>(&self, state: &mut H) {
        // +0 and -0 are the same key, as in a `Map`.
        (if self.0 == 0.0 { 0.0 } else { self.0 })
            .to_bits()
            .hash(state);
    }
}

impl std::fmt::Display for Tag {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&to_js_string(self.0))
    }
}

impl Serialize for Tag {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.0.fract() == 0.0 && self.0.abs() < 9_007_199_254_740_992.0 {
            serializer.serialize_i64(self.0 as i64)
        } else {
            serializer.serialize_f64(self.0)
        }
    }
}

impl<'de> Deserialize<'de> for Tag {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Option::<f64>::deserialize(deserializer).map(|n| Self(n.unwrap_or(f64::NAN)))
    }
}

thread_local! {
    static ENTRY_SEQUENCE: Cell<u64> = const { Cell::new(0) };
}

/// The next group entry id (`fix-entry-<base36>`), unique for the session.
#[must_use]
pub fn next_entry_id() -> String {
    let n = ENTRY_SEQUENCE.with(|s| {
        s.set(s.get() + 1);
        s.get()
    });
    format!("fix-entry-{}", base36(n))
}

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    loop {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Message lists
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageOption {
    pub msg_type: String,
    pub name: String,
    pub label: String,
    pub is_common: bool,
}

fn common_rank(msg_type: &str) -> Option<usize> {
    COMMON_APP_MESSAGE_TYPES.iter().position(|t| *t == msg_type)
}

/// Application messages (not the session-managed admin ones), common types first.
#[must_use]
pub fn application_messages(dictionary: &FixDictionary) -> Vec<MessageOption> {
    let mut seen = HashSet::new();
    let mut options: Vec<MessageOption> = dictionary
        .data
        .messages
        .iter()
        .filter(|m| {
            m.category == "app"
                && !is_admin_message_type(&m.msg_type)
                && seen.insert(m.msg_type.clone())
        })
        .map(|m| MessageOption {
            msg_type: m.msg_type.clone(),
            name: m.name.clone(),
            label: format_message_name(&m.name),
            is_common: common_rank(&m.msg_type).is_some(),
        })
        .collect();
    options.sort_by(
        |a, b| match (common_rank(&a.msg_type), common_rank(&b.msg_type)) {
            (Some(x), Some(y)) => x.cmp(&y),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => locale_compare(&a.label, &b.label),
        },
    );
    options
}

/// Application messages matching a MsgType code, label, CamelCase name or initials
/// (`mdr` → Market Data Request), best first.
#[must_use]
pub fn search_application_messages(dictionary: &FixDictionary, query: &str) -> Vec<MessageOption> {
    let all = application_messages(dictionary);
    let trimmed = trim(query);
    if trimmed.is_empty() {
        return all;
    }
    let lower = trimmed.to_lowercase();
    let mut scored: Vec<(MessageOption, i32)> = Vec::new();
    for option in all {
        let code = option.msg_type.to_lowercase();
        let label = option.label.to_lowercase();
        let name = option.name.to_lowercase();
        let initials: String = option
            .label
            .split(crate::js::is_space)
            .map(|word| word.chars().next().map(String::from).unwrap_or_default())
            .collect::<String>()
            .to_lowercase();
        let score = if option.msg_type == trimmed {
            1000
        } else if code == lower {
            950
        } else if code.starts_with(&lower) {
            850
        } else if label.starts_with(&lower) || name.starts_with(&lower) {
            750
        } else if initials == lower {
            700
        } else if initials.starts_with(&lower) {
            650
        } else if label.contains(&lower) || name.contains(&lower) {
            500
        } else if code.contains(&lower) {
            400
        } else {
            continue;
        };
        let bonus = if option.is_common { 25 } else { 0 };
        scored.push((option, score + bonus));
    }
    scored.sort_by(|(a, x), (b, y)| y.cmp(x).then_with(|| locale_compare(&a.label, &b.label)));
    scored.into_iter().map(|(option, _)| option).collect()
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Slot {
    Field {
        tag: u32,
    },
    Group {
        #[serde(rename = "counterTag")]
        counter_tag: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaField {
    pub tag: u32,
    pub name: String,
    pub reqd: Reqd,
    pub is_starter: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_delimiter: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_component: Option<String>,
    #[serde(default)]
    pub wire_order: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaGroup {
    pub counter_tag: u32,
    pub name: String,
    pub reqd: Reqd,
    pub is_starter: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delimiter_tag: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_component: Option<String>,
    #[serde(default)]
    pub wire_order: u32,
    #[serde(default)]
    pub fields: Vec<SchemaField>,
    #[serde(default)]
    pub groups: Vec<SchemaGroup>,
    #[serde(default)]
    pub ordered_slots: Vec<Slot>,
}

impl SchemaGroup {
    fn field(&self, tag: Tag) -> Option<&SchemaField> {
        self.fields.iter().find(|f| tag.is(f.tag))
    }

    fn group(&self, counter_tag: Tag) -> Option<&SchemaGroup> {
        self.groups.iter().find(|g| counter_tag.is(g.counter_tag))
    }
}

/// The fields, groups and wire order of one message or group entry.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Expanded {
    pub fields: Vec<SchemaField>,
    pub groups: Vec<SchemaGroup>,
    pub ordered_slots: Vec<Slot>,
}

impl Expanded {
    fn add_field(&mut self, candidate: SchemaField) {
        if let Some(existing) = self.fields.iter_mut().find(|f| f.tag == candidate.tag) {
            existing.reqd = existing.reqd.max(candidate.reqd);
            existing.is_starter |= candidate.is_starter;
            existing.is_delimiter |= candidate.is_delimiter;
        } else {
            self.ordered_slots.push(Slot::Field { tag: candidate.tag });
            self.fields.push(candidate);
        }
    }

    fn add_group(&mut self, candidate: SchemaGroup) {
        if let Some(existing) = self
            .groups
            .iter_mut()
            .find(|g| g.counter_tag == candidate.counter_tag)
        {
            existing.reqd = existing.reqd.max(candidate.reqd);
            existing.is_starter |= candidate.is_starter;
        } else {
            self.ordered_slots.push(Slot::Group {
                counter_tag: candidate.counter_tag,
            });
            self.groups.push(candidate);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSchema {
    pub msg_type: String,
    pub name: String,
    pub label: String,
    pub fields: Vec<SchemaField>,
    pub groups: Vec<SchemaGroup>,
    pub ordered_slots: Vec<Slot>,
    /// Positions in `fields` of conditionally required fields that are not starters.
    pub conditional_fields: Vec<usize>,
    /// Required components without a directly required member, with every tag that
    /// satisfies them, in insertion order.
    pub required_component_tags: Vec<(String, Vec<u32>)>,
}

impl MessageSchema {
    fn scope(&self) -> Scope<'_> {
        Scope {
            fields: &self.fields,
            groups: &self.groups,
        }
    }
}

/// The members a message or entry scope holds.
#[derive(Debug, Clone, Copy)]
pub struct Scope<'a> {
    pub fields: &'a [SchemaField],
    pub groups: &'a [SchemaGroup],
}

impl Scope<'_> {
    fn field(&self, tag: Tag) -> Option<&SchemaField> {
        self.fields.iter().find(|f| tag.is(f.tag))
    }
}

struct Expansion<'a> {
    dictionary: &'a FixDictionary,
    order: u32,
    required_component_tags: Vec<(String, Vec<u32>)>,
}

/// The (cached) builder schema of a MsgType.
#[must_use]
pub fn message_schema(dictionary: &FixDictionary, msg_type: &str) -> Option<Rc<MessageSchema>> {
    if msg_type.is_empty() {
        return None;
    }
    if let Some(cached) = dictionary.schema_cache.borrow().get(msg_type) {
        return cached.clone();
    }
    let schema = dictionary.message_by_msg_type(msg_type).map(|message| {
        let mut expansion = Expansion {
            dictionary,
            order: 0,
            required_component_tags: Vec::new(),
        };
        let expanded = expansion.expand(
            &message.members,
            Reqd::Y,
            None,
            None,
            &HashSet::new(),
            false,
        );
        let conditional_fields = expanded
            .fields
            .iter()
            .enumerate()
            .filter(|(_, f)| f.reqd == Reqd::C && !f.is_starter)
            .map(|(i, _)| i)
            .collect();
        Rc::new(MessageSchema {
            msg_type: message.msg_type.clone(),
            name: message.name.clone(),
            label: format_message_name(&message.name),
            fields: expanded.fields,
            groups: expanded.groups,
            ordered_slots: expanded.ordered_slots,
            conditional_fields,
            required_component_tags: expansion.required_component_tags,
        })
    });
    dictionary
        .schema_cache
        .borrow_mut()
        .insert(msg_type.to_owned(), schema.clone());
    schema
}

impl Expansion<'_> {
    fn next_order(&mut self) -> u32 {
        self.order += 1;
        self.order - 1
    }

    #[allow(clippy::too_many_lines)]
    fn expand(
        &mut self,
        members: &[Member],
        parent_reqd: Reqd,
        component_path: Option<&str>,
        required_component: Option<&str>,
        seen_components: &HashSet<String>,
        promote_first_as_starter: bool,
    ) -> Expanded {
        let mut out = Expanded::default();
        let mut promoted = !promote_first_as_starter;

        for member in members {
            match member {
                Member::Component { name, reqd } => {
                    if is_envelope_component(name) || seen_components.contains(name) {
                        continue;
                    }
                    let Some(component) = self.dictionary.component_by_name(name) else {
                        continue;
                    };
                    let effective = parent_reqd.combine(*reqd);
                    let mut next_seen = seen_components.clone();
                    next_seen.insert(name.clone());
                    let next_path =
                        component_path.map_or_else(|| name.clone(), |p| format!("{p} · {name}"));

                    // A required component without a directly required member (FIX 4.4
                    // Instrument, OrderQtyData) has its first wire member promoted as a
                    // starter, and any of its tags satisfies it.
                    let needs_promotion = (effective == Reqd::Y || !promoted)
                        && !self.has_required_direct_member(&component.members, &next_seen);
                    let tracks = effective == Reqd::Y && needs_promotion;
                    let next_required = if tracks {
                        Some(name.as_str())
                    } else {
                        required_component
                    };

                    let sub = self.expand(
                        &component.members,
                        effective,
                        Some(&next_path),
                        next_required,
                        &next_seen,
                        needs_promotion,
                    );

                    if tracks {
                        let at = match self
                            .required_component_tags
                            .iter()
                            .position(|(n, _)| n == name)
                        {
                            Some(at) => at,
                            None => {
                                self.required_component_tags
                                    .push((name.clone(), Vec::new()));
                                self.required_component_tags.len() - 1
                            }
                        };
                        let tags = &mut self.required_component_tags[at].1;
                        for tag in sub
                            .fields
                            .iter()
                            .map(|f| f.tag)
                            .chain(sub.groups.iter().map(|g| g.counter_tag))
                        {
                            if !tags.contains(&tag) {
                                tags.push(tag);
                            }
                        }
                    }
                    if !promoted && (!sub.fields.is_empty() || !sub.groups.is_empty()) {
                        promoted = true;
                    }

                    let Expanded {
                        fields,
                        groups,
                        ordered_slots,
                    } = sub;
                    let mut fields: HashMap<u32, SchemaField> =
                        fields.into_iter().map(|f| (f.tag, f)).collect();
                    let mut groups: HashMap<u32, SchemaGroup> =
                        groups.into_iter().map(|g| (g.counter_tag, g)).collect();
                    for slot in ordered_slots {
                        match slot {
                            Slot::Field { tag } => {
                                if let Some(field) = fields.remove(&tag) {
                                    out.add_field(field);
                                }
                            }
                            Slot::Group { counter_tag } => {
                                if let Some(group) = groups.remove(&counter_tag) {
                                    out.add_group(group);
                                }
                            }
                        }
                    }
                }
                Member::Field { tag, reqd } => {
                    if Tag::of(*tag).is_envelope() || *tag == 35 {
                        continue;
                    }
                    let effective = parent_reqd.combine(*reqd);
                    let definition = self.dictionary.field_by_tag(*tag);
                    let is_starter = effective == Reqd::Y || !promoted;
                    promoted = true;
                    let field = SchemaField {
                        tag: *tag,
                        name: definition.map_or_else(|| format!("Tag {tag}"), |d| d.name.clone()),
                        reqd: effective,
                        is_starter,
                        is_delimiter: false,
                        component_path: component_path.map(str::to_owned),
                        required_component: required_component
                            .filter(|_| is_starter && effective != Reqd::Y)
                            .map(str::to_owned),
                        wire_order: self.next_order(),
                    };
                    out.add_field(field);
                }
                Member::Group {
                    counter_tag,
                    reqd,
                    members: group_members,
                } => {
                    let effective = parent_reqd.combine(*reqd);
                    let counter = self.dictionary.field_by_tag(*counter_tag);
                    let delimiter_tag = self.dictionary.group_delimiter(group_members);
                    let is_starter = effective == Reqd::Y || !promoted;
                    promoted = true;

                    let mut nested_expansion = Expansion {
                        dictionary: self.dictionary,
                        order: 0,
                        required_component_tags: Vec::new(),
                    };
                    let mut nested = nested_expansion.expand(
                        group_members,
                        Reqd::Y,
                        None,
                        None,
                        seen_components,
                        false,
                    );
                    if let Some(delimiter) = delimiter_tag {
                        if let Some(field) = nested.fields.iter_mut().find(|f| f.tag == delimiter) {
                            field.is_delimiter = true;
                            field.is_starter = true;
                        }
                    }

                    let group = SchemaGroup {
                        counter_tag: *counter_tag,
                        name: counter
                            .map_or_else(|| format!("Group {counter_tag}"), |d| d.name.clone()),
                        reqd: effective,
                        is_starter,
                        delimiter_tag,
                        component_path: component_path.map(str::to_owned),
                        required_component: required_component
                            .filter(|_| is_starter && effective != Reqd::Y)
                            .map(str::to_owned),
                        wire_order: self.next_order(),
                        fields: nested.fields,
                        groups: nested.groups,
                        ordered_slots: nested.ordered_slots,
                    };
                    out.add_group(group);
                }
            }
        }
        out
    }

    fn has_required_direct_member(&self, members: &[Member], seen: &HashSet<String>) -> bool {
        for member in members {
            match member {
                Member::Field { reqd: Reqd::Y, .. } | Member::Group { reqd: Reqd::Y, .. } => {
                    return true
                }
                Member::Component {
                    name,
                    reqd: Reqd::Y,
                } if !is_envelope_component(name) && !seen.contains(name) => {
                    let Some(nested) = self.dictionary.component_by_name(name) else {
                        continue;
                    };
                    let mut next_seen = seen.clone();
                    next_seen.insert(name.clone());
                    if self.has_required_direct_member(&nested.members, &next_seen) {
                        return true;
                    }
                }
                _ => {}
            }
        }
        false
    }
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuilderField {
    pub tag: Tag,
    #[serde(default)]
    pub value: String,
    #[serde(
        default,
        skip_serializing_if = "std::ops::Not::not",
        deserialize_with = "truthy"
    )]
    pub is_extra: bool,
}

impl BuilderField {
    fn new(tag: Tag, value: impl Into<String>) -> Self {
        Self {
            tag,
            value: value.into(),
            is_extra: false,
        }
    }

    fn extra(tag: Tag, value: impl Into<String>) -> Self {
        Self {
            tag,
            value: value.into(),
            is_extra: true,
        }
    }
}

fn truthy<'de, D: Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    crate::js::json::Value::deserialize(deserializer).map(|v| v.is_truthy())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupEntry {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub fields: Vec<BuilderField>,
    #[serde(default)]
    pub groups: Vec<BuilderGroup>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuilderGroup {
    pub counter_tag: Tag,
    #[serde(default)]
    pub entries: Vec<GroupEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    #[serde(default)]
    pub msg_type: String,
    #[serde(default)]
    pub fields: Vec<BuilderField>,
    #[serde(default)]
    pub groups: Vec<BuilderGroup>,
    #[serde(default)]
    pub stripped_envelope_fields: Vec<(Tag, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parse_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admin_msg_type: Option<String>,
}

impl Draft {
    pub(crate) fn new(msg_type: impl Into<String>) -> Self {
        Self {
            msg_type: msg_type.into(),
            ..Self::default()
        }
    }
}

/// A starter draft: the MsgType's required fields and one entry per required group.
#[must_use]
pub fn empty_draft(dictionary: &FixDictionary, msg_type: &str) -> Draft {
    let Some(schema) = message_schema(dictionary, msg_type) else {
        return Draft::new(msg_type);
    };
    Draft {
        msg_type: schema.msg_type.clone(),
        fields: schema
            .fields
            .iter()
            .filter(|f| f.is_starter)
            .map(|f| BuilderField::new(Tag::of(f.tag), ""))
            .collect(),
        groups: schema
            .groups
            .iter()
            .filter(|g| g.is_starter)
            .map(|g| BuilderGroup {
                counter_tag: Tag::of(g.counter_tag),
                entries: vec![empty_group_entry(g)],
            })
            .collect(),
        ..Draft::default()
    }
}

/// A starter entry: the delimiter first, then required fields and nested required groups.
#[must_use]
pub fn empty_group_entry(schema: &SchemaGroup) -> GroupEntry {
    let mut fields = Vec::new();
    let mut seen = HashSet::new();
    if let Some(delimiter) = schema.delimiter_tag {
        fields.push(BuilderField::new(Tag::of(delimiter), ""));
        seen.insert(delimiter);
    }
    for field in &schema.fields {
        if field.is_starter && seen.insert(field.tag) {
            fields.push(BuilderField::new(Tag::of(field.tag), ""));
        }
    }
    let groups = schema
        .groups
        .iter()
        .filter(|g| g.is_starter)
        .map(|g| BuilderGroup {
            counter_tag: Tag::of(g.counter_tag),
            entries: vec![empty_group_entry(g)],
        })
        .collect();
    GroupEntry {
        id: next_entry_id(),
        fields,
        groups,
    }
}

fn extras(fields: &[(String, String)]) -> Vec<BuilderField> {
    fields
        .iter()
        .map(|(tag, value)| BuilderField::extra(Tag(string_to_number(tag)), value.clone()))
        .collect()
}

/// A draft from raw wire or pipe-delimited text. Custom fields are kept, repeating groups
/// extracted, session envelope tags stripped (and reported), and missing required
/// starters added.
#[must_use]
pub fn hydrate_from_raw(raw: &str, dictionary: Option<&FixDictionary>) -> Draft {
    let trimmed = trim(raw);
    if trimmed.is_empty() {
        return Draft::default();
    }
    let raw_fields = match parse_draft_fields(trimmed, false) {
        Ok(fields) => fields,
        Err(e) => {
            return Draft {
                parse_error: Some(e),
                ..Draft::default()
            }
        }
    };

    let mut stripped = Vec::new();
    let mut msg_types = Vec::new();
    let mut body = Vec::new();
    for (tag_text, value) in raw_fields {
        let tag = Tag(string_to_number(&tag_text));
        if tag.is_envelope() {
            stripped.push((tag, value));
        } else if tag.is(35) {
            msg_types.push(value);
        } else {
            body.push((tag_text, value));
        }
    }

    let failed = |error: &str| Draft {
        stripped_envelope_fields: stripped.clone(),
        parse_error: Some(error.to_owned()),
        ..Draft::default()
    };
    let msg_type = match msg_types.as_slice() {
        [] => {
            return Draft {
                fields: extras(&body),
                ..failed("Message is missing MsgType tag 35.")
            }
        }
        [msg_type] => trim(msg_type).to_owned(),
        _ => return failed("Message contains more than one MsgType tag 35."),
    };
    if msg_type.is_empty() {
        return failed("MsgType cannot be empty.");
    }

    let category = dictionary
        .and_then(|d| d.message_by_msg_type(&msg_type))
        .map(|m| m.category.as_str());
    if is_admin_message_type(&msg_type) || category == Some("admin") {
        return Draft {
            stripped_envelope_fields: stripped,
            admin_msg_type: Some(msg_type),
            ..Draft::default()
        };
    }

    let Some((dictionary, schema)) =
        dictionary.and_then(|d| message_schema(d, &msg_type).map(|s| (d, s)))
    else {
        return Draft {
            msg_type,
            fields: extras(&body),
            stripped_envelope_fields: stripped,
            ..Draft::default()
        };
    };

    let mut wire = vec![("35".to_owned(), msg_type.clone())];
    wire.extend(body);
    let parsed = parse_for_display(&wire, dictionary);
    let nodes: Vec<Node> = parsed
        .nodes
        .into_iter()
        .filter(|n| !matches!(n, Node::Field(f) if f.tag == 35.0))
        .collect();
    let (fields, groups) = hydrate_scope(&nodes, schema.scope(), None);
    Draft {
        msg_type,
        fields,
        groups,
        stripped_envelope_fields: stripped,
        ..Draft::default()
    }
}

fn hydrate_scope(
    nodes: &[Node],
    scope: Scope<'_>,
    delimiter: Option<u32>,
) -> (Vec<BuilderField>, Vec<BuilderGroup>) {
    let mut matched: HashMap<Tag, &str> = HashMap::new();
    let mut extra_fields = Vec::new();
    let mut parsed_groups: HashMap<u32, &super::parsed::GroupNode> = HashMap::new();
    for node in nodes {
        match node {
            Node::Field(field) => {
                let tag = Tag(field.tag);
                if scope.field(tag).is_some() && !matched.contains_key(&tag) {
                    matched.insert(tag, &field.value);
                } else {
                    extra_fields.push(BuilderField::extra(tag, field.value.clone()));
                }
            }
            Node::Group(group) => {
                parsed_groups.insert(group.counter_tag, group);
            }
        }
    }

    let mut fields = Vec::new();
    let mut added = HashSet::new();
    if let Some(delimiter) = delimiter {
        fields.push(BuilderField::new(
            Tag::of(delimiter),
            matched
                .get(&Tag::of(delimiter))
                .copied()
                .unwrap_or_default(),
        ));
        added.insert(delimiter);
    }
    for field in scope.fields {
        if added.contains(&field.tag) {
            continue;
        }
        if let Some(value) = matched.get(&Tag::of(field.tag)) {
            fields.push(BuilderField::new(Tag::of(field.tag), *value));
            added.insert(field.tag);
        } else if field.is_starter {
            fields.push(BuilderField::new(Tag::of(field.tag), ""));
            added.insert(field.tag);
        }
    }
    fields.extend(extra_fields);

    let mut groups = Vec::new();
    for schema in scope.groups {
        match parsed_groups
            .get(&schema.counter_tag)
            .filter(|g| !g.entries.is_empty())
        {
            Some(parsed) => {
                let entries = parsed
                    .entries
                    .iter()
                    .map(|entry| {
                        let (fields, groups) = hydrate_scope(
                            &entry.nodes,
                            Scope {
                                fields: &schema.fields,
                                groups: &schema.groups,
                            },
                            schema.delimiter_tag,
                        );
                        GroupEntry {
                            id: next_entry_id(),
                            fields,
                            groups,
                        }
                    })
                    .collect();
                groups.push(BuilderGroup {
                    counter_tag: Tag::of(schema.counter_tag),
                    entries,
                });
            }
            None if schema.is_starter => {
                groups.push(BuilderGroup {
                    counter_tag: Tag::of(schema.counter_tag),
                    entries: vec![empty_group_entry(schema)],
                });
            }
            None => {}
        }
    }
    (fields, groups)
}

/// Moves a draft to another MsgType: shared non-empty values carry over (from fields and
/// groups), the new type's starters are added, unmatched non-empty fields stay as extras
/// and unmatched empty ones are dropped.
#[must_use]
pub fn change_msg_type(current: &Draft, next_msg_type: &str, dictionary: &FixDictionary) -> Draft {
    let Some(schema) = message_schema(dictionary, next_msg_type) else {
        return Draft {
            msg_type: next_msg_type.to_owned(),
            parse_error: None,
            admin_msg_type: None,
            ..current.clone()
        };
    };

    let mut top_level: HashMap<Tag, &str> = HashMap::new();
    let mut extra_order = Vec::new();
    for field in &current.fields {
        if !field.value.is_empty() && !top_level.contains_key(&field.tag) {
            top_level.insert(field.tag, &field.value);
            extra_order.push(field.tag);
        }
    }
    let mut any_tag = top_level.clone();
    let mut existing_groups: HashMap<Tag, &BuilderGroup> = HashMap::new();
    collect_non_empty(&current.groups, &mut any_tag, &mut existing_groups);

    let mut consumed = HashSet::new();
    let mut fields = Vec::new();
    for field in &schema.fields {
        let tag = Tag::of(field.tag);
        if let Some(value) = any_tag.get(&tag) {
            fields.push(BuilderField::new(tag, *value));
            consumed.insert(tag);
        } else if field.is_starter {
            fields.push(BuilderField::new(tag, ""));
        }
    }

    let mut groups = Vec::new();
    for group_schema in &schema.groups {
        let counter_tag = Tag::of(group_schema.counter_tag);
        let non_empty: Vec<&GroupEntry> = existing_groups
            .get(&counter_tag)
            .map(|g| {
                g.entries
                    .iter()
                    .filter(|e| has_non_empty_entry(e))
                    .collect()
            })
            .unwrap_or_default();
        if !non_empty.is_empty() {
            let entries: Vec<GroupEntry> = non_empty
                .into_iter()
                .map(|e| align_entry(e, group_schema))
                .collect();
            for field in entries.iter().flat_map(|e| &e.fields) {
                if !field.value.is_empty() {
                    consumed.insert(field.tag);
                }
            }
            groups.push(BuilderGroup {
                counter_tag,
                entries,
            });
        } else if group_schema.is_starter {
            let mut entry = empty_group_entry(group_schema);
            for field in &mut entry.fields {
                if let Some(value) = any_tag.get(&field.tag) {
                    field.value = (*value).to_owned();
                    consumed.insert(field.tag);
                }
            }
            groups.push(BuilderGroup {
                counter_tag,
                entries: vec![entry],
            });
        }
    }

    for tag in extra_order {
        if consumed.contains(&tag) {
            continue;
        }
        if let Some(value) = top_level.get(&tag).filter(|v| !v.is_empty()) {
            fields.push(BuilderField::extra(tag, *value));
        }
    }

    Draft {
        msg_type: schema.msg_type.clone(),
        fields,
        groups,
        stripped_envelope_fields: current.stripped_envelope_fields.clone(),
        parse_error: None,
        admin_msg_type: None,
    }
}

fn collect_non_empty<'a>(
    groups: &'a [BuilderGroup],
    values: &mut HashMap<Tag, &'a str>,
    by_counter: &mut HashMap<Tag, &'a BuilderGroup>,
) {
    for group in groups {
        by_counter.entry(group.counter_tag).or_insert(group);
        for entry in &group.entries {
            for field in &entry.fields {
                if !field.value.is_empty() {
                    values.entry(field.tag).or_insert(&field.value);
                }
            }
            collect_non_empty(&entry.groups, values, by_counter);
        }
    }
}

fn has_non_empty_entry(entry: &GroupEntry) -> bool {
    entry.fields.iter().any(|f| !f.value.is_empty())
        || entry
            .groups
            .iter()
            .any(|g| g.entries.iter().any(has_non_empty_entry))
}

fn align_entry(entry: &GroupEntry, schema: &SchemaGroup) -> GroupEntry {
    let mut existing: HashMap<Tag, &str> = HashMap::new();
    let mut extra_fields = Vec::new();
    for field in &entry.fields {
        if schema.field(field.tag).is_some() && !existing.contains_key(&field.tag) {
            existing.insert(field.tag, &field.value);
        } else if !field.value.is_empty() {
            extra_fields.push(BuilderField::extra(field.tag, field.value.clone()));
        }
    }

    let mut fields = Vec::new();
    let mut added = HashSet::new();
    if let Some(delimiter) = schema.delimiter_tag {
        fields.push(BuilderField::new(
            Tag::of(delimiter),
            existing
                .get(&Tag::of(delimiter))
                .copied()
                .unwrap_or_default(),
        ));
        added.insert(delimiter);
    }
    for field in &schema.fields {
        if added.contains(&field.tag) {
            continue;
        }
        if let Some(value) = existing.get(&Tag::of(field.tag)) {
            fields.push(BuilderField::new(Tag::of(field.tag), *value));
            added.insert(field.tag);
        } else if field.is_starter {
            fields.push(BuilderField::new(Tag::of(field.tag), ""));
            added.insert(field.tag);
        }
    }
    fields.extend(extra_fields);

    // `new Map(groups.map(...))`: the last group with a counter tag wins.
    let nested: HashMap<Tag, &BuilderGroup> =
        entry.groups.iter().map(|g| (g.counter_tag, g)).collect();
    let mut groups = Vec::new();
    for nested_schema in &schema.groups {
        let counter_tag = Tag::of(nested_schema.counter_tag);
        match nested
            .get(&counter_tag)
            .filter(|g| g.entries.iter().any(has_non_empty_entry))
        {
            Some(existing) => groups.push(BuilderGroup {
                counter_tag,
                entries: existing
                    .entries
                    .iter()
                    .filter(|e| has_non_empty_entry(e))
                    .map(|e| align_entry(e, nested_schema))
                    .collect(),
            }),
            None if nested_schema.is_starter => {
                groups.push(BuilderGroup {
                    counter_tag,
                    entries: vec![empty_group_entry(nested_schema)],
                });
            }
            None => {}
        }
    }

    let id = if entry.id.is_empty() {
        next_entry_id()
    } else {
        entry.id.clone()
    };
    GroupEntry { id, fields, groups }
}

/// A clean pipe-delimited FIX body: `35=<msgType>` first, empty fields and entries left
/// out, group counters computed, dictionary wire order kept.
#[must_use]
pub fn serialize(draft: &Draft, dictionary: Option<&FixDictionary>) -> String {
    let msg_type = trim(&draft.msg_type);
    if msg_type.is_empty() {
        return String::new();
    }
    let mut pairs: Vec<(Tag, String)> = vec![(Tag::of(35), msg_type.to_owned())];
    match dictionary.and_then(|d| message_schema(d, msg_type)) {
        None => {
            for field in draft
                .fields
                .iter()
                .filter(|f| !f.value.is_empty() && !f.tag.is(35))
            {
                pairs.push((field.tag, field.value.clone()));
            }
            for group in &draft.groups {
                append_group_pairs(group, None, &mut pairs);
            }
        }
        Some(schema) => {
            let mut by_tag: HashMap<Tag, Vec<&BuilderField>> = HashMap::new();
            let mut extra_fields = Vec::new();
            for field in draft.fields.iter().filter(|f| !f.tag.is(35)) {
                if !field.is_extra && schema.scope().field(field.tag).is_some() {
                    by_tag.entry(field.tag).or_default().push(field);
                } else {
                    extra_fields.push(field);
                }
            }
            let mut by_counter: HashMap<Tag, &BuilderGroup> = HashMap::new();
            let mut extra_groups = Vec::new();
            for group in &draft.groups {
                if schema
                    .groups
                    .iter()
                    .any(|g| group.counter_tag.is(g.counter_tag))
                {
                    by_counter.insert(group.counter_tag, group);
                } else {
                    extra_groups.push(group);
                }
            }
            for slot in &schema.ordered_slots {
                match *slot {
                    Slot::Field { tag } => {
                        for field in by_tag
                            .get(&Tag::of(tag))
                            .into_iter()
                            .flatten()
                            .filter(|f| !f.value.is_empty())
                        {
                            pairs.push((field.tag, field.value.clone()));
                        }
                    }
                    Slot::Group { counter_tag } => {
                        if let Some(group) = by_counter.get(&Tag::of(counter_tag)) {
                            let group_schema =
                                schema.groups.iter().find(|g| g.counter_tag == counter_tag);
                            append_group_pairs(group, group_schema, &mut pairs);
                        }
                    }
                }
            }
            for group in extra_groups {
                append_group_pairs(group, None, &mut pairs);
            }
            for field in extra_fields.into_iter().filter(|f| !f.value.is_empty()) {
                pairs.push((field.tag, field.value.clone()));
            }
        }
    }
    pairs
        .iter()
        .map(|(tag, value)| format!("{tag}={value}"))
        .collect::<Vec<_>>()
        .join("|")
}

fn append_group_pairs(
    group: &BuilderGroup,
    schema: Option<&SchemaGroup>,
    pairs: &mut Vec<(Tag, String)>,
) {
    let mut entries: Vec<Vec<(Tag, String)>> = Vec::new();
    for entry in &group.entries {
        let mut entry_pairs = Vec::new();
        match schema {
            None => {
                for field in entry.fields.iter().filter(|f| !f.value.is_empty()) {
                    entry_pairs.push((field.tag, field.value.clone()));
                }
                for nested in &entry.groups {
                    append_group_pairs(nested, None, &mut entry_pairs);
                }
            }
            Some(schema) => {
                let mut by_tag: HashMap<Tag, Vec<&BuilderField>> = HashMap::new();
                let mut extra_fields = Vec::new();
                for field in &entry.fields {
                    if !field.is_extra && schema.field(field.tag).is_some() {
                        by_tag.entry(field.tag).or_default().push(field);
                    } else {
                        extra_fields.push(field);
                    }
                }
                let nested: HashMap<Tag, &BuilderGroup> =
                    entry.groups.iter().map(|g| (g.counter_tag, g)).collect();

                // The delimiter goes strictly first.
                let mut emitted_delimiter = None;
                if let Some(delimiter) = schema.delimiter_tag {
                    if let Some(list) = by_tag.get(&Tag::of(delimiter)) {
                        for field in list.iter().filter(|f| !f.value.is_empty()) {
                            entry_pairs.push((field.tag, field.value.clone()));
                        }
                        emitted_delimiter = Some(delimiter);
                    }
                }
                for slot in &schema.ordered_slots {
                    match *slot {
                        Slot::Field { tag } => {
                            if emitted_delimiter == Some(tag) {
                                continue;
                            }
                            for field in by_tag
                                .get(&Tag::of(tag))
                                .into_iter()
                                .flatten()
                                .filter(|f| !f.value.is_empty())
                            {
                                entry_pairs.push((field.tag, field.value.clone()));
                            }
                        }
                        Slot::Group { counter_tag } => {
                            if let Some(group) = nested.get(&Tag::of(counter_tag)) {
                                append_group_pairs(
                                    group,
                                    schema.group(Tag::of(counter_tag)),
                                    &mut entry_pairs,
                                );
                            }
                        }
                    }
                }
                for field in extra_fields.into_iter().filter(|f| !f.value.is_empty()) {
                    entry_pairs.push((field.tag, field.value.clone()));
                }
            }
        }
        if !entry_pairs.is_empty() {
            entries.push(entry_pairs);
        }
    }
    if entries.is_empty() {
        return;
    }
    pairs.push((group.counter_tag, entries.len().to_string()));
    pairs.extend(entries.into_iter().flatten());
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationIssue {
    pub tag: u32,
    pub name: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Validation {
    pub blocking_error: Option<String>,
    pub missing_required: Vec<ValidationIssue>,
    pub delimiter_warnings: Vec<ValidationIssue>,
}

impl Validation {
    fn blocked(error: &str) -> Self {
        Self {
            blocking_error: Some(error.to_owned()),
            missing_required: Vec::new(),
            delimiter_warnings: Vec::new(),
        }
    }
}

/// Blocking protocol errors (as raw mode reports them) and dictionary warnings: missing
/// required fields, empty required groups, entries without their delimiter.
#[must_use]
pub fn validate(draft: &Draft, dictionary: Option<&FixDictionary>) -> Validation {
    if let Some(error) = &draft.parse_error {
        return Validation::blocked(error);
    }
    if draft.admin_msg_type.is_some() {
        return Validation::blocked(
            "Administrative FIX messages are managed automatically by the session.",
        );
    }
    if trim(&draft.msg_type).is_empty() {
        return Validation::blocked("Select a MsgType (tag 35) before sending.");
    }

    let mut validation = Validation {
        blocking_error: validate_draft(&serialize(draft, dictionary)),
        missing_required: Vec::new(),
        delimiter_warnings: Vec::new(),
    };
    let Some(schema) = dictionary.and_then(|d| message_schema(d, &draft.msg_type)) else {
        return validation;
    };

    let filled: HashSet<Tag> = draft
        .fields
        .iter()
        .filter(|f| !trim(&f.value).is_empty())
        .map(|f| f.tag)
        .collect();
    let by_counter: HashMap<Tag, &BuilderGroup> =
        draft.groups.iter().map(|g| (g.counter_tag, g)).collect();

    for field in schema.fields.iter().filter(|f| f.is_starter) {
        if filled.contains(&Tag::of(field.tag)) {
            continue;
        }
        // A field promoted from a required component (55 Symbol in Instrument): any
        // filled member of that component satisfies it.
        if field.reqd != Reqd::Y {
            if let Some(component) = &field.required_component {
                let tags = schema
                    .required_component_tags
                    .iter()
                    .find(|(name, _)| name == component)
                    .map(|(_, tags)| tags);
                if tags.is_some_and(|tags| tags.iter().any(|t| filled.contains(&Tag::of(*t)))) {
                    continue;
                }
            }
        }
        let reason = if field.reqd == Reqd::Y {
            "Required field is empty".to_owned()
        } else {
            trim(&format!(
                "Required component {} has no fields filled",
                field.required_component.as_deref().unwrap_or_default()
            ))
            .to_owned()
        };
        validation.missing_required.push(ValidationIssue {
            tag: field.tag,
            name: field.name.clone(),
            reason,
            context: None,
        });
    }

    for group in &schema.groups {
        validate_group(
            group,
            by_counter.get(&Tag::of(group.counter_tag)).copied(),
            &mut validation,
            None,
        );
    }
    validation
}

fn validate_group(
    schema: &SchemaGroup,
    state: Option<&BuilderGroup>,
    validation: &mut Validation,
    parent: Option<&str>,
) {
    let entries = state.map(|g| g.entries.as_slice()).unwrap_or_default();
    if schema.is_starter && !entries.iter().any(has_non_empty_entry) {
        validation.missing_required.push(ValidationIssue {
            tag: schema.counter_tag,
            name: schema.name.clone(),
            reason: "Required repeating group has no filled entries".into(),
            context: parent.map(str::to_owned),
        });
        return;
    }
    for (index, entry) in entries.iter().enumerate() {
        if !has_non_empty_entry(entry) {
            continue;
        }
        let context = match parent {
            Some(parent) => format!("{parent} › {}[{}]", schema.name, index + 1),
            None => format!("{}[{}]", schema.name, index + 1),
        };
        let filled: HashSet<Tag> = entry
            .fields
            .iter()
            .filter(|f| !trim(&f.value).is_empty())
            .map(|f| f.tag)
            .collect();

        if let Some(delimiter) = schema
            .delimiter_tag
            .filter(|d| !filled.contains(&Tag::of(*d)))
        {
            validation.delimiter_warnings.push(ValidationIssue {
                tag: delimiter,
                name: schema
                    .field(Tag::of(delimiter))
                    .map_or_else(|| format!("Tag {delimiter}"), |f| f.name.clone()),
                reason: "Group delimiter field must be populated first for valid FIX framing"
                    .into(),
                context: Some(context.clone()),
            });
        }
        for field in schema
            .fields
            .iter()
            .filter(|f| f.reqd == Reqd::Y && !filled.contains(&Tag::of(f.tag)))
        {
            validation.missing_required.push(ValidationIssue {
                tag: field.tag,
                name: field.name.clone(),
                reason: "Required group field is empty".into(),
                context: Some(context.clone()),
            });
        }
        let nested: HashMap<Tag, &BuilderGroup> =
            entry.groups.iter().map(|g| (g.counter_tag, g)).collect();
        for nested_schema in &schema.groups {
            validate_group(
                nested_schema,
                nested.get(&Tag::of(nested_schema.counter_tag)).copied(),
                validation,
                Some(&context),
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Adding members
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AddableKind {
    Field,
    Group,
    CustomTag,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddableMember {
    pub kind: AddableKind,
    pub tag: Tag,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reqd: Option<Reqd>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub component_path: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub from_schema: bool,
}

fn score_field_search(
    tag: u32,
    name: &str,
    component_path: Option<&str>,
    raw_query: &str,
    lower_query: &str,
) -> i32 {
    if raw_query.is_empty() {
        return 100;
    }
    let tag_text = tag.to_string();
    let name = name.to_lowercase();
    let component = component_path.unwrap_or_default().to_lowercase();
    if tag_text == raw_query {
        1000
    } else if tag_text.starts_with(raw_query) {
        800
    } else if name == lower_query {
        900
    } else if name.starts_with(lower_query) {
        700
    } else if name.contains(lower_query) {
        500
    } else if component.contains(lower_query) {
        300
    } else if tag_text.contains(raw_query) {
        250
    } else {
        -1
    }
}

/// Unused fields and groups that can be added to a message or entry scope, plus global
/// dictionary tags and a custom numeric tag, best first (at most 60).
#[must_use]
pub fn search_addable_members(
    scope: Scope<'_>,
    dictionary: &FixDictionary,
    existing_field_tags: &HashSet<Tag>,
    existing_group_tags: &HashSet<Tag>,
    query: &str,
) -> Vec<AddableMember> {
    let trimmed = trim(query);
    let lower = trimmed.to_lowercase();
    let mut options: Vec<(AddableMember, i32)> = Vec::new();
    let mut seen: HashSet<u32> = HashSet::new();
    let definition = |tag: u32| dictionary.field_by_tag(tag);

    for field in scope.fields {
        if existing_field_tags.contains(&Tag::of(field.tag)) || seen.contains(&field.tag) {
            continue;
        }
        let score = score_field_search(
            field.tag,
            &field.name,
            field.component_path.as_deref(),
            trimmed,
            &lower,
        );
        if score < 0 {
            continue;
        }
        seen.insert(field.tag);
        let boost = match field.reqd {
            Reqd::Y => 80,
            Reqd::C => 50,
            Reqd::N => 20,
        };
        options.push((
            AddableMember {
                kind: AddableKind::Field,
                tag: Tag::of(field.tag),
                name: field.name.clone(),
                reqd: Some(field.reqd),
                component_path: field.component_path.clone(),
                kind_name: definition(field.tag).map(|d| d.kind.clone()),
                description: definition(field.tag).and_then(|d| d.description.clone()),
                from_schema: true,
            },
            score + boost,
        ));
    }

    for group in scope.groups {
        if existing_group_tags.contains(&Tag::of(group.counter_tag))
            || seen.contains(&group.counter_tag)
        {
            continue;
        }
        let score = score_field_search(
            group.counter_tag,
            &group.name,
            group.component_path.as_deref(),
            trimmed,
            &lower,
        );
        if score < 0 {
            continue;
        }
        seen.insert(group.counter_tag);
        let boost = match group.reqd {
            Reqd::Y => 85,
            Reqd::C => 55,
            Reqd::N => 25,
        };
        options.push((
            AddableMember {
                kind: AddableKind::Group,
                tag: Tag::of(group.counter_tag),
                name: group.name.clone(),
                reqd: Some(group.reqd),
                component_path: group.component_path.clone(),
                kind_name: Some("NumInGroup".into()),
                description: definition(group.counter_tag).and_then(|d| d.description.clone()),
                from_schema: true,
            },
            score + boost,
        ));
    }

    // With a query, global dictionary fields too (optional header tags such as 50
    // SenderSubID).
    if !trimmed.is_empty() {
        for field in dictionary.fields() {
            let tag = Tag::of(field.tag);
            if field.tag == 35
                || tag.is_envelope()
                || existing_field_tags.contains(&tag)
                || existing_group_tags.contains(&tag)
                || seen.contains(&field.tag)
            {
                continue;
            }
            let score = score_field_search(field.tag, &field.name, None, trimmed, &lower);
            if score < 0 {
                continue;
            }
            seen.insert(field.tag);
            options.push((
                AddableMember {
                    kind: AddableKind::Field,
                    tag,
                    name: field.name.clone(),
                    reqd: None,
                    component_path: None,
                    kind_name: Some(field.kind.clone()),
                    description: field.description.clone(),
                    from_schema: false,
                },
                score - 40,
            ));
        }
    }

    // A custom numeric tag (proprietary broker tags 5000+).
    if is_digits(trimmed) {
        let tag = Tag(string_to_number(trimmed));
        let known = super::dictionary::tag_number(tag.0).is_some_and(|t| seen.contains(&t));
        if tag.0 > 0.0
            && !tag.is(35)
            && !tag.is_envelope()
            && !existing_field_tags.contains(&tag)
            && !existing_group_tags.contains(&tag)
            && !known
        {
            options.push((
                AddableMember {
                    kind: AddableKind::CustomTag,
                    tag,
                    name: format!("Custom tag {tag}"),
                    reqd: None,
                    component_path: None,
                    kind_name: None,
                    description: None,
                    from_schema: false,
                },
                900,
            ));
        }
    }

    options.sort_by(|(a, x), (b, y)| y.cmp(x).then_with(|| a.tag.0.total_cmp(&b.tag.0)));
    options
        .into_iter()
        .take(60)
        .map(|(option, _)| option)
        .collect()
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvelopeField {
    pub tag: u32,
    pub name: &'static str,
    pub section: &'static str,
    pub effective_value: String,
    pub is_auto_generated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pasted_value: Option<String>,
}

/// The read-only preview of the header and trailer fields the session writes itself.
#[must_use]
pub fn envelope_preview(
    begin_string: &str,
    sender_comp_id: &str,
    target_comp_id: &str,
    stripped: &[(Tag, String)],
) -> Vec<EnvelopeField> {
    let pasted = |tag: u32| {
        stripped
            .iter()
            .find(|(t, _)| t.is(tag))
            .map(|(_, v)| v.clone())
    };
    let or = |value: &str, fallback: &str| {
        if value.is_empty() {
            fallback.to_owned()
        } else {
            value.to_owned()
        }
    };
    let field = |tag, name, section, effective_value, is_auto_generated| EnvelopeField {
        tag,
        name,
        section,
        effective_value,
        is_auto_generated,
        pasted_value: pasted(tag),
    };
    vec![
        field(
            8,
            "BeginString",
            "header",
            or(begin_string, "FIX.4.4"),
            false,
        ),
        field(9, "BodyLength", "header", "auto-calculated".into(), true),
        field(
            49,
            "SenderCompID",
            "header",
            or(sender_comp_id, "(unset)"),
            false,
        ),
        field(
            56,
            "TargetCompID",
            "header",
            or(target_comp_id, "(unset)"),
            false,
        ),
        field(34, "MsgSeqNum", "header", "auto-incremented".into(), true),
        field(52, "SendingTime", "header", "auto UTC on send".into(), true),
        field(10, "CheckSum", "trailer", "auto mod-256".into(), true),
    ]
}

const ID_LIKE_TAGS: [f64; 19] = [
    11.0, 41.0, 66.0, 70.0, 117.0, 131.0, 262.0, 320.0, 322.0, 335.0, 514.0, 526.0, 568.0, 571.0,
    584.0, 644.0, 690.0, 710.0, 790.0,
];

/// Whether a field gets the one-click unique id generator.
#[must_use]
pub fn is_id_like_field(tag: f64, name: Option<&str>) -> bool {
    ID_LIKE_TAGS.contains(&tag)
        || name.is_some_and(|name| {
            ["ReqID", "OrdID", "ReportID", "QuoteID", "AllocID", "ListID"]
                .iter()
                .any(|suffix| ends_with_ignore_ascii_case(name, suffix))
        })
}

/// The quick-fill kind of a temporal datatype.
#[must_use]
pub fn temporal_kind(kind: Option<&str>) -> Option<&'static str> {
    match kind? {
        "UTCTimestamp" => Some("timestamp"),
        "UTCDateOnly" | "UTCDate" | "LocalMktDate" => Some("date"),
        "UTCTimeOnly" => Some("time"),
        _ => None,
    }
}

/// The input placeholder for a field.
#[must_use]
pub fn field_placeholder(definition: Option<&FieldDefinition>) -> String {
    let Some(definition) = definition else {
        return "Value or {{VAR}}".into();
    };
    if let Some(first) = definition.enums().first() {
        return format!("Select or type (e.g. {})", first.value);
    }
    let kind = definition.kind.as_str();
    match kind {
        "UTCTimestamp" => "YYYYMMDD-HH:MM:SS.sss".into(),
        "UTCDateOnly" | "UTCDate" | "LocalMktDate" => "YYYYMMDD".into(),
        "UTCTimeOnly" => "HH:MM:SS.sss".into(),
        "MonthYear" => "YYYYMM".into(),
        "Boolean" => "Y or N".into(),
        "Price" | "PriceOffset" | "Amt" | "Qty" | "float" | "Percentage" => {
            format!("{kind} (e.g. 10.5)")
        }
        "int" | "SeqNum" | "Length" | "NumInGroup" => format!("{kind} (e.g. 1)"),
        "Currency" => "ISO 4217 (e.g. USD)".into(),
        "" => "String or {{VAR}}".into(),
        _ => format!("{kind} or {{{{VAR}}}}"),
    }
}

/// A short summary of a builder group entry row.
#[must_use]
pub fn entry_summary(entry: &GroupEntry, dictionary: Option<&FixDictionary>) -> String {
    let mut parts = Vec::new();
    for field in &entry.fields {
        let raw = trim(&field.value);
        if raw.is_empty() {
            continue;
        }
        let enum_value = dictionary
            .and_then(|d| d.field_by_number(field.tag.0))
            .and_then(|d| d.enum_value(raw));
        parts.push(match enum_value {
            Some(value) => format!("{raw} · {}", underscores_to_spaces(&value.name)),
            None => raw.to_owned(),
        });
        if parts.len() >= 3 {
            break;
        }
    }
    if parts.is_empty() {
        "Empty entry".into()
    } else {
        parts.join(" · ")
    }
}
