use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::builds::{self, BuildCatalog};
use crate::discover;
use crate::error::{Error, Result};
use crate::filter;
use crate::game_data::GameData;
use crate::grader;
use crate::import::{self, ImportSource, ImportedMaxrollBuild};
use crate::model::{
    ActiveBuild, AppSnapshot, BuildFormat, BuildSummary, CharacterProfile, CharacterSummary,
    DiscoveredPaths, FriendProfile, FriendWebStats, GuildMemberSummary, GuildSummary, HealthInfo,
    ItemGrade, LinkedCharacter, LogEvent, LogEventKind, LootFilterRef, LootFilterReport,
    OverlayConfig, PobCalcSummary, ProgressState, RunState, Settings, SettingsPatch, StepKind,
    UnmatchedLine, UpdaterStatus, VendorRegex, VettingEntry, VettingReport,
};
use crate::reducer;
use crate::store::{self, Paths};
use crate::tail::{self, IngestReport, TailState};

const MAX_ART_BYTES: u64 = 8 * 1024 * 1024;
const MAX_ART_KEY_CHARS: usize = 128;
const MAX_LEVEL: u8 = 100;
const BASE64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[derive(Debug, Clone)]
pub enum FieldUpdate<T> {
    Keep,
    Set(Option<T>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum StoredGradedItem {
    Tagged { context: String, grade: ItemGrade },
    Legacy(ItemGrade),
}

#[derive(Default)]
struct JournalCache {
    len: u64,
    modified: Option<SystemTime>,
    events: Vec<LogEvent>,
}

pub struct Workspace {
    paths: Paths,
    game: &'static GameData,
    catalog: Mutex<BuildCatalog>,
    journal: Mutex<JournalCache>,
    filters: Mutex<filter::FilterCache>,
    write_lock: Mutex<()>,
    last_overlay_revision: AtomicU64,
}

pub fn client_log_path(settings: &Settings) -> Option<PathBuf> {
    settings
        .game_dir
        .as_deref()
        .map(|dir| Path::new(dir).join("logs").join("Client.txt"))
}

fn system_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = u32::from(chunk[0]);
        let second = chunk.get(1).copied().map_or(0, u32::from);
        let third = chunk.get(2).copied().map_or(0, u32::from);
        let value = (first << 16) | (second << 8) | third;
        let sextet = |shift: u32| char::from(BASE64_TABLE[((value >> shift) & 0x3F) as usize]);
        out.push(sextet(18));
        out.push(sextet(12));
        out.push(if chunk.len() > 1 { sextet(6) } else { '=' });
        out.push(if chunk.len() > 2 { sextet(0) } else { '=' });
    }
    out
}

fn art_mime(key: &str) -> Option<&'static str> {
    let extension = Path::new(key).extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        _ => None,
    }
}

fn valid_art_key(key: &str) -> bool {
    !key.is_empty()
        && key.chars().count() <= MAX_ART_KEY_CHARS
        && !key.contains("..")
        && key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let base = stem.split('.').next().unwrap_or(stem);
    matches!(
        base.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn safe_display_stem(raw: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut prev_space = false;
    for ch in raw.chars() {
        if out.len() >= 80 {
            break;
        }
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    let trimmed = out.trim_matches(|ch: char| ch.is_whitespace() || ch == '.');
    if trimmed.is_empty() || is_windows_reserved_stem(trimmed) {
        fallback.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn count_image_files(dir: &Path) -> u32 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(std::result::Result::ok)
        .filter(|entry| {
            entry.file_type().is_ok_and(|kind| !kind.is_dir())
                && entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| art_mime(name).is_some())
        })
        .count() as u32
}

fn list_local_filters(docs_dir: Option<&Path>) -> Vec<String> {
    let Some(dir) = docs_dir else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(std::result::Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| !kind.is_dir()))
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_owned();
            name.to_ascii_lowercase()
                .ends_with(".filter")
                .then_some(name)
        })
        .collect();
    names.sort();
    names
}

