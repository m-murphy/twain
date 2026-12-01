use std::path::Path;
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8(out.stdout).ok()?;
    let trimmed = s.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn main() {
    println!("cargo:rerun-if-env-changed=TWAIN_GIT_SHA");
    if let Ok(explicit) = std::env::var("TWAIN_GIT_SHA") {
        println!("cargo:rustc-env=TWAIN_GIT_SHA={}", explicit.trim());
        return;
    }

    if let Some(git_dir) = git(&["rev-parse", "--git-dir"]) {
        let git_path = Path::new(&git_dir);
        let head = git_path.join("HEAD");
        if head.exists() {
            println!("cargo:rerun-if-changed={}", head.display());
            if let Ok(contents) = std::fs::read_to_string(&head) {
                if let Some(ref_rel) = contents.trim().strip_prefix("ref: ") {
                    let ref_path = git_path.join(ref_rel);
                    if ref_path.exists() {
                        println!("cargo:rerun-if-changed={}", ref_path.display());
                    }
                    let packed = git_path.join("packed-refs");
                    if packed.exists() {
                        println!("cargo:rerun-if-changed={}", packed.display());
                    }
                }
            }
        }
        let index = git_path.join("index");
        if index.exists() {
            println!("cargo:rerun-if-changed={}", index.display());
        }
    }

    let sha = match git(&["rev-parse", "--short", "HEAD"]) {
        Some(mut s) => {
            let dirty = Command::new("git")
                .args(["status", "--porcelain", "--untracked-files=no"])
                .output()
                .ok()
                .is_some_and(|out| out.status.success() && !out.stdout.is_empty());
            if dirty {
                s.push_str("-dirty");
            }
            s
        }
        None => String::new(),
    };
    println!("cargo:rustc-env=TWAIN_GIT_SHA={sha}");
}
