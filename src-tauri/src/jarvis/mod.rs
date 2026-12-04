pub mod bridge;
pub mod gpu_fit;
pub mod hermes;
pub mod learning;
pub mod memory;
pub mod queue;
pub mod readiness;
pub mod runner;
pub mod types;

pub use types::JarvisState;

use crate::jarvis::types::JarvisConfig;
use std::fs;
use std::path::PathBuf;

const CONFIG_DIR: &str = ".openclaw/jarvis";
const CONFIG_FILE: &str = "config.json";

/// Load Jarvis config from disk, creating defaults only if the file is missing.
pub fn load_jarvis_config() -> JarvisConfig {
    let config_path = get_config_path();
    let jarvis_path = crate::default_jarvis_workspace_path();

    if config_path.exists() {
        match fs::read_to_string(&config_path) {
            Ok(content) => match serde_json::from_str::<JarvisConfig>(&content) {
                Ok(mut config) => {
                    config.jarvis_path = jarvis_path;
                    return config;
                }
                Err(e) => {
                    // The file exists but doesn't parse as our schema. Do NOT overwrite
                    // it — the Bun server reads this SAME file, so clobbering it with
                    // defaults would wipe the user's real settings (incl. the OpenRouter
                    // key). Fall back to in-memory defaults and leave the file intact.
                    eprintln!(
                        "[Jarvis] config.json present but unparseable ({e}); using in-memory \
                         defaults and leaving the existing file untouched"
                    );
                    return JarvisConfig {
                        jarvis_path,
                        ..Default::default()
                    };
                }
            },
            Err(e) => {
                eprintln!("[Jarvis] could not read config.json ({e}); using in-memory defaults");
                return JarvisConfig {
                    jarvis_path,
                    ..Default::default()
                };
            }
        }
    }

    // No config file yet — create one from defaults.
    let config = JarvisConfig {
        jarvis_path,
        ..Default::default()
    };
    // Loading defaults in a unit test must remain side-effect free too.
    #[cfg(not(test))]
    {
        if let Some(parent) = config_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&config) {
            let _ = fs::write(&config_path, json);
        }
    }
    config
}

/// Recursively merge `overlay` onto `base`, preserving keys from `base` that
/// are not present in `overlay` at any nesting level. This prevents a config
/// save from the UI from clobbering Bun-only nested fields like
/// `compaction.ollama_url` or `surface_temperatures.*`.
fn deep_merge_obj(
    base: &mut serde_json::Map<String, serde_json::Value>,
    overlay: serde_json::Map<String, serde_json::Value>,
) {
    for (k, v) in overlay {
        match (base.get_mut(&k), v) {
            (
                Some(serde_json::Value::Object(base_inner)),
                serde_json::Value::Object(overlay_inner),
            ) => {
                deep_merge_obj(base_inner, overlay_inner);
            }
            (slot, v) => {
                if let Some(s) = slot {
                    *s = v;
                } else {
                    base.insert(k, v);
                }
            }
        }
    }
}

/// Save Jarvis config to disk. Deep-merges our fields onto the existing file so
/// that top-level AND nested keys owned by the Bun server (e.g.
/// `compaction.ollama_url`, `surface_temperatures`) survive a UI save.
/// Both the Tauri process and the Bun server share this file.
pub fn save_jarvis_config(config: &JarvisConfig) -> Result<(), String> {
    save_jarvis_config_to_path(&get_config_path(), config)
}

