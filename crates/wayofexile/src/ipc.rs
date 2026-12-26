use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use wayofexile_core::model::{DiscoveredPaths, OverlayConfig, SettingsPatch, UpdaterStatus};
use wayofexile_core::upload::{UploadStatusView, validate_server};
use wayofexile_core::{GameData, Workspace, client_log_path};

use crate::{CliResult, emit, open_workspace, parse_flags};

const LOG_POLL: Duration = Duration::from_millis(100);
const DESKTOP_ONLY: &str = "is available in the desktop app only";

struct Host {
    ws: Workspace,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Plain,
    Snapshot,
    Desktop,
}

fn text(err: impl std::fmt::Display) -> String {
    err.to_string()
}

fn send(value: &Value) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn emit_event(name: &str, payload: &Value) {
    send(&json!({ "event": name, "payload": payload }));
}

macro_rules! arg {
    ($args:expr, $key:literal, $ty:ty) => {
        serde_json::from_value::<$ty>($args.get($key).cloned().unwrap_or(Value::Null))
            .map_err(|err| format!("argument {} is missing or invalid: {err}", $key))?
    };
}

macro_rules! val {
    ($value:expr) => {
        serde_json::to_value($value).map_err(text)
    };
}

fn done<T>(outcome: wayofexile_core::Result<T>) -> Result<Value, String> {
    outcome.map(|_| Value::Null).map_err(text)
}

fn publish(host: &Host) -> Result<Value, String> {
    let snapshot = host.ws.load_snapshot().map_err(text)?;
    let value = val!(snapshot)?;
    emit_event("wayofexile:state", &value);
    Ok(value)
}

fn apply_overlay(host: &Host, config: OverlayConfig) -> Result<Value, String> {
    let value = val!(config)?;
    emit_event("wayofexile:overlay", &value);
    publish(host)?;
    Ok(value)
}

fn desktop_only(what: &str) -> Result<Value, String> {
    Err(format!("{what} {DESKTOP_ONLY}."))
}

fn updater_status(host: &Host) -> UpdaterStatus {
    let settings = host.ws.load_settings().ok();
    UpdaterStatus::baseline(settings.as_ref().and_then(|found| found.track.as_deref()))
}

fn upload_view(host: &Host) -> UploadStatusView {
    let config = host
        .ws
        .load_settings()
        .map(|settings| settings.upload)
        .unwrap_or_default();
    let server = config.server.trim().to_owned();
    UploadStatusView {
        enabled: config.enabled,
        server_error: validate_server(&server).err().map(text),
        server,
        registered: false,
        auth_rejected: false,
        connected: false,
        linked: false,
        account_name: None,
        link_code: None,
        busy: false,
        last_sync_ms: None,
        total_uploads: 0,
        last_error: None,
        party_warning: None,
        note: Some(format!("Website sync {DESKTOP_ONLY}.")),
        log: Vec::new(),
    }
}

fn checked_settings(mut patch: SettingsPatch) -> Result<SettingsPatch, String> {
    if let Some(cfg) = patch.upload.as_mut() {
        if cfg.enabled {
            cfg.server = validate_server(&cfg.server).map_err(text)?;
        } else if !cfg.server.trim().is_empty()
            && let Ok(canonical) = validate_server(&cfg.server)
        {
            cfg.server = canonical;
        }
    }
    Ok(patch)
}

macro_rules! commands {
    ($($kind:ident $name:literal ($host:ident, $args:ident) $body:block)*) => {
        const COMMANDS: &[(Kind, &str)] = &[$((Kind::$kind, $name)),*];

        fn dispatch(host: &Host, cmd: &str, args: &Value) -> Option<Result<Value, String>> {
            match cmd {
                $($name => {
                    fn body($host: &Host, $args: &Value) -> Result<Value, String> $body
                    Some(finish(host, Kind::$kind, body(host, args)))
                })*
                _ => None,
            }
        }
    };
}

fn finish(host: &Host, kind: Kind, outcome: Result<Value, String>) -> Result<Value, String> {
    match kind {
        Kind::Snapshot => outcome.and_then(|_| publish(host)),
        Kind::Plain | Kind::Desktop => outcome,
    }
}

