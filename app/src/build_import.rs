use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::Client;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use wayofexile_core::import::{
    self, ImportSource, MOBALYTICS_EXPORT_MSG, MaxrollGuide, MaxrollProfileInfo,
};
use wayofexile_core::model::{AppSnapshot, BuildSummary, SnapshotOrigin};
use wayofexile_core::upload::payload_hash;
use wayofexile_core::{Workspace, builds, store};

use crate::state::{publish, text};

const MAXROLL_ENV: &str = "WAYOFEXILE_MAXROLL_BASE";
const MAXROLL_PLANNER_ENV: &str = "WAYOFEXILE_MAXROLL_PLANNER_BASE";
const POBBIN_ENV: &str = "WAYOFEXILE_POBBIN_BASE";
const POENINJA_ENV: &str = "WAYOFEXILE_POENINJA_BASE";
const MAXROLL_DEFAULT: &str = "https://maxroll.gg";
const MAXROLL_PLANNER_DEFAULT: &str = "https://planners.maxroll.gg";
const POBBIN_DEFAULT: &str = "https://pobb.in";
const POENINJA_DEFAULT: &str = "https://poe.ninja";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const LIVE_SNAPSHOT_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const AUTO_CRAWL_COOLDOWN: Duration = Duration::from_secs(15 * 60);
const MAX_REDIRECTS: usize = 3;
const MAX_HTML_BYTES: usize = 6 * 1024 * 1024;
const MAX_JSON_BYTES: usize = 4 * 1024 * 1024;
const MAX_POB_RAW_BYTES: usize = 2 * 1024 * 1024;
const LOCAL_XML_SOURCE: &str = "local_xml";
const ACCEPTED_SNAPSHOTS_FILE: &str = "accepted-snapshots.json";
const NOT_FOUND_MSG: &str = "Build not found at that URL (HTTP 404).";
const POENINJA_LADDER_404_MSG: &str = "poe.ninja had no public ladder snapshot for that character (HTTP 404). Paste a PoB2 share code, PoB2 XML, pobb.in/<id>, or poe.ninja/poe2/pob/<id> link here instead.";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct AcceptedSnapshotBaseline {
    poeninja_xml_hash: String,
    level: u8,
}

fn accepted_snapshots_path(workspace: &Workspace) -> PathBuf {
    workspace.paths().data_dir().join(ACCEPTED_SNAPSHOTS_FILE)
}

fn load_accepted_baselines(workspace: &Workspace) -> BTreeMap<String, AcceptedSnapshotBaseline> {
    store::read_json_or_default(&accepted_snapshots_path(workspace)).unwrap_or_default()
}

fn save_accepted_baselines(
    workspace: &Workspace,
    baselines: &BTreeMap<String, AcceptedSnapshotBaseline>,
) {
    let _ = store::write_json(&accepted_snapshots_path(workspace), baselines);
}

fn poeninja_cache_path(
    workspace: &Workspace,
    league: &str,
    account: &str,
    name: &str,
    time_machine: Option<&str>,
) -> PathBuf {
    let cache_key = poeninja_character_key(league, account, name, time_machine);
    cache_dir(workspace).join(format!(
        "poeninja-char-{}.xml",
        builds::short_hash(&cache_key)
    ))
}

fn xml_content_hash(xml: &str) -> String {
    payload_hash(xml.trim())
}

pub(crate) fn record_accepted_snapshot(workspace: &Workspace, char_key: &str, accepted_level: u8) {
    let mut hash = String::new();
    if let Ok(progress) = workspace.load_progress() {
        if let Some(url) = progress.poeninja_links.get(char_key)
            && let Ok(ImportSource::PoeNinjaCharacterUrl {
                league,
                account,
                name,
                time_machine,
                ..
            }) = import::classify_source(url)
        {
            let cache_path =
                poeninja_cache_path(workspace, &league, &account, &name, time_machine.as_deref());
            if let Ok(cached) = fs::read_to_string(cache_path)
                && !cached.trim().is_empty()
            {
                hash = xml_content_hash(&cached);
            }
        }
        if hash.is_empty()
            && progress
                .linked_characters
                .get(char_key)
                .is_some_and(|linked| linked.source.as_deref() != Some(LOCAL_XML_SOURCE))
            && let Ok(existing_xml) = fs::read_to_string(workspace.paths().snapshot_xml(char_key))
            && !existing_xml.trim().is_empty()
        {
            hash = xml_content_hash(&existing_xml);
        }
    }
    let mut baselines = load_accepted_baselines(workspace);
    baselines.insert(
        char_key.to_owned(),
        AcceptedSnapshotBaseline {
            poeninja_xml_hash: hash,
            level: accepted_level,
        },
    );
    save_accepted_baselines(workspace, &baselines);
}

