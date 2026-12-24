use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use wayofexile_core::advice::{
    AdviceBaseline, AdviceLoadMeta, AdviceLoadOptions, AdviceObjective, AdviceResponse, AdviceRow,
    AdviceSection, ConditionValue, DeathTypeCounts, PassiveDeltaInput, partition_and_rank_rows,
    sanitize_baseline, survival_target_type,
};
use wayofexile_core::model::{AppSnapshot, PobSkillOption};
use wayofexile_core::{Workspace, store};

use crate::{
    advisor_prices::{Market, Prices},
    pob_engine,
    state::text,
};

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Preferences {
    focus_skills: Vec<usize>,
    conditions: BTreeMap<String, ConditionValue>,
    objective: AdviceObjective,
    dismissed: BTreeMap<String, String>,
    done_at: i64,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Section {
    rows: Vec<AdviceRow>,
    conditional: Vec<AdviceRow>,
    done: bool,
    note: Option<String>,
    #[serde(skip)]
    candidates: Vec<AdviceRow>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    generation: u64,
    revision: u64,
    preferences: Preferences,
    skills: Vec<PobSkillOption>,
    meta: Option<AdviceLoadMeta>,
    version: String,
    baseline: Option<AdviceBaseline>,
    target: String,
    tagged_target: bool,
    sections: BTreeMap<&'static str, Section>,
    managed_runtime: bool,
    paused: bool,
    save_error: Option<String>,
    error: Option<String>,
    status: &'static str,
    price_status: &'static str,
    price_hour: Option<String>,
}

#[derive(PartialEq, Serialize)]
struct Inputs {
    rules: &'static str,
    version: Option<String>,
    xml: String,
    options: AdviceLoadOptions,
}

#[derive(PartialEq)]
struct Key {
    character: String,
    inputs: Inputs,
}

#[derive(Default)]
struct Job {
    key: Option<Key>,
    deaths: DeathTypeCounts,
    market: Option<Market>,
    equipment: Option<pob_engine::Equipment>,
    page: Page,
    prices: Prices,
}

#[derive(Default)]
struct Cache {
    unsaved: BTreeMap<String, Preferences>,
    active: Job,
    recent: VecDeque<Job>,
}

#[derive(Default)]
pub struct Advisor {
    cache: Mutex<Cache>,
    starting: AtomicBool,
    focused: AtomicBool,
    paused: AtomicBool,
    run_now: AtomicU64,
    pause_until: AtomicI64,
}

#[derive(Clone, Serialize)]
struct SectionChange<'a> {
    generation: u64,
    revision: u64,
    status: &'static str,
    baseline: &'a Option<AdviceBaseline>,
    target: &'a str,
    sections: BTreeMap<&'static str, &'a Section>,
}

fn live_inputs(snapshot: &AppSnapshot) -> (PassiveDeltaInput, DeathTypeCounts) {
    let changes = &snapshot.passive_changes;
    let delta = PassiveDeltaInput {
        added: changes.added.clone(),
        removed: changes.removed.clone(),
        ..Default::default()
    };
    let count = |kind: &str| {
        snapshot
            .run
            .death_causes
            .get(kind)
            .copied()
            .unwrap_or_default()
    };
    (
        delta,
        DeathTypeCounts {
            physical: count("physical"),
            fire: count("fire"),
            cold: count("cold"),
            lightning: count("lightning"),
            chaos: count("chaos"),
        },
    )
}

