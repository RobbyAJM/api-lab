//! Finds calls in an imported Postman script that API Lab does not run.
//!
//! It reads the code without its comments, strings and regular expressions, then compares
//! member chains such as `pm.response.to.be.ok` with the tables below. It is a hint, not
//! proof: `pm[name]()` and aliases (`const p = pm`) are not followed.
//!
//! When a call becomes supported, remove it from its table. Assertions need no change here:
//! they are looked up in the editor's catalog.

use std::collections::BTreeMap;

use crate::editor::script::builtin_catalog;

/// A call that will not work, and where it is used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Issue {
    /// The call as written, e.g. `pm.sendRequest`.
    pub what: String,
    pub advice: &'static str,
    /// 1-based, ascending, each once.
    pub lines: Vec<usize>,
}

impl Issue {
    /// `Lines 3, 8: pm.cookies is not available. …`
    #[must_use]
    pub fn describe(&self) -> String {
        const SHOWN: usize = 5;
        let shown: Vec<String> = self
            .lines
            .iter()
            .take(SHOWN)
            .map(usize::to_string)
            .collect();
        let more = if self.lines.len() > SHOWN {
            ", …"
        } else {
            ""
        };
        let label = if self.lines.len() == 1 {
            "Line"
        } else {
            "Lines"
        };
        let advice = if self.advice.is_empty() {
            String::new()
        } else {
            format!(" {}", self.advice)
        };
        format!(
            "{label} {}{more}: {} is not available.{advice}",
            shown.join(", "),
            self.what
        )
    }
}

const USE_WORKFLOW: &str = "Use a workflow to run several requests.";
const USE_ENVIRONMENT: &str = "Use pm.environment.";
const USE_CODE: &str = "Use pm.expect(pm.response.code).to.equal(200).";
const USE_HEADERS: &str = "Use pm.response.headers.get(name).";

/// Members of `pm` that do not exist, longest path first where one starts with another.
const UNSUPPORTED: &[(&str, &str)] = &[
    ("pm.sendRequest", USE_WORKFLOW),
    ("pm.execution", USE_WORKFLOW),
    ("pm.globals", USE_ENVIRONMENT),
    ("pm.baseEnvironment", USE_ENVIRONMENT),
    ("pm.vault", "Use a sensitive environment variable."),
    ("pm.cookies", USE_HEADERS),
    ("pm.iterationData", ""),
    ("pm.info", ""),
    ("pm.visualizer", ""),
    ("pm.require", ""),
    ("pm.request.url.getHost", "Use new URL(...)."),
    ("pm.request.url.getRaw", "Use String(pm.request.url)."),
    (
        "pm.request.url.getPathWithQuery",
        "Use getPath() and getQueryString().",
    ),
    ("pm.request.url.getOAuth1BaseUrl", ""),
    ("pm.request.url.host", "Use new URL(...)."),
    ("pm.request.url.path", "Use pm.request.url.getPath()."),
    ("pm.request.url.port", "Use new URL(...)."),
    ("pm.request.url.protocol", "Use new URL(...)."),
    ("pm.request.url.hash", "Use new URL(...)."),
    ("pm.request.url.variables", ""),
    ("pm.request.url.update", "Assign to pm.request.url."),
    (
        "pm.request.url.addQueryParams",
        "Use pm.request.url.query.add.",
    ),
    (
        "pm.request.url.removeQueryParams",
        "Use pm.request.url.query.remove.",
    ),
    ("pm.request.body.graphql", ""),
    ("pm.request.body.file", ""),
    ("pm.request.addHeader", "Use pm.request.headers.add."),
    ("pm.request.removeHeader", "Use pm.request.headers.remove."),
    ("pm.request.upsertHeader", "Use pm.request.headers.upsert."),
    (
        "pm.request.getHeaders",
        "Use pm.request.headers.toObject().",
    ),
    (
        "pm.request.forEachHeader",
        "Use pm.request.headers.toObject().",
    ),
    ("pm.response.cookies", USE_HEADERS),
    ("pm.response.reason", "Use pm.response.status."),
    ("pm.response.size", "Use pm.response.responseSize."),
    ("pm.response.mime", USE_HEADERS),
    ("pm.response.contentInfo", USE_HEADERS),
    ("pm.response.dataURI", ""),
    ("pm.response.jsonp", ""),
    ("pm.response.stream", ""),
    ("pm.response.details", ""),
    ("pm.response.encoding", ""),
    ("postman.setNextRequest", USE_WORKFLOW),
    ("postman", "Use the pm API."),
];

