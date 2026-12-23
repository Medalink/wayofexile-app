use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

use fleet_updater::Track;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use wayofexile_core::game_data::GameDataView;
use wayofexile_core::grader;
use wayofexile_core::model::{
    AppSnapshot, BuildSummary, DiscoveredPaths, ItemGrade, LootFilterReport, OverlayConfig,
    PobCalcOptions, PobEngineStatus, PobItemImpact, SettingsPatch, UpdaterStatus,
};
use wayofexile_core::upload::{UploadStatusView, validate_server};
use wayofexile_core::{GameData, Workspace};

use crate::build_import::{self, ImportBuildResult};
use crate::state::{apply_overlay_now, publish, snapshot, text};
use crate::{art, clipboard, hotkey, overlay, pob_engine, social, updater, upload, watch};

static GRADE_SEQ: AtomicU64 = AtomicU64::new(0);
static GRADE_COMMIT_LOCK: Mutex<()> = Mutex::new(());

pub fn next_grade_seq() -> u64 {
    GRADE_SEQ.fetch_add(1, Ordering::AcqRel) + 1
}

pub fn is_grade_seq_current(seq: u64) -> bool {
    GRADE_SEQ.load(Ordering::Acquire) == seq
}

pub fn clear_grade_and_bump_seq(app: &AppHandle) {
    let _guard = GRADE_COMMIT_LOCK
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    GRADE_SEQ.fetch_add(1, Ordering::AcqRel);
    let _ = app.state::<Workspace>().clear_last_graded_item();
}

pub fn commit_grade_if_current(
    app: &AppHandle,
    seq: u64,
    pob_gen: u64,
    grade: &ItemGrade,
) -> Result<bool, String> {
    let guard = GRADE_COMMIT_LOCK
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if GRADE_SEQ.load(Ordering::Acquire) != seq || pob_engine::current_generation(app) != pob_gen {
        return Ok(false);
    }
    app.state::<Workspace>()
        .save_last_graded_item(grade)
        .map_err(text)?;
    drop(guard);
    publish_grade(app, grade)?;
    Ok(true)
}

fn publish_after<T>(
    app: &AppHandle,
    outcome: wayofexile_core::Result<T>,
) -> Result<AppSnapshot, String> {
    outcome.map_err(text)?;
    publish(app)
}

fn finish_context_change<T>(
    app: &AppHandle,
    outcome: wayofexile_core::Result<T>,
) -> Result<AppSnapshot, String> {
    outcome.map_err(text)?;
    pob_engine::invalidate_state(app);
    let snap = publish(app)?;
    pob_engine::trigger_background_calc(app);
    Ok(snap)
}

pub fn apply_pob_enrichment(
    app: &AppHandle,
    raw: &str,
    mut grade: Option<ItemGrade>,
) -> Option<ItemGrade> {
    if !pob_engine::is_ready_for_compare(app) {
        return grade;
    }
    match pob_engine::compare_item(app, raw) {
        Ok(Some(impact)) => match grade.take() {
            Some(mut existing) => {
                existing.verdict = impact.verdict;
                existing.pob_impact = Some(impact);
                existing.pob_note = None;
                Some(existing)
            }
            None => grader::parse_item(raw).map(|item| ItemGrade {
                name: item.name,
                base: item.base,
                item_class: item.item_class,
                rarity: item.rarity,
                item_level: item.item_level,
                slot: impact.slot.clone(),
                score_pct: 0,
                verdict: impact.verdict,
                matched_mods: Vec::new(),
                pob_impact: Some(impact),
                pob_note: None,
            }),
        },
        Ok(None) => grade,
        Err(err) => {
            if !err.contains("superseded")
                && let Some(ref mut existing) = grade
            {
                existing.pob_note = Some(format!("PoB2 compare unavailable: {err}"));
            }
            grade
        }
    }
}

pub fn publish_grade(app: &AppHandle, grade: &ItemGrade) -> Result<(), String> {
    let _ = app.emit("wayofexile:item-graded", grade);
    publish(app)?;
    Ok(())
}