fn preferences(
    workspace: &Workspace,
    character: &str,
    input: Option<Preferences>,
    fetched: i64,
    cache: &mut Cache,
) -> (Preferences, Option<String>) {
    let path = workspace.paths().data_dir().join("advisor.json");
    let records: Result<BTreeMap<String, serde_json::Value>, _> =
        store::read_json_or_default(&path);
    let record = records.as_ref().ok().and_then(|map| map.get(character));
    let read = |k: &str| record.and_then(|r| r.get(k)).cloned().unwrap_or_default();
    let disk = Preferences {
        objective: serde_json::from_value(read("objective")).unwrap_or_default(),
        focus_skills: serde_json::from_value(read("focusSkills")).unwrap_or_default(),
        conditions: serde_json::from_value(read("conditions")).unwrap_or_default(),
        dismissed: serde_json::from_value(read("dismissed")).unwrap_or_default(),
        done_at: read("doneAt").as_i64().unwrap_or_default(),
    };
    let previous = cache
        .unsaved
        .remove(character)
        .or_else(|| {
            if records.is_err()
                && cache
                    .active
                    .key
                    .as_ref()
                    .is_some_and(|key| key.character == character)
            {
                Some(cache.active.page.preferences.clone())
            } else {
                None
            }
        })
        .unwrap_or_else(|| disk.clone());
    let mut saved = input.unwrap_or_else(|| previous.clone());
    saved.done_at = previous.done_at;
    if saved
        .dismissed
        .iter()
        .any(|(k, v)| v == "done" && previous.dismissed.get(k) != Some(v))
    {
        saved.done_at = fetched;
    }
    if fetched > saved.done_at {
        saved.dismissed.retain(|_, v| v != "done");
    }
    let write = || -> Result<(), String> {
        let mut records = records.map_err(text)?;
        if disk == saved {
            return Ok(());
        }
        let record = records.entry(character.to_owned()).or_default();
        if !record.is_object() {
            *record = serde_json::json!({});
        }
        let before = serde_json::to_value(disk).map_err(text)?;
        let after = serde_json::to_value(&saved).map_err(text)?;
        for (k, v) in after.as_object().into_iter().flatten() {
            if before.get(k) != Some(v) {
                record[k] = v.clone();
            }
        }
        store::write_json(&path, &records).map_err(text)
    };
    let error = write().err();
    if error.is_some() {
        cache.unsaved.insert(character.to_owned(), saved.clone());
    }
    (saved, error)
}

fn playing(app: &AppHandle, generation: u64) -> bool {
    let state = app.state::<Advisor>();
    let paused = !state.focused.load(Ordering::Acquire)
        && state.run_now.load(Ordering::Acquire) != generation
        && state.pause_until.load(Ordering::Acquire) > wayofexile_core::pob_calc::now_ms();
    if state.paused.swap(paused, Ordering::AcqRel) != paused {
        let _ = app.emit("wayofexile:advice-paused", paused);
    }
    paused
}

pub fn window_focus(app: &AppHandle, focused: bool) {
    app.state::<Advisor>()
        .focused
        .store(focused, Ordering::Release);
    playing(app, pob_engine::current_generation(app));
}

pub fn sync_focus(app: &AppHandle, snapshot: &AppSnapshot) {
    let last = snapshot.health.last_read_ts_ms;
    let until = if snapshot.run.game_focused && !snapshot.run.game_closed && last > 0 {
        let age = app.state::<Workspace>().log_now_ms().saturating_sub(last);
        wayofexile_core::pob_calc::now_ms() + (300_000 - age.clamp(0, 300_000))
    } else {
        0
    };
    app.state::<Advisor>()
        .pause_until
        .store(until, Ordering::Release);
    playing(app, pob_engine::current_generation(app));
}

fn await_background(app: &AppHandle, generation: u64) -> Result<(), String> {
    loop {
        if pob_engine::current_generation(app) != generation || pob_engine::stopping(app) {
            return Err("Advice cancelled".into());
        }
        if !crate::watch::settled() {
            std::thread::sleep(Duration::from_millis(25));
            continue;
        }
        if !playing(app, generation) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

pub fn starting(app: &AppHandle) -> bool {
    app.state::<Advisor>().starting.load(Ordering::Acquire)
}

pub fn start(app: &AppHandle) {
    app.state::<Advisor>()
        .starting
        .store(true, Ordering::Release);
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        open_at_start(&handle);
        handle
            .state::<Advisor>()
            .starting
            .store(false, Ordering::Release);
    });
}

fn open_at_start(app: &AppHandle) {
    let workspace = app.state::<Workspace>();
    let Ok(snapshot) = workspace.load_snapshot() else {
        return;
    };
    let run = &snapshot.run;
    let endgame = !run.map_runs.is_empty()
        || run.maps_completed > 0
        || run.area_part.as_deref() == Some("Maps")
        || (run.area_part.is_none()
            && run
                .level
                .max(snapshot.linked_character.as_ref().map(|c| c.level))
                >= Some(65));
    if endgame
        && snapshot.linked_character.is_some()
        && let Some(character) = snapshot.active_character
    {
        let _ = open(app, character, None, false, false, false);
    }
}

