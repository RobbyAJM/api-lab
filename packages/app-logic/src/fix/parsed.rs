//! The parsed-message inspector: ordered wire fields become a display tree with
//! dictionary names, repeating groups, entry summaries and warnings. Wire order is kept.

use std::rc::Rc;

use serde::{Deserialize, Serialize};

use super::dictionary::{
    tag_number, EnumValue, FieldDefinition, FixDictionary, GroupScope, Member,
};
use super::text::{is_digits, split_camel_case, words_from_identifier};
use crate::js::number::{is_safe_integer, string_to_number, to_js_string};
use crate::js::trim;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Section {
    Header,
    Body,
    Trailer,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldNode {
    /// `Number(tagText)`, or 0 for a field whose tag is not a positive integer.
    pub tag: f64,
    pub tag_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub value: String,
    pub section: Section,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_index: Option<usize>,
    pub source_index: usize,
    pub warnings: Vec<String>,
    /// The tag has a dictionary definition (the TypeScript wrapper attaches it).
    #[serde(skip)]
    pub defined: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GroupEntry {
    pub index: usize,
    pub nodes: Vec<Node>,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupNode {
    pub counter_tag: u32,
    pub tag_text: String,
    pub name: String,
    pub count_value: String,
    pub declared_count: Option<f64>,
    pub actual_count: usize,
    pub entries: Vec<GroupEntry>,
    pub definition: Member,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delimiter_tag: Option<u32>,
    pub section: Section,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Node {
    Field(FieldNode),
    Group(GroupNode),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedMessage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub begin_string: Option<String>,
    pub msg_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_name: Option<String>,
    pub dictionary_version: String,
    pub nodes: Vec<Node>,
    pub warnings: Vec<String>,
    pub field_count: usize,
    pub group_count: usize,
}

/// Where the parser is: the message itself or an open repeating group.
struct GroupFrame {
    scope: Rc<GroupScope>,
    group: GroupNode,
    /// The entry being filled, as an index into `group.entries`.
    entry: Option<usize>,
    /// Where the group sits in its parent's nodes. The TypeScript added a group to its
    /// parent when it opened, so a field placed in the message while it was open (an
    /// invalid tag) comes after it.
    slot: usize,
}

struct Parser<'a> {
    dictionary: &'a FixDictionary,
    warnings: Vec<String>,
}

/// Builds the display tree for the ordered wire fields of one message.
#[must_use]
pub fn parse_for_display(fields: &[(String, String)], dictionary: &FixDictionary) -> ParsedMessage {
    let last = |tag: &str| {
        fields
            .iter()
            .rev()
            .find(|(t, _)| t == tag)
            .map(|(_, v)| v.as_str())
    };
    let msg_type = last("35").unwrap_or_default().to_owned();
    let begin_string = Some(
        last("8")
            .filter(|v| !v.is_empty())
            .unwrap_or(dictionary.begin_string())
            .to_owned(),
    );
    let mut parser = Parser {
        dictionary,
        warnings: Vec::new(),
    };
    let message = dictionary.message_by_msg_type(&msg_type);
    let scope = message.and_then(|_| dictionary.message_scope(&msg_type));

    let (Some(message), Some(scope)) = (message, scope) else {
        if message.is_none() {
            parser.warnings.push(if msg_type.is_empty() {
                "Message is missing MsgType tag 35.".to_owned()
            } else {
                format!(
                    "MsgType {msg_type} is not defined in {}.",
                    dictionary.version()
                )
            });
        }
        let nodes = fields
            .iter()
            .enumerate()
            .map(|(i, (tag, value))| Node::Field(parser.field_node(tag, value, i, None, None)))
            .collect();
        return ParsedMessage {
            begin_string,
            msg_type,
            message_name: message.map(|m| m.name.clone()),
            dictionary_version: dictionary.version().to_owned(),
            nodes,
            warnings: parser.warnings,
            field_count: fields.len(),
            group_count: 0,
        };
    };

    let mut root: Vec<Node> = Vec::new();
    let mut stack: Vec<GroupFrame> = Vec::new();

    for (source_index, (tag_text, value)) in fields.iter().enumerate() {
        let number = string_to_number(tag_text);
        let Some(tag) = tag_number(number).filter(|&t| t > 0) else {
            parser
                .warnings
                .push(format!("Invalid FIX tag \"{tag_text}\"."));
            root.push(Node::Field(unknown_field(tag_text, value, source_index)));
            continue;
        };

        loop {
            let Some(frame) = stack.last_mut() else {
                if let Some(child) = scope.groups.get(&tag) {
                    let group = parser.open_group(child, tag_text, value);
                    stack.push(GroupFrame {
                        scope: Rc::clone(child),
                        group,
                        entry: None,
                        slot: root.len(),
                    });
                } else {
                    root.push(Node::Field(parser.field_node(
                        tag_text,
                        value,
                        source_index,
                        None,
                        None,
                    )));
                }
                break;
            };

            if Some(tag) == frame.group.delimiter_tag {
                start_entry(frame, None);
                if let Some(child) = parser.group_member(frame, tag, tag_text, value, source_index)
                {
                    stack.push(child);
                }
                break;
            }

            if frame.scope.scope.direct_tags.contains(&tag)
                || frame.scope.scope.groups.contains_key(&tag)
            {
                if frame.entry.is_none() {
                    let delimiter = frame
                        .group
                        .delimiter_tag
                        .map_or_else(|| "?".to_owned(), |t| t.to_string());
                    let warning = format!(
                        "Group {} is missing delimiter {delimiter}.",
                        frame.group.name
                    );
                    start_entry(frame, Some(warning));
                }
                if let Some(child) = parser.group_member(frame, tag, tag_text, value, source_index)
                {
                    stack.push(child);
                }
                break;
            }

            close_top(&mut stack, &mut root, &parser);
        }
    }

    while !stack.is_empty() {
        close_top(&mut stack, &mut root, &parser);
    }
    let mut warnings = parser.warnings;
    collect_group_warnings(&root, &mut warnings);

    ParsedMessage {
        begin_string,
        msg_type,
        message_name: Some(message.name.clone()),
        dictionary_version: dictionary.version().to_owned(),
        group_count: count_groups(&root),
        nodes: root,
        warnings,
        field_count: fields.len(),
    }
}

/// Finishes the innermost open group and attaches it to its parent.
fn close_top(stack: &mut Vec<GroupFrame>, root: &mut Vec<Node>, parser: &Parser<'_>) {
    let Some(mut frame) = stack.pop() else {
        return;
    };
    finish_group(&mut frame.group, parser.dictionary);
    let node = Node::Group(frame.group);
    match stack.last_mut() {
        Some(parent) => {
            if let Some(i) = parent.entry {
                let nodes = &mut parent.group.entries[i].nodes;
                nodes.insert(frame.slot.min(nodes.len()), node);
            }
        }
        None => root.insert(frame.slot.min(root.len()), node),
    }
}

fn start_entry(frame: &mut GroupFrame, warning: Option<String>) {
    if let Some(warning) = warning {
        frame.group.warnings.push(warning);
    }
    frame.group.entries.push(GroupEntry {
        index: frame.group.entries.len() + 1,
        nodes: Vec::new(),
        summary: String::new(),
    });
    frame.entry = Some(frame.group.entries.len() - 1);
}

impl Parser<'_> {
    fn field_node(
        &mut self,
        tag_text: &str,
        value: &str,
        source_index: usize,
        group_name: Option<&str>,
        entry_index: Option<usize>,
    ) -> FieldNode {
        let tag = string_to_number(tag_text);
        let definition = self.dictionary.field_by_number(tag);
        let unknown = format!("Unknown tag {tag_text}.");
        if definition.is_none() && !self.warnings.contains(&unknown) {
            self.warnings.push(unknown);
        }
        FieldNode {
            tag,
            tag_text: tag_text.to_owned(),
            name: definition.map(|d| d.name.clone()),
            value: value.to_owned(),
            section: section_for(self.dictionary, tag),
            group_name: group_name.map(str::to_owned),
            entry_index,
            source_index,
            warnings: Vec::new(),
            defined: definition.is_some(),
        }
    }

    fn open_group(&self, schema: &GroupScope, tag_text: &str, count_value: &str) -> GroupNode {
        let counter = self.dictionary.field_by_tag(schema.counter_tag);
        let declared = parse_group_count(count_value);
        let mut warnings = Vec::new();
        if declared.is_none() {
            let name = counter.map_or(tag_text, |c| c.name.as_str());
            warnings.push(format!("{name}: invalid group count \"{count_value}\"."));
        }
        GroupNode {
            counter_tag: schema.counter_tag,
            tag_text: tag_text.to_owned(),
            name: counter.map_or_else(|| format!("Tag {tag_text}"), |c| c.name.clone()),
            count_value: count_value.to_owned(),
            declared_count: declared,
            actual_count: 0,
            entries: Vec::new(),
            definition: schema.definition.clone(),
            delimiter_tag: schema.delimiter_tag,
            section: section_for(self.dictionary, f64::from(schema.counter_tag)),
            warnings,
        }
    }

    /// Adds a member to the open entry; a nested group opens a new frame.
    fn group_member(
        &mut self,
        frame: &mut GroupFrame,
        tag: u32,
        tag_text: &str,
        value: &str,
        source_index: usize,
    ) -> Option<GroupFrame> {
        let entry = frame.entry?;
        if let Some(child) = frame.scope.scope.groups.get(&tag) {
            let group = self.open_group(child, tag_text, value);
            let slot = frame.group.entries[entry].nodes.len();
            return Some(GroupFrame {
                scope: Rc::clone(child),
                group,
                entry: None,
                slot,
            });
        }
        let index = frame.group.entries[entry].index;
        let node = self.field_node(
            tag_text,
            value,
            source_index,
            Some(frame.group.name.as_str()),
            Some(index),
        );
        frame.group.entries[entry].nodes.push(Node::Field(node));
        None
    }
}

fn finish_group(group: &mut GroupNode, dictionary: &FixDictionary) {
    group.actual_count = group.entries.len();
    if let Some(declared) = group.declared_count {
        let actual = group.actual_count;
        if declared != actual as f64 {
            let declared_text = to_js_string(declared);
            group.warnings.push(format!(
                "Group {} declares {declared_text} entr{} but {actual} {} parsed.",
                group.name,
                if declared == 1.0 { "y" } else { "ies" },
                if actual == 1 { "was" } else { "were" }
            ));
        }
    }
    for entry in &mut group.entries {
        let summary = group_entry_summary(&summary_fields(&entry.nodes, dictionary), &group.name);
        entry.summary = if summary.is_empty() {
            format!("Entry {}", entry.index)
        } else {
            summary
        };
    }
}

fn unknown_field(tag_text: &str, value: &str, source_index: usize) -> FieldNode {
    FieldNode {
        tag: 0.0,
        tag_text: tag_text.to_owned(),
        name: None,
        value: value.to_owned(),
        section: Section::Body,
        group_name: None,
        entry_index: None,
        source_index,
        warnings: Vec::new(),
        defined: false,
    }
}

fn parse_group_count(value: &str) -> Option<f64> {
    if !is_digits(trim(value)) {
        return None;
    }
    let count = string_to_number(value);
    is_safe_integer(count).then_some(count)
}

fn section_for(dictionary: &FixDictionary, tag: f64) -> Section {
    match tag_number(tag) {
        Some(t) if dictionary.header_tags.contains(&t) => Section::Header,
        Some(t) if dictionary.trailer_tags.contains(&t) => Section::Trailer,
        _ => Section::Body,
    }
}

fn count_groups(nodes: &[Node]) -> usize {
    nodes
        .iter()
        .map(|node| match node {
            Node::Group(group) => {
                1 + group
                    .entries
                    .iter()
                    .map(|e| count_groups(&e.nodes))
                    .sum::<usize>()
            }
            Node::Field(_) => 0,
        })
        .sum()
}

fn collect_group_warnings(nodes: &[Node], warnings: &mut Vec<String>) {
    for node in nodes {
        if let Node::Group(group) = node {
            for warning in &group.warnings {
                if !warnings.contains(warning) {
                    warnings.push(warning.clone());
                }
            }
            for entry in &group.entries {
                collect_group_warnings(&entry.nodes, warnings);
            }
        }
    }
}

/// A field as the entry summary reads it.
#[derive(Debug, Clone, Deserialize)]
pub struct SummaryField {
    #[serde(deserialize_with = "nullable_number")]
    pub tag: f64,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub definition: Option<FieldDefinition>,
}

/// A number that may arrive as `null` (a JavaScript NaN after `JSON.stringify`).
fn nullable_number<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    Option::<f64>::deserialize(deserializer).map(|n| n.unwrap_or(f64::NAN))
}

fn summary_fields(nodes: &[Node], dictionary: &FixDictionary) -> Vec<SummaryField> {
    nodes
        .iter()
        .filter_map(|node| match node {
            Node::Field(field) => Some(SummaryField {
                tag: field.tag,
                value: field.value.clone(),
                definition: dictionary.field_by_number(field.tag).cloned(),
            }),
            Node::Group(_) => None,
        })
        .collect()
}

/// A compact summary of a group entry such as `BID · 2049991 · 10.00`.
#[must_use]
pub fn group_entry_summary(fields: &[SummaryField], group_name: &str) -> String {
    let preferred: &[f64] = if group_name == "NoMDEntries" {
        &[269.0, 270.0, 271.0]
    } else {
        &[]
    };
    let mut selected: Vec<&SummaryField> = preferred
        .iter()
        .filter_map(|tag| fields.iter().find(|f| f.tag == *tag))
        .collect();
    if selected.is_empty() {
        selected = fields
            .iter()
            .filter(|f| !f.value.is_empty() && !is_date_or_time(f.definition.as_ref()))
            .take(3)
            .collect();
    }
    selected
        .iter()
        .map(|field| {
            match field
                .definition
                .as_ref()
                .and_then(|d| d.enum_value(&field.value))
            {
                Some(value) => enum_label(value),
                None => field.value.clone(),
            }
        })
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

/// `/date|time|timestamp|month-year/i` on the field's type.
fn is_date_or_time(definition: Option<&FieldDefinition>) -> bool {
    let kind = definition
        .map(|d| d.kind.to_lowercase())
        .unwrap_or_default();
    ["date", "time", "timestamp", "month-year"]
        .iter()
        .any(|word| kind.contains(word))
}

/// An enum's display label: `NEW_ORDER` → `NEW ORDER`.
#[must_use]
pub fn enum_label(value: &EnumValue) -> String {
    words_from_identifier(&value.name)
}

/// `MarketDataRequest` → `MARKET DATA REQUEST`.
fn message_name_to_words(name: &str) -> String {
    split_camel_case(name).to_uppercase()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldValueDisplay {
    pub raw: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secondary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_description: Option<String>,
    pub is_enum: bool,
}

/// The display label of a field value.
#[must_use]
pub fn format_field_value(
    dictionary: &FixDictionary,
    definition: Option<&FieldDefinition>,
    raw: &str,
) -> FieldValueDisplay {
    let plain = |secondary| FieldValueDisplay {
        raw: raw.to_owned(),
        label: None,
        secondary,
        enum_description: None,
        is_enum: false,
    };
    let labelled = |label: String| FieldValueDisplay {
        raw: raw.to_owned(),
        label: Some(label),
        secondary: None,
        enum_description: None,
        is_enum: true,
    };
    if raw.is_empty() {
        return plain(None);
    }
    if let Some(value) = definition.and_then(|d| d.enum_value(raw)) {
        return FieldValueDisplay {
            enum_description: Some(value.description.clone()),
            ..labelled(enum_label(value))
        };
    }
    if definition.is_some_and(|d| d.kind == "Boolean") {
        match raw {
            "Y" | "true" => return labelled("YES".into()),
            "N" | "false" => return labelled("NO".into()),
            _ => {}
        }
    }
    if definition.is_some_and(|d| d.name == "MsgType") {
        if let Some(message) = dictionary.message_by_msg_type(raw) {
            return labelled(message_name_to_words(&message.name));
        }
    }
    if raw.contains('_') {
        return plain(Some(words_from_identifier(raw)));
    }
    plain(None)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldReference {
    pub tag: f64,
    pub name: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub dictionary_version: String,
    pub enum_values: Vec<EnumValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_enum: Option<EnumValue>,
    pub is_group_counter: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_name: Option<String>,
}

/// What the field reference popover shows for a tag.
#[must_use]
pub fn field_reference(
    dictionary: &FixDictionary,
    tag: f64,
    current_value: Option<&str>,
    group_context: Option<&str>,
    message_name: Option<&str>,
) -> FieldReference {
    let definition = dictionary.field_by_number(tag);
    let enum_values = definition.map(|d| d.enums().to_vec()).unwrap_or_default();
    FieldReference {
        tag,
        name: definition.map_or_else(|| "Unknown field".to_owned(), |d| d.name.clone()),
        kind: definition.map(|d| d.kind.clone()),
        type_description: definition.and_then(|d| dictionary.datatype_description(d)),
        description: definition.and_then(|d| d.description.clone()),
        dictionary_version: dictionary.version().to_owned(),
        current_enum: current_value
            .and_then(|v| enum_values.iter().find(|e| e.value == v).cloned()),
        enum_values,
        current_value: current_value.map(str::to_owned),
        is_group_counter: definition.is_some_and(FieldDefinition::group_counter),
        group_context: group_context.map(str::to_owned),
        message_name: message_name.map(str::to_owned),
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Rect {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PopoverPosition {
    pub left: f64,
    pub width: f64,
    pub max_height: f64,
    pub placement: &'static str,
}

/// `Math.max` / `Math.min` with JavaScript's NaN propagation.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// A viewport-safe placement for a popover anchored to `anchor`.
#[must_use]
pub fn popover_position(
    anchor: Rect,
    viewport_width: f64,
    viewport_height: f64,
    preferred_width: f64,
    preferred_max_height: f64,
) -> PopoverPosition {
    const MARGIN: f64 = 8.0;
    const GAP: f64 = 6.0;
    let width = js_max(
        240.0,
        js_min(preferred_width, viewport_width - MARGIN * 2.0),
    );
    let mut left = anchor.left;
    if left + width > viewport_width - MARGIN {
        left = viewport_width - width - MARGIN;
    }
    left = js_max(MARGIN, left);

    let space_below = viewport_height - anchor.bottom - MARGIN;
    let space_above = anchor.top - MARGIN;
    let above = space_below < js_min(260.0, preferred_max_height) && space_above > space_below;
    let available = js_max(160.0, (if above { space_above } else { space_below }) - GAP);
    PopoverPosition {
        left,
        width,
        max_height: js_min(preferred_max_height, available),
        placement: if above { "above" } else { "below" },
    }
}
