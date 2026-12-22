//! The Script Dictionary: an in-app reference of everything a request, collection / folder or
//! workflow script can do, with filtering and Markdown export for the dictionary panel.
//!
//! Grounding: the hook runner (`pm.variables`, `pm.environment`, `pm.request`, `pm.response`,
//! `pm.test`, the Chai-style `pm.expect` chain, `console.*`), the workflow script API
//! (`pm.workflow.variables`), the evaluate sandbox and display scripts (`pm.workflow.input` /
//! `display`), writable request overrides, the Before Response phase, response rewriting and
//! collection / folder global scripts.
//!
//! `paths` lists the [`super::script`] catalog paths an entry documents (call results as
//! `name()` segments, e.g. `pm.expect().to`); the tests keep the two in sync.

use serde::{Deserialize, Serialize};

use crate::js::{is_space, trim};

/// Script phases in execution order, with their labels.
pub const PHASES: [(&str, &str); 4] = [
    ("pre", "Pre Request"),
    ("before-response", "Before Response"),
    ("after-response", "After Response"),
    ("workflow", "Workflow"),
];

/// Protocols, with their labels.
pub const PROTOCOLS: [(&str, &str); 2] = [("http", "HTTP"), ("grpc", "gRPC")];

/// Longest a description, section intro or note may be (characters).
pub const DESCRIPTION_LIMIT: usize = 120;

/// One API member or worked example.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Entry {
    /// Stable id, unique across the dictionary.
    pub id: &'static str,
    /// API signature, or the recipe title for recipes.
    pub signature: &'static str,
    pub description: &'static str,
    pub phases: &'static [&'static str],
    pub protocols: &'static [&'static str],
    pub example: &'static str,
    /// Catalog paths this entry documents.
    pub paths: &'static [&'static str],
    /// `recipe` = a complete worked example rather than a single API member.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Section {
    pub id: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    /// Extra prose shown before the entries (ordered steps, rules).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<&'static [&'static str]>,
    pub entries: &'static [Entry],
}

const ALL_PHASES: &[&str] = &["pre", "before-response", "after-response", "workflow"];
const PRE: &[&str] = &["pre", "workflow"];
const RESPONSE: &[&str] = &["before-response", "after-response", "workflow"];
const BEFORE_RESPONSE: &[&str] = &["before-response"];
const WORKFLOW: &[&str] = &["workflow"];
const BOTH: &[&str] = &["http", "grpc"];
const HTTP: &[&str] = &["http"];
const GRPC: &[&str] = &["grpc"];

const fn api(
    id: &'static str,
    signature: &'static str,
    description: &'static str,
    phases: &'static [&'static str],
    protocols: &'static [&'static str],
    example: &'static str,
    paths: &'static [&'static str],
) -> Entry {
    Entry {
        id,
        signature,
        description,
        phases,
        protocols,
        example,
        paths,
        kind: None,
    }
}

const fn recipe(
    id: &'static str,
    signature: &'static str,
    description: &'static str,
    phases: &'static [&'static str],
    protocols: &'static [&'static str],
    example: &'static str,
    paths: &'static [&'static str],
) -> Entry {
    Entry {
        id,
        signature,
        description,
        phases,
        protocols,
        example,
        paths,
        kind: Some("recipe"),
    }
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

fn query_terms(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split(is_space)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .collect()
}

fn entry_matches(entry: &Entry, terms: &[String], protocol: Option<&str>) -> bool {
    if let Some(protocol) = protocol.filter(|p| !p.is_empty() && *p != "all") {
        if !entry.protocols.contains(&protocol) {
            return false;
        }
    }
    if terms.is_empty() {
        return true;
    }
    let mut haystack = vec![entry.signature, entry.description, entry.example];
    haystack.extend(entry.paths);
    let haystack = haystack.join("\n").to_lowercase();
    terms.iter().all(|t| haystack.contains(t.as_str()))
}

/// Whether `entry` passes the protocol and (all-terms, case-insensitive) text filter.
#[must_use]
pub fn matches_entry(entry: &Entry, query: &str, protocol: Option<&str>) -> bool {
    entry_matches(entry, &query_terms(query), protocol)
}

/// A section kept by [`filter`]: its index and the indices of its matching entries, or
/// `None` for a notes-only section kept whole.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FilteredSection {
    pub section: usize,
    pub entries: Option<Vec<usize>>,
}

/// Sections with only the matching entries. Notes-only sections (Basics) are kept when there
/// is no text query or their prose matches it; other empty sections are dropped.
#[must_use]
pub fn filter(sections: &[Section], query: &str, protocol: Option<&str>) -> Vec<FilteredSection> {
    let terms = query_terms(query);
    let mut out = Vec::new();
    for (index, section) in sections.iter().enumerate() {
        let entries: Vec<usize> = (0..section.entries.len())
            .filter(|&i| entry_matches(&section.entries[i], &terms, protocol))
            .collect();
        if !entries.is_empty() {
            out.push(FilteredSection {
                section: index,
                entries: Some(entries),
            });
            continue;
        }
        let notes = section.notes.unwrap_or_default();
        if section.entries.is_empty() && !notes.is_empty() {
            let mut prose = vec![section.title, section.description];
            prose.extend(notes);
            let prose = prose.join("\n").to_lowercase();
            if terms.iter().all(|t| prose.contains(t.as_str())) {
                out.push(FilteredSection {
                    section: index,
                    entries: None,
                });
            }
        }
    }
    out
}

/// Every entry, in display order.
pub fn all_entries(sections: &[Section]) -> impl Iterator<Item = &Entry> {
    sections.iter().flat_map(|s| s.entries)
}

// ---------------------------------------------------------------------------
// Labels & Markdown
// ---------------------------------------------------------------------------

/// The fields Markdown and labels read, from the built-in data or from the UI.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct EntryView {
    pub signature: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub phases: Vec<String>,
    #[serde(default)]
    pub protocols: Vec<String>,
    #[serde(default)]
    pub example: String,
    #[serde(default)]
    pub kind: Option<String>,
}

impl From<&Entry> for EntryView {
    fn from(entry: &Entry) -> Self {
        Self {
            signature: entry.signature.to_owned(),
            description: entry.description.to_owned(),
            phases: entry.phases.iter().map(|p| (*p).to_owned()).collect(),
            protocols: entry.protocols.iter().map(|p| (*p).to_owned()).collect(),
            example: entry.example.to_owned(),
            kind: entry.kind.map(str::to_owned),
        }
    }
}

