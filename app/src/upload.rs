use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Client;
use reqwest::redirect::Policy;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};
use wayofexile_core::model::{AppSnapshot, CharacterConfidence};
use wayofexile_core::upload::{
    DEFAULT_SERVER, UploadLogEntry, UploadState, UploadStatusView, WebsiteCharacter,
    WebsiteCharactersView, build_payload_with_pob, enabled_group_keys, normalized_server,
    payload_stable_hash, validate_server,
};
use wayofexile_core::{Workspace, store};

use crate::{pob_engine, state};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MIN_AUTO_SYNC_INTERVAL_MS: i64 = 30_000;
const HEARTBEAT_SYNC_INTERVAL_MS: i64 = 10 * 60 * 1000;
const STALE_TAIL_MS: i64 = 30 * 60 * 1000;
const CHAR_LIST_CHECK_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
const FAILURE_BACKOFF_MS: [i64; 4] = [30_000, 120_000, 300_000, 900_000];
const UPLOAD_EVENT: &str = "wayofexile:upload";
const WEBSITE_CHARACTERS_FILE: &str = "website-characters.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct WebsiteCharactersState {
    last_checked_by_server: BTreeMap<String, i64>,
    kept_by_server: BTreeMap<String, BTreeSet<String>>,
    characters_by_server: BTreeMap<String, Vec<ServerCharacter>>,
}

struct RuntimeStatus {
    connected: bool,
    auth_paused: bool,
    fail_streak: usize,
    next_auto_sync_ms: i64,
    link_code: Option<String>,
    last_error: Option<String>,
    note: Option<String>,
    party_warning: Option<String>,
}

static RUNTIME: Mutex<RuntimeStatus> = Mutex::new(RuntimeStatus {
    connected: false,
    auth_paused: false,
    fail_streak: 0,
    next_auto_sync_ms: 0,
    link_code: None,
    last_error: None,
    note: None,
    party_warning: None,
});
static BG_RUNNING: AtomicBool = AtomicBool::new(false);
static PENDING: AtomicBool = AtomicBool::new(false);
static TIMER_SCHEDULED: AtomicBool = AtomicBool::new(false);
static HEARTBEAT_SCHEDULED: AtomicBool = AtomicBool::new(false);
static ACTIVE_OPS: AtomicU32 = AtomicU32::new(0);
static OP_LOCK: OnceLock<tauri::async_runtime::Mutex<()>> = OnceLock::new();

struct ActiveOpGuard;

impl ActiveOpGuard {
    fn enter() -> Self {
        ACTIVE_OPS.fetch_add(1, Ordering::AcqRel);
        Self
    }
}

impl Drop for ActiveOpGuard {
    fn drop(&mut self) {
        ACTIVE_OPS.fetch_sub(1, Ordering::AcqRel);
    }
}

struct BgGuard;

impl Drop for BgGuard {
    fn drop(&mut self) {
        BG_RUNNING.store(false, Ordering::Release);
    }
}

fn op_lock() -> &'static tauri::async_runtime::Mutex<()> {
    OP_LOCK.get_or_init(|| tauri::async_runtime::Mutex::new(()))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

fn backoff_ms(streak: usize) -> i64 {
    let idx = streak.saturating_sub(1).min(FAILURE_BACKOFF_MS.len() - 1);
    FAILURE_BACKOFF_MS[idx]
}

fn build_client(no_proxy: bool) -> Option<Client> {
    crate::tls::install_ring_provider_without_post_quantum();
    let mut builder = Client::builder()
        .user_agent(format!(
            "WayOfExile/{} (+https://wayofexile.com)",
            wayofexile_core::VERSION
        ))
        .connect_timeout(REQUEST_TIMEOUT)
        .redirect(Policy::none());
    if no_proxy {
        builder = builder.no_proxy();
    }
    builder.build().ok()
}

pub(crate) fn client_for(url: &str) -> Option<&'static Client> {
    static REMOTE: OnceLock<Option<Client>> = OnceLock::new();
    static LOOPBACK: OnceLock<Option<Client>> = OnceLock::new();
    if url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost") {
        LOOPBACK.get_or_init(|| build_client(true)).as_ref()
    } else {
        REMOTE.get_or_init(|| build_client(false)).as_ref()
    }
}

pub(crate) fn api_client_for(url: &str) -> Option<&'static Client> {
    client_for(url)
}

pub(crate) fn server_and_creds_optional(
    workspace: &Workspace,
) -> (String, Option<(String, String)>) {
    let cfg = workspace
        .load_settings()
        .map(|settings| settings.upload)
        .unwrap_or_default();
    let server = validate_server(&cfg.server).unwrap_or_else(|_| DEFAULT_SERVER.to_owned());
    let creds = if cfg.enabled {
        let mut disk = load_state(workspace);
        disk.reset_for_server(&server);
        match (disk.install_id, disk.token) {
            (Some(id), Some(token)) if !id.is_empty() && !token.is_empty() => Some((id, token)),
            _ => None,
        }
    } else {
        None
    };
    (server, creds)
}

pub(crate) async fn ensure_registered_creds(
    workspace: &Workspace,
    server: &str,
) -> Result<(String, String), String> {
    let _op = op_lock().lock().await;
    if require_enabled_server(workspace)?.1 != server {
        return Err("The sync server changed.".to_owned());
    }
    let (_, id, token) = ensure_registered(workspace, server, false).await?;
    Ok((id, token))
}

pub(crate) async fn save_for_install<T>(
    workspace: &Workspace,
    server: &str,
    install_id: &str,
    save: impl FnOnce() -> wayofexile_core::Result<T>,
) -> Result<(), String> {
    let _op = op_lock().lock().await;
    let disk = load_state(workspace);
    if disk.server == server
        && disk.install_id.as_deref() == Some(install_id)
        && require_enabled_server(workspace).is_ok_and(|(_, current)| current == server)
    {
        save().map_err(state::text)?;
    }
    Ok(())
}

