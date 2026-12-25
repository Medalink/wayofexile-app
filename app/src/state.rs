use std::fmt::Display;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Mutex, PoisonError};

use tauri::{AppHandle, Emitter, Manager};
use wayofexile_core::Workspace;
use wayofexile_core::model::{AppSnapshot, OverlayConfig, ScreenSize};

use crate::{clipboard, hotkey, overlay, updater, upload, watch, xp_reader};

static TOWN_STATE: AtomicU8 = AtomicU8::new(0);
static OVERLAY_SHOWN: AtomicU8 = AtomicU8::new(0);
static OVERLAY_SYNC_LOCK: Mutex<()> = Mutex::new(());

pub fn text(err: impl Display) -> String {
    err.to_string()
}

fn note_town_transition(app: &AppHandle, snapshot: &AppSnapshot, allow_copy: bool) {
    let next = if snapshot.run.in_town { 2 } else { 1 };
    let prev = TOWN_STATE.swap(next, Ordering::AcqRel);
    if allow_copy
        && prev == 1
        && next == 2
        && snapshot.overlay.auto_copy_vendor_in_town
        && let Some(regex) = snapshot
            .active_build
            .as_ref()
            .and_then(|build| build.vendor_regexes.first())
    {
        let _ = clipboard::write_text(Some(app), &regex.pattern);
    }
}

fn sync_overlay_focus(app: &AppHandle) {
    let _guard = OVERLAY_SYNC_LOCK
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let workspace = app.state::<Workspace>();
    let Ok(config) = workspace.load_overlay() else {
        return;
    };
    let focused = workspace
        .run_state()
        .map(|run| run.game_focused)
        .unwrap_or(true);
    let shown = overlay::should_show(&config, focused);
    let next = if shown { 2 } else { 1 };
    let prev = OVERLAY_SHOWN.swap(next, Ordering::AcqRel);
    if prev != 0 && prev != next && config.visible {
        let _ = overlay::apply(app, &config, focused);
    }
}

fn prepare_overlay(app: &AppHandle, mut config: OverlayConfig) -> OverlayConfig {
    if config.needs_xprisk_migration()
        && let Some((width, height, scale)) = overlay::screen_bounds_and_scale(app)
    {
        config = app
            .state::<Workspace>()
            .migrate_xprisk_for_screen(width, height, scale)
            .unwrap_or(config);
    }
    if !config.needs_screen_fit() {
        return config;
    }
    let (height, scale) = overlay::screen_height_and_scale(app);
    app.state::<Workspace>()
        .fit_overlay_to_screen(height, scale)
        .unwrap_or(config)
}

pub fn apply_overlay_now(app: &AppHandle, config: OverlayConfig) -> Result<OverlayConfig, String> {
    let config = prepare_overlay(app, config);
    let _guard = OVERLAY_SYNC_LOCK
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let focused = app
        .state::<Workspace>()
        .run_state()
        .map(|run| run.game_focused)
        .unwrap_or(true);
    overlay::apply(app, &config, focused)?;
    OVERLAY_SHOWN.store(
        if overlay::should_show(&config, focused) {
            2
        } else {
            1
        },
        Ordering::Release,
    );
    Ok(config)
}

pub fn snapshot(app: &AppHandle) -> Result<AppSnapshot, String> {
    let workspace = app.state::<Workspace>();
    let mut snapshot = workspace.load_snapshot().map_err(text)?;
    snapshot.vetting.cleanup_error = workspace.vetting_cleanup_error();
    if snapshot.overlay.needs_xprisk_migration()
        && let Some((width, height, scale)) = overlay::screen_bounds_and_scale(app)
        && let Ok(migrated) = workspace.migrate_xprisk_for_screen(width, height, scale)
    {
        snapshot.overlay = migrated;
    }
    snapshot.overlay_screen =
        overlay::screen_size(app).map(|(width, height)| ScreenSize { width, height });
    snapshot.updater = updater::status(app);
    snapshot.health.watching = snapshot.health.watching && watch::is_active();
    snapshot.health.hotkey_errors = hotkey::errors();
    snapshot.health.xp_bar_reads = xp_reader::reads();
    snapshot.health.opened_pages = crate::page::opened();
    let _ = TOWN_STATE.compare_exchange(
        0,
        if snapshot.run.in_town { 2 } else { 1 },
        Ordering::AcqRel,
        Ordering::Acquire,
    );
    let _ = OVERLAY_SHOWN.compare_exchange(
        0,
        if overlay::should_show(&snapshot.overlay, snapshot.run.game_focused) {
            2
        } else {
            1
        },
        Ordering::AcqRel,
        Ordering::Acquire,
    );
    Ok(snapshot)
}

pub fn publish(app: &AppHandle) -> Result<AppSnapshot, String> {
    let snapshot = snapshot(app)?;
    crate::advisor::sync_focus(app, &snapshot);
    note_town_transition(app, &snapshot, true);
    sync_overlay_focus(app);
    crate::death_card::update(app, &snapshot);
    let _ = app.emit("wayofexile:state", &snapshot);
    upload::trigger_if_on(app);
    Ok(snapshot)
}