#[derive(Serialize, Deserialize)]
struct Finished {
    rules: String,
    version: String,
    meta: AdviceLoadMeta,
    skills: Vec<PobSkillOption>,
    baseline: AdviceBaseline,
    sections: Vec<(AdviceSection, Option<String>, Vec<AdviceRow>)>,
    equipment: Option<pob_engine::Equipment>,
}

const SECTIONS: [AdviceSection; 6] = [
    AdviceSection::Passives,
    AdviceSection::Refunds,
    AdviceSection::Swaps,
    AdviceSection::Runes,
    AdviceSection::Anoints,
    AdviceSection::Supports,
];

impl Inputs {
    fn disk_path(&self, workspace: &Workspace) -> Option<std::path::PathBuf> {
        self.version.as_ref()?;
        let key = wayofexile_core::upload::payload_hash(&serde_json::to_string(self).ok()?);
        Some(
            workspace
                .paths()
                .data_dir()
                .join("advisor-cache")
                .join(format!("v2-{key}.json")),
        )
    }
}

impl Job {
    fn restore(&mut self, workspace: &Workspace) -> Option<()> {
        let inputs = &self.key.as_ref()?.inputs;
        let path = inputs.disk_path(workspace)?;
        let saved: Finished = store::read_json_opt(&path).ok()??;
        if inputs.rules != saved.rules
            || inputs.version.as_ref() != Some(&saved.version)
            || saved.sections.len() != SECTIONS.len()
        {
            return None;
        }
        self.set_baseline(saved.baseline);
        self.equipment = saved.equipment;
        self.page.version = saved.version;
        self.page.meta = Some(saved.meta);
        self.page.skills = saved.skills;
        for (kind, note, candidates) in saved.sections {
            self.page.sections.insert(
                kind.as_str(),
                Section {
                    done: true,
                    candidates,
                    note,
                    ..Default::default()
                },
            );
            self.rank(kind);
        }
        self.page.status = "ready";
        Some(())
    }

    fn finished(&self, workspace: &Workspace) -> Option<(std::path::PathBuf, Finished)> {
        if self.page.status != "ready" {
            return None;
        }
        let inputs = &self.key.as_ref()?.inputs;
        let path = inputs.disk_path(workspace)?;
        let sections = SECTIONS
            .into_iter()
            .map(|kind| {
                let result = self.page.sections.get(kind.as_str())?;
                Some((kind, result.note.clone(), result.candidates.clone()))
            })
            .collect::<Option<Vec<_>>>()?;
        Some((
            path,
            Finished {
                rules: inputs.rules.to_owned(),
                version: self.page.version.clone(),
                sections,
                skills: self.page.skills.clone(),
                meta: self.page.meta.clone()?,
                baseline: self.page.baseline.clone()?,
                equipment: self.equipment.clone(),
            },
        ))
    }
}

fn persist(app: &AppHandle, generation: u64) {
    let state = app.state::<Advisor>();
    let saved = {
        let mut cache = state.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let job = &mut cache.active;
        if job.page.generation != generation {
            return;
        }
        job.equipment = job
            .key
            .as_ref()
            .and_then(|key| pob_engine::equipment(app, generation, &key.inputs.xml));
        job.finished(&app.state::<Workspace>())
    };
    let Some((path, saved)) = saved else { return };
    let Ok(bytes) = serde_json::to_vec(&saved) else {
        return;
    };
    if store::write_atomic(&path, &bytes).is_err() {
        return;
    }
    let Some(dir) = path.parent() else { return };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<_> = entries
        .flatten()
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            name.starts_with('v') && name.ends_with(".json")
        })
        .collect();
    paths.sort_by_key(|e| std::cmp::Reverse(e.metadata().and_then(|m| m.modified()).ok()));
    for entry in paths.into_iter().skip(3) {
        let _ = std::fs::remove_file(entry.path());
    }
}

fn group_supports(section: &mut Section) {
    let socket = |row: &AdviceRow| {
        row.id
            .split(':')
            .skip(1)
            .take(2)
            .collect::<Vec<_>>()
            .join(":")
    };
    let mut empty = BTreeMap::new();
    for rows in [&mut section.rows, &mut section.conditional] {
        empty.extend(
            rows.iter()
                .filter(|row| row.id.starts_with("support-remove:"))
                .map(|row| (socket(row), row.score.unwrap_or_default())),
        );
        let mut slots = BTreeMap::new();
        rows.sort_by_key(|row| row.lineage);
        for row in std::mem::take(rows) {
            let slot = socket(&row);
            if empty
                .get(&slot)
                .is_some_and(|score| row.score.unwrap_or_default() < *score)
            {
                continue;
            }
            let key = (slot, row.lineage);
            if let Some(&i) = slots.get(&key) {
                let first: &mut AdviceRow = &mut rows[i];
                first.alternatives.push(row);
            } else {
                slots.insert(key, rows.len());
                rows.push(row);
            }
        }
    }
}

