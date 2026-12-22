//! Completion for the JavaScript script editors (request pre/post scripts, workflow
//! assert/condition/transform scripts, evaluate nodes and Display scripts): a catalog of the
//! `pm` API each runtime exposes, caret analysis that finds the member chain or string being
//! typed, ranked suggestions and insertion. Offsets are UTF-16 code units.
//!
//! Adding entries: add them to [`builtin_catalog`]. Every entry's parent path must exist too,
//! e.g. `pm.workflow.input.get` needs `pm.workflow` and `pm.workflow.input`. Call results are
//! written as `name()` segments (`pm.expect().to`). New runtimes get a new context name.

use std::collections::HashSet;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::spec::{filter_items, CompletionItem, Edit};
use super::{ascii, is_space_unit, utf16_len, Utf16};
use crate::js::collate::locale_compare;
use crate::js::trim;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Global,
    Namespace,
    Property,
    Method,
}

use EntryKind::{Global, Method, Namespace, Property};

/// One member of the script API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    /// Dot path from the global scope; call results are `name()` segments.
    pub path: String,
    pub kind: EntryKind,
    /// Shown in the detail footer, e.g. `get(key: string): string | undefined`.
    pub signature: String,
    pub doc: String,
    /// Contexts the entry exists in; `None` = every context.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contexts: Option<Vec<String>>,
}

type Contexts = Option<&'static [&'static str]>;

const ALL: Contexts = None;
/// Contexts running through the hook runner (full `pm` with `pm.request` and Chai-style expect).
const HOOK: Contexts = Some(&[
    "http-pre",
    "http-before-response",
    "http-post",
    "grpc-pre",
    "grpc-before-response",
    "grpc-post",
    "workflow-script",
]);
const HTTP_REQUEST: Contexts = Some(&[
    "http-pre",
    "http-before-response",
    "http-post",
    "workflow-script",
]);
/// HTTP request members of real request scripts (not the workflow assert stand-in request).
const HTTP_ONLY: Contexts = Some(&["http-pre", "http-before-response", "http-post"]);
const GRPC_REQUEST: Contexts = Some(&["grpc-pre", "grpc-before-response", "grpc-post"]);
const HOOK_RESPONSE: Contexts = Some(&[
    "http-before-response",
    "http-post",
    "grpc-before-response",
    "grpc-post",
    "workflow-script",
]);
/// Before Response scripts: `pm.response` is writable.
const BEFORE_RESPONSE: Contexts = Some(&["http-before-response", "grpc-before-response"]);
/// Scripts run in the evaluate sandbox (Evaluate nodes and Custom Display scripts).
const EVALUATE: Contexts = Some(&["workflow-evaluate", "workflow-display"]);
const ANY_RESPONSE: Contexts = Some(&[
    "http-before-response",
    "http-post",
    "grpc-before-response",
    "grpc-post",
    "workflow-script",
    "workflow-evaluate",
    "workflow-display",
]);
/// Scripts run by the workflow runner (`pm.workflow` exists).
const WORKFLOW: Contexts = Some(&["workflow-script", "workflow-evaluate", "workflow-display"]);
/// Custom Display node scripts only (`pm.workflow.input` / `pm.workflow.display`).
const DISPLAY: Contexts = Some(&["workflow-display"]);

fn e(
    path: impl Into<String>,
    kind: EntryKind,
    signature: impl Into<String>,
    doc: impl Into<String>,
    contexts: Contexts,
) -> Entry {
    Entry {
        path: path.into(),
        kind,
        signature: signature.into(),
        doc: doc.into(),
        contexts: contexts.map(|c| c.iter().map(|s| (*s).to_owned()).collect()),
    }
}

fn variable_store(root: &str, scope: &str) -> Vec<Entry> {
    vec![
        e(format!("{root}.get"), Method, "get(key: string): string | undefined", format!("Reads a variable ({scope} view of the merged variable map)."), ALL),
        e(format!("{root}.set"), Method, "set(key: string, value: any): void", format!("Writes a variable as a string; persisted to the {scope}."), ALL),
        e(format!("{root}.has"), Method, "has(key: string): boolean", "True when the variable is defined.", ALL),
        e(format!("{root}.toObject"), Method, "toObject(): Record<string, string>", "Copy of every variable as a plain object.", ALL),
        e(format!("{root}.replaceIn"), Method, "replaceIn(text: string): string", "Resolves {{NAME}} and built-ins such as {{$guid}} like the sender does; unknown names stay as-is. Use before encrypting a body.", HOOK),
    ]
}

const CHAI_CHAINS: [&str; 15] = [
    "to", "be", "been", "is", "that", "which", "and", "has", "have", "with", "at", "of", "same",
    "does", "still",
];