fn load_state(workspace: &Workspace) -> UploadState {
    store::read_json_or_default(&workspace.paths().upload_state()).unwrap_or_default()
}

fn save_state_if_current(workspace: &Workspace, server: &str, state: &UploadState) {
    let current = workspace
        .load_settings()
        .map(|settings| normalized_server(&settings.upload.server))
        .unwrap_or_default();
    if current == server {
        let _ = store::write_json(&workspace.paths().upload_state(), state);
    }
}

fn record_error(app: &AppHandle, msg: &str, clear_connected: bool) {
    let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
    if clear_connected {
        runtime.connected = false;
    }
    runtime.last_error = Some(msg.to_owned());
    drop(runtime);
    emit_status(app);
}

fn emit_status(app: &AppHandle) -> UploadStatusView {
    let view = status_view(app);
    let _ = app.emit(UPLOAD_EVENT, &view);
    view
}

const REJECTED: &str = "The website rejected this connection (HTTP 401). Click Test connection or Sync now to reconnect.";

pub fn status_view(app: &AppHandle) -> UploadStatusView {
    let workspace = app.state::<Workspace>();
    let cfg = workspace
        .load_settings()
        .map(|settings| settings.upload)
        .unwrap_or_default();
    let server = normalized_server(&cfg.server);
    let server_error = validate_server(&server).err().map(|err| err.to_string());
    let mut disk = load_state(&workspace);
    if !disk.server.is_empty() && disk.server != server {
        disk.reset_for_server(&server);
    }
    let party_warning = cfg
        .enabled
        .then(|| cached_characters(&workspace, &server).1)
        .flatten();
    let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
    runtime.party_warning.clone_from(&party_warning);
    let log = disk.log.iter().rev().cloned().collect();
    UploadStatusView {
        enabled: cfg.enabled,
        server,
        server_error,
        registered: disk.install_id.is_some() && disk.token.is_some(),
        auth_rejected: disk.auth_rejected,
        connected: cfg.enabled && runtime.connected,
        linked: cfg.enabled && disk.linked,
        account_name: cfg.enabled.then(|| disk.account_name.clone()).flatten(),
        link_code: cfg.enabled.then(|| runtime.link_code.clone()).flatten(),
        busy: ACTIVE_OPS.load(Ordering::Acquire) > 0,
        last_sync_ms: disk.last_sync_ms,
        total_uploads: disk.total_uploads,
        last_error: runtime
            .last_error
            .clone()
            .or_else(|| (cfg.enabled && disk.auth_rejected).then(|| REJECTED.to_owned())),
        note: runtime.note.clone(),
        party_warning,
        log,
    }
}

pub fn on_settings_changed(app: &AppHandle, opted_in: bool) {
    let workspace = app.state::<Workspace>();
    let cfg = workspace
        .load_settings()
        .map(|settings| settings.upload)
        .unwrap_or_default();
    let server = normalized_server(&cfg.server);
    let disk = load_state(&workspace);
    let server_changed = !disk.server.is_empty() && disk.server != server;
    {
        let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        runtime.auth_paused = false;
        runtime.fail_streak = 0;
        runtime.next_auto_sync_ms = 0;
        runtime.note = None;
        if !cfg.enabled || server_changed {
            runtime.connected = false;
            runtime.link_code = None;
            runtime.last_error = None;
            runtime.party_warning = None;
        }
    }
    emit_status(app);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if server_changed {
            let _op = op_lock().lock().await;
            let ws = handle.state::<Workspace>();
            let fresh_server = ws
                .load_settings()
                .map(|settings| normalized_server(&settings.upload.server))
                .unwrap_or_default();
            let mut latest = load_state(&ws);
            if !latest.server.is_empty() && latest.server != fresh_server {
                latest.reset_for_server(&fresh_server);
                let _ = store::write_json(&ws.paths().upload_state(), &latest);
            }
            drop(_op);
            emit_status(&handle);
        } else if opted_in && disk.auth_rejected && check_connection(&handle).await.is_err() {
            return;
        }
        trigger_if_on(&handle);
    });
}

fn schedule_delayed_trigger(app: &AppHandle, wait_ms: i64) {
    if wait_ms <= 0 || TIMER_SCHEDULED.swap(true, Ordering::AcqRel) {
        return;
    }
    let handle = app.clone();
    let delay = Duration::from_millis(wait_ms.clamp(250, 900_000) as u64);
    std::thread::spawn(move || {
        std::thread::sleep(delay);
        TIMER_SCHEDULED.store(false, Ordering::Release);
        trigger_if_on(&handle);
    });
}

fn schedule_heartbeat(app: &AppHandle, wait_ms: i64) {
    if wait_ms <= 0 || HEARTBEAT_SCHEDULED.swap(true, Ordering::AcqRel) {
        return;
    }
    let handle = app.clone();
    let delay = Duration::from_millis(wait_ms.clamp(1_000, HEARTBEAT_SYNC_INTERVAL_MS) as u64);
    std::thread::spawn(move || {
        std::thread::sleep(delay);
        HEARTBEAT_SCHEDULED.store(false, Ordering::Release);
        trigger_if_on(&handle);
    });
}