impl EntryView {
    fn is_recipe(&self) -> bool {
        self.kind.as_deref() == Some("recipe")
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SectionView {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub notes: Option<Vec<String>>,
    #[serde(default)]
    pub entries: Vec<EntryView>,
}

impl From<&Section> for SectionView {
    fn from(section: &Section) -> Self {
        Self {
            title: section.title.to_owned(),
            description: section.description.to_owned(),
            notes: section
                .notes
                .map(|n| n.iter().map(|s| (*s).to_owned()).collect()),
            entries: section.entries.iter().map(EntryView::from).collect(),
        }
    }
}

fn labels<S: AsRef<str>>(known: &[(&str, &str)], values: &[S]) -> String {
    known
        .iter()
        .filter(|(id, _)| values.iter().any(|v| v.as_ref() == *id))
        .map(|(_, label)| *label)
        .collect::<Vec<_>>()
        .join(", ")
}

/// `Pre Request, Workflow`: known phases in execution order.
#[must_use]
pub fn format_phases<S: AsRef<str>>(phases: &[S]) -> String {
    labels(&PHASES, phases)
}

/// `HTTP, gRPC`.
#[must_use]
pub fn format_protocols<S: AsRef<str>>(protocols: &[S]) -> String {
    labels(&PROTOCOLS, protocols)
}

fn covers<S: AsRef<str>>(known: &[(&str, &str)], values: &[S]) -> bool {
    known
        .iter()
        .all(|(id, _)| values.iter().any(|v| v.as_ref() == *id))
}

/// Phase / protocol line for the panel; parts covering everything are omitted (`""` when
/// universal).
#[must_use]
pub fn format_scope<S: AsRef<str>>(phases: &[S], protocols: &[S]) -> String {
    let mut parts = Vec::new();
    if !covers(&PHASES, phases) {
        parts.push(format_phases(phases));
    }
    if !covers(&PROTOCOLS, protocols) {
        parts.push(format_protocols(protocols));
    }
    parts.join(" · ")
}

/// Short name for the method index: the signature up to its first space, paren, colon or `=`
/// (recipes keep their title).
#[must_use]
pub fn entry_label(signature: &str, recipe: bool) -> String {
    if recipe {
        return signature.to_owned();
    }
    let end = signature
        .find(|c: char| is_space(c) || matches!(c, '(' | ':' | '='))
        .unwrap_or(signature.len());
    if end == 0 {
        signature.to_owned()
    } else {
        signature[..end].to_owned()
    }
}

fn longest_backtick_run(text: &str) -> usize {
    let (mut longest, mut run) = (0, 0);
    for c in text.chars() {
        run = if c == '`' { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    longest
}

/// A fence longer than any backtick run in `text` (at least three).
fn fence_for(text: &str) -> String {
    "`".repeat((longest_backtick_run(text) + 1).max(3))
}

/// An inline code span that survives backticks inside `text`.
fn inline_code(text: &str) -> String {
    let ticks = "`".repeat(longest_backtick_run(text) + 1);
    let pad = if text.starts_with('`') || text.ends_with('`') {
        " "
    } else {
        ""
    };
    format!("{ticks}{pad}{text}{pad}{ticks}")
}

/// One entry as Markdown, under a heading of `heading_level` hashes.
#[must_use]
pub fn entry_markdown(entry: &EntryView, heading_level: usize) -> String {
    let title = if entry.is_recipe() {
        entry.signature.clone()
    } else {
        inline_code(&entry.signature)
    };
    let mut lines = vec![
        format!("{} {title}", "#".repeat(heading_level)),
        String::new(),
        format!(
            "Phases: {}. Protocols: {}.",
            format_phases(&entry.phases),
            format_protocols(&entry.protocols)
        ),
        String::new(),
        entry.description.clone(),
    ];
    if !trim(&entry.example).is_empty() {
        let fence = fence_for(&entry.example);
        lines.extend([
            String::new(),
            format!("{fence}js"),
            entry.example.clone(),
            fence,
        ]);
    }
    lines.join("\n")
}

/// `1. step` notes stay numbered; other notes become bullets.
fn is_numbered(note: &str) -> bool {
    let digits = note.bytes().take_while(u8::is_ascii_digit).count();
    digits > 0
        && note[digits..].starts_with('.')
        && note[digits + 1..].chars().next().is_some_and(is_space)
}

/// One section as Markdown: its intro, notes and entries one heading level deeper.
#[must_use]
pub fn section_markdown(section: &SectionView, heading_level: usize) -> String {
    let mut parts = vec![
        format!("{} {}", "#".repeat(heading_level), section.title),
        String::new(),
        section.description.clone(),
    ];
    if let Some(notes) = section.notes.as_ref().filter(|n| !n.is_empty()) {
        parts.push(String::new());
        parts.extend(notes.iter().map(|n| {
            if is_numbered(n) {
                n.clone()
            } else {
                format!("- {n}")
            }
        }));
    }
    for entry in &section.entries {
        parts.push(String::new());
        parts.push(entry_markdown(entry, heading_level + 1));
    }
    parts.join("\n")
}

/// The whole dictionary as one Markdown document.
#[must_use]
pub fn dictionary_markdown(sections: &[SectionView]) -> String {
    let header = [
        "# API Lab Script Dictionary",
        "",
        "Reference of the `pm` scripting API available in API Lab request, collection / folder and workflow scripts. Scripts are JavaScript; top-level `await` is allowed.",
    ]
    .join("\n");
    let mut parts = vec![header];
    parts.extend(sections.iter().map(|s| section_markdown(s, 2)));
    parts.join("\n\n") + "\n"
}

/// The built-in dictionary as views (for Markdown export).
#[must_use]
pub fn builtin_views() -> Vec<SectionView> {
    SCRIPT_DICTIONARY.iter().map(SectionView::from).collect()
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

const BASICS: Section = Section {
    id: "basics",
    title: "Basics",
    description: "Scripts are JavaScript with top-level await. Every phase is optional.",
    notes: Some(&[
        "1. Pre Request: change the request and set variables before it is sent.",
        "2. The request is sent.",
        "3. Before Response: rewrite the response before anything else sees it.",
        "4. The response viewer shows the result; its Raw toggle shows the original.",
        "5. After Response: run tests and save values for later requests.",
        "Chain: collection, folder and request scripts all run in each phase.",
        "Priority: higher runs first (default 0). Ties run collection, folders, then request.",
        "Errors: a throw stops the rest of that phase. A Pre Request error cancels the send.",
        "gRPC streams: no Before Response. Workflow stream nodes run Pre Request only.",
        "Trust: collection and folder scripts can send your inherited auth anywhere. Only use scripts you trust.",
    ]),
    entries: &[
    ],
};

const VARIABLES: Section = Section {
    id: "variables",
    title: "Variables",
    description: "Read and write variables. {{name}} in a request resolves from the same values.",
    notes: None,
    entries: &[
        api(
            "pm",
            "pm",
            "The script API: variables, environment, request, response, test, expect and workflow.",
            ALL_PHASES,
            BOTH,
            "console.log(Object.keys(pm));",
            &["pm"],
        ),
        api(
            "console",
            "console.log(...args) / console.warn(...args) / console.error(...args)",
            "Writes to the script log. Objects print as JSON.",
            ALL_PHASES,
            BOTH,
            r#"console.log('token', pm.variables.get('TOKEN'));
console.warn('slow response', pm.response.responseTime);
console.error('missing id');"#,
            &["console", "console.log", "console.warn", "console.error"],
        ),
        api(
            "pm.variables.get",
            "pm.variables.get(key: string): string | undefined",
            "Reads a variable as requests use it: {{name}} references inside its value are resolved.",
            ALL_PHASES,
            BOTH,
            "const token = pm.variables.get('TOKEN');",
            &["pm.variables", "pm.variables.get"],
        ),
        api(
            "pm.variables.set",
            "pm.variables.set(key: string, value: any): void",
            "Sets a variable for the rest of this send, stored as a string.",
            ALL_PHASES,
            BOTH,
            "pm.variables.set('REQUEST_ID', crypto.randomUUID());",
            &["pm.variables.set"],
        ),
        api(
            "pm.variables.has",
            "pm.variables.has(key: string): boolean",
            "True when the variable is defined.",
            ALL_PHASES,
            BOTH,
            "if (!pm.variables.has('TOKEN')) console.warn('TOKEN is not set');",
            &["pm.variables.has"],
        ),
        api(
            "pm.variables.toObject",
            "pm.variables.toObject(): Record<string, string>",
            "Every variable as a plain object.",
            ALL_PHASES,
            BOTH,
            "console.log(pm.variables.toObject());",
            &["pm.variables.toObject"],
        ),
        api(
            "pm.variables.replaceIn",
            "pm.variables.replaceIn(template: string): string",
            "Resolves {{name}} and built-ins such as {{$guid}} in a string. Use it before hashing, signing or encrypting a body.",
            ALL_PHASES,
            BOTH,
            r#"const plain = pm.variables.replaceIn(pm.request.body.raw || '');
const url = pm.variables.replaceIn('{{BASE_URL}}/users/{{USER_ID}}');"#,
            &["pm.variables.replaceIn"],
        ),
        api(
            "pm.context",
            "pm.context: Record<string, any>",
            "In-memory object shared by every script of one send. Holds any value and is never saved.",
            ALL_PHASES,
            BOTH,
            r#"// Pre Request
pm.context.startedAt = Date.now();
pm.context.aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

// After Response
console.log('round trip', Date.now() - pm.context.startedAt, 'ms');"#,
            &["pm.context"],
        ),
        api(
            "pm.environment.get",
            "pm.environment.get(key: string): string | undefined",
            "Reads a variable, same as pm.variables.get.",
            ALL_PHASES,
            BOTH,
            "const baseUrl = pm.environment.get('BASE_URL');",
            &["pm.environment", "pm.environment.get"],
        ),
        api(
            "pm.environment.set",
            "pm.environment.set(key: string, value: any): void",
            "Sets a variable and saves it to the active environment.",
            ALL_PHASES,
            BOTH,
            "pm.environment.set('AUTH_TOKEN', pm.response.json().token);",
            &["pm.environment.set"],
        ),
        api(
            "pm.environment.has",
            "pm.environment.has(key: string): boolean",
            "True when the variable is defined.",
            ALL_PHASES,
            BOTH,
            "pm.environment.has('AUTH_TOKEN');",
            &["pm.environment.has"],
        ),
        api(
            "pm.environment.toObject",
            "pm.environment.toObject(): Record<string, string>",
            "Every variable as a plain object.",
            ALL_PHASES,
            BOTH,
            "const env = pm.environment.toObject();",
            &["pm.environment.toObject"],
        ),
        api(
            "pm.environment.replaceIn",
            "pm.environment.replaceIn(text: string): string",
            "Same as pm.variables.replaceIn.",
            ALL_PHASES,
            BOTH,
            "const url = pm.environment.replaceIn('{{BASE_URL}}/users/{{USER_ID}}');",
            &["pm.environment.replaceIn"],
        ),
        api(
            "pm.collectionVariables.get",
            "pm.collectionVariables.get(key: string): string | undefined",
            "Same as pm.environment.get. Collections imported from Postman keep their variables in the environment.",
            ALL_PHASES,
            BOTH,
            "const baseUrl = pm.collectionVariables.get('baseUrl');",
            &["pm.collectionVariables", "pm.collectionVariables.get"],
        ),
        api(
            "pm.collectionVariables.set",
            "pm.collectionVariables.set(key: string, value: any): void",
            "Same as pm.environment.set: saved to the active environment.",
            ALL_PHASES,
            BOTH,
            "pm.collectionVariables.set('orderId', '42');",
            &["pm.collectionVariables.set"],
        ),
        api(
            "pm.collectionVariables.has",
            "pm.collectionVariables.has(key: string): boolean",
            "Same as pm.environment.has.",
            ALL_PHASES,
            BOTH,
            "pm.collectionVariables.has('orderId');",
            &["pm.collectionVariables.has"],
        ),
        api(
            "pm.collectionVariables.toObject",
            "pm.collectionVariables.toObject(): Record<string, string>",
            "Same as pm.environment.toObject.",
            ALL_PHASES,
            BOTH,
            "const all = pm.collectionVariables.toObject();",
            &["pm.collectionVariables.toObject"],
        ),
        api(
            "pm.collectionVariables.replaceIn",
            "pm.collectionVariables.replaceIn(text: string): string",
            "Same as pm.variables.replaceIn.",
            ALL_PHASES,
            BOTH,
            "const url = pm.collectionVariables.replaceIn('{{baseUrl}}/users');",
            &["pm.collectionVariables.replaceIn"],
        ),
        api(
            "variables-global",
            "variables: Record<string, string>",
            "Every variable as a plain object. Assigning a key works like pm.variables.set.",
            ALL_PHASES,
            BOTH,
            "variables.REQUEST_ID = String(Date.now());",
            &["variables"],
        ),
        api(
            "request-global",
            "request",
            "Raw request object, same as pm.request. In Evaluate and Display scripts it is the previous node output.",
            ALL_PHASES,
            BOTH,
            "console.log(request.method, request.url);",
            &["request"],
        ),
        api(
            "response-global",
            "response: { status_code, status_text, headers, body, response_time_ms }",
            "Raw response object. Prefer pm.response, which adds text(), json() and assertions.",
            RESPONSE,
            BOTH,
            "if (response.status_code >= 500) console.error(response.body);",
            &["response", "response.status_code", "response.headers", "response.body", "response.response_time_ms"],
        ),
    ],
};

const REQUEST: Section = Section {
    id: "request",
    title: "Request",
    description: "pm.request is the outgoing request. Changes in Pre Request apply to this send only.",
    notes: None,
    entries: &[
        api(
            "pm.request",
            "pm.request",
            "The outgoing request.",
            ALL_PHASES,
            BOTH,
            "console.log(pm.request.method, pm.request.url);",
            &["pm.request"],
        ),
        api(
            "pm.request.method",
            "pm.request.method: string",
            "HTTP method. Writable in Pre Request.",
            ALL_PHASES,
            HTTP,
            "pm.request.method = 'POST';",
            &["pm.request.method"],
        ),
        api(
            "pm.request.url",
            "pm.request.url",
            "Request URL. Assign a string in Pre Request to change it.",
            ALL_PHASES,
            HTTP,
            r#"pm.request.url = String(pm.request.url).replace('/v1/', '/v2/');
console.log(`sending to ${pm.request.url}`);"#,
            &["pm.request.url"],
        ),
        api(
            "pm.request.url.query.read",
            "pm.request.url.query.all() / .get(key) / .has(key) / .toObject() / .count() / .each(fn)",
            "Reads the enabled query parameters, in order.",
            ALL_PHASES,
            HTTP,
            r#"if (pm.request.url.query.has('page')) console.log(pm.request.url.query.get('page'));
pm.request.url.query.each(({ key, value }) => console.log(key, '=', value));"#,
            &["pm.request.url.query", "pm.request.url.query.all", "pm.request.url.query.get", "pm.request.url.query.has", "pm.request.url.query.toObject", "pm.request.url.query.count", "pm.request.url.query.each"],
        ),
        api(
            "pm.request.url.query.write",
            "pm.request.url.query.add({ key, value }) / .upsert({ key, value }) / .remove(key) / .clear()",
            "Edits the query: add appends, upsert replaces or appends, remove deletes, clear empties it.",
            PRE,
            HTTP,
            r#"pm.request.url.query.upsert({ key: 'limit', value: '50' });
pm.request.url.query.remove('debug');
pm.request.url.query.add({ key: 'ts', value: String(Date.now()) });"#,
            &["pm.request.url.query.add", "pm.request.url.query.upsert", "pm.request.url.query.remove", "pm.request.url.query.clear"],
        ),
        api(
            "pm.request.url.getQueryString",
            "pm.request.url.getQueryString(): string",
            "Encoded query string without the leading '?'.",
            ALL_PHASES,
            HTTP,
            "console.log(pm.request.url.getQueryString());",
            &["pm.request.url.getQueryString"],
        ),
        api(
            "pm.request.url.getPath",
            "pm.request.url.getPath(): string",
            "URL path without host and query, e.g. '/v1/orders'.",
            ALL_PHASES,
            HTTP,
            "if (pm.request.url.getPath().startsWith('/admin')) pm.request.headers.upsert({ key: 'X-Admin', value: '1' });",
            &["pm.request.url.getPath"],
        ),
        api(
            "pm.request.query_params",
            "pm.request.query_params: [string, string][]",
            "Raw query pairs. Prefer pm.request.url.query.",
            ALL_PHASES,
            HTTP,
            "const page = pm.request.query_params.find(([k]) => k === 'page')?.[1];",
            &["pm.request.query_params"],
        ),
        api(
            "pm.request.auth",
            "pm.request.auth: object",
            "Resolved auth settings of the request.",
            ALL_PHASES,
            HTTP,
            "console.log(pm.request.auth?.type);",
            &["pm.request.auth"],
        ),
        api(
            "pm.request.bodyType",
            "pm.request.bodyType: string",
            "Body mode such as 'json', 'form' or 'none'. Also available as pm.request.body_type.",
            ALL_PHASES,
            HTTP,
            "if (pm.request.bodyType === 'json') console.log('JSON body');",
            &["pm.request.bodyType", "pm.request.body_type"],
        ),
        api(
            "pm.request.body",
            "pm.request.body = string | object",
            "The raw body. Assign a string to replace it, or an object to send JSON.",
            ALL_PHASES,
            HTTP,
            "pm.request.body = { ...JSON.parse(pm.request.body.raw || '{}'), requestId: crypto.randomUUID() };",
            &["pm.request.body"],
        ),
        api(
            "pm.request.body.raw",
            "pm.request.body.raw: string / pm.request.body.mode: string",
            "Raw body text and body mode.",
            ALL_PHASES,
            HTTP,
            r#"const payload = JSON.parse(pm.request.body.raw || '{}');
console.log(pm.request.body.mode);"#,
            &["pm.request.body.raw", "pm.request.body.mode"],
        ),
        api(
            "pm.request.body.urlencoded",
            "pm.request.body.urlencoded / pm.request.body.formdata",
            "Read-only form fields of a urlencoded or multipart body; [] otherwise.",
            ALL_PHASES,
            HTTP,
            r#"const grant = pm.request.body.urlencoded.find((p) => p.key === 'grant_type');
console.log(pm.request.body.formdata.map((f) => f.key));"#,
            &["pm.request.body.urlencoded", "pm.request.body.formdata"],
        ),
        api(
            "pm.request.body.update",
            "pm.request.body.update(body)",
            "Replaces the body and its mode in one call. A plain string is a raw body.",
            PRE,
            HTTP,
            r#"pm.request.body.update({
  mode: 'raw',
  raw: JSON.stringify({ user: pm.variables.get('USER') }),
  options: { raw: { language: 'json' } },
});

pm.request.body.update({
  mode: 'urlencoded',
  urlencoded: [{ key: 'grant_type', value: 'client_credentials' }],
});"#,
            &["pm.request.body.update"],
        ),
        api(
            "pm.request.headers",
            "pm.request.headers: Record<string, string>",
            "Headers as a plain object. Assign a key to set a header.",
            ALL_PHASES,
            HTTP,
            "pm.request.headers['X-Request-ID'] = crypto.randomUUID();",
            &["pm.request.headers"],
        ),
        api(
            "pm.request.headers.get",
            "pm.request.headers.get(name: string): string | undefined",
            "Case-insensitive header lookup.",
            ALL_PHASES,
            HTTP,
            "const ct = pm.request.headers.get('content-type');",
            &["pm.request.headers.get"],
        ),
        api(
            "pm.request.headers.has",
            "pm.request.headers.has(name: string): boolean / toObject()",
            "Checks a header exists. toObject() copies every header.",
            ALL_PHASES,
            HTTP,
            r#"if (!pm.request.headers.has('Accept')) pm.request.headers.set('Accept', 'application/json');
console.log(pm.request.headers.toObject());"#,
            &["pm.request.headers.has", "pm.request.headers.toObject"],
        ),
        api(
            "pm.request.headers.set",
            "pm.request.headers.set(name: string, value: any): void",
            "Sets a header, replacing any existing value.",
            PRE,
            HTTP,
            "pm.request.headers.set('Authorization', 'Bearer ' + pm.variables.get('TOKEN'));",
            &["pm.request.headers.set"],
        ),
        api(
            "pm.request.headers.upsert",
            "pm.request.headers.upsert({ key: string, value: any }): void",
            "Updates the header if present, otherwise adds it.",
            PRE,
            HTTP,
            "pm.request.headers.upsert({ key: 'X-Trace-Id', value: crypto.randomUUID() });",
            &["pm.request.headers.upsert"],
        ),
        api(
            "pm.request.headers.add",
            "pm.request.headers.add({ key: string, value: any })",
            "Adds a header.",
            PRE,
            HTTP,
            "pm.request.headers.add({ key: 'Accept', value: 'application/json' });",
            &["pm.request.headers.add"],
        ),
        api(
            "pm.request.headers.remove",
            "pm.request.headers.remove(name: string): void",
            "Removes a header.",
            PRE,
            HTTP,
            "pm.request.headers.remove('Cookie');",
            &["pm.request.headers.remove"],
        ),
        api(
            "pm.request.server_address",
            "pm.request.server_address / pm.request.service / pm.request.method",
            "Target address, service and method of the call.",
            ALL_PHASES,
            GRPC,
            "console.log('Invoking', pm.request.service + '/' + pm.request.method);",
            &["pm.request.server_address", "pm.request.service", "pm.request.method"],
        ),
        api(
            "pm.request.use_tls",
            "pm.request.use_tls: boolean",
            "Whether the call uses TLS.",
            ALL_PHASES,
            GRPC,
            "if (!pm.request.use_tls) console.warn('plaintext call');",
            &["pm.request.use_tls"],
        ),
        api(
            "pm.request.payload",
            "pm.request.payload: object",
            "The request message. Change fields or assign a new object in Pre Request.",
            ALL_PHASES,
            GRPC,
            r#"pm.request.payload.client_id = 'client_' + Date.now();
pm.request.payload = { ...pm.request.payload, page_size: 50 };"#,
            &["pm.request.payload"],
        ),
        api(
            "pm.request.metadata",
            "pm.request.metadata: Record<string, string>",
            "Metadata as a plain object. Assign a key to set an entry.",
            ALL_PHASES,
            GRPC,
            "pm.request.metadata['authorization'] = 'Bearer ' + pm.variables.get('TOKEN');",
            &["pm.request.metadata"],
        ),
        api(
            "pm.request.metadata.get",
            "pm.request.metadata.get(key) / set(key, value)",
            "Case-insensitive lookup and set.",
            ALL_PHASES,
            GRPC,
            "if (!pm.request.metadata.get('x-tenant')) pm.request.metadata.set('x-tenant', 'acme');",
            &["pm.request.metadata.get", "pm.request.metadata.set"],
        ),
        api(
            "pm.request.metadata.has",
            "pm.request.metadata.has(key): boolean / toObject()",
            "Checks an entry exists. toObject() copies all metadata.",
            ALL_PHASES,
            GRPC,
            r#"if (!pm.request.metadata.has('x-request-id')) pm.request.metadata.set('x-request-id', crypto.randomUUID());
console.log(pm.request.metadata.toObject());"#,
            &["pm.request.metadata.has", "pm.request.metadata.toObject"],
        ),
        api(
            "pm.request.metadata.upsert",
            "pm.request.metadata.upsert({ key, value }) / add({ key, value }) / remove(key)",
            "Same helpers as HTTP headers.",
            PRE,
            GRPC,
            r#"pm.request.metadata.upsert({ key: 'x-request-id', value: crypto.randomUUID() });
pm.request.metadata.remove('x-debug');"#,
            &["pm.request.metadata.upsert", "pm.request.metadata.add", "pm.request.metadata.remove"],
        ),
    ],
};

const RESPONSE_SECTION: Section = Section {
    id: "response",
    title: "Response",
    description: "pm.response is the response. Rewrite it in Before Response, test it in After Response.",
    notes: None,
    entries: &[
        api(
            "pm.response.code",
            "pm.response.code: number",
            "Status code. For gRPC, 0 means OK.",
            RESPONSE,
            BOTH,
            "if (pm.response.code === 401) pm.environment.set('AUTH_TOKEN', '');",
            &["pm.response", "pm.response.code"],
        ),
        api(
            "pm.response.status",
            "pm.response.status: string",
            "Status text, e.g. \"OK\".",
            RESPONSE,
            BOTH,
            "console.log(pm.response.code, pm.response.status);",
            &["pm.response.status"],
        ),
        api(
            "pm.response.responseTime",
            "pm.response.responseTime: number",
            "Latency in milliseconds.",
            RESPONSE,
            BOTH,
            "pm.test('fast', () => pm.expect(pm.response.responseTime).to.be.below(500));",
            &["pm.response.responseTime"],
        ),
        api(
            "pm.response.responseSize",
            "pm.response.responseSize: number",
            "Body size in bytes.",
            RESPONSE,
            BOTH,
            "pm.test('small payload', () => pm.expect(pm.response.responseSize).to.be.below(1024 * 1024));",
            &["pm.response.responseSize"],
        ),
        api(
            "pm.response.headers",
            "pm.response.headers: Record<string, string>",
            "Headers as a plain object. For gRPC this is the metadata, also at pm.response.metadata.",
            RESPONSE,
            BOTH,
            "const type = pm.response.headers['content-type'];",
            &["pm.response.headers", "pm.response.metadata"],
        ),
        api(
            "pm.response.headers.get",
            "pm.response.headers.get(name: string): string | undefined",
            "Case-insensitive header lookup.",
            RESPONSE,
            BOTH,
            "if (pm.response.headers.get('Content-Type')?.includes('json')) console.log(pm.response.json());",
            &["pm.response.headers.get"],
        ),
        api(
            "pm.response.headers.has",
            "pm.response.headers.has(name: string): boolean / toObject()",
            "Checks a header exists. toObject() copies every header.",
            RESPONSE,
            BOTH,
            r#"pm.test('has request id', () => pm.expect(pm.response.headers.has('x-request-id')).to.be.true);
console.log(pm.response.headers.toObject());"#,
            &["pm.response.headers.has", "pm.response.headers.toObject"],
        ),
        api(
            "pm.response.headers.upsert",
            "pm.response.headers.upsert({ key, value }) / set(name, value) / add({ key, value }) / remove(name)",
            "Rewrites response headers before the viewer and After Response see them.",
            BEFORE_RESPONSE,
            BOTH,
            r#"pm.response.headers.upsert({ key: 'x-rewritten', value: 'true' });
pm.response.headers.remove('set-cookie');"#,
            &["pm.response.headers.upsert", "pm.response.headers.set", "pm.response.headers.add", "pm.response.headers.remove"],
        ),
        api(
            "pm.response.text",
            "pm.response.text(): string",
            "Body as text.",
            RESPONSE,
            BOTH,
            "pm.test('mentions id', () => pm.expect(pm.response.text()).to.include('\"id\"'));",
            &["pm.response.text"],
        ),
        api(
            "pm.response.json",
            "pm.response.json(): any",
            "Body parsed as JSON. Throws when the body is not JSON.",
            RESPONSE,
            BOTH,
            r#"const data = pm.response.json();
pm.environment.set('USER_ID', data.id);"#,
            &["pm.response.json"],
        ),
        api(
            "pm.response.body",
            "pm.response.body = string | object",
            "The body. Assign it in Before Response to change what the viewer and After Response see.",
            RESPONSE,
            BOTH,
            r#"const data = pm.response.json();
data.items = data.items.filter((i) => i.active);
pm.response.body = data;"#,
            &["pm.response.body"],
        ),
        api(
            "pm.response.setBody",
            "pm.response.setBody(body: string | object): void",
            "Same as assigning pm.response.body.",
            BEFORE_RESPONSE,
            BOTH,
            "pm.response.setBody({ unwrapped: pm.response.json().data });",
            &["pm.response.setBody"],
        ),
        api(
            "pm.response.to.have.status",
            "pm.response.to.have.status(expected: number | string)",
            "Asserts the status code or status text. Use it inside pm.test.",
            RESPONSE,
            BOTH,
            r#"pm.test('created', () => {
  pm.response.to.have.status(201);
  pm.response.to.not.have.status('Internal Server Error');
});"#,
            &["pm.response.to", "pm.response.to.have", "pm.response.to.be", "pm.response.to.not", "pm.response.to.status"],
        ),
    ],
};

const TESTS: Section = Section {
    id: "tests",
    title: "Tests",
    description: "pm.test names a check. pm.expect asserts inside it, Chai style.",
    notes: None,
    entries: &[
        api(
            "pm.test",
            "pm.test(name: string, fn: () => void | Promise<void>): void",
            "Runs fn as a named test. It fails on the first failed assertion.",
            ALL_PHASES,
            BOTH,
            r#"pm.test('status is 200', () => {
  pm.expect(pm.response.code).to.equal(200);
});"#,
            &["pm.test"],
        ),
        api(
            "pm.expect",
            "pm.expect(value: any)",
            "Starts an assertion chain.",
            ALL_PHASES,
            BOTH,
            "pm.expect(pm.response.json().items).to.be.an('array');",
            &["pm.expect"],
        ),
        api(
            "expect.chains",
            ".to .be .been .is .that .which .and .has .have .with .at .of .same .does .still",
            "Words for readability. They do nothing.",
            ALL_PHASES,
            BOTH,
            "pm.expect(body.name).to.be.a('string').and.include('Ada');",
            &[
                "pm.expect().to",
                "pm.expect().be",
                "pm.expect().been",
                "pm.expect().is",
                "pm.expect().that",
                "pm.expect().which",
                "pm.expect().and",
                "pm.expect().has",
                "pm.expect().have",
                "pm.expect().with",
                "pm.expect().at",
                "pm.expect().of",
                "pm.expect().same",
                "pm.expect().does",
                "pm.expect().still",
            ],
        ),
        api(
            "expect.not",
            ".not",
            "Negates the next assertion.",
            ALL_PHASES,
            BOTH,
            "pm.expect(body.error).to.not.equal('forbidden');",
            &["pm.expect().not"],
        ),
        api(
            "expect.deep",
            ".deep",
            "Makes equal, include and property compare deeply.",
            ALL_PHASES,
            BOTH,
            "pm.expect(body.tags).to.deep.include({ id: 1 });",
            &["pm.expect().deep"],
        ),
        api(
            "expect.true",
            ".true / .false",
            "Value is exactly true or false.",
            ALL_PHASES,
            BOTH,
            "pm.expect(body.success).to.be.true;",
            &["pm.expect().true", "pm.expect().false"],
        ),
        api(
            "expect.equal",
            ".equal(expected) / .equals / .eq",
            "Strict equality (===).",
            ALL_PHASES,
            BOTH,
            "pm.expect(pm.response.code).to.equal(200);",
            &["pm.expect().equal"],
        ),
        api(
            "expect.eql",
            ".eql(expected) / .eqls",
            "Deep equality.",
            ALL_PHASES,
            BOTH,
            "pm.expect(body.roles).to.eql(['admin', 'user']);",
            &["pm.expect().eql"],
        ),
        api(
            "expect.include",
            ".include(needle) / .includes / .contain / .contains",
            "String, array or object contains the value.",
            ALL_PHASES,
            BOTH,
            r#"pm.expect(pm.response.text()).to.include('success');
pm.expect(body).to.include({ status: 'active' });"#,
            &["pm.expect().include", "pm.expect().contain"],
        ),
        api(
            "expect.property",
            ".property(name: string, value?: any)",
            "Has the property, optionally with that value.",
            ALL_PHASES,
            BOTH,
            r#"pm.expect(body).to.have.property('id');
pm.expect(body).to.have.property('status', 'active');"#,
            &["pm.expect().property"],
        ),
        api(
            "expect.above",
            ".above(n: number) / .below(n: number)",
            "Number is greater or less than n.",
            ALL_PHASES,
            BOTH,
            "pm.expect(body.items.length).to.be.above(0);",
            &["pm.expect().above", "pm.expect().below"],
        ),
        api(
            "expect.a",
            ".a(type: string) / .an(type: string)",
            "Type check: 'string', 'number', 'boolean', 'object', 'array', 'null' or 'undefined'.",
            ALL_PHASES,
            BOTH,
            r#"pm.expect(body).to.be.an('object');
pm.expect(body.items).to.be.an('array');"#,
            &["pm.expect().a", "pm.expect().an"],
        ),
        api(
            "expect.oneOf",
            ".oneOf(list: any[])",
            "Value is one of the list items.",
            ALL_PHASES,
            BOTH,
            "pm.expect(pm.response.code).to.be.oneOf([200, 201, 204]);",
            &["pm.expect().oneOf"],
        ),
    ],
};

