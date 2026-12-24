#[cfg(windows)]
mod imp {
    use std::time::Duration;

    use tauri::{AppHandle, Manager};
    use wayofexile_core::Workspace;
    use windows_sys::Win32::Foundation::{GlobalFree, HANDLE, HWND};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
        OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
    };

    use crate::{commands, home, pob_engine};

    const CF_UNICODETEXT: u32 = 13;
    const POLL: Duration = Duration::from_millis(400);
    const OPEN_RETRY: Duration = Duration::from_millis(15);
    const OPEN_TRIES: u32 = 5;
    const MAX_BYTES: usize = 256 * 1024;
    const ITEM_PREFIX: &str = "Item Class:";

    fn read_open_clipboard() -> Option<String> {
        // SAFETY: the caller holds the clipboard open, and the returned handle stays owned by the clipboard.
        let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if handle.is_null() {
            return None;
        }
        // SAFETY: `handle` is the global memory block the open clipboard returned.
        let bytes = unsafe { GlobalSize(handle) };
        if bytes == 0 || bytes > MAX_BYTES {
            return None;
        }
        // SAFETY: `handle` is a movable global memory block, locked here and unlocked below.
        let locked = unsafe { GlobalLock(handle) }.cast::<u16>().cast_const();
        if locked.is_null() {
            return None;
        }
        // SAFETY: the lock keeps `bytes` readable bytes at `locked` until GlobalUnlock, and the block is u16-aligned text.
        let units = unsafe { std::slice::from_raw_parts(locked, bytes / 2) };
        let end = units
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(units.len());
        let text = String::from_utf16_lossy(&units[..end]);
        // SAFETY: `handle` was locked above by this thread.
        unsafe { GlobalUnlock(handle) };
        Some(text)
    }

    pub fn read_text() -> Option<String> {
        for _ in 0..OPEN_TRIES {
            // SAFETY: a null owner window is allowed and ties the clipboard to the calling thread.
            if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
                let text = read_open_clipboard();
                // SAFETY: this thread opened the clipboard just above.
                unsafe { CloseClipboard() };
                return text;
            }
            std::thread::sleep(OPEN_RETRY);
        }
        None
    }

    fn alloc_unicode_block(text: &str) -> Option<HANDLE> {
        let units: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = units.len().saturating_mul(std::mem::size_of::<u16>());
        if bytes == 0 || bytes > MAX_BYTES {
            return None;
        }
        // SAFETY: GlobalAlloc returns null on OOM or a valid movable handle of `bytes` bytes.
        let mem = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes) };
        if mem.is_null() {
            return None;
        }
        // SAFETY: `mem` is a valid newly allocated movable block.
        let locked = unsafe { GlobalLock(mem) }.cast::<u16>();
        if locked.is_null() {
            // SAFETY: `mem` was allocated above and never transferred to the clipboard.
            unsafe { GlobalFree(mem) };
            return None;
        }
        // SAFETY: `locked` points to `units.len()` writable u16 elements inside the locked allocation.
        unsafe { std::ptr::copy_nonoverlapping(units.as_ptr(), locked, units.len()) };
        // SAFETY: `mem` was locked above by this thread.
        unsafe { GlobalUnlock(mem) };
        Some(mem)
    }

    fn owner_hwnd(app: Option<&AppHandle>) -> HWND {
        app.and_then(|handle| handle.get_webview_window("main"))
            .and_then(|window| window.hwnd().ok())
            .map_or(std::ptr::null_mut(), |hwnd| hwnd.0)
    }

    pub fn write_text(app: Option<&AppHandle>, text: &str) -> bool {
        if home::is_isolated() {
            return true;
        }
        let Some(mem) = alloc_unicode_block(text) else {
            return false;
        };
        let owner = owner_hwnd(app);
        for _ in 0..OPEN_TRIES {
            // SAFETY: `owner` is either null or the live main window HWND for this process.
            if unsafe { OpenClipboard(owner) } != 0 {
                // SAFETY: caller holds the clipboard open; EmptyClipboard takes no pointers.
                let emptied = unsafe { EmptyClipboard() } != 0;
                let set: HANDLE = if emptied {
                    // SAFETY: `mem` is a valid unlocked GMEM_MOVEABLE block containing NUL-terminated UTF-16 text.
                    unsafe { SetClipboardData(CF_UNICODETEXT, mem) }
                } else {
                    std::ptr::null_mut()
                };
                // SAFETY: this thread opened the clipboard just above.
                unsafe { CloseClipboard() };
                if set.is_null() {
                    // SAFETY: SetClipboardData did not take ownership of `mem`.
                    unsafe { GlobalFree(mem) };
                    return false;
                }
                return true;
            }
            std::thread::sleep(OPEN_RETRY);
        }
        // SAFETY: clipboard was never opened, so ownership of `mem` remains with this thread.
        unsafe { GlobalFree(mem) };
        false
    }

    fn grading_enabled(app: &AppHandle) -> bool {
        app.state::<Workspace>()
            .load_settings()
            .is_ok_and(|settings| settings.clipboard_grade)
    }

    pub fn start(app: AppHandle) {
        if home::is_isolated() {
            return;
        }
        std::thread::spawn(move || {
            // SAFETY: GetClipboardSequenceNumber has no preconditions.
            let mut last = unsafe { GetClipboardSequenceNumber() };
            loop {
                std::thread::sleep(POLL);
                // SAFETY: GetClipboardSequenceNumber has no preconditions.
                let now = unsafe { GetClipboardSequenceNumber() };
                if now == last {
                    continue;
                }
                last = now;
                if !grading_enabled(&app) {
                    continue;
                }
                if let Some(text) =
                    read_text().filter(|text| text.trim_start().starts_with(ITEM_PREFIX))
                {
                    let Some(parsed) = wayofexile_core::grader::parse_item(&text) else {
                        commands::clear_grade_and_bump_seq(&app);
                        commands::emit_grade_status(&app, "not-item", None);
                        let _ = crate::state::publish(&app);
                        continue;
                    };
                    if !wayofexile_core::grader::is_gradable_gear(&parsed.item_class) {
                        commands::clear_grade_and_bump_seq(&app);
                        commands::emit_grade_status(&app, "non-gear", None);
                        let _ = crate::state::publish(&app);
                        continue;
                    }
                    let seq = commands::next_grade_seq();
                    let pob_gen = pob_engine::current_generation(&app);
                    commands::remember_compare_raw(&text);
                    let workspace = app.state::<Workspace>();
                    let heuristic = workspace.grade_item_only(&text).ok().flatten();
                    if pob_engine::is_ready_for_compare(&app) {
                        let handle = app.clone();
                        let _ = std::thread::Builder::new()
                            .name("pob-clip-compare".to_owned())
                            .spawn(move || {
                                if !commands::is_grade_seq_current(seq)
                                    || pob_engine::current_generation(&handle) != pob_gen
                                {
                                    return;
                                }
                                let enriched =
                                    commands::apply_pob_enrichment(&handle, &text, heuristic);
                                if let Some(ref grade) = enriched.grade {
                                    let _ = commands::commit_grade_if_current(
                                        &handle, seq, pob_gen, grade, true,
                                    );
                                } else if commands::is_grade_seq_current(seq)
                                    && pob_engine::current_generation(&handle) == pob_gen
                                {
                                    commands::clear_grade_and_bump_seq(&handle);
                                    if !enriched.failed {
                                        commands::emit_grade_status(&handle, "non-gear", None);
                                    }
                                    let _ = crate::state::publish(&handle);
                                }
                            });
                    } else if let Some(ref grade) = heuristic {
                        let _ = commands::commit_grade_if_current(&app, seq, pob_gen, grade, true);
                    } else {
                        commands::clear_grade_and_bump_seq(&app);
                        let reason = commands::empty_grade_reason(&workspace, false);
                        commands::emit_grade_status(&app, reason, None);
                        let _ = crate::state::publish(&app);
                    }
                }
            }
        });
    }
}

#[cfg(windows)]
pub use imp::{read_text, start, write_text};

#[cfg(not(windows))]
pub fn read_text() -> Option<String> {
    None
}

#[cfg(not(windows))]
pub fn write_text(_app: Option<&tauri::AppHandle>, _text: &str) -> bool {
    false
}

#[cfg(not(windows))]
pub fn start(_app: tauri::AppHandle) {}
