use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

use fleet_updater::Track;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use wayofexile_core::game_data::GameDataView;
use wayofexile_core::grader;
use wayofexile_core::model::{
    AppSnapshot, BuildSummary, DiscoveredPaths, ItemGrade, LootFilterReport, OverlayConfig,
    PobCalcOptions, PobEngineStatus, PobItemImpact, SettingsPatch, SnapshotChanges,
    SnapshotHistoryItem, UpdaterStatus,
};
use wayofexile_core::upload::{UploadStatusView, WebsiteCharactersView, validate_server};
use wayofexile_core::{GameData, Workspace};

use crate::build_import::{self, ImportBuildResult};
use crate::state::{apply_overlay_now, publish, snapshot, text};
use crate::{clipboard, hotkey, overlay, pob_engine, social, updater, upload, watch};

struct LastCompare {
    raw: String,
    pending: bool,
}

struct PendingGrade {
    seq: u64,
    context: String,
    heuristic: Option<ItemGrade>,
}

struct PobEnrichment {
    grade: Option<ItemGrade>,
    failed: bool,
}

static GRADE_SEQ: AtomicU64 = AtomicU64::new(0);
static LAST_COMPARE: Mutex<Option<LastCompare>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GradeStatusEvent {
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

pub fn emit_grade_status(app: &AppHandle, reason: &'static str, message: Option<String>) {
    let _ = app.emit(
        "wayofexile:grade-status",
        &GradeStatusEvent { reason, message },
    );
}

pub fn format_pob_compare_error(err: &str) -> String {
    let lower = err.to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        "PoB2 comparison timed out. Wait for the engine to finish and try again.".to_owned()
    } else {
        "PoB2 could not compare this item. Try again or recalculate in Equipment.".to_owned()
    }
}

fn next_grade_seq() -> u64 {
    GRADE_SEQ.fetch_add(1, Ordering::AcqRel) + 1
}

fn is_grade_seq_current(seq: u64) -> bool {
    GRADE_SEQ.load(Ordering::Acquire) == seq
}

fn last_compare() -> std::sync::MutexGuard<'static, Option<LastCompare>> {
    LAST_COMPARE.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn clear_grade_and_bump_seq(app: &AppHandle) {
    clear_grade(app, None);
}

fn clear_grade(app: &AppHandle, expected: Option<u64>) -> bool {
    let mut last = last_compare();
    if pob_engine::stopping(app) || expected.is_some_and(|seq| !is_grade_seq_current(seq)) {
        return false;
    }
    next_grade_seq();
    *last = None;
    let _ = app.state::<Workspace>().clear_last_graded_item();
    true
}

pub fn recompare_last_item(app: &AppHandle, expected: Option<u64>) {
    let (raw, seq) = {
        let last = last_compare();
        let Some(entry) = last.as_ref() else {
            return;
        };
        if pob_engine::stopping(app) || expected.is_some_and(|seq| !is_grade_seq_current(seq)) {
            return;
        }
        (entry.raw.clone(), next_grade_seq())
    };
    let handle = app.clone();
    let _ = std::thread::Builder::new()
        .name("pob-recompare".to_owned())
        .spawn(move || {
            if !is_grade_seq_current(seq) || pob_engine::stopping(&handle) {
                return;
            }
            let workspace = handle.state::<Workspace>();
            let Ok((context, heuristic)) = workspace.grade_item_only(&raw) else {
                return;
            };
            let _ = finish_grade(
                &handle,
                &raw,
                PendingGrade {
                    seq,
                    context,
                    heuristic,
                },
            );
        });
}

