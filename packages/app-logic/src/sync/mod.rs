//! Sync planning: reconciling a collection's folders and endpoints with a fresh
//! Swagger/OpenAPI spec (and the identity helpers gRPC Reflection sync shares).

pub mod folders;
pub mod grpc;
pub mod identity;
pub mod payload;
pub mod swagger;

#[cfg(test)]
mod tests;
