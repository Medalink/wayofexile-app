use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, TryLockError};
use std::thread;
use std::time::{Duration, Instant};

use reqwest::Client;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use wayofexile_core::advice::{AdviceLoadMeta, AdviceLoadOptions, AdviceResponse, AdviceSection};
use wayofexile_core::model::{
    ActivePobXml, PobCalcOptions, PobCalcSummary, PobEngineStatus, PobItemImpact, SettingsPatch,
};
use wayofexile_core::pob_calc::WorkerResponse;
use wayofexile_core::pob_calc::normalize_boss_mode;
use wayofexile_core::{Workspace, builds, discover, import, pob_worker};

use crate::state::{publish, text};

const WORKER_FLAG: &str = "--pob-worker";
const SCRATCH_FLAG: &str = "--scratch";
const RELEASE_ENV: &str = "WAYOFEXILE_POB_RELEASE_BASE";
const RELEASE_DEFAULT: &str = "https://api.github.com";
const RELEASE_PATH: &str = "/repos/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases/latest";
const IDLE_ENV: &str = "WAYOFEXILE_POB_IDLE_SECS";
const IDLE_DEFAULT: Duration = Duration::from_secs(120);

const LOAD_TIMEOUT: Duration = Duration::from_secs(30);
const COMPARE_TIMEOUT: Duration = Duration::from_secs(8);
const QUIT_TIMEOUT: Duration = Duration::from_millis(500);
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(25);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RELEASE_JSON_BYTES: usize = 2 * 1024 * 1024;
const MAX_RUNTIME_DOWNLOAD_BYTES: usize = 220 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;

static WORKER_SEQ: AtomicU64 = AtomicU64::new(0);
static STATUS_REVISION: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
struct EngineCache {
    runtime_dir: Option<PathBuf>,
    runtime_version: Option<String>,
    loaded_xml_key: Option<String>,
    loaded_key: Option<String>,
    last_options: PobCalcOptions,
    advice_options: Option<AdviceLoadOptions>,
    advice_meta: Option<AdviceLoadMeta>,
    advice_summary: Option<PobCalcSummary>,
    last_summary: Option<PobCalcSummary>,
    last_error: Option<String>,
    calculating: bool,
    generation: u64,
}

struct WorkerHandle {
    seq: u64,
    runtime_dir: PathBuf,
    scratch_dir: PathBuf,
    child: Arc<Mutex<Option<Child>>>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    rx: Receiver<io::Result<String>>,
    last_used: Instant,
    _idle_timer: Option<Sender<()>>,
}