fn commit_grade_if_current(
    app: &AppHandle,
    seq: u64,
    context: &str,
    grade: &ItemGrade,
) -> Result<bool, String> {
    let guard = last_compare();
    if !is_grade_seq_current(seq)
        || pob_engine::stopping(app)
        || !app
            .state::<Workspace>()
            .save_last_graded_item(grade, context)
            .map_err(text)?
    {
        return Ok(false);
    }
    drop(guard);
    let snapshot = publish(app)?;
    let Some(saved) = snapshot.last_graded_item else {
        return Ok(false);
    };
    let mut last = last_compare();
    if !is_grade_seq_current(seq)
        || pob_engine::stopping(app)
        || saved.name != grade.name
        || saved.base != grade.base
        || saved.slot != grade.slot
    {
        return Ok(false);
    }
    if let Some(entry) = last.as_mut()
        && entry.pending
    {
        entry.pending = false;
        let _ = app.emit("wayofexile:item-graded", &saved);
    }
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

fn apply_pob_enrichment(
    app: &AppHandle,
    raw: &str,
    mut grade: Option<ItemGrade>,
    seq: u64,
) -> PobEnrichment {
    if !pob_engine::is_ready_for_compare(app) {
        return PobEnrichment {
            grade,
            failed: false,
        };
    }
    let result = loop {
        let generation = pob_engine::current_generation(app);
        let result = pob_engine::compare_item(app, raw, || is_grade_seq_current(seq));
        if result.as_ref().is_err_and(|err| err.contains("superseded"))
            && is_grade_seq_current(seq)
            && !pob_engine::stopping(app)
            && generation != pob_engine::current_generation(app)
        {
            continue;
        }
        break result;
    };
    match result {
        Ok(Some(impact)) => {
            let enriched = match grade.take() {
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
            };
            PobEnrichment {
                grade: enriched,
                failed: false,
            }
        }
        Ok(None) => PobEnrichment {
            grade,
            failed: false,
        },
        Err(err) => {
            if err.contains("superseded") || pob_engine::stopping(app) || !is_grade_seq_current(seq)
            {
                return PobEnrichment {
                    grade,
                    failed: false,
                };
            }
            let _ = std::io::Write::write_fmt(
                &mut std::io::stderr(),
                format_args!("PoB2 compare failed: {err}\n"),
            );
            let note = format_pob_compare_error(&err);
            match grade.as_mut() {
                Some(existing) => {
                    existing.pob_note = Some(note);
                    PobEnrichment {
                        grade,
                        failed: false,
                    }
                }
                None => {
                    emit_grade_status(app, "failed", Some(note));
                    PobEnrichment {
                        grade: None,
                        failed: true,
                    }
                }
            }
        }
    }
}

fn empty_grade_reason(workspace: &Workspace, pob_ready: bool) -> &'static str {
    if pob_ready {
        "non-gear"
    } else if workspace.active_build().ok().flatten().is_some() {
        "guide-no-slot"
    } else {
        "needs-source"
    }
}

fn begin_grade(app: &AppHandle, raw: &str) -> Result<Option<PendingGrade>, String> {
    let Some(parsed) = grader::parse_item(raw) else {
        clear_grade_and_bump_seq(app);
        emit_grade_status(app, "not-item", None);
        let _ = publish(app);
        return Ok(None);
    };
    if !grader::is_gradable_gear(&parsed.item_class) {
        clear_grade_and_bump_seq(app);
        emit_grade_status(app, "non-gear", None);
        let _ = publish(app);
        return Ok(None);
    }
    let seq = {
        let mut last = last_compare();
        *last = Some(LastCompare {
            raw: raw.to_owned(),
            pending: true,
        });
        next_grade_seq()
    };
    let (context, heuristic) = app
        .state::<Workspace>()
        .grade_item_only(raw)
        .map_err(text)?;
    Ok(Some(PendingGrade {
        seq,
        context,
        heuristic,
    }))
}

fn grade_and_publish(app: &AppHandle, raw: &str) -> Result<Option<ItemGrade>, String> {
    let Some(request) = begin_grade(app, raw)? else {
        return Ok(None);
    };
    finish_grade(app, raw, request)
}

