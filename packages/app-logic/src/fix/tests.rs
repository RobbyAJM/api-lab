//! Tests against the bundled FIX 4.2 and 4.4 dictionaries.

use std::collections::HashSet;
use std::rc::Rc;

use super::builder::{self, BuilderField, Draft, Tag};
use super::dictionary::{FixDictionary, Reqd};
use super::highlight::{self, DelimiterKind, Token, TokenKind};
use super::parsed::{self, GroupNode, Node, ParsedMessage, Rect, SummaryField};
use super::session::{self, TranscriptMessage};
use crate::js::json;

thread_local! {
    static FIX42: Rc<FixDictionary> = Rc::new(load(include_str!("../../../../apps/desktop/src/data/fix/fix42.json")));
    static FIX44: Rc<FixDictionary> = Rc::new(load(include_str!("../../../../apps/desktop/src/data/fix/fix44.json")));
}

fn load(text: &str) -> FixDictionary {
    FixDictionary::from_json(text).expect("bundled dictionary parses")
}

fn fix42() -> Rc<FixDictionary> {
    FIX42.with(Rc::clone)
}

fn fix44() -> Rc<FixDictionary> {
    FIX44.with(Rc::clone)
}

const SAMPLE_W: &str = "8=FIX.4.4|9=274|35=W|34=10|49=Valutrades_UAT_Q|52=20261120-13:33:18.487|56=LOCAL_ROBBY_Q|55=XAUIDR|262=a66a143c-ccf3-45e3-915d-ee4576bc0938|268=2|269=0|270=2049991|271=10.00|272=20261120|273=13:33:18.486|282=FIX_RELAY|269=1|270=2129058|271=10.00|272=20261120|273=13:33:18.486|282=FIX_RELAY|10=040|";

const SCREENSHOT_V: &str = "8=FIX.4.4\u{1}9=165\u{1}35=V\u{1}34=2\u{1}49=LOCAL_ROBBY_Q\u{1}52=20261120-13:33:18.084\u{1}56=Valutrades_UAT_Q\u{1}146=1\u{1}55=XAUIDR\u{1}262=a66a143c-ccf3-45e3-915d-ee4576bc0938\u{1}263=1\u{1}264=1\u{1}265=0\u{1}267=2\u{1}269=0\u{1}269=1\u{1}10=086\u{1}";

fn fields_from_raw(raw: &str) -> Vec<(String, String)> {
    raw.split('|')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (tag, value) = p.split_once('=').expect("tag=value");
            (tag.to_owned(), value.to_owned())
        })
        .collect()
}

fn top_group(parsed: &ParsedMessage, counter_tag: u32) -> &GroupNode {
    parsed
        .nodes
        .iter()
        .find_map(|n| match n {
            Node::Group(g) if g.counter_tag == counter_tag => Some(g),
            _ => None,
        })
        .expect("group exists")
}

fn node_tag(node: &Node) -> f64 {
    match node {
        Node::Field(f) => f.tag,
        Node::Group(g) => f64::from(g.counter_tag),
    }
}

mod dictionary {
    use super::*;

    #[test]
    fn indexes_fields_messages_and_envelope_tags() {
        let d = fix44();
        assert_eq!(d.version(), "FIX.4.4");
        assert_eq!(d.begin_string(), "FIX.4.4");
        assert_eq!(d.field_by_tag(55).map(|f| f.name.as_str()), Some("Symbol"));
        assert!(d.field_by_number(55.5).is_none());
        assert_eq!(
            d.message_by_msg_type("D").map(|m| m.name.as_str()),
            Some("NewOrderSingle")
        );
        assert!(d.header_tags.contains(&49) && d.header_tags.contains(&8));
        assert!(d.trailer_tags.contains(&10));
        assert!(!d.header_tags.contains(&55));
        assert!(d.fields().count() > 900);
        assert!(d
            .datatype_description(d.field_by_tag(55).unwrap())
            .is_some());
    }

    #[test]
    fn builds_message_scopes_with_group_delimiters() {
        let d = fix44();
        let scope = d.message_scope("W").expect("W scope");
        let group = scope.groups.get(&268).expect("NoMDEntries");
        assert_eq!(group.delimiter_tag, Some(269));
        assert!(group.scope.direct_tags.contains(&270));
        assert!(
            scope.direct_tags.contains(&55),
            "component tags are expanded"
        );
        assert!(
            Rc::ptr_eq(&scope, &d.message_scope("W").unwrap()),
            "scopes are cached"
        );
        assert!(d.message_scope("ZZ").is_none());
    }

    #[test]
    fn combines_requirements() {
        assert_eq!(Reqd::Y.combine(Reqd::C), Reqd::C);
        assert_eq!(Reqd::C.combine(Reqd::Y), Reqd::C);
        assert_eq!(Reqd::C.combine(Reqd::N), Reqd::N);
        assert_eq!(Reqd::N.combine(Reqd::Y), Reqd::N);
        assert_eq!(Reqd::N.max(Reqd::C), Reqd::C);
        assert_eq!(Reqd::C.max(Reqd::Y), Reqd::Y);
    }

    #[test]
    fn registry_hands_out_handles() {
        let handle = super::super::dictionary::register(load(
            r#"{"version":"T","beginString":"T","fields":{},"messages":[]}"#,
        ));
        let found =
            super::super::dictionary::lookup(i32::try_from(handle).unwrap()).expect("registered");
        assert_eq!(found.version(), "T");
        assert!(super::super::dictionary::lookup(-1).is_none());
        assert!(FixDictionary::from_json("{").is_err());
    }
}

mod parsed_messages {
    use super::*;

    #[test]
    fn groups_market_data_entries_in_wire_order() {
        let parsed = parsed::parse_for_display(&fields_from_raw(SAMPLE_W), &fix44());
        assert_eq!(parsed.msg_type, "W");
        assert_eq!(
            parsed.message_name.as_deref(),
            Some("MarketDataSnapshotFullRefresh")
        );
        assert_eq!(parsed.dictionary_version, "FIX.4.4");
        assert_eq!(parsed.group_count, 1);
        assert!(parsed.warnings.is_empty(), "{:?}", parsed.warnings);
        let tags: Vec<f64> = parsed.nodes.iter().map(node_tag).collect();
        assert_eq!(
            tags,
            [8.0, 9.0, 35.0, 34.0, 49.0, 52.0, 56.0, 55.0, 262.0, 268.0, 10.0]
        );

        let group = top_group(&parsed, 268);
        assert_eq!(group.name, "NoMDEntries");
        assert_eq!(group.declared_count, Some(2.0));
        assert_eq!(group.actual_count, 2);
        assert_eq!(group.entries[0].summary, "BID · 2049991 · 10.00");
        assert_eq!(group.entries[1].summary, "OFFER · 2129058 · 10.00");
        let Node::Field(entry_type) = &group.entries[0].nodes[0] else {
            panic!("field")
        };
        assert_eq!(entry_type.name.as_deref(), Some("MDEntryType"));
        assert_eq!(entry_type.group_name.as_deref(), Some("NoMDEntries"));
        assert_eq!(entry_type.entry_index, Some(1));

        let Node::Field(symbol) = &parsed.nodes[7] else {
            panic!("field")
        };
        assert_eq!(
            (symbol.name.as_deref(), symbol.value.as_str()),
            (Some("Symbol"), "XAUIDR")
        );
        assert_eq!(parsed.begin_string.as_deref(), Some("FIX.4.4"));
    }