const WORKFLOW_SECTION: Section = Section {
    id: "workflow",
    title: "Workflow",
    description: "Available only in workflow runs.",
    notes: Some(&[
        "Scripts tab: uncheck a script to skip it on that node.",
        "Request scripts also resolve {{var.NAME}} and {{env.NAME}} with get() and replaceIn().",
    ]),
    entries: &[
        api(
            "pm.workflow.variables.get",
            "pm.workflow.variables.get(key: string): string | undefined",
            "Reads a workflow variable for this run. {{name}} references inside the value are resolved.",
            WORKFLOW,
            BOTH,
            "const cursor = pm.workflow.variables.get('cursor');",
            &["pm.workflow", "pm.workflow.variables", "pm.workflow.variables.get"],
        ),
        api(
            "pm.workflow.variables.set",
            "pm.workflow.variables.set(key: string, value: any): void",
            "Sets a workflow variable for the rest of the run.",
            WORKFLOW,
            BOTH,
            "pm.workflow.variables.set('cursor', pm.response.json().next_cursor);",
            &["pm.workflow.variables.set"],
        ),
        api(
            "pm.workflow.variables.has",
            "pm.workflow.variables.has(key: string): boolean / toObject()",
            "Checks a variable exists. toObject() copies all of them.",
            WORKFLOW,
            BOTH,
            "if (!pm.workflow.variables.has('cursor')) console.log(pm.workflow.variables.toObject());",
            &["pm.workflow.variables.has", "pm.workflow.variables.toObject"],
        ),
        api(
            "pm.workflow.input",
            "pm.workflow.input.json() / .get(path, default?) / .text()",
            "Custom Display: output of the connected node. get reads a path such as 'items[0].id'.",
            WORKFLOW,
            BOTH,
            r#"const user = pm.workflow.input.get('data.user', {});
console.log(pm.workflow.input.text().length);"#,
            &["pm.workflow.input", "pm.workflow.input.json", "pm.workflow.input.get", "pm.workflow.input.text"],
        ),
        api(
            "pm.workflow.display",
            "pm.workflow.display.show(label: string, value: any) / .clear()",
            "Custom Display: adds a \"label : value\" row. clear() removes the rows.",
            WORKFLOW,
            BOTH,
            r#"pm.workflow.display.show('User', pm.workflow.input.get('data.user.name'));
pm.workflow.display.show('Total', pm.workflow.input.get('data.total', 0));"#,
            &["pm.workflow.display", "pm.workflow.display.show", "pm.workflow.display.clear"],
        ),
        api(
            "evaluate.bindings",
            "request / prev / nodes",
            "Evaluate and Display: request is the previous output, nodes holds every node output by id.",
            WORKFLOW,
            BOTH,
            r#"pm.test('previous call ok', () => {
  pm.expect(request.http.status).to.equal(200);
});
console.log(Object.keys(nodes));"#,
            &["prev", "nodes", "request.status", "request.status_text", "request.headers", "request.body", "request.body_text", "request.fix"],
        ),
        api(
            "evaluate.http",
            "request.http: { status, statusText, headers, body, bodyText, responseTime }",
            "Evaluate and Display: HTTP view of the previous output.",
            WORKFLOW,
            HTTP,
            r#"const { status, body } = request.http;
pm.expect(body.items).to.be.an('array');"#,
            &["request.http", "request.http.status", "request.http.statusText", "request.http.headers", "request.http.body", "request.http.bodyText", "request.http.responseTime"],
        ),
        api(
            "evaluate.grpc",
            "request.grpc: { status, statusMessage, metadata, body, responseTime }",
            "Evaluate and Display: gRPC view of the previous output.",
            WORKFLOW,
            GRPC,
            "pm.expect(request.grpc.status).to.equal(0);",
            &["request.grpc", "request.grpc.status", "request.grpc.statusMessage", "request.grpc.metadata", "request.grpc.body", "request.grpc.responseTime"],
        ),
        api(
            "evaluate.expect",
            "pm.expect(v).to.[not.] equal / eql / include / be.* / have.{ property, lengthOf }",
            "Evaluate nodes: a fixed assertion set where true(), false(), ok(), null() and undefined() are calls.",
            WORKFLOW,
            BOTH,
            r#"pm.test('has items', () => {
  pm.expect(request.body.items).to.have.lengthOf(3);
  pm.expect(request.body.ok).to.be.true();
});"#,
            &["pm.expect().to", "pm.expect().to.not", "pm.expect().to.equal", "pm.expect().to.eql", "pm.expect().to.include", "pm.expect().to.be", "pm.expect().to.be.equal", "pm.expect().to.be.true", "pm.expect().to.be.false", "pm.expect().to.be.ok", "pm.expect().to.be.null", "pm.expect().to.be.undefined", "pm.expect().to.be.above", "pm.expect().to.be.below", "pm.expect().to.be.a", "pm.expect().to.be.an", "pm.expect().to.have", "pm.expect().to.have.property", "pm.expect().to.have.lengthOf"],
        ),
    ],
};