pub fn trigger_if_on(app: &AppHandle) {
    let workspace = app.state::<Workspace>();
    let Ok(settings) = workspace.load_settings() else {
        return;
    };
    if !settings.upload.enabled || validate_server(&settings.upload.server).is_err() {
        return;
    }
    let warning = cached_characters(&workspace, &normalized_server(&settings.upload.server)).1;
    if RUNTIME
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .party_warning
        != warning
    {
        emit_status(app);
    }
    let wait_ms = {
        let runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        if runtime.auth_paused {
            return;
        }
        let wait_ms = runtime.next_auto_sync_ms - now_ms();
        if crate::advisor::starting(app) {
            wait_ms.max(250)
        } else {
            wait_ms
        }
    };
    if wait_ms > 0 {
        schedule_delayed_trigger(app, wait_ms);
        return;
    }
    PENDING.store(true, Ordering::Release);
    if BG_RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let guard = BgGuard;
            while PENDING.swap(false, Ordering::AcqRel) {
                let _ = sync_internal(&handle, false).await;
            }
            drop(guard);
            if !PENDING.load(Ordering::Acquire) || BG_RUNNING.swap(true, Ordering::AcqRel) {
                break;
            }
        }
        emit_status(&handle);
    });
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterReply {
    install_id: String,
    token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeReply {
    #[serde(default)]
    linked: bool,
    #[serde(default)]
    account_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncReply {
    #[serde(default)]
    linked: Option<bool>,
    #[serde(default)]
    account_name: Option<String>,
    #[serde(default)]
    refused: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LinkCodeReply {
    code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerCharacter {
    name: String,
    slug: String,
    #[serde(default)]
    class: Option<String>,
    #[serde(default)]
    level: Option<u8>,
    #[serde(default)]
    last_synced_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CharactersReply {
    #[serde(default)]
    characters: Vec<ServerCharacter>,
}

#[derive(Deserialize)]
struct ApiErrorBody {
    #[serde(default)]
    error: String,
}

enum ApiError {
    Unauthorized,
    Message(String),
}

async fn read_json_body<T: DeserializeOwned>(mut response: reqwest::Response) -> Result<T, String> {
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("Reading sync response failed: {err}"))?
    {
        if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err("Sync server response exceeded size limit.".to_owned());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|err| format!("Sync server returned invalid JSON: {err}"))
}

async fn request_json<T: DeserializeOwned>(
    method: reqwest::Method,
    url: &str,
    creds: Option<(&str, &str)>,
    body: Option<String>,
) -> Result<T, ApiError> {
    let client = client_for(url)
        .ok_or_else(|| ApiError::Message("Could not initialize HTTP client.".to_owned()))?;
    let mut req = client.request(method, url).timeout(REQUEST_TIMEOUT);
    if let Some((install_id, token)) = creds {
        req = req.header("x-install-id", install_id).bearer_auth(token);
    }
    if let Some(json_body) = body {
        req = req
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(json_body);
    }
    let response = req
        .send()
        .await
        .map_err(|err| ApiError::Message(format!("Could not reach sync server: {err}")))?;
    check_status(response.status())?;
    read_json_body(response).await.map_err(ApiError::Message)
}

fn check_status(status: reqwest::StatusCode) -> Result<(), ApiError> {
    if status.is_redirection() {
        return Err(ApiError::Message(
            "Refused redirect from sync server.".to_owned(),
        ));
    }
    if status.as_u16() == 401 {
        return Err(ApiError::Unauthorized);
    }
    if status.as_u16() == 429 {
        return Err(ApiError::Message(
            "Sync server rate limit reached. Try again shortly.".to_owned(),
        ));
    }
    if !status.is_success() {
        return Err(ApiError::Message(format!(
            "Sync server returned HTTP {}.",
            status.as_u16()
        )));
    }
    Ok(())
}

enum DeleteError {
    Timeout,
    Unavailable,
}

async fn delete_request(
    url: &str,
    creds: (&str, &str),
) -> Result<reqwest::StatusCode, DeleteError> {
    client_for(url)
        .ok_or(DeleteError::Unavailable)?
        .delete(url)
        .timeout(REQUEST_TIMEOUT)
        .header("x-install-id", creds.0)
        .bearer_auth(creds.1)
        .send()
        .await
        .map(|response| response.status())
        .map_err(|err| {
            if err.is_timeout() {
                DeleteError::Timeout
            } else {
                DeleteError::Unavailable
            }
        })
}

fn require_enabled_server(
    workspace: &Workspace,
) -> Result<(wayofexile_core::model::UploadConfig, String), String> {
    let settings = workspace.load_settings().map_err(state::text)?;
    if !settings.upload.enabled {
        return Err("Website sync is turned off.".to_owned());
    }
    let server = validate_server(&settings.upload.server).map_err(state::text)?;
    Ok((settings.upload, server))
}

async fn ensure_registered(
    workspace: &Workspace,
    server: &str,
    explicit: bool,
) -> Result<(UploadState, String, String), String> {
    let mut disk = load_state(workspace);
    disk.reset_for_server(server);
    if disk.auth_rejected && !explicit {
        return Err(REJECTED.to_owned());
    }
    if let (Some(id), Some(token)) = (disk.install_id.clone(), disk.token.clone())
        && !id.is_empty()
        && !token.is_empty()
    {
        return Ok((disk, id, token));
    }
    register_install(workspace, server, disk).await
}

async fn register_install(
    workspace: &Workspace,
    server: &str,
    mut disk: UploadState,
) -> Result<(UploadState, String, String), String> {
    let register_body = json!({
        "appVersion": wayofexile_core::VERSION,
        "platform": std::env::consts::OS,
    })
    .to_string();
    let url = format!("{server}/api/v1/installs");
    let reply: RegisterReply = request_json(reqwest::Method::POST, &url, None, Some(register_body))
        .await
        .map_err(|err| match err {
            ApiError::Unauthorized => "Sync server rejected install registration.".to_owned(),
            ApiError::Message(msg) => msg,
        })?;
    if reply.install_id.trim().is_empty() || reply.token.trim().is_empty() {
        return Err("Sync server returned empty install credentials.".to_owned());
    }
    disk.clear_credentials();
    disk.server = server.to_owned();
    disk.install_id = Some(reply.install_id.clone());
    disk.token = Some(reply.token.clone());
    save_state_if_current(workspace, server, &disk);
    Ok((disk, reply.install_id, reply.token))
}

fn handle_api_error(
    workspace: &Workspace,
    server: &str,
    disk: &mut UploadState,
    err: ApiError,
) -> (String, bool) {
    match err {
        ApiError::Unauthorized => {
            disk.auth_rejected = true;
            save_state_if_current(workspace, server, disk);
            (REJECTED.to_owned(), true)
        }
        ApiError::Message(msg) => (msg, false),
    }
}

pub async fn check_connection(app: &AppHandle) -> Result<UploadStatusView, String> {
    let active = ActiveOpGuard::enter();
    emit_status(app);
    let outcome = check_connection_inner(app).await;
    drop(active);
    let view = emit_status(app);
    outcome.map(|_| view)
}

async fn check_connection_inner(app: &AppHandle) -> Result<(), String> {
    let _op = op_lock().lock().await;
    check_connection_locked(app).await
}

async fn installation(server: &str, id: &str, token: &str) -> Result<MeReply, ApiError> {
    let url = format!("{server}/api/v1/installs/me");
    request_json(reqwest::Method::GET, &url, Some((id, token)), None).await
}

async fn check_connection_locked(app: &AppHandle) -> Result<(), String> {
    let workspace = app.state::<Workspace>();
    let (_, server) = match require_enabled_server(&workspace) {
        Ok(ok) => ok,
        Err(err) => {
            record_error(app, &err, true);
            return Err(err);
        }
    };
    {
        let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        runtime.auth_paused = false;
        runtime.fail_streak = 0;
        runtime.next_auto_sync_ms = 0;
    }
    let (mut disk, install_id, token) = match ensure_registered(&workspace, &server, true).await {
        Ok(ok) => ok,
        Err(err) => {
            record_error(app, &err, true);
            return Err(err);
        }
    };
    match installation(&server, &install_id, &token).await {
        Err(ApiError::Unauthorized) if disk.auth_rejected => {
            if let Err(err) = register_install(&workspace, &server, disk).await {
                record_error(app, &err, true);
                return Err(err);
            }
            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            runtime.connected = true;
            runtime.link_code = None;
            runtime.last_error = None;
            Ok(())
        }
        Ok(me) => {
            disk.auth_rejected = false;
            disk.linked = me.linked;
            disk.account_name = me.account_name;
            save_state_if_current(&workspace, &server, &disk);
            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            runtime.connected = true;
            runtime.auth_paused = false;
            runtime.fail_streak = 0;
            runtime.last_error = None;
            if me.linked {
                runtime.link_code = None;
            }
            Ok(())
        }
        Err(err) => {
            let (msg, auth_failed) = handle_api_error(&workspace, &server, &mut disk, err);
            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            runtime.connected = false;
            if auth_failed {
                runtime.auth_paused = true;
            }
            runtime.last_error = Some(msg.clone());
            Err(msg)
        }
    }
}

fn website_chars_path(workspace: &Workspace) -> std::path::PathBuf {
    workspace.paths().data_dir().join(WEBSITE_CHARACTERS_FILE)
}

fn load_website_chars_state(workspace: &Workspace) -> WebsiteCharactersState {
    store::read_json_or_default(&website_chars_path(workspace)).unwrap_or_default()
}

fn save_website_chars_state(workspace: &Workspace, state: &WebsiteCharactersState) {
    let _ = store::write_json(&website_chars_path(workspace), state);
}

fn is_valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn format_party_warning(names: &[String]) -> Option<String> {
    match names.len() {
        0 => None,
        1 => Some(format!(
            "{} was in your party and is on the website. Review in Settings.",
            names[0]
        )),
        _ => Some(format!(
            "{} were in your party and are on the website. Review in Settings.",
            names.join(", ")
        )),
    }
}

fn cached_characters(
    workspace: &Workspace,
    server: &str,
) -> (Vec<WebsiteCharacter>, Option<String>) {
    let mut st = load_website_chars_state(workspace);
    let raw_chars = st.characters_by_server.remove(server).unwrap_or_default();
    let kept_set = st.kept_by_server.remove(server).unwrap_or_default();
    if raw_chars.is_empty() {
        return (Vec::new(), None);
    }
    let party_lower = workspace.party_member_names().unwrap_or_default();
    let mut warning_names = Vec::new();
    let mut characters = Vec::with_capacity(raw_chars.len());
    for entry in raw_chars {
        let lower = entry.name.to_ascii_lowercase();
        let seen_in_party = party_lower.contains(&lower);
        let kept = kept_set.contains(&lower);
        if seen_in_party
            && !kept
            && !warning_names
                .iter()
                .any(|n: &String| n.eq_ignore_ascii_case(&entry.name))
        {
            warning_names.push(entry.name.clone());
        }
        characters.push(WebsiteCharacter {
            name: entry.name,
            slug: entry.slug,
            class: entry.class,
            level: entry.level,
            last_synced_at: entry.last_synced_at,
            seen_in_party,
            kept,
        });
    }
    (characters, format_party_warning(&warning_names))
}

fn parse_error_code(body: &str) -> String {
    serde_json::from_str::<ApiErrorBody>(body)
        .map(|parsed| parsed.error)
        .unwrap_or_default()
}

fn timers_running(workspace: &Workspace, snapshot: &AppSnapshot) -> bool {
    let last_ts = snapshot.health.last_read_ts_ms;
    let log_fresh = last_ts > 0 && workspace.log_now_ms().saturating_sub(last_ts) < STALE_TAIL_MS;
    snapshot.run.game_focused && !snapshot.run.game_closed && log_fresh
}

enum FetchCharsOutcome {
    Ok(Vec<WebsiteCharacter>),
    Unsupported,
    Unauthorized,
    Offline(String),
}

async fn fetch_website_characters(
    workspace: &Workspace,
    server: &str,
    creds: (&str, &str),
    record_check_time: bool,
) -> FetchCharsOutcome {
    let Some(client) = client_for(server) else {
        return FetchCharsOutcome::Offline("Could not initialize HTTP client.".to_owned());
    };
    let url = format!("{server}/api/v1/installs/me/characters");
    let response = match client
        .get(&url)
        .timeout(REQUEST_TIMEOUT)
        .header("x-install-id", creds.0)
        .bearer_auth(creds.1)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return FetchCharsOutcome::Offline(format!("Could not reach sync server: {err}"));
        }
    };
    let status = response.status();
    if status.is_redirection() {
        return FetchCharsOutcome::Offline("Refused redirect from sync server.".to_owned());
    }
    let code = status.as_u16();
    if code == 401 {
        return FetchCharsOutcome::Unauthorized;
    }
    if code == 404 || code == 405 || code == 501 {
        if record_check_time {
            let mut st = load_website_chars_state(workspace);
            st.last_checked_by_server
                .insert(server.to_owned(), now_ms());
            save_website_chars_state(workspace, &st);
        }
        return FetchCharsOutcome::Unsupported;
    }
    if code == 429 {
        return FetchCharsOutcome::Offline(
            "Sync server rate limit reached. Try again shortly.".to_owned(),
        );
    }
    if !status.is_success() {
        return FetchCharsOutcome::Offline(format!("Sync server returned HTTP {code}."));
    }
    let reply: CharactersReply = match read_json_body(response).await {
        Ok(parsed) => parsed,
        Err(err) => return FetchCharsOutcome::Offline(err),
    };
    let mut st = load_website_chars_state(workspace);
    if record_check_time {
        st.last_checked_by_server
            .insert(server.to_owned(), now_ms());
    }
    st.characters_by_server
        .insert(server.to_owned(), reply.characters);
    save_website_chars_state(workspace, &st);
    FetchCharsOutcome::Ok(cached_characters(workspace, server).0)
}

async fn maybe_refresh_website_characters(
    workspace: &Workspace,
    server: &str,
    creds: (&str, &str),
) {
    let now = now_ms();
    let st = load_website_chars_state(workspace);
    if st
        .last_checked_by_server
        .get(server)
        .is_some_and(|last| now.saturating_sub(*last) < CHAR_LIST_CHECK_INTERVAL_MS)
    {
        return;
    }
    let _ = fetch_website_characters(workspace, server, creds, true).await;
}

pub async fn list_characters(app: &AppHandle) -> WebsiteCharactersView {
    let _op = op_lock().lock().await;
    let workspace = app.state::<Workspace>();
    let server = match require_enabled_server(&workspace) {
        Ok((_, server)) => server,
        Err(msg) => {
            return WebsiteCharactersView {
                status: "disabled".to_owned(),
                message: Some(msg),
                characters: Vec::new(),
            };
        }
    };
    let mut disk = load_state(&workspace);
    disk.reset_for_server(&server);
    let (Some(install_id), Some(token)) = (disk.install_id.clone(), disk.token.clone()) else {
        return WebsiteCharactersView {
            status: "unregistered".to_owned(),
            message: Some("Connect or sync once to review characters on the website.".to_owned()),
            characters: Vec::new(),
        };
    };
    let view = match fetch_website_characters(&workspace, &server, (&install_id, &token), true)
        .await
    {
        FetchCharsOutcome::Ok(characters) => WebsiteCharactersView {
            status: "ok".to_owned(),
            message: None,
            characters,
        },
        FetchCharsOutcome::Unsupported => WebsiteCharactersView {
            status: "unsupported".to_owned(),
            message: Some(
                "This website does not support reviewing or deleting characters yet.".to_owned(),
            ),
            characters: Vec::new(),
        },
        FetchCharsOutcome::Unauthorized => {
            let (msg, _) = handle_api_error(&workspace, &server, &mut disk, ApiError::Unauthorized);
            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            runtime.connected = false;
            runtime.auth_paused = true;
            runtime.last_error = Some(msg.clone());
            WebsiteCharactersView {
                status: "unauthorized".to_owned(),
                message: Some(msg),
                characters: Vec::new(),
            }
        }
        FetchCharsOutcome::Offline(msg) => WebsiteCharactersView {
            status: "offline".to_owned(),
            message: Some(msg),
            characters: Vec::new(),
        },
    };
    emit_status(app);
    view
}

pub async fn delete_character(
    app: &AppHandle,
    slug: String,
    name: String,
) -> WebsiteCharactersView {
    let _op = op_lock().lock().await;
    let trimmed_slug = slug.trim();
    if !is_valid_slug(trimmed_slug) {
        return WebsiteCharactersView {
            status: "offline".to_owned(),
            message: Some("Invalid character slug from server.".to_owned()),
            characters: Vec::new(),
        };
    }
    let workspace = app.state::<Workspace>();
    let server = match require_enabled_server(&workspace) {
        Ok((_, server)) => server,
        Err(msg) => {
            return WebsiteCharactersView {
                status: "disabled".to_owned(),
                message: Some(msg),
                characters: Vec::new(),
            };
        }
    };
    let mut disk = load_state(&workspace);
    disk.reset_for_server(&server);
    let (Some(install_id), Some(token)) = (disk.install_id.clone(), disk.token.clone()) else {
        return WebsiteCharactersView {
            status: "unregistered".to_owned(),
            message: Some("Connect or sync once to review characters on the website.".to_owned()),
            characters: Vec::new(),
        };
    };
    let Some(client) = client_for(&server) else {
        return WebsiteCharactersView {
            status: "offline".to_owned(),
            message: Some("Could not initialize HTTP client.".to_owned()),
            characters: Vec::new(),
        };
    };
    let url = format!("{server}/api/v1/installs/me/characters/{trimmed_slug}");
    let response = match client
        .delete(&url)
        .timeout(REQUEST_TIMEOUT)
        .header("x-install-id", &install_id)
        .bearer_auth(&token)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return WebsiteCharactersView {
                status: "offline".to_owned(),
                message: Some(format!("Could not reach sync server: {err}")),
                characters: Vec::new(),
            };
        }
    };
    let status = response.status();
    if status.is_redirection() {
        return WebsiteCharactersView {
            status: "offline".to_owned(),
            message: Some("Refused redirect from sync server.".to_owned()),
            characters: Vec::new(),
        };
    }
    let code = status.as_u16();
    let mut note_message = None;
    if code == 404 {
        let body = response.text().await.unwrap_or_default();
        if parse_error_code(&body) == "character_not_found" {
            note_message = Some(format!("{name} is already gone from the website."));
        } else {
            return WebsiteCharactersView {
                status: "unsupported".to_owned(),
                message: Some("This website does not support deleting characters yet.".to_owned()),
                characters: Vec::new(),
            };
        }
    } else if code == 405 || code == 501 {
        return WebsiteCharactersView {
            status: "unsupported".to_owned(),
            message: Some("This website does not support deleting characters yet.".to_owned()),
            characters: Vec::new(),
        };
    } else if code == 401 {
        let (msg, _) = handle_api_error(&workspace, &server, &mut disk, ApiError::Unauthorized);
        let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        runtime.connected = false;
        runtime.auth_paused = true;
        runtime.last_error = Some(msg.clone());
        drop(runtime);
        emit_status(app);
        return WebsiteCharactersView {
            status: "unauthorized".to_owned(),
            message: Some(msg),
            characters: Vec::new(),
        };
    } else if code == 429 {
        return WebsiteCharactersView {
            status: "offline".to_owned(),
            message: Some("Sync server rate limit reached. Try again shortly.".to_owned()),
            characters: Vec::new(),
        };
    } else if !(200..300).contains(&code) {
        return WebsiteCharactersView {
            status: "offline".to_owned(),
            message: Some(format!("Sync server returned HTTP {code}.")),
            characters: Vec::new(),
        };
    }
    let mut st = load_website_chars_state(&workspace);
    if let Some(kept) = st.kept_by_server.get_mut(&server) {
        kept.remove(&name.trim().to_ascii_lowercase());
    }
    if let Some(list) = st.characters_by_server.get_mut(&server) {
        list.retain(|item| item.slug != trimmed_slug);
    }
    save_website_chars_state(&workspace, &st);
    let view = match fetch_website_characters(&workspace, &server, (&install_id, &token), true)
        .await
    {
        FetchCharsOutcome::Ok(characters) => WebsiteCharactersView {
            status: "ok".to_owned(),
            message: note_message,
            characters,
        },
        FetchCharsOutcome::Unsupported => WebsiteCharactersView {
            status: "unsupported".to_owned(),
            message: Some(
                "This website does not support reviewing or deleting characters yet.".to_owned(),
            ),
            characters: Vec::new(),
        },
        FetchCharsOutcome::Unauthorized => {
            let (msg, _) = handle_api_error(&workspace, &server, &mut disk, ApiError::Unauthorized);
            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            runtime.connected = false;
            runtime.auth_paused = true;
            runtime.last_error = Some(msg.clone());
            WebsiteCharactersView {
                status: "unauthorized".to_owned(),
                message: Some(msg),
                characters: Vec::new(),
            }
        }
        FetchCharsOutcome::Offline(msg) => WebsiteCharactersView {
            status: "offline".to_owned(),
            message: Some(msg),
            characters: Vec::new(),
        },
    };
    emit_status(app);
    view
}

