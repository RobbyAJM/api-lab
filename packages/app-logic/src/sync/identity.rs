//! Endpoint identity, preference and duplicate detection shared by Swagger/OpenAPI sync and
//! gRPC Reflection sync. Endpoints are the workspace API's JSON objects
//! (`{ id, name, folder_id, protocol, config, version, created_at, updated_at }`).

use std::cmp::Ordering;
use std::collections::HashMap;

use crate::js::json::{Object, Value};
use crate::js::trim;

/// Config keys that hold data the user authored and must survive a sync.
pub const USER_DATA_CONFIG_KEYS: [&str; 8] = [
    "auth",
    "pre_request_script",
    "before_response_script",
    "post_request_script",
    "post_response_script",
    "examples",
    "docs",
    "notes",
];

/// `ep.config`, or `null`.
#[must_use]
pub fn config(ep: &Value) -> &Value {
    static NULL: Value = Value::Null;
    ep.get("config").unwrap_or(&NULL)
}

/// `ep.config?.[key]` when truthy.
#[must_use]
pub fn config_truthy<'a>(ep: &'a Value, key: &str) -> Option<&'a Value> {
    config(ep).get(key).filter(|v| v.is_truthy())
}

/// `String(ep.config?.[key] || '')`
#[must_use]
pub fn config_text(ep: &Value, key: &str) -> String {
    config_truthy(ep, key)
        .map(Value::to_display)
        .unwrap_or_default()
}

/// `ep[key]` as text (`''` when absent).
#[must_use]
pub fn text(ep: &Value, key: &str) -> String {
    ep.get(key)
        .filter(|v| !v.is_null())
        .map(Value::to_display)
        .unwrap_or_default()
}

/// The path of a URL for identity purposes: no query/hash, scheme/host or `{{BASE_URL}}`.
fn extract_pathname(url: &str) -> String {
    let trimmed = trim(url);
    if trimmed.is_empty() {
        return "/".to_owned();
    }
    let rest = &trimmed[..trimmed.find(['?', '#']).unwrap_or(trimmed.len())];
    if let Some(scheme) = rest.find("://") {
        let after = &rest[scheme + 3..];
        return after
            .find('/')
            .map_or_else(|| "/".to_owned(), |slash| after[slash..].to_owned());
    }
    if rest.starts_with("{{") {
        let after = rest.find("}}").map_or("", |close| &rest[close + 2..]);
        return if after.starts_with('/') {
            after.to_owned()
        } else {
            format!("/{after}")
        };
    }
    if rest.starts_with('/') {
        return rest.to_owned();
    }
    match rest.find('/') {
        None => {
            if rest.contains(':') || rest.contains('.') {
                "/".to_owned()
            } else {
                format!("/{rest}")
            }
        }
        Some(slash) => {
            let first = &rest[..slash];
            let looks_like_host =
                first.contains('.') || first.contains(':') || first.to_lowercase() == "localhost";
            if looks_like_host {
                rest[slash..].to_owned()
            } else {
                format!("/{rest}")
            }
        }
    }
}

/// Normalizes a route path for identity comparison: no scheme/host/query, no duplicate or
/// trailing slashes, lowercase static segments, and `{}` for path parameters.
#[must_use]
pub fn normalize_route_path(raw_path: &str) -> String {
    let segments: Vec<String> = extract_pathname(raw_path)
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|seg| {
            let is_param = seg.starts_with(':')
                || (seg.starts_with('{') && seg.ends_with('}') && !seg.starts_with("{{"));
            if is_param {
                "{}".to_owned()
            } else {
                seg.to_lowercase()
            }
        })
        .collect();
    format!("/{}", segments.join("/"))
}

/// The normalized route path of an existing HTTP endpoint (prefers `swagger_path`).
#[must_use]
pub fn endpoint_route_path(ep: &Value) -> String {
    match config_truthy(ep, "swagger_path") {
        Some(path) => normalize_route_path(&path.to_display()),
        None => normalize_route_path(&config_text(ep, "url")),
    }
}

/// `METHOD /normalized/path`
#[must_use]
pub fn http_identity_key(method: Option<&str>, path: &str) -> String {
    let method = method.filter(|m| !m.is_empty()).unwrap_or("GET");
    format!("{} {}", method.to_uppercase(), normalize_route_path(path))
}

/// The identity key of an existing HTTP endpoint.
#[must_use]
pub fn http_endpoint_key(ep: &Value) -> String {
    let method = config_truthy(ep, "method").map_or_else(|| "GET".to_owned(), Value::to_display);
    format!("{} {}", method.to_uppercase(), endpoint_route_path(ep))
}

/// `package.Service/Method`
#[must_use]
pub fn grpc_identity_key(service: Option<&str>, method: Option<&str>) -> String {
    format!(
        "{}/{}",
        trim(service.unwrap_or("")),
        trim(method.unwrap_or(""))
    )
}