    #[test]
    fn parses_nested_party_sub_ids() {
        let raw = "8=FIX.4.4|9=100|35=D|34=2|49=CLIENT|52=20261120-13:33:18.487|56=SERVER|11=ORD-1|453=1|448=PARTY1|447=D|452=1|802=1|523=SUB1|803=1|55=EURUSD|54=1|60=20261120-13:33:18.487|10=000|";
        let parsed = parsed::parse_for_display(&fields_from_raw(raw), &fix44());
        let parties = top_group(&parsed, 453);
        let sub = parties.entries[0]
            .nodes
            .iter()
            .find_map(|n| match n {
                Node::Group(g) if g.counter_tag == 802 => Some(g),
                _ => None,
            })
            .expect("nested NoPartySubIDs");
        assert_eq!(sub.actual_count, 1);
        assert!(sub.entries[0].nodes.iter().any(|n| node_tag(n) == 523.0));
        assert_eq!(parsed.group_count, 2);
    }

    #[test]
    fn reports_count_mismatch_and_unknown_tags_without_data_loss() {
        let raw = "8=FIX.4.4|9=100|35=W|34=1|49=S|52=20261120-13:33:18.487|56=T|55=EURUSD|268=3|269=0|270=1.10|9999=custom|10=000|";
        let parsed = parsed::parse_for_display(&fields_from_raw(raw), &fix44());
        let group = top_group(&parsed, 268);
        assert_eq!((group.actual_count, group.declared_count), (1, Some(3.0)));
        assert!(group.warnings.iter().any(|w| w.contains("declares 3")));
        assert!(
            parsed.nodes.iter().any(|n| node_tag(n) == 9999.0),
            "unknown tag is retained"
        );
        assert_eq!(
            parsed.warnings,
            [
                "Unknown tag 9999.",
                "Group NoMDEntries declares 3 entries but 1 was parsed."
            ]
        );
    }

    #[test]
    fn keeps_source_indexes_aligned_with_the_wire() {
        let raw = "8=FIX.4.4|9=90|35=A|34=1|49=CLIENT|52=20261120-13:33:18.487|56=SERVER|98=0|108=30|553=user|554=********|10=000|";
        let fields = fields_from_raw(raw);
        let parsed = parsed::parse_for_display(&fields, &fix44());
        let index = fields.iter().position(|(t, _)| t == "554").unwrap();
        let password = parsed
            .nodes
            .iter()
            .find_map(|n| match n {
                Node::Field(f) if f.tag == 554.0 => Some(f),
                _ => None,
            })
            .unwrap();
        assert_eq!(password.source_index, index);
        assert_eq!(password.value, "********");
    }

    #[test]
    fn reads_fix42_names_independently() {
        let raw = "8=FIX.4.2|9=80|35=0|34=1|49=CLIENT|52=20261120-13:33:18|56=SERVER|10=000|";
        let parsed = parsed::parse_for_display(&fields_from_raw(raw), &fix42());
        assert_eq!(parsed.dictionary_version, "FIX.4.2");
        assert!(parsed.nodes.iter().any(|n| matches!(n, Node::Field(f) if f.tag == 49.0 && f.name.as_deref() == Some("SenderCompID"))));
    }

    #[test]
    fn handles_unknown_messages_invalid_tags_and_missing_delimiters() {
        let d = fix44();
        let unknown =
            parsed::parse_for_display(&fields_from_raw("8=FIX.4.4|35=ZZ|55=X|7777=1"), &d);
        assert_eq!(
            unknown.warnings,
            ["MsgType ZZ is not defined in FIX.4.4.", "Unknown tag 7777."]
        );
        assert_eq!(unknown.nodes.len(), 4);
        assert!(unknown.message_name.is_none());

        let missing = parsed::parse_for_display(&fields_from_raw("55=X"), &d);
        assert_eq!(missing.warnings, ["Message is missing MsgType tag 35."]);
        assert_eq!(
            missing.begin_string.as_deref(),
            Some("FIX.4.4"),
            "falls back to the dictionary"
        );

        // An invalid tag while a group is open lands after the group in the message.
        let fields = vec![
            ("35".to_owned(), "W".to_owned()),
            ("268".to_owned(), "x".to_owned()),
            ("270".to_owned(), "1.5".to_owned()),
            ("abc".to_owned(), "1".to_owned()),
            ("269".to_owned(), "0".to_owned()),
        ];
        let parsed = parsed::parse_for_display(&fields, &d);
        let tags: Vec<f64> = parsed.nodes.iter().map(node_tag).collect();
        assert_eq!(tags, [35.0, 268.0, 0.0]);
        let group = top_group(&parsed, 268);
        assert_eq!(group.declared_count, None);
        assert_eq!(group.entries.len(), 2);
        assert_eq!(
            group.warnings,
            [
                "NoMDEntries: invalid group count \"x\".",
                "Group NoMDEntries is missing delimiter 269."
            ]
        );
        assert_eq!(parsed.warnings[0], "Invalid FIX tag \"abc\".");
        assert_eq!(group.entries[0].summary, "1.5");
    }

    #[test]
    fn formats_values_and_references() {
        let d = fix44();
        let msg_type = parsed::format_field_value(&d, d.field_by_tag(35), "W");
        assert!(msg_type.is_enum);
        assert_eq!(
            msg_type.label.as_deref(),
            Some("MARKET DATA SNAPSHOT FULL REFRESH")
        );
        assert_eq!(
            parsed::format_field_value(&d, d.field_by_tag(269), "0")
                .label
                .as_deref(),
            Some("BID")
        );
        assert_eq!(
            parsed::format_field_value(&d, d.field_by_tag(49), "Valutrades_UAT_Q")
                .secondary
                .as_deref(),
            Some("Valutrades UAT Q")
        );
        let boolean = d
            .fields()
            .find(|f| f.kind == "Boolean" && f.enum_values.is_none())
            .cloned();
        if let Some(boolean) = boolean {
            assert_eq!(
                parsed::format_field_value(&d, Some(&boolean), "true")
                    .label
                    .as_deref(),
                Some("YES")
            );
        }
        assert!(!parsed::format_field_value(&d, None, "").is_enum);

        let reference = parsed::field_reference(
            &d,
            269.0,
            Some("1"),
            Some("NoMDEntries[2]"),
            Some("MarketDataSnapshotFullRefresh"),
        );
        assert_eq!(reference.name, "MDEntryType");
        assert_eq!(reference.kind.as_deref(), Some("char"));
        assert!(reference
            .description
            .as_deref()
            .unwrap_or_default()
            .contains("Market Data"));
        assert!(reference.enum_values.len() > 2);
        assert_eq!(
            reference.current_enum.map(|e| e.name),
            Some("OFFER".to_owned())
        );
        assert_eq!(reference.dictionary_version, "FIX.4.4");
        assert!(reference.type_description.is_some());

        let counter = parsed::field_reference(&d, 268.0, Some("2"), None, None);
        assert!(counter.is_group_counter);
        let unknown = parsed::field_reference(&d, 99999.0, Some("x"), None, None);
        assert_eq!(
            (
                unknown.name.as_str(),
                unknown.enum_values.len(),
                unknown.is_group_counter
            ),
            ("Unknown field", 0, false)
        );
    }

    #[test]
    fn summarizes_entries_without_dates_and_times() {
        let d = fix44();
        let field = |tag: u32, value: &str| SummaryField {
            tag: f64::from(tag),
            value: value.into(),
            definition: d.field_by_tag(tag).cloned(),
        };
        let fields = [
            field(269, "0"),
            field(270, "2049991"),
            field(271, "10.00"),
            field(272, "20261120"),
            field(273, "13:33:18.486"),
        ];
        assert_eq!(
            parsed::group_entry_summary(&fields, "NoMDEntries"),
            "BID · 2049991 · 10.00"
        );
        assert_eq!(parsed::group_entry_summary(&fields[3..], "Other"), "");
        assert_eq!(
            parsed::group_entry_summary(&fields, "Other"),
            "BID · 2049991 · 10.00"
        );
    }

