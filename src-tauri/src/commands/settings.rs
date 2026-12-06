use crate::db::AppDb;
use crate::jarvis::readiness::{
    derive_backend_readiness, with_backend_loading, with_backend_port_conflict,
    with_backend_reachable, BackendReadiness,
};
use crate::jarvis::types::JarvisConfig;
use std::collections::HashMap;
use std::path::Path;
use tauri::State;

/// Get all settings as a key-value map from the SQLite settings table.
#[tauri::command]
pub fn get_all_settings(db: State<AppDb>) -> Result<HashMap<String, String>, String> {
    let conn = db.conn.lock().unwrap_or_else(|p| p.into_inner());
    let mut stmt = conn
        .prepare("SELECT key, value FROM settings")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut map = HashMap::new();
    for row in rows {
        let (k, v) = row.map_err(|e| e.to_string())?;
        map.insert(k, v);
    }
    Ok(map)
}

/// Get a single setting value by key. Returns None if the key doesn't exist.
#[tauri::command]
pub fn get_setting(db: State<AppDb>, key: String) -> Result<Option<String>, String> {
    let conn = db.conn.lock().unwrap_or_else(|p| p.into_inner());
    let mut stmt = conn
        .prepare("SELECT value FROM settings WHERE key = ?")
        .map_err(|e| e.to_string())?;
    let result: Result<String, _> = stmt.query_row([&key], |row| row.get(0));
    match result {
        Ok(v) => Ok(Some(v)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Set a single setting value. Inserts or updates (upsert) with the current timestamp.
/// Unknown keys are rejected so the raw settings surface cannot silently store
/// untyped garbage in the canonical SQLite settings table.
const KNOWN_SETTING_KEYS: &[&str] = &[
    "version",
    "active_backend",
    "ollama",
    "openrouter",
    "llama_cpp",
    "opencode_zen",
    "opencode_go",
    "claude_cli",
    "tools",
    "reasoning",
    "web_search",
    "companion",
    "orchestrator",
    "system_prompt",
    "mode",
    "prizepicks_prompt",
    "temperature",
    "surface_temperatures",
    "max_tokens",
    "top_p",
    "top_k",
    "bridge_port",
    "bridge_enabled",
    "jarvis_path",
    "compaction",
    "profiles",
    "active_profile",
    "api_sports_key",
    "agents_root",
    "goal_notifications_enabled",
];

pub fn set_setting_value(db: &AppDb, key: &str, value: &str) -> Result<(), String> {
    if !KNOWN_SETTING_KEYS.contains(&key) {
        return Err(format!("unknown_setting: {key}"));
    }
    {
        let conn = db.conn.lock().unwrap_or_else(|p| p.into_inner());
        if key == "max_tokens"
            && load_jarvis_config_conn(&conn)?.active_backend
                == crate::jarvis::types::JarvisBackend::LlamaCpp
            && !value.parse::<u32>().is_ok_and(valid_llama_output_tokens)
        {
            return Err(format!(
                "max_tokens must be from 1 to {LLAMA_MAX_OUTPUT_TOKENS} for llama.cpp"
            ));
        }
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            [key, value],
        )
        .map_err(|e| e.to_string())?;
    }
    // Project the canonical config onto the Bun-readable file. A single-key
    // write used to touch SQLite only, so a root or port set from the Advanced
    // panel never reached the Bun server that reads this file — agent discovery
    // kept scanning the old root and the bridge the old port until an unrelated
    // full-config save happened to run. The projection is the same deep-merge
    // `persist_jarvis_config_conn` performs, so Bun-only nested keys survive,
    // and the value reloaded here is the one just written (SQLite is canonical).
    // In unit-test mode we skip the filesystem side effect, as elsewhere.
    #[cfg(not(test))]
    crate::jarvis::save_jarvis_config(&load_jarvis_config(db)?)?;
    Ok(())
}

#[tauri::command]
pub fn set_setting(db: State<AppDb>, key: String, value: String) -> Result<(), String> {
    set_setting_value(&db, &key, &value)
}

/// Load the full JarvisConfig from the settings table.
/// Each top-level field is stored as a JSON blob under its field name.
/// Falls back to defaults for any missing field.
#[tauri::command]
pub fn get_jarvis_config(db: State<AppDb>) -> Result<JarvisConfig, String> {
    load_jarvis_config(&db)
}

/// Fold the llama.cpp port state into readiness.
///
/// Pure so the mapping can be pinned without a live port (DD-166). Boot adopts
/// both llama.cpp states — a serving server and one that is still loading its
/// model (DD-165) — but only a serving one may read as `Ready`: a turn sent to a
/// loading server is answered `503 Loading model` (see
/// `crate::jarvis::readiness::with_backend_loading`).
fn readiness_for_llama_cpp_port(
    readiness: BackendReadiness,
    port: u16,
    state: crate::LlamaCppPortState,
) -> BackendReadiness {
    match state {
        crate::LlamaCppPortState::ThisServer => with_backend_reachable(readiness, true),
        crate::LlamaCppPortState::ThisServerLoading => with_backend_loading(readiness, port),
        crate::LlamaCppPortState::Free => with_backend_reachable(readiness, false),
        crate::LlamaCppPortState::ForeignListener => with_backend_port_conflict(readiness, port),
    }
}

/// Inference-backend readiness for the shell's first-run setup state (DD-060).
///
/// Boot can only `eprintln!` a blank `llama_cpp.server_path`/`model_path` that
/// stops the local server, so a fresh install opened straight into an empty
/// chat with no indication of what was missing. This exposes the same
/// derivation over IPC: `ready`, `missing_config` naming the blank settings and
/// where they are edited, or `not_listening` when those settings are complete
/// but nothing answers the backend's port yet (DD-067).
///
/// Env fallbacks are applied first, exactly as `start_llama_cpp_server` does,
/// so a path supplied through `JARVIS_LLAMA_*` counts as configured.
#[tauri::command]
pub fn get_backend_readiness(db: State<AppDb>) -> Result<BackendReadiness, String> {
    let mut config = load_jarvis_config(&db)?;
    config.llama_cpp = config.llama_cpp.clone().with_env_fallbacks();
    let mut readiness = derive_backend_readiness(&config);
    if readiness.backend == crate::jarvis::types::JarvisBackend::LlamaCpp {
        // Boot skips the spawn when an *identified* llama.cpp server already
        // answers the port (`start_llama_cpp_server` → `AlreadyListening`) —
        // serving, or still loading its model (DD-165). That second case must
        // not be reported as ready to chat (DD-166): the adoption probe keeps
        // the distinction. Occupancy alone is not enough: a stranger on the
        // port is refused by boot, so it must not read as ready either. A
        // configured install with a silent port is `not_listening`: boot spawns
        // llama.cpp fire-and-forget, so nothing else can tell the shell whether
        // a turn sent now would reach it.
        let port = config.llama_cpp.port;
        let uses_wsl = crate::command_uses_wsl(Some(config.llama_cpp.server_path.as_str()));
        readiness = readiness_for_llama_cpp_port(
            readiness,
            port,
            crate::probe_llama_cpp_port_state(port, uses_wsl),
        );
    }
    Ok(readiness)
}

const LLAMA_MAX_OUTPUT_TOKENS: u32 = 32_768;

fn valid_llama_output_tokens(value: u32) -> bool {
    (1..=LLAMA_MAX_OUTPUT_TOKENS).contains(&value)
}

pub(crate) fn normalize_jarvis_config(config: &mut JarvisConfig) {
    if config.active_backend == crate::jarvis::types::JarvisBackend::LlamaCpp
        && !valid_llama_output_tokens(config.max_tokens)
    {
        config.max_tokens = JarvisConfig::default().max_tokens;
    }
    if config.ollama.model == "qwen3.6:9b" {
        config.ollama.model = "qwen3.5-9b:latest".to_string();
    }
    if config.openrouter.model == "qwen/qwen3.6-9b" {
        config.openrouter.model = "openrouter/free".to_string();
    }
}

/// Load the full JarvisConfig from the Native surface settings table.
///
/// This is the canonical loader used by both Tauri commands and the chat
/// turn path before it delegates inference streaming to the Bun server.
pub fn load_jarvis_config(db: &AppDb) -> Result<JarvisConfig, String> {
    let conn = db.conn.lock().unwrap_or_else(|p| p.into_inner());
    load_jarvis_config_conn(&conn)
}

/// Connection-based loader so callers already holding the DB lock can read
/// the canonical config without re-entering the mutex.
pub fn load_jarvis_config_conn(conn: &rusqlite::Connection) -> Result<JarvisConfig, String> {
    let mut stmt = conn
        .prepare("SELECT key, value FROM settings")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;

    let mut settings = HashMap::new();
    for row in rows {
        let (k, v) = row.map_err(|e| e.to_string())?;
        settings.insert(k, v);
    }

    // Start from defaults, then overlay any stored JSON blobs
    let mut config = JarvisConfig::default();

    if let Some(v) = settings.get("version") {
        config.version = v.clone();
    }
    if let Some(v) = settings.get("active_backend") {
        config.active_backend = match v.as_str() {
            "ollama" => crate::jarvis::types::JarvisBackend::Ollama,
            "openrouter" => crate::jarvis::types::JarvisBackend::OpenRouter,
            "llama_cpp" => crate::jarvis::types::JarvisBackend::LlamaCpp,
            "claude_cli" => crate::jarvis::types::JarvisBackend::ClaudeCli,
            _ => crate::jarvis::types::JarvisBackend::Ollama,
        };
    }
    if let Some(v) = settings.get("ollama") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::OllamaConfig>(v) {
            config.ollama = parsed;
        }
    }
    if let Some(v) = settings.get("openrouter") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::OpenRouterConfig>(v) {
            config.openrouter = parsed;
        }
    }
    if let Some(v) = settings.get("llama_cpp") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::LlamaCppConfig>(v) {
            config.llama_cpp = parsed;
        }
    }
    if let Some(v) = settings.get("opencode_zen") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::OpenCodeProviderConfig>(v)
        {
            config.opencode_zen = parsed;
        }
    }
    if let Some(v) = settings.get("opencode_go") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::OpenCodeProviderConfig>(v)
        {
            config.opencode_go = parsed;
        }
    }
    if let Some(v) = settings.get("vllm") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::VllmConfig>(v) {
            config.vllm = parsed;
        }
    }
    if let Some(v) = settings.get("claude_cli") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::ClaudeCliConfig>(v) {
            config.claude_cli = parsed;
        }
    }
    if let Some(v) = settings.get("tools") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::ToolConfig>(v) {
            config.tools = parsed;
        }
    }
    if let Some(v) = settings.get("reasoning") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::ReasoningConfig>(v) {
            config.reasoning = parsed;
        }
    }
    if let Some(v) = settings.get("web_search") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::WebSearchConfig>(v) {
            config.web_search = parsed;
        }
    }
    if let Some(v) = settings.get("companion") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::CompanionConfig>(v) {
            config.companion = parsed;
        }
    }
    if let Some(v) = settings.get("orchestrator") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::OrchestratorConfig>(v) {
            config.orchestrator = parsed;
        }
    }
    if let Some(v) = settings.get("system_prompt") {
        config.system_prompt = v.clone();
    }
    if let Some(v) = settings.get("mode") {
        config.mode = v.clone();
    }
    if let Some(v) = settings.get("prizepicks_prompt") {
        config.prizepicks_prompt = v.clone();
    }
    if let Some(v) = settings.get("temperature") {
        if let Ok(t) = v.parse::<f64>() {
            config.temperature = t;
        }
    }
    if let Some(v) = settings.get("max_tokens") {
        if let Ok(t) = v.parse::<u32>() {
            config.max_tokens = t;
        }
    }
    if let Some(v) = settings.get("top_p") {
        if let Ok(t) = v.parse::<f64>() {
            config.top_p = t;
        }
    }
    if let Some(v) = settings.get("bridge_port") {
        if let Ok(p) = v.parse::<u16>() {
            config.bridge_port = p;
        }
    }
    if let Some(v) = settings.get("bridge_enabled") {
        if let Ok(b) = v.parse::<bool>() {
            config.bridge_enabled = b;
        }
    }
    if let Some(v) = settings.get("jarvis_path") {
        config.jarvis_path = v.clone();
    }
    if let Some(v) = settings.get("compaction") {
        if let Ok(parsed) = serde_json::from_str::<crate::jarvis::types::CompactionConfigV2>(v) {
            config.compaction = parsed;
        }
    }
    if let Some(v) = settings.get("profiles") {
        if let Ok(parsed) =
            serde_json::from_str::<HashMap<String, crate::jarvis::types::ModelProfile>>(v)
        {
            config.profiles = parsed;
        }
    }
    if let Some(v) = settings.get("active_profile") {
        config.active_profile = v.clone();
    }
    if let Some(v) = settings.get("api_sports_key") {
        config.api_sports_key = v.clone();
    }
    if let Some(v) = settings.get("agents_root") {
        config.agents_root = v.clone();
    }

    // Preserve the file loader's behavior: jarvis_path defaults to the agent
    // workspace path when not explicitly stored. Boot now hydrates from SQLite,
    // so this fallback lives here instead of in the (retired) file loader.
    // DD-023 / DS-06: this runs before the Bun child is spawned. A native
    // install must derive the default from the native home, not from an
    // uncached `wsl.exe -- bash -lc 'echo $HOME'` (5s timeout on a cold distro).
    if config.jarvis_path.is_empty() {
        config.jarvis_path = crate::default_jarvis_workspace_path();
    }

    // Older native Windows installs could retain Linux paths from another OS.
    // A WSL-backed Bun deliberately uses Linux paths, so leave those choices
    // alone. In native mode, migrate only clearly Unix-rooted paths absent on
    // this host; existing paths and ordinary user-selected Windows paths stay.
    let old_jarvis_path = config.jarvis_path.clone();
    let old_agents_root = config.agents_root.clone();
    let native_windows_migration = cfg!(target_os = "windows")
        && [&config.agents_root, &config.jarvis_path]
            .into_iter()
            .any(|path| is_missing_unix_root(path) && !Path::new(path).exists())
        && !crate::bun_uses_wsl();
    migrate_foreign_paths(
        &mut config,
        native_windows_migration,
        |path| Path::new(path).exists(),
    );
    if config.jarvis_path != old_jarvis_path {
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('jarvis_path', ?, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            [&config.jarvis_path],
        )
        .map_err(|e| format!("Failed to migrate jarvis_path setting: {e}"))?;
    }
    if config.agents_root != old_agents_root {
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('agents_root', ?, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            [&config.agents_root],
        )
        .map_err(|e| format!("Failed to migrate agents_root setting: {e}"))?;
    }

    normalize_jarvis_config(&mut config);
    Ok(config)
}