/// Everything `pm.environment` and the other variable stores have.
const STORES: [&str; 3] = ["pm.environment", "pm.variables", "pm.collectionVariables"];

/// `PropertyList` methods Postman has on headers and query params, and API Lab does not.
const LISTS: [&str; 3] = [
    "pm.request.headers",
    "pm.response.headers",
    "pm.request.url.query",
];
const LIST_METHODS: [&str; 14] = [
    "one",
    "find",
    "filter",
    "map",
    "reduce",
    "idx",
    "indexOf",
    "members",
    "populate",
    "prepend",
    "append",
    "insert",
    "assimilate",
    "eachParent",
];

/// Names the old Postman sandbox defines. The flag says the name must be followed by one of
/// these characters: short names are common in ordinary code.
const LEGACY_GLOBALS: &[(&str, &str, &str)] = &[
    ("require", "(", "Scripts cannot load modules."),
    ("tests", "[.", "Use pm.test(name, fn)."),
    ("responseBody", "", "Use pm.response.text()."),
    ("responseCode", ".", "Use pm.response.code."),
    ("responseHeaders", ".[", USE_HEADERS),
    ("responseTime", "", "Use pm.response.responseTime."),
    ("responseCookies", "", USE_HEADERS),
    ("environment", ".[", USE_ENVIRONMENT),
    ("globals", ".[", USE_ENVIRONMENT),
    ("iteration", "", ""),
    (
        "CryptoJS",
        ".",
        "Use crypto.subtle; see the encryption snippets.",
    ),
    ("cheerio", ".", ""),
    ("xml2Json", "(", ""),
    ("tv4", ".", ""),
    ("Ajv", "(", ""),
    ("moment", "(.", "Use Date."),
    ("_", ".", "Lodash is not loaded."),
];

/// Words of an assertion chain that the catalog lists under another spelling.
const ASSERTION_ALIASES: [&str; 6] = ["eq", "equals", "eqls", "includes", "contains", "but"];

/// Every unsupported call in `code`, in order of first use.
#[must_use]
pub fn check(code: &str) -> Vec<Issue> {
    let bare = without_text(code);
    let chains = chains(&bare);
    let line_starts: Vec<usize> = std::iter::once(0)
        .chain(bare.match_indices('\n').map(|(i, _)| i + 1))
        .collect();
    let line = |at: usize| line_starts.partition_point(|start| *start <= at);

    // First position → issue, so the list follows the script.
    let mut found: BTreeMap<String, (usize, Issue)> = BTreeMap::new();
    let mut add = |what: String, advice: &'static str, at: usize| {
        let (_, issue) = found.entry(what.clone()).or_insert_with(|| {
            (
                at,
                Issue {
                    what,
                    advice,
                    lines: Vec::new(),
                },
            )
        });
        let line = line(at);
        if issue.lines.last() != Some(&line) {
            issue.lines.push(line);
        }
    };

    let declared = declared_names(&chains);
    for chain in &chains {
        let path = chain.names.join(".");
        let root = chain.names[0];
        if root == "pm" {
            if let Some((what, advice)) = unsupported_member(chain, &path) {
                add(what, advice, chain.start);
            } else if chain.names.get(1..3) == Some(&["response", "to"]) {
                if let Some(what) = unsupported_response_assertion(&chain.names) {
                    add(format!("pm.response.to…{what}"), USE_CODE, chain.start);
                }
            } else if path == "pm.expect" && chain.next == Some('(') {
                for (name, at) in unsupported_assertions(&bare, chain.end) {
                    add(
                        format!("the assertion .{name}"),
                        "The test is reported as a warning. Use a supported assertion.",
                        at,
                    );
                }
            }
            continue;
        }
        if declared.contains(&root) {
            continue;
        }
        if let Some((what, advice)) = UNSUPPORTED
            .iter()
            .find(|(what, _)| !what.starts_with("pm.") && starts_with_path(&path, what))
        {
            add((*what).to_owned(), advice, chain.start);
        } else if let Some((name, follow, advice)) =
            LEGACY_GLOBALS.iter().find(|(name, _, _)| *name == root)
        {
            let next = if chain.names.len() > 1 {
                Some('.')
            } else {
                chain.next
            };
            let is_key = chain.next == Some(':') && chain.names.len() == 1;
            if !is_key && (follow.is_empty() || next.is_some_and(|c| follow.contains(c))) {
                add((*name).to_owned(), advice, chain.start);
            }
        }
    }

    let mut issues: Vec<(usize, Issue)> = found.into_values().collect();
    issues.sort_by_key(|(at, _)| *at);
    issues.into_iter().map(|(_, issue)| issue).collect()
}