fn clear_accepted_baseline(workspace: &Workspace, char_key: &str) {
    let mut baselines = load_accepted_baselines(workspace);
    if baselines.remove(char_key).is_some() {
        save_accepted_baselines(workspace, &baselines);
    }
}

fn accepted_snapshot_baseline(
    workspace: &Workspace,
    char_key: &str,
) -> Option<AcceptedSnapshotBaseline> {
    let progress = workspace.load_progress().ok()?;
    let linked = progress.linked_characters.get(char_key)?;
    if linked.source.as_deref() != Some(LOCAL_XML_SOURCE) {
        return None;
    }
    Some(
        load_accepted_baselines(workspace)
            .remove(char_key)
            .unwrap_or(AcceptedSnapshotBaseline {
                poeninja_xml_hash: String::new(),
                level: linked.level,
            }),
    )
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ImportBuildResult {
    Imported {
        build: BuildSummary,
        snapshot: Box<AppSnapshot>,
    },
    ChooseProfile {
        title: String,
        author: String,
        source_url: Option<String>,
        profiles: Vec<MaxrollProfileInfo>,
    },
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

fn base_from(var: &str, default: &str) -> String {
    std::env::var(var)
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_owned())
        .filter(|value| is_loopback(value))
        .unwrap_or_else(|| default.to_owned())
}

fn build_client() -> Option<Client> {
    crate::tls::install_ring_provider_without_post_quantum();
    Client::builder()
        .user_agent(format!(
            "WayOfExile/{} (+https://wayofexile.com)",
            wayofexile_core::VERSION
        ))
        .connect_timeout(REQUEST_TIMEOUT)
        .redirect(Policy::none())
        .build()
        .ok()
}

fn client() -> Option<&'static Client> {
    static CLIENT: OnceLock<Option<Client>> = OnceLock::new();
    CLIENT.get_or_init(build_client).as_ref()
}

fn resolve_same_origin_redirect(origin: &str, location: &str) -> Option<String> {
    let trimmed = location.trim();
    if trimmed.starts_with('/') && !trimmed.starts_with("//") {
        return Some(format!("{origin}{trimmed}"));
    }
    let prefix = format!("{origin}/");
    trimmed.starts_with(&prefix).then(|| trimmed.to_owned())
}

async fn fetch_text(origin: &str, path: &str, cap: usize) -> Result<String, String> {
    let client = client().ok_or_else(|| "Could not initialize HTTP client.".to_owned())?;
    let mut url = format!("{origin}{path}");
    for _ in 0..=MAX_REDIRECTS {
        let mut response = client
            .get(&url)
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|err| format!("Network request failed: {err}"))?;
        let status = response.status();
        if status.is_redirection() {
            let Some(location) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
            else {
                return Err(format!(
                    "Redirect from {origin} was missing a Location header."
                ));
            };
            url = resolve_same_origin_redirect(origin, location)
                .ok_or_else(|| "Refused cross-origin redirect while importing build.".to_owned())?;
            continue;
        }
        if status.as_u16() == 403 {
            return Err(
                "That site blocked the download (HTTP 403). Export a PoB2 share code or .build file and paste it here."
                    .to_owned(),
            );
        }
        if status.as_u16() == 404 {
            return Err(NOT_FOUND_MSG.to_owned());
        }
        if status.as_u16() == 429 {
            return Err("Rate limited by that site. Wait a moment and try again.".to_owned());
        }
        if !status.is_success() {
            return Err(format!(
                "Build download failed with HTTP {}.",
                status.as_u16()
            ));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|err| format!("Reading response failed: {err}"))?
        {
            if body.len().saturating_add(chunk.len()) > cap {
                return Err("Build download exceeded size limit.".to_owned());
            }
            body.extend_from_slice(&chunk);
        }
        return String::from_utf8(body)
            .map_err(|_| "Downloaded build response was not valid UTF-8.".to_owned());
    }
    Err("Too many redirects while importing build.".to_owned())
}