fn migrate_foreign_paths(
    config: &mut JarvisConfig,
    is_windows: bool,
    mut exists: impl FnMut(&str) -> bool,
) {
    if !is_windows {
        return;
    }
    let agents_default = Path::new(&crate::get_home_dir())
        .join(".openclaw")
        .join("agents")
        .to_string_lossy()
        .into_owned();
    let workspace_default = crate::default_jarvis_workspace_path();

    if is_missing_unix_root(&config.agents_root) && !exists(&config.agents_root) {
        config.agents_root = agents_default;
    }
    if is_missing_unix_root(&config.jarvis_path) && !exists(&config.jarvis_path) {
        config.jarvis_path = workspace_default;
    }
}

fn is_missing_unix_root(value: &str) -> bool {
    value.starts_with('/') && !value.starts_with("//")
}

#[cfg(test)]
mod foreign_path_migration_tests {
    use super::*;

    #[test]
    fn replaces_missing_unix_paths_on_windows_but_keeps_existing_and_native_choices() {
        let mut config = JarvisConfig::default();
        config.agents_root = "/home/legacy/.openclaw/agents".to_string();
        config.jarvis_path = "/home/legacy/workspace/Jarvis".to_string();
        let mut checked = Vec::new();

        migrate_foreign_paths(&mut config, true, |path| {
            checked.push(path.to_string());
            path == "/home/legacy/.openclaw/agents"
        });

        assert_eq!(config.agents_root, "/home/legacy/.openclaw/agents");
        assert_ne!(config.jarvis_path, "/home/legacy/workspace/Jarvis");
        assert_eq!(checked.len(), 2);

        let mut existing_workspace = JarvisConfig::default();
        existing_workspace.jarvis_path = "/home/legacy/workspace/Jarvis".to_string();
        migrate_foreign_paths(&mut existing_workspace, true, |_| true);
        assert_eq!(existing_workspace.jarvis_path, "/home/legacy/workspace/Jarvis");

        let mut native_choice = JarvisConfig::default();
        native_choice.agents_root = r"D:\Agents".to_string();
        native_choice.jarvis_path = r"D:\Projects\Jarvis".to_string();
        migrate_foreign_paths(&mut native_choice, true, |_| false);
        assert_eq!(native_choice.agents_root, r"D:\Agents");
        assert_eq!(native_choice.jarvis_path, r"D:\Projects\Jarvis");
    }