pub fn keep_character(app: &AppHandle, name: String) -> WebsiteCharactersView {
    let workspace = app.state::<Workspace>();
    let cfg = workspace
        .load_settings()
        .map(|settings| settings.upload)
        .unwrap_or_default();
    let server = validate_server(&cfg.server).unwrap_or_else(|_| normalized_server(&cfg.server));
    let mut st = load_website_chars_state(&workspace);
    let lower = name.trim().to_ascii_lowercase();
    if !lower.is_empty() {
        st.kept_by_server
            .entry(server.clone())
            .or_default()
            .insert(lower);
        save_website_chars_state(&workspace, &st);
    }
    let characters = cached_characters(&workspace, &server).0;
    emit_status(app);
    WebsiteCharactersView {
        status: "ok".to_owned(),
        message: None,
        characters,
    }
}

async fn sync_internal(app: &AppHandle, force: bool) -> Result<(), String> {
    let _op = op_lock().lock().await;
    let workspace = app.state::<Workspace>();
    let (cfg, server) = match require_enabled_server(&workspace) {
        Ok(ok) => ok,
        Err(err) => {
            if force {
                record_error(app, &err, true);
            }
            return Err(err);
        }
    };
    let saved = load_state(&workspace);
    if saved.server == server && saved.auth_rejected {
        if !force {
            return Ok(());
        }
        check_connection_locked(app).await?;
    }
    if !force {
        let wait_ms = {
            let runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            if runtime.auth_paused {
                return Ok(());
            }
            runtime.next_auto_sync_ms - now_ms()
        };
        if wait_ms > 0 {
            schedule_delayed_trigger(app, wait_ms);
            return Ok(());
        }
    } else {
        let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        runtime.auth_paused = false;
        runtime.fail_streak = 0;
        runtime.next_auto_sync_ms = 0;
    }

    let groups = enabled_group_keys(&cfg.groups);
    if groups.is_empty() {
        let err = "Enable at least one sync group before uploading.".to_owned();
        if force {
            record_error(app, &err, false);
        }
        return Err(err);
    }
    let snapshot = match state::snapshot(app) {
        Ok(snap) => snap,
        Err(err) => {
            if force {
                record_error(app, &err, false);
            }
            return Err(err);
        }
    };
    if snapshot.run.character_confidence != CharacterConfidence::Confirmed {
        if force {
            let msg = match snapshot.run.character_confidence {
                CharacterConfidence::Assumed if snapshot.run.game_closed => {
                    "Confirm your character when the game is running to resume sync."
                }
                CharacterConfidence::Assumed => "Confirm this character before syncing.",
                CharacterConfidence::None => "No confirmed character to sync yet.",
                CharacterConfidence::Confirmed => unreachable!(),
            };
            return Err(msg.to_owned());
        }
        return Ok(());
    }
    let pob_calc = pob_engine::current_calc_summary(app);
    let payload = build_payload_with_pob(&snapshot, &cfg.groups, pob_calc.as_ref());
    let body = match serde_json::to_string(&payload) {
        Ok(json) => json,
        Err(err) => {
            let msg = format!("Encoding sync payload failed: {err}");
            if force {
                record_error(app, &msg, false);
            }
            return Err(msg);
        }
    };
    let running = timers_running(&workspace, &snapshot);
    let hash = payload_stable_hash(&payload);

    let (mut disk, install_id, token) = match ensure_registered(&workspace, &server, false).await {
        Ok(ok) => ok,
        Err(err) => {
            let wait = {
                let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
                runtime.connected = false;
                runtime.fail_streak = runtime.fail_streak.saturating_add(1);
                let wait = backoff_ms(runtime.fail_streak);
                runtime.next_auto_sync_ms = now_ms() + wait;
                runtime.last_error = Some(err.clone());
                wait
            };
            if !force {
                schedule_delayed_trigger(app, wait);
            }
            return Err(err);
        }
    };
    let unchanged = disk.last_payload_hash.as_deref() == Some(hash.as_str());
    let timers_just_stopped = !running && disk.last_timers_running;
    let heartbeat_elapsed = disk
        .last_sync_ms
        .map_or(HEARTBEAT_SYNC_INTERVAL_MS, |last| {
            now_ms().saturating_sub(last)
        });
    let heartbeat_due = running && heartbeat_elapsed >= HEARTBEAT_SYNC_INTERVAL_MS;
    if !force && unchanged && !heartbeat_due && !timers_just_stopped {
        if running {
            let wait_ms = HEARTBEAT_SYNC_INTERVAL_MS.saturating_sub(heartbeat_elapsed);
            if wait_ms > 0 {
                schedule_heartbeat(app, wait_ms);
            }
        }
        return Ok(());
    }

    let bytes = body.len();
    let url = format!("{server}/api/v1/upload/sync");
    match request_json::<SyncReply>(
        reqwest::Method::POST,
        &url,
        Some((&install_id, &token)),
        Some(body),
    )
    .await
    {
        Ok(reply) => {
            let ts = now_ms();
            disk.last_payload_hash = Some(hash);
            disk.last_timers_running = running;
            disk.last_sync_ms = Some(ts);
            disk.total_uploads = disk.total_uploads.saturating_add(1);
            if let Some(linked) = reply.linked {
                disk.linked = linked;
            }
            if reply.account_name.is_some() {
                disk.account_name = reply.account_name;
            }
            disk.push_log(UploadLogEntry {
                at_ms: ts,
                ok: true,
                groups: groups.clone(),
                bytes,
                message: format!("Synced {}", groups.join(", ")),
            });
            save_state_if_current(&workspace, &server, &disk);

            let mut refused_note = None;
            if !reply.refused.is_empty()
                && let Ok(turned_off) = workspace.disable_upload_groups(&reply.refused)
                && !turned_off.is_empty()
            {
                refused_note = Some(format!(
                    "Server disabled {}. Switched off locally.",
                    turned_off.join(", ")
                ));
                if let Ok(next_snap) = state::snapshot(app) {
                    let _ = app.emit("wayofexile:state", &next_snap);
                }
            }

            {
                let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
                runtime.connected = true;
                runtime.auth_paused = false;
                runtime.fail_streak = 0;
                runtime.next_auto_sync_ms = ts + MIN_AUTO_SYNC_INTERVAL_MS;
                runtime.last_error = None;
                if refused_note.is_some() {
                    runtime.note = refused_note;
                }
            }
            if running {
                schedule_heartbeat(app, HEARTBEAT_SYNC_INTERVAL_MS);
            }
            maybe_refresh_website_characters(&workspace, &server, (&install_id, &token)).await;
            Ok(())
        }
        Err(err) => {
            let (msg, auth_failed) = handle_api_error(&workspace, &server, &mut disk, err);
            let ts = now_ms();
            disk.push_log(UploadLogEntry {
                at_ms: ts,
                ok: false,
                groups,
                bytes,
                message: msg.clone(),
            });
            save_state_if_current(&workspace, &server, &disk);
            let retry_wait = {
                let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
                runtime.connected = false;
                runtime.last_error = Some(msg.clone());
                if auth_failed {
                    runtime.auth_paused = true;
                    0
                } else {
                    runtime.fail_streak = runtime.fail_streak.saturating_add(1);
                    let wait = backoff_ms(runtime.fail_streak);
                    runtime.next_auto_sync_ms = ts + wait;
                    wait
                }
            };
            if !force && retry_wait > 0 {
                schedule_delayed_trigger(app, retry_wait);
            }
            Err(msg)
        }
    }
}

