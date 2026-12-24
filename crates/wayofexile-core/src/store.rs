use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::error::{Error, Result};
use crate::model::LogEvent;

pub use crate::workspace::Workspace;

const JOURNAL_TAIL_BYTES: u64 = 64 * 1024;
const SETTINGS_FILE: &str = "settings.json";
const TAIL_STATE_FILE: &str = "tail-state.json";
const JOURNAL_FILE: &str = "journal.jsonl";
const VETTING_FILE: &str = "vetting.jsonl";
const PROGRESS_FILE: &str = "progress.json";
const OVERLAY_FILE: &str = "overlay.json";
const WINDOW_FILE: &str = "window.json";
const LAST_ITEM_FILE: &str = "last-item.json";
const VETTING_REPORT_FILE: &str = "vetting-report.json";
const UPLOAD_STATE_FILE: &str = "upload-state.json";
const DEATH_CAUSES_FILE: &str = "death-causes.json";
const ART_DIR: &str = "art";
const BUILDS_DIR: &str = "builds";
const SNAPSHOTS_DIR: &str = "snapshots";
const POB_RUNTIME_DIR: &str = "pob-runtime";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Paths {
    settings_dir: PathBuf,
    data_dir: PathBuf,
}

impl Paths {
    pub fn new(settings_dir: impl Into<PathBuf>, data_dir: impl Into<PathBuf>) -> Self {
        Self {
            settings_dir: settings_dir.into(),
            data_dir: data_dir.into(),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn settings_dir(&self) -> &Path {
        &self.settings_dir
    }

    pub fn settings(&self) -> PathBuf {
        self.settings_dir.join(SETTINGS_FILE)
    }

    pub fn tail_state(&self) -> PathBuf {
        self.data_dir.join(TAIL_STATE_FILE)
    }

    pub fn journal(&self) -> PathBuf {
        self.data_dir.join(JOURNAL_FILE)
    }

    pub fn vetting(&self) -> PathBuf {
        self.data_dir.join(VETTING_FILE)
    }

    pub fn progress(&self) -> PathBuf {
        self.data_dir.join(PROGRESS_FILE)
    }

    pub fn overlay(&self) -> PathBuf {
        self.data_dir.join(OVERLAY_FILE)
    }

    pub fn window_state(&self) -> PathBuf {
        self.settings_dir.join(WINDOW_FILE)
    }

    pub fn last_item(&self) -> PathBuf {
        self.data_dir.join(LAST_ITEM_FILE)
    }

    pub fn vetting_report(&self) -> PathBuf {
        self.data_dir.join(VETTING_REPORT_FILE)
    }

    pub fn upload_state(&self) -> PathBuf {
        self.data_dir.join(UPLOAD_STATE_FILE)
    }

    pub fn death_causes(&self) -> PathBuf {
        self.data_dir.join(DEATH_CAUSES_FILE)
    }

    pub fn art_dir(&self) -> PathBuf {
        self.data_dir.join(ART_DIR)
    }

    pub fn builds_dir(&self) -> PathBuf {
        self.data_dir.join(BUILDS_DIR)
    }

    pub fn snapshots_dir(&self) -> PathBuf {
        self.data_dir.join(SNAPSHOTS_DIR)
    }

    pub fn pob_runtime_dir(&self) -> PathBuf {
        self.data_dir.join(POB_RUNTIME_DIR)
    }

    pub fn snapshot_xml(&self, char_key: &str) -> PathBuf {
        self.snapshots_dir()
            .join(format!("{}.xml", crate::builds::short_hash(char_key)))
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub fn default_locations() -> Paths {
    if let Some(home) = env_path("WAYOFEXILE_HOME") {
        return Paths::new(home.clone(), home);
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    if let Some(dir) = exe_dir.filter(|dir| dir.join(SETTINGS_FILE).is_file()) {
        return Paths::new(dir.clone(), dir);
    }
    let home = env_path("USERPROFILE")
        .or_else(|| env_path("HOME"))
        .unwrap_or_else(|| PathBuf::from("."));
    let config_root = env_path("APPDATA")
        .or_else(|| env_path("XDG_CONFIG_HOME"))
        .unwrap_or_else(|| home.join(".config"));
    Paths::new(
        config_root.join("com.wayofexile.desktop"),
        home.join("Documents").join("Way of Exile").join("out"),
    )
}

fn temp_sibling(path: &Path) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_default();
    name.push(".tmp");
    path.with_file_name(name)
}

pub fn ensure_parent(path: &Path) -> Result<()> {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => fs::create_dir_all(parent)
            .map_err(|err| Error::io(format!("creating {}", parent.display()), err)),
        _ => Ok(()),
    }
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    ensure_parent(path)?;
    let temp = temp_sibling(path);
    let context = format!("writing {}", path.display());
    let mut file = File::create(&temp).map_err(|err| Error::io(context.clone(), err))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|err| Error::io(context.clone(), err))?;
    drop(file);
    fs::rename(&temp, path).map_err(|err| Error::io(context, err))
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|err| Error::json(format!("encoding {}", path.display()), err))?;
    write_atomic(path, &bytes)
}

pub fn read_json_or_default<T: DeserializeOwned + Default>(path: &Path) -> Result<T> {
    match fs::read(path) {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            let text = text.trim_start_matches('\u{feff}');
            match serde_json::from_str(text) {
                Ok(value) => Ok(value),
                Err(_) => {
                    let mut name = path
                        .file_name()
                        .map(|name| name.to_os_string())
                        .unwrap_or_default();
                    name.push(".corrupt");
                    let _ = fs::rename(path, path.with_file_name(name));
                    Ok(T::default())
                }
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(err) => Err(Error::io(format!("reading {}", path.display()), err)),
    }
}

pub fn read_json_opt<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(Error::io(format!("reading {}", path.display()), err)),
    }
}

pub fn append_jsonl<T: Serialize>(path: &Path, items: &[T]) -> Result<()> {
    if items.is_empty() {
        return Ok(());
    }
    ensure_parent(path)?;
    let mut text = String::new();
    for item in items {
        let line = serde_json::to_string(item)
            .map_err(|err| Error::json(format!("encoding {}", path.display()), err))?;
        text.push_str(&line);
        text.push('\n');
    }
    let context = format!("appending {}", path.display());
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|err| Error::io(context.clone(), err))?;
    file.write_all(text.as_bytes())
        .map_err(|err| Error::io(context, err))
}

pub fn read_jsonl<T: DeserializeOwned>(path: &Path) -> Result<Vec<T>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(Error::io(format!("reading {}", path.display()), err)),
    };
    Ok(String::from_utf8_lossy(&bytes)
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect())
}

pub fn last_journal_ts(path: &Path) -> Option<i64> {
    let mut file = File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(JOURNAL_TAIL_BYTES)))
        .ok()?;
    let mut bytes = Vec::new();
    file.take(JOURNAL_TAIL_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    String::from_utf8_lossy(&bytes)
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<LogEvent>(line).ok())
        .map(|event| event.ts_ms)
}
