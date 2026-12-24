use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use wayofexile_core::model::OverlayConfig;

use crate::home;
use crate::state::text;

pub const LABEL: &str = "overlay";
const FALLBACK_SIZE: (f64, f64) = (1920.0, 1080.0);
const CURSOR_EVENT: &str = "wayofexile:overlay-cursor";
const CURSOR_POLL: Duration = Duration::from_millis(50);

static CREATING: Mutex<()> = Mutex::new(());
static CURSOR_CAPTURED: AtomicBool = AtomicBool::new(false);

pub(crate) fn monitor_bounds(app: &AppHandle) -> (f64, f64, f64, f64) {
    let Ok(Some(monitor)) = app.primary_monitor() else {
        return (0.0, 0.0, FALLBACK_SIZE.0, FALLBACK_SIZE.1);
    };
    let scale = monitor.scale_factor();
    let position = monitor.position().to_logical::<f64>(scale);
    let size = monitor.size().to_logical::<f64>(scale);
    (position.x, position.y, size.width, size.height)
}

pub fn screen_bounds_and_scale(app: &AppHandle) -> Option<(f64, f64, f64)> {
    let monitor = app.primary_monitor().ok().flatten()?;
    let scale = monitor.scale_factor();
    let size = monitor.size().to_logical::<f64>(scale);
    (size.width > 0.0 && size.height > 0.0).then_some((size.width, size.height, scale))
}

pub fn screen_size(app: &AppHandle) -> Option<(f64, f64)> {
    screen_bounds_and_scale(app).map(|(width, height, _)| (width, height))
}

pub fn screen_height_and_scale(app: &AppHandle) -> (f64, f64) {
    screen_bounds_and_scale(app)
        .map_or((FALLBACK_SIZE.1, 1.0), |(_, height, scale)| (height, scale))
}

fn window(app: &AppHandle) -> Result<WebviewWindow, String> {
    let _creating = CREATING.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(existing) = app.get_webview_window(LABEL) {
        return Ok(existing);
    }
    let (x, y, width, height) = monitor_bounds(app);
    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("overlay.html".into()))
        .title("Way of Exile Overlay")
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .resizable(false)
        .focusable(false)
        .focused(false)
        .visible(false)
        .position(x, y)
        .inner_size(width, height);
    if let Some(data) = home::webview_data() {
        builder = builder.data_directory(data);
    }
    let created = builder.build().map_err(text)?;
    created.set_ignore_cursor_events(true).map_err(text)?;
    follow_cursor(app.clone());
    Ok(created)
}

#[derive(Clone, Copy, PartialEq, Serialize)]
struct CursorPoint {
    x: f64,
    y: f64,
}

fn cursor_point(overlay: &WebviewWindow) -> Option<CursorPoint> {
    if !overlay.is_visible().ok()? {
        return None;
    }
    let cursor = overlay.cursor_position().ok()?;
    let origin = overlay.outer_position().ok()?;
    let scale = overlay.scale_factor().ok()?;
    Some(CursorPoint {
        x: ((cursor.x - f64::from(origin.x)) / scale).round(),
        y: ((cursor.y - f64::from(origin.y)) / scale).round(),
    })
}

fn follow_cursor(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last = None;
        while let Some(overlay) = app.get_webview_window(LABEL) {
            crate::death_card::expire(&app);
            let point = cursor_point(&overlay);
            if point != last {
                last = point;
                let _ = app.emit_to(LABEL, CURSOR_EVENT, point);
            }
            std::thread::sleep(CURSOR_POLL);
        }
    });
}

pub fn should_show(config: &OverlayConfig, game_focused: bool) -> bool {
    config.visible && (config.edit_mode || !config.auto_hide_unfocused || game_focused)
}

pub fn apply(app: &AppHandle, config: &OverlayConfig, game_focused: bool) -> Result<(), String> {
    if !config.show_death_card || config.edit_mode || !should_show(config, game_focused) {
        crate::death_card::dismiss(app);
    }
    if !should_show(config, game_focused) {
        CURSOR_CAPTURED.store(false, Ordering::Relaxed);
        if let Some(existing) = app.get_webview_window(LABEL) {
            let _ = existing.set_focusable(false);
            existing.hide().map_err(text)?;
        }
        return Ok(());
    }
    let overlay = window(app)?;
    overlay
        .set_ignore_cursor_events(!(config.edit_mode || CURSOR_CAPTURED.load(Ordering::Relaxed)))
        .map_err(text)?;
    overlay.set_focusable(config.edit_mode).map_err(text)?;
    overlay.show().map_err(text)?;
    if config.edit_mode {
        overlay.set_focus().map_err(text)?;
    }
    Ok(())
}

pub fn set_cursor_capture(
    app: &AppHandle,
    config: &OverlayConfig,
    capture: bool,
) -> Result<(), String> {
    CURSOR_CAPTURED.store(capture, Ordering::Relaxed);
    let Some(overlay) = app.get_webview_window(LABEL) else {
        return Ok(());
    };
    overlay
        .set_ignore_cursor_events(!(config.edit_mode || capture))
        .map_err(text)
}

pub fn close(app: &AppHandle) {
    if let Some(existing) = app.get_webview_window(LABEL) {
        let _ = existing.destroy();
    }
}
