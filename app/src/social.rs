use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};
use wayofexile_core::import::{self, ImportSource};
use wayofexile_core::model::{
    AppSnapshot, FriendProfile, FriendWebStats, GuildMemberSummary, GuildSummary, LinkedCharacter,
    LinkedGearItem, LinkedSkillGroup, PobCalcSummary,
};
use wayofexile_core::upload::{
    DEFAULT_SERVER, UploadGear, UploadGearItem, UploadGearPob, UploadGearSkill, validate_server,
};
use wayofexile_core::{FieldUpdate, Workspace, builds};

use crate::state::{publish, text};
use crate::{build_import, pob_engine, upload};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESPONSE_BYTES: usize = 512 * 1024;
const MAX_GUILD_ROSTER_FETCHES: usize = 12;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

fn valid_slug(raw: &str) -> Result<String, String> {
    let slug = raw.trim().to_ascii_lowercase();
    if slug.is_empty()
        || slug.len() > 80
        || !slug
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("Invalid slug. Use letters, numbers, hyphens, or underscores.".to_owned());
    }
    Ok(slug)
}

fn local_guild_slug(name: &str) -> String {
    let mut base = String::new();
    let mut last_dash = false;
    for ch in name.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            base.push(ch);
            last_dash = false;
        } else if !last_dash && !base.is_empty() {
            base.push('-');
            last_dash = true;
        }
        if base.len() >= 36 {
            break;
        }
    }
    let trimmed = base.trim_matches('-');
    let stem = if trimmed.is_empty() { "guild" } else { trimmed };
    let suffix = builds::short_hash(&format!("{name}|{}", now_ms()));
    format!("{stem}-{suffix}")
}

fn extract_wayofexile_slug(raw: &str, configured_server: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let server_trimmed = configured_server.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix(&format!("{server_trimmed}/characters/"))
        .or_else(|| trimmed.strip_prefix("https://wayofexile.com/characters/"))
        .or_else(|| trimmed.strip_prefix("https://www.wayofexile.com/characters/"))
        .or_else(|| trimmed.strip_prefix("wayofexile.com/characters/"))
        .or_else(|| trimmed.strip_prefix("www.wayofexile.com/characters/"))?;
    let segment = rest.split(['/', '?', '#']).next()?;
    valid_slug(segment).ok()
}

async fn read_json<T: DeserializeOwned>(mut response: reqwest::Response) -> Result<T, String> {
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("Reading response failed: {err}"))?
    {
        if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err("Server response exceeded size limit.".to_owned());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|err| format!("Server returned invalid JSON: {err}"))
}

async fn send_json_value(
    method: Method,
    url: &str,
    creds: Option<(&str, &str)>,
    body: Option<String>,
) -> Result<Value, String> {
    let client = upload::api_client_for(url)
        .ok_or_else(|| "Could not initialize HTTP client.".to_owned())?;
    let mut req = client.request(method, url).timeout(REQUEST_TIMEOUT);
    if let Some((install_id, token)) = creds {
        req = req.header("x-install-id", install_id).bearer_auth(token);
    }
    if let Some(json_body) = body {
        req = req
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(json_body);
    }
    let response = req
        .send()
        .await
        .map_err(|err| format!("Could not reach server: {err}"))?;
    let status = response.status();
    if status.is_redirection() {
        return Err("Refused redirect from server.".to_owned());
    }
    if status.as_u16() == 401 {
        return Err("Website sync authentication required (HTTP 401).".to_owned());
    }
    if status.as_u16() == 404 {
        return Err("Not found on server (HTTP 404).".to_owned());
    }
    if status.as_u16() == 429 {
        return Err("Server rate limit reached. Try again shortly.".to_owned());
    }
    if !status.is_success() {
        return Err(format!("Server returned HTTP {}.", status.as_u16()));
    }
    read_json(response).await
}

async fn send_empty(method: Method, url: &str, creds: (&str, &str)) -> Result<(), String> {
    let client = upload::api_client_for(url)
        .ok_or_else(|| "Could not initialize HTTP client.".to_owned())?;
    let response = client
        .request(method, url)
        .timeout(REQUEST_TIMEOUT)
        .header("x-install-id", creds.0)
        .bearer_auth(creds.1)
        .send()
        .await
        .map_err(|err| format!("Could not reach server: {err}"))?;
    let status = response.status();
    if status.is_redirection() {
        return Err("Refused redirect from server.".to_owned());
    }
    if status.as_u16() == 401 {
        return Err("Website sync authentication required (HTTP 401).".to_owned());
    }
    if !status.is_success() {
        return Err(format!("Server returned HTTP {}.", status.as_u16()));
    }
    Ok(())
}