pub async fn sync_now(app: &AppHandle) -> Result<UploadStatusView, String> {
    let active = ActiveOpGuard::enter();
    emit_status(app);
    let outcome = sync_internal(app, true).await;
    drop(active);
    let view = emit_status(app);
    outcome.map(|_| view)
}

pub async fn request_link_code(app: &AppHandle) -> Result<UploadStatusView, String> {
    let active = ActiveOpGuard::enter();
    emit_status(app);
    let outcome = request_link_code_inner(app).await;
    drop(active);
    let view = emit_status(app);
    outcome.map(|_| view)
}

async fn request_link_code_inner(app: &AppHandle) -> Result<(), String> {
    let _op = op_lock().lock().await;
    let workspace = app.state::<Workspace>();
    let (_, server) = match require_enabled_server(&workspace) {
        Ok(ok) => ok,
        Err(err) => {
            record_error(app, &err, true);
            return Err(err);
        }
    };
    {
        let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        runtime.auth_paused = false;
    }
    let (mut disk, install_id, token) = match ensure_registered(&workspace, &server, false).await {
        Ok(ok) => ok,
        Err(err) => {
            record_error(app, &err, true);
            return Err(err);
        }
    };
    let url = format!("{server}/api/v1/installs/link-code");
    match request_json::<LinkCodeReply>(
        reqwest::Method::POST,
        &url,
        Some((&install_id, &token)),
        Some("{}".to_owned()),
    )
    .await
    {
        Ok(reply) => {
            let code = reply.code.trim().to_owned();
            if code.is_empty() {
                let err = "Sync server returned an empty link code.".to_owned();
                record_error(app, &err, false);
                return Err(err);
            }
            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            runtime.connected = true;
            runtime.link_code = Some(code);
            runtime.last_error = None;
            Ok(())
        }
        Err(err) => {
            let (msg, auth_failed) = handle_api_error(&workspace, &server, &mut disk, err);
            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            if auth_failed {
                runtime.connected = false;
                runtime.auth_paused = true;
            }
            runtime.last_error = Some(msg.clone());
            Err(msg)
        }
    }
}