fn cache_fresh_for(path: &Path, ttl: Duration) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    let Ok(modified) = meta.modified() else {
        return false;
    };
    SystemTime::now()
        .duration_since(modified)
        .is_ok_and(|age| age <= ttl)
}

fn cache_fresh(path: &Path) -> bool {
    cache_fresh_for(path, CACHE_TTL)
}

fn poeninja_character_key(
    league: &str,
    account: &str,
    name: &str,
    time_machine: Option<&str>,
) -> String {
    format!(
        "poeninja:{}|{}|{}|{}",
        import::percent_encode_query(league),
        import::percent_encode_query(account),
        import::percent_encode_query(name),
        time_machine
            .map(import::percent_encode_query)
            .unwrap_or_else(|| "*".to_owned()),
    )
}

fn cache_dir(workspace: &Workspace) -> PathBuf {
    workspace.paths().builds_dir().join("cache")
}

fn prune_cache(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(std::result::Result::ok) {
        let path = entry.path();
        if path.is_file() && !cache_fresh(&path) {
            let _ = fs::remove_file(path);
        }
    }
}

async fn load_maxroll_guide(
    workspace: &Workspace,
    slug: &str,
    source_url: &str,
) -> Result<MaxrollGuide, String> {
    let dir = cache_dir(workspace);
    let cache_path = dir.join(format!("maxroll-guide-{slug}.json"));
    if cache_fresh(&cache_path)
        && let Ok(Some(cached)) = store::read_json_opt::<MaxrollGuide>(&cache_path)
    {
        return Ok(cached);
    }
    let base = base_from(MAXROLL_ENV, MAXROLL_DEFAULT);
    let html = fetch_text(&base, &format!("/poe2/build-guides/{slug}"), MAX_HTML_BYTES).await?;
    let guide = import::extract_maxroll_from_html(&html, Some(source_url)).map_err(text)?;
    let _ = store::write_json(&cache_path, &guide);
    prune_cache(&dir);
    Ok(guide)
}

async fn load_maxroll_planner(
    workspace: &Workspace,
    id: &str,
    source_url: &str,
) -> Result<MaxrollGuide, String> {
    let dir = cache_dir(workspace);
    let cache_path = dir.join(format!("maxroll-planner-{id}.json"));
    if cache_fresh(&cache_path)
        && let Ok(Some(cached)) = store::read_json_opt::<MaxrollGuide>(&cache_path)
    {
        return Ok(cached);
    }
    let base = base_from(MAXROLL_PLANNER_ENV, MAXROLL_PLANNER_DEFAULT);
    let raw = fetch_text(&base, &format!("/profiles/poe2/{id}"), MAX_JSON_BYTES).await?;
    let guide = import::parse_maxroll_planner_json(&raw, Some(source_url)).map_err(text)?;
    let _ = store::write_json(&cache_path, &guide);
    prune_cache(&dir);
    Ok(guide)
}

pub(crate) async fn load_pobbin_xml(
    workspace: &Workspace,
    id: &str,
    force: bool,
) -> Result<String, String> {
    let dir = cache_dir(workspace);
    let cache_path = dir.join(format!("pobbin-{}.xml", builds::short_hash(id)));
    if !force
        && cache_fresh(&cache_path)
        && let Ok(cached) = fs::read_to_string(&cache_path)
        && !cached.trim().is_empty()
    {
        return Ok(cached);
    }
    let base = base_from(POBBIN_ENV, POBBIN_DEFAULT);
    let raw = fetch_text(&base, &format!("/{id}/raw"), MAX_POB_RAW_BYTES).await?;
    let xml = import::decode_pob_code(&raw).map_err(text)?;
    let _ = store::write_atomic(&cache_path, xml.as_bytes());
    prune_cache(&dir);
    Ok(xml)
}