/// Chai-style chain members of `pm.expect(value)` in hook scripts.
fn chai_expect_entries() -> Vec<Entry> {
    let base = "pm.expect()";
    let asserts = [
        (
            "equal",
            "equal(expected: any)",
            "Strict equality (deep with `.deep`).",
        ),
        ("eql", "eql(expected: any)", "Deep equality."),
        (
            "include",
            "include(needle: any)",
            "String contains, array includes, or object has the given subset.",
        ),
        ("contain", "contain(needle: any)", "Alias of include."),
        (
            "property",
            "property(name: string, value?: any)",
            "Has the property (optionally with the given value).",
        ),
        ("above", "above(n: number)", "Number greater than n."),
        ("below", "below(n: number)", "Number less than n."),
        (
            "a",
            "a(type: string)",
            "Type check: 'string', 'number', 'object', 'array', 'null', ...",
        ),
        ("an", "an(type: string)", "Alias of a."),
        (
            "oneOf",
            "oneOf(list: any[])",
            "Value equals one of the list items.",
        ),
    ];
    let mut out = vec![
        e(
            format!("{base}.not"),
            Property,
            "not",
            "Negates the following assertion.",
            HOOK,
        ),
        e(
            format!("{base}.deep"),
            Property,
            "deep",
            "Makes equal / include / property compare deeply.",
            HOOK,
        ),
        e(
            format!("{base}.true"),
            Property,
            "true",
            "Asserts the value is exactly true.",
            HOOK,
        ),
        e(
            format!("{base}.false"),
            Property,
            "false",
            "Asserts the value is exactly false.",
            HOOK,
        ),
    ];
    out.extend(
        asserts.iter().map(|(name, signature, doc)| {
            e(format!("{base}.{name}"), Method, *signature, *doc, HOOK)
        }),
    );
    out.extend(CHAI_CHAINS.iter().map(|name| {
        e(
            format!("{base}.{name}"),
            Property,
            *name,
            "Readability chain, no effect.",
            HOOK,
        )
    }));
    out
}

/// The fixed `pm.expect(value).to...` tree of evaluate nodes.
fn evaluate_expect_entries() -> Vec<Entry> {
    let x = |path: &str, kind: EntryKind, signature: &str, doc: &str| {
        e(format!("pm.expect(){path}"), kind, signature, doc, EVALUATE)
    };
    vec![
        x(".to", Namespace, "to", "Assertion chain."),
        x(
            ".to.not",
            Namespace,
            "not",
            "Negates the following assertion.",
        ),
        x(
            ".to.equal",
            Method,
            "equal(expected: any)",
            "Strict equality.",
        ),
        x(
            ".to.eql",
            Method,
            "eql(expected: any)",
            "Deep equality (JSON comparison).",
        ),
        x(
            ".to.include",
            Method,
            "include(needle: any)",
            "String contains or array includes.",
        ),
        x(".to.be", Namespace, "be", "Value assertions."),
        x(
            ".to.be.equal",
            Method,
            "equal(expected: any)",
            "Strict equality.",
        ),
        x(
            ".to.be.true",
            Method,
            "true()",
            "Value is exactly true (call form).",
        ),
        x(
            ".to.be.false",
            Method,
            "false()",
            "Value is exactly false (call form).",
        ),
        x(".to.be.ok", Method, "ok()", "Value is truthy."),
        x(".to.be.null", Method, "null()", "Value is null."),
        x(
            ".to.be.undefined",
            Method,
            "undefined()",
            "Value is undefined.",
        ),
        x(
            ".to.be.above",
            Method,
            "above(n: number)",
            "Number greater than n.",
        ),
        x(
            ".to.be.below",
            Method,
            "below(n: number)",
            "Number less than n.",
        ),
        x(
            ".to.be.a",
            Method,
            "a(type: string)",
            "Type check: 'string', 'number', 'object', 'array', 'null', ...",
        ),
        x(".to.be.an", Method, "an(type: string)", "Alias of a."),
        x(".to.have", Namespace, "have", "Shape assertions."),
        x(
            ".to.have.property",
            Method,
            "property(name: string)",
            "Object has the property.",
        ),
        x(
            ".to.have.lengthOf",
            Method,
            "lengthOf(n: number)",
            "String or array has length n.",
        ),
    ]
}

/// The script API every editor offers, in display order.
#[must_use]
pub fn builtin_catalog() -> &'static [Entry] {
    static CATALOG: OnceLock<Vec<Entry>> = OnceLock::new();
    CATALOG.get_or_init(build_catalog)
}

