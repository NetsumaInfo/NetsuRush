fn main() {
    // The engine pins its Convex deployment at BUILD time and refuses a runtime hint that does not
    // match it (`src/convex.rs`): a renderer must not be able to point the service, which holds the
    // account's bearer token, at a deployment of its choosing. The pin lives here, in the crate that
    // reads it — `cargo:rustc-env` only reaches the crate whose build script emits it.
    // NETSURUSH_CONVEX_URL lets another host (the Android app) pin the same deployment explicitly.
    for name in ["VITE_CONVEX_URL", "NETSURUSH_CONVEX_URL"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    for file in ENV_FILES {
        println!("cargo:rerun-if-changed={file}");
    }
    if let Some(url) = convex_url() {
        println!("cargo:rustc-env=NETSURUSH_CONVEX_URL={url}");
    }
}

/// The repository's env files, seen from this crate (`src-tauri/collab-core`).
const ENV_FILES: [&str; 3] = ["../../.env.local", "../../.env.production", "../../.env"];

fn convex_url() -> Option<String> {
    ["NETSURUSH_CONVEX_URL", "VITE_CONVEX_URL"]
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|value| valid_env_value(value)))
        .or_else(|| ENV_FILES.iter().find_map(|file| read_env_file(file)))
}

fn read_env_file(path: &str) -> Option<String> {
    let body = std::fs::read_to_string(path).ok()?;
    body.lines().find_map(|line| {
        let value = line.trim().strip_prefix("VITE_CONVEX_URL=")?.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .or_else(|| {
                value
                    .strip_prefix('\'')
                    .and_then(|value| value.strip_suffix('\''))
            })
            .unwrap_or(value)
            .to_owned();
        valid_env_value(&value).then_some(value)
    })
}

fn valid_env_value(value: &str) -> bool {
    !value.is_empty() && !value.chars().any(char::is_control)
}
