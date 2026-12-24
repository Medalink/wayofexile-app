use std::fs;
use std::path::{Path, PathBuf};

use crate::model::DiscoveredPaths;

const GAME_FOLDER: &str = "Path of Exile 2";
const STEAM_APP_ID: &str = "2694490";
const DOCS_GAME_FOLDER: [&str; 2] = ["My Games", "Path of Exile 2"];
const POB_FOLDER: [&str; 2] = ["Path of Building (PoE2)", "Builds"];
const POB_RUNTIME_FOLDER: &str = "Path of Building Community (PoE2)";
const CONFIG_INI: &str = "poe2_production_Config.ini";

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn quoted_pair(line: &str) -> Option<(String, String)> {
    let mut parts = line.split('"');
    parts.next()?;
    let key = parts.next()?;
    parts.next()?;
    let value = parts.next()?;
    Some((key.to_owned(), value.replace("\\\\", "\\")))
}

fn library_paths_from_vdf(vdf: &str) -> Vec<PathBuf> {
    vdf.lines()
        .filter_map(quoted_pair)
        .filter(|(key, _)| key == "path")
        .map(|(_, value)| PathBuf::from(value))
        .collect()
}

fn install_dir_from_manifest(manifest: &str) -> Option<String> {
    manifest
        .lines()
        .filter_map(quoted_pair)
        .find(|(key, _)| key == "installdir")
        .map(|(_, value)| value)
        .filter(|value| !value.is_empty())
}

fn drive_roots() -> Vec<PathBuf> {
    if !cfg!(windows) {
        return Vec::new();
    }
    ('C'..='Z')
        .map(|letter| PathBuf::from(format!("{letter}:\\")))
        .filter(|root| root.is_dir())
        .collect()
}

fn steam_roots(home: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for variable in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Some(base) = env_path(variable) {
            roots.push(base.join("Steam"));
        }
    }
    if let Some(home) = home {
        roots.push(home.join(".steam").join("steam"));
        roots.push(home.join(".local").join("share").join("Steam"));
        roots.push(
            home.join(".var")
                .join("app")
                .join("com.valvesoftware.Steam")
                .join(".local")
                .join("share")
                .join("Steam"),
        );
        roots.push(
            home.join("Library")
                .join("Application Support")
                .join("Steam"),
        );
    }
    for drive in drive_roots() {
        roots.push(drive.join("Steam"));
        roots.push(drive.join("SteamLibrary"));
        roots.push(drive.join("Games").join("Steam"));
        roots.push(drive.join("Program Files (x86)").join("Steam"));
    }
    roots
}

fn game_dir_in_library(library: &Path) -> Option<PathBuf> {
    let steamapps = library.join("steamapps");
    let manifest = steamapps.join(format!("appmanifest_{STEAM_APP_ID}.acf"));
    if let Ok(text) = fs::read_to_string(&manifest)
        && let Some(install_dir) = install_dir_from_manifest(&text)
    {
        let candidate = steamapps.join("common").join(install_dir);
        if candidate.is_dir() {
            return Some(candidate);
        }
    }
    let default = steamapps.join("common").join(GAME_FOLDER);
    default.is_dir().then_some(default)
}

fn standalone_registry_game_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let output = std::process::Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\GrindingGearGames\Path of Exile 2",
                "/v",
                "InstallLocation",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("InstallLocation")
                && let Some((_, value)) = rest.split_once("REG_SZ")
            {
                let path = PathBuf::from(value.trim());
                if path.is_dir() {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn find_game_dir(home: Option<&Path>) -> Option<PathBuf> {
    let mut libraries = Vec::new();
    for root in steam_roots(home) {
        if let Ok(vdf) = fs::read_to_string(root.join("steamapps").join("libraryfolders.vdf")) {
            libraries.extend(library_paths_from_vdf(&vdf));
        }
        libraries.push(root);
    }
    if let Some(found) = libraries
        .iter()
        .find_map(|library| game_dir_in_library(library))
    {
        return Some(found);
    }
    if let Some(found) = standalone_registry_game_dir() {
        return Some(found);
    }
    let mut standalone = Vec::new();
    for variable in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Some(base) = env_path(variable) {
            standalone.push(base.join("Grinding Gear Games").join(GAME_FOLDER));
        }
    }
    for drive in drive_roots() {
        standalone.push(drive.join("Games").join(GAME_FOLDER));
        standalone.push(
            drive
                .join("Program Files (x86)")
                .join("Grinding Gear Games")
                .join(GAME_FOLDER),
        );
    }
    standalone.into_iter().find(|candidate| candidate.is_dir())
}

fn documents_roots(home: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for variable in ["OneDrive", "OneDriveConsumer"] {
        if let Some(base) = env_path(variable) {
            roots.push(base.join("Documents"));
        }
    }
    if let Some(home) = home {
        roots.push(home.join("Documents"));
        roots.push(home.join("OneDrive").join("Documents"));
    }
    roots
}

fn join_all(base: &Path, parts: &[&str]) -> PathBuf {
    parts
        .iter()
        .fold(base.to_path_buf(), |path, part| path.join(part))
}

pub fn is_valid_pob_runtime(dir: &Path) -> bool {
    if !dir.join("Launch.lua").is_file()
        || !dir.join("Modules").join("Main.lua").is_file()
        || !dir.join("Classes").join("CalcsTab.lua").is_file()
    {
        return false;
    }
    if cfg!(windows) {
        return dir.join("lua51.dll").is_file();
    }
    true
}

pub fn find_pob_runtime(extra_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = extra_dir
        && is_valid_pob_runtime(dir)
    {
        return Some(dir.to_path_buf());
    }
    if !cfg!(windows) {
        return None;
    }
    let mut candidates = Vec::new();
    if let Some(base) = env_path("APPDATA") {
        candidates.push(base.join(POB_RUNTIME_FOLDER));
    }
    if let Some(base) = env_path("LOCALAPPDATA") {
        candidates.push(base.join("Programs").join(POB_RUNTIME_FOLDER));
    }
    for variable in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(base) = env_path(variable) {
            candidates.push(base.join(POB_RUNTIME_FOLDER));
        }
    }
    candidates
        .into_iter()
        .find(|candidate| is_valid_pob_runtime(candidate))
}

pub fn discover_paths() -> DiscoveredPaths {
    let home = env_path("USERPROFILE").or_else(|| env_path("HOME"));
    let documents = documents_roots(home.as_deref());
    let game_dir = find_game_dir(home.as_deref());
    let docs_dir = documents
        .iter()
        .map(|root| join_all(root, &DOCS_GAME_FOLDER))
        .find(|candidate| candidate.is_dir());
    let pob_dir = documents
        .iter()
        .map(|root| join_all(root, &POB_FOLDER))
        .find(|candidate| candidate.is_dir());
    let pob_runtime_dir = find_pob_runtime(None);
    let client_log = game_dir
        .as_ref()
        .map(|dir| dir.join("logs").join("Client.txt"))
        .filter(|path| path.is_file());
    let config_ini = docs_dir
        .as_ref()
        .map(|dir| dir.join(CONFIG_INI))
        .filter(|path| path.is_file());
    DiscoveredPaths {
        game_dir,
        client_log,
        docs_dir,
        config_ini,
        pob_dir,
        pob_runtime_dir,
    }
}