pub fn grade_and_publish(app: &AppHandle, raw: &str) -> Result<Option<ItemGrade>, String> {
    let seq = next_grade_seq();
    let pob_gen = pob_engine::current_generation(app);
    let workspace = app.state::<Workspace>();
    let heuristic = workspace.grade_item_only(raw).map_err(text)?;
    let grade = apply_pob_enrichment(app, raw, heuristic);
    if let Some(ref g) = grade
        && !commit_grade_if_current(app, seq, pob_gen, g)?
    {
        return Ok(None);
    }
    Ok(grade)
}

fn apply_overlay(app: &AppHandle, config: OverlayConfig) -> Result<OverlayConfig, String> {
    let config = apply_overlay_now(app, config)?;
    let _ = app.emit("wayofexile:overlay", &config);
    publish(app)?;
    Ok(config)
}

#[tauri::command(async)]
pub fn get_game_data() -> GameDataView {
    GameData::get().view()
}

#[tauri::command(async)]
pub fn app_state(app: AppHandle) -> Result<AppSnapshot, String> {
    snapshot(&app)
}

#[tauri::command(async)]
pub fn discover_paths(app: AppHandle) -> DiscoveredPaths {
    app.state::<Workspace>().discover_paths()
}

#[tauri::command(async)]
pub fn set_settings(
    app: AppHandle,
    state: State<'_, Workspace>,
    mut patch: SettingsPatch,
) -> Result<AppSnapshot, String> {
    let upload_touched = patch.upload.is_some();
    let pob_runtime_touched = patch.pob_runtime_dir.is_some();
    if let Some(cfg) = patch.upload.as_mut() {
        if cfg.enabled {
            cfg.server = validate_server(&cfg.server).map_err(text)?;
        } else if !cfg.server.trim().is_empty()
            && let Ok(canonical) = validate_server(&cfg.server)
        {
            cfg.server = canonical;
        }
    }
    let outcome = state.update_settings(patch);
    watch::wake();
    art::trigger();
    outcome.map_err(text)?;
    if pob_runtime_touched {
        pob_engine::invalidate_state(&app);
    }
    let snap = publish(&app)?;
    if upload_touched {
        upload::on_settings_changed(&app);
    }
    if pob_runtime_touched {
        pob_engine::trigger_background_calc(&app);
    }
    Ok(snap)
}

#[tauri::command(async)]
pub fn ingest_now(app: AppHandle, state: State<'_, Workspace>) -> Result<AppSnapshot, String> {
    let before_char = state.active_character_key().ok();
    let before_build = state.active_build().ok().flatten().map(|b| b.id);
    state.ingest_now().map_err(text)?;
    let after_char = state.active_character_key().ok();
    let after_build = state.active_build().ok().flatten().map(|b| b.id);
    let context_changed = before_char != after_char || before_build != after_build;
    if context_changed {
        pob_engine::invalidate_state(&app);
    }
    let snapshot = publish(&app)?;
    if context_changed {
        pob_engine::trigger_background_calc(&app);
    }
    if snapshot.active_build.is_some() || snapshot.linked_character.is_some() {
        art::trigger();
    }
    Ok(snapshot)
}

#[tauri::command(async)]
pub fn select_build(
    app: AppHandle,
    state: State<'_, Workspace>,
    build_id: String,
) -> Result<AppSnapshot, String> {
    let snap = finish_context_change(&app, state.select_build(&build_id))?;
    art::trigger();
    Ok(snap)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFileResult {
    pub builds: Vec<BuildSummary>,
    pub selected: BuildSummary,
    pub snapshot: Box<AppSnapshot>,
}

#[tauri::command]
pub async fn import_build(
    app: AppHandle,
    source: String,
    name: Option<String>,
    profile_index: Option<usize>,
) -> Result<ImportBuildResult, String> {
    build_import::run(&app, source, name, profile_index).await
}

#[tauri::command(async)]
pub fn import_build_file(
    app: AppHandle,
    state: State<'_, Workspace>,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<ImportFileResult, String> {
    let (builds, selected) = state.import_file_bytes(&file_name, &bytes).map_err(text)?;
    art::trigger();
    pob_engine::invalidate_state(&app);
    let snapshot = publish(&app)?;
    pob_engine::trigger_background_calc(&app);
    Ok(ImportFileResult {
        builds,
        selected,
        snapshot: Box::new(snapshot),
    })
}

#[tauri::command(async)]
pub fn delete_imported_build(
    app: AppHandle,
    state: State<'_, Workspace>,
    build_id: String,
) -> Result<AppSnapshot, String> {
    finish_context_change(&app, state.delete_imported_build(&build_id))
}

#[tauri::command(async)]
pub fn set_build_vendor_regex(
    app: AppHandle,
    state: State<'_, Workspace>,
    build_id: String,
    pattern: Option<String>,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.set_build_vendor_regex(&build_id, pattern))
}