pub(crate) async fn load_poeninja_character_xml(
    workspace: &Workspace,
    league: &str,
    account: &str,
    name: &str,
    time_machine: Option<&str>,
    force: bool,
) -> Result<(String, String), String> {
    let dir = cache_dir(workspace);
    let cache_path = poeninja_cache_path(workspace, league, account, name, time_machine);
    let ttl = if time_machine.is_some() {
        CACHE_TTL
    } else {
        LIVE_SNAPSHOT_CACHE_TTL
    };
    if !force
        && cache_fresh_for(&cache_path, ttl)
        && let Ok(cached) = fs::read_to_string(&cache_path)
        && !cached.trim().is_empty()
        && let Ok(league_name) = fs::read_to_string(cache_path.with_extension("league"))
    {
        return Ok((cached, league_name));
    }
    let base = base_from(POENINJA_ENV, POENINJA_DEFAULT);
    let snap_path = format!(
        "/poe2/api/data/snapshot-versions?league={}",
        import::percent_encode_query(league)
    );
    let snap_json = fetch_text(&base, &snap_path, MAX_JSON_BYTES).await?;
    let (overview, league_name) =
        import::parse_poeninja_snapshot(&snap_json, league).map_err(text)?;
    let mut raw_path = format!(
        "/poe2/pob/raw/overview/code?account={}&name={}&overview={}",
        import::percent_encode_query(account),
        import::percent_encode_query(name),
        import::percent_encode_query(&overview),
    );
    if let Some(tm) = time_machine {
        raw_path.push_str("&timeMachine=");
        raw_path.push_str(&import::percent_encode_query(tm));
    }
    let raw = fetch_text(&base, &raw_path, MAX_POB_RAW_BYTES)
        .await
        .map_err(|err| {
            if err == NOT_FOUND_MSG {
                POENINJA_LADDER_404_MSG.to_owned()
            } else {
                err
            }
        })?;
    let xml = import::decode_pob_code(&raw).map_err(text)?;
    let _ = store::write_atomic(&cache_path, xml.as_bytes());
    let _ = store::write_atomic(&cache_path.with_extension("league"), league_name.as_bytes());
    prune_cache(&dir);
    Ok((xml, league_name))
}

pub(crate) async fn load_poeninja_pob_xml(
    workspace: &Workspace,
    id: &str,
    force: bool,
) -> Result<String, String> {
    let dir = cache_dir(workspace);
    let cache_path = dir.join(format!("poeninja-pob-{}.xml", builds::short_hash(id)));
    if !force
        && cache_fresh(&cache_path)
        && let Ok(cached) = fs::read_to_string(&cache_path)
        && !cached.trim().is_empty()
    {
        return Ok(cached);
    }
    let base = base_from(POENINJA_ENV, POENINJA_DEFAULT);
    let raw = fetch_text(&base, &format!("/poe2/pob/raw/{id}"), MAX_POB_RAW_BYTES).await?;
    let xml = import::decode_pob_code(&raw).map_err(text)?;
    let _ = store::write_atomic(&cache_path, xml.as_bytes());
    prune_cache(&dir);
    Ok(xml)
}

fn finish_maxroll(
    app: &AppHandle,
    guide: &MaxrollGuide,
    name: Option<&str>,
    profile_index: Option<usize>,
) -> Result<ImportBuildResult, String> {
    let workspace = app.state::<Workspace>();
    let profiles = import::list_maxroll_profiles(workspace.game(), guide);
    if profile_index.is_none() && profiles.len() > 1 {
        return Ok(ImportBuildResult::ChooseProfile {
            title: guide.title.clone(),
            author: guide.author.clone(),
            source_url: guide.source_url.clone(),
            profiles,
        });
    }
    let index = profile_index.unwrap_or(0);
    let mut selected = import::select_maxroll_profile(guide, index).map_err(text)?;
    if let Some(custom) = name.map(str::trim).filter(|value| !value.is_empty()) {
        selected.name = custom.to_owned();
    }
    let build = workspace.import_maxroll_build(&selected).map_err(text)?;
    crate::pob_engine::invalidate_state(app);
    let snapshot = publish(app)?;
    crate::pob_engine::trigger_background_calc(app);
    Ok(ImportBuildResult::Imported {
        build,
        snapshot: Box::new(snapshot),
    })
}

fn finish_imported(app: &AppHandle, build: BuildSummary) -> Result<ImportBuildResult, String> {
    crate::pob_engine::invalidate_state(app);
    let snapshot = publish(app)?;
    crate::pob_engine::trigger_background_calc(app);
    Ok(ImportBuildResult::Imported {
        build,
        snapshot: Box::new(snapshot),
    })
}