const WEB_APIS: Section = Section {
    id: "web-apis",
    title: "Web APIs",
    description: "Standard browser APIs you can call from any script.",
    notes: None,
    entries: &[
        api(
            "web.crypto.subtle",
            "crypto.subtle",
            "Web Crypto for AES, RSA, ECDSA, HMAC and SHA hashing. Every method returns a Promise.",
            ALL_PHASES,
            BOTH,
            r#"const key = await crypto.subtle.importKey(
  'raw', new TextEncoder().encode(pm.environment.get('HMAC_SECRET')),
  { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
);
const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(pm.request.body.raw || ''));
const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
pm.request.headers.upsert({ key: 'x-signature', value: hex });"#,
            &["crypto.subtle"],
        ),
        api(
            "web.crypto.random",
            "crypto.getRandomValues(typedArray) / crypto.randomUUID(): string",
            "Secure random bytes, or a random v4 UUID.",
            ALL_PHASES,
            BOTH,
            r#"const iv = crypto.getRandomValues(new Uint8Array(12));
pm.request.headers.upsert({ key: 'x-request-id', value: crypto.randomUUID() });"#,
            &["crypto.getRandomValues", "crypto.randomUUID"],
        ),
        api(
            "web.text-encoding",
            "new TextEncoder().encode(text): Uint8Array / new TextDecoder().decode(bytes): string",
            "Converts between strings and UTF-8 bytes.",
            ALL_PHASES,
            BOTH,
            r#"const bytes = new TextEncoder().encode('héllo');
const text = new TextDecoder().decode(bytes);"#,
            &["TextEncoder", "TextDecoder"],
        ),
        api(
            "web.base64",
            "btoa(binaryString): string / atob(base64): string",
            "Base64 encode and decode.",
            ALL_PHASES,
            BOTH,
            r#"const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
pm.request.headers.upsert({ key: 'authorization', value: 'Basic ' + btoa('user:' + pm.variables.get('PASSWORD')) });"#,
            &["btoa", "atob"],
        ),
        api(
            "web.json-date",
            "JSON.parse / JSON.stringify, Date, Math, Promise, encodeURIComponent, setTimeout",
            "Standard JavaScript built-ins.",
            ALL_PHASES,
            BOTH,
            r#"const body = JSON.parse(pm.request.body.raw || '{}');
body.sentAt = new Date().toISOString();
pm.request.body = JSON.stringify(body);"#,
            &["JSON", "Date"],
        ),
    ],
};

