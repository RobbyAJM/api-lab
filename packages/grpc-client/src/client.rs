use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};
use futures::StreamExt;
use prost::Message;
use prost_reflect::{DescriptorPool, DynamicMessage};
use prost_types::FileDescriptorProto;
use serde::de::DeserializeSeed;
use rust_core::dto::{
    GrpcExecutionRequest, GrpcExecutionResponse, GrpcFieldSummary, GrpcMethodSummary, GrpcReflectionRequest,
    GrpcReflectionResponse, GrpcSamplePayloadRequest, GrpcSamplePayloadResponse, GrpcServiceSummary,
};
use tonic::transport::{Channel, ClientTlsConfig, Endpoint};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const STREAM_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(30);
pub const MAX_STREAM_SUMMARY_MESSAGES: usize = 100;

fn push_bounded_stream_message(
    buf: &mut VecDeque<serde_json::Value>,
    msg: serde_json::Value,
    limit: usize,
) {
    if limit == 0 {
        return;
    }
    if buf.len() >= limit {
        buf.pop_front();
    }
    buf.push_back(msg);
}

/// Inserts a plain key/value map as gRPC metadata. Keys are lower-cased (gRPC requires
/// ASCII lowercase); invalid keys or values are skipped.
fn insert_metadata_map<T>(request: &mut tonic::Request<T>, metadata: &HashMap<String, String>) {
    for (k, v) in metadata {
        let key_lower = k.trim().to_lowercase();
        if let Ok(key) = tonic::metadata::MetadataKey::from_bytes(key_lower.as_bytes()) {
            if let Ok(val) = tonic::metadata::MetadataValue::try_from(v.trim()) {
                request.metadata_mut().insert(key, val);
            }
        }
    }
}

/// Wraps a reflection stream in a request carrying the caller's metadata
/// (e.g. `authorization` from the spec Authentication setting).
fn reflection_request<T>(message: T, metadata: &HashMap<String, String>) -> tonic::Request<T> {
    let mut request = tonic::Request::new(message);
    insert_metadata_map(&mut request, metadata);
    request
}