    #[test]
    fn places_popovers_inside_the_viewport() {
        let rect = |top, left, right, bottom| Rect {
            top,
            right,
            bottom,
            left,
        };
        let below = parsed::popover_position(
            rect(100.0, 100.0, 180.0, 120.0),
            1440.0,
            900.0,
            420.0,
            480.0,
        );
        assert_eq!((below.placement, below.left), ("below", 100.0));
        let clamped = parsed::popover_position(
            rect(100.0, 1300.0, 1380.0, 120.0),
            1440.0,
            900.0,
            420.0,
            480.0,
        );
        assert!(clamped.left + clamped.width <= 1432.0);
        let above = parsed::popover_position(
            rect(700.0, 100.0, 180.0, 730.0),
            1440.0,
            800.0,
            420.0,
            480.0,
        );
        assert_eq!(above.placement, "above");
        assert_eq!(above.max_height, 480.0);
    }
}

mod raw_editor {
    use super::*;

    fn tokens(raw: &str, dictionary: Option<&FixDictionary>, defined: &[&str]) -> Vec<Token> {
        let defined: HashSet<String> = defined.iter().map(|s| (*s).to_owned()).collect();
        highlight::tokenize(raw, dictionary, &defined)
    }

    fn find<'a>(tokens: &'a [Token], tag: f64, text: &str) -> &'a Token {
        tokens
            .iter()
            .find(|t| t.field_tag == Some(tag) && t.text == text)
            .unwrap_or_else(|| panic!("{tag} {text}"))
    }

    #[test]
    fn covers_every_character_with_utf16_offsets() {
        let d = fix44();
        let samples = [
            "",
            "   ",
            SCREENSHOT_V,
            "35=D|11=ORD-{{SEQ}}|55={{MISSING}}|54=1|38=10.5|60=20261123-10:00:00.000|5001=CUSTOM",
            "35=D\\x0111=ABC^A55=AAPL\r\n54=2\n38=5|",
            "  35=V | BADFIELD | =emptytag | abc=123 | 55=  | 35=D ",
            "35=A|98=0|554=secret|",
            "58=héllo 😀|59=\u{a0}x\u{a0}",
        ];
        for sample in samples {
            let tokens = tokens(sample, Some(&d), &["SEQ"]);
            assert_eq!(
                tokens.iter().map(|t| t.text.as_str()).collect::<String>(),
                sample
            );
            let mut offset = 0;
            for token in &tokens {
                assert_eq!(token.start, offset);
                offset += token.text.encode_utf16().count();
                assert_eq!(token.end, offset);
            }
            assert_eq!(offset, sample.encode_utf16().count());
        }
    }

    #[test]
    fn classifies_tags_and_values() {
        let d = fix44();
        let tokens = tokens(
            "8=FIX.4.4|35=V|262=req-1|263=1|264=1|267=2|269=0|146=1|55=XAUIDR|5001=BROKER|10=086",
            Some(&d),
            &[],
        );
        let kind = |tag: f64, text: &str| find(&tokens, tag, text).kind;
        assert_eq!(kind(8.0, "8"), TokenKind::TagEnvelope);
        assert_eq!(kind(8.0, "FIX.4.4"), TokenKind::ValueEnvelope);
        assert_eq!(kind(10.0, "10"), TokenKind::TagEnvelope);
        assert_eq!(kind(35.0, "35"), TokenKind::TagMsgType);
        assert_eq!(kind(35.0, "V"), TokenKind::ValueMsgType);
        assert_eq!(kind(267.0, "267"), TokenKind::TagGroupCounter);
        assert_eq!(kind(267.0, "2"), TokenKind::ValueGroupCount);
        assert_eq!(kind(146.0, "146"), TokenKind::TagGroupCounter);
        assert_eq!(kind(263.0, "263"), TokenKind::TagBody);
        assert_eq!(kind(263.0, "1"), TokenKind::ValueEnum);
        assert_eq!(kind(269.0, "0"), TokenKind::ValueEnum);
        assert_eq!(kind(264.0, "1"), TokenKind::ValueNumber);
        assert_eq!(kind(55.0, "XAUIDR"), TokenKind::ValueText);
        assert_eq!(kind(5001.0, "5001"), TokenKind::TagCustom);

        let without = tokens_without_dictionary("5001=X|60=20261123-10:00:00");
        assert_eq!(find(&without, 5001.0, "5001").kind, TokenKind::TagBody);
        assert_eq!(
            find(&without, 60.0, "20261123-10:00:00").kind,
            TokenKind::ValueText
        );
        let temporal = self::tokens("60=20261123-10:00:00|554=pw", Some(&d), &[]);
        assert_eq!(
            find(&temporal, 60.0, "20261123-10:00:00").kind,
            TokenKind::ValueTemporal
        );
        assert_eq!(find(&temporal, 554.0, "554").kind, TokenKind::TagSensitive);
        assert_eq!(find(&temporal, 554.0, "pw").kind, TokenKind::ValueSensitive);
    }

    fn tokens_without_dictionary(raw: &str) -> Vec<Token> {
        tokens(raw, None, &[])
    }

    #[test]
    fn marks_variables() {
        let d = fix44();
        let tokens = tokens(
            "35=D|11=ORD-{{ORDER_SEQ}}|55={{UNDEF_SYM}}|54=1|58={{}}{{A B}}{{$guid}}",
            Some(&d),
            &["ORDER_SEQ"],
        );
        let var = |name: &str| {
            tokens
                .iter()
                .find(|t| t.kind == TokenKind::Variable && t.var_name.as_deref() == Some(name))
                .unwrap()
        };
        assert_eq!(
            (var("ORDER_SEQ").is_defined, var("ORDER_SEQ").field_tag),
            (Some(true), Some(11.0))
        );
        assert_eq!(
            (var("UNDEF_SYM").is_defined, var("UNDEF_SYM").field_tag),
            (Some(false), Some(55.0))
        );
        let prefix = tokens.iter().find(|t| t.text == "ORD-").unwrap();
        assert_eq!(
            (prefix.kind, prefix.field_tag),
            (TokenKind::ValueText, Some(11.0))
        );
        assert_eq!(
            find(&tokens, 58.0, "{{}}{{A B}}").kind,
            TokenKind::ValueText
        );
        assert_eq!(var("$guid").is_defined, Some(true));
    }

    #[test]
    fn flags_syntax_errors_inline() {
        let d = fix44();
        let tokens = tokens("35=D|MISSING_EQ|abc=123|35=F| =x", Some(&d), &[]);
        let missing = tokens.iter().find(|t| t.text == "MISSING_EQ").unwrap();
        assert_eq!(missing.kind, TokenKind::Error);
        assert_eq!(
            missing.error_reason.as_deref(),
            Some("Field \"MISSING_EQ\" is missing '='.")
        );
        let non_numeric = tokens.iter().find(|t| t.text == "abc").unwrap();
        assert_eq!(
            non_numeric.error_reason.as_deref(),
            Some("Tag \"abc\" must be numeric.")
        );
        let msg_types: Vec<&Token> = tokens
            .iter()
            .filter(|t| t.field_tag == Some(35.0) && t.text == "35")
            .collect();
        assert_eq!(msg_types[0].kind, TokenKind::TagMsgType);
        assert_eq!(msg_types[1].kind, TokenKind::Error);
        assert!(msg_types[1]
            .error_reason
            .as_deref()
            .unwrap()
            .contains("more than one MsgType"));
        let empty_tag = tokens.iter().find(|t| t.text == "=x").unwrap();
        assert_eq!(
            empty_tag.error_reason.as_deref(),
            Some("FIX tag before \"=\" cannot be empty.")
        );

        let admin = self::tokens("35=A|98=0|35=", Some(&d), &[]);
        let value = find(&admin, 35.0, "A");
        assert_eq!(value.kind, TokenKind::ValueMsgTypeAdmin);
        assert!(value
            .error_reason
            .as_deref()
            .unwrap()
            .contains("managed automatically"));
    }

    #[test]
    fn distinguishes_delimiters() {
        let d = fix44();
        let tokens = tokens(
            "35=D\u{1}11=1\\x0155=A^A54=1\n38=2|40=1\r\n41=2\r",
            Some(&d),
            &[],
        );
        let delimiters: Vec<(DelimiterKind, &str)> = tokens
            .iter()
            .filter(|t| t.kind == TokenKind::Delimiter)
            .map(|t| (t.delimiter_kind.unwrap(), t.text.as_str()))
            .collect();
        assert_eq!(
            delimiters,
            [
                (DelimiterKind::Soh, "\u{1}"),
                (DelimiterKind::EscapedSoh, "\\x01"),
                (DelimiterKind::CaretSoh, "^A"),
                (DelimiterKind::Newline, "\n"),
                (DelimiterKind::Pipe, "|"),
                (DelimiterKind::Newline, "\r\n"),
                (DelimiterKind::Newline, "\r"),
            ]
        );
        let soh = highlight::token_class_name(TokenKind::Delimiter, Some(DelimiterKind::Soh));
        assert!(soh.contains("amber") && !soh.contains("px-") && !soh.contains("border-"));
        assert_eq!(
            highlight::token_class_name(TokenKind::Delimiter, Some(DelimiterKind::Pipe)),
            "text-zinc-600"
        );
    }

    #[test]
    fn describes_hovered_fields() {
        let d44 = fix44();
        let d42 = fix42();
        let hover = |tag: f64, value: &str, d: &FixDictionary| {
            highlight::hover_info(Some(tag), Some(value), None, Some(d))
        };
        let enum_info = hover(263.0, "1", &d44);
        assert_eq!(enum_info.name, "SubscriptionRequestType");
        assert_eq!(
            enum_info.value_label.as_deref(),
            Some("SNAPSHOT PLUS UPDATES")
        );
        assert!(!enum_info.is_envelope);
        assert_eq!(
            hover(35.0, "V", &d44).value_label.as_deref(),
            Some("Market Data Request")
        );
        assert!(hover(49.0, "CLIENT", &d44).is_envelope);
        assert!(hover(267.0, "2", &d44).is_group_counter);
        let custom = hover(5001.0, "X", &d44);
        assert!(custom.is_unknown_tag);
        assert_eq!(custom.name, "Custom tag 5001");
        let old = hover(21.0, "1", &d42);
        assert_eq!(
            (old.name.as_str(), old.dictionary_version.as_deref()),
            ("HandlInst", Some("FIX.4.2"))
        );
        assert_eq!(
            highlight::hover_info(Some(5001.0), None, None, None).name,
            "Tag 5001"
        );

        let invalid = highlight::hover_info(None, Some("x"), None, Some(&d44));
        assert_eq!(invalid.name, "Invalid FIX Field");
        assert_eq!(
            invalid.error_reason.as_deref(),
            Some("Malformed FIX field.")
        );
        assert_eq!(
            highlight::hover_info(Some(1.5), None, Some("Bad"), None)
                .error_reason
                .as_deref(),
            Some("Bad")
        );
    }

    #[test]
    fn toggles_single_line_and_multiline_formats() {
        assert!(!highlight::is_multiline("35=D|11=ORD-1|55=AAPL"));
        assert!(!highlight::is_multiline("35=D\n"));
        let multiline = highlight::as_multiline(SCREENSHOT_V);
        assert!(highlight::is_multiline(&multiline));
        let lines: Vec<&str> = multiline.split('\n').collect();
        assert_eq!(
            (lines.len(), lines[0], lines[2], lines[16]),
            (17, "8=FIX.4.4", "35=V", "10=086")
        );
        let single = highlight::as_single_line(&multiline);
        assert!(single.starts_with("8=FIX.4.4|9=165|35=V|") && single.ends_with("|10=086"));
        assert_eq!(
            highlight::as_single_line("35=D|58=hello world|"),
            "35=D|58=hello world"
        );
        assert_eq!(highlight::as_single_line("  \n "), "");
    }

    #[test]
    fn clamps_editor_height() {
        assert_eq!(
            highlight::raw_editor_height(20.0, false),
            highlight::RAW_MIN_HEIGHT_PX
        );
        assert_eq!(highlight::raw_editor_height(119.2, false), 120.0);
        assert_eq!(
            highlight::raw_editor_height(400.0, false),
            highlight::RAW_SINGLE_MAX_HEIGHT_PX
        );
        assert_eq!(
            highlight::raw_editor_height(400.0, true),
            highlight::RAW_MULTILINE_MAX_HEIGHT_PX
        );
        assert_eq!(
            highlight::raw_editor_height(f64::NAN, true),
            highlight::RAW_MIN_HEIGHT_PX
        );
    }
}