const RECIPES: Section = Section {
    id: "recipes",
    title: "Examples",
    description: "Complete scripts to copy and adapt.",
    notes: None,
    entries: &[
        recipe(
            "recipe.pre.auth",
            "Pre Request: bearer token, trace id and versioned URL",
            "Adds auth and tracing headers and switches the API version.",
            &["pre"],
            HTTP,
            r#"const token = pm.variables.get('AUTH_TOKEN');
if (token) {
  pm.request.headers.upsert({ key: 'Authorization', value: `Bearer ${token}` });
}
pm.request.headers.upsert({ key: 'X-Trace-Id', value: crypto.randomUUID() });
pm.request.url = String(pm.request.url).replace('/v1/', '/v2/');"#,
            &[],
        ),
        recipe(
            "recipe.pre.body",
            "Pre Request: stamp the JSON body",
            "Adds fields to the JSON body.",
            &["pre"],
            HTTP,
            r#"const body = JSON.parse(pm.request.body.raw || '{}');
body.requestId = crypto.randomUUID();
body.sentAt = new Date().toISOString();
pm.request.body.update({
  mode: 'raw',
  raw: JSON.stringify(body),
  options: { raw: { language: 'json' } },
});"#,
            &[],
        ),
        recipe(
            "recipe.pre.grpc",
            "Pre Request (gRPC): metadata and payload",
            "Adds auth metadata and fills payload fields from variables.",
            &["pre"],
            GRPC,
            r#"pm.request.metadata.upsert({ key: 'authorization', value: 'Bearer ' + pm.variables.get('TOKEN') });
pm.request.payload = {
  ...pm.request.payload,
  tenant_id: pm.variables.get('TENANT_ID'),
  page_size: 100,
};"#,
            &[],
        ),
        recipe(
            "recipe.before.unwrap",
            "Before Response: unwrap an envelope and redact secrets",
            "Keeps only the data field and hides the token.",
            BEFORE_RESPONSE,
            BOTH,
            r#"const envelope = pm.response.json();
pm.test('envelope ok', () => pm.expect(envelope.ok).to.be.true);
const data = envelope.data ?? {};
if (data.accessToken) {
  pm.environment.set('AUTH_TOKEN', data.accessToken);
  data.accessToken = '***';
}
pm.response.setBody(data);
pm.response.headers.upsert({ key: 'x-unwrapped', value: 'true' });"#,
            &[],
        ),
        recipe(
            "recipe.after.tests",
            "After Response: status, latency and shape tests",
            "Tests a JSON list endpoint and saves the first id.",
            &["after-response"],
            HTTP,
            r#"pm.test('status is 200', () => pm.response.to.have.status(200));
pm.test('under 500 ms', () => pm.expect(pm.response.responseTime).to.be.below(500));
const body = pm.response.json();
pm.test('items is a non-empty array', () => {
  pm.expect(body.items).to.be.an('array');
  pm.expect(body.items.length).to.be.above(0);
  pm.expect(body.items[0]).to.have.property('id');
});
pm.environment.set('FIRST_ID', body.items[0]?.id);"#,
            &[],
        ),
        recipe(
            "recipe.after.grpc",
            "After Response (gRPC): status and message checks",
            "Checks the status and saves the session token.",
            &["after-response"],
            GRPC,
            r#"pm.test('status OK', () => pm.expect(pm.response.code).to.equal(0));
const msg = pm.response.json();
pm.test('has session', () => pm.expect(msg).to.have.property('session'));
pm.environment.set('SESSION', msg.session?.token);"#,
            &[],
        ),
        recipe(
            "recipe.global.chain",
            "Global scripts: collection signs, request adds detail",
            "The collection script (priority 10) runs first; the request script sees its header.",
            &["pre"],
            HTTP,
            r#"// Collection Pre Request script, priority 10
pm.request.headers.upsert({ key: 'X-Client', value: 'api-lab' });
pm.variables.set('SENT_AT', Date.now());

// Request Pre Request script, runs next
console.log(pm.request.headers.get('X-Client'), pm.variables.get('SENT_AT'));"#,
            &[],
        ),
        recipe(
            "recipe.workflow.paginate",
            "Workflow: carry a cursor between nodes",
            "Node A saves the next cursor; node B adds it to its query.",
            WORKFLOW,
            HTTP,
            r#"// Node A, After Response
const page = pm.response.json();
pm.workflow.variables.set('cursor', page.next_cursor ?? '');

// Node B, Pre Request
const cursor = pm.workflow.variables.get('cursor');
if (cursor) pm.request.url.query.upsert({ key: 'cursor', value: cursor });"#,
            &[],
        ),
    ],
};