impl WorkerHandle {
    fn spawn(runtime_dir: &Path) -> Result<Self, String> {
        let exe = std::env::current_exe()
            .map_err(|err| format!("locating app executable for PoB2 worker: {err}"))?;
        let seq = WORKER_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
        let scratch_dir = std::env::temp_dir().join(format!(
            "wayofexile-pob-worker-{}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&scratch_dir).map_err(|err| {
            format!(
                "creating PoB2 worker scratch dir {}: {err}",
                scratch_dir.display()
            )
        })?;
        let mut cmd = Command::new(exe);
        cmd.arg(WORKER_FLAG)
            .arg(runtime_dir)
            .arg(SCRATCH_FLAG)
            .arg(&scratch_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        if std::env::var_os("WAYOFEXILE_POB_DEBUG").as_deref() == Some(OsStr::new("1")) {
            cmd.stderr(Stdio::inherit());
        } else {
            cmd.stderr(Stdio::null());
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::{
                BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW,
            };
            cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let _ = fs::remove_dir_all(&scratch_dir);
                return Err(format!("spawning PoB2 worker process: {err}"));
            }
        };
        let stdin = match child.stdin.take() {
            Some(stdin) => stdin,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = fs::remove_dir_all(&scratch_dir);
                return Err("PoB2 worker stdin pipe unavailable".to_owned());
            }
        };
        let stdout = match child.stdout.take() {
            Some(stdout) => stdout,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = fs::remove_dir_all(&scratch_dir);
                return Err("PoB2 worker stdout pipe unavailable".to_owned());
            }
        };
        let (tx, rx) = mpsc::channel();
        let spawn_reader = thread::Builder::new()
            .name("pob-worker-stdout".to_owned())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            let trimmed = line.trim_end_matches(['\r', '\n']).to_owned();
                            if !trimmed.is_empty() && tx.send(Ok(trimmed)).is_err() {
                                break;
                            }
                        }
                        Err(err) => {
                            let _ = tx.send(Err(err));
                            break;
                        }
                    }
                }
            });
        if let Err(err) = spawn_reader {
            let _ = child.kill();
            let _ = child.wait();
            let _ = fs::remove_dir_all(&scratch_dir);
            return Err(format!("starting PoB2 worker reader thread: {err}"));
        }
        Ok(Self {
            seq,
            runtime_dir: runtime_dir.to_path_buf(),
            scratch_dir,
            child: Arc::new(Mutex::new(Some(child))),
            stdin: Arc::new(Mutex::new(Some(stdin))),
            rx,
            last_used: Instant::now(),
            _idle_timer: None,
        })
    }

    fn stop_when_idle(mut self, app: &AppHandle) -> Self {
        let (timer, wake) = mpsc::channel();
        let app = app.clone();
        let seq = self.seq;
        let started = thread::Builder::new()
            .name("pob-worker-idle".to_owned())
            .spawn(move || stop_idle_worker(&app, seq, &wake));
        if started.is_ok() {
            self._idle_timer = Some(timer);
        }
        self
    }

    fn kill_and_wait(&self) {
        let child = self
            .child
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = self
            .stdin
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
    }

    fn write_line_with_deadline(&self, line: String, deadline: Instant) -> Result<(), String> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            self.kill_and_wait();
            return Err("PoB2 worker timed out before sending request".to_owned());
        }
        let stdin_arc = Arc::clone(&self.stdin);
        let (tx, rx) = mpsc::channel();
        thread::Builder::new()
            .name("pob-worker-write".to_owned())
            .spawn(move || {
                let mut slot = stdin_arc.lock().unwrap_or_else(PoisonError::into_inner);
                let res = match slot.as_mut() {
                    Some(stdin) => stdin
                        .write_all(line.as_bytes())
                        .and_then(|()| stdin.flush()),
                    None => Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "PoB2 worker stdin closed",
                    )),
                };
                let _ = tx.send(res);
            })
            .map_err(|err| format!("starting PoB2 worker writer thread: {err}"))?;
        match rx.recv_timeout(remaining) {
            Ok(Ok(())) => Ok(()),
            Ok(Err(err)) => Err(format!("writing PoB2 worker request: {err}")),
            Err(RecvTimeoutError::Timeout) => {
                self.kill_and_wait();
                Err("PoB2 worker timed out while writing request".to_owned())
            }
            Err(RecvTimeoutError::Disconnected) => {
                self.kill_and_wait();
                Err("PoB2 worker writer exited unexpectedly".to_owned())
            }
        }
    }

    fn send(
        &mut self,
        request: &serde_json::Value,
        timeout: Duration,
    ) -> Result<WorkerResponse, String> {
        let deadline = Instant::now() + timeout;
        let mut line = serde_json::to_string(request)
            .map_err(|err| format!("encoding PoB2 worker request: {err}"))?;
        line.push('\n');
        let reply = self.exchange(line, deadline, timeout);
        self.last_used = Instant::now();
        reply
    }

    fn exchange(
        &self,
        line: String,
        deadline: Instant,
        timeout: Duration,
    ) -> Result<WorkerResponse, String> {
        self.write_line_with_deadline(line, deadline)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            self.kill_and_wait();
            return Err(format!(
                "PoB2 worker timed out after {}s",
                timeout.as_secs()
            ));
        }
        match self.rx.recv_timeout(remaining) {
            Ok(Ok(raw)) => serde_json::from_str::<WorkerResponse>(&raw)
                .map_err(|err| format!("parsing PoB2 worker response: {err}")),
            Ok(Err(err)) => {
                self.kill_and_wait();
                Err(format!("reading PoB2 worker response: {err}"))
            }
            Err(RecvTimeoutError::Timeout) => {
                self.kill_and_wait();
                Err(format!(
                    "PoB2 worker timed out after {}s",
                    timeout.as_secs()
                ))
            }
            Err(RecvTimeoutError::Disconnected) => {
                self.kill_and_wait();
                Err("PoB2 worker exited unexpectedly".to_owned())
            }
        }
    }

    fn shutdown(self, graceful: bool) {
        if graceful {
            let deadline = Instant::now() + QUIT_TIMEOUT;
            let _ = self.write_line_with_deadline("{\"cmd\":\"quit\"}\n".to_owned(), deadline);
            drop(
                self.stdin
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .take(),
            );
            let mut exited = false;
            while Instant::now() < deadline {
                let done = {
                    let mut slot = self.child.lock().unwrap_or_else(PoisonError::into_inner);
                    match slot.as_mut() {
                        Some(child) => match child.try_wait() {
                            Ok(Some(_)) => {
                                let _ = slot.take();
                                true
                            }
                            Ok(None) => false,
                            Err(_) => {
                                let _ = slot.take();
                                true
                            }
                        },
                        None => true,
                    }
                };
                if done {
                    exited = true;
                    break;
                }
                thread::sleep(EXIT_POLL_INTERVAL);
            }
            if !exited {
                self.kill_and_wait();
            }
        } else {
            self.kill_and_wait();
        }
        let _ = fs::remove_dir_all(&self.scratch_dir);
    }
}

impl Drop for WorkerHandle {
    fn drop(&mut self) {
        self.kill_and_wait();
        let _ = fs::remove_dir_all(&self.scratch_dir);
    }
}

fn idle_limit() -> Duration {
    std::env::var(IDLE_ENV)
        .ok()
        .and_then(|val| val.trim().parse::<u64>().ok())
        .filter(|secs| *secs > 0)
        .map_or(IDLE_DEFAULT, Duration::from_secs)
}

fn stop_idle_worker(app: &AppHandle, seq: u64, wake: &Receiver<()>) {
    let idle = idle_limit();
    let mut wait = idle;
    while let Err(RecvTimeoutError::Timeout) = wake.recv_timeout(wait) {
        let engine = app.state::<PobEngine>();
        let mut slot = match engine.io.try_lock() {
            Ok(slot) => slot,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {
                wait = idle;
                continue;
            }
        };
        let Some(worker) = slot.as_ref().filter(|worker| worker.seq == seq) else {
            return;
        };
        wait = idle.saturating_sub(worker.last_used.elapsed());
        if wait.is_zero()
            && let Some(worker) = slot.take()
        {
            worker.shutdown(true);
            return;
        }
    }
}

pub struct PobEngine {
    cache: Mutex<EngineCache>,
    io: Mutex<Option<WorkerHandle>>,
    io_requests: AtomicUsize,
    shutting_down: AtomicBool,
}

impl PobEngine {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(EngineCache::default()),
            io: Mutex::new(None),
            io_requests: AtomicUsize::new(0),
            shutting_down: AtomicBool::new(false),
        }
    }

    fn lock_io(&self) -> MutexGuard<'_, Option<WorkerHandle>> {
        self.io_requests.fetch_add(1, Ordering::AcqRel);
        let slot = self.io.lock().unwrap_or_else(PoisonError::into_inner);
        self.io_requests.fetch_sub(1, Ordering::AcqRel);
        slot
    }

    fn lock_io_after_requests(&self) -> MutexGuard<'_, Option<WorkerHandle>> {
        while self.io_requests.load(Ordering::Acquire) > 0 {
            thread::sleep(Duration::from_millis(1));
        }
        self.io.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Default for PobEngine {
    fn default() -> Self {
        Self::new()
    }
}