commands! {
    Plain "get_game_data" (_host, _args) { val!(GameData::get().view()) }
    Plain "app_state" (host, _args) {
        let snapshot = host.ws.load_snapshot().map_err(text)?;
        val!(snapshot)
    }
    Plain "snapshot_history" (host, args) {
        val!(host.ws.snapshot_history(arg!(args, "character", Option<String>).as_deref()).map_err(text)?)
    }
    Plain "snapshot_history_changes" (host, args) {
        let ids = arg!(args, "ids", Vec<String>);
        val!(host.ws.snapshot_history_changes(arg!(args, "character", Option<String>).as_deref(), &ids).map_err(text)?)
    }
    Plain "read_local_art" (host, args) {
        let key = arg!(args, "key", String);
        val!(host.ws.read_local_art(&key).ok().flatten())
    }
    Plain "export_vetting_report" (host, _args) {
        let path = host.ws.export_vetting_report().map_err(text)?;
        val!(path.to_string_lossy())
    }
    Plain "inspect_loot_filters" (host, _args) {
        val!(host.ws.inspect_loot_filters(true).map_err(text)?)
    }
    Plain "write_level_loot_filter" (host, args) {
        let include_base = arg!(args, "includeActiveBase", bool);
        let (path, _) = host.ws.write_level_loot_filter(include_base).map_err(text)?;
        let snapshot = publish(host)?;
        Ok(json!({ "writtenPath": path.to_string_lossy(), "snapshot": snapshot }))
    }
    Plain "import_build" (host, args) {
        let source = arg!(args, "source", String);
        let name = arg!(args, "name", Option<String>);
        let profile = arg!(args, "profileIndex", Option<usize>);
        if source.trim_start().to_ascii_lowercase().starts_with("http") {
            return desktop_only("Importing a build from a link");
        }
        let build = host
            .ws
            .import_inline(&source, name.as_deref(), profile.map(|index| index.to_string()).as_deref())
            .map_err(text)?;
        let snapshot = publish(host)?;
        Ok(json!({ "status": "imported", "build": build, "snapshot": snapshot }))
    }
    Plain "import_build_file" (host, args) {
        let file_name = arg!(args, "fileName", String);
        let bytes = arg!(args, "bytes", Vec<u8>);
        let (builds, selected) = host.ws.import_file_bytes(&file_name, &bytes).map_err(text)?;
        let snapshot = publish(host)?;
        Ok(json!({ "builds": builds, "selected": selected, "snapshot": snapshot }))
    }
    Plain "grade_item_text" (host, args) {
        let raw = arg!(args, "raw", String);
        let grade = host.ws.grade_item_text(&raw).map_err(text)?;
        if let Some(found) = &grade {
            emit_event("wayofexile:item-graded", &val!(found)?);
            publish(host)?;
        }
        val!(grade)
    }
    Plain "set_overlay_config" (host, args) {
        let config = arg!(args, "config", OverlayConfig);
        let base = arg!(args, "base", Option<OverlayConfig>);
        apply_overlay(host, host.ws.set_overlay_config(config, base.as_ref()).map_err(text)?)
    }
    Plain "set_overlay_visible" (host, args) {
        let visible = arg!(args, "visible", bool);
        apply_overlay(host, host.ws.set_overlay_visible(visible).map_err(text)?)
    }
    Plain "set_overlay_edit_mode" (host, args) {
        let edit_mode = arg!(args, "editMode", bool);
        apply_overlay(host, host.ws.set_overlay_edit_mode(edit_mode).map_err(text)?)
    }
    Plain "update_set_track" (host, args) {
        let track = arg!(args, "track", String);
        if track != "release" && track != "beta" {
            return Err("Update track must be release or beta.".to_owned());
        }
        let patch = SettingsPatch { track: Some(Some(track)), ..SettingsPatch::default() };
        host.ws.update_settings(patch).map_err(text)?;
        publish(host)?;
        val!(updater_status(host))
    }
    Snapshot "set_settings" (host, args) {
        let patch = checked_settings(arg!(args, "patch", SettingsPatch))?;
        done(host.ws.update_settings(patch))
    }
    Snapshot "ingest_now" (host, _args) { done(host.ws.ingest_now()) }
    Snapshot "select_build" (host, args) {
        done(host.ws.select_build(&arg!(args, "buildId", String)))
    }
    Snapshot "delete_imported_build" (host, args) {
        done(host.ws.delete_imported_build(&arg!(args, "buildId", String)))
    }
    Snapshot "set_build_vendor_regex" (host, args) {
        done(host.ws.set_build_vendor_regex(&arg!(args, "buildId", String), arg!(args, "pattern", Option<String>)))
    }
    Snapshot "set_build_loot_filter" (host, args) {
        done(host.ws.set_build_loot_filter(&arg!(args, "buildId", String), arg!(args, "url", Option<String>)))
    }
    Snapshot "tick_step" (host, args) {
        done(host.ws.tick_step(&arg!(args, "stepId", String), arg!(args, "on", bool)))
    }
    Snapshot "tick_all_due" (host, _args) { done(host.ws.tick_all_due()) }
    Snapshot "toggle_campaign_bonus" (host, args) {
        done(host.ws.toggle_campaign_bonus(&arg!(args, "stopId", String), arg!(args, "claimed", bool)))
    }
    Snapshot "tag_death" (host, args) {
        done(host.ws.tag_death_at(
            arg!(args, "tsMs", i64),
            arg!(args, "occurrence", Option<u32>).unwrap_or(0),
            arg!(args, "cause", Option<String>).as_deref(),
        ))
    }
    Snapshot "set_atlas" (host, args) {
        done(host.ws.set_atlas(&arg!(args, "treeId", String), arg!(args, "delta", i32)))
    }
    Snapshot "set_experience" (host, args) {
        done(host.ws.set_experience(&arg!(args, "character", String), arg!(args, "level", u8), arg!(args, "percent", Option<f64>)))
    }
    Snapshot "set_manual_level" (host, args) {
        done(host.ws.set_manual_level(arg!(args, "level", Option<u8>)))
    }
    Snapshot "set_pinned_character" (host, args) {
        done(host.ws.set_pinned_character(arg!(args, "name", Option<String>)))
    }
    Snapshot "select_character" (host, args) {
        done(host.ws.select_character(&arg!(args, "name", String)))
    }
    Snapshot "clear_active_character" (host, _args) { done(host.ws.clear_active_character()) }
    Snapshot "remove_character" (host, args) {
        done(host.ws.remove_character(&arg!(args, "name", String)))
    }
    Snapshot "reset_progress" (host, _args) { done(host.ws.reset_progress()) }
    Snapshot "toggle_passive_node" (host, args) {
        done(host.ws.toggle_passive_node(arg!(args, "graphId", u32), arg!(args, "allocated", bool)))
    }
    Snapshot "clear_manual_passives" (host, _args) { done(host.ws.clear_manual_passives()) }
    Snapshot "unlink_poeninja_character" (host, _args) { done(host.ws.unlink_poeninja_character()) }
    Snapshot "set_page_link" (host, args) {
        done(host.ws.set_page_link(arg!(args, "url", Option<String>).as_deref()))
    }
    Snapshot "accept_snapshot_offer" (host, _args) { done(host.ws.accept_snapshot_offer()) }
    Snapshot "upsert_friend" (host, args) {
        done(host.ws.upsert_friend(
            &arg!(args, "name", String),
            arg!(args, "note", Option<String>),
            arg!(args, "webSlug", Option<String>),
            arg!(args, "sourceUrl", Option<String>),
            arg!(args, "guildTag", Option<String>),
        ))
    }
    Snapshot "remove_friend" (host, args) {
        done(host.ws.remove_friend(&arg!(args, "id", String)))
    }
    Snapshot "add_local_guild_member" (host, args) {
        done(host.ws.add_local_guild_member(
            &arg!(args, "slug", String),
            &arg!(args, "charName", String),
            arg!(args, "role", Option<String>),
        ))
    }
    Snapshot "remove_guild_member" (host, args) {
        let slug = arg!(args, "slug", String);
        let is_remote = host
            .ws
            .load_progress()
            .map_err(text)?
            .guilds
            .iter()
            .find(|entry| entry.slug.eq_ignore_ascii_case(slug.trim()))
            .is_some_and(|entry| entry.remote);
        if is_remote {
            return desktop_only("Removing a synced guild member");
        }
        let char_name = arg!(args, "charName", Option<String>)
            .ok_or_else(|| "argument charName is missing or invalid".to_owned())?;
        done(host.ws.remove_local_guild_member(&slug, &char_name))
    }
    Desktop "discover_paths" (_host, _args) { val!(DiscoveredPaths::default()) }
    Desktop "grade_clipboard" (_host, _args) { Ok(Value::Null) }
    Desktop "copy_text" (_host, _args) { Ok(Value::Null) }
    Desktop "dismiss_death_card" (_host, _args) { Ok(Value::Null) }
    Desktop "set_overlay_cursor_capture" (_host, _args) { Ok(Value::Null) }
    Desktop "update_info" (host, _args) { val!(updater_status(host)) }
    Desktop "update_check" (host, _args) { val!(updater_status(host)) }
    Desktop "update_install" (_host, _args) { desktop_only("Installing updates") }
    Desktop "upload_status" (host, _args) { val!(upload_view(host)) }
    Desktop "upload_check" (_host, _args) { desktop_only("Website sync") }
    Desktop "upload_sync_now" (_host, _args) { desktop_only("Website sync") }
    Desktop "upload_link_code" (_host, _args) { desktop_only("Website sync") }
    Desktop "upload_delete_all" (_host, _args) { desktop_only("Website sync") }
    Desktop "upload_unlink" (_host, _args) { desktop_only("Website sync") }
    Desktop "upload_list_characters" (_host, _args) { desktop_only("Website sync") }
    Desktop "upload_delete_character" (_host, _args) { desktop_only("Website sync") }
    Desktop "upload_keep_character" (_host, _args) { desktop_only("Website sync") }
    Desktop "link_poeninja_character" (_host, _args) { desktop_only("Linking a poe.ninja character") }
    Desktop "refresh_poeninja_character" (_host, _args) { desktop_only("Refreshing a poe.ninja character") }
    Desktop "pob_advice" (_host, _args) { desktop_only("PoB2 advisor") }
    Desktop "pob_status" (_host, _args) { desktop_only("PoB2 calculation engine") }
    Desktop "pob_calc" (_host, _args) { desktop_only("PoB2 calculation engine") }
    Desktop "pob_compare_item" (_host, _args) { desktop_only("PoB2 item comparison") }
    Desktop "install_pob_runtime" (_host, _args) { desktop_only("Installing PoB2 runtime") }
    Desktop "refresh_friend" (_host, _args) { desktop_only("Refreshing a friend profile") }
    Desktop "open_character_page" (_host, _args) { desktop_only("Opening a web page") }
    Desktop "open_friend_page" (_host, _args) { desktop_only("Opening a web page") }
    Desktop "open_history_page" (_host, _args) { desktop_only("Opening a web page") }
    Desktop "import_friend_source" (_host, _args) { desktop_only("Importing a friend build") }
    Desktop "sync_guilds" (_host, _args) { desktop_only("Syncing guilds") }
    Desktop "create_guild" (_host, _args) { desktop_only("Creating a guild") }
    Desktop "join_guild" (_host, _args) { desktop_only("Joining a guild") }
    Desktop "rotate_guild_invite" (_host, _args) { desktop_only("Rotating a guild invite code") }
    Desktop "leave_guild" (_host, _args) { desktop_only("Leaving a guild") }
    Desktop "fetch_guild_roster" (_host, _args) { desktop_only("Fetching a guild roster") }
    Desktop "runtime_stats" (_host, _args) { desktop_only("Process statistics") }
}

