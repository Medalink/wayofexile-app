use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Client;
use reqwest::redirect::Policy;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};
use wayofexile_core::upload::{
    DEFAULT_SERVER, UploadLogEntry, UploadState, UploadStatusView, build_payload_with_pob,
    enabled_group_keys, normalized_server, payload_hash, validate_server,
};
use wayofexile_core::{Workspace, store};

use crate::{pob_engine, state};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MIN_AUTO_SYNC_INTERVAL_MS: i64 = 30_000;
const FAILURE_BACKOFF_MS: [i64; 4] = [30_000, 120_000, 300_000, 900_000];
const UPLOAD_EVENT: &str = "wayofexile:upload";

struct RuntimeStatus {
    connected: bool,
    auth_paused: bool,
    fail_streak: usize,
    next_auto_sync_ms: i64,
    link_code: Option<String>,
    last_error: Option<String>,
    note: Option<String>,
}

static RUNTIME: Mutex<RuntimeStatus> = Mutex::new(RuntimeStatus {
    connected: false,
    auth_paused: false,
    fail_streak: 0,
    next_auto_sync_ms: 0,
    link_code: None,
    last_error: None,
    note: None,
});
static BG_RUNNING: AtomicBool = AtomicBool::new(false);
static PENDING: AtomicBool = AtomicBool::new(false);
static TIMER_SCHEDULED: AtomicBool = AtomicBool::new(false);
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

fn client_for(url: &str) -> Option<&'static Client> {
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
    let (_, id, token) = ensure_registered(workspace, server).await?;
    Ok((id, token))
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
    let runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
    let log = disk.log.iter().rev().cloned().collect();
    UploadStatusView {
        enabled: cfg.enabled,
        server,
        server_error,
        registered: disk.install_id.is_some() && disk.token.is_some(),
        connected: cfg.enabled && runtime.connected,
        linked: cfg.enabled && disk.linked,
        account_name: cfg.enabled.then(|| disk.account_name.clone()).flatten(),
        link_code: cfg.enabled.then(|| runtime.link_code.clone()).flatten(),
        busy: ACTIVE_OPS.load(Ordering::Acquire) > 0,
        last_sync_ms: disk.last_sync_ms,
        total_uploads: disk.total_uploads,
        last_error: runtime.last_error.clone(),
        note: runtime.note.clone(),
        log,
    }
}

pub fn on_settings_changed(app: &AppHandle) {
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

pub fn trigger_if_on(app: &AppHandle) {
    let workspace = app.state::<Workspace>();
    let Ok(settings) = workspace.load_settings() else {
        return;
    };
    if !settings.upload.enabled || validate_server(&settings.upload.server).is_err() {
        return;
    }
    let wait_ms = {
        let runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        if runtime.auth_paused {
            return;
        }
        runtime.next_auto_sync_ms - now_ms()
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
    let status = response.status();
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
    read_json_body(response).await.map_err(ApiError::Message)
}

async fn request_empty(
    method: reqwest::Method,
    url: &str,
    creds: (&str, &str),
) -> Result<(), ApiError> {
    let client = client_for(url)
        .ok_or_else(|| ApiError::Message("Could not initialize HTTP client.".to_owned()))?;
    let response = client
        .request(method, url)
        .timeout(REQUEST_TIMEOUT)
        .header("x-install-id", creds.0)
        .bearer_auth(creds.1)
        .send()
        .await
        .map_err(|err| ApiError::Message(format!("Could not reach sync server: {err}")))?;
    let status = response.status();
    if status.is_redirection() {
        return Err(ApiError::Message(
            "Refused redirect from sync server.".to_owned(),
        ));
    }
    if status.as_u16() == 401 {
        return Err(ApiError::Unauthorized);
    }
    if !status.is_success() {
        return Err(ApiError::Message(format!(
            "Sync server returned HTTP {}.",
            status.as_u16()
        )));
    }
    Ok(())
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
) -> Result<(UploadState, String, String), String> {
    let mut disk = load_state(workspace);
    disk.reset_for_server(server);
    if let (Some(id), Some(token)) = (disk.install_id.clone(), disk.token.clone())
        && !id.is_empty()
        && !token.is_empty()
    {
        return Ok((disk, id, token));
    }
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
            disk.clear_credentials();
            save_state_if_current(workspace, server, disk);
            (
                "Install credentials were rejected (HTTP 401). Click Test connection or Sync now to re-register."
                    .to_owned(),
                true,
            )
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
    let (mut disk, install_id, token) = match ensure_registered(&workspace, &server).await {
        Ok(ok) => ok,
        Err(err) => {
            record_error(app, &err, true);
            return Err(err);
        }
    };
    let url = format!("{server}/api/v1/installs/me");
    match request_json::<MeReply>(
        reqwest::Method::GET,
        &url,
        Some((&install_id, &token)),
        None,
    )
    .await
    {
        Ok(me) => {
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
    let hash = payload_hash(&body);

    let (mut disk, install_id, token) = match ensure_registered(&workspace, &server).await {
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
    if !force && disk.last_payload_hash.as_deref() == Some(hash.as_str()) {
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

            let mut runtime = RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
            runtime.connected = true;
            runtime.auth_paused = false;
            runtime.fail_streak = 0;
            runtime.next_auto_sync_ms = ts + MIN_AUTO_SYNC_INTERVAL_MS;
            runtime.last_error = None;
            if refused_note.is_some() {
                runtime.note = refused_note;
            }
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
    let (mut disk, install_id, token) = match ensure_registered(&workspace, &server).await {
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
        if let Err(err) = request_empty(reqwest::Method::DELETE, &url, (&install_id, &token)).await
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