pub fn worker_mode_arg() -> Option<(PathBuf, Option<PathBuf>)> {
    let mut args = std::env::args_os().skip(1);
    let mut runtime = None;
    let mut scratch = None;
    while let Some(arg) = args.next() {
        if arg == WORKER_FLAG {
            runtime = args.next().map(PathBuf::from);
        } else if arg == SCRATCH_FLAG {
            scratch = args.next().map(PathBuf::from);
        }
    }
    runtime.map(|dir| (dir, scratch))
}

pub fn run_worker_process(runtime_dir: &Path, scratch_dir: Option<&Path>) {
    if let Err(err) = pob_worker::run_worker_stdio(runtime_dir, scratch_dir) {
        let _ = writeln!(io::stderr(), "pob-worker: {err}");
        std::process::exit(1);
    }
}

fn xml_key(runtime_dir: &Path, source: &str, xml: &str) -> String {
    builds::short_hash(&format!("{}|{source}|{xml}", runtime_dir.to_string_lossy()))
}

fn full_key(xml_key: &str, options: &PobCalcOptions) -> String {
    let boss = normalize_boss_mode(&options.boss_mode);
    let skill = options
        .skill_group
        .map_or_else(String::new, |idx| idx.to_string());
    let ws = options
        .weapon_set
        .map_or_else(String::new, |set| set.to_string());
    format!("{xml_key}|s={skill}|w={ws}|b={boss}")
}

fn attach_to_history(
    app: &AppHandle,
    char_key: &str,
    xml: &str,
    options: &PobCalcOptions,
    summary: &PobCalcSummary,
) {
    let workspace = app.state::<Workspace>();
    if workspace
        .attach_history_calc(char_key, xml, options, summary)
        .unwrap_or(false)
    {
        let _ = app.emit(
            "wayofexile:snapshot-history",
            serde_json::json!({ "character": char_key }),
        );
    }
}

fn emit_status(app: &AppHandle, status: &PobEngineStatus) {
    let _ = app.emit("wayofexile:pob-calc", status);
}

fn status_from_workspace(app: &AppHandle) -> PobEngineStatus {
    let generation = current_generation(app);
    let workspace = app.state::<Workspace>();
    let runtime = workspace.resolved_pob_runtime();
    let active_xml = workspace.active_pob_xml().ok().flatten();
    let current_xml_key = match (&runtime, &active_xml) {
        (Some(dir), Some((source, xml))) => Some(xml_key(dir, source, xml)),
        _ => None,
    };
    let engine = app.state::<PobEngine>();
    let cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
    let revision = STATUS_REVISION.fetch_add(1, Ordering::Relaxed) + 1;
    let matching_runtime = runtime
        .as_ref()
        .is_some_and(|dir| cache.runtime_dir.as_ref() == Some(dir));
    let matching_xml = current_xml_key
        .as_ref()
        .is_some_and(|key| cache.loaded_xml_key.as_ref() == Some(key));
    let calc = if matching_xml {
        cache.last_summary.clone()
    } else {
        None
    };
    let runtime_version = if matching_runtime {
        cache.runtime_version.clone()
    } else {
        None
    };
    let error = if matching_xml || (runtime.is_some() && active_xml.is_some()) {
        cache.last_error.clone()
    } else {
        None
    };
    PobEngineStatus {
        generation,
        revision,
        available: runtime.is_some(),
        runtime_dir: runtime.map(|dir| dir.to_string_lossy().into_owned()),
        runtime_version,
        has_snapshot_xml: active_xml.is_some(),
        source: active_xml.map(|(source, _)| source),
        error,
        calculating: cache.calculating,
        calc,
    }
}

pub fn status(app: &AppHandle) -> PobEngineStatus {
    status_from_workspace(app)
}

pub fn current_calc_summary(app: &AppHandle) -> Option<PobCalcSummary> {
    status_from_workspace(app).calc
}

pub fn calc_external_xml(
    app: &AppHandle,
    xml: &str,
    source: &str,
) -> Result<PobCalcSummary, String> {
    let engine = app.state::<PobEngine>();
    if engine.shutting_down.load(Ordering::Acquire) {
        return Err("PoB2 engine is shutting down".to_owned());
    }
    let workspace = app.state::<Workspace>();
    let runtime_dir = workspace.resolved_pob_runtime().ok_or_else(|| {
        "PoB2 runtime not found. Install it or set the folder in Settings.".to_owned()
    })?;
    let mut worker = WorkerHandle::spawn(&runtime_dir)?;
    let req = serde_json::json!({
        "cmd": "load",
        "xml": xml,
        "source": source,
        "weaponSet": serde_json::Value::Null,
        "skillGroup": serde_json::Value::Null,
        "bossMode": normalize_boss_mode("pinnacle"),
    });
    match worker.send(&req, LOAD_TIMEOUT) {
        Ok(resp) if resp.ok => {
            worker.shutdown(true);
            resp.calc
                .ok_or_else(|| "PoB2 worker returned no calculation summary".to_owned())
        }
        Ok(resp) => {
            worker.shutdown(false);
            Err(resp
                .error
                .unwrap_or_else(|| "PoB2 calculation failed".to_owned()))
        }
        Err(err) => {
            worker.shutdown(false);
            Err(err)
        }
    }
}