pub async fn delete_all(app: &AppHandle, server: &str) -> Result<UploadStatusView, String> {
    let active = ActiveOpGuard::enter();
    emit_status(app);
    let outcome = delete_install(app, server).await;
    drop(active);
    let view = emit_status(app);
    outcome.map(|_| view)
}

async fn delete_install(app: &AppHandle, server: &str) -> Result<(), String> {
    let _op = op_lock().lock().await;
    let workspace = app.state::<Workspace>();
    let mut cfg = workspace.load_settings().map_err(state::text)?.upload;
    let mut disk = load_state(&workspace);
    if validate_server(&cfg.server).map_err(state::text)? != server || disk.server != server {
        return Err(
            "The server changed. Nothing was deleted. Check the address and try again.".to_owned(),
        );
    }
    let (Some(id), Some(token)) = (&disk.install_id, &disk.token) else {
        return Err("No saved connection for this website. Nothing was deleted.".to_owned());
    };
    cfg.enabled = false;
    workspace
        .update_settings(wayofexile_core::model::SettingsPatch {
            upload: Some(cfg),
            ..Default::default()
        })
        .map_err(|err| format!("Could not turn off uploads. Nothing was deleted. {err}"))?;
    on_settings_changed(app, false);
    state::publish(app)?;
    let url = format!("{server}/api/v1/installs/me");
    let missing = match delete_request(&url, (id, token)).await {
        Ok(reqwest::StatusCode::NO_CONTENT) => false,
        Ok(reqwest::StatusCode::UNAUTHORIZED) => {
            if !matches!(installation(server, id, token).await, Err(ApiError::Unauthorized)) {
                disk.auth_rejected = true;
                save_state_if_current(&workspace, server, &disk);
                return Err("Uploads are off. The website rejected deletion but did not confirm that this installation is gone. Your data may still be there. Try again.".to_owned());
            }
            true
        }
        Ok(status) if matches!(status.as_u16(), 404 | 405 | 501) => {
            return Err("Uploads are off. This website cannot delete everything from the app yet. Nothing was deleted.".to_owned());
        }
        Ok(status) => {
            return Err(format!(
                "Uploads are off. The website did not confirm deletion (HTTP {}). Your characters and other data may still be there.",
                status.as_u16()
            ));
        }
        Err(DeleteError::Timeout) => return Err("Uploads are off. The website did not answer. It may already have deleted the data.".to_owned()),
        Err(DeleteError::Unavailable) => return Err("Uploads are off. Could not reach the website. Your characters and other data may still be on the website.".to_owned()),
    };
    disk.clear_credentials();
    let mut cache = load_website_chars_state(&workspace);
    cache.characters_by_server.remove(server);
    cache.last_checked_by_server.remove(server);
    cache.kept_by_server.remove(server);
    let cleared = store::write_json(&workspace.paths().upload_state(), &disk);
    let cached = store::write_json(&website_chars_path(&workspace), &cache);
    let guilds = workspace.replace_remote_guilds(Vec::new());
    let note = if cleared.is_err() || cached.is_err() || guilds.is_err() {
        Some("Uploads are off. Some website data could not be cleared on this computer.".to_owned())
    } else if missing {
        Some("The website no longer knows this installation. Uploads are off.".to_owned())
    } else {
        None
    };
    RUNTIME.lock().unwrap_or_else(PoisonError::into_inner).note = note;
    state::publish(app)?;
    Ok(())
}