#[tauri::command(async)]
pub fn set_build_loot_filter(
    app: AppHandle,
    state: State<'_, Workspace>,
    build_id: String,
    url: Option<String>,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.set_build_loot_filter(&build_id, url))
}

#[tauri::command(async)]
pub fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    if text.is_empty() || text.len() > 65_536 {
        return Err("Clipboard text is empty or exceeds limit.".to_owned());
    }
    if clipboard::write_text(Some(&app), &text) {
        Ok(())
    } else {
        Err("Could not copy text to clipboard.".to_owned())
    }
}

#[tauri::command(async)]
pub fn tick_step(
    app: AppHandle,
    state: State<'_, Workspace>,
    step_id: String,
    on: bool,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.tick_step(&step_id, on))
}

#[tauri::command(async)]
pub fn tick_all_due(app: AppHandle, state: State<'_, Workspace>) -> Result<AppSnapshot, String> {
    publish_after(&app, state.tick_all_due())
}

#[tauri::command(async)]
pub fn toggle_campaign_bonus(
    app: AppHandle,
    state: State<'_, Workspace>,
    stop_id: String,
    claimed: bool,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.toggle_campaign_bonus(&stop_id, claimed))
}

#[tauri::command(async)]
pub fn set_atlas(
    app: AppHandle,
    state: State<'_, Workspace>,
    tree_id: String,
    delta: i32,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.set_atlas(&tree_id, delta))
}

#[tauri::command(async)]
pub fn set_manual_level(
    app: AppHandle,
    state: State<'_, Workspace>,
    level: Option<u8>,
) -> Result<AppSnapshot, String> {
    let prev_build = state.load_progress().ok().and_then(|p| p.selected_build_id);
    let progress = state.set_manual_level(level).map_err(text)?;
    if progress.selected_build_id != prev_build {
        pob_engine::invalidate_state(&app);
        let snap = publish(&app)?;
        pob_engine::trigger_background_calc(&app);
        Ok(snap)
    } else {
        publish(&app)
    }
}

#[tauri::command(async)]
pub fn set_pinned_character(
    app: AppHandle,
    state: State<'_, Workspace>,
    name: Option<String>,
) -> Result<AppSnapshot, String> {
    finish_context_change(&app, state.set_pinned_character(name))
}

#[tauri::command(async)]
pub fn select_character(
    app: AppHandle,
    state: State<'_, Workspace>,
    name: String,
) -> Result<AppSnapshot, String> {
    let snap = finish_context_change(&app, state.select_character(&name))?;
    art::trigger();
    Ok(snap)
}

#[tauri::command(async)]
pub fn clear_active_character(
    app: AppHandle,
    state: State<'_, Workspace>,
) -> Result<AppSnapshot, String> {
    finish_context_change(&app, state.clear_active_character())
}

#[tauri::command(async)]
pub fn remove_character(
    app: AppHandle,
    state: State<'_, Workspace>,
    name: String,
) -> Result<AppSnapshot, String> {
    finish_context_change(&app, state.remove_character(&name))
}

#[tauri::command(async)]
pub fn reset_progress(app: AppHandle, state: State<'_, Workspace>) -> Result<AppSnapshot, String> {
    finish_context_change(&app, state.reset_progress())
}

#[tauri::command(async)]
pub fn grade_item_text(app: AppHandle, raw: String) -> Result<Option<ItemGrade>, String> {
    grade_and_publish(&app, &raw)
}

#[tauri::command(async)]
pub fn grade_clipboard(app: AppHandle) -> Result<Option<ItemGrade>, String> {
    match clipboard::read_text() {
        Some(raw) => grade_and_publish(&app, &raw),
        None => Ok(None),
    }
}