fn apply_request_metadata<T>(request: &mut tonic::Request<T>, req: &GrpcExecutionRequest) {
    insert_metadata_map(request, &req.metadata);

    let Some(auth) = &req.auth else { return };
    match auth.auth_type.to_lowercase().as_str() {
        "bearer" => {
            let Some(token) = auth.token.as_deref().map(str::trim).filter(|v| !v.is_empty()) else { return };
            if request.metadata().get("authorization").is_none() {
                let value = if token.to_lowercase().starts_with("bearer ") {
                    token.to_string()
                } else {
                    format!("Bearer {token}")
                };
                if let Ok(value) = tonic::metadata::MetadataValue::try_from(value) {
                    request.metadata_mut().insert("authorization", value);
                }
            }
        }
        "custom" => {
            let (Some(name), Some(value)) = (&auth.header_name, &auth.header_value) else { return };
            let name = name.trim().to_lowercase();
            if let Ok(key) = tonic::metadata::MetadataKey::from_bytes(name.as_bytes()) {
                if request.metadata().get(&key).is_none() {
                    if let Ok(value) = tonic::metadata::MetadataValue::try_from(value.trim()) {
                        request.metadata_mut().insert(key, value);
                    }
                }
            }
        }
        _ => {}
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetAddressInfo {
    pub host_port: String,
    pub use_tls: bool,
    pub scheme_locked: bool,
}

/// Whether a failed reflection attempt may be retried with the opposite TLS setting.
/// Never downgrades TLS to plaintext when metadata (e.g. credentials) would be sent.
fn may_retry_with_flipped_tls(target: &TargetAddressInfo, metadata: &HashMap<String, String>) -> bool {
    !target.scheme_locked && !(target.use_tls && !metadata.is_empty())
}

pub fn parse_target_address(addr: &str, explicit_tls: Option<bool>) -> TargetAddressInfo {
    let raw = addr.trim();
    let (clean, scheme_locked, scheme_tls) = if let Some(rest) = raw.strip_prefix("grpcs://") {
        (rest, true, Some(true))
    } else if let Some(rest) = raw.strip_prefix("https://") {
        (rest, true, Some(true))
    } else if let Some(rest) = raw.strip_prefix("grpc://") {
        (rest, false, None)
    } else if let Some(rest) = raw.strip_prefix("http://") {
        (rest, true, Some(false))
    } else {
        (raw, false, None)
    };

    let host_port = clean.trim_end_matches('/').to_string();
    let host_part = host_port.split(':').next().unwrap_or(&host_port);
    let is_local = host_part == "localhost"
        || host_part == "127.0.0.1"
        || host_part == "0.0.0.0"
        || host_part == "::1";

    let use_tls = if let Some(tls) = explicit_tls {
        tls
    } else if let Some(tls) = scheme_tls {
        tls
    } else if host_port.ends_with(":443") {
        true
    } else if !is_local && host_part.contains('.') {
        true
    } else {
        false
    };

    TargetAddressInfo {
        host_port,
        use_tls,
        scheme_locked,
    }
}

async fn create_channel_direct(addr: &str, use_tls: bool) -> Result<Channel, String> {
    create_channel_with_timeout(addr, use_tls, Some(REQUEST_TIMEOUT)).await
}

async fn create_channel_with_timeout(
    addr: &str,
    use_tls: bool,
    request_timeout: Option<Duration>,
) -> Result<Channel, String> {
    let mut clean = addr.trim().to_string();
    if let Some(rest) = clean.strip_prefix("grpcs://") {
        clean = rest.to_string();
    } else if let Some(rest) = clean.strip_prefix("https://") {
        clean = rest.to_string();
    } else if let Some(rest) = clean.strip_prefix("grpc://") {
        clean = rest.to_string();
    } else if let Some(rest) = clean.strip_prefix("http://") {
        clean = rest.to_string();
    }
    clean = clean.trim_end_matches('/').to_string();

    let endpoint_str = if use_tls {
        if clean.ends_with(":80") {
            format!("https://{}", clean.trim_end_matches(":80"))
        } else {
            format!("https://{}", clean)
        }
    } else {
        if clean.ends_with(":443") {
            format!("http://{}", clean.trim_end_matches(":443"))
        } else {
            format!("http://{}", clean)
        }
    };

    let mut endpoint = Endpoint::from_shared(endpoint_str)
        .map_err(|e| format!("invalid server address URL: {e}"))?
        .connect_timeout(CONNECT_TIMEOUT);

    if let Some(timeout) = request_timeout {
        endpoint = endpoint.timeout(timeout);
    } else {
        endpoint = endpoint
            .http2_keep_alive_interval(STREAM_KEEPALIVE_INTERVAL)
            .keep_alive_while_idle(true);
    }

    if use_tls {
        let tls = ClientTlsConfig::new().with_native_roots();
        endpoint = endpoint
            .tls_config(tls)
            .map_err(|e| format!("failed to configure TLS: {e}"))?;
    }

    tokio::time::timeout(CONNECT_TIMEOUT, endpoint.connect())
        .await
        .map_err(|_| format!("connection timed out after {}s", CONNECT_TIMEOUT.as_secs()))?
        .map_err(|e| {
            let mut err_str = format!("{e:?}");
            let mut cur: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(&e);
            while let Some(source) = cur {
                err_str.push_str(&format!(" -> {source}"));
                cur = source.source();
            }
            format!("failed to connect to gRPC server: {e} ({err_str})")
        })
}

pub async fn create_channel(addr: &str, use_tls: bool) -> Result<Channel, String> {
    create_channel_smart(addr, Some(use_tls)).await.map(|(c, _)| c)
}

pub async fn create_channel_smart(addr: &str, explicit_tls: Option<bool>) -> Result<(Channel, bool), String> {
    let target = parse_target_address(addr, explicit_tls);

    match create_channel_direct(&target.host_port, target.use_tls).await {
        Ok(c) => Ok((c, target.use_tls)),
        Err(e) => {
            if !target.scheme_locked {
                let fallback_tls = !target.use_tls;
                if let Ok(c) = create_channel_direct(&target.host_port, fallback_tls).await {
                    return Ok((c, fallback_tls));
                }
            }
            Err(e)
        }
    }
}

async fn try_discover_all_versions(
    channel: Channel,
    metadata: &HashMap<String, String>,
) -> Result<GrpcReflectionResponse, String> {
    // Try v1 first
    match try_discover_v1(channel.clone(), metadata).await {
        Ok(res) if !res.services.is_empty() => return Ok(res),
        _ => {}
    }

    // Fallback to v1alpha
    try_discover_v1alpha(channel, metadata).await
}

// Try v1 first, fallback to v1alpha, with auto TLS negotiation for remote domains
pub async fn discover_services(
    req: GrpcReflectionRequest,
) -> GrpcReflectionResponse {
    let target = parse_target_address(&req.server_address, req.use_tls);

    // 1. Try initial connection & discovery
    let first_res = match create_channel_direct(&target.host_port, target.use_tls).await {
        Ok(c) => try_discover_all_versions(c, &req.metadata).await,
        Err(e) => Err(e),
    };

    if let Ok(res) = &first_res {
        if !res.services.is_empty() {
            return res.clone();
        }
    }

    // 2. If initial attempt failed and scheme wasn't locked, try fallback
    //    (never TLS -> plaintext when credentials are attached)
    if may_retry_with_flipped_tls(&target, &req.metadata) {
        let fallback_tls = !target.use_tls;
        if let Ok(c) = create_channel_direct(&target.host_port, fallback_tls).await {
            if let Ok(res) = try_discover_all_versions(c, &req.metadata).await {
                if !res.services.is_empty() {
                    return res;
                }
            }
        }
    }

    let err_msg = match first_res {
        Ok(res) => res.error.unwrap_or_else(|| "No services discovered".into()),
        Err(e) => e,
    };

    GrpcReflectionResponse {
        services: Vec::new(),
        schemas: HashMap::new(),
        error: Some(format!(
            "Reflection discovery failed: {err_msg}. gRPC server reflection unavailable on target; reflection required."
        )),
    }
}

async fn try_discover_v1(
    channel: Channel,
    metadata: &HashMap<String, String>,
) -> Result<GrpcReflectionResponse, String> {
    use tonic_reflection::pb::v1::server_reflection_client::ServerReflectionClient;
    use tonic_reflection::pb::v1::server_reflection_request::MessageRequest;
    use tonic_reflection::pb::v1::server_reflection_response::MessageResponse;
    use tonic_reflection::pb::v1::ServerReflectionRequest;

    let mut client = ServerReflectionClient::new(channel);
    let (tx, rx) = tokio::sync::mpsc::channel(20);
    let outbound = tokio_stream::wrappers::ReceiverStream::new(rx);

    let list_req = ServerReflectionRequest {
        host: String::new(),
        message_request: Some(MessageRequest::ListServices(String::new())),
    };

    tx.send(list_req).await.map_err(|e| e.to_string())?;

    let mut response_stream = tokio::time::timeout(REQUEST_TIMEOUT, client.server_reflection_info(reflection_request(outbound, metadata)))
        .await
        .map_err(|_| "v1 reflection request timed out".to_string())?
        .map_err(|e| e.to_string())?
        .into_inner();

    let first_res = tokio::time::timeout(REQUEST_TIMEOUT, response_stream.next())
        .await
        .map_err(|_| "v1 stream response timed out".to_string())?
        .ok_or_else(|| "empty stream".to_string())?
        .map_err(|e| e.to_string())?;

    let service_names = match first_res.message_response {
        Some(MessageResponse::ListServicesResponse(ls)) => {
            ls.service.into_iter().map(|s| s.name).collect::<Vec<_>>()
        }
        _ => return Err("unexpected v1 response type".into()),
    };

    let target_services: Vec<String> = service_names
        .into_iter()
        .filter(|s| !s.starts_with("grpc.reflection"))
        .collect();

    let mut raw_protos: HashMap<String, FileDescriptorProto> = HashMap::new();

    for service_name in &target_services {
        let sym_req = ServerReflectionRequest {
            host: String::new(),
            message_request: Some(MessageRequest::FileContainingSymbol(service_name.clone())),
        };

        if tx.send(sym_req).await.is_ok() {
            if let Ok(Some(Ok(res))) = tokio::time::timeout(REQUEST_TIMEOUT, response_stream.next()).await {
                if let Some(MessageResponse::FileDescriptorResponse(fdr)) = res.message_response {
                    for fd_bytes in fdr.file_descriptor_proto {
                        if let Ok(proto) = FileDescriptorProto::decode(&fd_bytes[..]) {
                            if let Some(ref name) = proto.name {
                                raw_protos.insert(name.clone(), proto);
                            }
                        }
                    }
                }
            }
        }
    }

    let summaries = extract_summaries(&raw_protos);
    let all_schemas = extract_all_schemas(&raw_protos);
    if summaries.is_empty() {
        return Err("No user services discovered via v1 reflection".into());
    }

    Ok(GrpcReflectionResponse {
        services: summaries,
        schemas: all_schemas,
        error: None,
    })
}

async fn try_discover_v1alpha(
    channel: Channel,
    metadata: &HashMap<String, String>,
) -> Result<GrpcReflectionResponse, String> {
    use tonic_reflection::pb::v1alpha::server_reflection_client::ServerReflectionClient;
    use tonic_reflection::pb::v1alpha::server_reflection_request::MessageRequest;
    use tonic_reflection::pb::v1alpha::server_reflection_response::MessageResponse;
    use tonic_reflection::pb::v1alpha::ServerReflectionRequest;

    let mut client = ServerReflectionClient::new(channel);
    let (tx, rx) = tokio::sync::mpsc::channel(20);
    let outbound = tokio_stream::wrappers::ReceiverStream::new(rx);

    let list_req = ServerReflectionRequest {
        host: String::new(),
        message_request: Some(MessageRequest::ListServices(String::new())),
    };

    tx.send(list_req).await.map_err(|e| e.to_string())?;

    let mut response_stream = tokio::time::timeout(REQUEST_TIMEOUT, client.server_reflection_info(reflection_request(outbound, metadata)))
        .await
        .map_err(|_| "v1alpha reflection request timed out".to_string())?
        .map_err(|e| e.to_string())?
        .into_inner();

    let first_res = tokio::time::timeout(REQUEST_TIMEOUT, response_stream.next())
        .await
        .map_err(|_| "v1alpha stream response timed out".to_string())?
        .ok_or_else(|| "empty stream".to_string())?
        .map_err(|e| e.to_string())?;

    let service_names = match first_res.message_response {
        Some(MessageResponse::ListServicesResponse(ls)) => {
            ls.service.into_iter().map(|s| s.name).collect::<Vec<_>>()
        }
        _ => return Err("unexpected v1alpha response type".into()),
    };

    let target_services: Vec<String> = service_names
        .into_iter()
        .filter(|s| !s.starts_with("grpc.reflection"))
        .collect();

    let mut raw_protos: HashMap<String, FileDescriptorProto> = HashMap::new();

    for service_name in &target_services {
        let sym_req = ServerReflectionRequest {
            host: String::new(),
            message_request: Some(MessageRequest::FileContainingSymbol(service_name.clone())),
        };

        if tx.send(sym_req).await.is_ok() {
            if let Ok(Some(Ok(res))) = tokio::time::timeout(REQUEST_TIMEOUT, response_stream.next()).await {
                if let Some(MessageResponse::FileDescriptorResponse(fdr)) = res.message_response {
                    for fd_bytes in fdr.file_descriptor_proto {
                        if let Ok(proto) = FileDescriptorProto::decode(&fd_bytes[..]) {
                            if let Some(ref name) = proto.name {
                                raw_protos.insert(name.clone(), proto);
                            }
                        }
                    }
                }
            }
        }
    }

    let summaries = extract_summaries(&raw_protos);
    let all_schemas = extract_all_schemas(&raw_protos);
    if summaries.is_empty() {
        return Ok(GrpcReflectionResponse {
            services: Vec::new(),
            schemas: HashMap::new(),
            error: Some("No user services discovered via reflection. gRPC server reflection unavailable on target; reflection required.".into()),
        });
    }

    Ok(GrpcReflectionResponse {
        services: summaries,
        schemas: all_schemas,
        error: None,
    })
}

fn format_proto_field_type(field: &prost_types::FieldDescriptorProto) -> String {
    let base_type = match field.r#type {
        Some(1) => "double".to_string(),
        Some(2) => "float".to_string(),
        Some(3) => "int64".to_string(),
        Some(4) => "uint64".to_string(),
        Some(5) => "int32".to_string(),
        Some(6) => "fixed64".to_string(),
        Some(7) => "fixed32".to_string(),
        Some(8) => "bool".to_string(),
        Some(9) => "string".to_string(),
        Some(10) => "group".to_string(),
        Some(11) => {
            field
                .type_name
                .as_deref()
                .map(|s| s.trim_start_matches('.').split('.').last().unwrap_or(s).to_string())
                .unwrap_or_else(|| "message".to_string())
        }
        Some(12) => "bytes".to_string(),
        Some(13) => "uint32".to_string(),
        Some(14) => {
            field
                .type_name
                .as_deref()
                .map(|s| s.trim_start_matches('.').split('.').last().unwrap_or(s).to_string())
                .unwrap_or_else(|| "enum".to_string())
        }
        Some(15) => "sfixed32".to_string(),
        Some(16) => "sfixed64".to_string(),
        Some(17) => "sint32".to_string(),
        Some(18) => "sint64".to_string(),
        _ => "unknown".to_string(),
    };

    if field.label == Some(3) {
        format!("{}[]", base_type)
    } else {
        base_type
    }
}

fn add_message_to_map<'a>(
    msg: &'a prost_types::DescriptorProto,
    prefix: &str,
    map: &mut HashMap<String, &'a prost_types::DescriptorProto>,
) {
    let msg_name = msg.name.as_deref().unwrap_or("");
    let full_name = if prefix.is_empty() {
        msg_name.to_string()
    } else {
        format!("{}.{}", prefix, msg_name)
    };

    map.insert(full_name.clone(), msg);
    map.insert(format!(".{}", full_name), msg);
    map.insert(msg_name.to_string(), msg);

    for nested in &msg.nested_type {
        add_message_to_map(nested, &full_name, map);
    }
}

