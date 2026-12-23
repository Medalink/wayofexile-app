use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};
use wayofexile_core::model::{ActiveBuild, FriendProfile, ItemRarity, LinkedCharacter, StepKind};
use wayofexile_core::{Workspace, store};

use super::net::{self, Endpoints, IMAGE_CAP, JSON_CAP, Kind, REQUEST_TIMEOUT, Reply};
use super::trade::{self, Catalog};
use super::{Halt, Step, safe_name};
use crate::state;

const MAX_RESUME_WAIT: Duration = Duration::from_secs(600);
const RESUME_PAD: Duration = Duration::from_millis(50);
const CORE_CACHE_FILES: [&str; 2] = ["trade-static.json", "trade-items.json"];

static GENERATION: Mutex<u64> = Mutex::new(0);
static WAKE: Condvar = Condvar::new();
static MISSES: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

pub fn trigger() {
    let mut generation = GENERATION.lock().unwrap_or_else(PoisonError::into_inner);
    *generation = generation.wrapping_add(1);
    WAKE.notify_all();
}

fn superseded(gen_id: u64) -> bool {
    *GENERATION.lock().unwrap_or_else(PoisonError::into_inner) != gen_id
}

pub fn nap(total: Duration, gen_id: u64) -> Step<()> {
    if total.is_zero() {
        return if superseded(gen_id) {
            Err(Halt::Superseded)
        } else {
            Ok(())
        };
    }
    let deadline = Instant::now() + total;
    let mut generation = GENERATION.lock().unwrap_or_else(PoisonError::into_inner);
    loop {
        if *generation != gen_id {
            return Err(Halt::Superseded);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        let (guard, _) = WAKE
            .wait_timeout(generation, left)
            .unwrap_or_else(PoisonError::into_inner);
        generation = guard;
    }
}

fn next_generation(seen: u64) -> u64 {
    let mut generation = GENERATION.lock().unwrap_or_else(PoisonError::into_inner);
    while *generation == seen {
        generation = WAKE
            .wait(generation)
            .unwrap_or_else(PoisonError::into_inner);
    }
    *generation
}

pub fn start(app: AppHandle) {
    trigger();
    std::thread::spawn(move || {
        let mut seen = 0;
        loop {
            seen = next_generation(seen);
            sweep(&app, seen);
        }
    });
}

struct Ctx<'a> {
    app: &'a AppHandle,
    gen_id: u64,
    net: Endpoints,
    art_dir: PathBuf,
}

impl Ctx<'_> {
    fn alive(&self) -> Step<()> {
        if superseded(self.gen_id) {
            Err(Halt::Superseded)
        } else {
            Ok(())
        }
    }

    fn ggg(&self) -> PathBuf {
        self.art_dir.join("ggg")
    }

    fn download(&self, url: &str, cap: usize) -> Step<Reply> {
        self.download_with_timeout(url, cap, REQUEST_TIMEOUT)
    }

    fn download_with_timeout(&self, url: &str, cap: usize, timeout: Duration) -> Step<Reply> {
        let reply = net::get_with_timeout(url, cap, timeout);
        self.alive()?;
        let reply = reply.ok_or(Halt::Offline)?;
        match reply.status {
            200 => Ok(reply),
            403 | 408 | 429 | 500..=599 => Err(Halt::Offline),
            _ => Err(Halt::Failed),
        }
    }

    fn announce(&self, payload: &serde_json::Value) {
        let _ = self.app.emit("wayofexile:art-ready", payload);
    }
}

fn is_image(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || (bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP")
}

struct CacheFile<'a> {
    name: &'a str,
    url: String,
    cap: usize,
    timeout: Duration,
    convert: fn(&[u8]) -> Option<Vec<u8>>,
}

struct SyncState {
    changed: bool,
    all_ok: bool,
}

impl SyncState {
    fn new() -> Self {
        Self {
            changed: false,
            all_ok: true,
        }
    }

    fn ensure(&mut self, ctx: &Ctx<'_>, file: &CacheFile<'_>, force: bool) -> Step<()> {
        match ensure(ctx, file, force) {
            Ok(wrote) => {
                self.changed |= wrote;
                Ok(())
            }
            Err(Halt::Failed) => {
                self.all_ok = false;
                Ok(())
            }
            Err(halt) => Err(halt),
        }
    }
}