// One push per entry keeps the catalog readable as a list (spreads like `variable_store` interleave).
#[allow(clippy::too_many_lines, clippy::vec_init_then_push)]
fn build_catalog() -> Vec<Entry> {
    let mut out = Vec::new();
    out.push(e(
        "pm",
        Global,
        "pm",
        "Script API: variables, environment, request, response, test, expect.",
        ALL,
    ));
    out.push(e(
        "console",
        Global,
        "console",
        "Writes to the script log panel.",
        ALL,
    ));
    out.push(e(
        "variables",
        Global,
        "variables: Record<string, string>",
        "Mutable merged variable map; direct writes are saved as local variables.",
        ALL,
    ));
    out.push(e(
        "request",
        Global,
        "request",
        "Raw request context (same object as pm.request).",
        HOOK,
    ));
    out.push(e(
        "response",
        Global,
        "response",
        "Raw response context (status_code, headers, body, response_time_ms).",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "request",
        Global,
        "request",
        "Previous node output binding (http, grpc, status, headers, body, ...).",
        EVALUATE,
    ));
    out.push(e(
        "prev",
        Global,
        "prev: WorkflowNodeOutput",
        "Raw output of the previous node.",
        EVALUATE,
    ));
    out.push(e(
        "nodes",
        Global,
        "nodes: Record<string, WorkflowNodeOutput>",
        "Outputs of every executed node, keyed by node id.",
        EVALUATE,
    ));
    // console
    out.push(e(
        "console.log",
        Method,
        "log(...args: any[]): void",
        "Logs a line.",
        ALL,
    ));
    out.push(e(
        "console.warn",
        Method,
        "warn(...args: any[]): void",
        "Logs a [WARN] line.",
        ALL,
    ));
    out.push(e(
        "console.error",
        Method,
        "error(...args: any[]): void",
        "Logs an [ERROR] line.",
        ALL,
    ));
    // pm
    out.push(e(
        "pm.variables",
        Namespace,
        "pm.variables",
        "Local (request / run scoped) variables.",
        ALL,
    ));
    out.extend(variable_store("pm.variables", "local variables"));
    out.push(e(
        "pm.environment",
        Namespace,
        "pm.environment",
        "Active environment variables.",
        ALL,
    ));
    out.extend(variable_store("pm.environment", "active environment"));
    out.push(e(
        "pm.collectionVariables",
        Namespace,
        "pm.collectionVariables",
        "Same as pm.environment (Postman name).",
        ALL,
    ));
    out.extend(variable_store("pm.collectionVariables", "active environment"));
    out.push(e(
        "pm.workflow",
        Namespace,
        "pm.workflow",
        "Workflow runtime API (workflow scripts only).",
        WORKFLOW,
    ));
    out.push(e(
        "pm.workflow.variables",
        Namespace,
        "pm.workflow.variables",
        "Workflow variables. Persistent ones set here are saved into the workflow after the run.",
        WORKFLOW,
    ));
    out.push(e(
        "pm.workflow.variables.get",
        Method,
        "get(key: string): string | undefined",
        "Current in-run value of a workflow variable, with {{NAME}} references inside it resolved.",
        WORKFLOW,
    ));
    out.push(e("pm.workflow.variables.set", Method, "set(key: string, value: any): void", "Sets a workflow variable for the rest of the run. Persistent variables keep the value for the next run; a script write wins over the per-run rule.", WORKFLOW));
    out.push(e(
        "pm.workflow.variables.has",
        Method,
        "has(key: string): boolean",
        "True when the variable is defined in this run.",
        WORKFLOW,
    ));
    out.push(e(
        "pm.workflow.variables.toObject",
        Method,
        "toObject(): Record<string, string>",
        "Copy of every in-run variable as a plain object.",
        WORKFLOW,
    ));
    out.push(e(
        "pm.workflow.input",
        Namespace,
        "pm.workflow.input",
        "Output of the node connected to this Display node.",
        DISPLAY,
    ));
    out.push(e(
        "pm.workflow.input.json",
        Method,
        "json(): any",
        "Upstream output body parsed as JSON (throws when the body is text that is not JSON).",
        DISPLAY,
    ));
    out.push(e("pm.workflow.input.get", Method, "get(path: string, defaultValue?: any): any", "Value at a dot / bracket path in the parsed body, e.g. get('details.code') or get('items[0].id').", DISPLAY));
    out.push(e(
        "pm.workflow.input.text",
        Method,
        "text(): string",
        "Upstream output body as text.",
        DISPLAY,
    ));
    out.push(e(
        "pm.workflow.display",
        Namespace,
        "pm.workflow.display",
        "Rows shown by this Display node.",
        DISPLAY,
    ));
    out.push(e(
        "pm.workflow.display.show",
        Method,
        "show(label: string, value: any): void",
        "Adds a \"label : value\" row. Objects are shown as compact JSON.",
        DISPLAY,
    ));
    out.push(e(
        "pm.workflow.display.clear",
        Method,
        "clear(): void",
        "Removes the rows shown so far in this run.",
        DISPLAY,
    ));
    out.push(e(
        "pm.test",
        Method,
        "test(name: string, fn: () => void | Promise<void>): void",
        "Registers a named test; it passes when every pm.expect inside succeeds.",
        ALL,
    ));
    out.push(e(
        "pm.expect",
        Method,
        "expect(value: any)",
        "Starts an assertion chain, e.g. pm.expect(x).to.equal(1).",
        ALL,
    ));
    out.extend(chai_expect_entries());
    out.extend(evaluate_expect_entries());
    // pm.request (HTTP)
    out.push(e("pm.context", Property, "context: Record<string, any>", "Per-send, in-memory object shared by the Pre-request, Before Response and Post-response scripts of one send (any value, e.g. a CryptoKey). Never saved.", HOOK));
    out.push(e(
        "pm.request",
        Namespace,
        "pm.request",
        "Outgoing request; writes in pre-request scripts change what is sent (this send only).",
        HOOK,
    ));
    out.push(e("pm.request.url", Namespace, "url: String (+ query, getQueryString(), getPath())", "Request URL with its query. Behaves like a string (String(url), templates, .includes); assigning a string sets the URL and its query.", HTTP_REQUEST));
    out.push(e("pm.request.url.query", Namespace, "query", "Query params in send order (inline URL and table rows); writes replace the sent query exactly.", HTTP_ONLY));
    out.push(e(
        "pm.request.url.query.all",
        Method,
        "all(): { key, value }[]",
        "Every enabled param, in send order.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.get",
        Method,
        "get(key: string): string | undefined",
        "First value for the key.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.has",
        Method,
        "has(key: string): boolean",
        "True when the key is present.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.toObject",
        Method,
        "toObject(): Record<string, string>",
        "Params as an object (last value wins for repeated keys).",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.count",
        Method,
        "count(): number",
        "Number of params.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.each",
        Method,
        "each(fn: ({ key, value }, index) => void): void",
        "Calls fn for every param.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.add",
        Method,
        "add({ key, value }): void",
        "Appends a param.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.upsert",
        Method,
        "upsert({ key, value }): void",
        "Sets the first param with that key (drops repeats) or appends it.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.remove",
        Method,
        "remove(key: string): void",
        "Removes every param with that key.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.query.clear",
        Method,
        "clear(): void",
        "Removes all params.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.getQueryString",
        Method,
        "getQueryString(): string",
        "Query as URLSearchParams.toString() (e.g. page=1&limit=20), without \"?\".",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.url.getPath",
        Method,
        "getPath(): string",
        "Path of the URL (e.g. /v1/items).",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.method",
        Property,
        "method: string",
        "HTTP method (writable in pre-request; upper-cased).",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.headers",
        Namespace,
        "headers: Record<string, string>",
        "Request headers; assign keys or use get / upsert / add / remove.",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.headers.get",
        Method,
        "get(name: string): string | undefined",
        "Case-insensitive header lookup.",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.headers.has",
        Method,
        "has(name: string): boolean",
        "Case-insensitive header check.",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.headers.set",
        Method,
        "set(name: string, value: any): void",
        "Sets a header, replacing any case-insensitive match.",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.headers.upsert",
        Method,
        "upsert({ key, value }): void",
        "Adds or replaces a header (case-insensitive).",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.headers.add",
        Method,
        "add({ key, value }): void",
        "Adds a header (replaces an existing one with the same name).",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.headers.remove",
        Method,
        "remove(name: string): void",
        "Removes a header (case-insensitive).",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.headers.toObject",
        Method,
        "toObject(): Record<string, string>",
        "Copy of the headers.",
        HTTP_REQUEST,
    ));
    out.push(e(
        "pm.request.query_params",
        Property,
        "query_params: [string, string][]",
        "Query parameter pairs.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.bodyType",
        Property,
        "bodyType: 'none' | 'json' | 'text' | 'form' | 'multipart' | 'binary'",
        "Body type (writable in pre-request).",
        HTTP_ONLY,
    ));
    out.push(e("pm.request.body", Namespace, "body: string | object (assign) / RequestBody", "Request body. Assign a string or an object (objects become JSON); read .raw / .mode; .update(...).", HTTP_ONLY));
    out.push(e(
        "pm.request.body.raw",
        Property,
        "raw: string",
        "Body text as it will be sent.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.body.mode",
        Property,
        "mode: 'none' | 'raw' | 'urlencoded' | 'formdata' | 'file'",
        "Postman body mode of the current body type.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.body.urlencoded",
        Property,
        "urlencoded: { key, value }[]",
        "Form fields of a form body.",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.body.formdata",
        Property,
        "formdata: { key, value, disabled? }[]",
        "Fields of a multipart body.",
        HTTP_ONLY,
    ));
    out.push(e("pm.request.body.update", Method, "update(body: string | object | { mode: 'raw' | 'urlencoded' | 'formdata' | 'none', ... }): void", "Postman-compatible body update; sets the matching body type.", HTTP_ONLY));
    out.push(e(
        "pm.request.body_type",
        Property,
        "body_type: string",
        "Body type (same as bodyType).",
        HTTP_ONLY,
    ));
    out.push(e(
        "pm.request.auth",
        Property,
        "auth: object",
        "Request auth configuration.",
        HTTP_ONLY,
    ));
    // pm.request (gRPC)
    out.push(e(
        "pm.request.server_address",
        Property,
        "server_address: string",
        "gRPC server address.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.service",
        Property,
        "service: string",
        "Fully qualified service name.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.method",
        Property,
        "method: string",
        "gRPC method name.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.metadata",
        Namespace,
        "metadata: Record<string, string>",
        "Request metadata; assign keys or use get / upsert / add / remove.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.metadata.get",
        Method,
        "get(key: string): string | undefined",
        "Case-insensitive metadata lookup.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.metadata.has",
        Method,
        "has(key: string): boolean",
        "Case-insensitive metadata check.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.metadata.set",
        Method,
        "set(key: string, value: any): void",
        "Sets a metadata entry, replacing any case-insensitive match.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.metadata.upsert",
        Method,
        "upsert({ key, value }): void",
        "Adds or replaces a metadata entry (case-insensitive).",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.metadata.add",
        Method,
        "add({ key, value }): void",
        "Adds a metadata entry (replaces an existing one).",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.metadata.remove",
        Method,
        "remove(key: string): void",
        "Removes a metadata entry (case-insensitive).",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.metadata.toObject",
        Method,
        "toObject(): Record<string, string>",
        "Copy of the metadata.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.payload",
        Property,
        "payload: object",
        "Request message; mutate or assign an object / JSON text in pre-request.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.body",
        Property,
        "body: object",
        "Alias of pm.request.payload.",
        GRPC_REQUEST,
    ));
    out.push(e(
        "pm.request.use_tls",
        Property,
        "use_tls: boolean",
        "Whether the call uses TLS.",
        GRPC_REQUEST,
    ));
    // pm.response
    out.push(e("pm.response", Namespace, "pm.response", "Response of the request (or of the previous workflow node). Writable in Before Response scripts.", ANY_RESPONSE));
    out.push(e(
        "pm.response.code",
        Property,
        "code: number",
        "HTTP status code (gRPC status code for gRPC).",
        ANY_RESPONSE,
    ));
    out.push(e(
        "pm.response.status",
        Property,
        "status: string",
        "Status text (gRPC status message).",
        ANY_RESPONSE,
    ));
    out.push(e(
        "pm.response.responseTime",
        Property,
        "responseTime: number",
        "Latency in milliseconds.",
        ANY_RESPONSE,
    ));
    out.push(e(
        "pm.response.responseSize",
        Property,
        "responseSize: number",
        "Body size in bytes.",
        HOOK_RESPONSE,
    ));
    out.push(e("pm.response.headers", Property, "headers: Record<string, string>", "Response headers (gRPC metadata); helpers get / has / toObject, plus upsert / set / add / remove in Before Response.", ANY_RESPONSE));
    out.push(e(
        "pm.response.headers.get",
        Method,
        "get(name: string): string | undefined",
        "Case-insensitive header lookup.",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "pm.response.headers.has",
        Method,
        "has(name: string): boolean",
        "Case-insensitive header check.",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "pm.response.headers.toObject",
        Method,
        "toObject(): Record<string, string>",
        "Copy of the headers.",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "pm.response.headers.upsert",
        Method,
        "upsert({ key, value }): void",
        "Adds or replaces a response header (case-insensitive).",
        BEFORE_RESPONSE,
    ));
    out.push(e(
        "pm.response.headers.set",
        Method,
        "set(name: string, value: any): void",
        "Sets a response header.",
        BEFORE_RESPONSE,
    ));
    out.push(e(
        "pm.response.headers.add",
        Method,
        "add({ key, value }): void",
        "Adds a response header (replaces an existing one).",
        BEFORE_RESPONSE,
    ));
    out.push(e(
        "pm.response.headers.remove",
        Method,
        "remove(name: string): void",
        "Removes a response header (case-insensitive).",
        BEFORE_RESPONSE,
    ));
    out.push(e(
        "pm.response.metadata",
        Property,
        "metadata: Record<string, string>",
        "gRPC response metadata (same helpers as headers).",
        Some(&["grpc-before-response", "grpc-post"]),
    ));
    out.push(e(
        "pm.response.body",
        Property,
        "body: string | object",
        "Response body (text for HTTP, message for gRPC). Assignable in Before Response.",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "pm.response.setBody",
        Method,
        "setBody(body: string | object): void",
        "Replaces the response body (objects become JSON for HTTP); size is recomputed.",
        BEFORE_RESPONSE,
    ));
    out.push(e(
        "pm.response.text",
        Method,
        "text(): string",
        "Body as text.",
        ANY_RESPONSE,
    ));
    out.push(e(
        "pm.response.json",
        Method,
        "json(): any",
        "Body parsed as JSON.",
        ANY_RESPONSE,
    ));
    out.push(e(
        "pm.response.to",
        Namespace,
        "to",
        "Response assertions, e.g. pm.response.to.have.status(200).",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "pm.response.to.have",
        Namespace,
        "have",
        "Readability chain.",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "pm.response.to.be",
        Namespace,
        "be",
        "Readability chain.",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "pm.response.to.not",
        Namespace,
        "not",
        "Negates the following assertion.",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "pm.response.to.status",
        Method,
        "status(expected: number | string): void",
        "Asserts the status code (number) or status text (string).",
        HOOK_RESPONSE,
    ));
    // Raw hook `response` global
    out.push(e(
        "response.status_code",
        Property,
        "status_code: number",
        "Status code.",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "response.headers",
        Property,
        "headers: Record<string, string>",
        "Response headers.",
        Some(&["http-before-response", "http-post", "workflow-script"]),
    ));
    out.push(e(
        "response.body",
        Property,
        "body: string | object",
        "Raw body (assignable in Before Response).",
        HOOK_RESPONSE,
    ));
    out.push(e(
        "response.response_time_ms",
        Property,
        "response_time_ms: number",
        "Latency in milliseconds.",
        HOOK_RESPONSE,
    ));
    // Evaluate `request` binding
    out.push(e(
        "request.status",
        Property,
        "status: number",
        "Previous node status code.",
        EVALUATE,
    ));
    out.push(e(
        "request.status_text",
        Property,
        "status_text: string",
        "Status text or gRPC status message.",
        EVALUATE,
    ));
    out.push(e(
        "request.headers",
        Property,
        "headers: Record<string, string>",
        "Headers (gRPC metadata).",
        EVALUATE,
    ));
    out.push(e(
        "request.body",
        Property,
        "body: any",
        "Parsed body.",
        EVALUATE,
    ));
    out.push(e(
        "request.body_text",
        Property,
        "body_text: string",
        "Body as text.",
        EVALUATE,
    ));
    out.push(e(
        "request.http",
        Namespace,
        "http",
        "HTTP view: status, statusText, headers, body, bodyText, responseTime.",
        EVALUATE,
    ));
    out.push(e(
        "request.http.status",
        Property,
        "status: number",
        "HTTP status code.",
        EVALUATE,
    ));
    out.push(e(
        "request.http.statusText",
        Property,
        "statusText: string",
        "HTTP status text.",
        EVALUATE,
    ));
    out.push(e(
        "request.http.headers",
        Property,
        "headers: Record<string, string>",
        "HTTP headers.",
        EVALUATE,
    ));
    out.push(e(
        "request.http.body",
        Property,
        "body: any",
        "Parsed body.",
        EVALUATE,
    ));
    out.push(e(
        "request.http.bodyText",
        Property,
        "bodyText: string",
        "Body as text.",
        EVALUATE,
    ));
    out.push(e(
        "request.http.responseTime",
        Property,
        "responseTime: number",
        "Latency in milliseconds.",
        EVALUATE,
    ));
    out.push(e(
        "request.grpc",
        Namespace,
        "grpc",
        "gRPC view: status, statusMessage, metadata, body, responseTime.",
        EVALUATE,
    ));
    out.push(e(
        "request.grpc.status",
        Property,
        "status: number",
        "gRPC status code.",
        EVALUATE,
    ));
    out.push(e(
        "request.grpc.statusMessage",
        Property,
        "statusMessage: string",
        "gRPC status message.",
        EVALUATE,
    ));
    out.push(e(
        "request.grpc.metadata",
        Property,
        "metadata: Record<string, string>",
        "Response metadata.",
        EVALUATE,
    ));
    out.push(e(
        "request.grpc.body",
        Property,
        "body: any",
        "Response message.",
        EVALUATE,
    ));
    out.push(e(
        "request.grpc.responseTime",
        Property,
        "responseTime: number",
        "Latency in milliseconds.",
        EVALUATE,
    ));
    out.push(e(
        "request.fix",
        Property,
        "fix: object | null",
        "Parsed FIX message, when the previous node was FIX.",
        EVALUATE,
    ));
    out
}