fn require_synced_server(workspace: &Workspace) -> Result<String, String> {
    let settings = workspace.load_settings().map_err(text)?;
    if !settings.upload.enabled {
        return Err("Enable Website sync in Settings to use synced guilds.".to_owned());
    }
    validate_server(&settings.upload.server).map_err(text)
}

fn public_server(workspace: &Workspace) -> String {
    let (server, _) = upload::server_and_creds_optional(workspace);
    if server.trim().is_empty() {
        DEFAULT_SERVER.to_owned()
    } else {
        server
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PublicDeathsWire {
    deaths: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PublicLevelsWire {
    xp_per_hour: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PublicAreasWire {
    maps_completed: Option<u32>,
    map_avg_secs: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PublicBonusWire {
    status: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PublicRewardsWire {
    campaign_bonuses: Vec<PublicBonusWire>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PublicBuildWire {
    name: Option<String>,
    ascendancy: Option<String>,
    source_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PublicCharacterDetail {
    slug: String,
    name: Option<String>,
    account_name: Option<String>,
    #[serde(alias = "className")]
    class: Option<String>,
    level: Option<u8>,
    patch: Option<String>,
    area_name: Option<String>,
    #[serde(alias = "sharedGroups")]
    groups: Vec<String>,
    last_synced_at: Option<String>,
    deaths: Option<PublicDeathsWire>,
    levels: Option<PublicLevelsWire>,
    areas: Option<PublicAreasWire>,
    rewards: Option<PublicRewardsWire>,
    build: Option<PublicBuildWire>,
    gear: Option<UploadGear>,
}

fn pob_summary_from_upload(pob: UploadGearPob, source: &str) -> PobCalcSummary {
    PobCalcSummary {
        runtime_version: pob.runtime_version,
        source: source.to_owned(),
        active_skill_name: pob.active_skill_name,
        dps_metric_label: pob.dps_metric_label,
        combined_dps: pob.combined_dps,
        total_dps: pob.combined_dps,
        full_dps: pob.full_dps,
        total_gem_dps: pob.total_gem_dps,
        total_gem_dps_incomplete: pob.total_gem_dps_incomplete,
        ehp: pob.ehp,
        life: pob.life,
        energy_shield: pob.energy_shield,
        mana: pob.mana,
        spirit: pob.spirit,
        spirit_unreserved: pob.spirit_unreserved,
        armour: pob.armour,
        evasion: pob.evasion,
        block_chance: pob.block_chance,
        phys_max_hit: pob.phys_max_hit,
        fire_res: pob.fire_res,
        fire_res_max: pob.fire_res_max,
        cold_res: pob.cold_res,
        cold_res_max: pob.cold_res_max,
        lightning_res: pob.lightning_res,
        lightning_res_max: pob.lightning_res_max,
        chaos_res: pob.chaos_res,
        chaos_res_max: pob.chaos_res_max,
        strength: pob.strength,
        dexterity: pob.dexterity,
        intelligence: pob.intelligence,
        movement_speed_mod: pob.movement_speed_mod,
        weapon_set: pob.weapon_set,
        weapon_set_count: pob.weapon_set_count,
        boss_mode: pob.boss_mode,
        skills_dps: pob.skills_dps,
        computed_ts_ms: now_ms(),
        ..PobCalcSummary::default()
    }
}

fn gear_item_to_linked(item: UploadGearItem) -> LinkedGearItem {
    LinkedGearItem {
        slot: item.slot,
        name: item.name,
        base: item.base,
        item_class: item.item_class,
        rarity: item.rarity,
        item_level: item.item_level,
        mods: item.mods,
        grade_pct: None,
        verdict: None,
        art_key: item.art_key,
        base_art_key: None,
        quality: item.quality,
        sockets: item.sockets,
        properties: item.properties,
        requirements: item.requirements,
        enchant_mods: item.enchant_mods,
        implicit_mods: item.implicit_mods,
        explicit_mods: item.explicit_mods,
        corrupted: item.corrupted,
        guide_slot_target: None,
        matched_mods: Vec::new(),
    }
}

fn gear_skill_to_linked(skill: UploadGearSkill) -> LinkedSkillGroup {
    LinkedSkillGroup {
        main_skill: skill.main_skill,
        level: skill.level,
        quality: skill.quality,
        supports: skill.supports,
        in_guide: false,
        art_key: skill.art_key,
        support_art_keys: skill.support_art_keys,
        socket_group_index: skill.socket_group_index,
        weapon_set: skill.weapon_set,
        matched_guide_supports: Vec::new(),
        missing_guide_supports: Vec::new(),
    }
}

fn public_detail_to_friend_data(
    workspace: &Workspace,
    server: &str,
    detail: PublicCharacterDetail,
) -> (
    FriendWebStats,
    bool,
    Option<LinkedCharacter>,
    Option<PobCalcSummary>,
    String,
) {
    let source_url = format!("{server}/characters/{}", detail.slug);
    let gear_ascendancy = detail
        .gear
        .as_ref()
        .map(|g| g.ascendancy.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let build_ascendancy = detail
        .build
        .as_ref()
        .and_then(|b| b.ascendancy.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let ascendancy = gear_ascendancy.or(build_ascendancy);
    let bonuses_earned = detail.rewards.as_ref().map(|r| {
        r.campaign_bonuses
            .iter()
            .filter(|b| b.status.as_deref() == Some("earned"))
            .count() as u32
    });
    let bonuses_total = detail
        .rewards
        .as_ref()
        .map(|r| r.campaign_bonuses.len() as u32);
    let web_stats = FriendWebStats {
        slug: detail.slug.clone(),
        account_name: detail.account_name.clone(),
        class_name: detail.class.clone(),
        ascendancy: ascendancy.clone(),
        level: detail.level,
        patch: detail.patch,
        area_name: detail.area_name,
        xp_per_hour: detail.levels.and_then(|l| l.xp_per_hour),
        deaths: detail.deaths.and_then(|d| d.deaths),
        maps_completed: detail.areas.as_ref().and_then(|a| a.maps_completed),
        map_avg_secs: detail.areas.and_then(|a| a.map_avg_secs),
        bonuses_earned,
        bonuses_total,
        build_name: detail.build.as_ref().and_then(|b| b.name.clone()),
        build_source_url: detail.build.and_then(|b| b.source_url),
        shared_groups: detail.groups,
        last_synced_at: detail.last_synced_at,
    };
    let has_gear = detail.gear.is_some();
    let (linked, pob) = match detail.gear {
        Some(gear) => {
            let pob_summary = gear.pob.map(|pob| pob_summary_from_upload(pob, "web"));
            let mut linked_char = LinkedCharacter {
                url: gear.source_url.unwrap_or_else(|| source_url.clone()),
                league: gear.league,
                account: detail.account_name.unwrap_or_default(),
                character_name: detail.name.unwrap_or_default(),
                class_name: detail.class.unwrap_or_default(),
                ascendancy: if !gear.ascendancy.is_empty() {
                    gear.ascendancy
                } else {
                    ascendancy.unwrap_or_default()
                },
                level: detail.level.unwrap_or(0),
                fetched_ts_ms: now_ms(),
                source: None,
                page_url: None,
                passive_graph_ids: gear.passive_graph_ids,
                passive_weapon_sets: gear.passive_weapon_sets,
                passive_variant_overrides: std::collections::BTreeMap::new(),
                equipped_items: gear
                    .equipped_items
                    .into_iter()
                    .map(gear_item_to_linked)
                    .collect(),
                equipped_skills: gear
                    .equipped_skills
                    .into_iter()
                    .map(gear_skill_to_linked)
                    .collect(),
            };
            import::regrade_linked_character(workspace.game(), &mut linked_char, None);
            (Some(linked_char), pob_summary)
        }
        None => (None, None),
    };
    (web_stats, has_gear, linked, pob, source_url)
}

async fn fetch_public_character_by_slug(
    server: &str,
    slug: &str,
) -> Result<PublicCharacterDetail, String> {
    let clean_slug = valid_slug(slug)?;
    let url = format!("{server}/api/v1/public/characters/{clean_slug}");
    let value = send_json_value(Method::GET, &url, None, None).await?;
    let target = value.get("character").unwrap_or(&value);
    serde_json::from_value(target.clone())
        .map_err(|err| format!("Invalid character payload from server: {err}"))
}

async fn resolve_slug_for_friend(server: &str, friend: &FriendProfile) -> Result<String, String> {
    if let Some(slug) = friend.web_slug.as_deref().and_then(|s| valid_slug(s).ok()) {
        return Ok(slug);
    }
    if let Some(url) = friend.source_url.as_deref()
        && let Some(slug) = extract_wayofexile_slug(url, server)
    {
        return Ok(slug);
    }
    let query = import::percent_encode_query(&friend.name);
    let url = format!("{server}/api/v1/public/characters?q={query}");
    let value = send_json_value(Method::GET, &url, None, None).await?;
    let list = value
        .get("characters")
        .or_else(|| value.get("items"))
        .and_then(Value::as_array)
        .or_else(|| value.as_array())
        .ok_or_else(|| "Server search response had no characters list.".to_owned())?;
    for entry in list {
        let entry_name = entry.get("name").and_then(Value::as_str);
        let entry_slug = entry.get("slug").and_then(Value::as_str);
        if let (Some(name), Some(slug)) = (entry_name, entry_slug)
            && name.eq_ignore_ascii_case(&friend.name)
        {
            return valid_slug(slug);
        }
    }
    Err(format!(
        "No public character named '{}' found on {server}.",
        friend.name
    ))
}

#[allow(
    clippy::too_many_arguments,
    reason = "applies all optional web snapshot fields atomically"
)]
fn apply_web_friend_data(
    workspace: &Workspace,
    friend: &FriendProfile,
    slug: String,
    web_stats: FriendWebStats,
    has_gear: bool,
    linked: Option<LinkedCharacter>,
    pob: Option<PobCalcSummary>,
    source_url: String,
) -> Result<(), String> {
    let (linked_update, pob_update, source_update, gear_from_web_update) = if has_gear {
        (
            FieldUpdate::Set(linked),
            FieldUpdate::Set(pob),
            FieldUpdate::Set(Some(source_url)),
            FieldUpdate::Set(Some(true)),
        )
    } else if friend.gear_from_web {
        (
            FieldUpdate::Set(None),
            FieldUpdate::Set(None),
            FieldUpdate::Set(Some(source_url)),
            FieldUpdate::Set(Some(false)),
        )
    } else {
        (
            FieldUpdate::Keep,
            FieldUpdate::Keep,
            FieldUpdate::Keep,
            FieldUpdate::Keep,
        )
    };
    workspace
        .update_friend_data(
            &friend.id,
            FieldUpdate::Set(Some(web_stats)),
            linked_update,
            pob_update,
            source_update,
            FieldUpdate::Set(Some(slug)),
            gear_from_web_update,
        )
        .map_err(text)?;
    Ok(())
}

pub async fn refresh_friend(app: &AppHandle, friend_id: String) -> Result<AppSnapshot, String> {
    let workspace = app.state::<Workspace>();
    let friend = workspace
        .get_friend(&friend_id)
        .map_err(text)?
        .ok_or_else(|| "Friend not found.".to_owned())?;
    let server = public_server(&workspace);
    let slug = resolve_slug_for_friend(&server, &friend).await?;
    let detail = fetch_public_character_by_slug(&server, &slug).await?;
    let (web_stats, has_gear, linked, pob, source_url) =
        public_detail_to_friend_data(&workspace, &server, detail);
    apply_web_friend_data(
        &workspace, &friend, slug, web_stats, has_gear, linked, pob, source_url,
    )?;
    publish(app)
}

fn supported_friend_source(source: &str, server: &str) -> Result<Option<ImportSource>, String> {
    if extract_wayofexile_slug(source, server).is_some() {
        return Ok(None);
    }
    let parsed = import::classify_source(source).map_err(text)?;
    match parsed {
        ImportSource::PobbinUrl { .. }
        | ImportSource::PoeNinjaPobUrl { .. }
        | ImportSource::PoeNinjaCharacterUrl { .. }
        | ImportSource::InlinePobCode(_)
        | ImportSource::InlinePobXml(_) => Ok(Some(parsed)),
        _ => Err(
            "Paste a wayofexile.com/characters/<slug> URL, poe.ninja/pobb.in link, PoB2 share code, or PoB2 XML."
                .to_owned(),
        ),
    }
}

pub async fn import_friend_source(
    app: &AppHandle,
    friend_id: String,
    source: String,
) -> Result<AppSnapshot, String> {
    let workspace = app.state::<Workspace>();
    let server = public_server(&workspace);
    let parsed_external = supported_friend_source(&source, &server)?;
    let clean_name = friend_id.trim();
    if clean_name.is_empty()
        || clean_name.chars().count() > 64
        || clean_name.chars().any(char::is_control)
    {
        return Err(
            "Friend name must be 1 to 64 characters without control characters.".to_owned(),
        );
    }
    let Some(parsed) = parsed_external else {
        let slug = extract_wayofexile_slug(&source, &server)
            .ok_or_else(|| "Invalid wayofexile character link.".to_owned())?;
        let detail = fetch_public_character_by_slug(&server, &slug).await?;
        let (web_stats, has_gear, linked, pob, source_url) =
            public_detail_to_friend_data(&workspace, &server, detail);
        let friend = match workspace.get_friend(clean_name).map_err(text)? {
            Some(existing) => existing,
            None => workspace
                .upsert_friend(
                    clean_name,
                    None,
                    Some(slug.clone()),
                    Some(source_url.clone()),
                    None,
                )
                .map_err(text)?,
        };
        apply_web_friend_data(
            &workspace, &friend, slug, web_stats, has_gear, linked, pob, source_url,
        )?;
        return publish(app);
    };
    let has_explicit_char_name = matches!(parsed, ImportSource::PoeNinjaCharacterUrl { .. });
    let (xml, url, league, account, char_name) = match parsed {
        ImportSource::PobbinUrl { id, url } => {
            let xml = build_import::load_pobbin_xml(&workspace, &id, true).await?;
            (
                xml,
                url,
                String::new(),
                String::new(),
                clean_name.to_owned(),
            )
        }
        ImportSource::PoeNinjaPobUrl { id, url } => {
            let xml = build_import::load_poeninja_pob_xml(&workspace, &id, true).await?;
            (
                xml,
                url,
                String::new(),
                String::new(),
                clean_name.to_owned(),
            )
        }
        ImportSource::PoeNinjaCharacterUrl {
            league,
            account,
            name,
            time_machine,
            url,
        } => {
            let (xml, league) = build_import::load_poeninja_character_xml(
                &workspace,
                &league,
                &account,
                &name,
                time_machine.as_deref(),
                true,
            )
            .await?;
            (xml, url, league, account, name)
        }
        ImportSource::InlinePobCode(code) => {
            let xml = import::decode_pob_code(&code).map_err(text)?;
            (
                xml,
                String::new(),
                String::new(),
                String::new(),
                clean_name.to_owned(),
            )
        }
        ImportSource::InlinePobXml(xml) => (
            xml,
            String::new(),
            String::new(),
            String::new(),
            clean_name.to_owned(),
        ),
        _ => unreachable!("validated by supported_friend_source"),
    };
    let meta = import::PoeNinjaCharacterMeta {
        url: &url,
        league: &league,
        account: &account,
        character_name: &char_name,
        fetched_ts_ms: now_ms(),
    };
    let mut linked = import::parse_poeninja_character_snapshot(workspace.game(), &xml, &meta, None)
        .map_err(text)?;
    let pob = if workspace.resolved_pob_runtime().is_some() {
        let app_clone = app.clone();
        let xml_clone = xml.clone();
        tauri::async_runtime::spawn_blocking(move || {
            pob_engine::calc_external_xml(&app_clone, &xml_clone, "character").ok()
        })
        .await
        .ok()
        .flatten()
    } else {
        None
    };
    let friend = match workspace.get_friend(clean_name).map_err(text)? {
        Some(existing) => existing,
        None => workspace
            .upsert_friend(
                clean_name,
                None,
                None,
                (!url.is_empty()).then_some(url.clone()),
                None,
            )
            .map_err(text)?,
    };
    if !has_explicit_char_name {
        linked.character_name = friend.name.clone();
    }
    workspace
        .update_friend_data(
            &friend.id,
            FieldUpdate::Keep,
            FieldUpdate::Set(Some(linked)),
            FieldUpdate::Set(pob),
            FieldUpdate::Set((!url.is_empty()).then_some(url)),
            FieldUpdate::Keep,
            FieldUpdate::Set(Some(false)),
        )
        .map_err(text)?;
    publish(app)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GuildCharSummaryWire {
    slug: String,
    name: String,
    #[serde(alias = "className")]
    class: Option<String>,
    ascendancy: Option<String>,
    level: Option<u8>,
    area_name: Option<String>,
    maps_completed: Option<u32>,
    deaths: Option<u32>,
    build_name: Option<String>,
    dps: Option<f64>,
    dps_label: Option<String>,
    ehp: Option<f64>,
    last_synced_at: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GuildAccountMemberWire {
    #[serde(alias = "memberId")]
    id: Option<u64>,
    role: Option<String>,
    account_name: Option<String>,
    joined_at: Option<String>,
    characters: Vec<GuildCharSummaryWire>,
}

impl GuildAccountMemberWire {
    fn flatten_into(self, out: &mut Vec<GuildMemberSummary>) {
        let role = self.role.unwrap_or_else(|| "member".to_owned());
        if self.characters.is_empty() {
            out.push(GuildMemberSummary {
                member_id: self.id,
                account_name: self.account_name,
                role,
                joined_at: self.joined_at,
                ..GuildMemberSummary::default()
            });
            return;
        }
        for ch in self.characters {
            out.push(GuildMemberSummary {
                member_id: self.id,
                account_name: self.account_name.clone(),
                role: role.clone(),
                joined_at: self.joined_at.clone(),
                character_name: (!ch.name.trim().is_empty()).then_some(ch.name),
                character_slug: (!ch.slug.trim().is_empty()).then_some(ch.slug),
                class_name: ch.class,
                ascendancy: ch.ascendancy,
                level: ch.level,
                area_name: ch.area_name,
                maps_completed: ch.maps_completed,
                deaths: ch.deaths,
                build_name: ch.build_name,
                dps: ch.dps,
                dps_label: ch.dps_label,
                ehp: ch.ehp,
                last_synced_at: ch.last_synced_at,
            });
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GuildWire {
    slug: String,
    name: String,
    tag: Option<String>,
    description: Option<String>,
    role: Option<String>,
    my_role: Option<String>,
    member_count: Option<u32>,
    character_count: Option<u32>,
    invite_code: Option<String>,
    members: Vec<GuildAccountMemberWire>,
}

impl GuildWire {
    fn into_summary(self, remote: bool) -> GuildSummary {
        let account_count = self.members.len() as u32;
        let mut members = Vec::new();
        for entry in self.members {
            entry.flatten_into(&mut members);
        }
        let member_count = self.member_count.unwrap_or(account_count);
        let character_count = self.character_count.unwrap_or_else(|| {
            members
                .iter()
                .filter(|entry| entry.character_name.is_some())
                .count() as u32
        });
        GuildSummary {
            slug: self.slug,
            name: self.name,
            tag: self.tag,
            description: self.description,
            role: self.role.or(self.my_role),
            remote,
            member_count,
            character_count,
            invite_code: self.invite_code,
            members,
            synced_ts_ms: Some(now_ms()),
        }
    }
}

fn parse_guild_value(value: &Value, remote: bool) -> Result<GuildSummary, String> {
    let target = value.get("guild").unwrap_or(value);
    let mut wire: GuildWire = serde_json::from_value(target.clone())
        .map_err(|err| format!("Invalid guild payload from server: {err}"))?;
    if wire.members.is_empty()
        && let Some(members) = value.get("members").and_then(Value::as_array)
        && let Ok(parsed) =
            serde_json::from_value::<Vec<GuildAccountMemberWire>>(Value::Array(members.clone()))
    {
        wire.members = parsed;
    }
    if wire.role.is_none()
        && wire.my_role.is_none()
        && let Some(role) = value
            .get("role")
            .or_else(|| value.get("myRole"))
            .and_then(Value::as_str)
    {
        wire.role = Some(role.to_owned());
    }
    if wire.invite_code.is_none()
        && let Some(code) = value.get("inviteCode").and_then(Value::as_str)
    {
        wire.invite_code = Some(code.to_owned());
    }
    if wire.slug.trim().is_empty() {
        return Err("Server returned a guild without a slug.".to_owned());
    }
    Ok(wire.into_summary(remote))
}

async fn fetch_public_guild_inner(server: &str, slug: &str) -> Result<GuildSummary, String> {
    let clean_slug = valid_slug(slug)?;
    let url = format!("{server}/api/v1/public/guilds/{clean_slug}");
    let value = send_json_value(Method::GET, &url, None, None).await?;
    parse_guild_value(&value, true)
}

pub async fn sync_guilds(app: &AppHandle) -> Result<AppSnapshot, String> {
    let workspace = app.state::<Workspace>();
    let server = require_synced_server(&workspace)?;
    let (install_id, token) = upload::ensure_registered_creds(&workspace, &server).await?;
    let url = format!("{server}/api/v1/guilds");
    let value = send_json_value(Method::GET, &url, Some((&install_id, &token)), None).await?;
    let list = value
        .get("guilds")
        .and_then(Value::as_array)
        .or_else(|| value.as_array())
        .ok_or_else(|| "Server response had no guilds list.".to_owned())?;
    let mut remote_guilds = Vec::new();
    for (idx, item) in list.iter().enumerate() {
        let mut guild = parse_guild_value(item, true)?;
        if idx < MAX_GUILD_ROSTER_FETCHES
            && let Ok(full) = fetch_public_guild_inner(&server, &guild.slug).await
        {
            guild.members = full.members;
            guild.member_count = full.member_count;
            guild.character_count = full.character_count;
            if guild.tag.is_none() {
                guild.tag = full.tag;
            }
            if guild.description.is_none() {
                guild.description = full.description;
            }
        }
        remote_guilds.push(guild);
    }
    upload::save_for_install(&workspace, &server, &install_id, || {
        workspace.replace_remote_guilds(remote_guilds)
    })
    .await?;
    publish(app)
}

pub async fn create_guild(
    app: &AppHandle,
    name: String,
    tag: Option<String>,
    description: Option<String>,
    local_only: bool,
) -> Result<AppSnapshot, String> {
    let clean_name = name.trim().to_owned();
    let name_len = clean_name.chars().count();
    if !(2..=64).contains(&name_len) || clean_name.chars().any(char::is_control) {
        return Err("Guild name must be 2 to 64 characters.".to_owned());
    }
    let clean_tag = tag
        .map(|raw| raw.trim().to_owned())
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(12).collect::<String>());
    let clean_desc = description
        .map(|raw| raw.trim().to_owned())
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(280).collect::<String>());
    let workspace = app.state::<Workspace>();
    let sync_enabled = workspace
        .load_settings()
        .map(|settings| settings.upload.enabled)
        .unwrap_or(false);
    if local_only || !sync_enabled {
        let guild = GuildSummary {
            slug: local_guild_slug(&clean_name),
            name: clean_name,
            tag: clean_tag,
            description: clean_desc,
            role: Some("owner".to_owned()),
            remote: false,
            member_count: 0,
            character_count: 0,
            invite_code: None,
            members: Vec::new(),
            synced_ts_ms: Some(now_ms()),
        };
        workspace.save_guild(guild).map_err(text)?;
        return publish(app);
    }
    let server = require_synced_server(&workspace)?;
    let (install_id, token) = upload::ensure_registered_creds(&workspace, &server).await?;
    let body = json!({
        "name": clean_name,
        "tag": clean_tag,
        "description": clean_desc,
    })
    .to_string();
    let url = format!("{server}/api/v1/guilds");
    let value =
        send_json_value(Method::POST, &url, Some((&install_id, &token)), Some(body)).await?;
    let mut guild = parse_guild_value(&value, true)?;
    if guild.role.is_none() {
        guild.role = Some("owner".to_owned());
    }
    upload::save_for_install(&workspace, &server, &install_id, || {
        workspace.save_guild(guild)
    })
    .await?;
    publish(app)
}

pub async fn join_guild(app: &AppHandle, invite_code: String) -> Result<AppSnapshot, String> {
    let code = invite_code.trim();
    if code.is_empty() || code.len() > 64 || code.chars().any(char::is_control) {
        return Err("Enter a valid guild invite code.".to_owned());
    }
    let workspace = app.state::<Workspace>();
    let server = require_synced_server(&workspace)?;
    let (install_id, token) = upload::ensure_registered_creds(&workspace, &server).await?;
    let body = json!({ "inviteCode": code }).to_string();
    let url = format!("{server}/api/v1/guilds/join");
    let value =
        send_json_value(Method::POST, &url, Some((&install_id, &token)), Some(body)).await?;
    let mut guild = parse_guild_value(&value, true)?;
    if let Ok(full) = fetch_public_guild_inner(&server, &guild.slug).await {
        guild.members = full.members;
        guild.member_count = full.member_count;
        guild.character_count = full.character_count;
    }
    upload::save_for_install(&workspace, &server, &install_id, || {
        workspace.save_guild(guild)
    })
    .await?;
    publish(app)
}

pub async fn rotate_guild_invite(app: &AppHandle, slug: String) -> Result<AppSnapshot, String> {
    let clean_slug = valid_slug(&slug)?;
    let workspace = app.state::<Workspace>();
    let server = require_synced_server(&workspace)?;
    let (install_id, token) = upload::ensure_registered_creds(&workspace, &server).await?;
    let url = format!("{server}/api/v1/guilds/{clean_slug}/invite");
    let value = send_json_value(
        Method::POST,
        &url,
        Some((&install_id, &token)),
        Some("{}".to_owned()),
    )
    .await?;
    let code = value
        .get("inviteCode")
        .or_else(|| value.get("code"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Server returned no invite code.".to_owned())?
        .to_owned();
    workspace
        .update_guild_invite(&clean_slug, code)
        .map_err(text)?;
    publish(app)
}

pub async fn leave_guild(app: &AppHandle, slug: String) -> Result<AppSnapshot, String> {
    let clean_slug = valid_slug(&slug)?;
    let workspace = app.state::<Workspace>();
    let is_remote = workspace
        .load_progress()
        .map_err(text)?
        .guilds
        .iter()
        .find(|entry| entry.slug == clean_slug)
        .is_some_and(|entry| entry.remote);
    if is_remote {
        let server = require_synced_server(&workspace)?;
        let (install_id, token) = upload::ensure_registered_creds(&workspace, &server).await?;
        let url = format!("{server}/api/v1/guilds/{clean_slug}/leave");
        send_empty(Method::DELETE, &url, (&install_id, &token)).await?;
    }
    workspace.remove_guild(&clean_slug).map_err(text)?;
    publish(app)
}

pub async fn remove_guild_member(
    app: &AppHandle,
    slug: String,
    member_id: Option<u64>,
    char_name: Option<String>,
) -> Result<AppSnapshot, String> {
    let clean_slug = valid_slug(&slug)?;
    let workspace = app.state::<Workspace>();
    let is_remote = workspace
        .load_progress()
        .map_err(text)?
        .guilds
        .iter()
        .find(|entry| entry.slug == clean_slug)
        .is_some_and(|entry| entry.remote);
    if is_remote {
        let id = member_id.ok_or_else(|| "Member ID is required for synced guilds.".to_owned())?;
        let server = require_synced_server(&workspace)?;
        let (install_id, token) = upload::ensure_registered_creds(&workspace, &server).await?;
        let url = format!("{server}/api/v1/guilds/{clean_slug}/members/{id}");
        send_empty(Method::DELETE, &url, (&install_id, &token)).await?;
        if let Ok(full) = fetch_public_guild_inner(&server, &clean_slug).await {
            workspace.save_guild(full).map_err(text)?;
        }
    } else {
        let name = char_name.ok_or_else(|| "Character name is required.".to_owned())?;
        workspace
            .remove_local_guild_member(&clean_slug, &name)
            .map_err(text)?;
    }
    publish(app)
}

pub async fn fetch_guild_roster(app: &AppHandle, slug: String) -> Result<AppSnapshot, String> {
    let clean_slug = valid_slug(&slug)?;
    let workspace = app.state::<Workspace>();
    let server = public_server(&workspace);
    let guild = fetch_public_guild_inner(&server, &clean_slug).await?;
    workspace.save_guild(guild).map_err(text)?;
    publish(app)
}