/// The identity key of an existing gRPC endpoint.
#[must_use]
pub fn grpc_endpoint_key(ep: &Value, fallback_service: Option<&str>) -> String {
    let service = config_truthy(ep, "service")
        .map(Value::to_display)
        .or_else(|| {
            fallback_service
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });
    let method = config_truthy(ep, "method")
        .map(Value::to_display)
        .or_else(|| {
            ep.get("name")
                .filter(|n| n.is_truthy())
                .map(Value::to_display)
        });
    grpc_identity_key(service.as_deref(), method.as_deref())
}

fn is_meaningful(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !trim(s).is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
        Some(_) => true,
    }
}

fn has_custom_auth(auth: Option<&Value>) -> bool {
    let Some(auth) = auth.filter(|a| a.is_truthy() && a.is_object_like()) else {
        return false;
    };
    let kind = auth
        .get("auth_type")
        .filter(|t| t.is_truthy())
        .map(|t| t.to_display().to_lowercase())
        .unwrap_or_default();
    !kind.is_empty() && kind != "inherit"
}

/// How much user-authored data an endpoint carries; the most customized one wins when
/// duplicates are merged.
#[must_use]
pub fn customization_score(ep: &Value) -> f64 {
    let cfg = config(ep);
    let mut score = 0.0;
    if has_custom_auth(cfg.get("auth")) {
        score += 4.0;
    }
    for key in &USER_DATA_CONFIG_KEYS[1..] {
        if is_meaningful(cfg.get(key)) {
            score += 3.0;
        }
    }
    if cfg
        .get("headers_list")
        .and_then(Value::as_array)
        .is_some_and(|h| !h.is_empty())
    {
        score += 1.0;
    }
    let version = match ep.get("version") {
        None | Some(Value::Null) => 1.0,
        Some(v) => v.as_f64().unwrap_or(f64::NAN),
    };
    if version > 1.0 {
        score += (version - 1.0).min(5.0);
    }
    score
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `Date.parse` for ISO 8601 timestamps (`YYYY-MM-DD`, optional `THH:mm[:ss[.fff]]` and
/// `Z`/`±HH:mm`; a space may stand for `T`). Times without an offset are read as UTC.
#[must_use]
pub fn parse_iso_millis(text: &str) -> Option<f64> {
    let b = text.trim().as_bytes();
    let num = |from: usize, len: usize| -> Option<i64> {
        let part = b.get(from..from + len)?;
        part.iter()
            .all(u8::is_ascii_digit)
            .then(|| part.iter().fold(0, |n, d| n * 10 + i64::from(d - b'0')))
    };
    let year = num(0, 4)?;
    let mut i = 4;
    let (mut month, mut day) = (1, 1);
    if b.get(i) == Some(&b'-') {
        month = num(i + 1, 2)?;
        i += 3;
        if b.get(i) == Some(&b'-') {
            day = num(i + 1, 2)?;
            i += 3;
        }
    }
    let (mut hour, mut minute, mut second, mut millis) = (0, 0, 0, 0.0);
    let mut offset_minutes = 0;
    if matches!(b.get(i), Some(b'T' | b't' | b' ')) {
        hour = num(i + 1, 2)?;
        if b.get(i + 3) != Some(&b':') {
            return None;
        }
        minute = num(i + 4, 2)?;
        i += 6;
        if b.get(i) == Some(&b':') {
            second = num(i + 1, 2)?;
            i += 3;
            if b.get(i) == Some(&b'.') {
                let digits = b[i + 1..].iter().take_while(|d| d.is_ascii_digit()).count();
                if digits == 0 {
                    return None;
                }
                let frac: String = b[i + 1..i + 1 + digits.min(3)]
                    .iter()
                    .map(|&d| d as char)
                    .collect();
                millis = format!("{frac:0<3}").parse::<f64>().ok()?;
                i += 1 + digits;
            }
        }
        match b.get(i) {
            None => {}
            Some(b'Z' | b'z') => i += 1,
            Some(&sign @ (b'+' | b'-')) => {
                let oh = num(i + 1, 2)?;
                let (om, len) = if b.get(i + 3) == Some(&b':') {
                    (num(i + 4, 2)?, 6)
                } else {
                    (num(i + 3, 2)?, 5)
                };
                offset_minutes = (oh * 60 + om) * if sign == b'+' { 1 } else { -1 };
                i += len;
            }
            _ => return None,
        }
    }
    let valid = i == b.len()
        && (1..=12).contains(&month)
        && (1..=31).contains(&day)
        && hour <= 24
        && minute < 60
        && second < 60
        && (hour < 24 || (minute == 0 && second == 0 && millis == 0.0));
    if !valid {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds as f64 * 1000.0 + millis)
}

fn time_of(ep: &Value, key: &str) -> f64 {
    ep.get(key)
        .and_then(Value::non_empty_str)
        .and_then(parse_iso_millis)
        .unwrap_or(0.0)
}

fn cmp_f64(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

/// Most preferred first: user customizations, then most recently updated, then most
/// recently created, then id.
#[must_use]
pub fn compare_endpoint_preference(a: &Value, b: &Value) -> Ordering {
    cmp_f64(customization_score(b), customization_score(a))
        .then_with(|| cmp_f64(time_of(b, "updated_at"), time_of(a, "updated_at")))
        .then_with(|| cmp_f64(time_of(b, "created_at"), time_of(a, "created_at")))
        .then_with(|| text(a, "id").cmp(&text(b, "id")))
}

/// Indices of `candidates` from most to least preferred (a stable sort).
#[must_use]
pub fn preference_order(endpoints: &[Value], candidates: &[usize]) -> Vec<usize> {
    let mut sorted = candidates.to_vec();
    sorted.sort_by(|&a, &b| compare_endpoint_preference(&endpoints[a], &endpoints[b]));
    sorted
}

/// A group of endpoints sharing an identity key: the preferred one and the others.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct DuplicateGroup {
    pub key: String,
    pub keep: usize,
    pub duplicates: Vec<usize>,
}

/// Groups endpoints by `keys[i]` and returns the groups with more than one member, in the
/// order their keys first appear.
#[must_use]
pub fn find_duplicate_endpoints(endpoints: &[Value], keys: &[String]) -> Vec<DuplicateGroup> {
    let mut order: Vec<&str> = Vec::new();
    let mut groups: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, key) in keys.iter().enumerate().take(endpoints.len()) {
        let group = groups.entry(key.as_str()).or_default();
        if group.is_empty() {
            order.push(key);
        }
        group.push(i);
    }
    order
        .into_iter()
        .filter_map(|key| {
            let members = &groups[key];
            (members.len() >= 2).then(|| {
                let sorted = preference_order(endpoints, members);
                DuplicateGroup {
                    key: key.to_owned(),
                    keep: sorted[0],
                    duplicates: sorted[1..].to_vec(),
                }
            })
        })
        .collect()
}

/// Copies user-authored config values from duplicates into the kept config where it has
/// none. Returns the merged config and the keys adopted.
#[must_use]
pub fn merge_user_customizations(
    kept_config: &Value,
    endpoints: &[Value],
    duplicates: &[usize],
) -> (Value, Vec<String>) {
    let mut merged_config: Object = match kept_config {
        Value::Object(o) => o.clone(),
        Value::Array(_) => kept_config
            .entries()
            .into_iter()
            .map(|(k, v)| (k, v.clone()))
            .collect(),
        _ => Object::new(),
    };
    let mut merged = Vec::new();
    let sorted = preference_order(endpoints, duplicates);
    for key in USER_DATA_CONFIG_KEYS {
        let usable = |v: Option<&Value>| {
            if key == "auth" {
                has_custom_auth(v)
            } else {
                is_meaningful(v)
            }
        };
        if usable(merged_config.get(key)) {
            continue;
        }
        if let Some(candidate) = sorted
            .iter()
            .map(|&d| config(&endpoints[d]).get(key))
            .find(|c| usable(*c))
            .flatten()
        {
            merged_config.insert(key, candidate.clone());
            merged.push(key.to_owned());
        }
    }
    (Value::Object(merged_config), merged)
}

/// Similarity (0..1) of two route paths: the Dice overlap of their segments, halved when
/// the last static segments differ and again when the parameter counts differ.
#[must_use]
pub fn route_path_similarity(a: &str, b: &str) -> f64 {
    let a_norm = normalize_route_path(a);
    let b_norm = normalize_route_path(b);
    let a_segs: Vec<&str> = a_norm.split('/').filter(|s| !s.is_empty()).collect();
    let b_segs: Vec<&str> = b_norm.split('/').filter(|s| !s.is_empty()).collect();
    if a_segs.is_empty() && b_segs.is_empty() {
        return 1.0;
    }
    if a_segs.is_empty() || b_segs.is_empty() {
        return 0.0;
    }
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for s in &a_segs {
        *counts.entry(s).or_default() += 1;
    }
    let mut overlap = 0usize;
    for s in &b_segs {
        if let Some(c) = counts.get_mut(s).filter(|c| **c > 0) {
            overlap += 1;
            *c -= 1;
        }
    }
    let mut score = (2 * overlap) as f64 / (a_segs.len() + b_segs.len()) as f64;
    let last_static = |segs: &[&str]| {
        segs.iter()
            .rev()
            .find(|s| **s != "{}")
            .map(|s| s.to_string())
    };
    if let (Some(la), Some(lb)) = (last_static(&a_segs), last_static(&b_segs)) {
        if la != lb {
            score *= 0.5;
        }
    }
    let params = |segs: &[&str]| segs.iter().filter(|s| **s == "{}").count();
    if params(&a_segs) != params(&b_segs) {
        score *= 0.5;
    }
    score
}

/// Minimum similarity for a stale endpoint to be treated as a moved one.
pub const MOVED_ROUTE_SIMILARITY_THRESHOLD: f64 = 0.75;