// ---------------------------------------------------------------------------
// Catalog lookup
// ---------------------------------------------------------------------------

/// Chains whose language words are transparent: after `prefix`, segments in `skip` are
/// dropped before lookup, so `pm.response.to.not.have.` resolves to `pm.response.to`.
struct ChainAlias {
    contexts: Contexts,
    prefix: &'static str,
    skip: &'static [&'static str],
}

const CHAIN_ALIASES: [ChainAlias; 3] = [
    ChainAlias {
        contexts: HOOK,
        prefix: "pm.expect()",
        skip: &[
            "to", "be", "been", "is", "that", "which", "and", "has", "have", "with", "at", "of",
            "same", "does", "still", "not", "deep",
        ],
    },
    ChainAlias {
        contexts: EVALUATE,
        prefix: "pm.expect().to",
        skip: &["not"],
    },
    ChainAlias {
        contexts: HOOK_RESPONSE,
        prefix: "pm.response.to",
        skip: &["to", "be", "have", "and", "not"],
    },
];

fn static_matches(contexts: Contexts, context: &str) -> bool {
    context == "any" || contexts.is_none_or(|list| list.contains(&context))
}

fn entry_matches(entry: &Entry, context: &str) -> bool {
    context == "any"
        || entry
            .contexts
            .as_ref()
            .is_none_or(|list| list.iter().any(|c| c == context))
}