const ENCRYPTED_PAYLOADS: Section = Section {
    id: "recipe-encrypted-payloads",
    title: "Encrypted payloads",
    description: "Example AES-GCM body encryption and HMAC query signing. Adapt it to your server.",
    notes: Some(&[
        "Setup: ENCRYPTION_KEY is 32 random bytes in base64. SIGNING_SECRET is the HMAC secret.",
        "Helpers: scripts cannot import, so share helpers and keys through pm.context.",
        "Encrypt last: use a Pre Request priority (e.g. -100). Negative priorities are allowed.",
        "Decrypt first: use a Before Response priority (e.g. 100).",
    ]),
    entries: &[
        recipe(
            "recipe.encrypt.pre",
            "Pre Request: encrypt body (AES-GCM, shared key)",
            "Replaces a raw body with an { iv, data } envelope. Form bodies pass through.",
            &["pre"],
            HTTP,
            r#"// EXAMPLE scheme: adapt the key handling and wire format to your own API.
// Collection Pre Request script, priority -100: runs LAST, after other scripts changed the body.
// Scripts cannot use import / export, so the key and helpers are cached in pm.context
// for every later script of this send (Before Response decrypts with them).
if (!pm.context.envelope) {
  const toBase64 = (bytes) => {
    let bin = '';
    for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
    return btoa(bin);
  };
  const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

  const keyText = pm.environment.get('ENCRYPTION_KEY');
  if (!keyText) throw new Error('Set ENCRYPTION_KEY (32 random bytes, standard base64) in the environment');
  const keyBytes = fromBase64(keyText);
  if (keyBytes.length !== 32) throw new Error('ENCRYPTION_KEY must decode to 32 bytes (AES-256)');
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);

  const encrypt = async (plaintext) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
    return { iv: toBase64(iv), data: toBase64(data) };
  };
  const decrypt = async ({ iv, data }) => {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, key, fromBase64(data));
    return new TextDecoder().decode(plain);
  };

  pm.context.envelope = { key, toBase64, fromBase64, encrypt, decrypt };
}