mod message_builder {
    use super::*;

    fn field_value(fields: &[BuilderField], tag: f64) -> Option<&BuilderField> {
        fields.iter().find(|f| f.tag.0 == tag)
    }

    #[test]
    fn lists_application_messages_common_first() {
        let list44 = builder::application_messages(&fix44());
        assert!(list44.len() > 50);
        assert!(!list44
            .iter()
            .any(|m| ["0", "1", "2", "3", "4", "5", "A", "n"].contains(&m.msg_type.as_str())));
        let first: Vec<&str> = list44
            .iter()
            .take(10)
            .map(|m| m.msg_type.as_str())
            .collect();
        assert_eq!(first, ["D", "G", "F", "H", "V", "R", "S", "c", "x", "AE"]);
        assert!(list44[0].is_common);
        let rest: Vec<&str> = list44[10..].iter().map(|m| m.label.as_str()).collect();
        assert!(rest
            .windows(2)
            .all(|w| crate::js::collate::locale_compare(w[0], w[1]).is_le()));
        assert_eq!(builder::application_messages(&fix42()).len(), 39);
    }

    #[test]
    fn searches_messages_by_code_initials_and_name() {
        let d = fix44();
        let first = |q: &str| {
            builder::search_application_messages(&d, q)[0]
                .msg_type
                .clone()
        };
        assert_eq!(
            builder::search_application_messages(&d, "V")[0].label,
            "Market Data Request"
        );
        assert_eq!(first("mdr"), "V");
        assert_eq!(first("cancel replace"), "G");
        assert_eq!(first("AE"), "AE");
        assert_eq!(
            builder::search_application_messages(&d, "  ").len(),
            builder::application_messages(&d).len()
        );
        assert!(builder::search_application_messages(&d, "zzzz-nothing").is_empty());
    }

