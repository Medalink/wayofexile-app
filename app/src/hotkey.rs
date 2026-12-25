use std::collections::BTreeMap;
use std::sync::{Mutex, PoisonError};

use tauri::AppHandle;
#[cfg(windows)]
use tauri::{Emitter, Manager};
#[cfg(windows)]
use wayofexile_core::Workspace;
use wayofexile_core::model::OverlayHotkeys;

use crate::home;
#[cfg(windows)]
use crate::{clipboard, state, xp_reader};

#[cfg(windows)]
const ID_TOGGLE_OVERLAY: i32 = 1;
#[cfg(windows)]
const ID_TOGGLE_EDIT: i32 = 2;
#[cfg(windows)]
const ID_COPY_VENDOR: i32 = 3;
#[cfg(windows)]
const ID_READ_XP: i32 = 4;

const MOD_ALT_BIT: u32 = 0x0001;
const MOD_CTRL_BIT: u32 = 0x0002;
const MOD_SHIFT_BIT: u32 = 0x0004;
const MOD_WIN_BIT: u32 = 0x0008;

const MODIFIERS: &[(&str, u32)] = &[
    ("Ctrl", MOD_CTRL_BIT),
    ("Alt", MOD_ALT_BIT),
    ("Shift", MOD_SHIFT_BIT),
    ("Win", MOD_WIN_BIT),
];

const NAMED_KEYS: &[(&str, u32)] = &[
    ("Space", 0x20),
    ("Enter", 0x0D),
    ("Tab", 0x09),
    ("Insert", 0x2D),
    ("Delete", 0x2E),
    ("Home", 0x24),
    ("End", 0x23),
    ("PageUp", 0x21),
    ("PageDown", 0x22),
    ("Left", 0x25),
    ("Up", 0x26),
    ("Right", 0x27),
    ("Down", 0x28),
    ("Semicolon", 0xBA),
    ("Equal", 0xBB),
    ("Comma", 0xBC),
    ("Minus", 0xBD),
    ("Period", 0xBE),
    ("Slash", 0xBF),
    ("Backquote", 0xC0),
    ("BracketLeft", 0xDB),
    ("Backslash", 0xDC),
    ("BracketRight", 0xDD),
    ("Quote", 0xDE),
];

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(windows),
    allow(
        dead_code,
        reason = "Win32 modifier and virtual-key fields are only registered on Windows"
    )
)]
pub struct Chord {
    pub mods: u32,
    pub vk: u32,
    pub label: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct DesiredChords {
    toggle_overlay: Option<Chord>,
    toggle_edit: Option<Chord>,
    copy_vendor: Option<Chord>,
    read_xp: Option<Chord>,
}

static LAST_ERRORS: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

fn key_code(name: &str) -> Option<(String, u32)> {
    let mut chars = name.chars();
    match (chars.next(), chars.next()) {
        (Some(ch), None) if ch.is_ascii_alphabetic() => {
            let up = ch.to_ascii_uppercase();
            Some((up.to_string(), up as u32))
        }
        (Some(ch), None) if ch.is_ascii_digit() => Some((ch.to_string(), ch as u32)),
        (Some('F' | 'f'), Some(_)) => name[1..]
            .parse::<u32>()
            .ok()
            .filter(|n| (1..=24).contains(n))
            .map(|n| (format!("F{n}"), 0x6F + n)),
        _ => NAMED_KEYS
            .iter()
            .find(|(label, _)| label.eq_ignore_ascii_case(name))
            .map(|(label, vk)| ((*label).to_owned(), *vk)),
    }
}

pub fn parse_chord(text: &str) -> Result<Chord, String> {
    let mut mods = 0_u32;
    let mut key: Option<(String, u32)> = None;
    for part in text.split('+').map(str::trim).filter(|p| !p.is_empty()) {
        if let Some((_, bit)) = MODIFIERS
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(part))
        {
            mods |= bit;
        } else if let Some(found) = key_code(part) {
            if key.replace(found).is_some() {
                return Err("Use only one key with modifiers.".to_owned());
            }
        } else {
            return Err(format!("{part} is not a supported hotkey."));
        }
    }
    let Some((name, vk)) = key else {
        return Err("Add a key to the hotkey combination.".to_owned());
    };
    if mods == 0 {
        return Err("Hold at least one of Ctrl, Alt, Shift, or Win.".to_owned());
    }
    let label = MODIFIERS
        .iter()
        .filter(|(_, bit)| mods & bit != 0)
        .map(|(name, _)| (*name).to_owned())
        .chain(std::iter::once(name))
        .collect::<Vec<_>>()
        .join("+");
    Ok(Chord { mods, vk, label })
}