fn group_payments(rows: &mut Vec<AdviceRow>) {
    let mut by_path = BTreeMap::<Vec<u32>, usize>::new();
    let original = std::mem::take(rows);
    for row in original {
        if let Some(index) = by_path.get(&row.add_nodes) {
            let first = &mut rows[*index];
            if first.weapon_set != row.weapon_set
                && first.dps_pct == row.dps_pct
                && first.ehp_pct == row.ehp_pct
                && first.max_hit == row.max_hit
                && first.assumes == row.assumes
                && first.checked_options == row.checked_options
                && first.immunity_lost == row.immunity_lost
                && first.immunity_gained == row.immunity_gained
            {
                first.alternatives.push(row);
                continue;
            }
        }
        by_path.insert(row.add_nodes.clone(), rows.len());
        rows.push(row);
    }
}

impl Job {
    fn rank(&mut self, section: AdviceSection) {
        let Some(baseline) = self.page.baseline.as_ref() else {
            return;
        };
        let Some(result) = self.page.sections.get_mut(section.as_str()) else {
            return;
        };
        (result.rows, result.conditional, _) = partition_and_rank_rows(
            section,
            result.candidates.clone(),
            self.page.preferences.objective,
            baseline,
            &self.deaths,
            self.prices.snapshot.as_ref(),
        );
        if section == AdviceSection::Passives {
            group_payments(&mut result.rows);
            group_payments(&mut result.conditional);
        } else if section == AdviceSection::Supports {
            group_supports(result);
        }
    }

    fn update_prices(&mut self, prices: Prices) {
        self.page.price_hour = prices.snapshot.as_ref().map(|p| p.hour.clone());
        self.page.price_status = if prices.offline {
            "offline"
        } else if prices.snapshot.is_some() {
            "ready"
        } else {
            "missing"
        };
        self.prices = prices;
        self.rank(AdviceSection::Runes);
        self.rank(AdviceSection::Anoints);
    }

    fn set_baseline(&mut self, baseline: AdviceBaseline) {
        self.page.baseline = Some(sanitize_baseline(baseline));
        self.retarget();
    }

    fn retarget(&mut self) {
        if let Some(baseline) = &self.page.baseline {
            self.page.target = survival_target_type(baseline, &self.deaths)
                .as_str()
                .to_owned();
        }
    }

    fn rerank(&mut self, fresh: Page, deaths: DeathTypeCounts) {
        let changed =
            self.page.preferences.objective != fresh.preferences.objective || self.deaths != deaths;
        self.page.preferences = fresh.preferences;
        self.page.save_error = fresh.save_error;
        self.page.managed_runtime = fresh.managed_runtime;
        self.page.tagged_target = fresh.tagged_target;
        self.deaths = deaths;
        if changed {
            self.retarget();
            for section in SECTIONS {
                self.rank(section);
            }
        }
    }

    fn append(&mut self, mut response: AdviceResponse) {
        let section = response.section;
        let result = self.page.sections.entry(section.as_str()).or_default();
        result.candidates.append(&mut response.rows);
        result.done = response.done;
        if response.section_note.is_some() {
            result.note = response.section_note;
        }
        self.rank(section);
        if section == AdviceSection::Supports && response.done {
            self.page.status = "ready";
        }
    }
}

fn update(
    app: &AppHandle,
    generation: u64,
    section: Option<AdviceSection>,
    change: impl FnOnce(&mut Job),
) {
    let state = app.state::<Advisor>();
    let mut cache = state.cache.lock().unwrap_or_else(PoisonError::into_inner);
    let job = &mut cache.active;
    if job.page.generation != generation || pob_engine::current_generation(app) != generation {
        return;
    }
    job.page.paused = playing(app, job.page.generation);
    change(job);
    job.page.revision += 1;
    let page = &job.page;
    if let Some(section) = section {
        let Some(result) = page.sections.get(section.as_str()) else {
            return;
        };
        let _ = app.emit(
            "wayofexile:advice",
            SectionChange {
                generation,
                revision: page.revision,
                status: page.status,
                baseline: &page.baseline,
                target: &page.target,
                sections: BTreeMap::from([(section.as_str(), result)]),
            },
        );
    } else {
        let _ = app.emit("wayofexile:advice", page);
    }
}