    #[test]
    fn promotes_required_component_starters() {
        let nos44 = builder::message_schema(&fix44(), "D").unwrap();
        let starters: Vec<u32> = nos44
            .fields
            .iter()
            .filter(|f| f.is_starter)
            .map(|f| f.tag)
            .collect();
        assert_eq!(starters, [11, 55, 54, 60, 38, 40]);
        let symbol = nos44.fields.iter().find(|f| f.tag == 55).unwrap();
        assert_eq!(symbol.required_component.as_deref(), Some("Instrument"));
        assert_eq!(symbol.component_path.as_deref(), Some("Instrument"));
        let instrument = nos44
            .required_component_tags
            .iter()
            .find(|(n, _)| n == "Instrument")
            .unwrap();
        assert!(instrument.1.contains(&48));

        let nos42 = builder::message_schema(&fix42(), "D").unwrap();
        let starters42: Vec<u32> = nos42
            .fields
            .iter()
            .filter(|f| f.is_starter)
            .map(|f| f.tag)
            .collect();
        assert!(starters42.contains(&21) && starters42.contains(&55));
        assert!(builder::message_schema(&fix44(), "").is_none());
        assert!(builder::message_schema(&fix44(), "ZZ").is_none());
    }

    #[test]
    fn exposes_required_groups_and_delimiters() {
        let mdr = builder::message_schema(&fix44(), "V").unwrap();
        let starters: Vec<u32> = mdr
            .fields
            .iter()
            .filter(|f| f.is_starter)
            .map(|f| f.tag)
            .collect();
        assert_eq!(starters, [262, 263, 264]);
        assert!(mdr
            .conditional_fields
            .iter()
            .any(|&i| mdr.fields[i].tag == 265));
        let groups: Vec<(u32, Option<u32>)> = mdr
            .groups
            .iter()
            .filter(|g| g.is_starter)
            .map(|g| (g.counter_tag, g.delimiter_tag))
            .collect();
        assert_eq!(groups, [(267, Some(269)), (146, Some(55))]);
        let entries = mdr.groups.iter().find(|g| g.counter_tag == 267).unwrap();
        assert!(entries.fields[0].is_delimiter && entries.fields[0].is_starter);
    }

    #[test]
    fn round_trips_a_soh_market_data_request() {
        let d = fix44();
        let draft = builder::hydrate_from_raw(SCREENSHOT_V, Some(&d));
        assert_eq!(draft.msg_type, "V");
        assert!(draft.parse_error.is_none());
        let stripped: Vec<f64> = draft
            .stripped_envelope_fields
            .iter()
            .map(|(t, _)| t.0)
            .collect();
        assert_eq!(stripped, [8.0, 9.0, 34.0, 49.0, 52.0, 56.0, 10.0]);
        assert_eq!(
            field_value(&draft.fields, 262.0).unwrap().value,
            "a66a143c-ccf3-45e3-915d-ee4576bc0938"
        );
        assert_eq!(field_value(&draft.fields, 265.0).unwrap().value, "0");

        let md = draft
            .groups
            .iter()
            .find(|g| g.counter_tag.0 == 267.0)
            .unwrap();
        assert_eq!(md.entries.len(), 2);
        assert_eq!(
            (
                md.entries[0].fields[0].tag.0,
                md.entries[0].fields[0].value.as_str()
            ),
            (269.0, "0")
        );
        assert_eq!(md.entries[1].fields[0].value, "1");
        let syms = draft
            .groups
            .iter()
            .find(|g| g.counter_tag.0 == 146.0)
            .unwrap();
        assert_eq!(
            (syms.entries.len(), syms.entries[0].fields[0].value.as_str()),
            (1, "XAUIDR")
        );
        assert!(syms.entries[0].id.starts_with("fix-entry-"));

        assert_eq!(
            builder::serialize(&draft, Some(&d)),
            "35=V|262=a66a143c-ccf3-45e3-915d-ee4576bc0938|263=1|264=1|265=0|267=2|269=0|269=1|146=1|55=XAUIDR"
        );
        let validation = builder::validate(&draft, Some(&d));
        assert!(validation.blocking_error.is_none());
        assert!(validation.missing_required.is_empty() && validation.delimiter_warnings.is_empty());
    }

    #[test]
    fn hydrates_nested_groups() {
        let d = fix44();
        let raw = "35=D|11=ORD-1|453=1|448=PARTY1|447=D|452=1|802=2|523=SUB1|803=1|523=SUB2|803=2|55=EURUSD|54=1|60=20261120-13:33:18.000|38=100|40=1";
        let draft = builder::hydrate_from_raw(raw, Some(&d));
        let parties = draft
            .groups
            .iter()
            .find(|g| g.counter_tag.0 == 453.0)
            .unwrap();
        let sub = parties.entries[0]
            .groups
            .iter()
            .find(|g| g.counter_tag.0 == 802.0)
            .unwrap();
        assert_eq!(sub.entries.len(), 2);
        assert_eq!(
            (
                sub.entries[0].fields[0].value.as_str(),
                sub.entries[1].fields[0].value.as_str()
            ),
            ("SUB1", "SUB2")
        );
        assert!(builder::serialize(&draft, Some(&d))
            .contains("453=1|448=PARTY1|447=D|452=1|802=2|523=SUB1|803=1|523=SUB2|803=2"));
    }

    #[test]
    fn changes_msg_type_keeping_shared_values() {
        let d = fix44();
        let mdr = builder::hydrate_from_raw(SCREENSHOT_V, Some(&d));
        let order = builder::change_msg_type(&mdr, "D", &d);
        assert_eq!(order.msg_type, "D");
        let symbol = field_value(&order.fields, 55.0).unwrap();
        assert_eq!(
            (symbol.value.as_str(), symbol.is_extra),
            ("XAUIDR", false),
            "carried from the 146 group"
        );
        for tag in [11.0, 54.0, 60.0, 38.0, 40.0] {
            assert!(field_value(&order.fields, tag).is_some(), "{tag}");
        }
        assert!(field_value(&order.fields, 262.0).unwrap().is_extra);
        assert_eq!(order.stripped_envelope_fields, mdr.stripped_envelope_fields);

        let mut draft = builder::empty_draft(&d, "D");
        for field in &mut draft.fields {
            match field.tag.0 as u32 {
                11 => field.value = "ORD-42".into(),
                55 => field.value = "AAPL".into(),
                54 => field.value = "1".into(),
                _ => {}
            }
        }
        draft.fields.push(BuilderField {
            tag: Tag(44.0),
            value: "192.50".into(),
            is_extra: false,
        });
        draft.fields.push(BuilderField {
            tag: Tag(58.0),
            value: String::new(),
            is_extra: false,
        });
        let replace = builder::change_msg_type(&draft, "G", &d);
        let value = |tag| field_value(&replace.fields, tag).map(|f| f.value.as_str());
        assert_eq!(
            (value(11.0), value(55.0), value(54.0), value(44.0)),
            (Some("ORD-42"), Some("AAPL"), Some("1"), Some("192.50"))
        );
        assert!(value(41.0).is_some(), "OrigClOrdID is required in G");
        assert!(value(58.0).is_none(), "empty non-starter field dropped");

        let unknown = builder::change_msg_type(
            &Draft {
                parse_error: Some("x".into()),
                ..draft.clone()
            },
            "ZZ",
            &d,
        );
        assert_eq!(
            (
                unknown.msg_type.as_str(),
                unknown.parse_error.as_ref(),
                unknown.fields.len()
            ),
            ("ZZ", None, draft.fields.len())
        );
    }

    #[test]
    fn re_targeting_aligns_existing_group_entries() {
        let d = fix44();
        let mdr = builder::hydrate_from_raw(SCREENSHOT_V, Some(&d));
        let snapshot = builder::change_msg_type(&mdr, "V", &d);
        let md = snapshot
            .groups
            .iter()
            .find(|g| g.counter_tag.0 == 267.0)
            .unwrap();
        let original = mdr
            .groups
            .iter()
            .find(|g| g.counter_tag.0 == 267.0)
            .unwrap();
        assert_eq!(
            md.entries[0].id, original.entries[0].id,
            "entry ids survive"
        );
        assert_eq!(
            builder::serialize(&snapshot, Some(&d)),
            builder::serialize(&mdr, Some(&d))
        );
    }