fn parent_path(path: &str) -> &str {
    path.rfind('.').map_or("", |i| &path[..i])
}

fn last_segment(path: &str) -> &str {
    path.rfind('.').map_or(path, |i| &path[i + 1..])
}

/// Applies chain aliases (`pm.expect().to.be` → `pm.expect()` in hook contexts).
#[must_use]
pub fn normalize_path(path: &str, context: &str) -> String {
    for alias in &CHAIN_ALIASES {
        if !static_matches(alias.contexts, context) {
            continue;
        }
        let Some(rest) = path
            .strip_prefix(alias.prefix)
            .filter(|r| r.is_empty() || r.starts_with('.'))
        else {
            continue;
        };
        let mut kept = vec![alias.prefix];
        kept.extend(
            rest.split('.')
                .filter(|s| !s.is_empty() && !alias.skip.contains(s)),
        );
        return kept.join(".");
    }
    path.to_owned()
}

/// Entries directly under `parent` (`""` for globals) that exist in `context`; the first
/// entry of each name wins.
#[must_use]
pub fn members<'a>(parent: &str, context: &str, catalog: &'a [Entry]) -> Vec<&'a Entry> {
    let target = normalize_path(parent, context);
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for entry in catalog {
        if parent_path(&entry.path) != target || !entry_matches(entry, context) {
            continue;
        }
        let name = last_segment(&entry.path);
        if seen.contains(&name) {
            continue;
        }
        seen.push(name);
        out.push(entry);
    }
    out
}