/// The code with the global `from` called `to`: `from.x()` becomes `to.x()`. Text, comments,
/// members (`a.from`) and names the script declares itself stay.
#[must_use]
pub fn rename_root(code: &str, from: &str, to: &str) -> String {
    let bare = without_text(code);
    let chains = chains(&bare);
    if declared_names(&chains).contains(&from) {
        return code.to_owned();
    }
    let mut out = String::with_capacity(code.len());
    let mut copied = 0;
    for chain in chains.iter().filter(|c| c.names[0] == from) {
        let is_key = chain.next == Some(':') && chain.names.len() == 1;
        if !is_key {
            out.push_str(&code[copied..chain.start]);
            out.push_str(to);
            copied = chain.start + from.len();
        }
    }
    out.push_str(&code[copied..]);
    out
}

/// Whether the code uses one of these globals. Names it declares itself do not count.
#[must_use]
pub fn uses_any(code: &str, globals: &[&str]) -> bool {
    let bare = without_text(code);
    let chains = chains(&bare);
    let declared = declared_names(&chains);
    chains
        .iter()
        .any(|c| globals.contains(&c.names[0]) && !declared.contains(&c.names[0]))
}

fn starts_with_path(path: &str, prefix: &str) -> bool {
    path.strip_prefix(prefix)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
}

fn unsupported_member(chain: &Chain<'_>, path: &str) -> Option<(String, &'static str)> {
    if let Some((what, advice)) = UNSUPPORTED
        .iter()
        .find(|(what, _)| starts_with_path(path, what))
    {
        // `pm.execution.setNextRequest` says more than `pm.execution`.
        let shown = if *what == "pm.execution" { path } else { what };
        return Some((shown.to_owned(), advice));
    }
    for store in STORES {
        if let Some(member) = path.strip_prefix(store).and_then(|r| r.strip_prefix('.')) {
            let member = member.split('.').next().unwrap_or_default();
            let known = ["get", "set", "has", "toObject", "replaceIn"];
            return (!known.contains(&member)).then(|| (format!("{store}.{member}"), ""));
        }
    }
    for list in LISTS {
        if let Some(member) = path.strip_prefix(list).and_then(|r| r.strip_prefix('.')) {
            let missing = LIST_METHODS.contains(&member)
                || (matches!(member, "all" | "each" | "count") && list != "pm.request.url.query");
            return (missing && chain.next == Some('('))
                .then(|| (format!("{list}.{member}"), "Use toObject()."));
        }
    }
    // Members Postman adds later.
    let member = chain.names.get(1)?;
    let known = [
        "expect", "test", "context", "request", "response", "workflow",
    ];
    (!known.contains(member) && !STORES.contains(&format!("pm.{member}").as_str()))
        .then(|| (format!("pm.{member}"), ""))
}