fn calculate(app: &AppHandle, generation: u64, cached: bool) -> Result<(), String> {
    let mut published: [HashSet<String>; SECTIONS.len()] = Default::default();
    let mut resumed = false;
    'load: loop {
        await_background(app, generation)?;
        let (summary, mut meta) = pob_engine::load_advice(app, generation)?;
        let baseline = meta
            .baseline
            .take()
            .ok_or("PoB2 did not return an advice baseline")?;
        let token = meta.build_token.clone();
        let mut reused = false;
        update(app, generation, None, |job| {
            if !resumed {
                reused = cached && job.page.version == summary.runtime_version;
                if !reused {
                    job.page.sections.clear();
                    job.set_baseline(baseline);
                    job.page.status = "loading";
                }
            }
            job.page.meta = Some(meta);
            job.page.skills = summary.skill_groups;
            job.page.version = summary.runtime_version;
        });
        if reused {
            persist(app, generation);
            return Ok(());
        }
        for (section, shown) in SECTIONS.into_iter().zip(&mut published) {
            let mut cursor = 0;
            let mut pending = Vec::new();
            let mut last_publish = None;
            loop {
                await_background(app, generation)?;
                let Some(mut response) =
                    pob_engine::advice_chunk(app, generation, section, cursor, &token)?
                else {
                    resumed = true;
                    app.state::<Advisor>()
                        .run_now
                        .store(generation, Ordering::Release);
                    continue 'load;
                };
                let done = response.done;
                let next = response.next_cursor;
                response.rows.retain(|row| !shown.contains(&row.id));
                pending.append(&mut response.rows);
                if done
                    || (!pending.is_empty()
                        && last_publish
                            .is_none_or(|at: Instant| at.elapsed() >= Duration::from_millis(600)))
                {
                    last_publish = Some(Instant::now());
                    response.rows = std::mem::take(&mut pending);
                    shown.extend(response.rows.iter().map(|row| row.id.clone()));
                    update(app, generation, Some(section), |job| job.append(response));
                }
                if done {
                    break;
                }
                cursor = next
                    .filter(|n| *n > cursor)
                    .ok_or("PoB2 stopped before the section was complete.")?;
            }
        }
        persist(app, generation);
        return Ok(());
    }
}

fn refresh_prices(app: &AppHandle, job: &mut Job, retry: bool) {
    let Some(market) = job.market.clone().filter(|_| job.prices.due(retry)) else {
        return;
    };
    if job.prices.snapshot.is_none() {
        job.page.price_status = "loading";
    }
    let app = app.clone();
    let generation = job.page.generation;
    tauri::async_runtime::spawn(async move {
        let prices = market.refresh(retry).await;
        update(&app, generation, None, |job| {
            if job.market.as_ref() == Some(&market) {
                job.update_prices(prices);
            }
        });
    });
}

