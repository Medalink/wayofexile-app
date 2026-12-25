use std::path::Path;

use crate::home;

#[cfg(windows)]
pub(crate) fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
pub fn claim_instance(settings_dir: &Path) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError};
    use windows_sys::Win32::System::Threading::CreateMutexW;

    let resolved = settings_dir
        .canonicalize()
        .unwrap_or_else(|_| settings_dir.to_path_buf());
    let key = resolved
        .to_string_lossy()
        .to_lowercase()
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
    let name = wide(&format!("Local\\wayofexile-app-{key:016x}"));
    // SAFETY: null security attributes are allowed and `name` is a NUL-terminated wide string that outlives the call.
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    // SAFETY: GetLastError has no preconditions and is read right after the call that set it.
    let existed = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    if handle.is_null() || !existed {
        return true;
    }
    // SAFETY: `handle` is the valid handle CreateMutexW just returned and is not used again.
    unsafe { CloseHandle(handle) };
    false
}

#[cfg(windows)]
pub fn focus_existing() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, IsIconic, SW_RESTORE, SetForegroundWindow, ShowWindow,
    };

    let title = wide("Way of Exile");
    // SAFETY: a null class is allowed and `title` is a NUL-terminated wide string that outlives the call.
    let window = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
    if window.is_null() {
        return;
    }
    // SAFETY: `window` was just found; both calls fail harmlessly if it has closed since.
    unsafe {
        if IsIconic(window) != 0 {
            ShowWindow(window, SW_RESTORE);
        }
        SetForegroundWindow(window);
    }
}

#[cfg(windows)]
fn show_fatal(text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};

    let title = wide("Way of Exile");
    let body = wide(text);
    // SAFETY: a null owner window is allowed and both strings are NUL-terminated wide strings that outlive the call.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            body.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        )
    };
}

#[cfg(not(windows))]
pub fn claim_instance(_settings_dir: &Path) -> bool {
    true
}

#[cfg(not(windows))]
pub fn focus_existing() {}

#[cfg(not(windows))]
fn show_fatal(text: &str) {
    use std::io::Write;

    let _ = writeln!(std::io::stderr(), "{text}");
}

pub fn report_fatal(text: &str) {
    match home::dir() {
        Some(home) => {
            let _ = std::fs::write(home.join("startup-error.txt"), text);
        }
        None => show_fatal(text),
    }
}