#[tauri::command(async)]
pub fn set_overlay_config(
    app: AppHandle,
    state: State<'_, Workspace>,
    mut config: OverlayConfig,
) -> Result<OverlayConfig, String> {
    config.hotkeys = hotkey::normalize_hotkeys(&config.hotkeys)?;
    let saved = state.set_overlay_config(config).map_err(text)?;
    let _ = hotkey::sync(&app, &saved.hotkeys);
    apply_overlay(&app, saved)
}

#[tauri::command(async)]
pub fn set_overlay_visible(
    app: AppHandle,
    state: State<'_, Workspace>,
    visible: bool,
) -> Result<OverlayConfig, String> {
    let saved = state.set_overlay_visible(visible).map_err(text)?;
    apply_overlay(&app, saved)
}

#[tauri::command(async)]
pub fn set_overlay_edit_mode(
    app: AppHandle,
    state: State<'_, Workspace>,
    edit_mode: bool,
) -> Result<OverlayConfig, String> {
    let saved = state.set_overlay_edit_mode(edit_mode).map_err(text)?;
    apply_overlay(&app, saved)
}

#[tauri::command(async)]
pub fn set_overlay_cursor_capture(
    app: AppHandle,
    state: State<'_, Workspace>,
    capture: bool,
) -> Result<(), String> {
    let config = state.load_overlay().map_err(text)?;
    overlay::set_cursor_capture(&app, &config, capture)
}

#[tauri::command(async)]
pub fn export_vetting_report(state: State<'_, Workspace>) -> Result<String, String> {
    let path = state.export_vetting_report().map_err(text)?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command(async)]
pub fn read_local_art(app: AppHandle, key: String) -> Option<String> {
    app.state::<Workspace>().read_local_art(&key).ok().flatten()
}

#[tauri::command(async)]
pub fn update_info(app: AppHandle) -> UpdaterStatus {
    updater::status(&app)
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdaterStatus, String> {
    updater::refresh(&app).await;
    Ok(updater::status(&app))
}

#[tauri::command]
pub async fn update_set_track(app: AppHandle, track: String) -> Result<UpdaterStatus, String> {
    let track = Track::parse(&track).ok_or("Update track must be release or beta.")?;
    updater::set_track(&app, track).await
}

#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    updater::install(&app).await
}

#[tauri::command(async)]
pub fn upload_status(app: AppHandle) -> UploadStatusView {
    upload::status_view(&app)
}

#[tauri::command]
pub async fn upload_check(app: AppHandle) -> Result<UploadStatusView, String> {
    upload::check_connection(&app).await
}

#[tauri::command]
pub async fn upload_sync_now(app: AppHandle) -> Result<UploadStatusView, String> {
    upload::sync_now(&app).await
}

#[tauri::command]
pub async fn upload_link_code(app: AppHandle) -> Result<UploadStatusView, String> {
    upload::request_link_code(&app).await
}

#[tauri::command]
pub async fn upload_unlink(app: AppHandle) -> Result<UploadStatusView, String> {
    upload::unlink(&app).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteFilterResult {
    pub written_path: String,
    pub snapshot: Box<AppSnapshot>,
}

#[tauri::command(async)]
pub fn toggle_passive_node(
    app: AppHandle,
    state: State<'_, Workspace>,
    graph_id: u32,
    allocated: bool,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.toggle_passive_node(graph_id, allocated))
}

#[tauri::command(async)]
pub fn clear_manual_passives(
    app: AppHandle,
    state: State<'_, Workspace>,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.clear_manual_passives())
}

#[tauri::command]
pub async fn link_poeninja_character(app: AppHandle, url: String) -> Result<AppSnapshot, String> {
    build_import::crawl_poeninja_character(&app, url, true, None).await
}

#[tauri::command]
pub async fn refresh_poeninja_character(app: AppHandle) -> Result<AppSnapshot, String> {
    let url = {
        let workspace = app.state::<Workspace>();
        let char_key = workspace.active_character_key().map_err(text)?;
        let progress = workspace.load_progress().map_err(text)?;
        progress
            .poeninja_links
            .get(&char_key)
            .cloned()
            .ok_or_else(|| "No refreshable character URL is linked yet.".to_owned())?
    };
    build_import::crawl_poeninja_character(&app, url.clone(), true, Some(url)).await
}

#[tauri::command(async)]
pub fn unlink_poeninja_character(
    app: AppHandle,
    state: State<'_, Workspace>,
) -> Result<AppSnapshot, String> {
    finish_context_change(&app, state.unlink_poeninja_character())
}