fn ensure(ctx: &Ctx<'_>, file: &CacheFile<'_>, force: bool) -> Step<bool> {
    if !safe_name(file.name) {
        return Err(Halt::Failed);
    }
    let path = ctx.ggg().join(file.name);
    if !force && path.is_file() {
        return Ok(false);
    }
    let reply = ctx.download_with_timeout(&file.url, file.cap, file.timeout)?;
    let bytes = (file.convert)(&reply.body).ok_or(Halt::Failed)?;
    store::write_atomic(&path, &bytes).map_err(|_| Halt::Failed)?;
    Ok(true)
}

fn patch_stale(ctx: &Ctx<'_>) -> Option<String> {
    let patch = wayofexile_core::GameData::get().patch.trim();
    if patch.is_empty() {
        return None;
    }
    let stored = std::fs::read_to_string(ctx.ggg().join("patch.txt")).ok();
    if stored.as_deref().map(str::trim) == Some(patch) {
        None
    } else {
        Some(patch.to_owned())
    }
}

fn ensure_trade(ctx: &Ctx<'_>, force: bool, sync: &mut SyncState) -> Step<()> {
    let base = &ctx.net.trade;
    sync.ensure(
        ctx,
        &CacheFile {
            name: "trade-static.json",
            url: format!("{base}/api/trade2/data/static"),
            cap: JSON_CAP,
            timeout: REQUEST_TIMEOUT,
            convert: trade::build_static,
        },
        force,
    )?;
    sync.ensure(
        ctx,
        &CacheFile {
            name: "trade-items.json",
            url: format!("{base}/api/trade2/data/items"),
            cap: JSON_CAP,
            timeout: REQUEST_TIMEOUT,
            convert: trade::build_catalog,
        },
        force,
    )?;
    Ok(())
}

fn push_candidate(
    seen: &mut BTreeSet<String>,
    found: &mut Vec<(String, String)>,
    art_dir: &Path,
    key: Option<&str>,
    title: &str,
) {
    let Some(key) = key.filter(|key| safe_name(key)) else {
        return;
    };
    let cached = art_dir.join(key).is_file() || art_dir.join("items").join(key).is_file();
    if !cached && seen.insert(key.to_owned()) {
        found.push((key.to_owned(), title.to_owned()));
    }
}

fn push_character_candidates(
    seen: &mut BTreeSet<String>,
    found: &mut Vec<(String, String)>,
    art_dir: &Path,
    linked: &LinkedCharacter,
    include_skills: bool,
) {
    for item in &linked.equipped_items {
        let is_distinct_unique = item.rarity == ItemRarity::Unique
            && !item.name.is_empty()
            && !item.name.eq_ignore_ascii_case(&item.base);
        if is_distinct_unique {
            let base_slug = wayofexile_core::builds::art_slug("item", &item.base, "png");
            let Some(unique_key) = wayofexile_core::builds::art_slug("item", &item.name, "png")
                .filter(|key| {
                    item.base_art_key.as_deref() != Some(key.as_str())
                        && base_slug.as_deref() != Some(key.as_str())
                })
            else {
                continue;
            };
            push_candidate(seen, found, art_dir, Some(&unique_key), &item.name);
        } else {
            push_candidate(seen, found, art_dir, item.art_key.as_deref(), &item.base);
        }
    }
    if include_skills {
        for skill in &linked.equipped_skills {
            push_candidate(
                seen,
                found,
                art_dir,
                skill.art_key.as_deref(),
                &skill.main_skill,
            );
            for (support, key) in skill.supports.iter().zip(skill.support_art_keys.iter()) {
                push_candidate(seen, found, art_dir, key.as_deref(), support);
            }
        }
    }
}

