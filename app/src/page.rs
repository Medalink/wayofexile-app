use std::sync::{Mutex, PoisonError};

use wayofexile_core::model::PageLink;
use wayofexile_core::page_link;

use crate::home;

static OPENED_IN_ISOLATED_HOME: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn opened() -> Vec<String> {
    OPENED_IN_ISOLATED_HOME
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

pub fn open(saved: Option<PageLink>, missing: &str) -> Result<(), String> {
    let saved = saved.ok_or_else(|| missing.to_owned())?;
    let url = page_link::checked(&saved.url).map_err(|err| err.to_string())?;
    if home::is_isolated() {
        OPENED_IN_ISOLATED_HOME
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(url);
        return Ok(());
    }
    open_in_browser(&url)
}

#[cfg(windows)]
fn open_in_browser(url: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let verb = crate::platform::wide("open");
    let file = crate::platform::wide(url);
    // SAFETY: verb and file are NUL-terminated UTF-16 buffers that outlive the call; the other pointers are null as allowed.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result as usize > 32 {
        Ok(())
    } else {
        Err("Windows could not open the page in your browser.".to_owned())
    }
}

#[cfg(not(windows))]
fn open_in_browser(_url: &str) -> Result<(), String> {
    Err("Opening pages needs Windows.".to_owned())
}