pub async fn run(
    app: &AppHandle,
    source: String,
    name: Option<String>,
    profile_index: Option<usize>,
) -> Result<ImportBuildResult, String> {
    let workspace = app.state::<Workspace>();
    match import::classify_source(&source).map_err(text)? {
        ImportSource::MaxrollGuideUrl { slug, url } => {
            let guide = load_maxroll_guide(&workspace, &slug, &url).await?;
            finish_maxroll(app, &guide, name.as_deref(), profile_index)
        }
        ImportSource::MaxrollPlannerUrl { id, url } => {
            let guide = load_maxroll_planner(&workspace, &id, &url).await?;
            finish_maxroll(app, &guide, name.as_deref(), profile_index)
        }
        ImportSource::PobbinUrl { id, .. } => {
            let xml = load_pobbin_xml(&workspace, &id, false).await?;
            let key = format!("pobbin:{id}");
            let build = workspace
                .import_pob_xml(&xml, name.as_deref(), Some(&key))
                .map_err(text)?;
            finish_imported(app, build)
        }
        ImportSource::PoeNinjaCharacterUrl {
            league,
            account,
            name: char_name,
            time_machine,
            ..
        } => {
            let (xml, _) = load_poeninja_character_xml(
                &workspace,
                &league,
                &account,
                &char_name,
                time_machine.as_deref(),
                false,
            )
            .await?;
            let key =
                poeninja_character_key(&league, &account, &char_name, time_machine.as_deref());
            let default_title = format!(
                "{char_name} - {}",
                import::derive_pob_name(&xml, "poe.ninja")
            );
            let display_name = name
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or(&default_title);
            let build = workspace
                .import_pob_xml(&xml, Some(display_name), Some(&key))
                .map_err(text)?;
            finish_imported(app, build)
        }
        ImportSource::PoeNinjaPobUrl { id, .. } => {
            let xml = load_poeninja_pob_xml(&workspace, &id, false).await?;
            let key = format!("poeninja-pob:{id}");
            let build = workspace
                .import_pob_xml(&xml, name.as_deref(), Some(&key))
                .map_err(text)?;
            finish_imported(app, build)
        }
        ImportSource::InlinePobXml(xml) => {
            let build = workspace
                .import_pob_xml(&xml, name.as_deref(), None)
                .map_err(text)?;
            finish_imported(app, build)
        }
        ImportSource::InlinePobCode(code) => {
            let build = workspace
                .import_pob_code(&code, name.as_deref(), None)
                .map_err(text)?;
            finish_imported(app, build)
        }
        ImportSource::InlineJson(json) => {
            if let Ok(guide) = import::parse_maxroll_planner_json(&json, None) {
                finish_maxroll(app, &guide, name.as_deref(), profile_index)
            } else {
                let build = workspace
                    .import_planner_json(&json, name.as_deref())
                    .map_err(text)?;
                finish_imported(app, build)
            }
        }
        ImportSource::MobalyticsExportCode => Err(MOBALYTICS_EXPORT_MSG.to_owned()),
        ImportSource::UnsupportedUrl { host } => Err(format!(
            "Direct URL import is not supported for {host}. Use a Maxroll, poe.ninja, or pobb.in PoE2 URL, a PoB2 share code, or .build JSON."
        )),
    }
}