    #[test]
    fn serializes_without_empty_members_and_validates() {
        let d = fix44();
        let empty = builder::empty_draft(&d, "V");
        assert_eq!(builder::serialize(&empty, Some(&d)), "35=V");
        let validation = builder::validate(&empty, Some(&d));
        assert!(validation.blocking_error.is_none());
        assert_eq!(validation.missing_required.len(), 5);

        let mut draft = builder::empty_draft(&d, "V");
        let syms = draft
            .groups
            .iter_mut()
            .find(|g| g.counter_tag.0 == 146.0)
            .unwrap();
        syms.entries[0].fields.push(BuilderField {
            tag: Tag(48.0),
            value: "ISIN123".into(),
            is_extra: false,
        });
        let validation = builder::validate(&draft, Some(&d));
        assert_eq!(validation.delimiter_warnings.len(), 1);
        assert_eq!(validation.delimiter_warnings[0].tag, 55);
        assert_eq!(
            validation.delimiter_warnings[0].context.as_deref(),
            Some("NoRelatedSym[1]")
        );

        assert_eq!(builder::serialize(&Draft::new(" "), Some(&d)), "");
        let blocked = builder::validate(&Draft::new(""), Some(&d));
        assert_eq!(
            blocked.blocking_error.as_deref(),
            Some("Select a MsgType (tag 35) before sending.")
        );
        let mut free = Draft::new("D");
        free.fields.push(BuilderField {
            tag: Tag(11.0),
            value: "A".into(),
            is_extra: false,
        });
        assert_eq!(builder::serialize(&free, None), "35=D|11=A");
        assert!(builder::validate(&free, None).missing_required.is_empty());
    }

    #[test]
    fn instrument_members_satisfy_the_promoted_symbol() {
        let d = fix44();
        let mut draft = builder::empty_draft(&d, "D");
        draft.fields.push(BuilderField {
            tag: Tag(48.0),
            value: "US0378331005".into(),
            is_extra: false,
        });
        let missing: Vec<u32> = builder::validate(&draft, Some(&d))
            .missing_required
            .iter()
            .map(|i| i.tag)
            .collect();
        assert!(!missing.contains(&55), "48 SecurityID satisfies Instrument");
        assert!(missing.contains(&11));
    }

    #[test]
    fn hydration_keeps_custom_tags_and_reports_errors() {
        let d = fix44();
        let raw = "35=D|11=ORD-1|55=AAPL|554=my-secret|5001=BROKER_TAG";
        let hydrated = builder::hydrate_from_raw(raw, Some(&d));
        assert_eq!(
            field_value(&hydrated.fields, 554.0).unwrap().value,
            "my-secret"
        );
        let custom = field_value(&hydrated.fields, 5001.0).unwrap();
        assert_eq!(
            (custom.value.as_str(), custom.is_extra),
            ("BROKER_TAG", true)
        );

        assert!(builder::hydrate_from_raw("35=D|BADTAG", Some(&d))
            .parse_error
            .unwrap()
            .contains("missing '='"));
        let admin = builder::hydrate_from_raw("35=A|98=0|108=30", Some(&d));
        assert_eq!(admin.admin_msg_type.as_deref(), Some("A"));
        assert!(builder::validate(&admin, Some(&d))
            .blocking_error
            .unwrap()
            .contains("managed automatically"));

        let no_type = builder::hydrate_from_raw("11=A|49=S", Some(&d));
        assert_eq!(
            no_type.parse_error.as_deref(),
            Some("Message is missing MsgType tag 35.")
        );
        assert_eq!(
            (no_type.fields.len(), no_type.stripped_envelope_fields.len()),
            (1, 1)
        );
        assert_eq!(
            builder::hydrate_from_raw("35=D|35=F", Some(&d))
                .parse_error
                .as_deref(),
            Some("Message contains more than one MsgType tag 35.")
        );
        assert_eq!(
            builder::hydrate_from_raw("35= ", Some(&d))
                .parse_error
                .as_deref(),
            Some("MsgType cannot be empty.")
        );
        assert_eq!(builder::hydrate_from_raw("  ", Some(&d)), Draft::default());
        let free = builder::hydrate_from_raw("35=D|11=A", None);
        assert_eq!(
            (
                free.msg_type.as_str(),
                free.fields.len(),
                free.fields[0].is_extra
            ),
            ("D", 1, true)
        );
    }

    #[test]
    fn searches_addable_members() {
        let d = fix44();
        let schema = builder::message_schema(&d, "V").unwrap();
        let scope = builder::Scope {
            fields: &schema.fields,
            groups: &schema.groups,
        };
        let fields: HashSet<Tag> = [262.0, 263.0, 264.0].into_iter().map(Tag).collect();
        let groups: HashSet<Tag> = [267.0, 146.0].into_iter().map(Tag).collect();
        let search = |q: &str| builder::search_addable_members(scope, &d, &fields, &groups, q);

        let conditional = search("265");
        assert_eq!(
            (conditional[0].tag.0, conditional[0].reqd),
            (265.0, Some(Reqd::C))
        );
        let group = search("NoTradingSessions");
        assert_eq!(
            (group[0].tag.0, &group[0].kind),
            (386.0, &builder::AddableKind::Group)
        );
        let global = search("SenderSubID");
        assert_eq!((global[0].tag.0, global[0].from_schema), (50.0, false));
        let custom = search("5001");
        assert_eq!(
            (custom[0].tag.0, &custom[0].kind),
            (5001.0, &builder::AddableKind::CustomTag)
        );
        assert!(search("").len() <= 60 && search("").iter().all(|o| o.from_schema));
        assert!(
            search("49").iter().all(|o| o.tag.0 != 49.0),
            "envelope tags are never offered"
        );
    }

    #[test]
    fn previews_the_envelope_and_small_helpers() {
        let stripped = [
            (Tag(8.0), "FIX.4.4".to_owned()),
            (Tag(34.0), "2".to_owned()),
            (Tag(10.0), "086".to_owned()),
        ];
        let preview = builder::envelope_preview("FIX.4.4", "LOCAL_ROBBY_Q", "", &stripped);
        assert_eq!(preview.len(), 7);
        assert_eq!(
            preview
                .iter()
                .find(|p| p.tag == 49)
                .unwrap()
                .effective_value,
            "LOCAL_ROBBY_Q"
        );
        assert_eq!(
            preview
                .iter()
                .find(|p| p.tag == 56)
                .unwrap()
                .effective_value,
            "(unset)"
        );
        assert_eq!(
            preview
                .iter()
                .find(|p| p.tag == 34)
                .unwrap()
                .pasted_value
                .as_deref(),
            Some("2")
        );
        assert_eq!(
            preview.iter().find(|p| p.tag == 10).unwrap().section,
            "trailer"
        );

        assert!(builder::is_id_like_field(262.0, Some("MDReqID")));
        assert!(builder::is_id_like_field(9999.0, Some("CustomQuoteid")));
        assert!(!builder::is_id_like_field(55.0, Some("Symbol")));
        assert!(!builder::is_id_like_field(530.0, None));
        assert_eq!(
            builder::temporal_kind(Some("UTCTimestamp")),
            Some("timestamp")
        );
        assert_eq!(builder::temporal_kind(Some("LocalMktDate")), Some("date"));
        assert_eq!(builder::temporal_kind(Some("String")), None);

        let d = fix44();
        assert_eq!(builder::field_placeholder(None), "Value or {{VAR}}");
        assert_eq!(
            builder::field_placeholder(d.field_by_tag(54)),
            "Select or type (e.g. 1)"
        );
        assert_eq!(
            builder::field_placeholder(d.field_by_tag(44)),
            "Price (e.g. 10.5)"
        );
        assert_eq!(
            builder::field_placeholder(d.field_by_tag(55)),
            "String or {{VAR}}"
        );
        assert_eq!(
            builder::field_placeholder(d.field_by_tag(60)),
            "YYYYMMDD-HH:MM:SS.sss"
        );

        let entry = builder::GroupEntry {
            id: "e".into(),
            fields: vec![
                BuilderField {
                    tag: Tag(269.0),
                    value: "0".into(),
                    is_extra: false,
                },
                BuilderField {
                    tag: Tag(270.0),
                    value: " ".into(),
                    is_extra: false,
                },
                BuilderField {
                    tag: Tag(270.0),
                    value: "1.5".into(),
                    is_extra: false,
                },
            ],
            groups: Vec::new(),
        };
        assert_eq!(builder::entry_summary(&entry, Some(&d)), "0 · BID · 1.5");
        assert_eq!(
            builder::entry_summary(
                &builder::GroupEntry {
                    id: String::new(),
                    fields: Vec::new(),
                    groups: Vec::new()
                },
                None
            ),
            "Empty entry"
        );
        let id = builder::next_entry_id();
        assert!(id.starts_with("fix-entry-") && id != builder::next_entry_id());
    }
}