/// One entry by exact (normalized) path.
#[must_use]
pub fn find_entry<'a>(path: &str, context: &str, catalog: &'a [Entry]) -> Option<&'a Entry> {
    let target = normalize_path(path, context);
    catalog
        .iter()
        .find(|e| e.path == target && entry_matches(e, context))
}

/// The type badge of a signature: `get(k): string` → `string`, `code: number` → `number`.
#[must_use]
pub fn signature_type(signature: &str, kind: EntryKind) -> String {
    if kind == Method {
        let tail = signature
            .rfind(')')
            .map_or("", |close| trim(&signature[close + 1..]));
        return tail
            .strip_prefix(':')
            .map_or_else(|| "fn".to_owned(), |t| trim(t).to_owned());
    }
    if let Some(colon) = signature.find(':') {
        return trim(&signature[colon + 1..]).to_owned();
    }
    match kind {
        Property => String::new(),
        Global => "global".to_owned(),
        _ => "namespace".to_owned(),
    }
}

fn to_item(entry: &Entry) -> CompletionItem {
    let kind = match entry.kind {
        Method => "method",
        Property => "property",
        Global | Namespace => "namespace",
    };
    let detail = signature_type(&entry.signature, entry.kind);
    let mut item = CompletionItem::new(
        last_segment(&entry.path),
        kind,
        (!detail.is_empty()).then_some(detail),
    );
    item.signature = Some(entry.signature.clone());
    item.description = Some(entry.doc.clone());
    item
}

// ---------------------------------------------------------------------------
// Caret analysis
// ---------------------------------------------------------------------------

/// Lexical state at an offset.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Code,
    /// Inside a string opened by this quote (`'`, `"` or `` ` ``).
    Str(u8),
    LineComment,
    BlockComment,
}