/// Backing implementation of [`save_jarvis_config`]. Takes the target file so
/// tests can round-trip through a temp path instead of the real canonical
/// store; production callers always pass [`get_config_path`].
pub(crate) fn save_jarvis_config_to_path(
    config_path: &std::path::Path,
    config: &JarvisConfig,
) -> Result<(), String> {
    // Unit tests must never touch the user's live Bun config, even when a
    // caller forgets to add its own `#[cfg(not(test))]` around this writer.
    #[cfg(test)]
    if is_test_user_config_path(config_path) {
        return Ok(());
    }

    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create config dir: {}", e))?;
    }

    let new_value =
        serde_json::to_value(config).map_err(|e| format!("Failed to serialize config: {}", e))?;

    let final_value = match fs::read_to_string(config_path) {
        Ok(existing_str) => match serde_json::from_str::<serde_json::Value>(&existing_str) {
            Ok(serde_json::Value::Object(mut merged)) => {
                if let serde_json::Value::Object(new_map) = new_value.clone() {
                    deep_merge_obj(&mut merged, new_map);
                }
                serde_json::Value::Object(merged)
            }
            // A syntactically damaged file cannot be merged. Retain the exact
            // bytes in a sidecar before repairing it; never put config values
            // (which may contain secrets) in logs.
            Ok(_) | Err(_) => {
                preserve_unparseable_config(config_path)?;
                new_value
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => new_value,
        Err(error) => return Err(format!("Failed to read config file: {error}")),
    };

    let json = serde_json::to_string_pretty(&final_value)
        .map_err(|e| format!("Failed to serialize config: {}", e))?;
    fs::write(config_path, json).map_err(|e| format!("Failed to write config: {}", e))?;
    Ok(())
}

fn preserve_unparseable_config(config_path: &std::path::Path) -> Result<(), String> {
    let content =
        fs::read(config_path).map_err(|e| format!("Failed to preserve config file: {e}"))?;
    let suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let backup = config_path.with_extension(format!("invalid-{suffix}.json"));
    fs::write(backup, content).map_err(|e| format!("Failed to preserve config file: {e}"))
}

#[cfg(test)]
fn is_test_user_config_path(config_path: &std::path::Path) -> bool {
    fn normalized(path: &std::path::Path) -> PathBuf {
        let absolute = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir().unwrap_or_default().join(path)
        };
        let mut result = PathBuf::new();
        for component in absolute.components() {
            match component {
                std::path::Component::CurDir => {}
                std::path::Component::ParentDir => {
                    result.pop();
                }
                other => result.push(other.as_os_str()),
            }
        }
        result
    }

    normalized(config_path)
        .to_string_lossy()
        .eq_ignore_ascii_case(&normalized(&get_config_path()).to_string_lossy())
}

/// Native config base dir: `<native-home>/.openclaw/jarvis`.
///
/// This MUST match the Bun server's `CONFIG_DIR`, which is built from Node's
/// `homedir()` (`C:\Users\<user>` on Windows). Previously this used `wsl_home()`,
/// which resolves to a WSL path like `/home/<user>` — so the UI wrote `config.json`
/// (including the OpenRouter API key) to a location the natively-run Bun server never
/// read, breaking both OpenRouter chat and key persistence across restarts.
fn config_base() -> PathBuf {
    PathBuf::from(crate::get_home_dir()).join(CONFIG_DIR)
}

/// Get the config file path
pub fn get_config_path() -> PathBuf {
    config_base().join(CONFIG_FILE)
}

/// Path to the companion state file, shared with the Bun server's `COMPANION_FILE`
/// (`<native-home>/.openclaw/jarvis/companion.json`).
pub fn get_companion_path() -> PathBuf {
    config_base().join("companion.json")
}

/// Persist the full companion state to `companion.json` so the Bun server's
/// `GET /companion` reflects it. The Bun `POST /companion` route is an *interaction*
/// (feed/talk/…), not a state save, so a true save writes the file directly.
pub fn save_companion_state(state: &serde_json::Value) -> Result<(), String> {
    let path = get_companion_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create companion dir: {}", e))?;
    }
    let json =
        serde_json::to_string_pretty(state).map_err(|e| format!("serialize companion: {}", e))?;
    fs::write(&path, json).map_err(|e| format!("write companion: {}", e))?;
    Ok(())
}

// Session persistence was unified onto SQLite in Phase 1.2. The former
// file-based session store (`~/.openclaw/jarvis/sessions/*.json`) and its
// `create/list/delete_jarvis_session` helpers were removed; the `jarvis_*`
// chat-session commands now route through `commands::sessions` (the canonical
// SQLite `sessions`/`messages` tables). The Bun server keeps its own per-session
// message history as a runtime context cache — a projection, not a competing
// metadata store.