fn candidates(
    build: Option<&ActiveBuild>,
    linked: Option<&LinkedCharacter>,
    friends: &[FriendProfile],
    art_dir: &Path,
) -> Vec<(String, String)> {
    let mut seen = BTreeSet::new();
    let mut found = Vec::new();
    if let Some(build) = build {
        for step in build
            .steps
            .iter()
            .filter(|step| step.kind != StepKind::Passive)
        {
            push_candidate(
                &mut seen,
                &mut found,
                art_dir,
                step.art_key.as_deref(),
                &step.title,
            );
            for support in &step.supports {
                push_candidate(
                    &mut seen,
                    &mut found,
                    art_dir,
                    support.art_key.as_deref(),
                    &support.name,
                );
            }
        }
    }
    if let Some(linked) = linked {
        push_character_candidates(&mut seen, &mut found, art_dir, linked, true);
    }
    for friend in friends {
        if let Some(friend_linked) = friend.linked_character.as_ref() {
            push_character_candidates(&mut seen, &mut found, art_dir, friend_linked, false);
        }
    }
    found
}

struct Pending {
    statics: BTreeMap<String, String>,
    catalog: Catalog,
    urls: BTreeMap<String, String>,
    urls_path: PathBuf,
}

impl Pending {
    fn load(ctx: &Ctx<'_>) -> Self {
        let ggg = ctx.ggg();
        let urls_path = ggg.join("url-index.json");
        Self {
            statics: store::read_json_or_default(&ggg.join("trade-static.json"))
                .unwrap_or_default(),
            catalog: store::read_json_or_default(&ggg.join("trade-items.json")).unwrap_or_default(),
            urls: store::read_json_or_default(&urls_path).unwrap_or_default(),
            urls_path,
        }
    }

    fn remember(&mut self, key: &str, url: Option<String>) {
        match url {
            Some(url) => self.urls.insert(key.to_owned(), url),
            None => self.urls.remove(key),
        };
        let _ = store::write_json(&self.urls_path, &self.urls);
    }
}

fn miss(key: &str) {
    MISSES
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(key.to_owned());
}

fn missed(key: &str) -> bool {
    MISSES
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .contains(key)
}

fn download_icon(ctx: &Ctx<'_>, url: &str) -> Step<Vec<u8>> {
    let url = ctx.net.cdn_url(url).ok_or(Halt::Failed)?;
    let reply = ctx.download(&url, IMAGE_CAP)?;
    is_image(&reply.body)
        .then_some(reply.body)
        .ok_or(Halt::Failed)
}

fn search_icon_url(ctx: &Ctx<'_>, pending: &Pending, title: &str) -> Step<String> {
    let entry = pending
        .catalog
        .get(&title.to_lowercase())
        .ok_or(Halt::Failed)?;
    let base = &ctx.net.trade;
    let polite = ctx.net.polite();
    let body = trade::search_body(entry);
    let search_url = format!("{base}/api/trade2/search/poe2/Standard");
    let searched = net::limited(Kind::Search, polite, ctx.gen_id, || {
        net::post_json(&search_url, &body, JSON_CAP)
    })?;
    ctx.alive()?;
    if matches!(searched.status, 403 | 408 | 500..=599) {
        return Err(Halt::Offline);
    }
    if searched.status != 200 {
        return Err(Halt::Failed);
    }
    let (search_id, first) = trade::parse_search(&searched.body).ok_or(Halt::Failed)?;
    if !first.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err(Halt::Failed);
    }
    let fetch_url = format!(
        "{base}/api/trade2/fetch/{first}?query={}&realm=poe2",
        trade::percent_encode(&search_id)
    );
    let fetched = net::limited(Kind::Fetch, polite, ctx.gen_id, || {
        net::get(&fetch_url, JSON_CAP)
    })?;
    ctx.alive()?;
    if matches!(fetched.status, 403 | 408 | 500..=599) {
        return Err(Halt::Offline);
    }
    if fetched.status != 200 {
        return Err(Halt::Failed);
    }
    trade::parse_fetch_icon(&fetched.body)
        .and_then(|icon| ctx.net.cdn_url(&icon))
        .ok_or(Halt::Failed)
}

