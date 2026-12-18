//! Swagger 2.0 / OpenAPI 3.x: document parsing, sample generation and URL helpers for
//! Swagger-synced folders.

pub mod parser;
pub mod sample;
pub mod schema;
pub mod types;
pub mod url;

#[cfg(test)]
mod tests;