// Only raw bodies (JSON, text, ...) are encrypted; form, file and empty bodies pass through.
const raw = pm.request.body.mode === 'raw' ? pm.request.body.raw || '' : '';
if (raw) {
  // Resolve {{variables}} first: they are otherwise substituted at send time, after encryption.
  const envelope = await pm.context.envelope.encrypt(pm.variables.replaceIn(raw));
  pm.request.body.update({
    mode: 'raw',
    raw: JSON.stringify(envelope), // { "iv": "<base64>", "data": "<base64>" }
    options: { raw: { language: 'json' } },
  });
  pm.request.headers.upsert({ key: 'content-type', value: 'application/json' });
  pm.request.headers.upsert({ key: 'X-Payload-Format', value: 'envelope-v1' });
}"#,
            &[],
        ),
        recipe(
            "recipe.encrypt.before",
            "Before Response: decrypt response",
            "Decrypts { iv, data } JSON responses. Anything else passes through.",
            BEFORE_RESPONSE,
            HTTP,
            r#"// EXAMPLE scheme (pairs with "Encrypt body"): decrypts { "iv", "data" } envelopes.
// Collection Before Response script, priority 100: runs FIRST, so every later script,
// the viewer and After Response see the decrypted JSON. Anything else passes through.
let body = null;
try {
  body = pm.response.text() ? pm.response.json() : null; // empty / 204 -> null
} catch {
  body = null; // not JSON: leave it alone
}

if (body && typeof body.iv === 'string' && typeof body.data === 'string') {
  const envelope = pm.context.envelope;
  if (!envelope) throw new Error('No key in pm.context: did the "Encrypt body" Pre Request script run?');
  const plain = await envelope.decrypt(body);
  pm.response.setBody(JSON.parse(plain));
}"#,
            &[],
        ),
        recipe(
            "recipe.sign.query",
            "Pre Request: sign query string (HMAC-SHA256)",
            "Adds ts, then signs the sorted query with SIGNING_SECRET as sig.",
            &["pre"],
            HTTP,
            r#"// EXAMPLE scheme: adapt the canonical string and parameter names to your own API.
// Pre Request (collection priority -100, or the request script): signs the final query string.
const secret = pm.environment.get('SIGNING_SECRET');
if (!secret) throw new Error('Set SIGNING_SECRET in the environment');

pm.request.url.query.upsert({ key: 'ts', value: String(Date.now()) });
pm.request.url.query.remove('sig'); // never sign an old signature

// Canonical form: enabled params with {{variables}} resolved, sorted by key, URL-encoded.
const canonical = pm.request.url.query
  .all()
  .map(({ key, value }) => [pm.variables.replaceIn(key), pm.variables.replaceIn(value ?? '')])
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
  .join('&');

const hmacKey = await crypto.subtle.importKey(
  'raw',
  new TextEncoder().encode(secret),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign']
);
const mac = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical));
const sig = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
pm.request.url.query.add({ key: 'sig', value: sig });"#,
            &[],
        ),
        recipe(
            "recipe.encrypt.after",
            "After Response: test the decrypted response",
            "Tests the decrypted JSON like any other response.",
            &["after-response"],
            HTTP,
            r#"// After Response: pm.response is already decrypted, so test it like any JSON response.
pm.test('status is 200', () => pm.response.to.have.status(200));

const data = pm.response.json();
pm.test('decrypted body is a JSON object with an id', () => {
  pm.expect(data).to.be.an('object');
  pm.expect(data).to.have.property('id');
});

pm.environment.set('LAST_ID', data.id);"#,
            &[],
        ),
        recipe(
            "recipe.encrypt.global",
            "Global scripts: where the crypto scripts go",
            "Which collection script holds each part, and its priority.",
            &["pre", "before-response"],
            HTTP,
            r#"// Collection (or folder) settings -> Scripts
//
// Pre Request, priority -100 (runs LAST: other Pre Request scripts may still change the
// body and query, and encryption / signing must see the final values):
//   <Encrypt body>  and / or  <Sign query string>
//
// Before Response, priority 100 (runs FIRST: every later Before Response script and all
// After Response scripts see the decrypted JSON):
//   <Decrypt response>
//
// Request scripts keep the default priority 0 and work on plaintext in both directions.
// Negative priorities are allowed. There is one script per phase and level, so the helpers
// live in the -100 script and reach later scripts through pm.context."#,
            &[],
        ),
    ],
};

/// Every section, in display order.
pub static SCRIPT_DICTIONARY: &[Section] = &[
    BASICS,
    VARIABLES,
    REQUEST,
    RESPONSE_SECTION,
    TESTS,
    WORKFLOW_SECTION,
    WEB_APIS,
    RECIPES,
    ENCRYPTED_PAYLOADS,
];
