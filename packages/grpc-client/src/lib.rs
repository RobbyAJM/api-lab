pub mod client;
pub mod payload_generator;
pub use client::*;
pub use payload_generator::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_streaming_multiple_messages_if_live() {
        if std::net::TcpStream::connect("127.0.0.1:3100").is_err() {
            return;
        }
        let req = rust_core::dto::GrpcExecutionRequest {
            server_address: "localhost:3100".into(),
            service: "nuconnector.PriceStreamAPI".into(),
            method: "SubscribePrice".into(),
            metadata: std::collections::HashMap::new(),
            payload: serde_json::json!({
                "action": "SUBSCRIBE",
                "symbol": ["XAUIDR"]
            }),
            timeout_ms: Some(4000),
            use_tls: Some(false),
            auth: None,
        };

        let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
        let counter = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c_clone = counter.clone();
        let handle = tokio::spawn(async move {
            client::execute_streaming(
                req,
                move |_msg| {
                    c_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                },
                cancel_rx,
            )
            .await
        });

        tokio::time::sleep(tokio::time::Duration::from_millis(2500)).await;
        let _ = cancel_tx.send(());
        if let Ok(res) = handle.await {
            if res.error.is_some() {
                return;
            }
        }
        let count = counter.load(std::sync::atomic::Ordering::SeqCst);
        assert!(count >= 1, "Expected stream message, got {}", count);
    }

    #[tokio::test]
    async fn test_bidi_streaming_with_outbound_send_if_live() {
        if std::net::TcpStream::connect("127.0.0.1:3100").is_err() {
            return;
        }
        let req = rust_core::dto::GrpcExecutionRequest {
            server_address: "localhost:3100".into(),
            service: "PriceStreamAPI".into(), // test unqualified name resolution
            method: "SubscribePrice".into(),
            metadata: std::collections::HashMap::new(),
            payload: serde_json::json!({
                "action": "SUBSCRIBE",
                "symbol": ["XAUIDR"]
            }),
            timeout_ms: Some(3000),
            use_tls: Some(false),
            auth: None,
        };

        let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
        let (outbound_tx, outbound_rx) = tokio::sync::mpsc::channel(10);
        let counter = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c_clone = counter.clone();

        let handle = tokio::spawn(async move {
            client::execute_streaming_with_outbound(
                req,
                move |_msg| {
                    c_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                },
                cancel_rx,
                Some(outbound_rx),
            )
            .await
        });

        // Send a subsequent message on the bidirectional stream
        tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
        let _ = outbound_tx.send(serde_json::json!({
            "action": "SUBSCRIBE",
            "symbol": ["XAUIDR"]
        })).await;

        tokio::time::sleep(tokio::time::Duration::from_millis(1000)).await;
        let _ = cancel_tx.send(());

        let res = handle.await.expect("task completed");
        if res.error.is_some() {
            return;
        }
        let count = counter.load(std::sync::atomic::Ordering::SeqCst);
        assert!(count >= 1, "Expected at least 1 tick message, got {}", count);
    }

    #[tokio::test]
    async fn test_probe_grpcbin_discovery() {
        if std::net::TcpStream::connect("grpcb.in:9001").is_err() {
            return;
        }

        // Test 1: use_tls: None with pure hostname
        let req_none = rust_core::dto::GrpcReflectionRequest {
            server_address: "grpcb.in:9001".into(),
            use_tls: None,
            metadata: Default::default(),
        };
        let res_none = client::discover_services(req_none).await;
        assert!(!res_none.services.is_empty(), "None TLS should succeed via auto negotiation: {:?}", res_none.error);

        // Test 2: use_tls: Some(false) with fallback to TLS
        let req_false = rust_core::dto::GrpcReflectionRequest {
            server_address: "grpcb.in:9001".into(),
            use_tls: Some(false),
            metadata: Default::default(),
        };
        let res_false = client::discover_services(req_false).await;
        assert!(!res_false.services.is_empty(), "False TLS should succeed via fallback: {:?}", res_false.error);

        // Test 3: use_tls: Some(true)
        let req_true = rust_core::dto::GrpcReflectionRequest {
            server_address: "grpcb.in:9001".into(),
            use_tls: Some(true),
            metadata: Default::default(),
        };
        let res_true = client::discover_services(req_true).await;
        assert!(!res_true.services.is_empty(), "True TLS should succeed: {:?}", res_true.error);

        // Test 4: execute_unary with use_tls: Some(false) recovers via fallback
        let exec_false = rust_core::dto::GrpcExecutionRequest {
            server_address: "grpcb.in:9001".into(),
            service: "hello.HelloService".into(),
            method: "SayHello".into(),
            metadata: std::collections::HashMap::new(),
            payload: serde_json::json!({"greeting": "test"}),
            timeout_ms: Some(5000),
            use_tls: Some(false),
            auth: None,
        };
        let exec_res = client::execute_unary(exec_false).await;
        assert!(exec_res.error.is_none(), "execute_unary with use_tls: Some(false) should recover via TLS fallback: {:?}", exec_res.error);
    }

    #[test]
    fn test_parse_target_address_schemes() {
        // grpc:// prefix
        let t1 = client::parse_target_address("grpc://localhost:50051", None);
        assert_eq!(t1.host_port, "localhost:50051");
        assert_eq!(t1.use_tls, false);
        assert_eq!(t1.scheme_locked, false);

        let t2 = client::parse_target_address("grpc://grpcb.in:9001", None);
        assert_eq!(t2.host_port, "grpcb.in:9001");
        assert_eq!(t2.use_tls, true);
        assert_eq!(t2.scheme_locked, false);

        // grpcs:// prefix forces TLS
        let t3 = client::parse_target_address("grpcs://localhost:50051", None);
        assert_eq!(t3.host_port, "localhost:50051");
        assert_eq!(t3.use_tls, true);
        assert_eq!(t3.scheme_locked, true);

        // http:// prefix forces plaintext
        let t4 = client::parse_target_address("http://grpcb.in:9001", None);
        assert_eq!(t4.host_port, "grpcb.in:9001");
        assert_eq!(t4.use_tls, false);
        assert_eq!(t4.scheme_locked, true);

        // https:// prefix forces TLS
        let t5 = client::parse_target_address("https://grpcb.in:9001", None);
        assert_eq!(t5.host_port, "grpcb.in:9001");
        assert_eq!(t5.use_tls, true);
        assert_eq!(t5.scheme_locked, true);

        // explicit override takes precedence
        let t6 = client::parse_target_address("grpc://localhost:50051", Some(true));
        assert_eq!(t6.host_port, "localhost:50051");
        assert_eq!(t6.use_tls, true);
    }

    #[test]
    fn test_extract_summaries_with_fields_and_oneofs() {
        use prost_types::{
            field_descriptor_proto::Type, DescriptorProto, FieldDescriptorProto,
            FileDescriptorProto, MethodDescriptorProto, OneofDescriptorProto,
            ServiceDescriptorProto,
        };
        use std::collections::HashMap;

        let req_msg = DescriptorProto {
            name: Some("TradeSpotRequest".to_string()),
            field: vec![
                FieldDescriptorProto {
                    name: Some("login".to_string()),
                    number: Some(1),
                    r#type: Some(Type::Uint64 as i32),
                    ..Default::default()
                },
                FieldDescriptorProto {
                    name: Some("symbol".to_string()),
                    number: Some(2),
                    r#type: Some(Type::String as i32),
                    ..Default::default()
                },
                FieldDescriptorProto {
                    name: Some("side".to_string()),
                    number: Some(3),
                    r#type: Some(Type::String as i32),
                    ..Default::default()
                },
                FieldDescriptorProto {
                    name: Some("volume".to_string()),
                    number: Some(4),
                    r#type: Some(Type::Double as i32),
                    oneof_index: Some(0),
                    ..Default::default()
                },
            ],
            oneof_decl: vec![OneofDescriptorProto {
                name: Some("_volume".to_string()),
                ..Default::default()
            }],
            ..Default::default()
        };

        let res_msg = DescriptorProto {
            name: Some("TradeResponse".to_string()),
            field: vec![
                FieldDescriptorProto {
                    name: Some("code".to_string()),
                    number: Some(1),
                    r#type: Some(Type::Int32 as i32),
                    ..Default::default()
                },
                FieldDescriptorProto {
                    name: Some("message".to_string()),
                    number: Some(2),
                    r#type: Some(Type::String as i32),
                    ..Default::default()
                },
                FieldDescriptorProto {
                    name: Some("details".to_string()),
                    number: Some(3),
                    r#type: Some(Type::Message as i32),
                    type_name: Some(".TradeDetails".to_string()),
                    ..Default::default()
                },
                FieldDescriptorProto {
                    name: Some("order_value".to_string()),
                    number: Some(4),
                    r#type: Some(Type::Double as i32),
                    oneof_index: Some(0),
                    ..Default::default()
                },
            ],
            oneof_decl: vec![OneofDescriptorProto {
                name: Some("_order_value".to_string()),
                ..Default::default()
            }],
            ..Default::default()
        };

        let details_msg = DescriptorProto {
            name: Some("TradeDetails".to_string()),
            field: vec![
                FieldDescriptorProto {
                    name: Some("order_id".to_string()),
                    number: Some(1),
                    r#type: Some(Type::String as i32),
                    ..Default::default()
                },
                FieldDescriptorProto {
                    name: Some("price".to_string()),
                    number: Some(2),
                    r#type: Some(Type::Double as i32),
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let svc = ServiceDescriptorProto {
            name: Some("TradeAPI".to_string()),
            method: vec![MethodDescriptorProto {
                name: Some("TradeSpotRequest".to_string()),
                input_type: Some(".nutrade.TradeSpotRequest".to_string()),
                output_type: Some(".nutrade.TradeResponse".to_string()),
                client_streaming: Some(false),
                server_streaming: Some(false),
                ..Default::default()
            }],
            ..Default::default()
        };

        let file_proto = FileDescriptorProto {
            name: Some("trade.proto".to_string()),
            package: Some("nutrade".to_string()),
            message_type: vec![req_msg, res_msg, details_msg],
            service: vec![svc],
            ..Default::default()
        };

        let mut map = HashMap::new();
        map.insert("trade.proto".to_string(), file_proto);

        let summaries = client::extract_summaries(&map);
        assert_eq!(summaries.len(), 1);
        let s = &summaries[0];
        assert_eq!(s.name, "nutrade.TradeAPI");
        assert_eq!(s.methods.len(), 1);
        let m = &s.methods[0];
        assert_eq!(m.name, "TradeSpotRequest");
        assert_eq!(m.stream_type, "unary");

        // Request fields
        assert_eq!(m.request_fields.len(), 4);
        assert_eq!(m.request_fields[0].name, "login");
        assert_eq!(m.request_fields[0].field_type, "uint64");
        assert_eq!(m.request_fields[1].name, "symbol");
        assert_eq!(m.request_fields[1].field_type, "string");
        assert_eq!(m.request_fields[2].name, "side");
        assert_eq!(m.request_fields[2].field_type, "string");
        assert_eq!(m.request_fields[3].name, "_volume");
        assert_eq!(m.request_fields[3].field_type, "OneOf");

        // Response fields
        assert_eq!(m.response_fields.len(), 4);
        assert_eq!(m.response_fields[0].name, "code");
        assert_eq!(m.response_fields[0].field_type, "int32");
        assert_eq!(m.response_fields[1].name, "message");
        assert_eq!(m.response_fields[1].field_type, "string");
        assert_eq!(m.response_fields[2].name, "details");
        assert_eq!(m.response_fields[2].field_type, "TradeDetails");
        assert_eq!(m.response_fields[3].name, "_order_value");
        assert_eq!(m.response_fields[3].field_type, "OneOf");

        // Schemas dictionary contains TradeDetails
        assert!(s.schemas.contains_key("TradeDetails"));
        let td_fields = &s.schemas["TradeDetails"];
        assert_eq!(td_fields.len(), 2);
        assert_eq!(td_fields[0].name, "order_id");
        assert_eq!(td_fields[0].field_type, "string");
        assert_eq!(td_fields[1].name, "price");
        assert_eq!(td_fields[1].field_type, "double");
    }
}

