//! YAML 1.2 files as the same values as JSON ones.
//!
//! Values are built from the parser's events. `serde-saphyr`, which uses the same parser, would
//! save this file but adds 1 MB to the WebAssembly module (a third), and needs so much stack that
//! 200 levels of nesting break the module.

use std::collections::HashMap;

use granit_parser::{Event, Options, Parser, ScalarStyle, ScanError};

use crate::js::json::{Object, Value};

/// The deepest nesting that is read. A request in the deepest folder the server accepts is
/// at about 50.
const MAX_DEPTH: usize = 100;

/// How many values, and bytes of text, may be copied for anchors and aliases. Insomnia writes a
/// value it uses twice as an alias; a few lines of nested ones can stand for terabytes.
const MAX_COPIED_VALUES: usize = 200_000;
const MAX_COPIED_BYTES: usize = 32 * 1024 * 1024;

/// Parses one document. Plain text is a boolean only as `true` or `false`, and a number only
/// when it is written the way JavaScript writes it: `yes`, `007`, `1_000` and `1.10` stay text,
/// so that nothing is changed by reading it.
///
/// # Errors
///
/// A message for the user.
pub fn parse(text: &str) -> Result<Value, String> {
    let mut options = Options::default();
    options.flow_nesting_limit = MAX_DEPTH;
    options.block_nesting_limit = MAX_DEPTH;
    let mut parser = Parser::new_from_str_with_options(text, options);
    let mut builder = Builder::default();
    let mut documents = 0;
    while let Some(event) = parser.next_event() {
        let (event, _) = event.map_err(|e| scan_error(&e))?;
        match event {
            Event::DocumentStart { .. } => {
                documents += 1;
                if documents > 1 {
                    return Err(invalid("it has more than one document"));
                }
            }
            Event::Scalar {
                value,
                style,
                anchor_id,
                tag,
                ..
            } => {
                let is_plain = matches!(style, ScalarStyle::Plain { .. });
                let is_text = tag.is_some_and(|t| t.is_yaml_core_schema_tag("str"));
                let value = if is_plain && !is_text {
                    plain(&value)
                } else {
                    Value::String(value.into_owned())
                };
                builder.finished(value, anchor_id)?;
            }
            Event::SequenceStart { anchor_id, .. } => {
                builder.open(Container::List(Vec::new()), anchor_id)?;
            }
            Event::MappingStart { anchor_id, .. } => {
                builder.open(Container::Map(Object::new(), None), anchor_id)?;
            }
            Event::SequenceEnd { .. } | Event::MappingEnd { .. } => builder.close()?,
            Event::Alias { anchor_id, .. } => builder.repeat(anchor_id)?,
            _ => {}
        }
    }
    Ok(builder.root.unwrap_or(Value::Null))
}

fn invalid(why: &str) -> String {
    format!("The file is not valid YAML, or is cut off: {why}.")
}

fn too_deep() -> String {
    format!("The file is nested deeper than {MAX_DEPTH} levels.")
}

fn scan_error(error: &ScanError) -> String {
    let why = error.info().to_string();
    if why.contains("recursion limit") || why.contains("nesting") {
        return too_deep();
    }
    let at = error.marker();
    invalid(&format!(
        "{why} (line {}, column {})",
        at.line(),
        at.col() + 1
    ))
}

enum Container {
    List(Vec<Value>),
    /// The entries, and the key whose value comes next.
    Map(Object, Option<String>),
}

#[derive(Default)]
struct Builder {
    open: Vec<(Container, usize)>,
    anchors: HashMap<usize, Value>,
    copied: Copied,
    root: Option<Value>,
}

impl Builder {
    fn open(&mut self, container: Container, anchor: usize) -> Result<(), String> {
        if self.open.len() >= MAX_DEPTH {
            return Err(too_deep());
        }
        if let Some((Container::Map(_, None), _)) = self.open.last() {
            return Err(invalid("a list or an object is used as a name"));
        }
        self.open.push((container, anchor));
        Ok(())
    }

    fn close(&mut self) -> Result<(), String> {
        match self.open.pop() {
            Some((Container::List(items), anchor)) => self.finished(Value::Array(items), anchor),
            Some((Container::Map(map, _), anchor)) => self.finished(Value::Object(map), anchor),
            None => Ok(()),
        }
    }

    /// Puts a value where it belongs, and remembers it when it has an anchor.
    fn finished(&mut self, value: Value, anchor: usize) -> Result<(), String> {
        if anchor > 0 {
            self.copied.add(&value)?;
            self.anchors.insert(anchor, value.clone());
        }
        match self.open.last_mut() {
            None => self.root = Some(value),
            Some((Container::List(items), _)) => items.push(value),
            Some((Container::Map(map, next), _)) => match next.take() {
                Some(key) => map.insert(key, value),
                None => {
                    if value.is_object_like() {
                        return Err(invalid("a list or an object is used as a name"));
                    }
                    let key = value.to_display();
                    if map.contains_key(&key) {
                        return Err(invalid(&format!("\"{key}\" is there twice")));
                    }
                    *next = Some(key);
                }
            },
        }
        Ok(())
    }

    fn repeat(&mut self, anchor: usize) -> Result<(), String> {
        // Missing only inside the value itself.
        let value = self
            .anchors
            .get(&anchor)
            .ok_or_else(|| invalid("a value contains itself"))?;
        let levels = self.copied.add(value)?;
        if self.open.len() + levels > MAX_DEPTH {
            return Err(too_deep());
        }
        let value = value.clone();
        self.finished(value, 0)
    }
}