pub async fn unlink(app: &AppHandle) -> Result<UploadStatusView, String> {
    let active = ActiveOpGuard::enter();
    emit_status(app);
    let outcome = unlink_inner(app).await;
    drop(active);
    let view = emit_status(app);
    outcome.map(|_| view)
}

async fn unlink_inner(app: &AppHandle) -> Result<(), String> {
    let _op = op_lock().lock().await;
    let workspace = app.state::<Workspace>();
    let (_, server) = match require_enabled_server(&workspace) {
        Ok(ok) => ok,
        Err(err) => {
            record_error(app, &err, false);
            return Err(err);
        }
    };
    let mut disk = load_state(&workspace);
    disk.reset_for_server(&server);
    if let (Some(install_id), Some(token)) = (disk.install_id.clone(), disk.token.clone()) {
        let url = format!("{server}/api/v1/installs/me/link");
        if let Err(err) = delete_request(&url, (&install_id, &token))
            .await
            .map_err(|_| {
                ApiError::Message(
                    "Could not reach the website. Check your connection and try again.".to_owned(),
                )
            })
            .and_then(check_status)
        {
            let (msg, auth_failed) = handle_api_error(&workspace, &server, &mut disk, err);
            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            if auth_failed {
                runtime.connected = false;
                runtime.auth_paused = true;
            }
            runtime.last_error = Some(msg.clone());
            return Err(msg);
        }
    }
    disk.linked = false;
    disk.account_name = None;
    save_state_if_current(&workspace, &server, &disk);
    let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
    runtime.link_code = None;
    runtime.last_error = None;
    Ok(())
}
