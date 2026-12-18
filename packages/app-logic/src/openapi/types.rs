//! Shapes the request editor and collection sync read (the TypeScript interfaces in
//! `apps/desktop/src/utils/swaggerParser.ts`). Optional fields are omitted when absent, as
//! `JSON.stringify` omits `undefined`.

use serde::{Deserialize, Deserializer, Serialize};

use crate::js::json::{JsMap, Value};

/// A key that is present keeps its value, `null` included (`!== undefined` in TypeScript).
fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SwaggerFieldSummary {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub example: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub default: Option<Value>,
    #[serde(default, rename = "enum", skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<String>>,
}

impl SwaggerFieldSummary {
    pub(crate) fn new(name: impl Into<String>, kind: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            kind: kind.into(),
            required: None,
            description: None,
            enum_values: None,
            example: None,
            default: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwaggerEndpointSpecification {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub summary: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_type_name: Option<String>,
    #[serde(default)]
    pub request_fields: Vec<SwaggerFieldSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_type_name: Option<String>,
    #[serde(default)]
    pub response_fields: Vec<SwaggerFieldSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schemas: Option<JsMap<Vec<SwaggerFieldSummary>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enums: Option<JsMap<Vec<String>>>,
}

/// Callers may pass partial endpoints back in: missing fields read as empty.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedHttpEndpoint {
    pub name: String,
    pub method: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_path: Option<String>,
    pub full_url: String,
    pub service_tag: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub operation_id: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub summary: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<Value>,
    /// `[name, default, description?]`
    #[serde(default)]
    pub query_params: Vec<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_variables: Option<Vec<Vec<String>>>,
    #[serde(default)]
    pub headers: JsMap<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header_descriptions: Option<JsMap<String>>,
    pub body_type: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specification: Option<SwaggerEndpointSpecification>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ParsedSwaggerService {
    pub name: String,
    pub endpoints: Vec<ParsedHttpEndpoint>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedSwaggerSpec {
    pub title: Value,
    pub version: Value,
    pub base_url: String,
    pub services: Vec<ParsedSwaggerService>,
    pub total_endpoints: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SwaggerMultipartField {
    pub name: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwaggerSamplePayloadResult {
    pub body_type: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub multipart_fields: Option<Value>,
}

/// `[name, value, description, enabled]`
pub type SampleParamRow = (String, String, String, bool);

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwaggerSampleParamsResult {
    pub query_params: Vec<SampleParamRow>,
    pub path_variables: Vec<SampleParamRow>,
}

/// A raw Swagger/OpenAPI document.
pub type SwaggerDoc = Value;