#[cfg(windows)]
pub fn grade_copied_item(app: &AppHandle, raw: String) {
    let Ok(Some(request)) = begin_grade(app, &raw) else {
        return;
    };
    if !pob_engine::is_ready_for_compare(app) {
        let _ = finish_grade(app, &raw, request);
        return;
    }
    let handle = app.clone();
    let _ = std::thread::Builder::new()
        .name("pob-clip-compare".to_owned())
        .spawn(move || {
            let _ = finish_grade(&handle, &raw, request);
        });
}

fn finish_grade(
    app: &AppHandle,
    raw: &str,
    request: PendingGrade,
) -> Result<Option<ItemGrade>, String> {
    let PendingGrade {
        seq,
        context,
        heuristic,
    } = request;
    if !is_grade_seq_current(seq) || pob_engine::stopping(app) {
        return Ok(None);
    }
    let pob_ready = pob_engine::is_ready_for_compare(app);
    let enriched = apply_pob_enrichment(app, raw, heuristic, seq);
    match enriched.grade {
        Some(ref g) => {
            if !commit_grade_if_current(app, seq, &context, g)? {
                emit_grade_status(app, "superseded", None);
                return Ok(None);
            }
            Ok(enriched.grade)
        }
        None => {
            if clear_grade(app, Some(seq)) {
                if !enriched.failed {
                    let reason = empty_grade_reason(&app.state::<Workspace>(), pob_ready);
                    emit_grade_status(app, reason, None);
                }
                let _ = publish(app);
            } else {
                emit_grade_status(app, "superseded", None);
            }
            Ok(None)
        }
    }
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
    let opted_in = patch.upload.as_ref().is_some_and(|cfg| cfg.enabled)
        && !state.load_settings().map_err(text)?.upload.enabled;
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
    outcome.map_err(text)?;
    if pob_runtime_touched {
        pob_engine::invalidate_state(&app);
    }
    let snap = publish(&app)?;
    if upload_touched {
        upload::on_settings_changed(&app, opted_in);
    }
    if pob_runtime_touched {
        pob_engine::trigger_background_calc(&app);
    }
    Ok(snap)
}

#[tauri::command(async)]
pub fn ingest_now(app: AppHandle) -> Result<AppSnapshot, String> {
    watch::ingest_and_publish(&app, true)?.map_or_else(|| publish(&app), Ok)
}

#[tauri::command(async)]
pub fn select_build(
    app: AppHandle,
    state: State<'_, Workspace>,
    build_id: String,
) -> Result<AppSnapshot, String> {
    finish_context_change(&app, state.select_build(&build_id))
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
pub fn dismiss_death_card(app: AppHandle) {
    crate::death_card::dismiss(&app);
}

#[tauri::command(async)]
pub fn tag_death(
    app: AppHandle,
    state: State<'_, Workspace>,
    ts_ms: i64,
    occurrence: Option<u32>,
    cause: Option<String>,
) -> Result<AppSnapshot, String> {
    publish_after(
        &app,
        state.tag_death_at(ts_ms, occurrence.unwrap_or(0), cause.as_deref()),
    )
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
pub fn set_experience(
    app: AppHandle,
    state: State<'_, Workspace>,
    character: String,
    level: u8,
    percent: Option<f64>,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.set_experience(&character, level, percent))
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
    finish_context_change(&app, state.select_character(&name))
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
        None => {
            clear_grade_and_bump_seq(&app);
            emit_grade_status(&app, "not-item", None);
            let _ = publish(&app);
            Ok(None)
        }
    }
}