fn fetch_item(ctx: &Ctx<'_>, pending: &mut Pending, key: &str, title: &str) -> Step<()> {
    let known = pending
        .urls
        .get(key)
        .cloned()
        .or_else(|| pending.statics.get(&title.to_lowercase()).cloned());
    let direct = match known {
        Some(url) => match download_icon(ctx, &url) {
            Ok(bytes) => Some((url, bytes)),
            Err(Halt::Failed) => {
                pending.remember(key, None);
                None
            }
            Err(halt) => return Err(halt),
        },
        None => None,
    };
    let (url, bytes) = match direct {
        Some(found) => found,
        None => {
            let url = search_icon_url(ctx, pending, title)?;
            let bytes = download_icon(ctx, &url)?;
            (url, bytes)
        }
    };
    let path = ctx.art_dir.join("items").join(key);
    store::write_atomic(&path, &bytes).map_err(|_| Halt::Failed)?;
    pending.remember(key, Some(url));
    ctx.announce(&json!({ "kind": "item", "key": key }));
    Ok(())
}

fn ensure_items(
    ctx: &Ctx<'_>,
    active: Option<&ActiveBuild>,
    linked: Option<&LinkedCharacter>,
    friends: &[FriendProfile],
    changed: &mut bool,
) -> Step<()> {
    let wanted = candidates(active, linked, friends, &ctx.art_dir);
    if wanted.is_empty() {
        return Ok(());
    }
    let mut pending = Pending::load(ctx);
    for (key, title) in wanted {
        ctx.alive()?;
        if missed(&key) {
            continue;
        }
        match fetch_item(ctx, &mut pending, &key, &title) {
            Ok(()) => *changed = true,
            Err(Halt::Failed) if !pending.catalog.is_empty() => miss(&key),
            Err(Halt::Failed) => {}
            Err(halt) => return Err(halt),
        }
    }
    Ok(())
}

fn phases(
    ctx: &Ctx<'_>,
    active: Option<&ActiveBuild>,
    linked: Option<&LinkedCharacter>,
    friends: &[FriendProfile],
    changed: &mut bool,
) -> Step<()> {
    ctx.alive()?;
    let pending_patch = patch_stale(ctx);
    let force = pending_patch.is_some();
    let mut trade_sync = SyncState::new();
    ensure_trade(ctx, force, &mut trade_sync)?;
    if let Some(patch) = pending_patch.filter(|_| trade_sync.all_ok) {
        let ggg = ctx.ggg();
        if CORE_CACHE_FILES.iter().all(|name| ggg.join(name).is_file()) {
            let _ = store::write_atomic(&ggg.join("patch.txt"), patch.as_bytes());
        }
    }
    ensure_items(ctx, active, linked, friends, changed)
}

fn sweep(app: &AppHandle, gen_id: u64) {
    let workspace = app.state::<Workspace>();
    let enabled = workspace
        .load_settings()
        .is_ok_and(|settings| settings.fetch_official_art);
    let net = Endpoints::from_env();
    if !enabled || net.offline {
        return;
    }
    let ctx = Ctx {
        app,
        gen_id,
        net,
        art_dir: workspace.paths().art_dir(),
    };
    let active = workspace.active_build().ok().flatten();
    let progress = workspace.load_progress().ok();
    let char_key = workspace.active_character_key().ok();
    let mut linked = progress
        .as_ref()
        .zip(char_key.as_deref())
        .and_then(|(p, key)| p.linked_characters.get(key).cloned());
    if let Some(ref mut ch) = linked {
        wayofexile_core::import::regrade_linked_character(workspace.game(), ch, active.as_ref());
    }
    let mut friends = progress.map(|p| p.friends).unwrap_or_default();
    for friend in &mut friends {
        if let Some(ref mut ch) = friend.linked_character {
            wayofexile_core::import::normalize_linked_character_art(workspace.game(), ch);
        }
    }
    let mut changed = false;
    while let Err(Halt::Limited(wait)) = phases(
        &ctx,
        active.as_ref(),
        linked.as_ref(),
        &friends,
        &mut changed,
    ) {
        if changed {
            let _ = state::publish(app);
            changed = false;
        }
        if wait > MAX_RESUME_WAIT || nap(wait + RESUME_PAD, gen_id).is_err() {
            break;
        }
    }
    if changed {
        let _ = state::publish(app);
    }
}