fn parse_optional(raw: Option<&str>) -> Result<Option<Chord>, String> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(text) => parse_chord(text).map(Some),
    }
}

pub fn normalize_hotkeys(hotkeys: &OverlayHotkeys) -> Result<OverlayHotkeys, String> {
    let toggle_overlay = parse_optional(hotkeys.toggle_overlay.as_deref())?;
    let toggle_edit = parse_optional(hotkeys.toggle_edit.as_deref())?;
    let copy_vendor = parse_optional(hotkeys.copy_vendor.as_deref())?;
    let read_xp = parse_optional(hotkeys.read_xp.as_deref())?;
    let labels: Vec<&str> = [&toggle_overlay, &toggle_edit, &copy_vendor, &read_xp]
        .into_iter()
        .flatten()
        .map(|chord| chord.label.as_str())
        .collect();
    for (idx, label) in labels.iter().enumerate() {
        if labels[idx + 1..].contains(label) {
            return Err(format!(
                "{label} is assigned to more than one overlay hotkey."
            ));
        }
    }
    Ok(OverlayHotkeys {
        toggle_overlay: toggle_overlay.map(|c| c.label),
        toggle_edit: toggle_edit.map(|c| c.label),
        copy_vendor: copy_vendor.map(|c| c.label),
        read_xp: read_xp.map(|c| c.label),
    })
}