fn open(
    app: &AppHandle,
    character: String,
    preferences: Option<Preferences>,
    retry: bool,
    retry_prices: bool,
    run_now: bool,
) -> Result<Page, String> {
    let state = app.state::<Advisor>();
    let mut cache = state.cache.lock().unwrap_or_else(PoisonError::into_inner);
    let workspace = app.state::<Workspace>();
    let snapshot = workspace.load_snapshot().map_err(text)?;
    sync_focus(app, &snapshot);
    if snapshot.active_character.as_deref() != Some(character.as_str())
        || character.is_empty()
        || snapshot.run.character_confidence == wayofexile_core::model::CharacterConfidence::None
    {
        return Ok(Page {
            status: "unknown",
            ..Page::default()
        });
    }
    let fetched = snapshot
        .linked_character
        .as_ref()
        .map_or(0, |c| c.fetched_ts_ms);
    let (prefs, save_error) =
        self::preferences(&workspace, &character, preferences, fetched, &mut cache);
    let mut page = Page {
        preferences: prefs,
        save_error,
        price_status: "missing",
        ..Page::default()
    };
    let Some(link) = snapshot.linked_character.as_ref() else {
        page.status = "snapshot";
        return Ok(page);
    };
    let Some((_, xml)) = workspace
        .active_pob_xml()
        .map_err(text)?
        .filter(|(source, _)| source == "character")
    else {
        page.status = "snapshot";
        return Ok(page);
    };
    let Some(runtime) = workspace.resolved_pob_runtime() else {
        page.status = "runtime";
        return Ok(page);
    };
    page.managed_runtime = runtime == workspace.paths().pob_runtime_dir();
    let (passive_delta, deaths) = live_inputs(&snapshot);
    page.tagged_target = deaths.dominant_death_type().is_some();
    let options = AdviceLoadOptions {
        advice_mode: true,
        level: snapshot.run.level.map(u32::from),
        focus_skills: page.preferences.focus_skills.clone(),
        conditions: page.preferences.conditions.clone(),
        passive_delta,
        ..AdviceLoadOptions::default()
    };
    let league = if link.league.is_empty() {
        snapshot.run.stats.league.as_deref().unwrap_or_default()
    } else {
        &link.league
    };
    let market = Market::new(&workspace, &snapshot.settings.upload.server, league);
    let key = Key {
        character,
        inputs: Inputs {
            rules: wayofexile_core::pob_worker::advice_rules(),
            version: wayofexile_core::pob_calc::runtime_version(&runtime),
            xml,
            options,
        },
    };
    let job = &mut cache.active;
    let current = job.key.as_ref() == Some(&key);
    let retry = retry || (current && job.page.status == "error");
    if !retry && current && job.page.generation == pob_engine::current_generation(app) {
        if run_now {
            state.run_now.store(job.page.generation, Ordering::Release);
        }
        job.page.paused = playing(app, job.page.generation);
        job.rerank(page, deaths);
        if job.market != market {
            job.market.clone_from(&market);
            job.update_prices(market.as_ref().map(Market::read).unwrap_or_default());
        }
        refresh_prices(app, job, retry_prices);
        job.page.revision += 1;
        return Ok(job.page.clone());
    }
    if workspace.active_character_key().map_err(text)? != key.character {
        return Err("The selected character changed. Open Advisor again.".to_owned());
    }
    let generation = pob_engine::activate_advice(app, key.inputs.options.clone());
    let previous = std::mem::take(&mut cache.active);
    if previous.page.status == "ready" && !(retry && current) {
        cache.recent.push_front(previous);
    }
    let saved = cache
        .recent
        .iter()
        .position(|j| j.key.as_ref() == Some(&key))
        .and_then(|i| cache.recent.remove(i));
    cache.recent.truncate(2);
    let mut cached = saved.is_some() && !retry;
    if let Some(mut saved) = saved.filter(|_| !retry) {
        saved.rerank(page, deaths);
        cache.active = saved;
    } else {
        page.status = "loading";
        cache.active = Job {
            key: Some(key),
            deaths,
            page,
            ..Job::default()
        };
    }
    let job = &mut cache.active;
    if !cached && !retry {
        cached = job.restore(&workspace).is_some();
    }
    job.page.generation = generation;
    job.page.paused = playing(app, generation);
    job.market.clone_from(&market);
    job.update_prices(market.as_ref().map(Market::read).unwrap_or_default());
    refresh_prices(app, job, retry);
    let served = cached
        && job
            .key
            .as_ref()
            .zip(job.equipment.as_ref())
            .is_some_and(|(key, equipment)| {
                pob_engine::restore_equipment(app, generation, &runtime, &key.inputs.xml, equipment)
            });
    if !served {
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(err) = calculate(&handle, generation, cached) {
                update(&handle, generation, None, |job| {
                    job.page.status = "error";
                    job.page.error = Some(err);
                });
            }
        });
    }
    Ok(job.page.clone())
}

#[tauri::command]
pub async fn pob_advice(
    app: AppHandle,
    character: String,
    preferences: Option<Preferences>,
    retry: Option<bool>,
    retry_prices: Option<bool>,
    run_now: Option<bool>,
) -> Result<Page, String> {
    tauri::async_runtime::spawn_blocking(move || {
        open(
            &app,
            character,
            preferences,
            retry.unwrap_or(false),
            retry_prices.unwrap_or(false),
            run_now.unwrap_or(false),
        )
    })
    .await
    .map_err(text)?
}