pub fn is_ready_for_compare(app: &AppHandle) -> bool {
    let engine = app.state::<PobEngine>();
    if engine.shutting_down.load(Ordering::Acquire) {
        return false;
    }
    let workspace = app.state::<Workspace>();
    workspace.resolved_pob_runtime().is_some()
        && workspace.active_pob_xml().ok().flatten().is_some()
}

pub fn stopping(app: &AppHandle) -> bool {
    app.state::<PobEngine>()
        .shutting_down
        .load(Ordering::Acquire)
}

pub fn current_generation(app: &AppHandle) -> u64 {
    app.state::<PobEngine>()
        .cache
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .generation
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Equipment {
    options: PobCalcOptions,
    version: String,
    summary: PobCalcSummary,
}

pub fn equipment(app: &AppHandle, generation: u64, xml: &str) -> Option<Equipment> {
    let engine = app.state::<PobEngine>();
    let cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
    let loaded = xml_key(cache.runtime_dir.as_deref()?, "character", xml);
    if cache.generation != generation || cache.loaded_xml_key.as_ref() != Some(&loaded) {
        return None;
    }
    Some(Equipment {
        options: cache.equipment_options(),
        version: cache.runtime_version.clone()?,
        summary: cache.last_summary.clone()?,
    })
}

pub fn restore_equipment(
    app: &AppHandle,
    generation: u64,
    runtime_dir: &Path,
    xml: &str,
    saved: &Equipment,
) -> bool {
    let x_key = xml_key(runtime_dir, "character", xml);
    let installed = wayofexile_core::pob_calc::runtime_version(runtime_dir);
    {
        let engine = app.state::<PobEngine>();
        let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.generation != generation
            || cache.equipment_options() != saved.options
            || installed.as_ref() != Some(&saved.version)
            || cache
                .runtime_version
                .as_ref()
                .is_some_and(|known| known != &saved.version)
        {
            return false;
        }
        if cache.loaded_xml_key.as_ref() != Some(&x_key) || cache.last_summary.is_none() {
            cache.runtime_dir = Some(runtime_dir.to_path_buf());
            cache.runtime_version = installed;
            cache.loaded_xml_key = Some(x_key);
            cache.last_summary = Some(saved.summary.clone());
        }
    }
    let workspace = app.state::<Workspace>();
    if let Ok(char_key) = workspace.active_character_key() {
        attach_to_history(app, &char_key, xml, &saved.options, &saved.summary);
    }
    emit_status(app, &status_from_workspace(app));
    true
}

impl EngineCache {
    fn equipment_options(&self) -> PobCalcOptions {
        PobCalcOptions {
            boss_mode: normalize_boss_mode(&self.last_options.boss_mode).to_owned(),
            ..self.last_options.clone()
        }
    }

    fn reset(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.loaded_xml_key = None;
        self.loaded_key = None;
        self.last_summary = None;
        self.last_error = None;
        self.calculating = false;
        self.advice_options = None;
        self.advice_summary = None;
        self.advice_meta = None;
        self.last_options.skill_group = None;
        self.last_options.weapon_set = None;
    }
}

pub fn set_equipment_options(app: &AppHandle, mut options: PobCalcOptions) -> Option<u64> {
    let engine = app.state::<PobEngine>();
    let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
    options.boss_mode = normalize_boss_mode(&options.boss_mode).to_owned();
    if cache.last_options == options || engine.shutting_down.load(Ordering::Acquire) {
        return None;
    }
    cache.reset();
    cache.last_options = options;
    Some(cache.generation)
}

fn reset_calculation(app: &AppHandle) {
    let workspace = app.state::<Workspace>();
    let current_runtime = workspace.resolved_pob_runtime();
    let current_xml = current_runtime.as_ref().and_then(|dir| {
        let (source, xml) = workspace.active_pob_xml().ok().flatten()?;
        Some(xml_key(dir, &source, &xml))
    });
    let installed = current_runtime
        .as_deref()
        .and_then(wayofexile_core::pob_calc::runtime_version);
    let engine = app.state::<PobEngine>();
    {
        let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if current_xml.is_some()
            && cache.loaded_xml_key == current_xml
            && installed.is_some()
            && cache.runtime_version == installed
        {
            return;
        }
        cache.reset();
    }
    if let Ok(mut io_slot) = engine.io.try_lock() {
        let should_stop = io_slot
            .as_ref()
            .is_some_and(|handle| current_runtime.as_ref() != Some(&handle.runtime_dir));
        if should_stop && let Some(worker) = io_slot.take() {
            worker.shutdown(false);
        }
    }
}

pub fn invalidate_state(app: &AppHandle) {
    crate::commands::clear_grade_and_bump_seq(app);
    invalidate_keep_grade(app);
}

pub fn invalidate_keep_grade(app: &AppHandle) {
    reset_calculation(app);
    emit_status(app, &status_from_workspace(app));
}

pub fn invalidate_and_trigger(app: &AppHandle) {
    invalidate_state(app);
    let _ = publish(app);
    trigger_background_calc(app);
}

pub fn begin_shutdown(app: &AppHandle) {
    app.state::<PobEngine>()
        .shutting_down
        .store(true, Ordering::Release);
}

pub fn shutdown(app: &AppHandle) {
    begin_shutdown(app);
    let engine = app.state::<PobEngine>();
    let worker = engine
        .io
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take();
    if let Some(handle) = worker {
        handle.shutdown(true);
    }
}

fn ensure_loaded_locked(
    app: &AppHandle,
    io_slot: &mut Option<WorkerHandle>,
    runtime_dir: &Path,
    active: &ActivePobXml,
    options: &PobCalcOptions,
    expected_gen: u64,
) -> Result<(String, Option<PobCalcSummary>), String> {
    let (source, xml) = (active.source.as_str(), active.xml.as_str());
    let engine = app.state::<PobEngine>();
    if engine.shutting_down.load(Ordering::Acquire) {
        return Err("PoB2 calculation superseded".to_owned());
    }
    let x_key = xml_key(runtime_dir, source, xml);
    let mut f_key = full_key(&x_key, options);
    let installed = wayofexile_core::pob_calc::runtime_version(runtime_dir);
    let runtime_changed;
    let advice;
    let equipment;
    {
        let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.generation != expected_gen {
            return Err("PoB2 calculation superseded".to_owned());
        }
        advice = cache.advice_options.clone();
        if let Some(advice) = &advice {
            f_key.push_str(&format!("|advice={:?}", advice.level));
        }
        runtime_changed = installed.is_some()
            && cache.runtime_version.is_some()
            && installed != cache.runtime_version;
        equipment = wayofexile_core::pob_calc::EquipmentLoad {
            options: cache.equipment_options(),
            needs_summary: runtime_changed
                || cache.loaded_xml_key.as_ref() != Some(&x_key)
                || cache.last_summary.is_none(),
        };
        let worker_matches = !runtime_changed
            && io_slot
                .as_ref()
                .is_some_and(|handle| handle.runtime_dir == runtime_dir);
        let summary = if advice.is_some() {
            &cache.advice_summary
        } else {
            &cache.last_summary
        };
        if worker_matches
            && cache.loaded_key.as_deref() == Some(f_key.as_str())
            && summary.is_some()
        {
            return Ok((
                cache.runtime_version.clone().unwrap_or_default(),
                summary.clone(),
            ));
        }
        cache.loaded_key = None;
    }
    if io_slot
        .as_ref()
        .is_some_and(|handle| runtime_changed || handle.runtime_dir != runtime_dir)
        && let Some(old) = io_slot.take()
    {
        old.shutdown(true);
    }
    if io_slot.is_none() {
        *io_slot = Some(WorkerHandle::spawn(runtime_dir)?.stop_when_idle(app));
    }
    let mut req = serde_json::json!({
        "cmd": "load",
        "xml": xml,
        "source": source,
        "weaponSet": options.weapon_set,
        "skillGroup": options.skill_group,
        "bossMode": normalize_boss_mode(&options.boss_mode),
    });
    if let Some(options) = &advice {
        req["adviceMode"] = true.into();
        req["equipment"] = serde_json::json!(equipment);
        req["level"] = options.level.into();
        req["passiveDelta"] = serde_json::json!(options.passive_delta);
        req["conditions"] = serde_json::json!(options.conditions);
        req["focusSkills"] = serde_json::json!(options.focus_skills);
    }
    let worker = match io_slot.as_mut() {
        Some(handle) => handle,
        None => return Err("PoB2 worker failed to start".to_owned()),
    };
    let resp = match worker.send(&req, LOAD_TIMEOUT) {
        Ok(resp) => resp,
        Err(err) => {
            if let Some(dead) = io_slot.take() {
                dead.shutdown(false);
            }
            return Err(err);
        }
    };
    if !resp.ok {
        if let Some(bad) = io_slot.take() {
            bad.shutdown(false);
        }
        let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.generation == expected_gen {
            cache.loaded_xml_key = None;
            cache.loaded_key = None;
            cache.last_summary = None;
        }
        return Err(resp
            .error
            .unwrap_or_else(|| "PoB2 calculation failed".to_owned()));
    }
    let version = resp.runtime_version.unwrap_or_default();
    let calc = resp.calc;
    if source == "character" {
        let history_result = if advice.is_none() {
            calc.clone().map(|summary| (options.clone(), summary))
        } else {
            resp.advice_meta
                .as_ref()
                .and_then(|meta| meta.plain_summary.as_deref())
                .filter(|_| equipment.needs_summary)
                .map(|plain| {
                    (
                        equipment.options.clone(),
                        wayofexile_core::pob_calc::sanitize_summary(plain.clone()),
                    )
                })
        };
        if let Some((used, summary)) = history_result {
            keep_in_history(app, runtime_dir, active, &used, &summary);
        }
    }
    let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
    if cache.generation != expected_gen || engine.shutting_down.load(Ordering::Acquire) {
        return Err("PoB2 calculation superseded".to_owned());
    }
    cache.runtime_dir = Some(runtime_dir.to_path_buf());
    if !version.is_empty() {
        cache.runtime_version = Some(version.clone());
    }
    cache.advice_meta = resp.advice_meta;
    if advice.is_some() {
        cache.advice_summary.clone_from(&calc);
        let plain = cache
            .advice_meta
            .as_mut()
            .and_then(|meta| meta.plain_summary.take());
        if equipment.needs_summary {
            cache.last_summary =
                plain.map(|summary| wayofexile_core::pob_calc::sanitize_summary(*summary));
        }
    } else {
        cache.last_options = options.clone();
        cache.last_summary.clone_from(&calc);
    }
    cache.loaded_xml_key = Some(x_key);
    cache.loaded_key = Some(f_key);
    cache.last_error = None;
    Ok((version, calc))
}

fn keep_in_history(
    app: &AppHandle,
    runtime_dir: &Path,
    active: &ActivePobXml,
    used: &PobCalcOptions,
    summary: &PobCalcSummary,
) {
    let workspace = app.state::<Workspace>();
    if used.is_default() {
        attach_to_history(app, &active.char_key, &active.xml, used, summary);
    } else if workspace.history_needs_numbers(&active.char_key, &active.xml) {
        calculate_defaults_for_history(app, runtime_dir.to_path_buf(), active.clone());
    }
}

static DEFAULTS_TRIED: Mutex<BTreeSet<(String, String)>> = Mutex::new(BTreeSet::new());

fn first_defaults_try(active: &ActivePobXml) -> bool {
    DEFAULTS_TRIED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert((
            active.char_key.clone(),
            wayofexile_core::upload::payload_hash(&active.xml),
        ))
}

fn calculate_defaults_for_history(app: &AppHandle, runtime_dir: PathBuf, active: ActivePobXml) {
    let handle = app.clone();
    let _ = thread::Builder::new()
        .name("pob-history-calc".to_owned())
        .spawn(move || {
            let engine = handle.state::<PobEngine>();
            let mut io_slot = engine.lock_io();
            let workspace = handle.state::<Workspace>();
            let advice_active = engine
                .cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .advice_options
                .is_some();
            if engine.shutting_down.load(Ordering::Acquire)
                || advice_active
                || !workspace.history_needs_numbers(&active.char_key, &active.xml)
                || !first_defaults_try(&active)
            {
                return;
            }
            if io_slot
                .as_ref()
                .is_some_and(|handle| handle.runtime_dir != runtime_dir)
                && let Some(old) = io_slot.take()
            {
                old.shutdown(true);
            }
            if io_slot.is_none() {
                match WorkerHandle::spawn(&runtime_dir) {
                    Ok(worker) => *io_slot = Some(worker.stop_when_idle(&handle)),
                    Err(_) => return,
                }
            }
            let Some(worker) = io_slot.as_mut() else {
                return;
            };
            let defaults = PobCalcOptions::default();
            let req = serde_json::json!({
                "cmd": "load",
                "xml": active.xml,
                "source": active.source,
                "weaponSet": defaults.weapon_set,
                "skillGroup": defaults.skill_group,
                "bossMode": normalize_boss_mode(&defaults.boss_mode),
            });
            let outcome = worker.send(&req, LOAD_TIMEOUT);
            engine
                .cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .loaded_key = None;
            match outcome {
                Ok(resp) if resp.ok => {
                    if let Some(summary) = resp.calc {
                        attach_to_history(
                            &handle,
                            &active.char_key,
                            &active.xml,
                            &defaults,
                            &summary,
                        );
                    }
                }
                _ => {
                    if let Some(dead) = io_slot.take() {
                        dead.shutdown(false);
                    }
                }
            }
        });
}

pub fn calculate_missing_history_at_start(app: &AppHandle) {
    let workspace = app.state::<Workspace>();
    let Some(runtime_dir) = workspace.resolved_pob_runtime() else {
        return;
    };
    let version = wayofexile_core::pob_calc::runtime_version(&runtime_dir).unwrap_or_default();
    let needs = workspace.active_pob().ok().flatten().is_some_and(|active| {
        active.source == "character"
            && workspace.history_needs_numbers(&active.char_key, &active.xml)
            && workspace
                .claim_start_history_calc(&active.char_key, &active.xml, &version)
                .unwrap_or(false)
    });
    if needs {
        trigger_background_calc(app);
    }
}

pub fn calculate(app: &AppHandle, required_gen: Option<u64>) -> Result<PobEngineStatus, String> {
    let initial_gen = required_gen.unwrap_or_else(|| current_generation(app));
    let workspace = app.state::<Workspace>();
    let runtime_dir = workspace.resolved_pob_runtime().ok_or_else(|| {
        "PoB2 runtime not found. Install it or set the folder in Settings.".to_owned()
    })?;
    let Some(active) = workspace.active_pob().map_err(text)? else {
        return Err("Load a character snapshot or select a PoB2 build first.".to_owned());
    };
    let engine = app.state::<PobEngine>();
    let mut io_slot = engine.lock_io();
    let chosen_options = {
        let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.generation != initial_gen {
            return Err("PoB2 calculation superseded".to_owned());
        }
        cache.calculating = true;
        cache.last_error = None;
        if cache.advice_options.is_some() {
            PobCalcOptions::default()
        } else {
            cache.last_options.clone()
        }
    };
    let my_gen = initial_gen;
    let outcome = ensure_loaded_locked(
        app,
        &mut io_slot,
        &runtime_dir,
        &active,
        &chosen_options,
        my_gen,
    );
    drop(io_slot);
    let still_current = {
        let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.generation != my_gen {
            false
        } else {
            cache.calculating = false;
            if let Err(ref err) = outcome {
                cache.last_error = Some(err.clone());
            }
            true
        }
    };
    if !still_current {
        return Err("PoB2 calculation superseded".to_owned());
    }
    let current = status_from_workspace(app);
    emit_status(app, &current);
    match outcome {
        Ok(_) => Ok(current),
        Err(err) => Err(err),
    }
}

pub fn activate_advice(app: &AppHandle, options: AdviceLoadOptions) -> u64 {
    let engine = app.state::<PobEngine>();
    let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
    cache.generation = cache.generation.wrapping_add(1);
    if cache.advice_options.as_ref() != Some(&options) {
        cache.loaded_key = None;
        cache.advice_summary = None;
        cache.advice_meta = None;
    }
    cache.advice_options = Some(options);
    cache.last_error = None;
    cache.generation
}

pub fn load_advice(
    app: &AppHandle,
    generation: u64,
) -> Result<(PobCalcSummary, AdviceLoadMeta), String> {
    calculate(app, Some(generation))?;
    let engine = app.state::<PobEngine>();
    let cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
    if cache.generation == generation
        && let Some(pair) = cache.advice_summary.clone().zip(cache.advice_meta.clone())
    {
        return Ok(pair);
    }
    Err("The character changed while loading.".to_owned())
}

pub fn advice_chunk(
    app: &AppHandle,
    generation: u64,
    section: AdviceSection,
    cursor: usize,
    token: &str,
) -> Result<Option<AdviceResponse>, String> {
    let engine = app.state::<PobEngine>();
    let mut slot = engine.lock_io_after_requests();
    if current_generation(app) != generation || engine.shutting_down.load(Ordering::Acquire) {
        return Err("Advice cancelled".to_owned());
    }
    let loaded = engine
        .cache
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .advice_meta
        .as_ref()
        .is_some_and(|meta| meta.build_token == token);
    let Some(worker) = slot.as_mut().filter(|_| loaded) else {
        return Ok(None);
    };
    let req = serde_json::json!({"cmd":"advise","interactive":true,"section":section,"cursor":cursor,"buildToken":token});
    let response = match worker.send(&req, LOAD_TIMEOUT) {
        Ok(reply) => reply,
        Err(error) => {
            if let Some(dead) = slot.take() {
                dead.shutdown(false);
            }
            return Err(error);
        }
    };
    response.advice.map(Some).ok_or_else(|| {
        response
            .error
            .unwrap_or_else(|| "PoB2 could not calculate this section.".to_owned())
    })
}

pub fn compare_item(
    app: &AppHandle,
    raw_text: &str,
    current: impl Fn() -> bool,
) -> Result<Option<PobItemImpact>, String> {
    let initial_gen = current_generation(app);
    let workspace = app.state::<Workspace>();
    let Some(runtime_dir) = workspace.resolved_pob_runtime() else {
        return Ok(None);
    };
    let Some(active) = workspace.active_pob().map_err(text)? else {
        return Ok(None);
    };
    let engine = app.state::<PobEngine>();
    let mut io_slot = engine.lock_io();
    let options = {
        let cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.generation != initial_gen || !current() {
            return Err("PoB2 calculation superseded".to_owned());
        }
        if cache.advice_options.is_some() {
            PobCalcOptions::default()
        } else {
            cache.last_options.clone()
        }
    };
    ensure_loaded_locked(
        app,
        &mut io_slot,
        &runtime_dir,
        &active,
        &options,
        initial_gen,
    )?;
    if !current() || stopping(app) || current_generation(app) != initial_gen {
        return Err("PoB2 calculation superseded".to_owned());
    }
    let req = serde_json::json!({
        "cmd": "compare_item",
        "rawText": raw_text,
    });
    let worker = match io_slot.as_mut() {
        Some(handle) => handle,
        None => return Err("PoB2 worker unavailable".to_owned()),
    };
    let resp = match worker.send(&req, COMPARE_TIMEOUT) {
        Ok(resp) => resp,
        Err(err) => {
            if let Some(dead) = io_slot.take() {
                dead.shutdown(false);
            }
            return Err(err);
        }
    };
    if !resp.ok {
        return Err(resp
            .error
            .unwrap_or_else(|| "PoB2 item comparison failed".to_owned()));
    }
    {
        let cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.generation != initial_gen || engine.shutting_down.load(Ordering::Acquire) {
            return Err("PoB2 calculation superseded".to_owned());
        }
    }
    Ok(resp.compare)
}

pub fn trigger_background_calc(app: &AppHandle) {
    let workspace = app.state::<Workspace>();
    let Some(runtime_dir) = workspace.resolved_pob_runtime() else {
        return;
    };
    let Some((source, xml)) = workspace.active_pob_xml().ok().flatten() else {
        return;
    };
    let x_key = xml_key(&runtime_dir, &source, &xml);
    let engine = app.state::<PobEngine>();
    if engine.shutting_down.load(Ordering::Acquire) {
        return;
    }
    let my_gen = {
        let mut cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.advice_options.is_some()
            || (cache.loaded_xml_key.as_deref() == Some(x_key.as_str())
                && cache.last_summary.is_some())
        {
            return;
        }
        cache.generation = cache.generation.wrapping_add(1);
        cache.generation
    };
    let handle = app.clone();
    let _ = thread::Builder::new()
        .name("pob-bg-calc".to_owned())
        .spawn(move || {
            let engine = handle.state::<PobEngine>();
            {
                let cache = engine.cache.lock().unwrap_or_else(PoisonError::into_inner);
                if cache.generation != my_gen || engine.shutting_down.load(Ordering::Acquire) {
                    return;
                }
            }
            let _ = calculate(&handle, Some(my_gen));
        });
}

fn is_loopback(url: &str) -> bool {
    let Some(authority) = url
        .strip_prefix("http://")
        .and_then(|rest| rest.split(['/', '?', '#']).next())
    else {
        return false;
    };
    if authority.contains('@') {
        return false;
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    matches!(host, "127.0.0.1" | "localhost")
        && port.is_none_or(|value| !value.is_empty() && value.chars().all(|ch| ch.is_ascii_digit()))
}

fn allowed_download_url(url: &str, loopback_base: Option<&str>) -> bool {
    if let Some(base) = loopback_base {
        return is_loopback(url) && url.starts_with(base);
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let Some(authority) = rest.split(['/', '?', '#']).next() else {
        return false;
    };
    if authority.contains('@') {
        return false;
    }
    let host = authority
        .split(':')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    host == "github.com"
        || host.ends_with(".github.com")
        || host == "githubusercontent.com"
        || host.ends_with(".githubusercontent.com")
}

fn http_client() -> Result<Client, String> {
    crate::tls::install_ring_provider_without_post_quantum();
    Client::builder()
        .user_agent(format!(
            "WayOfExile/{} (+https://wayofexile.com)",
            wayofexile_core::VERSION
        ))
        .connect_timeout(REQUEST_TIMEOUT)
        .redirect(Policy::none())
        .build()
        .map_err(|err| format!("Could not initialize HTTP client: {err}"))
}

async fn download_bytes(
    client: &Client,
    start_url: &str,
    accept: Option<&str>,
    cap: usize,
    timeout: Duration,
    loopback_base: Option<&str>,
) -> Result<Vec<u8>, String> {
    let mut url = start_url.to_owned();
    for _ in 0..=MAX_REDIRECTS {
        if !allowed_download_url(&url, loopback_base) {
            return Err("Refused PoB2 download URL outside allowed host.".to_owned());
        }
        let mut req = client.get(&url).timeout(timeout);
        if let Some(hdr) = accept {
            req = req.header(reqwest::header::ACCEPT, hdr);
        }
        let mut resp = req
            .send()
            .await
            .map_err(|err| format!("PoB2 download request failed: {err}"))?;
        let status = resp.status();
        if status.is_redirection() {
            let Some(location) = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|val| val.to_str().ok())
            else {
                return Err("Redirect missing Location header.".to_owned());
            };
            url = if location.starts_with('/') && !location.starts_with("//") {
                let Some(scheme_end) = url.find("://") else {
                    return Err("Invalid base URL for redirect.".to_owned());
                };
                let after_scheme = &url[scheme_end + 3..];
                let origin_end = after_scheme
                    .find('/')
                    .map_or(url.len(), |idx| scheme_end + 3 + idx);
                format!("{}{location}", &url[..origin_end])
            } else {
                location.to_owned()
            };
            continue;
        }
        if !status.is_success() {
            return Err(format!(
                "PoB2 download failed with HTTP {}.",
                status.as_u16()
            ));
        }
        let mut body = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|err| format!("Reading PoB2 download failed: {err}"))?
        {
            if body.len().saturating_add(chunk.len()) > cap {
                return Err("PoB2 download exceeded size limit.".to_owned());
            }
            body.extend_from_slice(&chunk);
        }
        return Ok(body);
    }
    Err("Too many redirects while downloading PoB2 runtime.".to_owned())
}

#[derive(Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Deserialize)]
struct GithubRelease {
    #[serde(default)]
    assets: Vec<GithubAsset>,
    #[serde(default)]
    zipball_url: Option<String>,
}

fn replace_dir_atomic(staging: &Path, dest: &Path) -> Result<(), String> {
    let old = dest.with_file_name("pob-runtime.old");
    if old.exists() {
        let _ = fs::remove_dir_all(&old);
    }
    let had_dest = dest.exists();
    if had_dest {
        fs::rename(dest, &old)
            .map_err(|err| format!("moving existing PoB2 runtime aside: {err}"))?;
    }
    if let Err(err) = fs::rename(staging, dest) {
        if had_dest {
            let _ = fs::rename(&old, dest);
        }
        return Err(format!("activating PoB2 runtime folder: {err}"));
    }
    if had_dest {
        let _ = fs::remove_dir_all(&old);
    }
    Ok(())
}

pub async fn install_runtime(app: &AppHandle) -> Result<PobEngineStatus, String> {
    let loopback_base = std::env::var(RELEASE_ENV)
        .ok()
        .map(|val| val.trim().trim_end_matches('/').to_owned())
        .filter(|val| is_loopback(val));
    let base = loopback_base.as_deref().unwrap_or(RELEASE_DEFAULT);
    let client = http_client()?;
    let release_url = format!("{base}{RELEASE_PATH}");
    let json_bytes = download_bytes(
        &client,
        &release_url,
        Some("application/vnd.github+json"),
        MAX_RELEASE_JSON_BYTES,
        REQUEST_TIMEOUT,
        loopback_base.as_deref(),
    )
    .await?;
    let release: GithubRelease = serde_json::from_slice(&json_bytes)
        .map_err(|err| format!("parsing PoB2 release metadata: {err}"))?;
    let zip_url = release
        .assets
        .iter()
        .find(|asset| {
            let is_zip = Path::new(&asset.name)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"));
            is_zip && asset.name.to_ascii_lowercase().contains("portable")
        })
        .or_else(|| {
            release.assets.iter().find(|asset| {
                Path::new(&asset.name)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
            })
        })
        .map(|asset| asset.browser_download_url.clone())
        .or(release.zipball_url)
        .ok_or_else(|| "Latest PoB2 release has no downloadable ZIP archive.".to_owned())?;

    let zip_bytes = download_bytes(
        &client,
        &zip_url,
        None,
        MAX_RUNTIME_DOWNLOAD_BYTES,
        DOWNLOAD_TIMEOUT,
        loopback_base.as_deref(),
    )
    .await?;

    let workspace = app.state::<Workspace>();
    let dest = workspace.paths().pob_runtime_dir();
    let staging = workspace.paths().data_dir().join("pob-runtime.staging");
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    let extracted = import::extract_pob_runtime_zip(&zip_bytes, &staging).map_err(|err| {
        let _ = fs::remove_dir_all(&staging);
        text(err)
    })?;
    if extracted == 0 || !discover::is_valid_pob_runtime(&staging) {
        let _ = fs::remove_dir_all(&staging);
        return Err(
            "Downloaded PoB2 archive was missing required runtime files (Launch.lua, Modules/Main.lua, Classes/CalcsTab.lua, lua51.dll)."
                .to_owned(),
        );
    }
    {
        let engine = app.state::<PobEngine>();
        let mut io = engine.io.lock().unwrap_or_else(PoisonError::into_inner);
        if io.as_ref().is_some_and(|w| w.runtime_dir == dest)
            && let Some(worker) = io.take()
        {
            worker.shutdown(true);
        }
    }
    if let Err(err) = replace_dir_atomic(&staging, &dest) {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }
    let dest_text = dest.to_string_lossy().into_owned();
    let patch = SettingsPatch {
        pob_runtime_dir: Some(Some(dest_text)),
        ..SettingsPatch::default()
    };
    workspace.update_settings(patch).map_err(text)?;
    invalidate_and_trigger(app);
    Ok(status_from_workspace(app))
}