fn link_origin(only_if_url_matches: Option<&str>) -> SnapshotOrigin {
    if only_if_url_matches.is_some() {
        SnapshotOrigin::Refresh
    } else {
        SnapshotOrigin::Link
    }
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

pub async fn crawl_poeninja_character(
    app: &AppHandle,
    raw_url: String,
    force: bool,
    only_if_url_matches: Option<String>,
) -> Result<AppSnapshot, String> {
    let source = import::classify_source(&raw_url).map_err(text)?;
    let workspace = app.state::<Workspace>();
    let char_key = workspace.active_character_key().map_err(text)?;
    match source {
        ImportSource::PoeNinjaCharacterUrl {
            league,
            account,
            name,
            time_machine,
            url,
        } => {
            crawl_poeninja_for_key(
                app,
                char_key,
                league,
                account,
                name,
                time_machine,
                url,
                force,
                only_if_url_matches,
            )
            .await
        }
        ImportSource::PoeNinjaPobUrl { id, url } => {
            let xml = load_poeninja_pob_xml(&workspace, &id, force).await?;
            let char_name = if char_key == "_default" {
                ""
            } else {
                &char_key
            };
            save_poeninja_snapshot(
                app,
                &char_key,
                &xml,
                &url,
                "",
                "",
                char_name,
                only_if_url_matches.as_deref(),
                link_origin(only_if_url_matches.as_deref()),
            )
        }
        ImportSource::PobbinUrl { id, url } => {
            let xml = load_pobbin_xml(&workspace, &id, force).await?;
            let char_name = if char_key == "_default" {
                ""
            } else {
                &char_key
            };
            save_poeninja_snapshot(
                app,
                &char_key,
                &xml,
                &url,
                "",
                "",
                char_name,
                only_if_url_matches.as_deref(),
                link_origin(only_if_url_matches.as_deref()),
            )
        }
        ImportSource::InlinePobCode(code) => {
            let xml = import::decode_pob_code(&code).map_err(text)?;
            let char_name = if char_key == "_default" {
                ""
            } else {
                &char_key
            };
            save_poeninja_snapshot(
                app,
                &char_key,
                &xml,
                "",
                "",
                "",
                char_name,
                None,
                SnapshotOrigin::Code,
            )
        }
        ImportSource::InlinePobXml(xml) => {
            let char_name = if char_key == "_default" {
                ""
            } else {
                &char_key
            };
            save_poeninja_snapshot(
                app,
                &char_key,
                &xml,
                "",
                "",
                "",
                char_name,
                None,
                SnapshotOrigin::Xml,
            )
        }
        _ => Err(
            "Paste a PoB2 share code, PoB2 XML, pobb.in/<id> link, poe.ninja/poe2/pob/<id> link, or poe.ninja/poe2/profile/... / poe.ninja/poe2/builds/... character URL."
                .to_owned(),
        ),
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "internal helper carries parsed poe.ninja coordinates and target character key"
)]
async fn crawl_poeninja_for_key(
    app: &AppHandle,
    char_key: String,
    league: String,
    account: String,
    name: String,
    time_machine: Option<String>,
    url: String,
    force: bool,
    only_if_url_matches: Option<String>,
) -> Result<AppSnapshot, String> {
    let workspace = app.state::<Workspace>();
    let is_auto = !force;
    let baseline = is_auto
        .then(|| accepted_snapshot_baseline(&workspace, &char_key))
        .flatten();
    let (xml, league) = load_poeninja_character_xml(
        &workspace,
        &league,
        &account,
        &name,
        time_machine.as_deref(),
        force,
    )
    .await?;
    if let Some(accepted) = baseline {
        let remote_hash = xml_content_hash(&xml);
        let active_build = workspace.active_build().ok().flatten();
        let meta = import::PoeNinjaCharacterMeta {
            url: &url,
            league: &league,
            account: &account,
            character_name: &name,
            fetched_ts_ms: now_epoch_ms(),
        };
        let remote_level = import::parse_poeninja_character_snapshot(
            workspace.game(),
            &xml,
            &meta,
            active_build.as_ref(),
        )
        .map(|linked| linked.level)
        .unwrap_or(0);
        if accepted.poeninja_xml_hash.is_empty() {
            let mut baselines = load_accepted_baselines(&workspace);
            baselines.insert(
                char_key.clone(),
                AcceptedSnapshotBaseline {
                    poeninja_xml_hash: remote_hash,
                    level: accepted.level,
                },
            );
            save_accepted_baselines(&workspace, &baselines);
            return crate::state::snapshot(app);
        }
        if remote_hash == accepted.poeninja_xml_hash || remote_level < accepted.level {
            return crate::state::snapshot(app);
        }
    }
    save_poeninja_snapshot_inner(
        app,
        &char_key,
        &xml,
        &url,
        &league,
        &account,
        &name,
        only_if_url_matches.as_deref(),
        if is_auto {
            SnapshotOrigin::AutoRefresh
        } else {
            link_origin(only_if_url_matches.as_deref())
        },
    )
}

#[allow(
    clippy::too_many_arguments,
    reason = "internal helper carries snapshot metadata and target character key"
)]
fn save_poeninja_snapshot(
    app: &AppHandle,
    char_key: &str,
    xml: &str,
    url: &str,
    league: &str,
    account: &str,
    character_name: &str,
    only_if_url_matches: Option<&str>,
    origin: SnapshotOrigin,
) -> Result<AppSnapshot, String> {
    save_poeninja_snapshot_inner(
        app,
        char_key,
        xml,
        url,
        league,
        account,
        character_name,
        only_if_url_matches,
        origin,
    )
}

