//! WebAssembly exports. Each forwards to [`crate::bridge`], where the behaviour is tested.

use wasm_bindgen::prelude::wasm_bindgen;

use crate::bridge;

#[wasm_bindgen(js_name = curlLooksLikeCommand)]
#[must_use]
pub fn curl_looks_like_command(text: &str) -> bool {
    bridge::curl_looks_like_command(text)
}

#[wasm_bindgen(js_name = curlTokenize)]
#[must_use]
pub fn curl_tokenize(text: &str) -> String {
    bridge::curl_tokenize(text)
}

#[wasm_bindgen(js_name = curlParse)]
#[must_use]
pub fn curl_parse(text: &str) -> String {
    bridge::curl_parse(text)
}

#[wasm_bindgen(js_name = curlEncodeDataUrlencode)]
#[must_use]
pub fn curl_encode_data_urlencode(arg: &str) -> String {
    bridge::curl_encode_data_urlencode(arg)
}

#[wasm_bindgen(js_name = curlShellQuote)]
#[must_use]
pub fn curl_shell_quote(value: &str) -> String {
    bridge::curl_shell_quote(value)
}

#[wasm_bindgen(js_name = curlUrl)]
#[must_use]
pub fn curl_url(url: &str, query_params_json: &str) -> String {
    bridge::curl_url(url, query_params_json)
}

#[wasm_bindgen(js_name = curlMergeHeaders)]
#[must_use]
pub fn curl_merge_headers(sources_json: &str) -> String {
    bridge::curl_merge_headers(sources_json)
}

#[wasm_bindgen(js_name = curlBuildCommand)]
#[must_use]
pub fn curl_build_command(request_json: &str, extra_headers_json: &str) -> String {
    bridge::curl_build_command(request_json, extra_headers_json)
}