fn collect_messages<'a>(
    protos: &'a HashMap<String, FileDescriptorProto>,
) -> HashMap<String, &'a prost_types::DescriptorProto> {
    let mut map = HashMap::new();
    for proto in protos.values() {
        let pkg = proto.package.as_deref().unwrap_or("");
        for msg in &proto.message_type {
            add_message_to_map(msg, pkg, &mut map);
        }
    }
    map
}

pub fn extract_message_fields(
    msg_map: &HashMap<String, &prost_types::DescriptorProto>,
    message_type: &str,
) -> Vec<GrpcFieldSummary> {
    let clean = message_type.trim_start_matches('.');
    let Some(msg) = msg_map.get(clean).or_else(|| msg_map.get(message_type)) else {
        return Vec::new();
    };

    let mut fields = Vec::new();
    let mut handled_oneofs = std::collections::HashSet::new();

    for f in &msg.field {
        if let Some(idx) = f.oneof_index {
            let uidx = idx as usize;
            if handled_oneofs.insert(uidx) {
                let oneof_name = msg
                    .oneof_decl
                    .get(uidx)
                    .and_then(|o| o.name.clone())
                    .unwrap_or_else(|| format!("_{}", f.name.as_deref().unwrap_or("oneof")));
                fields.push(GrpcFieldSummary {
                    name: oneof_name,
                    field_type: "OneOf".to_string(),
                });
            }
        } else {
            fields.push(GrpcFieldSummary {
                name: f.name.clone().unwrap_or_default(),
                field_type: format_proto_field_type(f),
            });
        }
    }

    fields
}

pub fn extract_all_schemas(
    raw_protos: &HashMap<String, FileDescriptorProto>,
) -> HashMap<String, Vec<GrpcFieldSummary>> {
    let msg_map = collect_messages(raw_protos);
    let mut schemas = HashMap::new();

    for (key, msg) in &msg_map {
        if key.starts_with('.') {
            continue;
        }
        let fields = extract_message_fields(&msg_map, key);
        if let Some(short_name) = msg.name.as_deref() {
            schemas.insert(short_name.to_string(), fields.clone());
        }
        schemas.insert(key.to_string(), fields);
    }

    schemas
}

