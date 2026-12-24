use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use wayofexile_core::{
    Workspace,
    model::{AppSnapshot, CharacterConfidence},
};

use crate::{home, overlay};

const LABEL: &str = "death";
const DURATION: Duration = Duration::from_secs(20);
const WIDTH: f64 = 464.0;
const HEIGHT: f64 = 128.0;

struct Card {
    sequence: u64,
    last: Option<(i64, u32)>,
    active: Option<Instant>,
}

static CARD: Mutex<Card> = Mutex::new(Card {
    sequence: 0,
    last: None,
    active: None,
});

fn window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return Ok(window);
    }
    let (x, y, width, height) = overlay::monitor_bounds(app);
    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("death.html".into()))
        .title("Way of Exile Death")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .resizable(false)
        .focusable(false)
        .focused(false)
        .visible(false)
        .position(x + (width - WIDTH) / 2.0, y + height * 0.14)
        .inner_size(WIDTH, HEIGHT);
    if let Some(data) = home::webview_data() {
        builder = builder.data_directory(data);
    }
    builder.build()
}

#[cfg(windows)]
fn set_visible(window: &WebviewWindow, visible: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SW_HIDE, SW_SHOWNOACTIVATE, ShowWindowAsync,
    };
    if let Ok(handle) = window.hwnd() {
        let mode = if visible { SW_SHOWNOACTIVATE } else { SW_HIDE };
        // SAFETY: the handle belongs to this window and ShowWindowAsync only posts a visibility change.
        unsafe { ShowWindowAsync(handle.0, mode) };
    }
}

#[cfg(not(windows))]
fn set_visible(window: &WebviewWindow, visible: bool) {
    let _ = if visible {
        window.show()
    } else {
        window.hide()
    };
}

impl Card {
    fn hide(&mut self, app: &AppHandle) {
        if self.active.take().is_some()
            && let Some(window) = app.get_webview_window(LABEL)
        {
            set_visible(&window, false);
        }
    }
}

pub fn expire(app: &AppHandle) {
    let mut card = CARD.lock().unwrap_or_else(PoisonError::into_inner);
    if card
        .active
        .is_some_and(|deadline| Instant::now() >= deadline)
    {
        card.hide(app);
    }
}

pub fn dismiss(app: &AppHandle) {
    CARD.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .hide(app);
}

pub fn update(app: &AppHandle, snapshot: &AppSnapshot) {
    let mut card = CARD.lock().unwrap_or_else(PoisonError::into_inner);
    if snapshot.sequence <= card.sequence {
        return;
    }
    card.sequence = snapshot.sequence;
    let run = &snapshot.run;
    let Some(death) = run.death_log.first() else {
        card.hide(app);
        return;
    };
    let id = (death.ts_ms, death.occurrence);
    let fresh = card.last.is_none_or(|last| id > last);
    if fresh {
        card.last = Some(id);
    }
    let workspace = app.state::<Workspace>();
    let Ok(config) = workspace.load_overlay() else {
        return;
    };
    if run.character_confidence != CharacterConfidence::Confirmed
        || !run.death_in_current_area
        || death.cause.is_some()
        || run.game_closed
        || !config.show_death_card
        || config.edit_mode
        || !overlay::should_show(&config, run.game_focused)
        || card.last != Some(id)
    {
        card.hide(app);
        return;
    }
    if !fresh || (workspace.log_now_ms() - death.ts_ms).abs() > DURATION.as_millis() as i64 {
        return;
    }
    let Ok(window) = window(app) else { return };
    card.active = Some(Instant::now() + DURATION);
    set_visible(&window, true);
}
