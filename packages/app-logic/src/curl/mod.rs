//! cURL import (paste a command into the address bar) and export (copy a request as cURL).

pub mod export;
pub mod import;

pub use export::{build_curl_command, curl_url, merge_headers, shell_quote, CurlExportRequest};
pub use import::{
    encode_curl_data_urlencode, looks_like_curl_command, parse_curl_command,
    tokenize_shell_command, CurlAuth, CurlMultipartField, ParsedCurlRequest,
};

#[cfg(test)]
mod tests;