pub fn extract_summaries(raw_protos: &HashMap<String, FileDescriptorProto>) -> Vec<GrpcServiceSummary> {
    let msg_map = collect_messages(raw_protos);
    let all_schemas = extract_all_schemas(raw_protos);
    let mut summaries = Vec::new();
    for proto in raw_protos.values() {
        let pkg = proto.package.as_deref().unwrap_or("");
        for svc in &proto.service {
            let svc_name = if pkg.is_empty() {
                svc.name.clone().unwrap_or_default()
            } else {
                format!("{}.{}", pkg, svc.name.as_deref().unwrap_or_default())
            };

            let methods = svc
                .method
                .iter()
                .map(|m| {
                    let in_type = m.input_type.as_deref().unwrap_or("").trim_start_matches('.');
                    let out_type = m.output_type.as_deref().unwrap_or("").trim_start_matches('.');
                    let client_streaming = m.client_streaming.unwrap_or(false);
                    let server_streaming = m.server_streaming.unwrap_or(false);
                    let stream_type = if client_streaming && server_streaming {
                        "bidi_stream".to_string()
                    } else if client_streaming || server_streaming {
                        "omni_stream".to_string()
                    } else {
                        "unary".to_string()
                    };

                    let req_fields =
                        extract_message_fields(&msg_map, m.input_type.as_deref().unwrap_or(""));
                    let res_fields =
                        extract_message_fields(&msg_map, m.output_type.as_deref().unwrap_or(""));

                    GrpcMethodSummary {
                        name: m.name.clone().unwrap_or_default(),
                        input_type: in_type.to_string(),
                        output_type: out_type.to_string(),
                        is_client_streaming: client_streaming,
                        is_server_streaming: server_streaming,
                        stream_type,
                        request_fields: req_fields,
                        response_fields: res_fields,
                    }
                })
                .collect();

            summaries.push(GrpcServiceSummary {
                name: svc_name,
                methods,
                schemas: all_schemas.clone(),
            });
        }
    }
    summaries.sort_by(|a, b| a.name.cmp(&b.name));
    summaries
}

async fn connect_and_fetch_pool(
    addr: &str,
    service: &str,
    explicit_tls: Option<bool>,
    request_timeout: Option<Duration>,
    metadata: &HashMap<String, String>,
) -> Result<(Channel, DescriptorPool), String> {
    let target = parse_target_address(addr, explicit_tls);

    let first_res = match create_channel_with_timeout(&target.host_port, target.use_tls, request_timeout).await {
        Ok(c) => match fetch_pool_for_symbol(c.clone(), service, metadata).await {
            Ok(pool) => return Ok((c, pool)),
            Err(e) => Err(e),
        },
        Err(e) => Err(e),
    };

    if may_retry_with_flipped_tls(&target, metadata) {
        let fallback_tls = !target.use_tls;
        if let Ok(c) = create_channel_with_timeout(&target.host_port, fallback_tls, request_timeout).await {
            if let Ok(pool) = fetch_pool_for_symbol(c.clone(), service, metadata).await {
                return Ok((c, pool));
            }
        }
    }

    first_res
}

pub async fn execute_unary(req: GrpcExecutionRequest) -> GrpcExecutionResponse {
    let start = Instant::now();

    let unary_timeout = Duration::from_millis(req.timeout_ms.unwrap_or(REQUEST_TIMEOUT.as_millis() as u64));
    // ponytail: fallback handles mixed env ports; full URL parser planned if per-service config needed
    let (channel, pool) = match connect_and_fetch_pool(&req.server_address, &req.service, req.use_tls, Some(unary_timeout), &HashMap::new()).await {
        Ok(cp) => cp,
        Err(e) => {
            return GrpcExecutionResponse {
                status_code: 14,
                status_message: "Reflection error".into(),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Failed to retrieve service reflection: {e}")),
            };
        }
    };

    let service_desc = match pool.get_service_by_name(&req.service) {
        Some(s) => s,
        None => match pool.services().find(|s| s.full_name() == req.service || s.name() == req.service || s.full_name().ends_with(&format!(".{}", req.service))) {
            Some(s) => s,
            None => {
                return GrpcExecutionResponse {
                    status_code: 12, // UNIMPLEMENTED
                    status_message: format!("Service '{}' not found in server reflection", req.service),
                    response_time_ms: start.elapsed().as_millis() as u64,
                    response_size_bytes: 0,
                    metadata: HashMap::new(),
                    body: serde_json::Value::Null,
                    error: Some(format!("Service '{}' not found. gRPC server reflection unavailable on target; reflection required.", req.service)),
                };
            }
        },
    };

    let method_desc = match service_desc.methods().find(|m| m.name() == req.method) {
        Some(m) => m,
        None => {
            return GrpcExecutionResponse {
                status_code: 12,
                status_message: format!("Method '{}' not found on service '{}'", req.method, req.service),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Method '{}' not found", req.method)),
            };
        }
    };

    let input_desc = method_desc.input();
    let dynamic_input: DynamicMessage = match input_desc.clone().deserialize(req.payload.clone()) {
        Ok(msg) => msg,
        Err(e) => {
            return GrpcExecutionResponse {
                status_code: 3,
                status_message: format!("Invalid JSON: {e}"),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Failed to parse payload: {e}")),
            };
        }
    };

    let mut buf = Vec::new();
    if let Err(e) = prost::Message::encode(&dynamic_input, &mut buf) {
        return GrpcExecutionResponse {
            status_code: 3,
            status_message: format!("Encoding error: {e}"),
            response_time_ms: start.elapsed().as_millis() as u64,
            response_size_bytes: 0,
            metadata: HashMap::new(),
            body: serde_json::Value::Null,
            error: Some(format!("Failed to encode dynamic protobuf message: {e}")),
        };
    }

    // Call unary RPC via tonic Grpc client
    let mut grpc_client = tonic::client::Grpc::new(channel);
    let path = format!("/{}/{}", service_desc.full_name(), req.method);
    let http_path = match http::uri::PathAndQuery::from_maybe_shared(path.clone()) {
        Ok(p) => p,
        Err(e) => {
            return GrpcExecutionResponse {
                status_code: 3,
                status_message: format!("Invalid RPC path: {e}"),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Invalid path: {e}")),
            };
        }
    };

    let mut tonic_req = tonic::Request::new(buf);
    apply_request_metadata(&mut tonic_req, &req);

    let timeout_ms = req.timeout_ms.unwrap_or(30_000);
    let codec = DynamicRawCodec;

    if let Err(e) = grpc_client.ready().await {
        return GrpcExecutionResponse {
            status_code: 14,
            status_message: format!("Channel not ready: {e}"),
            response_time_ms: start.elapsed().as_millis() as u64,
            response_size_bytes: 0,
            metadata: HashMap::new(),
            body: serde_json::Value::Null,
            error: Some(format!("Failed to prepare gRPC channel: {e}")),
        };
    }

    let res = tokio::time::timeout(
        std::time::Duration::from_millis(timeout_ms),
        grpc_client.unary(tonic_req, http_path, codec),
    )
    .await;

    let elapsed = start.elapsed().as_millis() as u64;

    match res {
        Ok(Ok(response)) => {
            let mut meta_map = HashMap::new();
            for kv in response.metadata().iter() {
                if let tonic::metadata::KeyAndValueRef::Ascii(k, v) = kv {
                    if let Ok(str_val) = v.to_str() {
                        meta_map.insert(k.as_str().to_string(), str_val.to_string());
                    }
                }
            }

            let resp_bytes = response.into_inner();
            let size = resp_bytes.len();
            let output_desc = method_desc.output();

            let dynamic_output = match DynamicMessage::decode(output_desc, &resp_bytes[..]) {
                Ok(msg) => msg,
                Err(e) => {
                    return GrpcExecutionResponse {
                        status_code: 2, // UNKNOWN
                        status_message: format!("Failed to decode output message: {e}"),
                        response_time_ms: elapsed,
                        response_size_bytes: size,
                        metadata: meta_map,
                        body: serde_json::Value::Null,
                        error: Some(format!("Failed to decode response: {e}")),
                    };
                }
            };

            let body_val = match serde_json::to_value(&dynamic_output) {
                Ok(v) => v,
                Err(e) => serde_json::json!({ "error": format!("Serialization error: {e}") }),
            };

            GrpcExecutionResponse {
                status_code: 0, // OK
                status_message: "OK".into(),
                response_time_ms: elapsed,
                response_size_bytes: size,
                metadata: meta_map,
                body: body_val,
                error: None,
            }
        }
        Ok(Err(status)) => {
            let mut meta_map = HashMap::new();
            for kv in status.metadata().iter() {
                if let tonic::metadata::KeyAndValueRef::Ascii(k, v) = kv {
                    if let Ok(str_val) = v.to_str() {
                        meta_map.insert(k.as_str().to_string(), str_val.to_string());
                    }
                }
            }

            GrpcExecutionResponse {
                status_code: status.code() as i32,
                status_message: status.message().to_string(),
                response_time_ms: elapsed,
                response_size_bytes: 0,
                metadata: meta_map,
                body: serde_json::Value::Null,
                error: Some(format!("gRPC status [{}]: {}", status.code(), status.message())),
            }
        }
        Err(_) => GrpcExecutionResponse {
            status_code: 4, // DEADLINE_EXCEEDED
            status_message: "Request deadline exceeded".into(),
            response_time_ms: elapsed,
            response_size_bytes: 0,
            metadata: HashMap::new(),
            body: serde_json::Value::Null,
            error: Some("gRPC request timed out".into()),
        },
    }
}