fn names(wanted: fn(Kind) -> bool) -> Vec<&'static str> {
    COMMANDS
        .iter()
        .filter(|(kind, _)| wanted(*kind))
        .map(|(_, name)| *name)
        .collect()
}

fn list() -> CliResult {
    let handled = names(|kind| kind != Kind::Desktop);
    let desktop_only = names(|kind| kind == Kind::Desktop);
    emit(&json!({ "handled": handled, "desktopOnly": desktop_only }).to_string())
}

fn failure(id: Value, error: &str) -> Value {
    json!({ "id": id, "ok": false, "error": error })
}

fn respond(host: &Host, line: &str) -> Value {
    let request: Value = match serde_json::from_str(line) {
        Ok(request) => request,
        Err(err) => return failure(Value::Null, &format!("request is not JSON: {err}")),
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let Some(cmd) = request.get("cmd").and_then(Value::as_str) else {
        return failure(id, "request has no cmd");
    };
    let args = request.get("args").cloned().unwrap_or(Value::Null);
    match dispatch(host, cmd, &args) {
        Some(Ok(value)) => json!({ "id": id, "ok": true, "value": value }),
        Some(Err(error)) => failure(id, &error),
        None => failure(id, &format!("unknown command {cmd}")),
    }
}

fn watch_once(host: &Host, mark: &mut Option<(PathBuf, u64)>) {
    let Ok(settings) = host.ws.load_settings() else {
        return;
    };
    if !settings.watch {
        return;
    }
    let Some(path) = client_log_path(&settings) else {
        return;
    };
    let Ok(meta) = fs::metadata(&path) else {
        return;
    };
    let len = meta.len();
    if mark
        .as_ref()
        .is_some_and(|(known, known_len)| *known == path && *known_len == len)
    {
        return;
    }
    let Ok(report) = host.ws.ingest_now() else {
        return;
    };
    *mark = Some((path, len));
    if report.reset || report.lines_read > 0 {
        let _ = publish(host);
    }
}

fn spawn_watcher(host: Arc<Host>) {
    thread::spawn(move || {
        let mut mark = None;
        loop {
            watch_once(&host, &mut mark);
            thread::sleep(LOG_POLL);
        }
    });
}

pub fn run(args: &[String]) -> CliResult {
    if matches!(args, [only] if only == "--list") {
        return list();
    }
    let flags = parse_flags(args, &["--out"])?;
    let host = Arc::new(Host {
        ws: open_workspace(&flags)?,
    });
    drop(host.ws.seed_snapshot_history());
    spawn_watcher(Arc::clone(&host));
    for line in io::stdin().lock().lines() {
        let line = line?;
        if !line.trim().is_empty() {
            send(&respond(&host, &line));
        }
    }
    Ok(())
}