/// How much was copied for anchors and aliases.
#[derive(Default)]
struct Copied {
    values: usize,
    bytes: usize,
}

impl Copied {
    /// Counts one more copy of `value`. Returns how many levels it has.
    fn add(&mut self, value: &Value) -> Result<usize, String> {
        let mut deepest = 0;
        let mut waiting = vec![(value, 0)];
        while let Some((value, level)) = waiting.pop() {
            deepest = deepest.max(level);
            self.values += 1;
            match value {
                Value::String(text) => self.bytes += text.len(),
                Value::Array(items) => waiting.extend(items.iter().map(|item| (item, level + 1))),
                Value::Object(map) => {
                    for (key, value) in map.iter() {
                        self.bytes += key.len();
                        waiting.push((value, level + 1));
                    }
                }
                _ => {}
            }
            if self.values > MAX_COPIED_VALUES || self.bytes > MAX_COPIED_BYTES {
                return Err("The file repeats too much through YAML aliases.".to_owned());
            }
        }
        Ok(deepest)
    }
}

/// A plain (unquoted) scalar.
fn plain(text: &str) -> Value {
    match text {
        "" | "~" | "null" | "Null" | "NULL" => Value::Null,
        "true" | "True" | "TRUE" => Value::Bool(true),
        "false" | "False" | "FALSE" => Value::Bool(false),
        _ => {
            let looks_numeric = text
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'-' | b'+' | b'.' | b'e'));
            let number = looks_numeric.then(|| text.parse().ok().map(Value::Number));
            number
                .flatten()
                .filter(|n| n.to_display() == text)
                .unwrap_or_else(|| Value::from(text))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::json;

    fn json_of(text: &str) -> String {
        json::stringify(&parse(text).unwrap())
    }

    #[test]
    fn reads_the_values_json_has() {
        for (text, expected) in [
            (
                "a: yes\nb: 007\nc: 1.5\nd: ~\ne: 2024-01-02\nf: 1_000\ng: 1.10\nh: -3\n",
                r#"{"a":"yes","b":"007","c":1.5,"d":null,"e":"2024-01-02","f":"1_000","g":"1.10","h":-3}"#,
            ),
            (
                "[true, 'true', .nan, 0x1F, 12345678901234567890, 1e400]",
                r#"[true,"true",".nan","0x1F","12345678901234567890","1e400"]"#,
            ),
            (
                "a: |-\n  x\n  y\nb: |\n  z\nc: >-\n  one\n  two\n",
                r#"{"a":"x\ny","b":"z\n","c":"one two"}"#,
            ),
            (
                "a: \"\\u00e9 \\\"\\n\"\nb: 'it''s'\n",
                r#"{"a":"é \"\n","b":"it's"}"#,
            ),
            (
                "- a: 1\n  b:\n    - 2\n-\n- []\n- {}\n",
                r#"[{"a":1,"b":[2]},null,[],{}]"#,
            ),
            (
                "\u{feff}a: 1\r\nb: |\r\n  c\r\n  d\r\n",
                r#"{"a":1,"b":"c\nd\n"}"#,
            ),
            (
                "a: &x [1, {b: 2}]\nc: *x\nd: !!str 5\n",
                r#"{"a":[1,{"b":2}],"c":[1,{"b":2}],"d":"5"}"#,
            ),
            ("1: a\ntrue: b\n", r#"{"1":"a","true":"b"}"#),
            ("", "null"),
            ("# nothing\n", "null"),
        ] {
            assert_eq!(json_of(text), expected, "{text}");
        }
    }

    #[test]
    fn damaged_files_are_errors() {
        for broken in [
            "a: [1",
            "a: *nope",
            "a: 1\n---\nb: 2",
            "a: 1\na: 2",
            "a: {{ x }}",
            "? [a]\n: b",
            "a: &x [*x]",
            "a: \"b",
        ] {
            let error = parse(broken).unwrap_err();
            assert!(error.contains("not valid YAML"), "{broken}: {error}");
        }
    }

    #[test]
    fn hostile_files_are_errors() {
        let block: String = (0..3000).map(|i| " ".repeat(i) + "a:\n").collect();
        for deep in [
            "[".repeat(5000),
            "{a: ".repeat(5000),
            "- ".repeat(5000),
            block,
        ] {
            let error = parse(&deep).unwrap_err();
            assert!(error.contains("nested deeper"), "{error}");
        }

        let mut nested = "a0: &a0 [x]\n".to_owned();
        let mut bomb = "a0: &a0 [x,x,x,x,x,x,x,x,x]\n".to_owned();
        for i in 1..150 {
            nested.push_str(&format!("a{i}: &a{i} [*a{}]\n", i - 1));
            let row = vec![format!("*a{}", i - 1); 9].join(",");
            bomb.push_str(&format!("a{i}: &a{i} [{row}]\n"));
        }
        assert!(parse(&nested).unwrap_err().contains("nested deeper"));
        assert!(parse(&bomb).unwrap_err().contains("repeats too much"));
        let long = format!(
            "a: &a {}\nl:\n{}",
            "x".repeat(1_000_000),
            "- *a\n".repeat(200)
        );
        assert!(parse(&long).unwrap_err().contains("repeats too much"));
        let anchors: String = (0..90).map(|i| format!("&a{i} [")).collect();
        let wide = format!("{anchors}{}{}", "x,".repeat(50_000), "]".repeat(90));
        assert!(parse(&wide).unwrap_err().contains("repeats too much"));
    }
}