/// Lexical state at `offset` and, inside a string, the offset of its opening quote. Handles
/// escapes and `${...}` inside template literals; regex literals are treated as code.
#[must_use]
pub fn scan_state(text: &Utf16, offset: usize) -> (Mode, Option<usize>) {
    let mut mode = Mode::Code;
    let mut string_start = None;
    let mut template_stack: Vec<usize> = Vec::new();
    let mut depth = 0_usize;
    let end = offset.min(text.len());
    let mut i = 0;
    while i < end {
        let ch = ascii(text.at(i));
        let next = ascii(text.at(i + 1));
        match mode {
            Mode::LineComment => {
                if ch == Some(b'\n') {
                    mode = Mode::Code;
                }
            }
            Mode::BlockComment => {
                if ch == Some(b'*') && next == Some(b'/') {
                    mode = Mode::Code;
                    i += 1;
                }
            }
            Mode::Str(quote @ (b'\'' | b'"')) => {
                if ch == Some(b'\\') {
                    i += 1;
                } else if ch == Some(quote) || ch == Some(b'\n') {
                    mode = Mode::Code;
                }
            }
            Mode::Str(_) => {
                if ch == Some(b'\\') {
                    i += 1;
                } else if ch == Some(b'`') {
                    mode = Mode::Code;
                } else if ch == Some(b'$') && next == Some(b'{') {
                    template_stack.push(depth);
                    mode = Mode::Code;
                    i += 1;
                }
            }
            Mode::Code => match (ch, next) {
                (Some(b'/'), Some(b'/')) => {
                    mode = Mode::LineComment;
                    i += 1;
                }
                (Some(b'/'), Some(b'*')) => {
                    mode = Mode::BlockComment;
                    i += 1;
                }
                (Some(quote @ (b'\'' | b'"' | b'`')), _) => {
                    mode = Mode::Str(quote);
                    string_start = Some(i);
                }
                (Some(b'{'), _) => depth += 1,
                (Some(b'}'), _) => {
                    if template_stack.last() == Some(&depth) {
                        template_stack.pop();
                        mode = Mode::Str(b'`');
                    } else {
                        depth = depth.saturating_sub(1);
                    }
                }
                _ => {}
            },
        }
        i += 1;
    }
    (
        mode,
        if matches!(mode, Mode::Str(_)) {
            string_start
        } else {
            None
        },
    )
}

/// `[A-Za-z0-9_$]`.
fn is_ident(unit: Option<u16>) -> bool {
    ascii(unit).is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'$')
}

/// `[A-Za-z_$]`.
fn is_ident_start(unit: Option<u16>) -> bool {
    ascii(unit).is_some_and(|c| c.is_ascii_alphabetic() || c == b'_' || c == b'$')
}

fn is_space_char(unit: Option<u16>) -> bool {
    matches!(ascii(unit), Some(b' ' | b'\t' | b'\n' | b'\r'))
}

fn skip_space_back(text: &Utf16, mut i: isize) -> isize {
    while i >= 0 && is_space_char(text.at_signed(i)) {
        i -= 1;
    }
    i
}

/// Offset of the `(` matching the `)` at `close`, skipping nested parens and simple strings.
fn match_open_paren(text: &Utf16, close: isize) -> Option<isize> {
    let mut depth = 0_i32;
    let mut i = close;
    while i >= 0 {
        match ascii(text.at_signed(i)) {
            Some(quote @ (b'"' | b'\'' | b'`')) => {
                let start = (0..i)
                    .rev()
                    .find(|&k| ascii(text.at_signed(k)) == Some(quote))?;
                i = start - 1;
                continue;
            }
            Some(b')') => depth += 1,
            Some(b'(') => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i -= 1;
    }
    None
}

/// The member chain before the `.` at `dot`, e.g. `pm.expect().to`; `None` when the receiver
/// is not a plain identifier chain.
#[must_use]
pub fn read_member_chain(text: &Utf16, dot: usize) -> Option<String> {
    let mut segments: Vec<String> = Vec::new();
    let mut i = isize::try_from(dot).ok()? - 1;
    if text.at_signed(i) == Some(u16::from(b'?')) {
        i -= 1;
    }
    loop {
        i = skip_space_back(text, i);
        let mut call = false;
        if text.at_signed(i) == Some(u16::from(b')')) {
            let open = match_open_paren(text, i)?;
            call = true;
            i = skip_space_back(text, open - 1);
        }
        let ident_end = i + 1;
        while i >= 0 && is_ident(text.at_signed(i)) {
            i -= 1;
        }
        let start = usize::try_from(i + 1).ok()?;
        let end = usize::try_from(ident_end).ok()?;
        if end <= start || !is_ident_start(text.at(start)) {
            return None;
        }
        let ident = text.slice(start, end);
        segments.push(if call { format!("{ident}()") } else { ident });
        let before = skip_space_back(text, i);
        if text.at_signed(before) == Some(u16::from(b'.')) {
            i = before - 1;
            if text.at_signed(i) == Some(u16::from(b'?')) {
                i -= 1;
            }
            continue;
        }
        break;
    }
    segments.reverse();
    Some(segments.join("."))
}

/// Backward matcher over `units[..end]`.
struct Back<'a> {
    units: &'a [u16],
    end: usize,
}

impl Back<'_> {
    fn spaces(&mut self) -> usize {
        let start = self.end;
        while self.end > 0 && is_space_unit(self.units[self.end - 1]) {
            self.end -= 1;
        }
        start - self.end
    }

    fn word(&mut self, word: &str) -> bool {
        let w: Vec<u16> = word.encode_utf16().collect();
        if self.end >= w.len() && self.units[self.end - w.len()..self.end] == w[..] {
            self.end -= w.len();
            true
        } else {
            false
        }
    }

    /// `\b` before the position: the previous unit is not a word character.
    fn boundary(&self) -> bool {
        self.end == 0
            || !ascii(Some(self.units[self.end - 1]))
                .is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_')
    }

    fn pm(&mut self) -> bool {
        self.word("pm") && self.boundary()
    }
}

/// `pm.environment.get(`, `pm.collectionVariables.get(`, `pm.variables.set (`, `pm.workflow.variables.has(` … with only
/// whitespace after the `(`: the string being typed is a variable name.
fn is_variable_argument(units: &[u16]) -> bool {
    let mut b = Back {
        units,
        end: units.len(),
    };
    b.spaces();
    if !b.word("(") {
        return false;
    }
    b.spaces();
    if !(b.word("get") || b.word("set") || b.word("has")) {
        return false;
    }
    b.spaces();
    if !b.word(".") {
        return false;
    }
    b.spaces();
    if b.word("environment") || b.word("collectionVariables") {
        b.spaces();
        return b.word(".") && {
            b.spaces();
            b.pm()
        };
    }
    if !b.word("variables") {
        return false;
    }
    b.spaces();
    if !b.word(".") {
        return false;
    }
    b.spaces();
    let saved = b.end;
    if b.pm() {
        return true;
    }
    b.end = saved;
    if !b.word("workflow") {
        return false;
    }
    b.spaces();
    b.word(".") && {
        b.spaces();
        b.pm()
    }
}