mod session_helpers {
    use super::*;

    #[test]
    fn default_and_normalized_configs() {
        let config = session::default_endpoint_config();
        assert_eq!(
            (
                config.begin_string.as_str(),
                config.port.as_str(),
                config.transport.as_str()
            ),
            ("FIX.4.4", "9876", "direct")
        );
        assert!(config.stunnel.verify_peer && config.message_draft.contains("35=D"));

        let raw = json::parse(r#"{"host":"fix.example.com","heartbeat_seconds":15,"transport":"stunnel_managed","stunnel":{"executable":"C:/tools/stunnel.exe"}}"#).unwrap();
        let config = session::normalize_endpoint_config(&raw);
        assert_eq!(
            (
                config.host.as_str(),
                config.heartbeat_seconds,
                config.transport.as_str()
            ),
            ("fix.example.com", 15, "stunnel_managed")
        );
        assert_eq!(
            (
                config.stunnel.executable.as_str(),
                config.stunnel.local_host.as_str()
            ),
            ("C:/tools/stunnel.exe", "127.0.0.1")
        );
        assert!(config.stunnel.verify_peer);

        let raw = json::parse(r#"{"transport":"raw-socket","heartbeat_seconds":9000,"reset_seq_num_on_logon":false,"port":9876}"#).unwrap();
        let config = session::normalize_endpoint_config(&raw);
        assert_eq!(
            (
                config.transport.as_str(),
                config.heartbeat_seconds,
                config.reset_seq_num_on_logon
            ),
            ("direct", 30, false)
        );
        assert_eq!(config.port, "9876", "non-string values fall back");

        let raw = json::parse(r#"{"heartbeat_seconds":" 12.9 ","stunnel":"x"}"#).unwrap();
        assert_eq!(
            session::normalize_endpoint_config(&raw).heartbeat_seconds,
            12
        );
        assert_eq!(
            session::normalize_endpoint_config(&json::Value::Null),
            session::default_endpoint_config()
        );
    }

    #[test]
    fn formats_raw_text() {
        assert_eq!(
            session::format_raw("8=FIX.4.4\u{1}9=5\u{1}35=0\u{1}", "|"),
            "8=FIX.4.4|9=5|35=0"
        );
        assert_eq!(session::format_raw("35=D|11=ABC|", "|"), "35=D|11=ABC");
        assert_eq!(session::format_raw("35=D^A^A11=1\r\n\n", "|"), "35=D|11=1");
        assert_eq!(session::format_raw("a\u{1}b", ";"), "a;b");
    }

    #[test]
    fn parses_and_validates_drafts() {
        let fields = session::parse_draft_fields("35=A\\x01553=user\\x01554=secret", true).unwrap();
        assert_eq!(
            fields,
            [
                ("35".into(), "A".into()),
                ("553".into(), "user".into()),
                ("554".into(), "********".into())
            ]
        );
        assert_eq!(
            session::parse_draft_fields("554=secret", false).unwrap()[0].1,
            "secret"
        );
        assert_eq!(
            session::parse_draft_fields("35=D\u{1}11=ORDER-2", true)
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            session::parse_draft_fields(" 35 = D ", true).unwrap(),
            [("35".into(), " D".into())]
        );
        assert_eq!(
            session::parse_draft_fields("=x", true).unwrap_err(),
            "Field \"=x\" is missing '='."
        );
        assert_eq!(
            session::parse_draft_fields("a=b", true).unwrap_err(),
            "Tag \"a\" must be numeric."
        );

        assert!(session::validate_draft("")
            .unwrap()
            .contains("Enter a FIX message"));
        assert!(session::validate_draft("11=ABC")
            .unwrap()
            .contains("missing MsgType"));
        assert!(session::validate_draft("35=D|35=F")
            .unwrap()
            .contains("more than one MsgType"));
        assert!(session::validate_draft("35=A|98=0")
            .unwrap()
            .contains("managed automatically"));
        assert_eq!(
            session::validate_draft("35= |11=1").as_deref(),
            Some("MsgType cannot be empty.")
        );
        assert_eq!(session::validate_draft("35=D|11=ORDER-1|55=AAPL"), None);
    }

    #[test]
    fn maps_statuses_and_labels() {
        assert_eq!(session::status_meta(Some("logged_on")).label, "Logged On");
        assert!(session::status_meta(Some("logged_on")).active);
        assert!(!session::status_meta(Some("error")).active);
        assert_eq!(session::status_meta(None).label, "Idle");
        assert_eq!(session::status_meta(Some("logon_sent")).label, "Logon Sent");
        assert!(session::is_session_active(Some("connecting")));
        assert!(!session::is_session_active(Some("disconnected")));
        assert_eq!(session::message_type_label("AE"), "Trade Capture Report");
        assert_eq!(session::message_type_label("ZZ"), "ZZ");
        assert_eq!(
            session::resolve_message_type_label("c", Some("SecurityDefinitionRequest")),
            "Security Definition Request"
        );
        assert_eq!(
            session::resolve_message_type_label("V", None),
            "Market Data Request"
        );
        assert_eq!(session::resolve_message_type_label("", None), "");
    }

    #[test]
    fn summarizes_transcript_messages() {
        let message = |direction: &str,
                       message_type: &str,
                       is_admin: bool,
                       fields: &[(&str, &str)]| TranscriptMessage {
            is_admin,
            message_type: message_type.into(),
            direction: direction.into(),
            fields: fields
                .iter()
                .map(|(t, v)| ((*t).to_owned(), (*v).to_owned()))
                .collect(),
        };
        assert_eq!(
            session::message_summary(&message(
                "in",
                "8",
                false,
                &[("35", "8"), ("11", "ORDER-1")]
            )),
            "Execution Report · ORDER-1"
        );
        assert_eq!(
            session::message_summary(&message(
                "in",
                "8",
                false,
                &[("11", "A"), ("11", ""), ("37", "B")]
            )),
            "Execution Report · B"
        );
        assert_eq!(
            session::message_summary(&message("out", "A", true, &[])),
            "Logon request"
        );
        assert_eq!(
            session::message_summary(&message("in", "A", true, &[])),
            "Logon acknowledged"
        );
        assert_eq!(
            session::message_summary(&message("in", "3", true, &[])),
            "Reject"
        );
        assert_eq!(
            session::message_summary(&message("in", "D", false, &[])),
            "New Order Single"
        );
    }

    #[test]
    fn labels_begin_strings() {
        let cases = [
            ("FIX.4.4", "FIX 4.4"),
            ("FIX.4.2", "FIX 4.2"),
            ("FIXT.1.1", "FIXT 1.1"),
            ("fix.5.0", "FIX 5.0"),
            ("", "FIX"),
            ("  ", "FIX"),
            ("CUSTOM", "CUSTOM"),
            ("FIX.", "FIX."),
            ("FIXT.", "FIXT."),
        ];
        for (input, expected) in cases {
            assert_eq!(session::begin_string_label(input), expected, "{input}");
        }
    }
}

mod bridge {
    use crate::bridge::fix as b;

    fn parsed(text: &str) -> serde_json::Value {
        serde_json::from_str(text).expect("bridge returns JSON")
    }

    #[test]
    fn round_trips_through_the_json_surface() {
        let json = include_str!("../../../../apps/desktop/src/data/fix/fix44.json");
        let handle = parsed(&b::fix_register_dictionary(json))["value"]
            .as_i64()
            .unwrap() as i32;

        let message = parsed(&b::fix_parse_message(
            handle,
            r#"[["35","W"],["268","1"],["269","0"],["270","1.5"]]"#,
        ));
        assert_eq!(message["value"]["nodes"][1]["kind"], "group");
        assert_eq!(message["value"]["nodes"][1]["definition"]["kind"], "group");
        assert_eq!(message["value"]["nodes"][1]["declaredCount"], 1.0);
        assert_eq!(parsed(&b::fix_parse_message(-1, "[]"))["ok"], false);

        assert_eq!(
            parsed(&b::fix_format_field_value(handle, "269", "0"))["value"]["label"],
            "BID"
        );
        let definition = r#"{"tag":1,"name":"X","type":"String","enumValues":[{"value":"A","name":"ALPHA_ONE","description":"d"}]}"#;
        assert_eq!(
            parsed(&b::fix_format_field_value(handle, definition, "A"))["value"]["label"],
            "ALPHA ONE"
        );
        assert_eq!(
            parsed(&b::fix_field_reference(
                handle,
                r#"{"tag":"269","currentValue":"1"}"#
            ))["value"]["currentEnum"]["name"],
            "OFFER"
        );
        let nodes = r#"[{"kind":"field","tag":5,"value":"x","definition":null},{"kind":"group","counterTag":1}]"#;
        assert_eq!(
            parsed(&b::fix_group_entry_summary(nodes, "G"))["value"],
            "x"
        );
        let popover = r#"{"anchor":{"top":1,"right":2,"bottom":3,"left":4},"viewport":{"width":1000,"height":800},"preferredWidth":420,"preferredMaxHeight":480}"#;
        assert_eq!(
            parsed(&b::fix_popover_position(popover))["value"]["placement"],
            "below"
        );

        let tokens = parsed(&b::fix_tokenize("35=D|11={{A}}", handle, r#"["A"]"#));
        assert_eq!(tokens["value"][6]["kind"], "variable");
        assert_eq!(tokens["value"][6]["isDefined"], true);
        assert_eq!(b::fix_token_class_name("value_enum", ""), "text-teal-300");
        assert_eq!(b::fix_token_class_name("nope", ""), "");
        assert_eq!(
            parsed(&b::fix_hover_info(handle, r#"{"tag":35,"value":"V"}"#))["value"]["valueLabel"],
            "Market Data Request"
        );
        assert!(b::fix_raw_is_multiline("a=1\nb=2"));
        assert_eq!(b::fix_raw_editor_height(10.0, false), 58.0);

        let schema = parsed(&b::fix_message_schema(handle, "V"));
        assert_eq!(schema["value"]["msgType"], "V");
        assert!(schema["value"]["requiredComponentTags"].is_array());
        assert_eq!(
            parsed(&b::fix_message_schema(handle, "ZZ"))["value"],
            serde_json::Value::Null
        );
        let draft = b::fix_hydrate_draft("35=V|262=r|267=1|269=0", handle);
        let draft_value = parsed(&draft)["value"].to_string();
        assert_eq!(
            parsed(&b::fix_serialize_draft(&draft_value, handle))["value"],
            "35=V|262=r|267=1|269=0"
        );
        assert_eq!(
            parsed(&b::fix_validate_builder_draft(&draft_value, handle))["value"]["blockingError"],
            serde_json::Value::Null
        );
        assert_eq!(
            parsed(&b::fix_change_msg_type(&draft_value, "D", handle))["value"]["msgType"],
            "D"
        );
        let group = r#"{"counterTag":146,"name":"NoRelatedSym","reqd":"Y","isStarter":true,"delimiterTag":55,"fields":[{"tag":55,"name":"Symbol","reqd":"Y","isStarter":true}],"groups":[]}"#;
        assert_eq!(
            parsed(&b::fix_empty_group_entry(group))["value"]["fields"][0]["tag"],
            55
        );
        let search =
            r#"{"scope":{"fields":[],"groups":[]},"fieldTags":[],"groupTags":[],"query":"5001"}"#;
        assert_eq!(
            parsed(&b::fix_search_addable(handle, search))["value"][0]["kind"],
            "custom_tag"
        );
        let envelope =
            r#"{"config":{"begin_string":"","sender_comp_id":"S"},"stripped":[[34,"9"]]}"#;
        assert_eq!(
            parsed(&b::fix_envelope_preview(envelope))["value"][0]["effectiveValue"],
            "FIX.4.4"
        );
        assert!(b::fix_is_id_like(11.0, ""));
        assert_eq!(b::fix_temporal_kind(""), "");
        assert_eq!(b::fix_field_placeholder(handle, "44"), "Price (e.g. 10.5)");
        assert_eq!(
            b::fix_entry_summary(
                r#"{"id":"x","fields":[{"tag":269,"value":"1"}],"groups":[]}"#,
                handle
            ),
            "1 · OFFER"
        );
        assert_eq!(
            parsed(&b::fix_application_messages(handle))["value"][0]["msgType"],
            "D"
        );
        assert_eq!(
            parsed(&b::fix_search_application_messages(handle, "mdr"))["value"][0]["msgType"],
            "V"
        );
        assert_eq!(
            parsed(&b::fix_empty_draft(handle, "V"))["value"]["groups"][0]["counterTag"],
            267
        );

        assert_eq!(
            parsed(&b::fix_normalize_config("null"))["value"]["port"],
            "9876"
        );
        assert_eq!(
            parsed(&b::fix_default_config())["value"]["heartbeat_seconds"],
            30
        );
        assert_eq!(b::fix_validate_draft("35=D"), "");
        assert_eq!(
            parsed(&b::fix_parse_draft_fields("x", true))["error"],
            "Field \"x\" is missing '='."
        );
        assert_eq!(parsed(&b::fix_status_meta(""))["value"]["label"], "Idle");
        assert_eq!(
            b::fix_message_summary(
                r#"{"is_admin":false,"message_type":"D","direction":"out","fields":[["11","A"]],"raw":""}"#
            ),
            "New Order Single · A"
        );
        assert_eq!(b::fix_format_message_name("IOIQualifier"), "IOI Qualifier");
        assert_eq!(b::fix_begin_string_label("FIX.4.2"), "FIX 4.2");
    }
}