    #[test]
    fn leaves_unix_paths_untouched_off_windows() {
        let mut config = JarvisConfig::default();
        config.agents_root = "/home/legacy/.openclaw/agents".to_string();
        config.jarvis_path = "/home/legacy/workspace/Jarvis".to_string();
        migrate_foreign_paths(&mut config, false, |_| false);
        assert_eq!(config.agents_root, "/home/legacy/.openclaw/agents");
        assert_eq!(config.jarvis_path, "/home/legacy/workspace/Jarvis");
    }
}

/// Persist the full JarvisConfig. **SQLite `settings` is the single source of
/// truth**; the file store (`~/.openclaw/jarvis/config.json`) is a one-way
/// projection that the Bun server reads. Writing SQLite first and then
/// deep-merging into the file means a UI save can never drift from what the
/// chat path (which reads SQLite via `load_jarvis_config`) sees, while
/// Bun-only nested keys in the file (e.g. `compaction.ollama_url`) survive.
///
/// This is the one canonical write path; every command that mutates config
/// (`save_jarvis_config`, `jarvis_save_config`, `jarvis_switch_backend`, and
/// the single-key `set_setting`) projects through the same deep-merge.
pub fn persist_jarvis_config(db: &AppDb, config: &JarvisConfig) -> Result<(), String> {
    match persist_jarvis_config_with_status(db, config)? {
        true => Ok(()),
        false => Err("Failed to project canonical config to Bun-readable file".to_string()),
    }
}

