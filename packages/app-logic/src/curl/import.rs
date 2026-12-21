//! cURL command detection, tokenization and parsing for the HTTP address bar paste-import.
//! Supports bash (`\` continuation, single/double/`$''` quotes), Windows cmd (`^`
//! continuation and `^"` escapes, as produced by "Copy as cURL (cmd)") and PowerShell
//! backtick continuations.

use serde::Serialize;

use crate::js::{self, json, uri::encode_uri_component};
use crate::url_query::parse_query_pairs;

/// `[name, value, description, enabled]`, as the request editor stores rows.
pub type Row = (String, String, String, bool);

fn row(name: impl Into<String>, value: impl Into<String>) -> Row {
    (name.into(), value.into(), String::new(), true)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CurlMultipartField {
    pub name: String,
    pub value: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
}

/// The request editor's `HttpAuth`, limited to what a cURL command can express.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "auth_type", rename_all = "lowercase")]
pub enum CurlAuth {
    None,
    Basic { username: String, password: String },
    Bearer { token: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedCurlRequest {
    pub method: String,
    /// Full URL including the query string (the editor keeps URL and params in sync).
    pub url: String,
    pub query_params: Vec<Row>,
    pub headers: Vec<Row>,
    pub body_type: &'static str,
    pub body: String,
    pub multipart_fields: Vec<CurlMultipartField>,
    pub auth: CurlAuth,
    pub insecure: bool,
    pub compressed: bool,
    pub follow_redirects: bool,
    pub warnings: Vec<String>,
}

fn is_curl_word(chars: &[char], at: usize) -> bool {
    chars.len() >= at + 4
        && chars[at..at + 4]
            .iter()
            .collect::<String>()
            .eq_ignore_ascii_case("curl")
}

fn is_exe_suffix(chars: &[char], at: usize) -> bool {
    chars.len() >= at + 4
        && chars[at..at + 4]
            .iter()
            .collect::<String>()
            .eq_ignore_ascii_case(".exe")
}

fn is_path_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '\\' | ':' | '-')
}

/// `(?=\s|[\\^`]\s|$)` at `at`.
fn ends_command_word(chars: &[char], at: usize) -> bool {
    match chars.get(at) {
        None => true,
        Some(&c) if js::is_space(c) => true,
        Some('\\' | '^' | '`') => chars.get(at + 1).is_some_and(|&c| js::is_space(c)),
        _ => false,
    }
}

/// Length in chars of the `curl` prefix (prompt, optional path, `curl`, optional `.exe`),
/// matching `/^\s*(?:\$\s+|>\s+)?(?:[\w./\\:-]*[\\/])?curl(?:\.exe)?(?=\s|[\\^`]\s|$)/i`.
fn curl_prefix_len(chars: &[char]) -> Option<usize> {
    let mut start = chars.iter().take_while(|&&c| js::is_space(c)).count();
    if matches!(chars.get(start), Some('$' | '>'))
        && chars.get(start + 1).is_some_and(|&c| js::is_space(c))
    {
        start += 1 + chars[start + 1..]
            .iter()
            .take_while(|&&c| js::is_space(c))
            .count();
    }
    let run = chars[start..]
        .iter()
        .take_while(|&&c| is_path_char(c))
        .count();
    // Longest path prefix first (ending in a slash), then no prefix at all.
    let mut word_starts: Vec<usize> = (start + 1..=start + run)
        .rev()
        .filter(|&q| matches!(chars[q - 1], '/' | '\\'))
        .collect();
    word_starts.push(start);
    for q in word_starts {
        if !is_curl_word(chars, q) {
            continue;
        }
        let end = q + 4;
        if is_exe_suffix(chars, end) && ends_command_word(chars, end + 4) {
            return Some(end + 4);
        }
        if ends_command_word(chars, end) {
            return Some(end);
        }
    }
    None
}

/// True when pasted text looks like a cURL command (`curl ...`, `$ curl ...`, `curl.exe ...`).
#[must_use]
pub fn looks_like_curl_command(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let Some(len) = curl_prefix_len(&chars) else {
        return false;
    };
    // At least one argument after `curl`.
    chars[len..].iter().any(|&c| !js::is_space(c))
}

/// Windows cmd syntax: a line ends with `^` (`/\^\s*\r?\n/`) or quotes are caret-escaped.
fn is_cmd_syntax(chars: &[char]) -> bool {
    chars.iter().enumerate().any(|(i, &c)| {
        c == '^'
            && (chars.get(i + 1) == Some(&'"')
                || chars[i + 1..]
                    .iter()
                    .take_while(|&&c| js::is_space(c))
                    .any(|&c| c == '\n'))
    })
}

/// Replaces `marker[ \t]*\n` with a space.
fn join_continuations(chars: &[char], marker: char) -> Vec<char> {
    let mut out = Vec::with_capacity(chars.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == marker {
            let blanks = chars[i + 1..]
                .iter()
                .take_while(|&&c| c == ' ' || c == '\t')
                .count();
            if chars.get(i + 1 + blanks) == Some(&'\n') {
                out.push(' ');
                i += blanks + 2;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// Strips cmd-style caret escapes: `^X` -> `X` (so `^^` -> `^`).
fn strip_cmd_carets(chars: &[char]) -> Vec<char> {
    let mut out = Vec::with_capacity(chars.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '^' && i + 1 < chars.len() {
            out.push(chars[i + 1]);
            i += 2;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn ansi_c_escape(c: char) -> Option<char> {
    Some(match c {
        'n' => '\n',
        't' => '\t',
        'r' => '\r',
        '\\' => '\\',
        '\'' => '\'',
        '"' => '"',
        '0' => '\0',
        'a' => '\u{07}',
        'b' => '\u{08}',
        'e' => '\u{1B}',
        'f' => '\u{0C}',
        'v' => '\u{0B}',
        _ => return None,
    })
}

/// Splits a shell command line into argv tokens. Fails on unterminated quotes.
pub fn tokenize_shell_command(input: &str) -> Result<Vec<String>, String> {
    let normalized = input.replace("\r\n", "\n");
    let chars: Vec<char> = normalized.chars().collect();
    let cmd_mode = is_cmd_syntax(&chars);
    let text = if cmd_mode {
        // Line continuation `^<newline>` first, then the remaining caret escapes.
        strip_cmd_carets(&join_continuations(&chars, '^'))
    } else {
        join_continuations(&join_continuations(&chars, '\\'), '`')
    };

    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut i = 0;

    while i < text.len() {
        let ch = text[i];

        if js::is_space(ch) {
            if in_token {
                tokens.push(std::mem::take(&mut current));
                in_token = false;
            }
            i += 1;
            continue;
        }

        in_token = true;

        if ch == '\'' && !cmd_mode {
            let end = text[i + 1..]
                .iter()
                .position(|&c| c == '\'')
                .ok_or_else(|| "Unterminated single quote".to_owned())?;
            current.extend(&text[i + 1..i + 1 + end]);
            i += end + 2;
            continue;
        }

        if ch == '$' && text.get(i + 1) == Some(&'\'') && !cmd_mode {
            i += 2;
            let mut closed = false;
            while i < text.len() {
                let c = text[i];
                if c == '\\' && i + 1 < text.len() {
                    let next = text[i + 1];
                    if next == 'x' {
                        let hex: String = text[i + 2..]
                            .iter()
                            .take(2)
                            .take_while(|c| c.is_ascii_hexdigit())
                            .collect();
                        if !hex.is_empty() {
                            let code = u32::from_str_radix(&hex, 16).unwrap_or(0);
                            current.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
                            i += 2 + hex.len();
                            continue;
                        }
                    }
                    match ansi_c_escape(next) {
                        Some(e) => current.push(e),
                        None => {
                            current.push('\\');
                            current.push(next);
                        }
                    }
                    i += 2;
                    continue;
                }
                if c == '\'' {
                    closed = true;
                    i += 1;
                    break;
                }
                current.push(c);
                i += 1;
            }
            if !closed {
                return Err("Unterminated $'...' quote".to_owned());
            }
            continue;
        }

        if ch == '"' {
            i += 1;
            let mut closed = false;
            // Bash: a backslash escapes only these inside double quotes; cmd/MSVCRT: only `\"` and `\\`.
            let escapable: &[char] = if cmd_mode {
                &['"', '\\']
            } else {
                &['"', '\\', '$', '`', '\n']
            };
            while i < text.len() {
                let c = text[i];
                if c == '\\' && i + 1 < text.len() {
                    let next = text[i + 1];
                    if escapable.contains(&next) {
                        if next != '\n' {
                            current.push(next);
                        }
                        i += 2;
                    } else {
                        current.push(c);
                        i += 1;
                    }
                    continue;
                }
                if c == '"' {
                    closed = true;
                    i += 1;
                    break;
                }
                current.push(c);
                i += 1;
            }
            if !closed {
                return Err("Unterminated double quote".to_owned());
            }
            continue;
        }

        if ch == '\\' && !cmd_mode && i + 1 < text.len() {
            current.push(text[i + 1]);
            i += 2;
            continue;
        }

        current.push(ch);
        i += 1;
    }

    if in_token {
        tokens.push(current);
    }
    Ok(tokens)
}

/// Short flags that consume a value argument.
const SHORT_WITH_VALUE: &str = "XHdFuAeboTwxmEcDKrUyYzCPQt";

/// Short flags that take no value (known, safely ignorable or handled).
const SHORT_NO_VALUE: &str = "GIkLsSvifgNORnjlpqZ012346MV#aBJh";

/// Long flags that consume a value argument.
const LONG_WITH_VALUE: &[&str] = &[
    "request",
    "header",
    "data",
    "data-raw",
    "data-binary",
    "data-ascii",
    "data-urlencode",
    "json",
    "form",
    "form-string",
    "user",
    "url",
    "user-agent",
    "referer",
    "cookie",
    "cookie-jar",
    "output",
    "max-time",
    "connect-timeout",
    "proxy",
    "proxy-user",
    "cert",
    "key",
    "cacert",
    "capath",
    "resolve",
    "write-out",
    "retry",
    "retry-delay",
    "retry-max-time",
    "limit-rate",
    "oauth2-bearer",
    "upload-file",
    "url-query",
    "request-target",
    "connect-to",
    "interface",
    "cert-type",
    "key-type",
    "pass",
    "max-redirs",
    "max-filesize",
    "proto",
    "proto-redir",
    "trace",
    "trace-ascii",
    "config",
    "dump-header",
    "aws-sigv4",
    "variable",
    "expand-url",
    "expand-data",
    "expand-header",
    "ciphers",
    "tls-max",
    "keepalive-time",
    "local-port",
    "dns-servers",
    "unix-socket",
    "abstract-unix-socket",
    "service-name",
    "login-options",
    "sasl-authzid",
    "stderr",
    "time-cond",
    "range",
    "continue-at",
    "quote",
    "mail-from",
    "mail-rcpt",
    "telnet-option",
    "socks5",
    "socks4",
    "socks4a",
    "socks5-hostname",
    "preproxy",
    "noproxy",
    "netrc-file",
    "ftp-port",
    "happy-eyeballs-timeout-ms",
    "expect100-timeout",
    "output-dir",
    "hsts",
    "alt-svc",
];

fn long_takes_value(name: &str) -> bool {
    LONG_WITH_VALUE.contains(&name)
}

/// `name=value` pairs joined by `&`, with no whitespace anywhere.
fn is_url_encoded_form_body(body: &str) -> bool {
    let trimmed = js::trim(body);
    if trimmed.is_empty() || trimmed.chars().any(js::is_space) {
        return false;
    }
    trimmed
        .split('&')
        .all(|part| part.find('=').is_some_and(|eq| eq > 0))
}

/// Pretty-prints `body` as `JSON.stringify(JSON.parse(body), null, 2)` when it is a JSON
/// object or array.
fn try_format_json(body: &str) -> Option<String> {
    let trimmed = js::trim(body);
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return None;
    }
    json::parse(trimmed)
        .ok()
        .map(|v| json::stringify_pretty(&v, "  "))
}

/// Encodes a single `--data-urlencode` argument the way curl does.
#[must_use]
pub fn encode_curl_data_urlencode(arg: &str) -> String {
    let at = arg.find('@');
    let eq = arg.find('=');
    // `@file` or `name@file` (no `=` before the `@`) reference files: keep verbatim.
    if let Some(at) = at {
        if eq.is_none_or(|eq| at < eq) {
            return arg.to_owned();
        }
    }
    let Some(eq) = eq else {
        return encode_uri_component(arg);
    };
    let (name, content) = (&arg[..eq], &arg[eq + 1..]);
    let encoded = encode_uri_component(content);
    if name.is_empty() {
        encoded
    } else {
        format!("{name}={encoded}")
    }
}

fn parse_header_line(raw: &str) -> Option<(String, String)> {
    match raw.find(':') {
        Some(idx) if idx > 0 => Some((
            js::trim(&raw[..idx]).to_owned(),
            js::trim(&raw[idx + 1..]).to_owned(),
        )),
        _ => {
            // `-H "X-Empty;"` sends an empty header in curl.
            let name = js::trim(raw).strip_suffix(';')?;
            let valid = !name.is_empty()
                && !name
                    .chars()
                    .any(|c| c == ';' || c == ':' || js::is_space(c));
            valid.then(|| (name.to_owned(), String::new()))
        }
    }
}

fn parse_form_field(raw: &str, is_string: bool) -> Option<CurlMultipartField> {
    let idx = raw.find('=').filter(|&i| i > 0)?;
    let name = raw[..idx].to_owned();
    let mut value = raw[idx + 1..].to_owned();
    if !is_string && (value.starts_with('@') || value.starts_with('<')) {
        let spec = &value[1..];
        let mut parts = spec.split(';');
        let path = parts.next().unwrap_or("");
        let content_type = spec
            .split(';')
            .find(|p| js::trim(p).starts_with("type="))
            .map(|p| js::trim(p)["type=".len()..].to_owned());
        let filename = path
            .rsplit(['\\', '/'])
            .next()
            .filter(|f| !f.is_empty())
            .unwrap_or(path)
            .to_owned();
        return Some(CurlMultipartField {
            name,
            value: String::new(),
            enabled: true,
            filename: Some(filename),
            content_type,
        });
    }
    let mut content_type = None;
    if !is_string {
        // `/;type=([^;]+)$/`: only the last `;` segment can match.
        if let Some(semi) = value.rfind(';') {
            if let Some(kind) = value[semi..]
                .strip_prefix(";type=")
                .filter(|k| !k.is_empty())
            {
                content_type = Some(kind.to_owned());
                value.truncate(semi);
            }
        }
    }
    Some(CurlMultipartField {
        name,
        value,
        enabled: true,
        filename: None,
        content_type,
    })
}

/// Collected options while walking the arguments.
#[derive(Default)]
struct Options {
    explicit_method: Option<String>,
    url: Option<String>,
    headers: Vec<Row>,
    data_parts: Vec<String>,
    used_urlencode: bool,
    used_json_flag: bool,
    form_fields: Vec<CurlMultipartField>,
    auth: Option<CurlAuth>,
    get_mode: bool,
    head_mode: bool,
    insecure: bool,
    compressed: bool,
    follow_redirects: bool,
    warnings: Vec<String>,
}

impl Options {
    fn handle(&mut self, flag: &str, value: Option<&str>) {
        let v = value.unwrap_or("");
        match flag {
            "X" | "request" => self.explicit_method = Some(v.to_uppercase()),
            "H" | "header" => match parse_header_line(v) {
                Some((name, value)) if !name.is_empty() => self.headers.push(row(name, value)),
                _ => self.warnings.push(format!(
                    "Ignored malformed header: {}",
                    value.unwrap_or("undefined")
                )),
            },
            "d" | "data" | "data-ascii" | "data-raw" | "data-binary" => {
                if v.starts_with('@') && flag != "data-raw" {
                    self.warnings.push(format!(
                        "File reference {v} cannot be read; inserted as literal text"
                    ));
                }
                self.data_parts.push(v.to_owned());
            }
            "data-urlencode" => {
                self.used_urlencode = true;
                self.data_parts.push(encode_curl_data_urlencode(v));
            }
            "json" => {
                self.used_json_flag = true;
                self.data_parts.push(v.to_owned());
            }
            "F" | "form" | "form-string" => match parse_form_field(v, flag == "form-string") {
                Some(field) => {
                    if field.filename.is_some() {
                        self.warnings.push(format!(
                            "File field \"{}\" needs its file re-selected",
                            field.name
                        ));
                    }
                    self.form_fields.push(field);
                }
                None => self.warnings.push(format!(
                    "Ignored malformed form field: {}",
                    value.unwrap_or("undefined")
                )),
            },
            "u" | "user" => {
                let (username, password) = v.split_once(':').unwrap_or((v, ""));
                self.auth = Some(CurlAuth::Basic {
                    username: username.to_owned(),
                    password: password.to_owned(),
                });
            }
            "oauth2-bearer" => {
                self.auth = Some(CurlAuth::Bearer {
                    token: v.to_owned(),
                })
            }
            "url" => {
                if self.url.is_none() {
                    self.url = Some(v.to_owned());
                }
            }
            "A" | "user-agent" => self.headers.push(row("User-Agent", v)),
            "e" | "referer" => self.headers.push(row("Referer", v)),
            "b" | "cookie" => {
                if v.contains('=') {
                    self.headers.push(row("Cookie", v));
                } else {
                    self.warnings.push(format!(
                        "Cookie file {} ignored",
                        value.unwrap_or("undefined")
                    ));
                }
            }
            "G" | "get" => self.get_mode = true,
            "I" | "head" => self.head_mode = true,
            "k" | "insecure" => self.insecure = true,
            "compressed" => self.compressed = true,
            "L" | "location" => self.follow_redirects = true,
            _ => {}
        }
    }
}

fn has_header(headers: &[Row], name: &str) -> bool {
    headers.iter().any(|(k, ..)| k.to_lowercase() == name)
}

/// Parses a cURL command line into a structured HTTP request.
pub fn parse_curl_command(input: &str) -> Result<ParsedCurlRequest, String> {
    if !looks_like_curl_command(input) {
        return Err("Not a cURL command".to_owned());
    }

    // Drop a leading `$ ` or `> ` prompt.
    let trimmed = js::trim(input);
    let without_prompt = match trimmed.strip_prefix(['$', '>']) {
        Some(rest) if rest.starts_with(js::is_space) => js::trim_start(rest),
        _ => trimmed,
    };
    let tokens = tokenize_shell_command(without_prompt)?;

    let program = tokens.first().map(|t| t.to_lowercase()).unwrap_or_default();
    let is_curl_program = ["curl", "curl.exe"].iter().any(|name| {
        program
            .strip_suffix(name)
            .is_some_and(|before| before.is_empty() || before.ends_with(['/', '\\']))
    });
    if !is_curl_program {
        return Err("Not a cURL command".to_owned());
    }

    let mut o = Options::default();
    let mut i = 1;
    while i < tokens.len() {
        let tok = &tokens[i];

        if tok == "--" {
            if o.url.is_none() {
                o.url = tokens.get(i + 1).cloned();
            }
            break;
        }

        if let Some(long) = tok.strip_prefix("--") {
            let (name, inline_value) = match long.split_once('=') {
                Some((name, value)) if long_takes_value(name) => (name, Some(value)),
                _ => (long, None),
            };
            if long_takes_value(name) {
                let value = match inline_value {
                    Some(v) => v.to_owned(),
                    None => {
                        i += 1;
                        tokens
                            .get(i)
                            .cloned()
                            .ok_or_else(|| format!("Option --{name} requires a value"))?
                    }
                };
                o.handle(name, Some(&value));
            } else {
                o.handle(name, None);
            }
            i += 1;
            continue;
        }

        if tok.starts_with('-') && tok.chars().count() > 1 {
            let flags: Vec<char> = tok.chars().skip(1).collect();
            for (c, &flag) in flags.iter().enumerate() {
                let flag_name = flag.to_string();
                if SHORT_WITH_VALUE.contains(flag) {
                    let attached: String = flags[c + 1..].iter().collect();
                    let value = if attached.is_empty() {
                        i += 1;
                        tokens
                            .get(i)
                            .cloned()
                            .ok_or_else(|| format!("Option -{flag} requires a value"))?
                    } else {
                        attached
                    };
                    o.handle(&flag_name, Some(&value));
                    break;
                }
                if !SHORT_NO_VALUE.contains(flag) {
                    o.warnings.push(format!("Unknown option -{flag} ignored"));
                }
                o.handle(&flag_name, None);
            }
            i += 1;
            continue;
        }

        if o.url.is_none() {
            o.url = Some(tok.clone());
        } else {
            o.warnings.push(format!("Extra argument ignored: {tok}"));
        }
        i += 1;
    }

    let mut url = match o.url.as_deref().map(js::trim) {
        Some(u) if !u.is_empty() => u.to_owned(),
        _ => return Err("No URL found in cURL command".to_owned()),
    };

    // An `Authorization: Bearer <token>` header becomes structured bearer auth (unless -u given).
    let mut headers = o.headers;
    let auth = match o.auth {
        Some(auth) => auth,
        None => {
            let bearer = headers.iter().position(|(k, v, ..)| {
                k.to_lowercase() == "authorization"
                    && v.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("bearer"))
                    && v[6..].starts_with(js::is_space)
                    && !js::trim(&v[6..]).is_empty()
            });
            match bearer {
                Some(idx) => {
                    let (_, value, ..) = headers.remove(idx);
                    CurlAuth::Bearer {
                        token: js::trim(&value[6..]).to_owned(),
                    }
                }
                None => CurlAuth::None,
            }
        }
    };

    let joined_data = o.data_parts.join("&");
    let mut body_type = "none";
    let mut body = String::new();
    let mut multipart_fields = Vec::new();
    let mut warnings = o.warnings;
    let has_data = !o.data_parts.is_empty();

    if o.get_mode && has_data {
        // -G: data is appended to the URL query string.
        let sep = if url.contains('?') {
            if url.ends_with('?') || url.ends_with('&') {
                ""
            } else {
                "&"
            }
        } else {
            "?"
        };
        url = format!("{url}{sep}{joined_data}");
    } else if !o.form_fields.is_empty() {
        body_type = "multipart";
        multipart_fields = o.form_fields.clone();
        if has_data {
            warnings.push("Both -d and -F given; -d data ignored".to_owned());
        }
    } else if has_data {
        let content_type = headers
            .iter()
            .find(|(k, ..)| k.to_lowercase() == "content-type")
            .map(|(_, v, ..)| v.to_lowercase())
            .unwrap_or_default();
        let as_json = try_format_json(&joined_data);
        (body_type, body) = if o.used_json_flag || content_type.contains("json") {
            ("json", as_json.unwrap_or(joined_data))
        } else if content_type.contains("x-www-form-urlencoded") {
            ("form", joined_data)
        } else if !content_type.is_empty() {
            ("text", joined_data)
        } else if let Some(formatted) = as_json {
            ("json", formatted)
        } else if o.used_urlencode || is_url_encoded_form_body(&joined_data) {
            ("form", joined_data)
        } else {
            ("text", joined_data)
        };
    }

    // Drop Content-Type headers the runner sets itself for structured body types
    // (multipart in particular must not carry a stale boundary).
    let expected = match body_type {
        "json" => Some("json"),
        "form" => Some("x-www-form-urlencoded"),
        "multipart" => Some("multipart/form-data"),
        _ => None,
    };
    if let Some(expected) = expected {
        headers.retain(|(k, v, ..)| {
            !(k.to_lowercase() == "content-type" && v.to_lowercase().contains(expected))
        });
    }
    if o.used_json_flag && !has_header(&headers, "accept") {
        headers.push(row("Accept", "application/json"));
    }

    let method = match o.explicit_method.filter(|m| !m.is_empty()) {
        Some(m) => m,
        None if o.head_mode => "HEAD".to_owned(),
        None if o.get_mode => "GET".to_owned(),
        None if has_data || !o.form_fields.is_empty() => "POST".to_owned(),
        None => "GET".to_owned(),
    };

    let query_params = parse_query_pairs(&url)
        .into_iter()
        .map(|(k, v)| row(k, v))
        .collect();

    Ok(ParsedCurlRequest {
        method,
        url,
        query_params,
        headers,
        body_type,
        body,
        multipart_fields,
        auth,
        insecure: o.insecure,
        compressed: o.compressed,
        follow_redirects: o.follow_redirects,
        warnings,
    })
}