/// `status_message` of a stream the caller cancelled (status stays 0, like a normal end).
/// The result of a stream cancelled while it was still being established.
fn cancelled_before_response(elapsed_ms: u64) -> GrpcExecutionResponse {
    GrpcExecutionResponse {
        status_code: 0,
        status_message: STREAM_CANCELLED_MESSAGE.into(),
        response_time_ms: elapsed_ms,
        response_size_bytes: 0,
        metadata: HashMap::new(),
        body: serde_json::Value::Array(Vec::new()),
        error: None,
    }
}

pub const STREAM_CANCELLED_MESSAGE: &str = "Stream cancelled";

pub async fn execute_streaming<F>(
    req: GrpcExecutionRequest,
    on_message: F,
    cancel_rx: tokio::sync::oneshot::Receiver<()>,
) -> GrpcExecutionResponse
where
    F: FnMut(serde_json::Value) + Send + 'static,
{
    execute_streaming_with_outbound(req, on_message, cancel_rx, None).await
}

pub async fn execute_streaming_with_outbound<F>(
    req: GrpcExecutionRequest,
    mut on_message: F,
    mut cancel_rx: tokio::sync::oneshot::Receiver<()>,
    outbound_rx: Option<tokio::sync::mpsc::Receiver<serde_json::Value>>,
) -> GrpcExecutionResponse
where
    F: FnMut(serde_json::Value) + Send + 'static,
{
    let start = Instant::now();

    // Streams omit total request deadline so long-lived Market Data / workflow listeners stay open
    let (channel, pool) = match connect_and_fetch_pool(&req.server_address, &req.service, req.use_tls, None, &HashMap::new()).await {
        Ok(cp) => cp,
        Err(e) => {
            return GrpcExecutionResponse {
                status_code: 14,
                status_message: "Reflection error".into(),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Failed to retrieve service reflection: {e}")),
            };
        }
    };

    let service_desc = match pool.get_service_by_name(&req.service) {
        Some(s) => s,
        None => match pool.services().find(|s| s.name() == req.service || s.name().ends_with(&format!(".{}", req.service))) {
            Some(s) => s,
            None => {
                return GrpcExecutionResponse {
                    status_code: 12,
                    status_message: format!("Service '{}' not found", req.service),
                    response_time_ms: start.elapsed().as_millis() as u64,
                    response_size_bytes: 0,
                    metadata: HashMap::new(),
                    body: serde_json::Value::Null,
                    error: Some(format!("Service '{}' not found in server reflection", req.service)),
                };
            }
        },
    };

    let method_desc = match service_desc.methods().find(|m| m.name() == req.method) {
        Some(m) => m,
        None => {
            return GrpcExecutionResponse {
                status_code: 12,
                status_message: format!("Method '{}' not found", req.method),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Method '{}' not found", req.method)),
            };
        }
    };

    let input_desc = method_desc.input();
    let dynamic_input: DynamicMessage = match input_desc.clone().deserialize(req.payload.clone()) {
        Ok(msg) => msg,
        Err(e) => {
            return GrpcExecutionResponse {
                status_code: 3,
                status_message: format!("Invalid JSON: {e}"),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Failed to parse payload: {e}")),
            };
        }
    };

    let mut buf = Vec::new();
    if let Err(e) = prost::Message::encode(&dynamic_input, &mut buf) {
        return GrpcExecutionResponse {
            status_code: 3,
            status_message: format!("Encoding error: {e}"),
            response_time_ms: start.elapsed().as_millis() as u64,
            response_size_bytes: 0,
            metadata: HashMap::new(),
            body: serde_json::Value::Null,
            error: Some(format!("Failed to encode dynamic protobuf message: {e}")),
        };
    }

    let mut grpc_client = tonic::client::Grpc::new(channel);
    let path = format!("/{}/{}", service_desc.full_name(), req.method);
    let http_path = match http::uri::PathAndQuery::from_maybe_shared(path.clone()) {
        Ok(p) => p,
        Err(e) => {
            return GrpcExecutionResponse {
                status_code: 3,
                status_message: format!("Invalid RPC path: {e}"),
                response_time_ms: start.elapsed().as_millis() as u64,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Invalid path: {e}")),
            };
        }
    };

    let codec = DynamicRawCodec;
    if let Err(e) = grpc_client.ready().await {
        return GrpcExecutionResponse {
            status_code: 14,
            status_message: format!("Channel not ready: {e}"),
            response_time_ms: start.elapsed().as_millis() as u64,
            response_size_bytes: 0,
            metadata: HashMap::new(),
            body: serde_json::Value::Null,
            error: Some(format!("Failed to prepare gRPC channel: {e}")),
        };
    }

    let output_desc = method_desc.output();

    // Call streaming based on whether method is client-streaming (bidi) or server-streaming (omni)
    let is_client_streaming = method_desc.is_client_streaming();

    let (keepalive_tx, stream_res) = if is_client_streaming {
        let (tx, rx) = tokio::sync::mpsc::channel(32);
        let outbound = tokio_stream::wrappers::ReceiverStream::new(rx);
        let _ = tx.send(buf).await;
        // With a caller-fed outbound channel, the forwarder alone keeps the request side open:
        // when the caller closes its sender (half-close), the server sees the end of input.
        let has_outbound = outbound_rx.is_some();

        if let Some(mut rx_in) = outbound_rx {
            let tx_clone = tx.clone();
            let in_desc = input_desc.clone();
            tokio::spawn(async move {
                while let Some(json_val) = rx_in.recv().await {
                    if let Ok(dyn_msg) = in_desc.clone().deserialize(json_val) {
                        let mut b = Vec::new();
                        if prost::Message::encode(&dyn_msg, &mut b).is_ok() {
                            if tx_clone.send(b).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
        }

        // Released before waiting for the response headers, so a half-close while the server
        // waits for the end of input reaches it.
        let keepalive = if has_outbound {
            drop(tx);
            None
        } else {
            Some(tx)
        };
        let mut tonic_req = tonic::Request::new(outbound);
        apply_request_metadata(&mut tonic_req, &req);
        // A cancel before the server answers ends the call like one during the stream.
        let res = tokio::select! {
            res = grpc_client.streaming(tonic_req, http_path, codec) => res,
            _ = &mut cancel_rx => return cancelled_before_response(start.elapsed().as_millis() as u64),
        };
        (keepalive, res)
    } else {
        // A server-streaming call takes one request: close the caller's channel so further
        // sends fail instead of queueing where nothing reads them.
        drop(outbound_rx);
        let mut tonic_req = tonic::Request::new(buf);
        apply_request_metadata(&mut tonic_req, &req);
        let res = tokio::select! {
            res = grpc_client.server_streaming(tonic_req, http_path, codec) => res,
            _ = &mut cancel_rx => return cancelled_before_response(start.elapsed().as_millis() as u64),
        };
        (None, res)
    };

    match stream_res {
        Ok(response) => {
            let _keepalive = keepalive_tx;
            let mut meta_map = HashMap::new();
            for kv in response.metadata().iter() {
                if let tonic::metadata::KeyAndValueRef::Ascii(k, v) = kv {
                    if let Ok(str_val) = v.to_str() {
                        meta_map.insert(k.as_str().to_string(), str_val.to_string());
                    }
                }
            }

            let mut inbound_stream = response.into_inner();
            let mut received_messages = VecDeque::with_capacity(MAX_STREAM_SUMMARY_MESSAGES);
            let mut total_bytes = 0;
            let mut stream_err: Option<tonic::Status> = None;
            let mut cancelled = false;

            loop {
                tokio::select! {
                    _ = &mut cancel_rx => {
                        cancelled = true;
                        break;
                    }
                    next_item = inbound_stream.next() => {
                        match next_item {
                            Some(Ok(bytes)) => {
                                total_bytes += bytes.len();
                                if let Ok(dynamic_output) = DynamicMessage::decode(output_desc.clone(), &bytes[..]) {
                                    if let Ok(json_val) = serde_json::to_value(&dynamic_output) {
                                        on_message(json_val.clone());
                                        push_bounded_stream_message(
                                            &mut received_messages,
                                            json_val,
                                            MAX_STREAM_SUMMARY_MESSAGES,
                                        );
                                    }
                                }
                            }
                            Some(Err(status)) => {
                                stream_err = Some(status);
                                break;
                            }
                            None => {
                                break;
                            }
                        }
                    }
                }
            }

            let elapsed = start.elapsed().as_millis() as u64;
            let summary_messages: Vec<serde_json::Value> = received_messages.into_iter().collect();
            if let Some(err) = stream_err {
                GrpcExecutionResponse {
                    status_code: err.code() as i32,
                    status_message: err.message().to_string(),
                    response_time_ms: elapsed,
                    response_size_bytes: total_bytes,
                    metadata: meta_map,
                    body: serde_json::Value::Array(summary_messages),
                    error: Some(format!("Streaming RPC error: {}", err.message())),
                }
            } else {
                GrpcExecutionResponse {
                    status_code: 0,
                    // Still OK for callers that check the code; the message says who ended it.
                    status_message: if cancelled { STREAM_CANCELLED_MESSAGE } else { "Stream completed" }.into(),
                    response_time_ms: elapsed,
                    response_size_bytes: total_bytes,
                    metadata: meta_map,
                    body: serde_json::Value::Array(summary_messages),
                    error: None,
                }
            }
        }
        Err(status) => {
            let elapsed = start.elapsed().as_millis() as u64;
            GrpcExecutionResponse {
                status_code: status.code() as i32,
                status_message: status.message().to_string(),
                response_time_ms: elapsed,
                response_size_bytes: 0,
                metadata: HashMap::new(),
                body: serde_json::Value::Null,
                error: Some(format!("Streaming RPC error: {}", status.message())),
            }
        }
    }
}

async fn fetch_pool_for_symbol(
    channel: Channel,
    symbol: &str,
    metadata: &HashMap<String, String>,
) -> Result<DescriptorPool, String> {
    // Try v1 first
    if let Ok(pool) = fetch_pool_v1(channel.clone(), symbol, metadata).await {
        if pool.services().count() > 0 {
            return Ok(pool);
        }
    }
    // Fallback v1alpha
    fetch_pool_v1alpha(channel, symbol, metadata).await
}

const REFL_STEP_TIMEOUT: Duration = Duration::from_millis(2500);

async fn fetch_pool_v1(channel: Channel, symbol: &str, metadata: &HashMap<String, String>) -> Result<DescriptorPool, String> {
    use tonic_reflection::pb::v1::server_reflection_client::ServerReflectionClient;
    use tonic_reflection::pb::v1::server_reflection_request::MessageRequest;
    use tonic_reflection::pb::v1::server_reflection_response::MessageResponse;
    use tonic_reflection::pb::v1::ServerReflectionRequest;

    let mut client = ServerReflectionClient::new(channel);
    let (tx, rx) = tokio::sync::mpsc::channel(20);
    let outbound = tokio_stream::wrappers::ReceiverStream::new(rx);

    // Send first request BEFORE awaiting server_reflection_info so server receives headers
    let sym_req = ServerReflectionRequest {
        host: String::new(),
        message_request: Some(MessageRequest::FileContainingSymbol(symbol.to_string())),
    };
    tx.send(sym_req).await.map_err(|e| e.to_string())?;

    let mut response_stream = tokio::time::timeout(REFL_STEP_TIMEOUT, client.server_reflection_info(reflection_request(outbound, metadata)))
        .await
        .map_err(|_| "v1 timeout".to_string())?
        .map_err(|e| e.to_string())?
        .into_inner();

    let mut raw_protos: HashMap<String, FileDescriptorProto> = HashMap::new();

    if let Ok(Some(Ok(res))) = tokio::time::timeout(REFL_STEP_TIMEOUT, response_stream.next()).await {
        if let Some(MessageResponse::FileDescriptorResponse(fdr)) = res.message_response {
            for fd_bytes in fdr.file_descriptor_proto {
                if let Ok(proto) = FileDescriptorProto::decode(&fd_bytes[..]) {
                    if let Some(ref name) = proto.name {
                        raw_protos.insert(name.clone(), proto);
                    }
                }
            }
        }
    }

    // If symbol lookup returned empty, list services to find matching qualified service name
    if raw_protos.is_empty() {
        let list_req = ServerReflectionRequest {
            host: String::new(),
            message_request: Some(MessageRequest::ListServices(String::new())),
        };
        if tx.send(list_req).await.is_ok() {
            if let Ok(Some(Ok(res))) = tokio::time::timeout(REFL_STEP_TIMEOUT, response_stream.next()).await {
                if let Some(MessageResponse::ListServicesResponse(ls)) = res.message_response {
                    let matching_svc = ls.service.into_iter().find(|s| {
                        s.name == symbol || s.name.ends_with(&format!(".{}", symbol))
                    });
                    if let Some(svc) = matching_svc {
                        let retry_req = ServerReflectionRequest {
                            host: String::new(),
                            message_request: Some(MessageRequest::FileContainingSymbol(svc.name)),
                        };
                        if tx.send(retry_req).await.is_ok() {
                            if let Ok(Some(Ok(retry_res))) = tokio::time::timeout(REFL_STEP_TIMEOUT, response_stream.next()).await {
                                if let Some(MessageResponse::FileDescriptorResponse(fdr)) = retry_res.message_response {
                                    for fd_bytes in fdr.file_descriptor_proto {
                                        if let Ok(proto) = FileDescriptorProto::decode(&fd_bytes[..]) {
                                            if let Some(ref name) = proto.name {
                                                raw_protos.insert(name.clone(), proto);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if raw_protos.is_empty() {
        return Err(format!("Symbol '{}' not found via v1 reflection", symbol));
    }

    // Transitive dependency resolution via FileByFilename
    let mut resolved_filenames: std::collections::HashSet<String> = raw_protos.keys().cloned().collect();
    let mut pending_deps: Vec<String> = Vec::new();
    for proto in raw_protos.values() {
        for dep in &proto.dependency {
            if !resolved_filenames.contains(dep) {
                pending_deps.push(dep.clone());
            }
        }
    }

    while let Some(dep_filename) = pending_deps.pop() {
        if resolved_filenames.contains(&dep_filename) {
            continue;
        }
        resolved_filenames.insert(dep_filename.clone());

        let dep_req = ServerReflectionRequest {
            host: String::new(),
            message_request: Some(MessageRequest::FileByFilename(dep_filename)),
        };
        if tx.send(dep_req).await.is_ok() {
            if let Ok(Some(Ok(dep_res))) = tokio::time::timeout(REFL_STEP_TIMEOUT, response_stream.next()).await {
                if let Some(MessageResponse::FileDescriptorResponse(fdr)) = dep_res.message_response {
                    for fd_bytes in fdr.file_descriptor_proto {
                        if let Ok(proto) = FileDescriptorProto::decode(&fd_bytes[..]) {
                            if let Some(ref name) = proto.name {
                                for sub_dep in &proto.dependency {
                                    if !resolved_filenames.contains(sub_dep) {
                                        pending_deps.push(sub_dep.clone());
                                    }
                                }
                                raw_protos.insert(name.clone(), proto);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut pool = DescriptorPool::new();
    pool.add_file_descriptor_protos(raw_protos.into_values())
        .map_err(|e| format!("v1 pool build error: {e}"))?;

    if pool.services().count() == 0 {
        return Err("No services found in v1 pool".into());
    }

    Ok(pool)
}

async fn fetch_pool_v1alpha(channel: Channel, symbol: &str, metadata: &HashMap<String, String>) -> Result<DescriptorPool, String> {
    use tonic_reflection::pb::v1alpha::server_reflection_client::ServerReflectionClient;
    use tonic_reflection::pb::v1alpha::server_reflection_request::MessageRequest;
    use tonic_reflection::pb::v1alpha::server_reflection_response::MessageResponse;
    use tonic_reflection::pb::v1alpha::ServerReflectionRequest;

    let mut client = ServerReflectionClient::new(channel);
    let (tx, rx) = tokio::sync::mpsc::channel(20);
    let outbound = tokio_stream::wrappers::ReceiverStream::new(rx);

    // Send first request BEFORE awaiting server_reflection_info so server receives headers
    let sym_req = ServerReflectionRequest {
        host: String::new(),
        message_request: Some(MessageRequest::FileContainingSymbol(symbol.to_string())),
    };
    tx.send(sym_req).await.map_err(|e| e.to_string())?;

    let mut response_stream = tokio::time::timeout(REFL_STEP_TIMEOUT, client.server_reflection_info(reflection_request(outbound, metadata)))
        .await
        .map_err(|_| "v1alpha timeout".to_string())?
        .map_err(|e| e.to_string())?
        .into_inner();

    let mut raw_protos: HashMap<String, FileDescriptorProto> = HashMap::new();

    if let Ok(Some(Ok(res))) = tokio::time::timeout(REFL_STEP_TIMEOUT, response_stream.next()).await {
        if let Some(MessageResponse::FileDescriptorResponse(fdr)) = res.message_response {
            for fd_bytes in fdr.file_descriptor_proto {
                if let Ok(proto) = FileDescriptorProto::decode(&fd_bytes[..]) {
                    if let Some(ref name) = proto.name {
                        raw_protos.insert(name.clone(), proto);
                    }
                }
            }
        }
    }

    // If symbol lookup returned empty, list services to find matching qualified service name
    if raw_protos.is_empty() {
        let list_req = ServerReflectionRequest {
            host: String::new(),
            message_request: Some(MessageRequest::ListServices(String::new())),
        };
        if tx.send(list_req).await.is_ok() {
            if let Ok(Some(Ok(res))) = tokio::time::timeout(REFL_STEP_TIMEOUT, response_stream.next()).await {
                if let Some(MessageResponse::ListServicesResponse(ls)) = res.message_response {
                    let matching_svc = ls.service.into_iter().find(|s| {
                        s.name == symbol || s.name.ends_with(&format!(".{}", symbol))
                    });
                    if let Some(svc) = matching_svc {
                        let retry_req = ServerReflectionRequest {
                            host: String::new(),
                            message_request: Some(MessageRequest::FileContainingSymbol(svc.name)),
                        };
                        if tx.send(retry_req).await.is_ok() {
                            if let Ok(Some(Ok(retry_res))) = tokio::time::timeout(REFL_STEP_TIMEOUT, response_stream.next()).await {
                                if let Some(MessageResponse::FileDescriptorResponse(fdr)) = retry_res.message_response {
                                    for fd_bytes in fdr.file_descriptor_proto {
                                        if let Ok(proto) = FileDescriptorProto::decode(&fd_bytes[..]) {
                                            if let Some(ref name) = proto.name {
                                                raw_protos.insert(name.clone(), proto);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if raw_protos.is_empty() {
        return Err(format!("Symbol '{}' not found via v1alpha reflection", symbol));
    }

    // Transitive dependency resolution via FileByFilename
    let mut resolved_filenames: std::collections::HashSet<String> = raw_protos.keys().cloned().collect();
    let mut pending_deps: Vec<String> = Vec::new();
    for proto in raw_protos.values() {
        for dep in &proto.dependency {
            if !resolved_filenames.contains(dep) {
                pending_deps.push(dep.clone());
            }
        }
    }

    while let Some(dep_filename) = pending_deps.pop() {
        if resolved_filenames.contains(&dep_filename) {
            continue;
        }
        resolved_filenames.insert(dep_filename.clone());

        let dep_req = ServerReflectionRequest {
            host: String::new(),
            message_request: Some(MessageRequest::FileByFilename(dep_filename)),
        };
        if tx.send(dep_req).await.is_ok() {
            if let Ok(Some(Ok(dep_res))) = tokio::time::timeout(REFL_STEP_TIMEOUT, response_stream.next()).await {
                if let Some(MessageResponse::FileDescriptorResponse(fdr)) = dep_res.message_response {
                    for fd_bytes in fdr.file_descriptor_proto {
                        if let Ok(proto) = FileDescriptorProto::decode(&fd_bytes[..]) {
                            if let Some(ref name) = proto.name {
                                for sub_dep in &proto.dependency {
                                    if !resolved_filenames.contains(sub_dep) {
                                        pending_deps.push(sub_dep.clone());
                                    }
                                }
                                raw_protos.insert(name.clone(), proto);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut pool = DescriptorPool::new();
    pool.add_file_descriptor_protos(raw_protos.into_values())
        .map_err(|e| format!("v1alpha pool build error: {e}"))?;

    if pool.services().count() == 0 {
        return Err("No services found in v1alpha pool".into());
    }

    Ok(pool)
}

// Minimal dynamic byte codec for raw bytes over tonic
#[derive(Clone, Default)]
struct DynamicRawCodec;

impl tonic::codec::Codec for DynamicRawCodec {
    type Encode = Vec<u8>;
    type Decode = Vec<u8>;
    type Encoder = DynamicRawEncoder;
    type Decoder = DynamicRawDecoder;

    fn encoder(&mut self) -> Self::Encoder {
        DynamicRawEncoder
    }

    fn decoder(&mut self) -> Self::Decoder {
        DynamicRawDecoder
    }
}

struct DynamicRawEncoder;

impl tonic::codec::Encoder for DynamicRawEncoder {
    type Item = Vec<u8>;
    type Error = tonic::Status;

    fn encode(&mut self, item: Self::Item, dst: &mut tonic::codec::EncodeBuf<'_>) -> Result<(), Self::Error> {
        use prost::bytes::BufMut;
        dst.put_slice(&item);
        Ok(())
    }
}

struct DynamicRawDecoder;

impl tonic::codec::Decoder for DynamicRawDecoder {
    type Item = Vec<u8>;
    type Error = tonic::Status;

    fn decode(&mut self, src: &mut tonic::codec::DecodeBuf<'_>) -> Result<Option<Self::Item>, Self::Error> {
        use prost::bytes::Buf;
        if !src.has_remaining() {
            return Ok(None);
        }
        let len = src.remaining();
        let mut bytes = vec![0u8; len];
        src.copy_to_slice(&mut bytes);
        Ok(Some(bytes))
    }
}

pub async fn generate_sample_for_method(
    req: GrpcSamplePayloadRequest,
) -> GrpcSamplePayloadResponse {
    // ponytail: fallback handles mixed env ports; full URL parser planned if per-service config needed
    let (_channel, pool) = match connect_and_fetch_pool(&req.server_address, &req.service, req.use_tls, Some(REQUEST_TIMEOUT), &req.metadata).await {
        Ok(cp) => cp,
        Err(e) => {
            return GrpcSamplePayloadResponse {
                payload: serde_json::Value::Null,
                enums: HashMap::new(),
                error: Some(format!("Reflection error: {e}")),
            };
        }
    };

    let service_desc = match pool.get_service_by_name(&req.service) {
        Some(s) => s,
        None => {
            return GrpcSamplePayloadResponse {
                payload: serde_json::Value::Null,
                enums: HashMap::new(),
                error: Some(format!("Service '{}' not found in server reflection", req.service)),
            };
        }
    };

    let method_desc = match service_desc.methods().find(|m| m.name() == req.method) {
        Some(m) => m,
        None => {
            return GrpcSamplePayloadResponse {
                payload: serde_json::Value::Null,
                enums: HashMap::new(),
                error: Some(format!("Method '{}' not found on service '{}'", req.method, req.service)),
            };
        }
    };

    let input_desc = method_desc.input();
    let payload = crate::payload_generator::generate_sample_payload(&input_desc);
    let enums = crate::payload_generator::extract_enums(&input_desc);

    GrpcSamplePayloadResponse {
        payload,
        enums,
        error: None,
    }
}

#[cfg(test)]
mod stream_buffer_tests {
    use super::*;

    #[test]
    fn test_push_bounded_stream_message_evicts_oldest() {
        let mut buf = VecDeque::new();
        for i in 0..5 {
            push_bounded_stream_message(&mut buf, serde_json::json!({ "seq": i }), 3);
        }
        let values: Vec<i64> = buf
            .iter()
            .filter_map(|v| v.get("seq").and_then(|s| s.as_i64()))
            .collect();
        assert_eq!(values, vec![2, 3, 4]);
    }
}

#[cfg(test)]
mod reflection_metadata_tests {
    use super::*;

    #[test]
    fn reflection_request_lowercases_keys_and_trims_values() {
        let mut metadata = HashMap::new();
        metadata.insert("Authorization".to_string(), " Bearer abc ".to_string());
        metadata.insert("X-API-KEY".to_string(), "k1".to_string());

        let request = reflection_request((), &metadata);

        assert_eq!(request.metadata().get("authorization").unwrap(), "Bearer abc");
        assert_eq!(request.metadata().get("x-api-key").unwrap(), "k1");
    }

    #[test]
    fn reflection_request_skips_invalid_keys_and_values() {
        let mut metadata = HashMap::new();
        metadata.insert("bad key".to_string(), "v".to_string());
        metadata.insert("ok".to_string(), "line\nbreak".to_string());

        let request = reflection_request((), &metadata);

        assert!(request.metadata().is_empty());
    }

    #[test]
    fn tls_fallback_never_downgrades_when_metadata_present() {
        let mut auth = HashMap::new();
        auth.insert("authorization".to_string(), "Bearer t".to_string());
        let none = HashMap::new();

        let tls = parse_target_address("api.example.com:50051", Some(true));
        assert!(!tls.scheme_locked);
        assert!(!may_retry_with_flipped_tls(&tls, &auth), "TLS -> plaintext with credentials");
        assert!(may_retry_with_flipped_tls(&tls, &none), "unauthenticated negotiation kept");

        let plain = parse_target_address("localhost:50051", Some(false));
        assert!(may_retry_with_flipped_tls(&plain, &auth), "plaintext -> TLS upgrade is fine");

        let locked = parse_target_address("grpcs://api.example.com:443", None);
        assert!(!may_retry_with_flipped_tls(&locked, &none));
    }

    #[test]
    fn reflection_request_without_metadata_is_empty() {
        let request = reflection_request((), &HashMap::new());
        assert!(request.metadata().is_empty());
    }

    #[test]
    fn reflection_request_dto_defaults_metadata_when_missing() {
        let req: GrpcReflectionRequest =
            serde_json::from_str(r#"{"server_address":"localhost:50051","use_tls":false}"#).unwrap();
        assert!(req.metadata.is_empty());
        let sample: GrpcSamplePayloadRequest = serde_json::from_str(
            r#"{"server_address":"a","service":"s","method":"m","use_tls":null,"metadata":{"authorization":"Bearer t"}}"#,
        )
        .unwrap();
        assert_eq!(sample.metadata.get("authorization").map(String::as_str), Some("Bearer t"));
    }
}
