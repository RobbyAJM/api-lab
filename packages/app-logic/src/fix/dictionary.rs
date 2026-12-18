//! Dictionary-backed FIX metadata: the bundled QuickFIX / FIX Repository dictionaries
//! (`apps/desktop/src/data/fix/*.json`) indexed for lookups by tag, name and MsgType,
//! with message scopes (which tags and repeating groups a message holds) built on demand.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use serde::{Deserialize, Serialize};

use crate::js::json::{JsMap, Value};

/// Whether a member is required: `Y`es, `N`o or `C`onditionally.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Reqd {
    Y,
    N,
    C,
}

impl Reqd {
    /// The requirement of a member inside a parent with requirement `self`.
    #[must_use]
    pub fn combine(self, child: Reqd) -> Reqd {
        match (self, child) {
            (Reqd::Y, child) => child,
            (Reqd::C, Reqd::N) | (Reqd::N, _) => Reqd::N,
            (Reqd::C, _) => Reqd::C,
        }
    }

    /// The stronger of two requirements.
    #[must_use]
    pub fn max(self, other: Reqd) -> Reqd {
        match (self, other) {
            (Reqd::Y, _) | (_, Reqd::Y) => Reqd::Y,
            (Reqd::C, _) | (_, Reqd::C) => Reqd::C,
            _ => Reqd::N,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EnumValue {
    pub value: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDefinition {
    pub tag: u32,
    pub name: String,
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<EnumValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_group_counter: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length_field: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

impl FieldDefinition {
    #[must_use]
    pub fn enums(&self) -> &[EnumValue] {
        self.enum_values.as_deref().unwrap_or_default()
    }

    #[must_use]
    pub fn enum_value(&self, raw: &str) -> Option<&EnumValue> {
        self.enums().iter().find(|e| e.value == raw)
    }

    #[must_use]
    pub fn group_counter(&self) -> bool {
        self.is_group_counter == Some(true)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Member {
    Field {
        tag: u32,
        reqd: Reqd,
    },
    Component {
        name: String,
        reqd: Reqd,
    },
    Group {
        #[serde(rename = "counterTag")]
        counter_tag: u32,
        reqd: Reqd,
        members: Vec<Member>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ComponentDefinition {
    pub name: String,
    pub members: Vec<Member>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDefinition {
    pub name: String,
    pub msg_type: String,
    pub category: String,
    pub members: Vec<Member>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryData {
    pub version: String,
    pub begin_string: String,
    #[serde(default)]
    pub datatypes: JsMap<Value>,
    pub fields: JsMap<FieldDefinition>,
    #[serde(default)]
    pub components: JsMap<ComponentDefinition>,
    pub messages: Vec<MessageDefinition>,
}

/// The tags and repeating groups that may appear directly in a message or group entry.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Scope {
    pub direct_tags: HashSet<u32>,
    pub groups: HashMap<u32, Rc<GroupScope>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GroupScope {
    pub scope: Scope,
    pub counter_tag: u32,
    pub delimiter_tag: Option<u32>,
    /// The group member as the dictionary defines it.
    pub definition: Member,
}

/// A runtime index over one FIX dictionary.
#[derive(Debug)]
pub struct FixDictionary {
    pub data: DictionaryData,
    /// Field index by tag (a later duplicate replaces an earlier one, like `Map#set`).
    fields_by_tag: HashMap<u32, usize>,
    /// Tags in first-insertion order, as a `Map` iterates them.
    field_order: Vec<u32>,
    messages_by_type: HashMap<String, usize>,
    pub header_tags: HashSet<u32>,
    pub trailer_tags: HashSet<u32>,
    scope_cache: RefCell<HashMap<String, Option<Rc<Scope>>>>,
    /// Builder schemas by MsgType, owned by [`super::builder`].
    pub(crate) schema_cache: RefCell<HashMap<String, Option<Rc<super::builder::MessageSchema>>>>,
}

const MAX_DEPTH: usize = 32;

impl FixDictionary {
    /// Parses a dictionary JSON document.
    ///
    /// # Errors
    /// When the document is not a FIX dictionary.
    pub fn from_json(text: &str) -> Result<Self, String> {
        let data: DictionaryData =
            serde_json::from_str(text).map_err(|e| format!("Invalid FIX dictionary: {e}"))?;
        Ok(Self::new(data))
    }

    #[must_use]
    pub fn new(data: DictionaryData) -> Self {
        let mut fields_by_tag = HashMap::new();
        let mut field_order = Vec::new();
        for (i, field) in data.fields.values().enumerate() {
            if fields_by_tag.insert(field.tag, i).is_none() {
                field_order.push(field.tag);
            }
        }
        let mut messages_by_type = HashMap::new();
        for (i, message) in data.messages.iter().enumerate() {
            messages_by_type
                .entry(message.msg_type.clone())
                .or_insert(i);
        }
        let mut dictionary = Self {
            data,
            fields_by_tag,
            field_order,
            messages_by_type,
            header_tags: HashSet::new(),
            trailer_tags: HashSet::new(),
            scope_cache: RefCell::new(HashMap::new()),
            schema_cache: RefCell::new(HashMap::new()),
        };
        dictionary.collect_envelope_tags();
        dictionary
    }

    #[must_use]
    pub fn version(&self) -> &str {
        &self.data.version
    }

    #[must_use]
    pub fn begin_string(&self) -> &str {
        &self.data.begin_string
    }

    /// Every field, in the order `fieldsByTag.values()` yields them.
    pub fn fields(&self) -> impl Iterator<Item = &FieldDefinition> {
        self.field_order
            .iter()
            .filter_map(|tag| self.field_by_tag(*tag))
    }

    #[must_use]
    pub fn field_by_tag(&self, tag: u32) -> Option<&FieldDefinition> {
        self.fields_by_tag
            .get(&tag)
            .and_then(|&i| self.data.fields.value_at(i))
    }

    /// `fieldByTag(Number(tag))`: only integral tags have a definition.
    #[must_use]
    pub fn field_by_number(&self, tag: f64) -> Option<&FieldDefinition> {
        tag_number(tag).and_then(|t| self.field_by_tag(t))
    }

    #[must_use]
    pub fn message_by_msg_type(&self, msg_type: &str) -> Option<&MessageDefinition> {
        self.messages_by_type
            .get(msg_type)
            .map(|&i| &self.data.messages[i])
    }

    #[must_use]
    pub fn component_by_name(&self, name: &str) -> Option<&ComponentDefinition> {
        self.data.components.get(name)
    }

    /// The datatype's description for a field.
    #[must_use]
    pub fn datatype_description(&self, field: &FieldDefinition) -> Option<String> {
        self.data
            .datatypes
            .get(&field.kind)
            .and_then(|d| d.get("description"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    }

    /// The (cached) top-level scope of a message.
    #[must_use]
    pub fn message_scope(&self, msg_type: &str) -> Option<Rc<Scope>> {
        if let Some(cached) = self.scope_cache.borrow().get(msg_type) {
            return cached.clone();
        }
        let scope = self
            .message_by_msg_type(msg_type)
            .map(|m| Rc::new(self.build_scope(&m.members, &mut HashSet::new(), 0)));
        self.scope_cache
            .borrow_mut()
            .insert(msg_type.to_owned(), scope.clone());
        scope
    }

    /// The first wire tag of a repeating-group entry.
    #[must_use]
    pub fn group_delimiter(&self, members: &[Member]) -> Option<u32> {
        self.first_wire_tag(members, &mut HashSet::new(), 0)
    }

    fn build_scope(&self, members: &[Member], seen: &mut HashSet<String>, depth: usize) -> Scope {
        let mut scope = Scope::default();
        if depth > MAX_DEPTH {
            return scope;
        }
        for member in members {
            match member {
                Member::Field { tag, .. } => {
                    scope.direct_tags.insert(*tag);
                }
                Member::Group {
                    counter_tag,
                    members: group_members,
                    ..
                } => {
                    scope.direct_tags.insert(*counter_tag);
                    let nested = self.build_scope(group_members, &mut seen.clone(), depth + 1);
                    scope.groups.insert(
                        *counter_tag,
                        Rc::new(GroupScope {
                            scope: nested,
                            counter_tag: *counter_tag,
                            delimiter_tag: self.group_delimiter(group_members),
                            definition: member.clone(),
                        }),
                    );
                }
                Member::Component { name, .. } => {
                    if seen.contains(name) {
                        continue;
                    }
                    let Some(component) = self.component_by_name(name) else {
                        continue;
                    };
                    seen.insert(name.clone());
                    let expanded = self.build_scope(&component.members, seen, depth + 1);
                    scope.direct_tags.extend(expanded.direct_tags);
                    scope.groups.extend(expanded.groups);
                    for child in &component.members {
                        if let Member::Group { counter_tag, .. } = child {
                            scope.direct_tags.insert(*counter_tag);
                        }
                    }
                }
            }
        }
        scope
    }

    fn first_wire_tag(
        &self,
        members: &[Member],
        seen: &mut HashSet<String>,
        depth: usize,
    ) -> Option<u32> {
        if depth > MAX_DEPTH {
            return None;
        }
        for member in members {
            match member {
                Member::Field { tag, .. } => return Some(*tag),
                Member::Group { counter_tag, .. } => return Some(*counter_tag),
                Member::Component { name, .. } => {
                    if seen.contains(name) {
                        continue;
                    }
                    let Some(component) = self.component_by_name(name) else {
                        continue;
                    };
                    seen.insert(name.clone());
                    if let Some(tag) = self.first_wire_tag(&component.members, seen, depth + 1) {
                        return Some(tag);
                    }
                }
            }
        }
        None
    }

    fn collect_envelope_tags(&mut self) {
        let mut header = HashSet::new();
        let mut trailer = HashSet::new();
        for message in &self.data.messages {
            if let Some(Member::Component { name, .. }) = message.members.first() {
                if is_header_component(name) {
                    self.collect_component_tags(name, &mut header, &mut HashSet::new());
                }
            }
            if let Some(Member::Component { name, .. }) = message.members.last() {
                if is_trailer_component(name) {
                    self.collect_component_tags(name, &mut trailer, &mut HashSet::new());
                }
            }
        }
        self.header_tags = header;
        self.trailer_tags = trailer;
    }

    fn collect_component_tags(
        &self,
        name: &str,
        target: &mut HashSet<u32>,
        seen: &mut HashSet<String>,
    ) {
        if seen.contains(name) {
            return;
        }
        let Some(component) = self.component_by_name(name) else {
            return;
        };
        seen.insert(name.to_owned());
        collect_member_tags(&component.members, target);
        for member in &component.members {
            if let Member::Component { name, .. } = member {
                self.collect_component_tags(name, target, seen);
            }
        }
    }
}

/// An integral tag number as a dictionary key.
#[must_use]
pub fn tag_number(tag: f64) -> Option<u32> {
    (tag.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(&tag)).then_some(tag as u32)
}

fn collect_member_tags(members: &[Member], target: &mut HashSet<u32>) {
    for member in members {
        match member {
            Member::Field { tag, .. } => {
                target.insert(*tag);
            }
            Member::Group {
                counter_tag,
                members,
                ..
            } => {
                target.insert(*counter_tag);
                collect_member_tags(members, target);
            }
            Member::Component { .. } => {}
        }
    }
}

fn contains_ci(name: &str, needle: &str) -> bool {
    name.to_lowercase().contains(needle)
}

/// `/standard.*header|message header/i`
fn is_header_component(name: &str) -> bool {
    matches_standard(name, "header")
}

/// `/standard.*trailer|message trailer/i`
fn is_trailer_component(name: &str) -> bool {
    matches_standard(name, "trailer")
}

fn matches_standard(name: &str, part: &str) -> bool {
    let lower = name.to_lowercase();
    let standard = lower
        .find("standard")
        .is_some_and(|i| lower[i + "standard".len()..].contains(part));
    standard || contains_ci(name, &format!("message {part}"))
}

/// `/standard.*header|message header|standard.*trailer|message trailer/i`
#[must_use]
pub fn is_envelope_component(name: &str) -> bool {
    is_header_component(name) || is_trailer_component(name)
}

thread_local! {
    static REGISTRY: RefCell<Vec<Rc<FixDictionary>>> = const { RefCell::new(Vec::new()) };
}

/// Keeps a dictionary for later calls and returns its handle.
#[must_use]
pub fn register(dictionary: FixDictionary) -> u32 {
    REGISTRY.with(|r| {
        let mut r = r.borrow_mut();
        r.push(Rc::new(dictionary));
        u32::try_from(r.len() - 1).unwrap_or(u32::MAX)
    })
}

/// The dictionary behind a handle (a negative handle means none).
#[must_use]
pub fn lookup(handle: i32) -> Option<Rc<FixDictionary>> {
    let index = usize::try_from(handle).ok()?;
    REGISTRY.with(|r| r.borrow().get(index).cloned())
}