/// `pm.response.to` has only `have.status(...)` and `not`.
fn unsupported_response_assertion(names: &[&str]) -> Option<String> {
    let rest = &names[3..];
    let word = rest
        .iter()
        .find(|name| !["to", "be", "have", "and", "not"].contains(name))?;
    (*word != "status").then(|| format!(".{}", rest.join(".")))
}

fn is_known_assertion(name: &str) -> bool {
    ASSERTION_ALIASES.contains(&name)
        || builtin_catalog()
            .iter()
            .any(|entry| entry.path.strip_prefix("pm.expect().") == Some(name))
}

/// Assertions after `pm.expect(…)` that do nothing; `open` is where its `(` is searched from.
fn unsupported_assertions(bare: &str, open: usize) -> Vec<(String, usize)> {
    let mut out = Vec::new();
    let Some(mut at) = after_call(bare, open) else {
        return out;
    };
    loop {
        let rest = &bare[at..];
        let trimmed = rest.trim_start();
        let Some(member) = trimmed
            .strip_prefix("?.")
            .or_else(|| trimmed.strip_prefix('.'))
        else {
            return out;
        };
        let member = member.trim_start();
        let start = bare.len() - member.len();
        let len = member
            .find(|c| !is_identifier_char(c))
            .unwrap_or(member.len());
        if len == 0 {
            return out;
        }
        let name = &member[..len];
        if !is_known_assertion(name) {
            out.push((name.to_owned(), start));
            return out;
        }
        at = start + len;
        if bare[at..].trim_start().starts_with('(') {
            match after_call(bare, at) {
                Some(end) => at = end,
                None => return out,
            }
        }
    }
}

/// The position after the `(…)` that starts at or after `from`.
fn after_call(bare: &str, from: usize) -> Option<usize> {
    let mut depth = 0_usize;
    for (i, c) in bare[from..].char_indices() {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(from + i + 1);
                }
            }
            _ => {}
        }
    }
    None
}

/// `a.b.c` as written in the code.
struct Chain<'a> {
    names: Vec<&'a str>,
    start: usize,
    end: usize,
    /// The word before it, e.g. `const`.
    before: &'a str,
    /// The first character after it.
    next: Option<char>,
}

fn is_identifier_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// Every member chain, leaving out those that continue a call or an index (`f().x`).
fn chains(bare: &str) -> Vec<Chain<'_>> {
    let mut out: Vec<Chain<'_>> = Vec::new();
    let mut at = 0;
    let mut before = "";
    let mut previous: Option<char> = None;
    while let Some(c) = bare[at..].chars().next() {
        if !is_identifier_char(c) {
            if !c.is_whitespace() {
                previous = Some(c);
                before = "";
            }
            at += c.len_utf8();
            continue;
        }
        let start = at;
        let mut names = Vec::new();
        loop {
            let word = &bare[at..];
            let len = word.find(|c| !is_identifier_char(c)).unwrap_or(word.len());
            names.push(&word[..len]);
            at += len;
            let rest = bare[at..].trim_start();
            let Some(member) = rest.strip_prefix("?.").or_else(|| rest.strip_prefix('.')) else {
                break;
            };
            let member = member.trim_start();
            if !member.starts_with(is_identifier_char) {
                break;
            }
            at = bare.len() - member.len();
        }
        let continues = previous == Some('.') && !bare[..start].trim_end().ends_with("...");
        let last = *names.last().unwrap_or(&"");
        if !continues && !c.is_ascii_digit() {
            out.push(Chain {
                names,
                start,
                end: at,
                before,
                next: bare[at..].trim_start().chars().next(),
            });
        }
        before = last;
        previous = None;
    }
    out
}

/// Names the script declares itself.
fn declared_names<'a>(chains: &[Chain<'a>]) -> Vec<&'a str> {
    chains
        .iter()
        .filter(|c| ["const", "let", "var", "function", "class"].contains(&c.before))
        .map(|c| c.names[0])
        .collect()
}