#[tauri::command(async)]
pub fn pob_status(app: AppHandle) -> PobEngineStatus {
    pob_engine::status(&app)
}

#[tauri::command(async)]
pub fn pob_calc(
    app: AppHandle,
    options: Option<PobCalcOptions>,
) -> Result<PobEngineStatus, String> {
    pob_engine::calculate(&app, options)
}

#[tauri::command(async)]
pub fn pob_compare_item(app: AppHandle, raw: String) -> Result<Option<PobItemImpact>, String> {
    pob_engine::compare_item(&app, &raw)
}

#[tauri::command]
pub async fn install_pob_runtime(app: AppHandle) -> Result<PobEngineStatus, String> {
    pob_engine::install_runtime(&app).await
}

#[tauri::command(async)]
pub fn inspect_loot_filters(state: State<'_, Workspace>) -> Result<LootFilterReport, String> {
    state.inspect_loot_filters(true).map_err(text)
}

#[tauri::command(async)]
pub fn write_level_loot_filter(
    app: AppHandle,
    state: State<'_, Workspace>,
    include_active_base: bool,
) -> Result<WriteFilterResult, String> {
    let (path, _) = state
        .write_level_loot_filter(include_active_base)
        .map_err(text)?;
    let snapshot = publish(&app)?;
    Ok(WriteFilterResult {
        written_path: path.to_string_lossy().into_owned(),
        snapshot: Box::new(snapshot),
    })
}

#[tauri::command(async)]
pub fn upsert_friend(
    app: AppHandle,
    state: State<'_, Workspace>,
    name: String,
    note: Option<String>,
    web_slug: Option<String>,
    source_url: Option<String>,
    guild_tag: Option<String>,
) -> Result<AppSnapshot, String> {
    publish_after(
        &app,
        state.upsert_friend(&name, note, web_slug, source_url, guild_tag),
    )
}

#[tauri::command(async)]
pub fn remove_friend(
    app: AppHandle,
    state: State<'_, Workspace>,
    id: String,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.remove_friend(&id))
}

#[tauri::command]
pub async fn refresh_friend(app: AppHandle, friend_id: String) -> Result<AppSnapshot, String> {
    social::refresh_friend(&app, friend_id).await
}

#[tauri::command]
pub async fn import_friend_source(
    app: AppHandle,
    friend_id: String,
    source: String,
) -> Result<AppSnapshot, String> {
    social::import_friend_source(&app, friend_id, source).await
}

#[tauri::command]
pub async fn sync_guilds(app: AppHandle) -> Result<AppSnapshot, String> {
    social::sync_guilds(&app).await
}

#[tauri::command]
pub async fn create_guild(
    app: AppHandle,
    name: String,
    tag: Option<String>,
    description: Option<String>,
    local_only: Option<bool>,
) -> Result<AppSnapshot, String> {
    social::create_guild(&app, name, tag, description, local_only.unwrap_or(false)).await
}

#[tauri::command]
pub async fn join_guild(app: AppHandle, invite_code: String) -> Result<AppSnapshot, String> {
    social::join_guild(&app, invite_code).await
}

#[tauri::command]
pub async fn rotate_guild_invite(app: AppHandle, slug: String) -> Result<AppSnapshot, String> {
    social::rotate_guild_invite(&app, slug).await
}

#[tauri::command]
pub async fn leave_guild(app: AppHandle, slug: String) -> Result<AppSnapshot, String> {
    social::leave_guild(&app, slug).await
}

#[tauri::command]
pub async fn remove_guild_member(
    app: AppHandle,
    slug: String,
    member_id: Option<u64>,
    char_name: Option<String>,
) -> Result<AppSnapshot, String> {
    social::remove_guild_member(&app, slug, member_id, char_name).await
}

#[tauri::command(async)]
pub fn add_local_guild_member(
    app: AppHandle,
    state: State<'_, Workspace>,
    slug: String,
    char_name: String,
    role: Option<String>,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.add_local_guild_member(&slug, &char_name, role))
}

#[tauri::command]
pub async fn fetch_guild_roster(app: AppHandle, slug: String) -> Result<AppSnapshot, String> {
    social::fetch_guild_roster(&app, slug).await
}