#[cfg(test)]
mod tests {
    use super::*;

    /// Temp file so the round-trip exercises the real merge/write path without
    /// touching the canonical store (`~/.openclaw/jarvis/config.json`).
    fn temp_config_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("jarvis-dd058-{name}-{}.json", std::process::id()))
    }

    #[test]
    fn save_keeps_a_populated_ollama_block_written_by_the_bun_server() {
        let path = temp_config_path("ollama-round-trip");
        let _ = fs::remove_file(&path);

        // Fresh install: the Bun server has already written its defaults, plus
        // a Bun-only nested key that the deep-merge must preserve.
        let bun_defaults = serde_json::json!({
            "version": "1.0.0",
            "ollama": {
                "base_url": "http://localhost:11434/v1",
                "model": "qwen3.5-9b:latest",
                "auto_pull": true,
                "health_check_interval_ms": 30000,
                "options": {
                    "num_ctx": 8192,
                    "num_gpu": 31,
                    "num_thread": 8,
                    "num_batch": 256
                },
                "bun_only_field": "keep-me"
            }
        });
        fs::write(&path, serde_json::to_string_pretty(&bun_defaults).unwrap()).unwrap();

        // A Settings save whose Ollama block is still the native default must
        // not replace the Bun values with empty/false (DD-058).
        save_jarvis_config_to_path(&path, &JarvisConfig::default()).unwrap();

        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        let ollama = written
            .get("ollama")
            .expect("ollama block must survive the merge");
        assert_eq!(ollama["base_url"], "http://localhost:11434/v1");
        assert_eq!(ollama["model"], "qwen3.5-9b:latest");
        assert_eq!(ollama["auto_pull"], true);
        assert_eq!(ollama["health_check_interval_ms"], 30000);
        assert_eq!(ollama["num_ctx"], 8192);
        assert_eq!(ollama["options"]["num_gpu"], 31);
        assert_eq!(ollama["options"]["num_thread"], 8);
        // Deep-merge semantics are unchanged: Bun-only nested keys still survive.
        assert_eq!(ollama["options"]["num_batch"], 256);
        assert_eq!(ollama["bun_only_field"], "keep-me");

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn save_writes_working_ollama_defaults_when_no_file_exists() {
        let path = temp_config_path("ollama-no-file");
        let _ = fs::remove_file(&path);

        save_jarvis_config_to_path(&path, &JarvisConfig::default()).unwrap();

        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        let ollama = written.get("ollama").expect("ollama block is always written");
        assert_eq!(ollama["base_url"], "http://localhost:11434/v1");
        assert_eq!(ollama["model"], "qwen3.5-9b:latest");
        assert_eq!(ollama["auto_pull"], true);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn test_build_writer_refuses_the_live_config_path() {
        // Pure path guard check: do not read or modify the real user config.
        assert!(is_test_user_config_path(&get_config_path()));
        let alias = get_config_path().parent().unwrap().join("./config.json");
        assert!(is_test_user_config_path(&alias));
        let temp = temp_config_path("allowed-test-path");
        assert!(!is_test_user_config_path(&temp));
    }

    #[test]
    fn save_repairs_unparseable_projection_and_preserves_original_bytes() {
        let path = temp_config_path("corrupt-projection");
        let _ = fs::remove_file(&path);
        let original = b"{ hand-corrupted config with file-only data";
        fs::write(&path, original).unwrap();

        let mut canonical = JarvisConfig::default();
        canonical.tools.enabled = true;
        save_jarvis_config_to_path(&path, &canonical).unwrap();

        let repaired: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(repaired["tools"]["enabled"], true);
        let prefix = format!("{}.invalid-", path.file_stem().unwrap().to_string_lossy());
        let backup = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|candidate| {
                candidate
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(&prefix))
            })
            .expect("original corrupt config must be preserved");
        assert_eq!(fs::read(&backup).unwrap(), original);

        let _ = fs::remove_file(path);
        let _ = fs::remove_file(backup);
    }
}