fn old_fetcher_downloads(ggg_dir: &Path) -> std::collections::BTreeMap<String, Option<String>> {
    fs::read(ggg_dir.join("url-index.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn is_old_fetcher_ggg_file(name: &str) -> bool {
    matches!(
        name,
        "trade-static.json" | "trade-items.json" | "url-index.json" | "patch.txt"
    )
}

fn remove_dead_art_dir(dir: &Path, is_known_file: impl Fn(&str) -> bool) {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if !meta.file_type().is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries {
        let Ok(entry) = entry else {
            return;
        };
        let Ok(kind) = entry.file_type() else {
            return;
        };
        if kind.is_dir() || kind.is_symlink() {
            return;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            return;
        };
        if !is_known_file(&name) {
            return;
        }
    }
    let _ = fs::remove_dir_all(dir);
}

fn count_art_files(dir: &Path) -> u32 {
    count_image_files(dir)
}

impl Workspace {
    pub fn open(data_dir: impl Into<PathBuf>) -> Result<Self> {
        let dir = data_dir.into();
        Self::open_with(Paths::new(dir.clone(), dir))
    }

    pub fn open_default() -> Result<Self> {
        Self::open_with(store::default_locations())
    }

    pub fn open_with(paths: Paths) -> Result<Self> {
        for dir in [paths.settings_dir(), paths.data_dir()] {
            fs::create_dir_all(dir)
                .map_err(|err| Error::io(format!("creating {}", dir.display()), err))?;
        }
        let art_dir = paths.art_dir();
        let ggg_dir = art_dir.join("ggg");
        let downloads = old_fetcher_downloads(&ggg_dir);
        remove_dead_art_dir(&art_dir.join("items"), |name| downloads.contains_key(name));
        remove_dead_art_dir(&ggg_dir, is_old_fetcher_ggg_file);
        Ok(Self {
            paths,
            game: GameData::get(),
            catalog: Mutex::new(BuildCatalog::default()),
            journal: Mutex::new(JournalCache::default()),
            filters: Mutex::new(filter::FilterCache::default()),
            write_lock: Mutex::new(()),
            last_overlay_revision: AtomicU64::new(0),
        })
    }

    pub fn paths(&self) -> &Paths {
        &self.paths
    }

    pub fn game(&self) -> &'static GameData {
        self.game
    }

    pub fn discover_paths(&self) -> DiscoveredPaths {
        discover::discover_paths()
    }

    fn guard(&self) -> MutexGuard<'_, ()> {
        self.write_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    pub fn load_settings(&self) -> Result<Settings> {
        let mut settings: Settings = store::read_json_or_default(&self.paths.settings())?;
        settings.data_dir = self.paths.data_dir().to_string_lossy().into_owned();
        Ok(settings)
    }

    pub fn update_settings(&self, patch: SettingsPatch) -> Result<Settings> {
        let _guard = self.guard();
        let mut settings = self.load_settings()?;
        settings.apply(patch);
        store::write_json(&self.paths.settings(), &settings)?;
        Ok(settings)
    }

    pub fn disable_upload_groups(&self, refused: &[String]) -> Result<Vec<&'static str>> {
        let _guard = self.guard();
        let mut settings = self.load_settings()?;
        let mut turned_off = Vec::new();
        for key in refused {
            match key.as_str() {
                "sessions" if settings.upload.groups.sessions => {
                    settings.upload.groups.sessions = false;
                    turned_off.push("sessions");
                }
                "areas" if settings.upload.groups.areas => {
                    settings.upload.groups.areas = false;
                    turned_off.push("areas");
                }
                "levels" if settings.upload.groups.levels => {
                    settings.upload.groups.levels = false;
                    turned_off.push("levels");
                }
                "deaths" if settings.upload.groups.deaths => {
                    settings.upload.groups.deaths = false;
                    turned_off.push("deaths");
                }
                "rewards" if settings.upload.groups.rewards => {
                    settings.upload.groups.rewards = false;
                    turned_off.push("rewards");
                }
                "builds" if settings.upload.groups.builds => {
                    settings.upload.groups.builds = false;
                    turned_off.push("builds");
                }
                "gear" if settings.upload.groups.gear => {
                    settings.upload.groups.gear = false;
                    turned_off.push("gear");
                }
                _ => {}
            }
        }
        if !turned_off.is_empty() {
            store::write_json(&self.paths.settings(), &settings)?;
        }
        Ok(turned_off)
    }

    pub fn load_progress(&self) -> Result<ProgressState> {
        store::read_json_or_default(&self.paths.progress())
    }

    fn save_progress(&self, progress: &ProgressState) -> Result<()> {
        store::write_json(&self.paths.progress(), progress)
    }

    pub fn load_overlay(&self) -> Result<OverlayConfig> {
        let config: OverlayConfig = store::read_json_or_default(&self.paths.overlay())?;
        Ok(config.with_current_layout())
    }

    fn save_overlay(&self, mut config: OverlayConfig) -> Result<OverlayConfig> {
        let current: OverlayConfig = store::read_json_or_default(&self.paths.overlay())?;
        let floor = self.last_overlay_revision.load(Ordering::Relaxed);
        config.revision = current.revision.max(floor).saturating_add(1);
        store::write_json(&self.paths.overlay(), &config)?;
        self.last_overlay_revision
            .store(config.revision, Ordering::Relaxed);
        Ok(config)
    }

    pub fn set_overlay_config(&self, mut config: OverlayConfig) -> Result<OverlayConfig> {
        let _guard = self.guard();
        if config.fitted_height.is_none() {
            config.fitted_height = self.load_overlay()?.fitted_height;
        }
        self.save_overlay(config)
    }

    pub fn fit_overlay_to_screen(
        &self,
        monitor_height: f64,
        scale_factor: f64,
    ) -> Result<OverlayConfig> {
        let _guard = self.guard();
        let mut config = self.load_overlay()?;
        if !config.needs_screen_fit() {
            return Ok(config);
        }
        let game_height = self
            .load_settings()?
            .docs_dir
            .as_deref()
            .and_then(|dir| tail::read_config_ini(Path::new(dir)).game_height);
        let height = game_height.map_or(monitor_height, |height| {
            f64::from(height) / scale_factor.max(1.0)
        });
        config.fit_to_screen(height);
        self.save_overlay(config)
    }

    pub fn migrate_xprisk_for_screen(
        &self,
        monitor_width: f64,
        monitor_height: f64,
        scale_factor: f64,
    ) -> Result<OverlayConfig> {
        let _guard = self.guard();
        let mut config = self.load_overlay()?;
        if !config.needs_xprisk_migration() {
            return Ok(config);
        }
        let auto_fit = self.load_settings()?.docs_dir.as_deref().is_none_or(|dir| {
            tail::read_config_ini(Path::new(dir)).xprisk_should_auto_fit(
                monitor_width,
                monitor_height,
                scale_factor,
            )
        });
        config.migrate_xprisk(auto_fit);
        self.save_overlay(config)
    }

    pub fn set_overlay_visible(&self, visible: bool) -> Result<OverlayConfig> {
        let _guard = self.guard();
        let mut config = self.load_overlay()?;
        config.visible = visible;
        self.save_overlay(config)
    }

    pub fn set_overlay_edit_mode(&self, edit_mode: bool) -> Result<OverlayConfig> {
        let _guard = self.guard();
        let mut config = self.load_overlay()?;
        config.edit_mode = edit_mode;
        self.save_overlay(config)
    }

    pub fn ingest_now(&self) -> Result<IngestReport> {
        let _guard = self.guard();
        let settings = self.load_settings()?;
        let Some(log) = client_log_path(&settings) else {
            return Ok(IngestReport::default());
        };
        let (report, added_events) = tail::ingest_with_events(&self.paths, &log)?;
        if !added_events.is_empty() {
            let mut progress = self.load_progress()?;
            let mut dirty = false;
            let all_events = self.load_events()?;
            let discovered = reducer::discovered_characters(&all_events, self.game);
            if merge_discovered_characters(&mut progress, &discovered) {
                dirty = true;
            }
            let entered_char_select = batch_ended_at_character_select(
                &added_events,
                progress.pinned_character.as_deref(),
            );
            if entered_char_select && progress.pinned_character.is_some() {
                if let Some(prev) = progress.pinned_character.clone() {
                    sync_active_profile(&mut progress, &prev);
                }
                progress.pinned_character = None;
                progress.selected_character_session_ms = None;
                dirty = true;
            }
            let reduced_for_pin =
                reducer::reduce(&all_events, self.game, &ProgressState::default(), 0);
            if progress.pinned_character.is_none()
                && reduced_for_pin.detected_in_session
                && let Some(name) = reduced_for_pin.character_name
            {
                let identified_in_batch = added_events.iter().any(|event| {
                    matches!(
                        &event.kind,
                        LogEventKind::LevelUp { name: event_name, .. }
                            | LogEventKind::CharacterWhois { name: event_name, .. }
                            if event_name == &name
                    )
                });
                if identified_in_batch {
                    progress.hidden_characters.remove(&name);
                    activate_character_profile(&mut progress, &name, None, true);
                    dirty = true;
                }
            }
            if settings.auto_select_build {
                let reduced = reducer::reduce(&all_events, self.game, &progress, self.log_now_ms());
                let builds = self.refresh_builds_for(&settings);
                let newly_loaded = added_events
                    .iter()
                    .rev()
                    .find_map(|event| match &event.kind {
                        LogEventKind::BuildLoaded { file_name } => Some(file_name.as_str()),
                        _ => None,
                    });
                let target_loaded = newly_loaded.or_else(|| {
                    progress
                        .selected_build_id
                        .is_none()
                        .then_some(reduced.build_loaded_name.as_deref())
                        .flatten()
                });
                if let Some(loaded_name) = target_loaded
                    && let Some(matched) = find_matching_loaded_build(&builds, loaded_name)
                    && progress.selected_build_id.as_deref() != Some(matched.id.as_str())
                {
                    let char_key = loaded_character_key(&progress, &reduced);
                    progress.selected_build_id = Some(matched.id.clone());
                    progress.ticked_step_ids.clear();
                    clear_build_unticked_steps(&mut progress, &char_key, &matched.id);
                    if let Some(active) = progress.pinned_character.clone() {
                        sync_active_profile(&mut progress, &active);
                    }
                    dirty = true;
                }
                if let Some(level) = reduced.level
                    && advance_variant_for_level(&mut progress, &builds, level)
                {
                    let char_key = loaded_character_key(&progress, &reduced);
                    if let Some(next_id) = progress.selected_build_id.clone() {
                        clear_build_unticked_steps(&mut progress, &char_key, &next_id);
                    }
                    if let Some(active) = progress.pinned_character.clone() {
                        sync_active_profile(&mut progress, &active);
                    }
                    dirty = true;
                }
            }
            if dirty {
                self.save_progress(&progress)?;
            }
        }
        Ok(report)
    }

    pub fn load_events(&self) -> Result<Vec<LogEvent>> {
        let path = self.paths.journal();
        let meta = match fs::metadata(&path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let mut cache = self.journal.lock().unwrap_or_else(PoisonError::into_inner);
                *cache = JournalCache::default();
                return Ok(Vec::new());
            }
            Err(err) => return Err(Error::io(format!("reading {}", path.display()), err)),
        };
        let len = meta.len();
        let modified = meta.modified().ok();
        {
            let cache = self.journal.lock().unwrap_or_else(PoisonError::into_inner);
            if cache.len == len
                && cache.modified == modified
                && (len == 0 || !cache.events.is_empty())
            {
                return Ok(cache.events.clone());
            }
        }
        let events = store::read_jsonl(&path)?;
        let mut cache = self.journal.lock().unwrap_or_else(PoisonError::into_inner);
        cache.len = len;
        cache.modified = modified;
        cache.events.clone_from(&events);
        Ok(events)
    }

    fn load_vetting_entries(&self) -> Result<Vec<VettingEntry>> {
        store::read_jsonl(&self.paths.vetting())
    }

    fn unmatched_lines(entries: Vec<VettingEntry>) -> Vec<UnmatchedLine> {
        entries
            .into_iter()
            .filter_map(|entry| match entry {
                VettingEntry::Unmatched { ts_ms, ts, text } => {
                    Some(UnmatchedLine { ts_ms, ts, text })
                }
                VettingEntry::Signal { .. } => None,
            })
            .collect()
    }

    pub fn log_now_ms(&self) -> i64 {
        let state: TailState =
            store::read_json_or_default(&self.paths.tail_state()).unwrap_or_default();
        system_now_ms() + state.tz_offset_ms
    }

    pub fn refresh_builds(&self) -> Result<Vec<BuildSummary>> {
        let settings = self.load_settings()?;
        Ok(self.refresh_builds_for(&settings))
    }

    fn refresh_builds_for(&self, settings: &Settings) -> Vec<BuildSummary> {
        let docs = settings.docs_dir.as_deref().map(Path::new);
        let pob = settings.pob_dir.as_deref().map(Path::new);
        let imported = self.paths.builds_dir();
        let mut catalog = self.catalog.lock().unwrap_or_else(PoisonError::into_inner);
        catalog.refresh(self.game, docs, pob, Some(&imported))
    }

    fn catalog_active(&self, build_id: &str) -> Option<ActiveBuild> {
        let catalog = self.catalog.lock().unwrap_or_else(PoisonError::into_inner);
        catalog.active(build_id)
    }

    fn catalog_path(&self, build_id: &str) -> Option<PathBuf> {
        let catalog = self.catalog.lock().unwrap_or_else(PoisonError::into_inner);
        catalog.path_for(build_id)
    }

    pub fn active_build(&self) -> Result<Option<ActiveBuild>> {
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        let progress = self.load_progress()?;
        Ok(progress
            .selected_build_id
            .as_deref()
            .and_then(|id| self.catalog_active(id)))
    }

    pub fn run_state(&self) -> Result<RunState> {
        let progress = self.load_progress()?;
        let events = self.load_events()?;
        Ok(reducer::reduce(
            &events,
            self.game,
            &progress,
            self.log_now_ms(),
        ))
    }

    fn health(&self, settings: &Settings, builds: &[BuildSummary]) -> HealthInfo {
        let log = client_log_path(settings);
        let client_log_found = log.as_deref().is_some_and(Path::is_file);
        let ini = settings
            .docs_dir
            .as_deref()
            .map(|dir| tail::read_config_ini(Path::new(dir)))
            .unwrap_or_default();
        let state: TailState =
            store::read_json_or_default(&self.paths.tail_state()).unwrap_or_default();
        let art_pack_count = count_art_files(&self.paths.art_dir());
        let count_of = |format: BuildFormat| {
            builds
                .iter()
                .filter(|build| !build.imported && build.format == format)
                .count() as u32
        };
        HealthInfo {
            client_log_found,
            client_log_path: log.map(|path| path.to_string_lossy().into_owned()),
            dialogue_to_chat_on: ini.dialogue_to_chat,
            config_ini_found: ini.found,
            config_filter_id: ini.item_filter,
            local_filters: list_local_filters(settings.docs_dir.as_deref().map(Path::new)),
            build_count: count_of(BuildFormat::Build),
            pob_count: count_of(BuildFormat::Pob2),
            art_pack_count,
            watching: settings.watch && client_log_found,
            last_read_ts_ms: state.last_line_ts,
            hotkey_errors: std::collections::BTreeMap::new(),
        }
    }

    pub fn load_snapshot(&self) -> Result<AppSnapshot> {
        let settings = self.load_settings()?;
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let unmatched = Self::unmatched_lines(self.load_vetting_entries()?);
        let discovered = reducer::discovered_characters(&events, self.game);
        merge_discovered_characters(&mut progress, &discovered);
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let builds = self.refresh_builds_for(&settings);
        let health = self.health(&settings, &builds);
        let in_game_detected = run.detected_in_session && run.character_name.is_some();
        let (char_key, character_loaded) = loaded_character_state(&progress, &run);
        let active_character = if character_loaded {
            progress
                .pinned_character
                .clone()
                .or_else(|| run.character_name.clone())
        } else {
            None
        };
        let characters = build_character_summaries(
            &progress,
            active_character.as_deref(),
            in_game_detected
                .then_some(run.character_name.as_deref())
                .flatten(),
        );
        let linked_poeninja_url = progress.poeninja_links.get(&char_key).cloned();
        let mut linked_character = progress.linked_characters.get(&char_key).cloned();
        let linked_graph_ids: Vec<u32> = linked_character
            .as_ref()
            .map(|character| character.passive_graph_ids.clone())
            .unwrap_or_default();
        let manual_passives = progress.manual_passive_nodes.get(&char_key);
        let manual_passive_count = manual_passives.map_or(0, |map| map.len() as u32);
        let logged_passives: &[String] = if character_loaded {
            &run.allocated_passive_ids
        } else {
            &[]
        };
        let mut allocated_set: std::collections::BTreeSet<u32> = logged_passives
            .iter()
            .filter_map(|pid| self.game.passives.get(pid).map(|p| p.graph_id))
            .collect();
        allocated_set.extend(linked_graph_ids.iter().copied());
        if let Some(overrides) = manual_passives {
            for (&graph_id, &on) in overrides {
                if on {
                    allocated_set.insert(graph_id);
                } else {
                    allocated_set.remove(&graph_id);
                }
            }
        }
        let allocated_passive_weapon_sets: std::collections::BTreeMap<u32, u8> = linked_character
            .as_ref()
            .map(|character| {
                character
                    .passive_weapon_sets
                    .iter()
                    .filter(|(graph_id, _)| allocated_set.contains(graph_id))
                    .map(|(&graph_id, &ws)| (graph_id, ws))
                    .collect()
            })
            .unwrap_or_default();
        let allocated_passive_graph_ids: Vec<u32> = allocated_set.into_iter().collect();
        let active_build = progress
            .selected_build_id
            .as_deref()
            .and_then(|id| self.catalog_active(id))
            .map(|mut build| {
                let unticked = char_build_unticked_steps(&progress, &char_key, &build.id);
                builds::apply_auto_ticks(
                    self.game,
                    &mut build,
                    logged_passives,
                    linked_character.as_ref(),
                    manual_passives,
                    unticked,
                    run.level,
                );
                if let Some(custom) = progress.custom_vendor_regexes.get(&build.id) {
                    build.vendor_regexes.retain(|item| item.pattern != *custom);
                    build.vendor_regexes.insert(
                        0,
                        VendorRegex {
                            label: "Vendor regex".to_owned(),
                            pattern: custom.clone(),
                            source: "custom".to_owned(),
                        },
                    );
                }
                if let Some(custom_filter) = progress.custom_loot_filters.get(&build.id) {
                    build.loot_filters.retain(|item| item.url != *custom_filter);
                    build.loot_filters.insert(
                        0,
                        LootFilterRef {
                            label: "Custom loot filter".to_owned(),
                            url: custom_filter.clone(),
                        },
                    );
                }
                build
            });
        if let Some(ref mut linked) = linked_character {
            import::regrade_linked_character(self.game, linked, active_build.as_ref());
        }
        for friend in &mut progress.friends {
            if let Some(ref mut friend_linked) = friend.linked_character {
                import::normalize_linked_character_art(self.game, friend_linked);
            }
        }
        let active_filter_hints: Vec<&str> = [
            run.filter_loaded_id.as_deref(),
            health.config_filter_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        .collect();
        let loot_filter = {
            let mut cache = self.filters.lock().unwrap_or_else(PoisonError::into_inner);
            filter::analyze_cached(
                &mut cache,
                self.game,
                settings.docs_dir.as_deref().map(Path::new),
                &active_filter_hints,
                run.level.unwrap_or(1),
                run.area_level.unwrap_or(0),
                active_build.as_ref(),
            )
        };
        for tree in &self.game.atlas {
            let count = effective_atlas_count(&progress, &run, &tree.id).min(tree.notables);
            progress.atlas_counts.insert(tree.id.clone(), count);
        }
        let gem_progression = active_build.as_ref().and_then(|active| {
            self.catalog
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .gem_progression(active, &builds)
        });
        let current_ctx = self.grade_context_key(&progress, &run);
        let last_graded_item =
            match store::read_json_opt::<StoredGradedItem>(&self.paths.last_item())? {
                Some(StoredGradedItem::Tagged { context, grade }) if context == current_ctx => {
                    Some(grade)
                }
                Some(StoredGradedItem::Legacy(grade))
                    if grade.pob_impact.is_none() && grade.pob_note.is_none() =>
                {
                    Some(grade)
                }
                _ => None,
            };
        Ok(AppSnapshot {
            health,
            updater: UpdaterStatus::baseline(settings.track.as_deref()),
            settings,
            run,
            builds,
            active_build,
            gem_progression,
            progress,
            overlay: self.load_overlay()?,
            overlay_screen: None,
            last_graded_item,
            character_loaded,
            active_character,
            characters,
            linked_poeninja_url,
            linked_character,
            allocated_passive_graph_ids,
            allocated_passive_weapon_sets,
            manual_passive_count,
            loot_filter,
            vetting: reducer::build_vetting(&events, &unmatched),
        })
    }

    pub fn select_build(&self, build_id: &str) -> Result<ProgressState> {
        let _guard = self.guard();
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        if self.catalog_active(build_id).is_none() {
            return Err(Error::message(format!("unknown build id {build_id}")));
        }
        let mut progress = self.load_progress()?;
        let char_key = self.current_char_key(&progress)?;
        progress.selected_build_id = Some(build_id.to_owned());
        progress.ticked_step_ids.clear();
        clear_build_unticked_steps(&mut progress, &char_key, build_id);
        if let Some(active) = progress.pinned_character.clone() {
            sync_active_profile(&mut progress, &active);
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    fn select_imported_file(&self, path: &Path) -> Result<BuildSummary> {
        let settings = self.load_settings()?;
        let builds = self.refresh_builds_for(&settings);
        let id = builds::build_id(path);
        let summary = builds
            .into_iter()
            .find(|build| build.id == id)
            .ok_or_else(|| Error::message("Imported build could not be loaded after saving."))?;
        let mut progress = self.load_progress()?;
        let char_key = self.current_char_key(&progress)?;
        progress.selected_build_id = Some(summary.id.clone());
        progress.ticked_step_ids.clear();
        clear_build_unticked_steps(&mut progress, &char_key, &summary.id);
        if let Some(active) = progress.pinned_character.clone() {
            sync_active_profile(&mut progress, &active);
        }
        self.save_progress(&progress)?;
        Ok(summary)
    }

    fn save_pob_xml_locked(
        &self,
        xml: &str,
        name: Option<&str>,
        source_key: Option<&str>,
    ) -> Result<PathBuf> {
        let trimmed = xml.trim_start_matches('\u{feff}').trim();
        let title = name
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| import::derive_pob_name(trimmed, "Imported PoB2 Build"));
        let stem = safe_display_stem(&title, "Imported PoB2 Build");
        let tag = builds::short_hash(source_key.unwrap_or(trimmed));
        let suffix = format!("--{tag}.xml");
        let path = self.paths.builds_dir().join(format!("{stem}{suffix}"));
        builds::load_pob_text(
            self.game,
            trimmed,
            builds::build_id(&path),
            path.to_string_lossy().into_owned(),
            stem,
        )?;
        if source_key.is_some()
            && let Ok(entries) = fs::read_dir(self.paths.builds_dir())
        {
            for entry in entries.filter_map(std::result::Result::ok) {
                let candidate = entry.path();
                if candidate != path
                    && candidate.is_file()
                    && candidate
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.ends_with(&suffix))
                {
                    let _ = fs::remove_file(candidate);
                }
            }
        }
        store::write_atomic(&path, trimmed.as_bytes())?;
        Ok(path)
    }

    pub fn import_pob_xml(
        &self,
        xml: &str,
        name: Option<&str>,
        source_key: Option<&str>,
    ) -> Result<BuildSummary> {
        let _guard = self.guard();
        let path = self.save_pob_xml_locked(xml, name, source_key)?;
        self.select_imported_file(&path)
    }

    pub fn import_pob_code(
        &self,
        code: &str,
        name: Option<&str>,
        source_key: Option<&str>,
    ) -> Result<BuildSummary> {
        let xml = import::decode_pob_code(code)?;
        self.import_pob_xml(&xml, name, source_key)
    }

    fn save_planner_json_locked(&self, json: &str, name: Option<&str>) -> Result<PathBuf> {
        let trimmed = json.trim_start_matches('\u{feff}').trim();
        let mut parsed: serde_json::Value =
            serde_json::from_str(trimmed).map_err(|err| Error::json("parsing .build JSON", err))?;
        if let Some(custom) = name.map(str::trim).filter(|value| !value.is_empty())
            && let Some(obj) = parsed.as_object_mut()
        {
            obj.insert(
                "name".to_owned(),
                serde_json::Value::String(custom.to_owned()),
            );
        }
        let derived = parsed
            .get("name")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("Imported Build");
        let stem = safe_display_stem(derived, "Imported Build");
        let serialized = serde_json::to_string_pretty(&parsed)
            .map_err(|err| Error::json("encoding .build JSON", err))?;
        let tag = builds::short_hash(&serialized);
        let path = self.paths.builds_dir().join(format!("{stem}--{tag}.build"));
        builds::load_planner_text(
            self.game,
            &serialized,
            builds::build_id(&path),
            path.to_string_lossy().into_owned(),
            stem,
        )?;
        store::write_atomic(&path, serialized.as_bytes())?;
        Ok(path)
    }

    pub fn import_planner_json(&self, json: &str, name: Option<&str>) -> Result<BuildSummary> {
        let _guard = self.guard();
        let path = self.save_planner_json_locked(json, name)?;
        self.select_imported_file(&path)
    }

    pub fn import_maxroll_build(&self, imported: &ImportedMaxrollBuild) -> Result<BuildSummary> {
        let id_slug = import::safe_file_slug(&imported.planner_id);
        let prof_slug = import::safe_file_slug(&imported.profile_name);
        let identity = format!(
            "{}|{}|{}|{}",
            imported
                .source_url
                .as_deref()
                .unwrap_or(&imported.planner_id),
            imported.profile_index,
            imported.name,
            imported.profile_name
        );
        let tag = builds::short_hash(&identity);
        let path = self.paths.builds_dir().join(format!(
            "maxroll-{id_slug}-p{}-{prof_slug}--{tag}.maxroll.json",
            imported.profile_index
        ));
        builds::load_maxroll_value(
            self.game,
            imported,
            builds::build_id(&path),
            path.to_string_lossy().into_owned(),
        )?;
        let _guard = self.guard();
        store::write_json(&path, imported)?;
        self.select_imported_file(&path)
    }

    pub fn import_file_bytes(
        &self,
        file_name: &str,
        bytes: &[u8],
    ) -> Result<(Vec<BuildSummary>, BuildSummary)> {
        if bytes.len() > import::MAX_IMPORT_XML_BYTES {
            return Err(Error::message(
                "Uploaded build file exceeds 8 MB size limit.",
            ));
        }
        let is_zip = Path::new(file_name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
            || bytes.starts_with(&[0x50, 0x4b, 0x03, 0x04]);
        if !is_zip {
            let text = std::str::from_utf8(bytes)
                .map_err(|_| Error::message("Uploaded build file is not valid UTF-8 text."))?;
            let stem = Path::new(file_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| !s.trim().is_empty());
            let trimmed = text.trim_start_matches('\u{feff}').trim();
            let fallback = if trimmed.starts_with('{') && json_has_name(trimmed) {
                None
            } else {
                stem
            };
            let summary = self.import_inline(text, fallback, None)?;
            return Ok((vec![summary.clone()], summary));
        }

        let entries = import::extract_zip_build_entries(bytes)?;
        let _guard = self.guard();
        let mut saved_paths = Vec::new();
        for (entry_name, text) in entries {
            let stem = Path::new(&entry_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| !s.trim().is_empty());
            let trimmed = text.trim_start_matches('\u{feff}').trim();
            let saved = if trimmed.starts_with("<PathOfBuilding2")
                || (trimmed.starts_with("<?xml") && trimmed.contains("<PathOfBuilding2"))
            {
                self.save_pob_xml_locked(trimmed, stem, None).ok()
            } else if trimmed.starts_with('{') {
                let fallback = if json_has_name(trimmed) { None } else { stem };
                self.save_planner_json_locked(trimmed, fallback).ok()
            } else {
                None
            };
            if let Some(path) = saved
                && !saved_paths.contains(&path)
            {
                saved_paths.push(path);
            }
        }
        if saved_paths.is_empty() {
            return Err(Error::message(
                "No valid Path of Exile 2 .build or PoB2 .xml files found inside ZIP archive.",
            ));
        }
        let settings = self.load_settings()?;
        let catalog = self.refresh_builds_for(&settings);
        let mut imported = Vec::new();
        for path in &saved_paths {
            let id = builds::build_id(path);
            if let Some(summary) = catalog.iter().find(|build| build.id == id) {
                imported.push(summary.clone());
            }
        }
        if imported.is_empty() {
            return Err(Error::message("Imported builds could not be loaded."));
        }
        let current_level = self.load_progress().ok().and_then(|progress| {
            let events = self.load_events().ok()?;
            reducer::reduce(&events, self.game, &progress, self.log_now_ms()).level
        });
        let chosen = current_level
            .and_then(|lvl| {
                imported.iter().find(|build| {
                    import::parse_level_range_hint(&build.name)
                        .is_some_and(|(lo, hi)| lvl >= lo && lvl <= hi)
                })
            })
            .or_else(|| imported.first())
            .cloned()
            .ok_or_else(|| Error::message("Imported builds list was empty."))?;
        let mut progress = self.load_progress()?;
        let char_key = self.current_char_key(&progress)?;
        progress.selected_build_id = Some(chosen.id.clone());
        progress.ticked_step_ids.clear();
        clear_build_unticked_steps(&mut progress, &char_key, &chosen.id);
        self.save_progress(&progress)?;
        Ok((imported, chosen))
    }

    pub fn import_inline(
        &self,
        input: &str,
        name: Option<&str>,
        profile: Option<&str>,
    ) -> Result<BuildSummary> {
        match import::classify_source(input)? {
            ImportSource::InlinePobXml(xml) => self.import_pob_xml(&xml, name, None),
            ImportSource::InlinePobCode(code) => self.import_pob_code(&code, name, None),
            ImportSource::InlineJson(json) => {
                if let Ok(guide) = import::parse_maxroll_planner_json(&json, None) {
                    let profiles = import::list_maxroll_profiles(self.game, &guide);
                    let index = match profile.map(str::trim).filter(|value| !value.is_empty()) {
                        None => 0,
                        Some(wanted) => wanted
                            .parse::<usize>()
                            .ok()
                            .filter(|&idx| idx < profiles.len())
                            .or_else(|| {
                                profiles
                                    .iter()
                                    .find(|p| p.name.eq_ignore_ascii_case(wanted))
                                    .map(|p| p.index)
                            })
                            .ok_or_else(|| {
                                Error::message(format!("unknown Maxroll profile {wanted}"))
                            })?,
                    };
                    let mut selected = import::select_maxroll_profile(&guide, index)?;
                    if let Some(custom) = name.map(str::trim).filter(|value| !value.is_empty()) {
                        selected.name = custom.to_owned();
                    }
                    self.import_maxroll_build(&selected)
                } else {
                    self.import_planner_json(&json, name)
                }
            }
            ImportSource::MobalyticsExportCode => {
                Err(Error::message(import::MOBALYTICS_EXPORT_MSG))
            }
            ImportSource::UnsupportedUrl { host } => Err(Error::message(format!(
                "Direct URL import is not supported for {host}. Use a Maxroll, poe.ninja, or pobb.in PoE2 URL, a PoB2 share code, or .build JSON."
            ))),
            ImportSource::MaxrollGuideUrl { .. }
            | ImportSource::MaxrollPlannerUrl { .. }
            | ImportSource::PobbinUrl { .. }
            | ImportSource::PoeNinjaCharacterUrl { .. }
            | ImportSource::PoeNinjaPobUrl { .. } => Err(Error::message(
                "Remote URL imports run in the desktop app; pipe PoB2 code, XML, .build JSON, or Maxroll planner JSON to stdin for the CLI.",
            )),
        }
    }

    pub fn delete_imported_build(&self, build_id: &str) -> Result<()> {
        let _guard = self.guard();
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        let path = self
            .catalog_path(build_id)
            .ok_or_else(|| Error::message(format!("unknown build id {build_id}")))?;
        let builds_root = fs::canonicalize(self.paths.builds_dir())
            .map_err(|_| Error::message("Only imported builds can be removed."))?;
        let target = fs::canonicalize(&path)
            .map_err(|err| Error::io(format!("locating {}", path.display()), err))?;
        if target.parent() != Some(builds_root.as_path()) {
            return Err(Error::message("Only imported builds can be removed."));
        }
        fs::remove_file(&target)
            .map_err(|err| Error::io(format!("removing {}", target.display()), err))?;
        let mut progress = self.load_progress()?;
        if progress.selected_build_id.as_deref() == Some(build_id) {
            progress.selected_build_id = None;
            progress.ticked_step_ids.clear();
        }
        progress.unticked_steps.retain(|_, builds| {
            builds.remove(build_id);
            !builds.is_empty()
        });
        progress.custom_vendor_regexes.remove(build_id);
        progress.custom_loot_filters.remove(build_id);
        self.save_progress(&progress)?;
        self.refresh_builds_for(&settings);
        Ok(())
    }

    pub fn set_build_vendor_regex(
        &self,
        build_id: &str,
        pattern: Option<String>,
    ) -> Result<ProgressState> {
        let _guard = self.guard();
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        if self.catalog_active(build_id).is_none() {
            return Err(Error::message(format!("unknown build id {build_id}")));
        }
        let mut progress = self.load_progress()?;
        match pattern
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(trimmed) => {
                if trimmed.chars().count() > 250 {
                    return Err(Error::message(
                        "Vendor regex must be 250 characters or fewer (Path of Exile 2 search bar limit).",
                    ));
                }
                if trimmed.chars().any(char::is_control) {
                    return Err(Error::message(
                        "Vendor regex cannot contain control characters or line breaks.",
                    ));
                }
                progress
                    .custom_vendor_regexes
                    .insert(build_id.to_owned(), trimmed.to_owned());
            }
            None => {
                progress.custom_vendor_regexes.remove(build_id);
            }
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn set_build_loot_filter(
        &self,
        build_id: &str,
        url: Option<String>,
    ) -> Result<ProgressState> {
        let _guard = self.guard();
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        if self.catalog_active(build_id).is_none() {
            return Err(Error::message(format!("unknown build id {build_id}")));
        }
        let mut progress = self.load_progress()?;
        match url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(trimmed) => {
                if trimmed.chars().count() > 300
                    || trimmed.chars().any(char::is_control)
                    || !trimmed.to_ascii_lowercase().starts_with("https://")
                {
                    return Err(Error::message(
                        "Loot filter link must be an https:// URL (300 characters or fewer).",
                    ));
                }
                progress
                    .custom_loot_filters
                    .insert(build_id.to_owned(), trimmed.to_owned());
            }
            None => {
                progress.custom_loot_filters.remove(build_id);
            }
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn tick_step(&self, step_id: &str, on: bool) -> Result<ProgressState> {
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let (char_key, character_loaded) = loaded_character_state(&progress, &run);
        let selected_build_id = progress.selected_build_id.clone();
        progress.ticked_step_ids.retain(|known| known != step_id);
        if on {
            if let Some(build_id) = selected_build_id.as_deref() {
                remove_unticked_step(&mut progress, &char_key, build_id, step_id);
            }
            progress.ticked_step_ids.push(step_id.to_owned());
        } else {
            let settings = self.load_settings()?;
            self.refresh_builds_for(&settings);
            let qualifies_for_auto_tick = selected_build_id
                .as_deref()
                .and_then(|id| self.catalog_active(id))
                .is_some_and(|mut build| {
                    let logged_passives: &[String] = if character_loaded {
                        &run.allocated_passive_ids
                    } else {
                        &[]
                    };
                    let linked_character = progress.linked_characters.get(&char_key);
                    let manual_passives = progress.manual_passive_nodes.get(&char_key);
                    builds::apply_auto_ticks(
                        self.game,
                        &mut build,
                        logged_passives,
                        linked_character,
                        manual_passives,
                        &[],
                        run.level,
                    );
                    build
                        .steps
                        .iter()
                        .any(|step| step.id == step_id && step.auto_ticked)
                });
            if qualifies_for_auto_tick && let Some(build_id) = selected_build_id.as_deref() {
                insert_unticked_step(&mut progress, &char_key, build_id, step_id);
            }
        }
        if let Some(active) = progress.pinned_character.clone() {
            sync_active_profile(&mut progress, &active);
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn tick_all_due(&self) -> Result<ProgressState> {
        let _guard = self.guard();
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let Some(level) = run.level else {
            return Ok(progress);
        };
        let (char_key, character_loaded) = loaded_character_state(&progress, &run);
        let logged_passives: &[String] = if character_loaded {
            &run.allocated_passive_ids
        } else {
            &[]
        };
        let linked_character = progress.linked_characters.get(&char_key);
        let manual_passives = progress.manual_passive_nodes.get(&char_key);
        let selected_build_id = progress.selected_build_id.clone();
        let due: Vec<String> = selected_build_id
            .as_deref()
            .and_then(|id| self.catalog_active(id))
            .map(|mut build| {
                let unticked = char_build_unticked_steps(&progress, &char_key, &build.id);
                builds::apply_auto_ticks(
                    self.game,
                    &mut build,
                    logged_passives,
                    linked_character,
                    manual_passives,
                    unticked,
                    run.level,
                );
                build
                    .steps
                    .into_iter()
                    .filter(|step| {
                        step.level <= level
                            && !step.auto_ticked
                            && !progress.ticked_step_ids.contains(&step.id)
                    })
                    .map(|step| step.id)
                    .collect()
            })
            .unwrap_or_default();
        if let Some(build_id) = selected_build_id.as_deref() {
            for id in due {
                remove_unticked_step(&mut progress, &char_key, build_id, &id);
                progress.ticked_step_ids.push(id);
            }
        }
        if let Some(active) = progress.pinned_character.clone() {
            sync_active_profile(&mut progress, &active);
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn toggle_campaign_bonus(&self, stop_id: &str, claimed: bool) -> Result<ProgressState> {
        let _guard = self.guard();
        let valid = self
            .game
            .stops
            .iter()
            .any(|stop| stop.id == stop_id && stop.reward.is_some());
        if !valid {
            return Err(Error::message(format!(
                "unknown campaign bonus stop {stop_id}"
            )));
        }
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let char_key = loaded_character_key(&progress, &run);
        progress
            .claimed_bonuses
            .entry(char_key)
            .or_default()
            .insert(stop_id.to_owned(), claimed);
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn set_atlas(&self, tree_id: &str, delta: i32) -> Result<ProgressState> {
        let _guard = self.guard();
        let Some(tree) = self.game.atlas.iter().find(|tree| tree.id == tree_id) else {
            return Err(Error::message(format!("unknown atlas tree {tree_id}")));
        };
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let current = i64::from(effective_atlas_count(&progress, &run, tree_id));
        let next = u32::try_from((current + i64::from(delta)).clamp(0, i64::from(tree.notables)))
            .unwrap_or(0);
        progress.atlas_overrides.insert(tree_id.to_owned(), next);
        progress.atlas_counts.insert(tree_id.to_owned(), next);
        if let Some(active) = progress.pinned_character.clone() {
            sync_active_profile(&mut progress, &active);
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn set_manual_level(&self, level: Option<u8>) -> Result<ProgressState> {
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        match level {
            Some(value) => {
                if !(1..=MAX_LEVEL).contains(&value) {
                    return Err(Error::message("level must be between 1 and 100"));
                }
                progress.manual_level_override = Some(value);
                progress.manual_level_set_ms = Some(self.log_now_ms());
            }
            None => {
                progress.manual_level_override = None;
                progress.manual_level_set_ms = None;
            }
        }
        let settings = self.load_settings()?;
        if settings.auto_select_build
            && let Some(value) = progress.manual_level_override
        {
            let builds = self.refresh_builds_for(&settings);
            if advance_variant_for_level(&mut progress, &builds, value)
                && let Some(next_id) = progress.selected_build_id.clone()
            {
                let char_key = self.current_char_key(&progress)?;
                clear_build_unticked_steps(&mut progress, &char_key, &next_id);
            }
        }
        if let Some(active) = progress.pinned_character.clone() {
            sync_active_profile(&mut progress, &active);
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn set_pinned_character(&self, name: Option<String>) -> Result<ProgressState> {
        match name.and_then(|value| {
            let trimmed = value.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }) {
            Some(trimmed) => self.select_character(&trimmed),
            None => self.clear_active_character(),
        }
    }

    pub fn select_character(&self, raw_name: &str) -> Result<ProgressState> {
        let name = raw_name.trim();
        if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
            return Err(Error::message(
                "Character name must be 1 to 64 characters without control characters.",
            ));
        }
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let discovered = reducer::discovered_characters(&events, self.game);
        merge_discovered_characters(&mut progress, &discovered);
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        if let Some(prev) = progress.pinned_character.clone() {
            sync_active_profile(&mut progress, &prev);
        }
        progress.hidden_characters.remove(name);
        let session_mark = run.latest_session_ts_ms.max(1);
        activate_character_profile(&mut progress, name, Some(session_mark), false);
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn clear_active_character(&self) -> Result<ProgressState> {
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        if let Some(prev) = progress.pinned_character.clone() {
            sync_active_profile(&mut progress, &prev);
        }
        progress.pinned_character = None;
        progress.selected_character_session_ms = None;
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn remove_character(&self, raw_name: &str) -> Result<ProgressState> {
        let name = raw_name.trim();
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        progress.characters.remove(name);
        progress.claimed_bonuses.remove(name);
        progress.poeninja_links.remove(name);
        progress.linked_characters.remove(name);
        progress.manual_passive_nodes.remove(name);
        progress.unticked_steps.remove(name);
        if !name.is_empty() {
            progress.hidden_characters.insert(name.to_owned());
            let _ = fs::remove_file(self.paths.snapshot_xml(name));
        }
        if progress.pinned_character.as_deref() == Some(name) {
            progress.pinned_character = None;
            progress.selected_character_session_ms = None;
            progress.selected_build_id = None;
            progress.ticked_step_ids.clear();
            progress.atlas_counts.clear();
            progress.atlas_overrides.clear();
            progress.manual_level_override = None;
            progress.manual_level_set_ms = None;
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn reset_progress(&self) -> Result<ProgressState> {
        let _guard = self.guard();
        let previous = self.load_progress()?;
        let progress = ProgressState {
            selected_build_id: previous.selected_build_id,
            friends: previous.friends,
            guilds: previous.guilds,
            ..ProgressState::default()
        };
        let _ = fs::remove_dir_all(self.paths.snapshots_dir());
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn upsert_friend(
        &self,
        raw_name: &str,
        note: Option<String>,
        web_slug: Option<String>,
        source_url: Option<String>,
        guild_tag: Option<String>,
    ) -> Result<FriendProfile> {
        let name = raw_name.trim();
        if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
            return Err(Error::message(
                "Friend name must be 1 to 64 characters without control characters.",
            ));
        }
        let id = name.to_ascii_lowercase();
        let clean_opt = |value: Option<String>, limit: usize| -> Option<String> {
            value
                .map(|raw| raw.trim().to_owned())
                .filter(|text| !text.is_empty() && !text.chars().any(char::is_control))
                .map(|text| text.chars().take(limit).collect())
        };
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let profile =
            if let Some(existing) = progress.friends.iter_mut().find(|entry| entry.id == id) {
                existing.name = name.to_owned();
                if note.is_some() {
                    existing.note = clean_opt(note, 240);
                }
                if web_slug.is_some() {
                    existing.web_slug = clean_opt(web_slug, 80);
                }
                if source_url.is_some() {
                    existing.source_url = clean_opt(source_url, 500);
                }
                if guild_tag.is_some() {
                    existing.guild_tag = clean_opt(guild_tag, 16);
                }
                existing.clone()
            } else {
                let entry = FriendProfile {
                    id,
                    name: name.to_owned(),
                    aliases: Vec::new(),
                    note: clean_opt(note, 240),
                    guild_tag: clean_opt(guild_tag, 16),
                    web_slug: clean_opt(web_slug, 80),
                    source_url: clean_opt(source_url, 500),
                    web_stats: None,
                    linked_character: None,
                    pob_summary: None,
                    gear_from_web: false,
                    added_ts_ms: system_now_ms(),
                    last_synced_ms: None,
                };
                progress.friends.push(entry.clone());
                entry
            };
        self.save_progress(&progress)?;
        Ok(profile)
    }

    pub fn remove_friend(&self, raw_id: &str) -> Result<()> {
        let id = raw_id.trim().to_ascii_lowercase();
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        progress.friends.retain(|entry| entry.id != id);
        self.save_progress(&progress)?;
        Ok(())
    }

    pub fn get_friend(&self, raw_id: &str) -> Result<Option<FriendProfile>> {
        let id = raw_id.trim().to_ascii_lowercase();
        let progress = self.load_progress()?;
        Ok(progress.friends.into_iter().find(|entry| entry.id == id))
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "updates all optional friend snapshot sections atomically in one lock"
    )]
    pub fn update_friend_data(
        &self,
        raw_id: &str,
        web_stats: FieldUpdate<FriendWebStats>,
        linked: FieldUpdate<LinkedCharacter>,
        pob: FieldUpdate<PobCalcSummary>,
        source_url: FieldUpdate<String>,
        web_slug: FieldUpdate<String>,
        gear_from_web: FieldUpdate<bool>,
    ) -> Result<Option<FriendProfile>> {
        let id = raw_id.trim().to_ascii_lowercase();
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let Some(existing) = progress.friends.iter_mut().find(|entry| entry.id == id) else {
            return Ok(None);
        };
        if let FieldUpdate::Set(next_stats) = web_stats {
            if let Some(ref stats) = next_stats
                && !stats.slug.trim().is_empty()
            {
                existing.web_slug = Some(stats.slug.trim().to_owned());
            }
            existing.web_stats = next_stats;
        }
        if let FieldUpdate::Set(next_linked) = linked {
            existing.linked_character = next_linked;
        }
        if let FieldUpdate::Set(next_pob) = pob {
            existing.pob_summary = next_pob;
        }
        if let FieldUpdate::Set(next_url) = source_url {
            existing.source_url = next_url
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
        }
        if let FieldUpdate::Set(next_slug) = web_slug {
            existing.web_slug = next_slug
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
        }
        if let FieldUpdate::Set(next_from_web) = gear_from_web {
            existing.gear_from_web = next_from_web.unwrap_or(false);
        }
        existing.last_synced_ms = Some(system_now_ms());
        let updated = existing.clone();
        self.save_progress(&progress)?;
        Ok(Some(updated))
    }

    pub fn save_guild(&self, mut guild: GuildSummary) -> Result<GuildSummary> {
        let slug = guild.slug.trim().to_ascii_lowercase();
        if slug.is_empty() {
            return Err(Error::message("Guild slug cannot be empty."));
        }
        guild.slug = slug.clone();
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        if let Some(existing) = progress.guilds.iter_mut().find(|entry| entry.slug == slug) {
            if guild.invite_code.is_none() && existing.invite_code.is_some() {
                guild.invite_code.clone_from(&existing.invite_code);
            }
            if guild.role.is_none() && existing.role.is_some() {
                guild.role.clone_from(&existing.role);
            }
            if guild.members.is_empty() && !existing.members.is_empty() {
                guild.members.clone_from(&existing.members);
            }
            if guild.member_count == 0 && !guild.members.is_empty() {
                guild.member_count = guild.members.len() as u32;
            }
            *existing = guild.clone();
        } else {
            if guild.member_count == 0 && !guild.members.is_empty() {
                guild.member_count = guild.members.len() as u32;
            }
            progress.guilds.push(guild.clone());
        }
        self.save_progress(&progress)?;
        Ok(guild)
    }

    pub fn replace_remote_guilds(&self, remote: Vec<GuildSummary>) -> Result<()> {
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let previous: std::collections::HashMap<String, GuildSummary> = progress
            .guilds
            .iter()
            .filter(|entry| entry.remote)
            .map(|entry| (entry.slug.clone(), entry.clone()))
            .collect();
        let mut next: Vec<GuildSummary> = progress
            .guilds
            .into_iter()
            .filter(|entry| !entry.remote)
            .collect();
        for mut guild in remote {
            guild.slug = guild.slug.trim().to_ascii_lowercase();
            if let Some(prev) = previous.get(&guild.slug) {
                if guild.invite_code.is_none() {
                    guild.invite_code.clone_from(&prev.invite_code);
                }
                if guild.members.is_empty() && !prev.members.is_empty() {
                    guild.members.clone_from(&prev.members);
                }
            }
            guild.remote = true;
            next.push(guild);
        }
        progress.guilds = next;
        self.save_progress(&progress)?;
        Ok(())
    }

    pub fn update_guild_invite(
        &self,
        raw_slug: &str,
        invite_code: String,
    ) -> Result<Option<GuildSummary>> {
        let slug = raw_slug.trim().to_ascii_lowercase();
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let Some(existing) = progress.guilds.iter_mut().find(|entry| entry.slug == slug) else {
            return Ok(None);
        };
        existing.invite_code = Some(invite_code);
        existing.synced_ts_ms = Some(system_now_ms());
        let updated = existing.clone();
        self.save_progress(&progress)?;
        Ok(Some(updated))
    }

    pub fn remove_guild(&self, raw_slug: &str) -> Result<()> {
        let slug = raw_slug.trim().to_ascii_lowercase();
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        progress.guilds.retain(|entry| entry.slug != slug);
        self.save_progress(&progress)?;
        Ok(())
    }

    pub fn add_local_guild_member(
        &self,
        raw_slug: &str,
        raw_char_name: &str,
        role: Option<String>,
    ) -> Result<GuildSummary> {
        let slug = raw_slug.trim().to_ascii_lowercase();
        let char_name = raw_char_name.trim();
        if char_name.is_empty()
            || char_name.chars().count() > 64
            || char_name.chars().any(char::is_control)
        {
            return Err(Error::message(
                "Member character name must be 1 to 64 characters without control characters.",
            ));
        }
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let Some(guild) = progress.guilds.iter_mut().find(|entry| entry.slug == slug) else {
            return Err(Error::message(format!("Unknown guild {slug}.")));
        };
        if guild.remote {
            return Err(Error::message(
                "Members join synced guilds with an invite code.",
            ));
        }
        let role_clean = role
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
            .unwrap_or_else(|| "member".to_owned());
        if let Some(member) = guild.members.iter_mut().find(|entry| {
            entry
                .character_name
                .as_deref()
                .is_some_and(|name| name.eq_ignore_ascii_case(char_name))
        }) {
            member.character_name = Some(char_name.to_owned());
            member.role = role_clean;
        } else {
            guild.members.push(GuildMemberSummary {
                role: role_clean,
                character_name: Some(char_name.to_owned()),
                ..GuildMemberSummary::default()
            });
        }
        guild.member_count = guild.members.len() as u32;
        guild.character_count = guild
            .members
            .iter()
            .filter(|entry| entry.character_name.is_some())
            .count() as u32;
        let updated = guild.clone();
        self.save_progress(&progress)?;
        Ok(updated)
    }

    pub fn remove_local_guild_member(
        &self,
        raw_slug: &str,
        raw_char_name: &str,
    ) -> Result<GuildSummary> {
        let slug = raw_slug.trim().to_ascii_lowercase();
        let char_name = raw_char_name.trim();
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let Some(guild) = progress.guilds.iter_mut().find(|entry| entry.slug == slug) else {
            return Err(Error::message(format!("Unknown guild {slug}.")));
        };
        if guild.remote {
            return Err(Error::message(
                "Synced guild members must be removed through the server.",
            ));
        }
        guild.members.retain(|entry| {
            !entry
                .character_name
                .as_deref()
                .is_some_and(|name| name.eq_ignore_ascii_case(char_name))
        });
        guild.member_count = guild.members.len() as u32;
        guild.character_count = guild
            .members
            .iter()
            .filter(|entry| entry.character_name.is_some())
            .count() as u32;
        let updated = guild.clone();
        self.save_progress(&progress)?;
        Ok(updated)
    }

    fn current_char_key(&self, progress: &ProgressState) -> Result<String> {
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, progress, self.log_now_ms());
        Ok(loaded_character_key(progress, &run))
    }

    pub fn active_character_key(&self) -> Result<String> {
        let progress = self.load_progress()?;
        self.current_char_key(&progress)
    }

    pub fn save_linked_character(
        &self,
        char_key: &str,
        linked: LinkedCharacter,
        xml: Option<&str>,
        only_if_url_matches: Option<&str>,
    ) -> Result<bool> {
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let target_key = if char_key == "_default" && !linked.character_name.trim().is_empty() {
            let name = linked.character_name.trim().to_owned();
            let events = self.load_events()?;
            let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
            progress.hidden_characters.remove(&name);
            let session_mark = run.latest_session_ts_ms.max(1);
            activate_character_profile(&mut progress, &name, Some(session_mark), false);
            name
        } else {
            char_key.to_owned()
        };
        if let Some(expected_url) = only_if_url_matches
            && progress.poeninja_links.get(&target_key).map(String::as_str) != Some(expected_url)
        {
            return Ok(false);
        }
        let trimmed_name = linked.character_name.trim();
        if !trimmed_name.is_empty() {
            let profile = progress
                .characters
                .entry(trimmed_name.to_owned())
                .or_insert_with(|| CharacterProfile {
                    name: trimmed_name.to_owned(),
                    ..CharacterProfile::default()
                });
            if !linked.class_name.is_empty() {
                profile.class_name = Some(linked.class_name.clone());
            }
            if !linked.ascendancy.is_empty() {
                profile.ascendancy = Some(linked.ascendancy.clone());
            }
            if linked.level > 0 {
                profile.level = Some(linked.level);
            }
            profile.last_seen_ms = profile.last_seen_ms.max(linked.fetched_ts_ms);
            progress.hidden_characters.remove(trimmed_name);
        }
        if !linked.url.trim().is_empty() {
            progress
                .poeninja_links
                .insert(target_key.clone(), linked.url.clone());
        } else {
            progress.poeninja_links.remove(&target_key);
        }
        progress
            .linked_characters
            .insert(target_key.clone(), linked);
        if let Some(raw_xml) = xml.filter(|text| !text.trim().is_empty()) {
            store::write_atomic(&self.paths.snapshot_xml(&target_key), raw_xml.as_bytes())?;
        }
        self.save_progress(&progress)?;
        Ok(true)
    }

    pub fn unlink_poeninja_character(&self) -> Result<ProgressState> {
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let char_key = loaded_character_key(&progress, &run);
        progress.poeninja_links.remove(&char_key);
        progress.linked_characters.remove(&char_key);
        let _ = fs::remove_file(self.paths.snapshot_xml(&char_key));
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn active_pob_xml(&self) -> Result<Option<(String, String)>> {
        let settings = self.load_settings()?;
        let progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let char_key = loaded_character_key(&progress, &run);
        let snap_path = self.paths.snapshot_xml(&char_key);
        if snap_path.is_file()
            && let Ok(xml) = fs::read_to_string(&snap_path)
            && !xml.trim().is_empty()
        {
            return Ok(Some(("character".to_owned(), xml)));
        }
        let builds = self.refresh_builds_for(&settings);
        if let Some(build_id) = progress.selected_build_id.as_deref()
            && let Some(summary) = builds.iter().find(|entry| entry.id == build_id)
            && summary.format == BuildFormat::Pob2
            && let Ok(xml) = fs::read_to_string(&summary.path)
            && !xml.trim().is_empty()
        {
            return Ok(Some(("build".to_owned(), xml)));
        }
        Ok(None)
    }

    pub fn resolved_pob_runtime(&self) -> Option<PathBuf> {
        if let Ok(settings) = self.load_settings()
            && let Some(raw) = settings.pob_runtime_dir.as_deref()
        {
            let configured = PathBuf::from(raw);
            if discover::is_valid_pob_runtime(&configured) {
                return Some(configured);
            }
        }
        discover::find_pob_runtime(Some(&self.paths.pob_runtime_dir()))
    }

    fn grade_context_key(&self, progress: &ProgressState, run: &RunState) -> String {
        let char_key = loaded_character_key(progress, run);
        let build_id = progress.selected_build_id.as_deref().unwrap_or("");
        let fetched_ts = progress
            .linked_characters
            .get(&char_key)
            .map_or(0, |linked| linked.fetched_ts_ms);
        let has_xml = self.paths.snapshot_xml(&char_key).is_file();
        format!("{char_key}|{build_id}|{fetched_ts}|{has_xml}")
    }

    pub fn save_last_graded_item(&self, grade: &ItemGrade) -> Result<()> {
        let _guard = self.guard();
        let progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let context = self.grade_context_key(&progress, &run);
        let stored = StoredGradedItem::Tagged {
            context,
            grade: grade.clone(),
        };
        store::write_json(&self.paths.last_item(), &stored)
    }

    pub fn clear_last_graded_item(&self) -> Result<()> {
        let _guard = self.guard();
        match fs::remove_file(self.paths.last_item()) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(Error::io(
                format!("removing {}", self.paths.last_item().display()),
                err,
            )),
        }
    }

    pub fn toggle_passive_node(&self, graph_id: u32, allocated: bool) -> Result<ProgressState> {
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let (char_key, character_loaded) = loaded_character_state(&progress, &run);
        let base_from_log = character_loaded
            && run
                .allocated_passive_ids
                .iter()
                .filter_map(|pid| self.game.passives.get(pid).map(|p| p.graph_id))
                .any(|id| id == graph_id);
        let base_from_linked = progress
            .linked_characters
            .get(&char_key)
            .is_some_and(|c| c.passive_graph_ids.contains(&graph_id));
        let base_allocated = base_from_log || base_from_linked;
        if allocated == base_allocated {
            if let Some(map) = progress.manual_passive_nodes.get_mut(&char_key) {
                map.remove(&graph_id);
                if map.is_empty() {
                    progress.manual_passive_nodes.remove(&char_key);
                }
            }
        } else {
            progress
                .manual_passive_nodes
                .entry(char_key.clone())
                .or_default()
                .insert(graph_id, allocated);
        }
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        if let Some(build) = progress
            .selected_build_id
            .as_deref()
            .and_then(|id| self.catalog_active(id))
        {
            for step in build
                .steps
                .iter()
                .filter(|step| step.passive_graph_id == Some(graph_id))
            {
                remove_unticked_step(&mut progress, &char_key, &build.id, &step.id);
            }
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn clear_manual_passives(&self) -> Result<ProgressState> {
        let _guard = self.guard();
        let mut progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let char_key = loaded_character_key(&progress, &run);
        progress.manual_passive_nodes.remove(&char_key);
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        if let Some(build) = progress
            .selected_build_id
            .as_deref()
            .and_then(|id| self.catalog_active(id))
        {
            for step in build
                .steps
                .iter()
                .filter(|step| step.kind == StepKind::Passive)
            {
                remove_unticked_step(&mut progress, &char_key, &build.id, &step.id);
            }
        }
        self.save_progress(&progress)?;
        Ok(progress)
    }

    pub fn inspect_loot_filters(&self, force_rescan: bool) -> Result<LootFilterReport> {
        let settings = self.load_settings()?;
        let progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let builds = self.refresh_builds_for(&settings);
        let health = self.health(&settings, &builds);
        let active_build = progress
            .selected_build_id
            .as_deref()
            .and_then(|id| self.catalog_active(id));
        let active_filter_hints: Vec<&str> = [
            run.filter_loaded_id.as_deref(),
            health.config_filter_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        .collect();
        let mut cache = self.filters.lock().unwrap_or_else(PoisonError::into_inner);
        if force_rescan {
            cache.invalidate();
        }
        Ok(filter::analyze_cached(
            &mut cache,
            self.game,
            settings.docs_dir.as_deref().map(Path::new),
            &active_filter_hints,
            run.level.unwrap_or(1),
            run.area_level.unwrap_or(0),
            active_build.as_ref(),
        ))
    }

    pub fn write_level_loot_filter(
        &self,
        include_active_base: bool,
    ) -> Result<(PathBuf, LootFilterReport)> {
        let _guard = self.guard();
        let settings = self.load_settings()?;
        let docs = settings.docs_dir.as_deref().map(Path::new).ok_or_else(|| {
            Error::message(
                "Set your Path of Exile 2 Documents folder in Settings before writing a filter.",
            )
        })?;
        let progress = self.load_progress()?;
        let events = self.load_events()?;
        let run = reducer::reduce(&events, self.game, &progress, self.log_now_ms());
        let builds = self.refresh_builds_for(&settings);
        let health = self.health(&settings, &builds);
        let active_build = progress
            .selected_build_id
            .as_deref()
            .and_then(|id| self.catalog_active(id));
        let active_filter_hints: Vec<&str> = [
            run.filter_loaded_id.as_deref(),
            health.config_filter_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        .collect();
        let mut cache = self.filters.lock().unwrap_or_else(PoisonError::into_inner);
        filter::write_level_filter_cached(
            &mut cache,
            self.game,
            docs,
            &active_filter_hints,
            run.level.unwrap_or(1),
            run.area_level.unwrap_or(0),
            active_build.as_ref(),
            include_active_base,
        )
    }

    pub fn grade_item_only(&self, raw: &str) -> Result<Option<ItemGrade>> {
        let Some(item) = grader::parse_item(raw) else {
            return Ok(None);
        };
        let _guard = self.guard();
        let settings = self.load_settings()?;
        self.refresh_builds_for(&settings);
        let progress = self.load_progress()?;
        let active = progress
            .selected_build_id
            .as_deref()
            .and_then(|id| self.catalog_active(id));
        Ok(Some(grader::grade(&item, active.as_ref())))
    }

    pub fn grade_item_text(&self, raw: &str) -> Result<Option<ItemGrade>> {
        let grade = self.grade_item_only(raw)?;
        if let Some(ref value) = grade {
            self.save_last_graded_item(value)?;
        }
        Ok(grade)
    }

    pub fn vetting_report(&self) -> Result<VettingReport> {
        let events = self.load_events()?;
        let unmatched = Self::unmatched_lines(self.load_vetting_entries()?);
        Ok(reducer::build_vetting(&events, &unmatched))
    }

    pub fn export_vetting_report(&self) -> Result<PathBuf> {
        let _guard = self.guard();
        let report = self.vetting_report()?;
        let path = self.paths.vetting_report();
        store::write_json(&path, &report)?;
        Ok(path)
    }

    pub fn read_local_art(&self, key: &str) -> Result<Option<String>> {
        let Some(mime) = art_mime(key).filter(|_| valid_art_key(key)) else {
            return Ok(None);
        };
        let path = self.paths.art_dir().join(key);
        if !fs::metadata(&path).is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_ART_BYTES) {
            return Ok(None);
        }
        let bytes =
            fs::read(&path).map_err(|err| Error::io(format!("reading {}", path.display()), err))?;
        Ok(Some(format!(
            "data:{mime};base64,{}",
            base64_encode(&bytes)
        )))
    }
}

fn char_build_unticked_steps<'a>(
    progress: &'a ProgressState,
    char_key: &str,
    build_id: &str,
) -> &'a [String] {
    progress
        .unticked_steps
        .get(char_key)
        .and_then(|builds| builds.get(build_id))
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn clear_build_unticked_steps(progress: &mut ProgressState, char_key: &str, build_id: &str) {
    if let Some(builds) = progress.unticked_steps.get_mut(char_key) {
        builds.remove(build_id);
        if builds.is_empty() {
            progress.unticked_steps.remove(char_key);
        }
    }
}

fn remove_unticked_step(
    progress: &mut ProgressState,
    char_key: &str,
    build_id: &str,
    step_id: &str,
) {
    if let Some(builds) = progress.unticked_steps.get_mut(char_key) {
        if let Some(list) = builds.get_mut(build_id) {
            list.retain(|known| known != step_id);
            if list.is_empty() {
                builds.remove(build_id);
            }
        }
        if builds.is_empty() {
            progress.unticked_steps.remove(char_key);
        }
    }
}

fn insert_unticked_step(
    progress: &mut ProgressState,
    char_key: &str,
    build_id: &str,
    step_id: &str,
) {
    let list = progress
        .unticked_steps
        .entry(char_key.to_owned())
        .or_default()
        .entry(build_id.to_owned())
        .or_default();
    if !list.iter().any(|known| known == step_id) {
        list.push(step_id.to_owned());
    }
}

fn loaded_character_state(progress: &ProgressState, run: &RunState) -> (String, bool) {
    reducer::resolve_loaded_character(
        progress.pinned_character.as_deref(),
        progress.selected_character_session_ms,
        run.detected_in_session,
        run.character_name.as_deref(),
        run.latest_session_ts_ms,
    )
}

fn loaded_character_key(progress: &ProgressState, run: &RunState) -> String {
    loaded_character_state(progress, run).0
}

fn json_has_name(raw: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .and_then(|val| {
            val.get("name")
                .and_then(serde_json::Value::as_str)
                .map(|name| !name.trim().is_empty())
        })
        .unwrap_or(false)
}

fn normalized_build_stem(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(raw)
        .trim();
    let without_ext = base
        .strip_suffix(".maxroll.json")
        .or_else(|| Path::new(base).file_stem().and_then(|stem| stem.to_str()))
        .unwrap_or(base);
    let without_tag = match without_ext.rsplit_once("--") {
        Some((head, tail))
            if !head.is_empty()
                && tail.len() == 8
                && tail.bytes().all(|b| b.is_ascii_hexdigit()) =>
        {
            head
        }
        _ => without_ext,
    };
    without_tag.trim().to_ascii_lowercase()
}

fn find_matching_loaded_build<'a>(
    builds: &'a [BuildSummary],
    loaded_name: &str,
) -> Option<&'a BuildSummary> {
    let needle = normalized_build_stem(loaded_name);
    if needle.is_empty() {
        return None;
    }
    builds
        .iter()
        .find(|build| normalized_build_stem(&build.path) == needle)
        .or_else(|| {
            builds
                .iter()
                .find(|build| build.name.trim().to_ascii_lowercase() == needle)
        })
}

fn advance_variant_for_level(
    progress: &mut ProgressState,
    builds: &[BuildSummary],
    level: u8,
) -> bool {
    let Some(current_id) = progress.selected_build_id.as_deref() else {
        return false;
    };
    let Some(current) = builds.iter().find(|build| build.id == current_id) else {
        return false;
    };
    let Some((lo, hi)) = import::parse_level_range_hint(&current.name) else {
        return false;
    };
    if level >= lo && level <= hi {
        return false;
    }
    let Some(family) = import::variant_family_key(&current.name, current.source_url.as_deref())
    else {
        return false;
    };
    let Some(next) = builds.iter().find(|candidate| {
        candidate.id != current.id
            && import::variant_family_key(&candidate.name, candidate.source_url.as_deref())
                .as_deref()
                == Some(family.as_str())
            && import::parse_level_range_hint(&candidate.name)
                .is_some_and(|(cand_lo, cand_hi)| level >= cand_lo && level <= cand_hi)
    }) else {
        return false;
    };
    progress.selected_build_id = Some(next.id.clone());
    progress.ticked_step_ids.clear();
    true
}

fn effective_atlas_count(progress: &ProgressState, run: &RunState, tree_id: &str) -> u32 {
    if let Some(&override_val) = progress.atlas_overrides.get(tree_id) {
        return override_val;
    }
    if let Some(&saved) = progress.atlas_counts.get(tree_id).filter(|&&v| v > 0) {
        return saved;
    }
    run.auto_atlas_counts.get(tree_id).copied().unwrap_or(0)
}

fn sync_active_profile(progress: &mut ProgressState, name: &str) {
    let entry = progress
        .characters
        .entry(name.to_owned())
        .or_insert_with(|| CharacterProfile {
            name: name.to_owned(),
            ..CharacterProfile::default()
        });
    entry
        .selected_build_id
        .clone_from(&progress.selected_build_id);
    entry.ticked_step_ids.clone_from(&progress.ticked_step_ids);
    entry.atlas_counts.clone_from(&progress.atlas_counts);
    entry.atlas_overrides.clone_from(&progress.atlas_overrides);
    entry.manual_level_override = progress.manual_level_override;
    entry.manual_level_set_ms = progress.manual_level_set_ms;
}

fn profile_has_saved_state(profile: &CharacterProfile) -> bool {
    profile.selected_build_id.is_some()
        || !profile.ticked_step_ids.is_empty()
        || profile.atlas_counts.values().any(|&v| v > 0)
        || !profile.atlas_overrides.is_empty()
        || profile.manual_level_override.is_some()
}

fn activate_character_profile(
    progress: &mut ProgressState,
    name: &str,
    session_mark: Option<i64>,
    from_ingame_detection: bool,
) {
    let profile_has_state = progress
        .characters
        .get(name)
        .is_some_and(profile_has_saved_state);
    let any_profile_has_state = progress.characters.values().any(profile_has_saved_state);
    let switching_from_other = progress
        .pinned_character
        .as_deref()
        .is_some_and(|prev| prev != name);
    progress.pinned_character = Some(name.to_owned());
    progress.selected_character_session_ms = session_mark;
    if profile_has_state
        || any_profile_has_state
        || (!from_ingame_detection && switching_from_other)
    {
        let profile = progress
            .characters
            .entry(name.to_owned())
            .or_insert_with(|| CharacterProfile {
                name: name.to_owned(),
                ..CharacterProfile::default()
            })
            .clone();
        progress.selected_build_id = profile.selected_build_id;
        progress.ticked_step_ids = profile.ticked_step_ids;
        progress.atlas_counts = profile.atlas_counts;
        progress.atlas_overrides = profile.atlas_overrides;
        progress.manual_level_override = profile.manual_level_override;
        progress.manual_level_set_ms = profile.manual_level_set_ms;
    } else {
        sync_active_profile(progress, name);
    }
}

fn merge_discovered_characters(
    progress: &mut ProgressState,
    discovered: &[CharacterProfile],
) -> bool {
    let mut changed = false;
    for found in discovered {
        if progress.hidden_characters.contains(&found.name) {
            continue;
        }
        let entry = progress
            .characters
            .entry(found.name.clone())
            .or_insert_with(|| {
                changed = true;
                CharacterProfile {
                    name: found.name.clone(),
                    ..CharacterProfile::default()
                }
            });
        if found.class_name.is_some() && entry.class_name != found.class_name {
            entry.class_name.clone_from(&found.class_name);
            changed = true;
        }
        if found.level.is_some() && entry.level != found.level {
            entry.level = found.level;
            changed = true;
        }
        if found.area_name.is_some() && entry.area_name != found.area_name {
            entry.area_name.clone_from(&found.area_name);
            changed = true;
        }
        if found.last_seen_ms > entry.last_seen_ms {
            entry.last_seen_ms = found.last_seen_ms;
            changed = true;
        }
    }
    changed
}

fn batch_ended_at_character_select(events: &[LogEvent], pinned: Option<&str>) -> bool {
    let mut at_select = false;
    for event in events {
        match &event.kind {
            LogEventKind::AreaEntered { area_id, .. } if area_id == "CharacterSelect" => {
                at_select = true;
            }
            LogEventKind::LevelUp { name, .. } | LogEventKind::CharacterWhois { name, .. }
                if pinned.is_none_or(|p| p == name) =>
            {
                at_select = false;
            }
            _ => {}
        }
    }
    at_select
}

fn build_character_summaries(
    progress: &ProgressState,
    active_name: Option<&str>,
    detected_name: Option<&str>,
) -> Vec<CharacterSummary> {
    let mut list: Vec<CharacterSummary> = progress
        .characters
        .values()
        .map(|profile| {
            let linked = progress.linked_characters.get(&profile.name);
            let url_lower = progress
                .poeninja_links
                .get(&profile.name)
                .map(|url| url.trim().to_ascii_lowercase());
            let (snapshot_source, has_poeninja_link) = match url_lower.as_deref() {
                Some(url) if url.contains("poe.ninja") || url.contains("poe2.ninja") => {
                    (Some("poe.ninja".to_owned()), true)
                }
                Some(url) if url.contains("pobb.in") => (Some("pobb.in".to_owned()), false),
                Some("") | None if linked.is_some() => (Some("PoB2".to_owned()), false),
                _ => (None, false),
            };
            CharacterSummary {
                name: profile.name.clone(),
                class_name: profile.class_name.clone().or_else(|| {
                    linked
                        .map(|c| c.class_name.clone())
                        .filter(|s| !s.is_empty())
                }),
                ascendancy: profile.ascendancy.clone().or_else(|| {
                    linked
                        .map(|c| c.ascendancy.clone())
                        .filter(|s| !s.is_empty())
                }),
                level: profile
                    .manual_level_override
                    .or(profile.level)
                    .or_else(|| linked.map(|c| c.level).filter(|&l| l > 0)),
                area_name: profile.area_name.clone(),
                last_seen_ms: profile.last_seen_ms,
                selected_build_id: profile.selected_build_id.clone(),
                has_poeninja_link,
                snapshot_source,
                active: active_name == Some(profile.name.as_str()),
                detected_in_game: detected_name == Some(profile.name.as_str()),
            }
        })
        .collect();
    list.sort_by(|left, right| {
        right
            .active
            .cmp(&left.active)
            .then_with(|| right.last_seen_ms.cmp(&left.last_seen_ms))
            .then_with(|| {
                left.name
                    .to_ascii_lowercase()
                    .cmp(&right.name.to_ascii_lowercase())
            })
    });
    list
}