#[tauri::command(async)]
pub fn set_overlay_config(
    app: AppHandle,
    state: State<'_, Workspace>,
    mut config: OverlayConfig,
    base: Option<OverlayConfig>,
) -> Result<OverlayConfig, String> {
    config.hotkeys = hotkey::normalize_hotkeys(&config.hotkeys)?;
    let saved = state
        .set_overlay_config(config, base.as_ref())
        .map_err(text)?;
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
pub async fn upload_delete_all(app: AppHandle, server: String) -> Result<UploadStatusView, String> {
    upload::delete_all(&app, &server).await
}

#[tauri::command]
pub async fn upload_unlink(app: AppHandle) -> Result<UploadStatusView, String> {
    upload::unlink(&app).await
}

#[tauri::command]
pub async fn upload_list_characters(app: AppHandle) -> WebsiteCharactersView {
    upload::list_characters(&app).await
}

#[tauri::command]
pub async fn upload_delete_character(
    app: AppHandle,
    slug: String,
    name: String,
) -> WebsiteCharactersView {
    upload::delete_character(&app, slug, name).await
}

#[tauri::command(async)]
pub fn upload_keep_character(app: AppHandle, name: String) -> WebsiteCharactersView {
    upload::keep_character(&app, name)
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
pub fn set_page_link(
    app: AppHandle,
    state: State<'_, Workspace>,
    url: Option<String>,
) -> Result<AppSnapshot, String> {
    publish_after(&app, state.set_page_link(url.as_deref()))
}

#[tauri::command(async)]
pub fn snapshot_history(
    state: State<'_, Workspace>,
    character: Option<String>,
) -> Result<Vec<SnapshotHistoryItem>, String> {
    state.snapshot_history(character.as_deref()).map_err(text)
}

#[tauri::command(async)]
pub fn snapshot_history_changes(
    state: State<'_, Workspace>,
    character: Option<String>,
    ids: Vec<String>,
) -> Result<Vec<SnapshotChanges>, String> {
    state
        .snapshot_history_changes(character.as_deref(), &ids)
        .map_err(text)
}

#[tauri::command(async)]
pub fn open_history_page(
    state: State<'_, Workspace>,
    character: Option<String>,
    entry_id: String,
) -> Result<(), String> {
    crate::page::open(
        state
            .history_page(character.as_deref(), &entry_id)
            .map_err(text)?,
        "No web page is saved for this snapshot.",
    )
}

#[tauri::command(async)]
pub fn open_character_page(state: State<'_, Workspace>) -> Result<(), String> {
    crate::page::open(
        state.character_page().map_err(text)?,
        "No web page is saved for this character.",
    )
}

#[tauri::command(async)]
pub fn open_friend_page(state: State<'_, Workspace>, friend_id: String) -> Result<(), String> {
    crate::page::open(
        state.friend_page(&friend_id).map_err(text)?,
        "No web page is saved for this friend.",
    )
}

#[tauri::command(async)]
pub fn accept_snapshot_offer(
    app: AppHandle,
    state: State<'_, Workspace>,
) -> Result<AppSnapshot, String> {
    let char_key = state.active_character_key().ok();
    let offer_level = state
        .run_state()
        .ok()
        .and_then(|run| run.snapshot_offer.map(|offer| offer.level))
        .unwrap_or(0);
    let prev_baseline = char_key.as_deref().map(|key| (key.to_owned(), offer_level));
    if let Some((key, level)) = prev_baseline {
        build_import::record_accepted_snapshot(&state, &key, level);
    }
    finish_context_change(&app, state.accept_snapshot_offer())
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
    let guard = last_compare();
    let generation = options.and_then(|options| pob_engine::set_equipment_options(&app, options));
    let workspace = app.state::<Workspace>();
    let retry = if generation.is_some() {
        let seq = next_grade_seq();
        workspace.clear_last_graded_item().map_err(text)?;
        Some(seq)
    } else if guard.is_some() && !workspace.paths().last_item().is_file() {
        Some(GRADE_SEQ.load(Ordering::Acquire))
    } else {
        None
    };
    drop(guard);
    if generation.is_some() {
        publish(&app)?;
    }
    let status = pob_engine::calculate(&app, generation);
    if let Some(seq) = retry {
        recompare_last_item(&app, Some(seq));
    }
    status
}

#[tauri::command(async)]
pub fn pob_compare_item(app: AppHandle, raw: String) -> Result<Option<PobItemImpact>, String> {
    pob_engine::compare_item(&app, &raw, || true)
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