pub fn errors() -> BTreeMap<String, String> {
    LAST_ERRORS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

fn set_errors(next: BTreeMap<String, String>) {
    *LAST_ERRORS.lock().unwrap_or_else(PoisonError::into_inner) = next;
}

pub fn sync(app: &AppHandle, hotkeys: &OverlayHotkeys) -> BTreeMap<String, String> {
    let mut errs = BTreeMap::new();
    let mut chord = |key: &str, raw: Option<&String>| match parse_optional(raw.map(String::as_str))
    {
        Ok(val) => val,
        Err(err) => {
            errs.insert(key.to_owned(), err);
            None
        }
    };
    let desired = DesiredChords {
        toggle_overlay: chord("toggleOverlay", hotkeys.toggle_overlay.as_ref()),
        toggle_edit: chord("toggleEdit", hotkeys.toggle_edit.as_ref()),
        copy_vendor: chord("copyVendor", hotkeys.copy_vendor.as_ref()),
        read_xp: chord("readXp", hotkeys.read_xp.as_ref()),
    };
    let os_errors = apply_os_hotkeys(app, desired, !home::is_isolated());
    for (key, value) in os_errors {
        errs.entry(key).or_insert(value);
    }
    set_errors(errs.clone());
    errs
}

pub fn stop() {
    stop_os_thread();
}

#[cfg(windows)]
fn dispatch_hotkey(app: &AppHandle, id: i32) {
    let workspace = app.state::<Workspace>();
    match id {
        ID_TOGGLE_OVERLAY => {
            if let Ok(current) = workspace.load_overlay()
                && let Ok(saved) = workspace.set_overlay_visible(!current.visible)
            {
                let saved = state::apply_overlay_now(app, saved.clone()).unwrap_or(saved);
                let _ = app.emit("wayofexile:overlay", &saved);
                let _ = state::publish(app);
            }
        }
        ID_TOGGLE_EDIT => {
            if let Ok(base) = workspace.load_overlay() {
                let mut current = base.clone();
                current.edit_mode = !current.edit_mode;
                if current.edit_mode {
                    current.visible = true;
                }
                if let Ok(saved) = workspace.set_overlay_config(current, Some(&base)) {
                    let saved = state::apply_overlay_now(app, saved.clone()).unwrap_or(saved);
                    let _ = app.emit("wayofexile:overlay", &saved);
                    let _ = state::publish(app);
                }
            }
        }
        ID_COPY_VENDOR => {
            if let Ok(snap) = state::snapshot(app) {
                let message = match snap
                    .active_build
                    .as_ref()
                    .and_then(|build| build.vendor_regexes.first())
                {
                    Some(regex) if clipboard::write_text(Some(app), &regex.pattern) => {
                        "Vendor regex copied"
                    }
                    Some(_) => "Could not copy vendor regex",
                    None => "No vendor regex for current build",
                };
                let _ = app.emit("wayofexile:hotkey-toast", message);
            }
        }
        ID_READ_XP => {
            let message = xp_reader::read_on_press(app);
            let _ = app.emit("wayofexile:hotkey-toast", message);
        }
        _ => {}
    }
}

#[cfg(windows)]
mod platform_hotkey {
    use std::collections::BTreeMap;
    use std::sync::{Mutex, PoisonError, mpsc};
    use std::time::Duration;

    use tauri::AppHandle;
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        MOD_NOREPEAT, RegisterHotKey, UnregisterHotKey,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetMessageW, MSG, PM_NOREMOVE, PeekMessageW, PostThreadMessageW, WM_APP, WM_HOTKEY, WM_QUIT,
    };

    use super::{
        Chord, DesiredChords, ID_COPY_VENDOR, ID_READ_XP, ID_TOGGLE_EDIT, ID_TOGGLE_OVERLAY,
        dispatch_hotkey,
    };

    const ERROR_HOTKEY_ALREADY_REGISTERED: u32 = 1409;
    const WM_SYNC: u32 = WM_APP + 1;
    const ANSWER_TIMEOUT: Duration = Duration::from_secs(3);

    struct SyncRequest {
        desired: DesiredChords,
        register: bool,
        reply: mpsc::Sender<BTreeMap<String, String>>,
    }

    static THREAD_ID: Mutex<Option<u32>> = Mutex::new(None);
    static ACTIVE: Mutex<Vec<i32>> = Mutex::new(Vec::new());
    static PENDING: Mutex<Option<SyncRequest>> = Mutex::new(None);
    static SYNC_LOCK: Mutex<()> = Mutex::new(());

    fn error_all(desired: &DesiredChords, msg: &str) -> BTreeMap<String, String> {
        let mut errs = BTreeMap::new();
        if desired.toggle_overlay.is_some() {
            errs.insert("toggleOverlay".to_owned(), msg.to_owned());
        }
        if desired.toggle_edit.is_some() {
            errs.insert("toggleEdit".to_owned(), msg.to_owned());
        }
        if desired.copy_vendor.is_some() {
            errs.insert("copyVendor".to_owned(), msg.to_owned());
        }
        if desired.read_xp.is_some() {
            errs.insert("readXp".to_owned(), msg.to_owned());
        }
        errs
    }

    fn register_one(id: i32, chord: &Chord) -> Result<(), String> {
        // SAFETY: registering a thread-bound hotkey with a null HWND belongs to this message-loop thread.
        let ok = unsafe {
            RegisterHotKey(
                std::ptr::null_mut(),
                id,
                chord.mods | MOD_NOREPEAT,
                chord.vk,
            )
        };
        if ok != 0 {
            return Ok(());
        }
        // SAFETY: reads the calling thread's Win32 error immediately after RegisterHotKey failed.
        let code = unsafe { GetLastError() };
        if code == ERROR_HOTKEY_ALREADY_REGISTERED {
            Err(format!("{} is already used by another app.", chord.label))
        } else {
            Err(format!(
                "Windows could not register {} (error {code}).",
                chord.label
            ))
        }
    }

    fn unregister_all() {
        ACTIVE
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
        for id in [
            ID_TOGGLE_OVERLAY,
            ID_TOGGLE_EDIT,
            ID_COPY_VENDOR,
            ID_READ_XP,
        ] {
            // SAFETY: unregisters hotkeys owned by this thread; missing IDs are a harmless no-op.
            unsafe {
                UnregisterHotKey(std::ptr::null_mut(), id);
            }
        }
    }

    fn apply_on_thread(desired: &DesiredChords, register: bool) -> BTreeMap<String, String> {
        unregister_all();
        let mut errs = BTreeMap::new();
        let mut active = Vec::new();
        let slots = [
            (ID_TOGGLE_OVERLAY, "toggleOverlay", &desired.toggle_overlay),
            (ID_TOGGLE_EDIT, "toggleEdit", &desired.toggle_edit),
            (ID_COPY_VENDOR, "copyVendor", &desired.copy_vendor),
            (ID_READ_XP, "readXp", &desired.read_xp),
        ];
        for (id, key, chord) in slots {
            let Some(chord) = chord else {
                continue;
            };
            match if register {
                register_one(id, chord)
            } else {
                Ok(())
            } {
                Ok(()) => active.push(id),
                Err(err) => {
                    errs.insert(key.to_owned(), err);
                }
            }
        }
        *ACTIVE.lock().unwrap_or_else(PoisonError::into_inner) = active;
        errs
    }

    fn ensure_thread(app: &AppHandle) -> Option<u32> {
        let mut guard = THREAD_ID.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(tid) = *guard {
            return Some(tid);
        }
        let (tx, rx) = mpsc::channel();
        let handle = app.clone();
        let spawned = std::thread::Builder::new()
            .name("wayofexile-hotkeys".to_owned())
            .spawn(move || {
                // SAFETY: Win32 MSG is a plain-old-data C struct where all-zero is valid.
                let mut msg: MSG = unsafe { std::mem::zeroed() };
                // SAFETY: forces Win32 to create this thread's message queue before signalling its ID.
                unsafe {
                    PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
                }
                // SAFETY: returns the Win32 thread identifier of the current thread.
                let tid = unsafe { GetCurrentThreadId() };
                let _ = tx.send(tid);
                loop {
                    // SAFETY: blocks on this thread's own message queue until WM_QUIT or error.
                    let status = unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) };
                    if status <= 0 {
                        break;
                    }
                    match msg.message {
                        WM_SYNC => {
                            let req = PENDING
                                .lock()
                                .unwrap_or_else(PoisonError::into_inner)
                                .take();
                            if let Some(req) = req {
                                let errs = apply_on_thread(&req.desired, req.register);
                                let _ = req.reply.send(errs);
                            }
                        }
                        WM_HOTKEY => {
                            let id = msg.wParam as i32;
                            if !ACTIVE
                                .lock()
                                .unwrap_or_else(PoisonError::into_inner)
                                .contains(&id)
                            {
                                continue;
                            }
                            let app_for_dispatch = handle.clone();
                            let _ = std::thread::Builder::new()
                                .name("wayofexile-hotkey-run".to_owned())
                                .spawn(move || dispatch_hotkey(&app_for_dispatch, id));
                        }
                        _ => {}
                    }
                }
                unregister_all();
            });
        if spawned.is_err() {
            return None;
        }
        let tid = rx.recv_timeout(ANSWER_TIMEOUT).ok()?;
        *guard = Some(tid);
        Some(tid)
    }

    pub fn apply(
        app: &AppHandle,
        desired: DesiredChords,
        register: bool,
    ) -> BTreeMap<String, String> {
        let _sync_guard = SYNC_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        let any = desired.toggle_overlay.is_some()
            || desired.toggle_edit.is_some()
            || desired.copy_vendor.is_some()
            || desired.read_xp.is_some();
        let tid = if any {
            ensure_thread(app)
        } else {
            *THREAD_ID.lock().unwrap_or_else(PoisonError::into_inner)
        };
        let Some(tid) = tid else {
            return if any {
                error_all(&desired, "The hotkey listener could not start.")
            } else {
                BTreeMap::new()
            };
        };
        let (tx, rx) = mpsc::channel();
        let fallback_desired = desired.clone();
        *PENDING.lock().unwrap_or_else(PoisonError::into_inner) = Some(SyncRequest {
            desired,
            register,
            reply: tx,
        });
        // SAFETY: posts our private WM_SYNC message to the hotkey thread's active message queue.
        let posted = unsafe { PostThreadMessageW(tid, WM_SYNC, 0, 0) };
        if posted == 0 {
            let _ = PENDING
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take();
            return error_all(
                &fallback_desired,
                "Windows did not accept the hotkey registration request.",
            );
        }
        rx.recv_timeout(ANSWER_TIMEOUT).unwrap_or_else(|_| {
            let _ = PENDING
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take();
            error_all(
                &fallback_desired,
                "Windows did not answer the hotkey registration request.",
            )
        })
    }

    pub fn stop() {
        let tid = THREAD_ID
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(tid) = tid {
            // SAFETY: signals the hotkey message loop thread to exit and unregister hotkeys.
            unsafe {
                PostThreadMessageW(tid, WM_QUIT, 0, 0);
            }
        }
    }
}

#[cfg(windows)]
fn apply_os_hotkeys(
    app: &AppHandle,
    desired: DesiredChords,
    register: bool,
) -> BTreeMap<String, String> {
    platform_hotkey::apply(app, desired, register)
}

#[cfg(windows)]
fn stop_os_thread() {
    platform_hotkey::stop();
}

#[cfg(not(windows))]
fn apply_os_hotkeys(
    _app: &AppHandle,
    _desired: DesiredChords,
    _register: bool,
) -> BTreeMap<String, String> {
    BTreeMap::new()
}

#[cfg(not(windows))]
fn stop_os_thread() {}