#[allow(
    clippy::too_many_arguments,
    reason = "internal helper carries snapshot metadata, target character key, and snapshot origin"
)]
fn save_poeninja_snapshot_inner(
    app: &AppHandle,
    char_key: &str,
    xml: &str,
    url: &str,
    league: &str,
    account: &str,
    character_name: &str,
    only_if_url_matches: Option<&str>,
    origin: SnapshotOrigin,
) -> Result<AppSnapshot, String> {
    let is_auto = origin == SnapshotOrigin::AutoRefresh;
    let workspace = app.state::<Workspace>();
    let prev_xml = if is_auto {
        fs::read_to_string(workspace.paths().snapshot_xml(char_key)).ok()
    } else {
        None
    };
    let xml_changed = prev_xml
        .as_deref()
        .is_none_or(|old| old.trim() != xml.trim());
    if is_auto && !xml_changed {
        return crate::state::snapshot(app);
    }
    let active_build = workspace.active_build().ok().flatten();
    let meta = import::PoeNinjaCharacterMeta {
        url,
        league,
        account,
        character_name,
        fetched_ts_ms: now_epoch_ms(),
    };
    let linked = import::parse_poeninja_character_snapshot(
        workspace.game(),
        xml,
        &meta,
        active_build.as_ref(),
    )
    .map_err(text)?;
    let saved = workspace
        .save_linked_character(char_key, linked, Some(xml), only_if_url_matches, origin)
        .map_err(text)?;
    if !saved {
        return crate::state::snapshot(app);
    }
    clear_accepted_baseline(&workspace, char_key);
    if is_auto {
        crate::pob_engine::invalidate_keep_grade(app);
        let snap = publish(app)?;
        crate::pob_engine::trigger_background_calc(app);
        crate::commands::recompare_last_item(app, None);
        Ok(snap)
    } else {
        crate::pob_engine::invalidate_state(app);
        let snap = publish(app)?;
        crate::pob_engine::trigger_background_calc(app);
        Ok(snap)
    }
}

#[derive(Default)]
struct AutoCrawlTracker {
    last_level: HashMap<String, u8>,
    was_in_map: HashMap<String, bool>,
    last_crawl: HashMap<String, Instant>,
}

static AUTO_CRAWL_STATE: OnceLock<Mutex<AutoCrawlTracker>> = OnceLock::new();

fn auto_crawl_tracker() -> std::sync::MutexGuard<'static, AutoCrawlTracker> {
    AUTO_CRAWL_STATE
        .get_or_init(|| Mutex::new(AutoCrawlTracker::default()))
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

pub fn maybe_refresh_linked_on_level_up(
    app: &AppHandle,
    current_level: u8,
    in_safe_area: bool,
    in_map: bool,
) {
    let workspace = app.state::<Workspace>();
    let Ok(char_key) = workspace.active_character_key() else {
        return;
    };
    let Ok(progress) = workspace.load_progress() else {
        return;
    };
    let Some(url) = progress.poeninja_links.get(&char_key).cloned() else {
        return;
    };
    let Ok(ImportSource::PoeNinjaCharacterUrl {
        league,
        account,
        name,
        time_machine,
        url: canonical,
    }) = import::classify_source(&url)
    else {
        return;
    };
    if time_machine.is_some() {
        return;
    }
    let should_refresh = {
        let mut tracker = auto_crawl_tracker();
        let prev = tracker.last_level.insert(char_key.clone(), current_level);
        let returned_from_map = if in_map {
            tracker.was_in_map.insert(char_key.clone(), true);
            false
        } else if in_safe_area {
            tracker
                .was_in_map
                .insert(char_key.clone(), false)
                .unwrap_or(false)
        } else {
            false
        };
        let now_ms = now_epoch_ms();
        let cooldown_ms = AUTO_CRAWL_COOLDOWN.as_millis() as i64;
        let rose = prev.is_some_and(|old| current_level > old);
        let cooled_down = !tracker
            .last_crawl
            .get(&char_key)
            .is_some_and(|last| last.elapsed() < AUTO_CRAWL_COOLDOWN)
            && !progress
                .linked_characters
                .get(&char_key)
                .is_some_and(|existing| {
                    now_ms.saturating_sub(existing.fetched_ts_ms) < cooldown_ms
                });
        if (rose || returned_from_map) && cooled_down {
            tracker.last_crawl.insert(char_key.clone(), Instant::now());
            true
        } else {
            false
        }
    };
    if !should_refresh {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crawl_poeninja_for_key(
            &handle,
            char_key,
            league,
            account,
            name,
            None,
            canonical,
            false,
            Some(url),
        )
        .await;
    });
}
