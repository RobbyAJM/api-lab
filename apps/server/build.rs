use std::path::Path;
use std::process::Command;

fn run_git(args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .args(args)
        .current_dir("../..")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Rebuilds when the checked-out commit changes. Git appends to `logs/HEAD` on every commit, pull
/// and checkout; `HEAD` itself keeps its content while the branch stays the same.
fn emit_git_rerun_hint() {
    let Some(log) = run_git(&["rev-parse", "--git-path", "logs/HEAD"]) else {
        return;
    };
    // Relative to the repository root, or absolute in a linked worktree.
    let path = Path::new("../..").join(log);
    if path.exists() {
        println!("cargo:rerun-if-changed={}", path.display());
    }
}

fn main() {
    println!("cargo:rerun-if-changed=../../migrations");
    println!("cargo:rerun-if-env-changed=API_LAB_GIT_SHA");
    emit_git_rerun_hint();

    let git_sha = std::env::var("API_LAB_GIT_SHA")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| run_git(&["rev-parse", "--short", "HEAD"]))
        .unwrap_or_else(|| "unknown".to_string());

    println!("cargo:rustc-env=API_LAB_GIT_SHA={git_sha}");
}
