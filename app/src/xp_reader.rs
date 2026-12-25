use std::sync::atomic::{AtomicU32, Ordering};

static READS: AtomicU32 = AtomicU32::new(0);

pub fn reads() -> u32 {
    READS.load(Ordering::Acquire)
}

#[cfg(windows)]
pub use imp::read_on_press;

#[cfg(windows)]
mod imp {
    use std::sync::{Mutex, PoisonError};

    use tauri::{AppHandle, Manager};
    use wayofexile_core::Workspace;
    use wayofexile_core::model::CharacterConfidence;
    use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, ClientToScreen,
        CreateCompatibleBitmap, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC,
        GetDIBits, HDC, ReleaseDC, SRCCOPY, SelectObject,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcessId, OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetClientRect, GetForegroundWindow, GetWindowRect,
        GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    };
    use windows_sys::core::BOOL;

    use super::READS;
    use crate::home;
    use crate::xp_bar::{self, Outcome, Rect, Strip};
    use crate::{state, watch};

    const GAME_CLASS: &str = "POEWindowClass";
    const GAME_TITLE: &str = "Path of Exile 2";
    const GAME_IMAGE_PREFIX: &str = "pathofexile";
    const MAX_LEVEL: u8 = 100;
    const NOT_IN_FRONT: &str =
        "Path of Exile 2 is not in front. Click the game and press again. Nothing changed.";

    static READING: Mutex<()> = Mutex::new(());

    fn wide_text(buf: &[u16], len: i32) -> String {
        let len = usize::try_from(len).unwrap_or(0).min(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    fn class_name(window: HWND) -> String {
        let mut buf = [0_u16; 64];
        // SAFETY: buf is a live writable buffer and its length is passed in UTF-16 units.
        let len = unsafe { GetClassNameW(window, buf.as_mut_ptr(), buf.len() as i32) };
        wide_text(&buf, len)
    }

    fn title(window: HWND) -> String {
        let mut buf = [0_u16; 64];
        // SAFETY: buf is a live writable buffer and its length is passed in UTF-16 units.
        let len = unsafe { GetWindowTextW(window, buf.as_mut_ptr(), buf.len() as i32) };
        wide_text(&buf, len)
    }

    fn owner_pid(window: HWND) -> u32 {
        let mut pid = 0_u32;
        // SAFETY: pid points to a live u32 for the call.
        unsafe { GetWindowThreadProcessId(window, &mut pid) };
        pid
    }

    fn image_name(pid: u32) -> Option<String> {
        // SAFETY: asks only for the limited query right that reading an image name needs.
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return None;
        }
        let mut buf = [0_u16; 1024];
        let mut len = buf.len() as u32;
        // SAFETY: process is the handle opened above; buf and len describe a live writable buffer.
        let ok = unsafe {
            QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len)
        };
        // SAFETY: process was returned by OpenProcess above and is not used after this.
        unsafe { CloseHandle(process) };
        if ok == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..(len as usize).min(buf.len())]);
        path.rsplit(['\\', '/']).next().map(str::to_owned)
    }

    fn is_game(window: HWND) -> bool {
        if window.is_null() || class_name(window) != GAME_CLASS || title(window) != GAME_TITLE {
            return false;
        }
        image_name(owner_pid(window)).is_some_and(|name| {
            let image = std::path::Path::new(&name);
            name.to_ascii_lowercase().starts_with(GAME_IMAGE_PREFIX)
                && image
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        })
    }

    unsafe extern "system" fn first_other_window(window: HWND, found: LPARAM) -> BOOL {
        // SAFETY: GetCurrentProcessId has no preconditions.
        let own = unsafe { GetCurrentProcessId() };
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        // SAFETY: window comes from EnumWindows and rect is a live RECT.
        let shown =
            unsafe { IsWindowVisible(window) != 0 && GetWindowRect(window, &mut rect) != 0 };
        if !shown || rect.right <= rect.left || rect.bottom <= rect.top || owner_pid(window) == own
        {
            return 1;
        }
        // SAFETY: found is the address of the HWND slot passed by top_window, alive for the whole EnumWindows call.
        unsafe { *(found as *mut HWND) = window };
        0
    }

    fn top_window() -> HWND {
        let mut found: HWND = std::ptr::null_mut();
        // SAFETY: the callback writes at most once into `found`, which outlives the call.
        unsafe { EnumWindows(Some(first_other_window), &raw mut found as LPARAM) };
        found
    }

    fn window_in_front() -> HWND {
        if home::is_isolated() {
            top_window()
        } else {
            // SAFETY: GetForegroundWindow has no preconditions.
            unsafe { GetForegroundWindow() }
        }
    }

    struct ScreenDc {
        window: HWND,
        dc: HDC,
    }

    impl ScreenDc {
        fn open(window: HWND) -> Option<Self> {
            // SAFETY: a null window asks for the screen; a game window asks for its client area.
            let dc = unsafe { GetDC(window) };
            (!dc.is_null()).then_some(Self { window, dc })
        }
    }

    impl Drop for ScreenDc {
        fn drop(&mut self) {
            // SAFETY: dc came from GetDC for this same window and is released once.
            unsafe { ReleaseDC(self.window, self.dc) };
        }
    }

    fn capture(source: HWND, origin: POINT, rect: Rect) -> Option<Vec<u8>> {
        let screen = ScreenDc::open(source)?;
        // SAFETY: screen.dc is a live device context for the duration of this function.
        let memory = unsafe { CreateCompatibleDC(screen.dc) };
        if memory.is_null() {
            return None;
        }
        // SAFETY: screen.dc is live and the size is the small strip being read.
        let bitmap = unsafe { CreateCompatibleBitmap(screen.dc, rect.width, rect.height) };
        let mut pixels = vec![0_u8; usize::try_from(rect.width * rect.height * 4).ok()?];
        let copied = !bitmap.is_null() && {
            // SAFETY: memory and bitmap were created above and are live.
            let previous = unsafe { SelectObject(memory, bitmap) };
            // SAFETY: both DCs are live; the source rectangle is the strip in the source's coordinates.
            let ok = unsafe {
                BitBlt(
                    memory,
                    0,
                    0,
                    rect.width,
                    rect.height,
                    screen.dc,
                    origin.x + rect.left,
                    origin.y + rect.top,
                    SRCCOPY | CAPTUREBLT,
                )
            } != 0;
            // SAFETY: restores the bitmap that was selected into memory before.
            unsafe { SelectObject(memory, previous) };
            ok
        };
        let read = copied && {
            let mut info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: rect.width,
                    biHeight: -rect.height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [windows_sys::Win32::Graphics::Gdi::RGBQUAD {
                    rgbBlue: 0,
                    rgbGreen: 0,
                    rgbRed: 0,
                    rgbReserved: 0,
                }],
            };
            // SAFETY: pixels holds width*height 32-bit pixels, matching the top-down header passed with it.
            let rows = unsafe {
                GetDIBits(
                    memory,
                    bitmap,
                    0,
                    rect.height as u32,
                    pixels.as_mut_ptr().cast(),
                    &mut info,
                    DIB_RGB_COLORS,
                )
            };
            rows == rect.height
        };
        // SAFETY: bitmap and memory were created above, are no longer selected, and are freed once.
        unsafe {
            if !bitmap.is_null() {
                DeleteObject(bitmap);
            }
            DeleteDC(memory);
        }
        read.then_some(pixels)
    }

    fn read_game(window: HWND) -> Result<f64, &'static str> {
        let mut client = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        // SAFETY: window was checked above and client is a live RECT.
        let sized = unsafe { IsIconic(window) == 0 && GetClientRect(window, &mut client) != 0 };
        if !sized {
            return Err(NOT_IN_FRONT);
        }
        let (width, height) = (client.right - client.left, client.bottom - client.top);
        let Some(rect) = xp_bar::strip_rect(width, height) else {
            return Err("The game window is too small to read. Nothing changed.");
        };
        let (source, origin) = if home::is_isolated() {
            (window, POINT { x: 0, y: 0 })
        } else {
            let mut origin = POINT { x: 0, y: 0 };
            // SAFETY: window is a live window handle and origin is a live POINT.
            if unsafe { ClientToScreen(window, &mut origin) } == 0 {
                return Err(NOT_IN_FRONT);
            }
            (std::ptr::null_mut(), origin)
        };
        let Some(pixels) = capture(source, origin, rect) else {
            return Err("Windows did not give a picture of the game. Nothing changed.");
        };
        READS.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        let outcome = xp_bar::read(
            &Strip {
                rect,
                bgra: &pixels,
            },
            width,
            height,
        );
        drop(pixels);
        match outcome {
            Outcome::Percent(percent) => Ok((percent * 10.0).round() / 10.0),
            Outcome::Full => Err("The XP bar looks full. Nothing changed."),
            Outcome::Black => Err(
                "The game picture is black. Exclusive fullscreen cannot be read; use windowed or windowed fullscreen. Nothing changed.",
            ),
            Outcome::NotFound => Err("XP bar not found. Nothing changed."),
            Outcome::Unsure => Err("Could not read the XP bar clearly. Nothing changed."),
        }
    }

    pub fn read_on_press(app: &AppHandle) -> String {
        let _one_at_a_time = READING.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = watch::ingest_and_publish(app, false);
        let workspace = app.state::<Workspace>();
        let Ok(run) = workspace.run_state() else {
            return "No character or level yet. Nothing changed.".to_owned();
        };
        let character = run.character_name.as_deref().map(str::trim).filter(|name| {
            !name.is_empty() && run.character_confidence != CharacterConfidence::None
        });
        let (Some(level), Some(character)) = (run.level, character) else {
            return "No character or level yet. Nothing changed.".to_owned();
        };
        if level >= MAX_LEVEL {
            return "Level 100 has no XP bar to read. Nothing changed.".to_owned();
        }
        let window = window_in_front();
        if !is_game(window) {
            return NOT_IN_FRONT.to_owned();
        }
        let percent = match read_game(window) {
            Ok(percent) => percent,
            Err(reason) => return reason.to_owned(),
        };
        let _ = watch::ingest_and_publish(app, false);
        let unchanged = workspace
            .run_state()
            .is_ok_and(|now| (now.level, now.xp_level_deaths) == (run.level, run.xp_level_deaths));
        if !unchanged {
            return "You died or levelled up during the reading. Press again. Nothing changed."
                .to_owned();
        }
        match workspace.set_experience(character, level, Some(percent)) {
            Ok(()) => {
                let _ = state::publish(app);
                format!("XP set to {percent:.1}%")
            }
            Err(err) => format!("{err} Nothing changed."),
        }
    }
}
