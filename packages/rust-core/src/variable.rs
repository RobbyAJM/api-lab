use std::collections::HashMap;

use serde_json::Value;

use crate::error::CoreError;

/// Resolves every `{{name}}` of `input`, nested values and built-ins included. The rules are
/// those of the `template` crate, which the request preview uses too.
///
/// The desktop UI already replaced the built-ins of the requests it shows; the ones handled
/// here belong to sends without a preview, such as FIX messages.
///
/// # Errors
///
/// Returns an error for the first name that is undefined or cannot be expanded, so a request
/// never goes out with a placeholder in it.
pub fn substitute_variables(
    input: &str,
    variables: &HashMap<String, String>,
) -> Result<String, CoreError> {
    let mut builtins = |name: &str| {
        template::builtin::value(name, chrono::Utc::now().timestamp_millis(), rand::random)
    };
    let resolved = template::resolve(input, variables, &mut builtins)?;
    match resolved.unresolved {
        Some(reason) => Err(reason.into()),
        None => Ok(resolved.text),
    }
}

pub fn substitute_json(
    val: &Value,
    variables: &HashMap<String, String>,
) -> Result<Value, CoreError> {
    match val {
        Value::String(s) => {
            let replaced = substitute_variables(s, variables)?;
            // If the string replaced is valid JSON itself and represents an object/number/bool, should we keep it as string? Standard is string substitution unless it's just raw string. Keep as string.
            Ok(Value::String(replaced))
        }
        Value::Array(arr) => {
            let mut new_arr = Vec::with_capacity(arr.len());
            for item in arr {
                new_arr.push(substitute_json(item, variables)?);
            }
            Ok(Value::Array(new_arr))
        }
        Value::Object(map) => {
            let mut new_map = serde_json::Map::new();
            for (k, v) in map {
                let replaced_key = substitute_variables(k, variables)?;
                let replaced_val = substitute_json(v, variables)?;
                new_map.insert(replaced_key, replaced_val);
            }
            Ok(Value::Object(new_map))
        }
        other => Ok(other.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_variable_substitution_success() {
        let mut vars = HashMap::new();
        vars.insert("BASE_URL".to_string(), "https://api.example.com".to_string());
        vars.insert("USER_ID".to_string(), "42".to_string());

        let input = "{{BASE_URL}}/users/{{USER_ID}}";
        let res = substitute_variables(input, &vars).unwrap();
        assert_eq!(res, "https://api.example.com/users/42");
    }

    #[test]
    fn test_variable_substitution_missing_fails() {
        let mut vars = HashMap::new();
        vars.insert("BASE_URL".to_string(), "https://api.example.com".to_string());

        let input = "{{BASE_URL}}/users/{{MISSING_VAR}}";
        let res = substitute_variables(input, &vars);
        assert_eq!(
            res,
            Err(CoreError::UndefinedVariable("MISSING_VAR".to_string()))
        );
    }

    #[test]
    fn test_variable_substitution_case_insensitive_fallback() {
        let mut vars = HashMap::new();
        vars.insert("grpc_url".to_string(), "localhost:50051".to_string());
        vars.insert("API_HOST".to_string(), "127.0.0.1".to_string());

        // Uppercase template matches lowercase var
        let res1 = substitute_variables("{{GRPC_URL}}", &vars).unwrap();
        assert_eq!(res1, "localhost:50051");

        // Lowercase template matches uppercase var
        let res2 = substitute_variables("{{api_host}}:8080", &vars).unwrap();
        assert_eq!(res2, "127.0.0.1:8080");
    }

    #[test]
    fn wide_names_spaces_and_nested_values_resolve() {
        let vars = HashMap::from([
            ("base-url".to_string(), "https://{{ api.host }}/v1".to_string()),
            ("api.host".to_string(), "example.com".to_string()),
        ]);
        assert_eq!(
            substitute_variables("{{ base-url }}/users", &vars).unwrap(),
            "https://example.com/v1/users"
        );
        // Text without a closing template is not a variable.
        assert_eq!(substitute_variables("{{a b}} {{", &vars).unwrap(), "{{a b}} {{");
    }

    #[test]
    fn undefined_names_fail_wherever_they_are() {
        let vars = HashMap::from([
            ("OUTER".to_string(), "x{{inner}}".to_string()),
            ("LOOP".to_string(), "{{LOOP}}".to_string()),
        ]);
        for (text, name) in [("{{first-name}}", "first-name"), ("{{OUTER}}", "inner"), ("{{$nope}}", "$nope")] {
            assert_eq!(
                substitute_variables(text, &vars),
                Err(CoreError::UndefinedVariable(name.to_string()))
            );
        }
        assert_eq!(
            substitute_variables("{{LOOP}}", &vars).unwrap_err().to_string(),
            "variable refers to itself: LOOP"
        );
    }

    #[test]
    fn builtins_are_generated_per_occurrence() {
        let out = substitute_variables("{{$guid}} {{$guid}} {{$timestamp}}", &HashMap::new()).unwrap();
        let parts: Vec<&str> = out.split(' ').collect();
        assert_eq!(parts[0].len(), 36);
        assert_ne!(parts[0], parts[1]);
        assert!(parts[2].parse::<i64>().unwrap() > 1_700_000_000);
    }
}
