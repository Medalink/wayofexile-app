use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager};
use wayofexile_core::model::AppSnapshot;
use wayofexile_core::{Workspace, client_log_path};

use crate::{build_import, pob_engine, state};

static ACTIVE: AtomicBool = AtomicBool::new(false);
static SETTLED: AtomicBool = AtomicBool::new(false);

pub fn is_active() -> bool {
    ACTIVE.load(Ordering::Acquire)
}

pub fn settled() -> bool {
    SETTLED.load(Ordering::Acquire)
}

struct LogMark {
    path: PathBuf,
    len: u64,
    modified: Option<std::time::SystemTime>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum Source {
    Log,
    Builds,
}

struct Context {
    character: Option<String>,
    build: Option<String>,
}

impl Context {
    fn now(workspace: &Workspace) -> Self {
        Self {
            character: workspace.active_character_key().ok(),
            build: workspace.active_build().ok().flatten().map(|b| b.id),
        }
    }
}

fn publish_changes(app: &AppHandle, before: &Context) -> Result<AppSnapshot, String> {
    let after = Context::now(&app.state::<Workspace>());
    let context_changed = before.character != after.character || before.build != after.build;
    if context_changed {
        pob_engine::invalidate_state(app);
    }
    let published = state::publish(app);
    if context_changed {
        pob_engine::trigger_background_calc(app);
    }
    if let Ok(snapshot) = &published
        && let Some(level) = snapshot.run.level
        && snapshot.run.character_confidence
            == wayofexile_core::model::CharacterConfidence::Confirmed
        && snapshot.linked_poeninja_url.is_some()
    {
        let in_safe = snapshot.run.in_town
            || snapshot
                .run
                .area_id
                .as_deref()
                .is_some_and(|id| id.contains("Hideout"));
        let in_map = snapshot.run.map_runs.iter().any(|run| run.active) && !in_safe;
        build_import::maybe_refresh_linked_on_level_up(app, level, in_safe, in_map);
    }
    published
}

pub fn ingest_and_publish(app: &AppHandle, force: bool) -> Result<Option<AppSnapshot>, String> {
    let workspace = app.state::<Workspace>();
    let before = Context::now(&workspace);
    let report = workspace.ingest_now().map_err(state::text)?;
    if force || report.reset || report.lines_read > 0 {
        publish_changes(app, &before).map(Some)
    } else {
        Ok(None)
    }
}

fn sync(app: &AppHandle, mark: &mut Option<LogMark>, force: bool) {
    let workspace = app.state::<Workspace>();
    let Ok(settings) = workspace.load_settings() else {
        return;
    };
    if settings.watch
        && let Some(path) = client_log_path(&settings)
        && let Ok(meta) = fs::metadata(&path)
    {
        let len = meta.len();
        let modified = meta.modified().ok();
        if mark.as_ref().is_none_or(|known| {
            known.path != path || known.len != len || known.modified != modified
        }) && ingest_and_publish(app, force).is_ok()
        {
            *mark = Some(LogMark {
                path,
                len,
                modified,
            });
            return;
        }
    }
    if force {
        let _ = publish_changes(app, &Context::now(&workspace));
    }
}

pub fn start(app: AppHandle) {
    std::thread::spawn(move || run(&app));
}

#[cfg(windows)]
use windows_loop::run;
#[cfg(windows)]
pub use windows_loop::wake;

#[cfg(windows)]
mod windows_loop {
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    use tauri::{AppHandle, Manager};
    use wayofexile_core::model::Settings;
    use wayofexile_core::{Workspace, client_log_path};
    use windows_sys::Win32::Foundation::{
        FALSE, HANDLE, INVALID_HANDLE_VALUE, TRUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
        FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, INFINITE, SetEvent, WaitForMultipleObjects,
    };

    use super::{ACTIVE, LogMark, SETTLED, Source, sync};

    const SETTLE: Duration = Duration::from_millis(250);
    const POLL_MS: u32 = 1_500;
    const RECHECK_MS: u32 = 30_000;
    const RECHECK: Duration = Duration::from_millis(RECHECK_MS as u64);
    const FAILED_WAIT: Duration = Duration::from_secs(1);

    static WAKE: OnceLock<usize> = OnceLock::new();