/// Persist SQLite atomically, then attempt the Bun-readable file projection.
/// The bool reports projection success; an `Err` means SQLite did not commit.
/// Unit tests intentionally skip the real-home projection and report it as
/// available so callers can exercise the canonical database path safely.
pub fn persist_jarvis_config_with_status(
    db: &AppDb,
    config: &JarvisConfig,
) -> Result<bool, String> {
    let mut canonical = config.clone();
    normalize_jarvis_config(&mut canonical);
    {
        let conn = db.conn.lock().unwrap_or_else(|p| p.into_inner());
        let transaction = conn
            .unchecked_transaction()
            .map_err(|_| "Failed to begin canonical config transaction".to_string())?;
        persist_jarvis_config_conn(&transaction, &canonical)?;
        transaction
            .commit()
            .map_err(|_| "Failed to commit canonical config".to_string())?;
    }

    #[cfg(test)]
    {
        let _ = canonical;
        Ok(true)
    }
    #[cfg(not(test))]
    {
        Ok(crate::jarvis::save_jarvis_config(&canonical).is_ok())
    }
}

/// Connection-based persister so callers already holding the DB lock can write
/// the canonical config without re-entering the mutex.
pub fn persist_jarvis_config_conn(
    conn: &rusqlite::Connection,
    config: &JarvisConfig,
) -> Result<(), String> {
    let mut config = config.clone();
    normalize_jarvis_config(&mut config);

    let pairs: Vec<(&str, String)> = vec![
        ("version", config.version.clone()),
        ("active_backend", config.active_backend.to_string()),
        (
            "ollama",
            serde_json::to_string(&config.ollama).map_err(|e| e.to_string())?,
        ),
        (
            "openrouter",
            serde_json::to_string(&config.openrouter).map_err(|e| e.to_string())?,
        ),
        (
            "llama_cpp",
            serde_json::to_string(&config.llama_cpp).map_err(|e| e.to_string())?,
        ),
        (
            "opencode_zen",
            serde_json::to_string(&config.opencode_zen).map_err(|e| e.to_string())?,
        ),
        (
            "opencode_go",
            serde_json::to_string(&config.opencode_go).map_err(|e| e.to_string())?,
        ),
        (
            "vllm",
            serde_json::to_string(&config.vllm).map_err(|e| e.to_string())?,
        ),
        (
            "claude_cli",
            serde_json::to_string(&config.claude_cli).map_err(|e| e.to_string())?,
        ),
        (
            "tools",
            serde_json::to_string(&config.tools).map_err(|e| e.to_string())?,
        ),
        (
            "reasoning",
            serde_json::to_string(&config.reasoning).map_err(|e| e.to_string())?,
        ),
        (
            "web_search",
            serde_json::to_string(&config.web_search).map_err(|e| e.to_string())?,
        ),
        (
            "companion",
            serde_json::to_string(&config.companion).map_err(|e| e.to_string())?,
        ),
        (
            "orchestrator",
            serde_json::to_string(&config.orchestrator).map_err(|e| e.to_string())?,
        ),
        ("system_prompt", config.system_prompt.clone()),
        ("mode", config.mode.clone()),
        ("prizepicks_prompt", config.prizepicks_prompt.clone()),
        ("temperature", config.temperature.to_string()),
        ("max_tokens", config.max_tokens.to_string()),
        ("top_p", config.top_p.to_string()),
        ("bridge_port", config.bridge_port.to_string()),
        ("bridge_enabled", config.bridge_enabled.to_string()),
        ("jarvis_path", config.jarvis_path.clone()),
        (
            "compaction",
            serde_json::to_string(&config.compaction).map_err(|e| e.to_string())?,
        ),
        (
            "profiles",
            serde_json::to_string(&config.profiles).map_err(|e| e.to_string())?,
        ),
        ("active_profile", config.active_profile.clone()),
        ("api_sports_key", config.api_sports_key.clone()),
        ("agents_root", config.agents_root.clone()),
    ];

    for (key, value) in &pairs {
        conn.execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                rusqlite::params![key, value],
            )
            .map_err(|e| format!("Failed to save setting '{}': {}", key, e))?;
    }

    Ok(())
}

