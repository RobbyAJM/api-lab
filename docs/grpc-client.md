# gRPC client with server reflection

API Lab is a desktop gRPC client (a GUI alternative to `grpcurl`, grpcui, BloomRPC and Kreya) built on Rust's `tonic` and `prost-reflect`. It discovers services through gRPC Server Reflection, so there are no `.proto` files to import or keep up to date. It sits in the same app as your HTTP and FIX requests.

## What you get

- **Server reflection discovery.** API Lab uses `grpc.reflection.v1alpha` to list services, methods and message schemas from a running server.
- **All four call types.** Unary, server streaming, client streaming and bidirectional streaming. Streamed messages appear as they arrive.
- **Dynamic Protobuf ↔ JSON.** You write the request as JSON and API Lab encodes it to Protobuf on the wire with `prost-reflect`. Responses are decoded back to JSON.
- **Sample payloads.** Request bodies are generated from the schema, including well-known types (`Timestamp`, `Duration`, wrappers) and enum values. While you type, enum values are offered as autofill.
- **Specification tab.** Browse each method's request and response message fields and types.
- **Metadata, auth and deadlines.** Send custom metadata, use Bearer or custom-header auth (or inherit it from the folder), and set a deadline after which the call is cancelled.
- **TLS.** TLS is chosen from the address (`https://`, `grpcs://` or port 443), or you can set it explicitly.
- **Variables.** Server addresses and payloads accept `{{VARIABLES}}` from the active environment, highlighted and resolved inline.
- **Scripts.** Pre-request scripts can change `pm.request.payload` (alias `pm.request.body`) and `pm.request.metadata` (`upsert`/`add`/`remove`) for the current call. Before Response scripts (unary calls) can rewrite the response body and metadata before it is shown; post-response scripts test `pm.response`. See [migrating from Postman](migrating-from-postman.md).

## Reflection folders that stay in sync

Create a **reflection folder** from a server address. API Lab creates one endpoint per method, nested by service name. When the server's services change, re-sync the folder: API Lab shows a diff of added, removed and changed methods and payloads, and lets you apply them in one step. Every endpoint inherits the folder's server address, so you change it once to move between local, staging and production.

## gRPC in workflows

The visual workflow builder has **gRPC unary** and **gRPC stream** nodes. You can feed a gRPC response into an HTTP call or a FIX message, loop over results, and assert on fields. Runs are recorded with a step-by-step console.

## Why a native Rust gRPC client

gRPC calls are made by `tonic` running on `tokio` in the app's Rust core, not by a browser runtime, so there is no gRPC-Web proxy and no Node.js process. The whole app installs in 7.9 MB on Windows (see [performance](performance.md)).

## Requirements and limits

- The server must have [gRPC Server Reflection](https://grpc.io/docs/guides/reflection/) enabled. Importing `.proto` files isn't supported yet.
- gRPC-Web endpoints are not supported. API Lab speaks native gRPC over HTTP/2.