    fn watched_dirs(settings: &Settings) -> Vec<(Source, PathBuf)> {
        let mut dirs = Vec::new();
        if let Some(game) = &settings.game_dir {
            dirs.push((Source::Log, PathBuf::from(game).join("logs")));
        }
        if let Some(docs) = &settings.docs_dir {
            dirs.push((Source::Builds, PathBuf::from(docs).join("BuildPlanner")));
        }
        if let Some(pob) = &settings.pob_dir {
            dirs.push((Source::Builds, PathBuf::from(pob)));
        }
        dirs
    }

    fn wake_handle() -> HANDLE {
        *WAKE.get_or_init(|| {
            // SAFETY: null attributes and name are allowed; the auto-reset event lives for the whole process.
            unsafe { CreateEventW(std::ptr::null(), FALSE, FALSE, std::ptr::null()) as usize }
        }) as HANDLE
    }

    pub fn wake() {
        // SAFETY: the handle is the process-lifetime event from wake_handle.
        unsafe { SetEvent(wake_handle()) };
    }

    fn watch_dir(dir: &Path) -> Option<HANDLE> {
        use std::os::windows::ffi::OsStrExt;

        let wide: Vec<u16> = dir
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: `wide` is a NUL-terminated path that outlives the call; failure returns INVALID_HANDLE_VALUE, checked below.
        let handle = unsafe {
            FindFirstChangeNotificationW(
                wide.as_ptr(),
                TRUE,
                FILE_NOTIFY_CHANGE_LAST_WRITE
                    | FILE_NOTIFY_CHANGE_FILE_NAME
                    | FILE_NOTIFY_CHANGE_SIZE,
            )
        };
        (handle != INVALID_HANDLE_VALUE && !handle.is_null()).then_some(handle)
    }

    pub fn run(app: &AppHandle) {
        let mut mark: Option<LogMark> = None;
        loop {
            let settings = app.state::<Workspace>().load_settings().unwrap_or_default();
            let mut notes: Vec<(Source, HANDLE)> = Vec::new();
            let mut missing = false;
            if settings.watch {
                for (source, dir) in watched_dirs(&settings) {
                    match watch_dir(&dir) {
                        Some(handle) => notes.push((source, handle)),
                        None => missing = true,
                    }
                }
            }
            let armed = notes.iter().any(|(source, _)| *source == Source::Log);
            let was_armed = ACTIVE.swap(armed, Ordering::AcqRel);
            let armed_at = Instant::now();
            sync(app, &mut mark, was_armed != armed);
            SETTLED.store(true, Ordering::Release);

            let polling = armed && client_log_path(&settings).is_some_and(|log| log.is_file());
            let timeout = if polling {
                POLL_MS
            } else if missing {
                RECHECK_MS
            } else {
                INFINITE
            };
            let mut handles = vec![wake_handle()];
            handles.extend(notes.iter().map(|(_, handle)| *handle));
            loop {
                // SAFETY: `handles` holds the wake event and at most three open notification handles, and outlives the wait.
                let result = unsafe {
                    WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), FALSE, timeout)
                };
                let index = result.wrapping_sub(WAIT_OBJECT_0) as usize;
                if result == WAIT_TIMEOUT {
                    sync(app, &mut mark, false);
                    if missing && armed_at.elapsed() >= RECHECK {
                        break;
                    }
                    continue;
                }
                if index == 0 {
                    break;
                }
                let Some(&(source, note)) = notes.get(index - 1) else {
                    std::thread::sleep(FAILED_WAIT);
                    break;
                };
                std::thread::sleep(SETTLE);
                // SAFETY: `note` is an open change notification from `notes`.
                unsafe { FindNextChangeNotification(note) };
                sync(app, &mut mark, source == Source::Builds);
            }
            for (_, note) in notes {
                // SAFETY: each notification was opened by watch_dir and is closed once, here.
                unsafe { FindCloseChangeNotification(note) };
            }
        }
    }
}

#[cfg(not(windows))]
pub fn wake() {}

#[cfg(not(windows))]
fn run(app: &AppHandle) {
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    const POLL: Duration = Duration::from_secs(2);

    let mut mark: Option<LogMark> = None;
    loop {
        let armed = app
            .state::<Workspace>()
            .load_settings()
            .is_ok_and(|settings| {
                settings.watch && client_log_path(&settings).is_some_and(|log| log.is_file())
            });
        let was_armed = ACTIVE.swap(armed, Ordering::AcqRel);
        sync(app, &mut mark, was_armed != armed);
        SETTLED.store(true, Ordering::Release);
        std::thread::sleep(POLL);
    }
}
