use super::*;

fn vars(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

fn names(text: &str) -> Vec<&str> {
    tokens(text).iter().map(|t| t.name).collect()
}

fn run(text: &str, pairs: &[(&str, &str)]) -> Resolved {
    resolve(text, &vars(pairs), &mut |_| None).unwrap()
}

/// A counter instead of random values, so each occurrence is visible.
fn counting() -> impl FnMut(&str) -> Option<String> {
    let mut n = 0;
    move |name| {
        builtin::is_builtin(name).then(|| {
            n += 1;
            format!("<{}{n}>", &name[1..])
        })
    }
}

#[test]
fn scans_names_with_dots_dashes_spaces_and_builtins() {
    assert_eq!(
        names("{{a}} {{base-url}} {{ user.id }} {{\t$guid\n}} {{A_1}}"),
        ["a", "base-url", "user.id", "$guid", "A_1"]
    );
    let token = tokens("x{{ a }}y")[0];
    assert_eq!((token.start, token.end), (1, 8));
}

#[test]
fn ignores_text_that_is_not_a_template() {
    for text in [
        "", "{{", "{{}}", "{{ }}", "{{a b}}", "{{a", "{{a}", "{a}", "{{$}}", "{{$$a}}", "{{a|b}}",
        "{{é}}", "{{#if x}}", "{{{{",
    ] {
        assert_eq!(names(text), [""; 0], "{text}");
    }
}

#[test]
fn scans_inside_extra_braces_and_multibyte_text() {
    assert_eq!(names("{{{a}}}"), ["a"]);
    assert_eq!(names("{{x {{a}}"), ["a"]);
    assert_eq!(names("é{{a}}密{{b}}"), ["a", "b"]);
    assert_eq!(run("é{{a}}密", &[("a", "ü")]).text, "éü密");
}

#[test]
fn looks_names_up_exactly_then_lower_then_upper_then_any_case() {
    let pairs = [("host", "low"), ("HOST", "up"), ("API", "k")];
    assert_eq!(run("{{host}} {{HOST}} {{Host}} {{api}}", &pairs).text, "low up low k");
    assert_eq!(run("{{host}}", &[("hoSt", "2"), ("hOst", "1")]).text, "1");
}

#[test]
fn expands_values_inside_values() {
    let pairs = [
        ("baseUrl", "https://{{host}}/{{ver-sion}}"),
        ("host", "{{sub}}.example.com"),
        ("sub", "api"),
        ("ver-sion", "v1"),
    ];
    let done = run("{{baseUrl}}/users", &pairs);
    assert_eq!(done.text, "https://api.example.com/v1/users");
    assert_eq!(done.unresolved, None);
}

#[test]
fn leaves_unknown_names_and_reports_the_first() {
    let done = run("{{a}}/{{nope}}/{{gone}}", &[("a", "1")]);
    assert_eq!(done.text, "1/{{nope}}/{{gone}}");
    assert_eq!(done.unresolved, Some(Error::Undefined("nope".into())));
    let nested = run("{{a}}", &[("a", "x-{{ inner }}")]);
    assert_eq!(nested.text, "x-{{ inner }}");
    assert_eq!(nested.unresolved, Some(Error::Undefined("inner".into())));
}

#[test]
fn stops_at_cycles() {
    let done = run("{{a}}", &[("a", "1{{b}}"), ("b", "2{{a}}")]);
    assert_eq!(done.text, "12{{a}}");
    assert_eq!(done.unresolved, Some(Error::Cycle("a".into())));
    let own = run("{{a}}", &[("a", "{{a}}")]);
    assert_eq!(own.unresolved, Some(Error::Cycle("a".into())));
    // Using a name twice is not a cycle.
    assert_eq!(run("{{a}}{{a}}", &[("a", "{{b}}"), ("b", "x")]).text, "xx");
    // A cycle through the case fallback ends too.
    let cased = run("{{a}}", &[("A", "{{a}}")]);
    assert_eq!(cased.unresolved, Some(Error::Cycle("a".into())));
    let value = vars(&[("a", "x{{a}}")]);
    let inside = resolve_inside("x{{a}}", &value, &mut |_| None, &["a"]).unwrap();
    assert_eq!(inside.text, "x{{a}}");
}

#[test]
fn stops_at_the_depth_limit() {
    let chain = |levels: usize| {
        let mut map = vars(&[]);
        for i in 0..levels {
            map.insert(format!("v{i}"), format!("{{{{v{}}}}}", i + 1));
        }
        map.insert(format!("v{levels}"), "end".into());
        resolve("{{v0}}", &map, &mut |_| None).unwrap()
    };
    assert_eq!(chain(MAX_DEPTH).text, "end");
    let over = chain(MAX_DEPTH + 1);
    assert_eq!(over.text, "{{v9}}");
    assert_eq!(over.unresolved, Some(Error::TooDeep("v9".into())));
}

#[test]
fn refuses_values_that_explode_but_not_large_direct_ones() {
    let mut map = vars(&[]);
    for i in 0..7 {
        map.insert(format!("v{i}"), format!("{{{{v{}}}}}", i + 1).repeat(32));
    }
    map.insert("v7".into(), "x".repeat(64));
    assert_eq!(
        resolve("{{v0}}", &map, &mut |_| None),
        Err(Error::TooLarge)
    );
    map.insert("big".into(), "y".repeat(MAX_NESTED_BYTES + 1));
    let direct = resolve("{{big}}", &map, &mut |_| None).unwrap();
    assert_eq!(direct.text.len(), MAX_NESTED_BYTES + 1);
}

#[test]
fn builtins_get_a_value_per_occurrence() {
    let done = resolve(
        "{{$guid}} {{ $guid }} {{id}}",
        &vars(&[("id", "n-{{$timestamp}}")]),
        &mut counting(),
    )
    .unwrap();
    assert_eq!(done.text, "<guid1> <guid2> n-<timestamp3>");
    let unknown = resolve("{{$randomColor}}", &vars(&[]), &mut counting()).unwrap();
    assert_eq!(unknown.text, "{{$randomColor}}");
    assert_eq!(
        unknown.unresolved,
        Some(Error::Undefined("$randomColor".into()))
    );
}

#[test]
fn freezing_replaces_only_what_leads_to_a_builtin() {
    let map = vars(&[
        ("host", "https://{{sub}}"),
        ("sub", "api"),
        ("id", "{{prefix}}-{{raw}}"),
        ("prefix", "req"),
        ("raw", "{{$guid}}"),
        ("loop", "{{loop}}"),
    ]);
    let frozen = freeze_builtins(
        "{{host}}/{{id}}/{{id}}/{{$timestamp}}/{{loop}}/{{none}}/{{$nope}}",
        &map,
        &mut counting(),
    )
    .unwrap();
    assert_eq!(
        frozen,
        "{{host}}/req-<guid1>/req-<guid2>/<timestamp3>/{{loop}}/{{none}}/{{$nope}}"
    );
    // A second pass has nothing left to do.
    assert_eq!(
        freeze_builtins(&frozen, &map, &mut counting()).unwrap(),
        frozen
    );
}

#[test]
fn lists_names_through_values() {
    let map = vars(&[("url", "{{HOST}}/{{$guid}}"), ("host", "{{url}}{{tail}}")]);
    let found: Vec<String> = referenced_names("{{url}}?{{q}}", &map).into_iter().collect();
    assert_eq!(found, ["HOST", "q", "tail", "url"]);
}

#[test]
fn builtin_values_are_exact() {
    let bytes = [0xff; 16];
    let at = |name, ms| builtin::value(name, ms, || bytes).unwrap();
    assert_eq!(at("$guid", 0), "ffffffff-ffff-4fff-bfff-ffffffffffff");
    assert_eq!(at("$randomUUID", 0), "ffffffff-ffff-4fff-bfff-ffffffffffff");
    assert_eq!(
        builtin::value("$guid", 0, || [0; 16]).unwrap(),
        "00000000-0000-4000-8000-000000000000"
    );
    assert_eq!(at("$timestamp", 1_798_000_123_999), "1798000123");
    assert_eq!(at("$isoTimestamp", 0), "1970-01-01T00:00:00.000Z");
    assert_eq!(at("$isoTimestamp", 951_827_696_789), "2000-02-29T12:34:56.789Z");
    assert_eq!(at("$isoTimestamp", -1), "1969-12-31T23:59:59.999Z");
    assert_eq!(at("$isoTimestamp", 4_102_444_799_000), "2099-12-31T23:59:59.000Z");
    let max: u64 = at("$randomInt", 0).parse().unwrap();
    assert!(max <= 1000);
    assert_eq!(builtin::value("$randomInt", 0, || [0; 16]).unwrap(), "0");
    assert_eq!(builtin::value("$randomCity", 0, || [0; 16]), None);
}

#[test]
fn errors_name_the_variable() {
    assert_eq!(
        Error::Undefined("first-name".into()).to_string(),
        "undefined variable: first-name"
    );
    assert_eq!(
        Error::Cycle("a".into()).to_string(),
        "variable refers to itself: a"
    );
}