/// Save the full JarvisConfig (SQLite-canonical). Thin command wrapper over
/// [`persist_jarvis_config`].
#[tauri::command]
pub fn save_jarvis_config(db: State<AppDb>, config: JarvisConfig) -> Result<(), String> {
    persist_jarvis_config(&db, &config)
}

/// One-time migration for the file→SQLite cutover. If SQLite has never been
/// seeded (no `active_backend` row) but a legacy file store exists, import it so
/// the user's persisted backend/key/etc. survive. Idempotent — once SQLite holds
/// the row this is a no-op. Returns whether a migration actually ran.
pub fn migrate_file_config_into_sqlite_if_needed(db: &AppDb) -> Result<bool, String> {
    {
        let conn = db.conn.lock().unwrap_or_else(|p| p.into_inner());
        let seeded: bool = conn
            .query_row(
                "SELECT 1 FROM settings WHERE key = 'active_backend' LIMIT 1",
                [],
                |_| Ok(true),
            )
            .unwrap_or(false);
        if seeded {
            return Ok(false);
        }
    }
    // SQLite not seeded yet — pull from the legacy file store if present.
    if !crate::jarvis::get_config_path().exists() {
        return Ok(false);
    }
    let file_cfg = crate::jarvis::load_jarvis_config();
    persist_jarvis_config(db, &file_cfg)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{run_migrations, AppDb};
    use crate::jarvis::types::JarvisBackend;
    use rusqlite::Connection;
    use std::sync::Mutex;

    /// In-memory AppDb with migrations applied — no filesystem side effects, so
    /// no write to the real `~/.openclaw`.
    fn mem_db() -> AppDb {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        run_migrations(&conn).expect("run migrations");
        AppDb {
            conn: Mutex::new(conn),
            db_path: std::path::PathBuf::from(":memory:"),
        }
    }

    fn put(db: &AppDb, key: &str, value: &str) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![key, value],
        )
        .unwrap();
    }

    #[test]
    fn load_reads_canonical_fields_from_sqlite() {
        let db = mem_db();
        put(&db, "active_backend", "openrouter");
        put(&db, "system_prompt", "be terse");
        put(&db, "temperature", "0.42");

        let cfg = load_jarvis_config(&db).expect("load");
        assert!(matches!(cfg.active_backend, JarvisBackend::OpenRouter));
        assert_eq!(cfg.system_prompt, "be terse");
        assert!((cfg.temperature - 0.42).abs() < 1e-9);
    }

    #[test]
    fn config_load_never_resolves_a_wsl_home() {
        // DD-023 / DS-06: `load_jarvis_config` runs before the Bun child is
        // spawned. Building the fresh-install default must not launch
        // `wsl.exe`; the shared native-home resolver owns that decision.
        let production = include_str!("settings.rs")
            .split_once("\n#[cfg(test)]\nmod tests")
            .map(|(production, _)| production)
            .expect("settings.rs must keep its test module after the production code");
        assert!(
            !production.contains("wsl_home"),
            "the boot-time config fallback must not resolve the WSL home"
        );
        assert!(
            production.contains("default_jarvis_workspace_path()"),
            "the config loader must use the shared fresh-install default"
        );
    }

    #[test]
    fn a_loading_llama_cpp_server_is_adopted_but_not_ready_to_chat() {
        // DD-166: boot adopts a loading server (DD-165), but the shell must not
        // offer a chat the backend answers with `503 Loading model`. The same
        // mapping must still lift a serving server to Ready.
        let ready = BackendReadiness {
            state: crate::jarvis::readiness::BackendReadinessState::Ready,
            backend: JarvisBackend::LlamaCpp,
            missing: Vec::new(),
        };

        let loading = readiness_for_llama_cpp_port(
            ready.clone(),
            8080,
            crate::LlamaCppPortState::ThisServerLoading,
        );
        assert_eq!(
            loading.state,
            crate::jarvis::readiness::BackendReadinessState::NotListening
        );
        assert!(!loading.is_ready());
        assert_eq!(loading.missing.len(), 1);
        assert_eq!(loading.missing[0].key, "llama_cpp.port");
        assert!(
            loading.missing[0]
                .reason
                .as_deref()
                .is_some_and(|reason| reason.contains("503 Loading model")),
            "the verdict must say the load is what blocks the turn"
        );

        let serving = readiness_for_llama_cpp_port(
            ready.clone(),
            8080,
            crate::LlamaCppPortState::ThisServer,
        );
        assert!(serving.is_ready());
        assert!(serving.missing.is_empty());

        // Neither a silent port nor a stranger may read as ready, and only the
        // stranger is called a port conflict.
        let silent = readiness_for_llama_cpp_port(
            ready.clone(),
            8080,
            crate::LlamaCppPortState::Free,
        );
        assert!(!silent.is_ready());
        assert!(silent.missing.is_empty());

        let foreign = readiness_for_llama_cpp_port(
            ready,
            8080,
            crate::LlamaCppPortState::ForeignListener,
        );
        assert!(!foreign.is_ready());
        assert_eq!(foreign.missing[0].key, "llama_cpp.port");
        assert!(
            foreign.missing[0]
                .reason
                .as_deref()
                .is_some_and(|reason| reason.contains("does not answer as llama.cpp")),
            "a loading server must not be described as a stranger on the port"
        );
    }

    #[test]
    fn load_fills_jarvis_path_when_unset() {
        let db = mem_db();
        let cfg = load_jarvis_config(&db).expect("load");
        assert!(
            !cfg.jarvis_path.is_empty(),
            "jarvis_path should fall back to a non-empty default"
        );
        assert_eq!(
            cfg.jarvis_path,
            crate::default_jarvis_workspace_path(),
            "the config loader must use the shared native-home default, not a \
             second WSL-home lookup"
        );
        assert!(cfg.jarvis_path.ends_with("Jarvis"));
    }

    #[test]
    fn windows_load_migrates_missing_unix_settings_in_sqlite() {
        if !cfg!(target_os = "windows") || crate::bun_uses_wsl() {
            return;
        }
        let db = mem_db();
        put(&db, "agents_root", "/home/legacy/.openclaw/agents");
        put(&db, "jarvis_path", "/home/legacy/workspace/Jarvis");

        let cfg = load_jarvis_config(&db).expect("load and migrate config");
        let expected_agents_root = Path::new(&crate::get_home_dir())
            .join(".openclaw")
            .join("agents")
            .to_string_lossy()
            .into_owned();
        assert_eq!(cfg.agents_root, expected_agents_root);
        assert_eq!(cfg.jarvis_path, crate::default_jarvis_workspace_path());

        let conn = db.conn.lock().unwrap();
        let agents_root: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'agents_root'",
                [],
                |row| row.get(0),
            )
            .expect("migrated agents root is canonical in SQLite");
        let jarvis_path: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'jarvis_path'",
                [],
                |row| row.get(0),
            )
            .expect("migrated workspace is canonical in SQLite");
        assert_eq!(agents_root, cfg.agents_root);
        assert_eq!(jarvis_path, cfg.jarvis_path);
    }

    #[test]
    fn migrate_is_noop_once_sqlite_is_seeded() {
        let db = mem_db();
        put(&db, "active_backend", "ollama");
        // Seeded → migration must not run (and must not touch the file store).
        assert_eq!(
            migrate_file_config_into_sqlite_if_needed(&db).expect("migrate"),
            false
        );
    }

    #[test]
    fn local_output_budget_repairs_old_rows_and_rejects_new_invalid_writes() {
        let db = mem_db();
        put(&db, "active_backend", "llama_cpp");
        put(&db, "max_tokens", "200000");
        assert_eq!(load_jarvis_config(&db).unwrap().max_tokens, 4096);
        assert!(set_setting_value(&db, "max_tokens", "200000").is_err());
        assert!(set_setting_value(&db, "max_tokens", "0").is_err());
        set_setting_value(&db, "max_tokens", "256").unwrap();
        assert_eq!(load_jarvis_config(&db).unwrap().max_tokens, 256);
    }

    #[test]
    fn projection_repairs_stale_values_from_sqlite_and_keeps_file_only_fields() {
        let db = mem_db();
        let mut canonical = JarvisConfig::default();
        canonical.tools.enabled = true;
        canonical.tools.require_approval = vec!["filesystem.write".to_string()];
        persist_jarvis_config(&db, &canonical).expect("persist canonical config");
        let canonical = load_jarvis_config(&db).expect("read canonical config");

        let path = std::env::temp_dir().join(format!(
            "jarvis-settings-projection-{}.json",
            std::process::id()
        ));
        let stale_file = serde_json::json!({
            "tools": { "enabled": false, "require_approval": [] },
            "bun_only_marker": "preserve"
        });
        std::fs::write(&path, serde_json::to_vec(&stale_file).unwrap()).unwrap();

        crate::jarvis::save_jarvis_config_to_path(&path, &canonical)
            .expect("project canonical SQLite config");
        let projected: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(projected["tools"]["enabled"], true);
        assert_eq!(
            projected["tools"]["require_approval"][0],
            "filesystem.write"
        );
        assert_eq!(projected["bun_only_marker"], "preserve");

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn set_setting_rejects_unknown_key() {
        let db = mem_db();
        let err =
            set_setting_value(&db, "unknown_key", "value").expect_err("unknown key should fail");
        assert!(err.contains("unknown_setting"));
    }

    #[test]
    fn single_setting_write_is_visible_to_the_canonical_config_loader() {
        // The Advanced panel writes one key at a time. Agent discovery reads
        // the root through the full config, so a bare `agents_root` write must
        // be readable there without any separate full-config save.
        let db = mem_db();
        set_setting_value(&db, "agents_root", r"C:\Agents\Root")
            .expect("agents_root should be accepted");
        let cfg = load_jarvis_config(&db).expect("load config");
        assert_eq!(cfg.agents_root, r"C:\Agents\Root");
    }

    #[test]
    fn opencode_provider_credentials_round_trip_through_canonical_settings() {
        let db = mem_db();
        set_setting_value(
            &db,
            "opencode_go",
            r#"{"base_url":"https://go.example/v1","api_key":"go-secret","first_token_timeout_ms":45000}"#,
        )
        .expect("OpenCode Go settings should be accepted");
        set_setting_value(
            &db,
            "opencode_zen",
            r#"{"base_url":"https://zen.example/v1","api_key":"zen-secret","first_token_timeout_ms":45000}"#,
        )
        .expect("OpenCode Zen settings should be accepted");

        let cfg = load_jarvis_config(&db).expect("load config");
        let json = serde_json::to_value(cfg).expect("serialize config");
        assert_eq!(json["opencode_go"]["api_key"], "go-secret");
        assert_eq!(json["opencode_zen"]["api_key"], "zen-secret");
        assert_eq!(json["opencode_go"]["first_token_timeout_ms"], 45_000);
    }

    #[test]
    fn orchestrator_enabled_round_trips_through_canonical_settings() {
        let db = mem_db();
        set_setting_value(&db, "orchestrator", r#"{"enabled":false}"#)
            .expect("orchestrator settings should be accepted");

        let cfg = load_jarvis_config(&db).expect("load config");
        assert!(!cfg.orchestrator.enabled);
    }

    #[test]
    fn route_reset_survives_sqlite_and_file_projection_with_unknown_fields() {
        let db = mem_db();
        let mut config = load_jarvis_config(&db).expect("load defaults");
        config.orchestrator.extra.insert(
            "stage_models".to_string(),
            serde_json::json!({
                "executor": { "provider": "ollama", "model": "pinned/model:tag" }
            }),
        );
        config.orchestrator.extra.insert(
            "fallback_chains".to_string(),
            serde_json::json!({
                "executor": [{ "provider": "ollama", "model": "fallback/model" }]
            }),
        );
        config.orchestrator.extra.insert(
            "unknown_nested_field".to_string(),
            serde_json::json!({ "nested": ["preserve", { "value": 7 }] }),
        );
        persist_jarvis_config(&db, &config).expect("persist pinned config");

        let mut reset = load_jarvis_config(&db).expect("read pinned config");
        reset.orchestrator.extra.insert(
            "stage_models".to_string(),
            serde_json::json!({ "executor": "automatic" }),
        );
        reset.orchestrator.extra.insert(
            "fallback_chains".to_string(),
            serde_json::json!({ "executor": "automatic" }),
        );
        persist_jarvis_config(&db, &reset).expect("persist automatic reset");

        let sqlite_readback = load_jarvis_config(&db).expect("read reset config");
        assert_eq!(
            sqlite_readback.orchestrator.extra["stage_models"]["executor"],
            "automatic"
        );
        assert_eq!(
            sqlite_readback.orchestrator.extra["fallback_chains"]["executor"],
            "automatic"
        );

        let config_path = std::env::temp_dir().join(format!(
            "jarvis-routing-projection-{}.json",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(
            &config_path,
            r#"{"unknown_future_section":{"preserve":true},"orchestrator":{"unknown_bun_field":{"keep":true}}}"#,
        )
        .expect("seed temp config");
        crate::jarvis::save_jarvis_config_to_path(&config_path, &sqlite_readback)
            .expect("project SQLite readback");
        let projected: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(&config_path).expect("read projected config"),
        )
        .expect("parse projected config");
        std::fs::remove_file(&config_path).expect("remove temp config");

        assert_eq!(projected["unknown_future_section"]["preserve"], true);
        assert_eq!(projected["orchestrator"]["unknown_bun_field"]["keep"], true);
        assert_eq!(
            projected["orchestrator"]["unknown_nested_field"],
            serde_json::json!({ "nested": ["preserve", { "value": 7 }] })
        );
        assert_eq!(
            projected["orchestrator"]["stage_models"]["executor"],
            "automatic"
        );
        assert_eq!(
            projected["orchestrator"]["fallback_chains"]["executor"],
            "automatic"
        );
    }

    #[test]
    fn sqlite_persistence_failure_rolls_back_all_config_rows() {
        let db = mem_db();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_orchestrator_insert BEFORE INSERT ON settings
                 WHEN NEW.key = 'orchestrator' BEGIN SELECT RAISE(ABORT, 'forced failure'); END;",
            )
            .expect("install test trigger");
        }

        let result = persist_jarvis_config_with_status(&db, &JarvisConfig::default());

        assert!(result.is_err());
        let conn = db.conn.lock().unwrap();
        let row_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM settings", [], |row| row.get(0))
            .expect("count settings");
        assert_eq!(row_count, 0, "failed saves must not leave partial rows");
    }

    #[test]
    fn claude_cli_auth_mode_defaults_for_legacy_settings_and_round_trips() {
        let db = mem_db();
        set_setting_value(
            &db,
            "claude_cli",
            r#"{"enabled":true,"path":"claude","args":[],"timeout_ms":120000,"cwd":"","model":null}"#,
        )
        .expect("legacy Claude CLI settings should be accepted");

        let legacy = load_jarvis_config(&db).expect("load legacy config");
        let legacy_json =
            serde_json::to_value(&legacy.claude_cli).expect("serialize legacy config");
        assert_eq!(legacy_json["auth_mode"], "proxy");
        assert!(crate::claude_proxy_enabled(&legacy));

        set_setting_value(
            &db,
            "claude_cli",
            r#"{"enabled":true,"path":"claude","args":[],"timeout_ms":120000,"cwd":"","model":null,"auth_mode":"subscription"}"#,
        )
        .expect("subscription Claude CLI settings should be accepted");
        let subscription = load_jarvis_config(&db).expect("load subscription config");
        persist_jarvis_config(&db, &subscription).expect("persist subscription config");
        let round_trip = load_jarvis_config(&db).expect("reload subscription config");
        let round_trip_json =
            serde_json::to_value(&round_trip.claude_cli).expect("serialize round trip");
        assert_eq!(round_trip_json["auth_mode"], "subscription");
        assert!(!crate::claude_proxy_enabled(&round_trip));
    }

    #[test]
    fn claude_cli_delegate_defaults_for_legacy_settings_and_round_trips() {
        let db = mem_db();
        set_setting_value(
            &db,
            "claude_cli",
            r#"{"enabled":true,"path":"claude","args":[],"timeout_ms":120000,"cwd":"","model":null}"#,
        )
        .expect("legacy Claude CLI settings should be accepted");

        let legacy = load_jarvis_config(&db).expect("load legacy config");
        let delegate = serde_json::to_value(&legacy.claude_cli.delegate)
            .expect("serialize legacy delegate config");
        assert_eq!(delegate["enabled"], true);
        assert_eq!(delegate["policy"], "delegate_first");
        assert_eq!(delegate["permission_mode"], "acceptEdits");
        assert_eq!(delegate["timeout_ms"], 420_000);
        assert_eq!(
            delegate["allowed_tools"],
            serde_json::json!([
                "Read",
                "Edit",
                "Write",
                "MultiEdit",
                "Grep",
                "Glob",
                "WebSearch",
                "WebFetch",
                "TodoWrite"
            ])
        );

        set_setting_value(
            &db,
            "claude_cli",
            r#"{"enabled":true,"path":"claude","args":[],"timeout_ms":120000,"cwd":"","model":null,"delegate":{"enabled":false,"policy":"escalation","permission_mode":"bypassPermissions","allowed_tools":["Read","Edit"],"model":"opus","timeout_ms":12345}}"#,
        )
        .expect("explicit delegate settings should be accepted");
        let explicit = load_jarvis_config(&db).expect("load explicit delegate config");
        persist_jarvis_config(&db, &explicit).expect("persist delegate config");
        let round_trip = load_jarvis_config(&db).expect("reload delegate config");
        let round_trip_json = serde_json::to_value(&round_trip.claude_cli.delegate)
            .expect("serialize round-trip delegate config");
        assert_eq!(round_trip_json["enabled"], false);
        assert_eq!(round_trip_json["policy"], "escalation");
        assert_eq!(round_trip_json["permission_mode"], "bypassPermissions");
        assert_eq!(
            round_trip_json["allowed_tools"],
            serde_json::json!(["Read", "Edit"])
        );
        assert_eq!(round_trip_json["model"], "opus");
        assert_eq!(round_trip_json["timeout_ms"], 12_345);

        set_setting_value(
            &db,
            "claude_cli",
            r#"{"enabled":true,"path":"claude","args":[],"timeout_ms":120000,"cwd":"","model":null,"delegate":{"enabled":false}}"#,
        )
        .expect("partial delegate settings should be accepted");
        let partial = load_jarvis_config(&db).expect("load partial delegate config");
        let partial_json = serde_json::to_value(&partial.claude_cli.delegate)
            .expect("serialize partial delegate config");
        assert_eq!(partial_json["enabled"], false);
        assert_eq!(partial_json["policy"], "delegate_first");
        assert_eq!(partial_json["permission_mode"], "acceptEdits");
        assert_eq!(partial_json["timeout_ms"], 420_000);
    }

    #[test]
    fn tool_root_settings_load_from_sqlite_and_persist_back_to_it() {
        let db = mem_db();
        set_setting_value(
            &db,
            "tools",
            r#"{"enabled":true,"require_approval":[],"sandbox_mode":"strict","allowlist":[],"denylist":[],"allowed_roots":["C:\\Projects\\one","D:\\Data"],"grant_session_roots":false}"#,
        )
        .expect("tool settings should be accepted");

        let mut cfg = load_jarvis_config(&db).expect("load config");
        assert_eq!(
            cfg.tools.allowed_roots,
            vec!["C:\\Projects\\one", "D:\\Data"]
        );
        assert!(!cfg.tools.grant_session_roots);

        cfg.tools.allowed_roots.push("E:\\Archive".to_string());
        cfg.tools.grant_session_roots = true;
        persist_jarvis_config(&db, &cfg).expect("persist config");
        let round_trip = load_jarvis_config(&db).expect("reload config");
        assert_eq!(
            round_trip.tools.allowed_roots,
            vec!["C:\\Projects\\one", "D:\\Data", "E:\\Archive"]
        );
        assert!(round_trip.tools.grant_session_roots);
    }

    #[test]
    fn web_search_settings_default_when_absent_and_survive_round_trip() {
        // Projection trap again: web_search is a new key. A legacy config JSON
        // (no web_search block) must deserialize to the keyless DuckDuckGo
        // default, and a configured provider + key must survive persist/reload.
        let db = mem_db();
        let cfg = load_jarvis_config(&db).expect("load config");
        assert_eq!(cfg.web_search.provider, "duckduckgo");
        assert_eq!(cfg.web_search.brave_api_key, "");

        let mut cfg = cfg;
        cfg.web_search.provider = "brave".to_string();
        cfg.web_search.brave_api_key = "brave-key".to_string();
        persist_jarvis_config(&db, &cfg).expect("persist config");

        let round_trip = load_jarvis_config(&db).expect("reload config");
        assert_eq!(round_trip.web_search.provider, "brave");
        assert_eq!(round_trip.web_search.brave_api_key, "brave-key");
    }

    #[test]
    fn tool_shell_settings_default_when_absent_and_survive_round_trip() {
        // The projection trap: a key the Bun config knows about but the Rust
        // mirror does not is silently DROPPED the next time settings are
        // persisted from this side. Stored JSON here deliberately omits both
        // shell keys, so this pins that they default rather than fail to
        // deserialize, and that a set value survives persist -> reload.
        let db = mem_db();
        set_setting_value(
            &db,
            "tools",
            r#"{"enabled":true,"require_approval":[],"sandbox_mode":"strict","allowed_roots":[]}"#,
        )
        .expect("tool settings should be accepted");

        let mut cfg = load_jarvis_config(&db).expect("load config");
        assert_eq!(cfg.tools.bash_path, "");
        assert_eq!(cfg.tools.shell_timeout_max_ms, 120_000);

        cfg.tools.bash_path = "C:\\Program Files\\Git\\bin\\bash.exe".to_string();
        cfg.tools.shell_timeout_max_ms = 45_000;
        persist_jarvis_config(&db, &cfg).expect("persist config");

        let round_trip = load_jarvis_config(&db).expect("reload config");
        assert_eq!(
            round_trip.tools.bash_path,
            "C:\\Program Files\\Git\\bin\\bash.exe"
        );
        assert_eq!(round_trip.tools.shell_timeout_max_ms, 45_000);
    }
}