/// The code with comments and the text of strings, templates and regular expressions replaced
/// by spaces. Line breaks and byte offsets stay; `${…}` in a template is code and stays too.
#[must_use]
pub fn without_text(code: &str) -> String {
    let mut out = String::with_capacity(code.len());
    let mut chars = code.char_indices().peekable();
    // For each open `${`, how many `{` were opened inside it.
    let mut templates: Vec<usize> = Vec::new();
    let blank = |out: &mut String, c: char| {
        if c == '\n' {
            out.push('\n');
        } else {
            out.extend(std::iter::repeat_n(' ', c.len_utf8()));
        }
    };
    let mut in_template = false;
    while let Some((at, c)) = chars.next() {
        if in_template {
            match c {
                '\\' => {
                    blank(&mut out, c);
                    if let Some((_, escaped)) = chars.next() {
                        blank(&mut out, escaped);
                    }
                }
                '`' => {
                    in_template = false;
                    out.push('"');
                }
                '$' if chars.peek().is_some_and(|(_, n)| *n == '{') => {
                    chars.next();
                    out.push_str(" (");
                    templates.push(0);
                    in_template = false;
                }
                _ => blank(&mut out, c),
            }
            continue;
        }
        let next = chars.peek().map(|(_, n)| *n);
        match c {
            '/' if next == Some('/') => {
                blank(&mut out, c);
                while let Some((_, n)) = chars.next_if(|(_, n)| *n != '\n') {
                    blank(&mut out, n);
                }
            }
            '/' if next == Some('*') => {
                let len = code[at + 2..]
                    .find("*/")
                    .map_or(code.len() - at, |end| end + 4);
                blank(&mut out, c);
                while let Some((_, n)) = chars.next_if(|(i, _)| *i < at + len) {
                    blank(&mut out, n);
                }
            }
            '\'' | '"' => {
                out.push('"');
                while let Some((_, n)) = chars.next_if(|(_, n)| *n != '\n') {
                    if n == c {
                        out.push('"');
                        break;
                    }
                    blank(&mut out, n);
                    if n == '\\' {
                        if let Some((_, escaped)) = chars.next() {
                            blank(&mut out, escaped);
                        }
                    }
                }
            }
            '`' => {
                out.push('"');
                in_template = true;
            }
            '/' if starts_regex(&out) => {
                out.push('"');
                let mut in_class = false;
                while let Some((_, n)) = chars.next_if(|(_, n)| *n != '\n') {
                    if n == '/' && !in_class {
                        out.push('"');
                        break;
                    }
                    blank(&mut out, n);
                    match n {
                        '[' => in_class = true,
                        ']' => in_class = false,
                        '\\' => {
                            if let Some((_, escaped)) = chars.next() {
                                blank(&mut out, escaped);
                            }
                        }
                        _ => {}
                    }
                }
            }
            '{' => {
                if let Some(open) = templates.last_mut() {
                    *open += 1;
                }
                out.push(c);
            }
            '}' => match templates.last_mut() {
                Some(0) => {
                    templates.pop();
                    in_template = true;
                    out.push(')');
                }
                Some(open) => {
                    *open -= 1;
                    out.push(c);
                }
                None => out.push(c),
            },
            _ => out.push(c),
        }
    }
    out
}

/// Whether a `/` after `before` starts a regular expression rather than a division.
fn starts_regex(before: &str) -> bool {
    let before = before.trim_end();
    let Some(last) = before.chars().next_back() else {
        return true;
    };
    if is_identifier_char(last) {
        let word_start = before.rfind(|c| !is_identifier_char(c)).map_or(0, |i| {
            i + before[i..].chars().next().map_or(1, char::len_utf8)
        });
        return matches!(
            &before[word_start..],
            "return"
                | "typeof"
                | "case"
                | "in"
                | "of"
                | "delete"
                | "void"
                | "throw"
                | "new"
                | "else"
                | "do"
                | "await"
                | "yield"
        );
    }
    !matches!(last, ')' | ']' | '"')
}