/// The text before an identifier ends with a declaration keyword (`const `, `function `…).
fn is_declaration(units: &[u16]) -> bool {
    let mut b = Back {
        units,
        end: units.len(),
    };
    if b.spaces() == 0 {
        return false;
    }
    let after_space = b.end;
    ["const", "let", "var", "function", "class"]
        .iter()
        .any(|keyword| {
            b.end = after_space;
            b.word(keyword)
                && (b.end == 0
                    || !ascii(Some(units[b.end - 1])).is_some_and(|c| {
                        c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$' | b'.')
                    }))
        })
}

/// Suggestions at a caret.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptCompletions {
    pub kind: &'static str,
    pub replace_start: usize,
    pub replace_end: usize,
    pub query: String,
    pub items: Vec<CompletionItem>,
}

/// Suggestions at `cursor`, ranked (prefix matches first, then substring, catalog order), or
/// `None` when nothing applies.
#[must_use]
pub fn completions(
    text: &str,
    cursor: usize,
    context: &str,
    variable_names: &[String],
    catalog: &[Entry],
) -> Option<ScriptCompletions> {
    let text = Utf16::new(text);
    let (mode, string_start) = scan_state(&text, cursor);

    if let (Mode::Str(quote), Some(open)) = (mode, string_start) {
        let typed = text.slice(open + 1, cursor);
        if typed.contains('\n') || (quote == b'`' && typed.contains("${")) {
            return None;
        }
        if !is_variable_argument(text.units(0, open)) {
            return None;
        }
        let mut seen = HashSet::new();
        let mut names: Vec<&String> = variable_names
            .iter()
            .filter(|n| seen.insert(n.as_str()))
            .collect();
        names.sort_by(|a, b| locale_compare(a, b));
        let items = names
            .into_iter()
            .map(|n| CompletionItem::new(n.clone(), "variable", Some("variable".to_owned())));
        let items = filter_items(items.collect(), &typed);
        let mut replace_end = cursor;
        while replace_end < text.len()
            && ascii(text.at(replace_end)).is_some_and(|c| {
                c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.' | b'$')
            })
        {
            replace_end += 1;
        }
        return Some(ScriptCompletions {
            kind: "variable",
            replace_start: open + 1,
            replace_end,
            query: typed,
            items,
        });
    }
    if mode != Mode::Code {
        return None;
    }

    // Past the end of the text, `text[i]` is undefined, which the identifier test accepts.
    let mut start = cursor;
    while start > 0 && (start > text.len() || is_ident(text.at(start - 1))) {
        start -= 1;
    }
    let mut replace_end = cursor;
    while replace_end < text.len() && is_ident(text.at(replace_end)) {
        replace_end += 1;
    }
    let query = text.slice(start, cursor);
    if !query.is_empty() && !is_ident_start(text.at(start)) {
        return None;
    }

    let before_word = skip_space_back(&text, isize::try_from(start).ok()? - 1);
    if text.at_signed(before_word) == Some(u16::from(b'.')) {
        // `1.5` or `..` are not member accesses.
        let digit_before =
            ascii(text.at_signed(before_word - 1)).is_some_and(|c| c.is_ascii_digit());
        if digit_before && !is_ident(text.at_signed(before_word - 2)) {
            return None;
        }
        let chain = read_member_chain(&text, usize::try_from(before_word).ok()?)?;
        let found = members(&chain, context, catalog);
        if found.is_empty() {
            return None;
        }
        let items = filter_items(found.into_iter().map(to_item).collect(), &query);
        return Some(ScriptCompletions {
            kind: "member",
            replace_start: start,
            replace_end,
            query,
            items,
        });
    }

    if is_declaration(text.units(0, start)) {
        return None;
    }
    let items = filter_items(
        members("", context, catalog)
            .into_iter()
            .map(to_item)
            .collect(),
        &query,
    );
    Some(ScriptCompletions {
        kind: "root",
        replace_start: start,
        replace_end,
        query,
        items,
    })
}

/// Text after accepting a suggestion; methods get `()`, with the caret inside when they take
/// arguments (or after an existing `(`).
#[must_use]
pub fn apply_completion(
    text: &str,
    start: usize,
    end: usize,
    label: &str,
    is_method: bool,
    signature: Option<&str>,
) -> Edit {
    let units = Utf16::new(text);
    let before = units.slice(0, start);
    let after = units.slice(end, units.len());
    let base = utf16_len(&before) + utf16_len(label);
    if !is_method {
        return Edit {
            text: format!("{before}{label}{after}"),
            cursor: base,
        };
    }
    if after.starts_with('(') {
        return Edit {
            text: format!("{before}{label}{after}"),
            cursor: base + 1,
        };
    }
    let signature = signature.unwrap_or("()");
    // `/^[^(]*\(\s*\)/`: the first `(` is followed (after whitespace) by `)`.
    let no_args = signature.find('(').is_some_and(|open| {
        signature[open + 1..]
            .trim_start_matches(crate::js::is_space)
            .starts_with(')')
    });
    Edit {
        text: format!("{before}{label}(){after}"),
        cursor: base + if no_args { 2 } else { 1 },
    }
}
