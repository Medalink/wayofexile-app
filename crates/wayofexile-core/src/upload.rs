use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};

use crate::error::{Error, Result};
use crate::model::{
    AppSnapshot, BuildFormat, CampaignBonus, ItemRarity, LinkedGearItem, LinkedSkillGroup,
    PobCalcSummary, PobSkillDps, UploadGroups,
};

pub const DEFAULT_SERVER: &str = "https://wayofexile.com";
pub const MAX_LOG_ENTRIES: usize = 20;
const MAX_SYNC_BYTES: usize = 524_288;
const MAX_GEAR_PASSIVES: usize = 600;
const MAX_PASSIVE_GRAPH_ID: u32 = 1_000_000;
const MAX_GEAR_WEAPON_SETS: usize = 200;
const MAX_GEAR_ITEMS: usize = 40;
const MAX_GEAR_SKILLS: usize = 32;
const MAX_ITEM_PROPERTIES: usize = 16;
const MAX_ITEM_REQUIREMENTS: usize = 8;
const MAX_ITEM_ENCHANT_IMPLICIT: usize = 10;
const MAX_ITEM_EXPLICIT: usize = 24;
const MAX_ITEM_MODS: usize = 40;
const MAX_SKILL_SUPPORTS: usize = 10;
const MAX_POB_SKILLS_DPS: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadLogEntry {
    pub at_ms: i64,
    pub ok: bool,
    pub groups: Vec<String>,
    pub bytes: usize,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UploadState {
    pub server: String,
    pub install_id: Option<String>,
    pub token: Option<String>,
    pub linked: bool,
    pub account_name: Option<String>,
    pub last_payload_hash: Option<String>,
    pub last_timers_running: bool,
    pub last_sync_ms: Option<i64>,
    pub total_uploads: u64,
    pub log: Vec<UploadLogEntry>,
}

impl UploadState {
    pub fn reset_for_server(&mut self, server: &str) {
        if self.server != server {
            self.server = server.to_owned();
            self.install_id = None;
            self.token = None;
            self.linked = false;
            self.account_name = None;
            self.last_payload_hash = None;
            self.last_timers_running = false;
        }
    }

    pub fn clear_credentials(&mut self) {
        self.install_id = None;
        self.token = None;
        self.linked = false;
        self.account_name = None;
        self.last_payload_hash = None;
        self.last_timers_running = false;
    }

    pub fn push_log(&mut self, entry: UploadLogEntry) {
        self.log.push(entry);
        if self.log.len() > MAX_LOG_ENTRIES {
            let overflow = self.log.len() - MAX_LOG_ENTRIES;
            self.log.drain(0..overflow);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadStatusView {
    pub enabled: bool,
    pub server: String,
    pub server_error: Option<String>,
    pub registered: bool,
    pub connected: bool,
    pub linked: bool,
    pub account_name: Option<String>,
    pub link_code: Option<String>,
    pub busy: bool,
    pub last_sync_ms: Option<i64>,
    pub total_uploads: u64,
    pub last_error: Option<String>,
    pub note: Option<String>,
    pub party_warning: Option<String>,
    pub log: Vec<UploadLogEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteCharacter {
    pub name: String,
    pub slug: String,
    #[serde(default)]
    pub class: Option<String>,
    #[serde(default)]
    pub level: Option<u8>,
    #[serde(default)]
    pub last_synced_at: Option<String>,
    #[serde(default)]
    pub seen_in_party: bool,
    #[serde(default)]
    pub kept: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteCharactersView {
    pub status: String,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub characters: Vec<WebsiteCharacter>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadCharacter {
    pub name: Option<String>,
    pub class: Option<String>,
    pub level: Option<u8>,
    pub patch: Option<String>,
    pub area_id: Option<String>,
    pub area_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadSessions {
    pub session_secs: u64,
    pub load_secs: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadMapRun {
    pub area_id: String,
    pub area_name: String,
    pub area_level: u8,
    pub tier: u8,
    pub started_ts: String,
    pub secs: u64,
    pub deaths: u32,
    pub portals: u32,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadAreas {
    pub visited_areas: Vec<String>,
    pub map_runs: Vec<UploadMapRun>,
    pub maps_completed: u32,
    pub map_avg_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadLevelTime {
    pub level: u8,
    pub secs: u64,
    pub deaths: u32,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadLevels {
    pub level_times: Vec<UploadLevelTime>,
    pub xp_per_hour: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadDeaths {
    pub deaths: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadRewards {
    pub rewards_earned: Vec<String>,
    pub campaign_bonuses: Vec<CampaignBonus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadBuild {
    pub name: String,
    pub author: String,
    pub format: BuildFormat,
    pub ascendancy: String,
    pub source_url: Option<String>,
    pub skill_count: u32,
    pub item_count: u32,
    pub passive_count: u32,
}

fn default_item_rarity() -> ItemRarity {
    ItemRarity::Normal
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UploadGearItem {
    pub slot: String,
    pub name: String,
    pub base: String,
    pub item_class: String,
    #[serde(default = "default_item_rarity")]
    pub rarity: ItemRarity,
    pub item_level: Option<u8>,
    pub art_key: Option<String>,
    pub quality: Option<u8>,
    pub sockets: Option<String>,
    pub corrupted: bool,
    pub properties: Vec<String>,
    pub requirements: Vec<String>,
    pub enchant_mods: Vec<String>,
    pub implicit_mods: Vec<String>,
    pub explicit_mods: Vec<String>,
    pub mods: Vec<String>,
}

impl Default for UploadGearItem {
    fn default() -> Self {
        Self {
            slot: String::new(),
            name: String::new(),
            base: String::new(),
            item_class: String::new(),
            rarity: ItemRarity::Normal,
            item_level: None,
            art_key: None,
            quality: None,
            sockets: None,
            corrupted: false,
            properties: Vec::new(),
            requirements: Vec::new(),
            enchant_mods: Vec::new(),
            implicit_mods: Vec::new(),
            explicit_mods: Vec::new(),
            mods: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UploadGearSkill {
    pub main_skill: String,
    pub level: Option<u8>,
    pub quality: Option<u8>,
    pub art_key: Option<String>,
    pub weapon_set: Option<u8>,
    pub socket_group_index: Option<usize>,
    pub supports: Vec<String>,
    pub support_art_keys: Vec<Option<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UploadGearPob {
    pub runtime_version: String,
    pub active_skill_name: String,
    pub dps_metric_label: String,
    pub combined_dps: f64,
    pub full_dps: f64,
    pub total_gem_dps: f64,
    pub total_gem_dps_incomplete: bool,
    pub ehp: f64,
    pub life: f64,
    pub energy_shield: f64,
    pub mana: f64,
    pub spirit: f64,
    pub spirit_unreserved: f64,
    pub armour: f64,
    pub evasion: f64,
    pub block_chance: f64,
    pub phys_max_hit: f64,
    pub fire_res: f64,
    pub fire_res_max: f64,
    pub cold_res: f64,
    pub cold_res_max: f64,
    pub lightning_res: f64,
    pub lightning_res_max: f64,
    pub chaos_res: f64,
    pub chaos_res_max: f64,
    pub strength: f64,
    pub dexterity: f64,
    pub intelligence: f64,
    pub movement_speed_mod: f64,
    pub weapon_set: u8,
    pub weapon_set_count: u8,
    pub boss_mode: String,
    pub skills_dps: Vec<PobSkillDps>,
}

fn deserialize_weapon_sets<'de, D>(
    deserializer: D,
) -> std::result::Result<BTreeMap<u32, u8>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    let mut out = BTreeMap::new();
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if let (Ok(id), Some(ws)) = (k.parse::<u32>(), v.as_u64())
                    && id <= MAX_PASSIVE_GRAPH_ID
                    && (1..=3).contains(&ws)
                {
                    out.insert(id, ws as u8);
                }
            }
        }
        serde_json::Value::Array(_) | serde_json::Value::Null => {}
        other => {
            return Err(serde::de::Error::custom(format!(
                "expected object or empty array for passiveWeaponSets, got {other}"
            )));
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UploadGear {
    pub ascendancy: String,
    pub league: String,
    pub source_url: Option<String>,
    pub passive_graph_ids: Vec<u32>,
    #[serde(deserialize_with = "deserialize_weapon_sets")]
    pub passive_weapon_sets: BTreeMap<u32, u8>,
    pub equipped_items: Vec<UploadGearItem>,
    pub equipped_skills: Vec<UploadGearSkill>,
    pub pob: Option<UploadGearPob>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadPayload {
    pub schema_version: u32,
    pub app_version: String,
    pub groups: Vec<String>,
    pub character: UploadCharacter,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sessions: Option<UploadSessions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub areas: Option<UploadAreas>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub levels: Option<UploadLevels>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deaths: Option<UploadDeaths>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rewards: Option<UploadRewards>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build: Option<UploadBuild>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gear: Option<UploadGear>,
}

pub fn normalized_server(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return DEFAULT_SERVER.to_owned();
    }
    if let Ok(canonical) = validate_server_raw(trimmed) {
        return canonical;
    }
    trimmed.to_owned()
}

fn validate_server_raw(server: &str) -> Result<String> {
    if server.chars().any(char::is_whitespace) {
        return Err(Error::message("Server URL cannot contain whitespace."));
    }
    let (scheme, rest) = if let Some(rest) = server.strip_prefix("https://").or_else(|| {
        server
            .get(..8)
            .filter(|p| p.eq_ignore_ascii_case("https://"))
            .map(|_| &server[8..])
    }) {
        ("https", rest)
    } else if let Some(rest) = server.strip_prefix("http://").or_else(|| {
        server
            .get(..7)
            .filter(|p| p.eq_ignore_ascii_case("http://"))
            .map(|_| &server[7..])
    }) {
        ("http", rest)
    } else {
        return Err(Error::message(
            "Server URL must start with https:// (or http://127.0.0.1 for local testing).",
        ));
    };
    if rest.is_empty() || rest.contains(['/', '?', '#', '@', '\\']) {
        return Err(Error::message(
            "Server URL must be an origin like https://wayofexile.com without a path or query.",
        ));
    }
    let (host, port) = match rest.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (rest, None),
    };
    let host_lower = host.to_ascii_lowercase();
    if host_lower.is_empty()
        || !host_lower
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.'))
        || host_lower.starts_with('.')
        || host_lower.ends_with('.')
        || host_lower.contains("..")
    {
        return Err(Error::message("Server URL has an invalid host name."));
    }
    if let Some(port) = port
        && (port.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return Err(Error::message("Server URL has an invalid port."));
    }
    let loopback = matches!(host_lower.as_str(), "127.0.0.1" | "localhost");
    if scheme == "http" && !loopback {
        return Err(Error::message(
            "Remote sync servers must use https:// (plain http:// is allowed only for localhost).",
        ));
    }
    Ok(format!(
        "{scheme}://{host_lower}{}",
        port.map(|value| format!(":{value}")).unwrap_or_default()
    ))
}

pub fn validate_server(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(DEFAULT_SERVER.to_owned());
    }
    validate_server_raw(trimmed)
}

pub fn enabled_group_keys(groups: &UploadGroups) -> Vec<String> {
    let mut keys = Vec::new();
    if groups.sessions {
        keys.push("sessions".to_owned());
    }
    if groups.areas {
        keys.push("areas".to_owned());
    }
    if groups.levels {
        keys.push("levels".to_owned());
    }
    if groups.deaths {
        keys.push("deaths".to_owned());
    }
    if groups.rewards {
        keys.push("rewards".to_owned());
    }
    if groups.builds {
        keys.push("builds".to_owned());
    }
    if groups.gear {
        keys.push("gear".to_owned());
    }
    keys
}

fn cap_str(value: &str, max_chars: usize) -> String {
    value.trim().chars().take(max_chars).collect()
}

fn cap_opt_str(value: Option<&str>, max_chars: usize) -> Option<String> {
    value
        .map(|s| cap_str(s, max_chars))
        .filter(|s| !s.is_empty())
}

fn cap_strings(values: &[String], limit: usize, max_chars: usize) -> Vec<String> {
    values
        .iter()
        .map(|s| cap_str(s, max_chars))
        .filter(|s| !s.is_empty())
        .take(limit)
        .collect()
}

fn non_neg_finite(value: f64) -> f64 {
    if value.is_finite() && value >= 0.0 {
        value
    } else {
        0.0
    }
}

fn clamp_finite(value: f64, min: f64, max: f64) -> f64 {
    if value.is_finite() {
        value.clamp(min, max)
    } else {
        0.0
    }
}

fn upload_gear_item(item: &LinkedGearItem) -> Option<UploadGearItem> {
    let slot = cap_str(&item.slot, 48);
    if slot.is_empty() {
        return None;
    }
    Some(UploadGearItem {
        slot,
        name: cap_str(&item.name, 120),
        base: cap_str(&item.base, 120),
        item_class: cap_str(&item.item_class, 64),
        rarity: item.rarity,
        item_level: item.item_level.map(|v| v.min(100)),
        art_key: cap_opt_str(item.art_key.as_deref(), 128),
        quality: item.quality.map(|v| v.min(100)),
        sockets: cap_opt_str(item.sockets.as_deref(), 32),
        corrupted: item.corrupted,
        properties: cap_strings(&item.properties, MAX_ITEM_PROPERTIES, 120),
        requirements: cap_strings(&item.requirements, MAX_ITEM_REQUIREMENTS, 80),
        enchant_mods: cap_strings(&item.enchant_mods, MAX_ITEM_ENCHANT_IMPLICIT, 200),
        implicit_mods: cap_strings(&item.implicit_mods, MAX_ITEM_ENCHANT_IMPLICIT, 200),
        explicit_mods: cap_strings(&item.explicit_mods, MAX_ITEM_EXPLICIT, 200),
        mods: cap_strings(&item.mods, MAX_ITEM_MODS, 200),
    })
}

fn upload_gear_skill(skill: &LinkedSkillGroup) -> Option<UploadGearSkill> {
    let main_skill = cap_str(&skill.main_skill, 100);
    if main_skill.is_empty() {
        return None;
    }
    Some(UploadGearSkill {
        main_skill,
        level: skill.level.map(|v| v.min(40)),
        quality: skill.quality.map(|v| v.min(100)),
        art_key: cap_opt_str(skill.art_key.as_deref(), 128),
        weapon_set: skill.weapon_set.filter(|&v| (1..=3).contains(&v)),
        socket_group_index: skill.socket_group_index.filter(|&v| (1..=64).contains(&v)),
        supports: cap_strings(&skill.supports, MAX_SKILL_SUPPORTS, 100),
        support_art_keys: skill
            .support_art_keys
            .iter()
            .take(MAX_SKILL_SUPPORTS)
            .map(|entry| cap_opt_str(entry.as_deref(), 128))
            .collect(),
    })
}

fn upload_skill_dps(entry: &PobSkillDps) -> PobSkillDps {
    PobSkillDps {
        index: entry.index.min(256),
        name: cap_str(&entry.name, 100),
        label: cap_str(&entry.label, 100),
        enabled: entry.enabled,
        calculated: entry.calculated,
        active: entry.active,
        include_in_full_dps: entry.include_in_full_dps,
        weapon_set: entry.weapon_set.filter(|&v| (1..=3).contains(&v)),
        level: entry.level.map(|v| v.min(40)),
        quality: entry.quality.map(|v| v.min(100)),
        supports: cap_strings(&entry.supports, MAX_SKILL_SUPPORTS, 100),
        combined_dps: non_neg_finite(entry.combined_dps),
        hit_dps: non_neg_finite(entry.hit_dps),
        dot_dps: non_neg_finite(entry.dot_dps),
        minion_dps: non_neg_finite(entry.minion_dps),
        average_damage: non_neg_finite(entry.average_damage),
        speed: non_neg_finite(entry.speed),
        crit_chance: clamp_finite(entry.crit_chance, 0.0, 100.0),
        hit_chance: clamp_finite(entry.hit_chance, 0.0, 100.0),
        mana_cost: non_neg_finite(entry.mana_cost),
        dps_share_pct: clamp_finite(entry.dps_share_pct, 0.0, 100.0),
        art_key: cap_opt_str(entry.art_key.as_deref(), 128),
    }
}

fn upload_gear_pob(summary: &PobCalcSummary) -> UploadGearPob {
    UploadGearPob {
        runtime_version: cap_str(&summary.runtime_version, 32),
        active_skill_name: cap_str(&summary.active_skill_name, 100),
        dps_metric_label: cap_str(&summary.dps_metric_label, 32),
        combined_dps: non_neg_finite(summary.combined_dps),
        full_dps: non_neg_finite(summary.full_dps),
        total_gem_dps: non_neg_finite(summary.total_gem_dps),
        total_gem_dps_incomplete: summary.total_gem_dps_incomplete,
        ehp: non_neg_finite(summary.ehp),
        life: non_neg_finite(summary.life),
        energy_shield: non_neg_finite(summary.energy_shield),
        mana: non_neg_finite(summary.mana),
        spirit: non_neg_finite(summary.spirit),
        spirit_unreserved: non_neg_finite(summary.spirit_unreserved),
        armour: non_neg_finite(summary.armour),
        evasion: non_neg_finite(summary.evasion),
        block_chance: clamp_finite(summary.block_chance, 0.0, 100.0),
        phys_max_hit: non_neg_finite(summary.phys_max_hit),
        fire_res: clamp_finite(summary.fire_res, -200.0, 200.0),
        fire_res_max: clamp_finite(summary.fire_res_max, 0.0, 100.0),
        cold_res: clamp_finite(summary.cold_res, -200.0, 200.0),
        cold_res_max: clamp_finite(summary.cold_res_max, 0.0, 100.0),
        lightning_res: clamp_finite(summary.lightning_res, -200.0, 200.0),
        lightning_res_max: clamp_finite(summary.lightning_res_max, 0.0, 100.0),
        chaos_res: clamp_finite(summary.chaos_res, -200.0, 200.0),
        chaos_res_max: clamp_finite(summary.chaos_res_max, 0.0, 100.0),
        strength: non_neg_finite(summary.strength),
        dexterity: non_neg_finite(summary.dexterity),
        intelligence: non_neg_finite(summary.intelligence),
        movement_speed_mod: non_neg_finite(summary.movement_speed_mod),
        weapon_set: summary.weapon_set.clamp(1, 3),
        weapon_set_count: summary.weapon_set_count.clamp(1, 3),
        boss_mode: cap_str(&summary.boss_mode, 32),
        skills_dps: summary
            .skills_dps
            .iter()
            .take(MAX_POB_SKILLS_DPS)
            .map(upload_skill_dps)
            .collect(),
    }
}

fn payload_size(payload: &UploadPayload) -> usize {
    serde_json::to_vec(payload).map_or(0, |bytes| bytes.len())
}

fn trim_payload_to_budget(payload: &mut UploadPayload) {
    if payload_size(payload) <= MAX_SYNC_BYTES {
        return;
    }
    if let Some(gear) = payload.gear.as_mut()
        && let Some(pob) = gear.pob.as_mut()
        && !pob.skills_dps.is_empty()
    {
        pob.skills_dps.clear();
        if payload_size(payload) <= MAX_SYNC_BYTES {
            return;
        }
    }
    if let Some(gear) = payload.gear.as_mut() {
        for item in &mut gear.equipped_items {
            item.mods.clear();
            item.explicit_mods.clear();
            item.implicit_mods.clear();
            item.enchant_mods.clear();
            item.properties.clear();
            item.requirements.clear();
        }
        if payload_size(payload) <= MAX_SYNC_BYTES {
            return;
        }
    }
    if payload.gear.is_some() {
        payload.gear = None;
    }
}

pub fn build_payload(snapshot: &AppSnapshot, groups: &UploadGroups) -> UploadPayload {
    build_payload_with_pob(snapshot, groups, None)
}

pub fn build_payload_with_pob(
    snapshot: &AppSnapshot,
    groups: &UploadGroups,
    pob_calc: Option<&PobCalcSummary>,
) -> UploadPayload {
    let run = &snapshot.run;
    let build = if groups.builds {
        snapshot.active_build.as_ref().map(|active| {
            let summary = snapshot.builds.iter().find(|entry| entry.id == active.id);
            UploadBuild {
                name: active.name.clone(),
                author: active.author.clone(),
                format: active.format,
                ascendancy: active.ascendancy.clone(),
                source_url: summary.and_then(|entry| entry.source_url.clone()),
                skill_count: summary.map_or(0, |entry| entry.skill_count),
                item_count: summary.map_or(0, |entry| entry.item_count),
                passive_count: summary.map_or(0, |entry| entry.passive_count),
            }
        })
    } else {
        None
    };

    let gear = if groups.gear
        && (snapshot.linked_character.is_some()
            || !snapshot.allocated_passive_graph_ids.is_empty()
            || pob_calc.is_some())
    {
        let linked = snapshot.linked_character.as_ref();
        let ascendancy = cap_str(
            linked
                .map(|c| c.ascendancy.as_str())
                .filter(|s| !s.is_empty())
                .or(snapshot.run.character_class.as_deref())
                .unwrap_or_default(),
            64,
        );
        let league = cap_str(
            linked
                .map(|c| c.league.as_str())
                .filter(|s| !s.is_empty())
                .or(snapshot.run.stats.league.as_deref())
                .unwrap_or_default(),
            64,
        );
        let source_url = cap_opt_str(
            linked
                .map(|c| c.url.as_str())
                .filter(|s| !s.trim().is_empty())
                .or(snapshot.linked_poeninja_url.as_deref()),
            2048,
        );
        let passive_weapon_sets = snapshot
            .allocated_passive_weapon_sets
            .iter()
            .filter(|&(&id, &ws)| id <= MAX_PASSIVE_GRAPH_ID && (1..=3).contains(&ws))
            .take(MAX_GEAR_WEAPON_SETS)
            .map(|(&id, &ws)| (id, ws))
            .collect();
        let equipped_items = linked
            .map(|c| {
                c.equipped_items
                    .iter()
                    .filter_map(upload_gear_item)
                    .take(MAX_GEAR_ITEMS)
                    .collect()
            })
            .unwrap_or_default();
        let equipped_skills = linked
            .map(|c| {
                c.equipped_skills
                    .iter()
                    .filter_map(upload_gear_skill)
                    .take(MAX_GEAR_SKILLS)
                    .collect()
            })
            .unwrap_or_default();
        Some(UploadGear {
            ascendancy,
            league,
            source_url,
            passive_graph_ids: snapshot
                .allocated_passive_graph_ids
                .iter()
                .copied()
                .filter(|&id| id <= MAX_PASSIVE_GRAPH_ID)
                .take(MAX_GEAR_PASSIVES)
                .collect(),
            passive_weapon_sets,
            equipped_items,
            equipped_skills,
            pob: pob_calc.map(upload_gear_pob),
        })
    } else {
        None
    };

    let mut payload = UploadPayload {
        schema_version: 1,
        app_version: crate::VERSION.to_owned(),
        groups: enabled_group_keys(groups),
        character: UploadCharacter {
            name: cap_opt_str(run.character_name.as_deref(), 80),
            class: cap_opt_str(run.character_class.as_deref(), 64),
            level: run.level,
            patch: cap_opt_str(run.patch.as_deref(), 32),
            area_id: cap_opt_str(run.area_id.as_deref(), 96),
            area_name: cap_opt_str(run.area_name.as_deref(), 120),
        },
        sessions: groups.sessions.then_some(UploadSessions {
            session_secs: run.session_secs,
            load_secs: run.load_secs,
        }),
        areas: groups.areas.then(|| UploadAreas {
            visited_areas: run.visited_areas.iter().map(|id| cap_str(id, 96)).collect(),
            map_runs: run
                .map_runs
                .iter()
                .take(200)
                .map(|entry| UploadMapRun {
                    area_id: cap_str(&entry.area_id, 96),
                    area_name: cap_str(&entry.area_name, 120),
                    area_level: entry.area_level.min(100),
                    tier: entry.tier.min(30),
                    started_ts: entry.started_ts.clone(),
                    secs: entry.secs.min(86_400),
                    deaths: entry.deaths.min(10_000),
                    portals: entry.portals.min(1000),
                    active: entry.active,
                })
                .collect(),
            maps_completed: run.maps_completed,
            map_avg_secs: run.map_avg_secs.map(|s| s.min(86_400)),
        }),
        levels: groups.levels.then(|| UploadLevels {
            level_times: run
                .level_times
                .iter()
                .take(100)
                .map(|entry| UploadLevelTime {
                    level: entry.level,
                    secs: entry.secs,
                    deaths: entry.deaths,
                    done: entry.done,
                })
                .collect(),
            xp_per_hour: run.xp_per_hour.map(|xp| xp.min(100_000_000_000)),
        }),
        deaths: groups.deaths.then_some(UploadDeaths { deaths: run.deaths }),
        rewards: groups.rewards.then(|| UploadRewards {
            rewards_earned: run
                .rewards_earned
                .iter()
                .map(|reward| cap_str(reward, 160))
                .collect(),
            campaign_bonuses: run.campaign_bonuses.iter().take(100).cloned().collect(),
        }),
        build,
        gear,
    };
    trim_payload_to_budget(&mut payload);
    payload
}

pub fn payload_stable_hash(payload: &UploadPayload) -> String {
    let mut stable = payload.clone();
    if let Some(sessions) = stable.sessions.as_mut() {
        sessions.session_secs = 0;
    }
    if let Some(areas) = stable.areas.as_mut() {
        for map_run in &mut areas.map_runs {
            if map_run.active {
                map_run.secs = 0;
            }
        }
    }
    if let Some(levels) = stable.levels.as_mut() {
        for entry in &mut levels.level_times {
            if !entry.done {
                entry.secs = 0;
            }
        }
    }
    serde_json::to_string(&stable)
        .map(|body| payload_hash(&body))
        .unwrap_or_default()
}

pub fn payload_hash(body: &str) -> String {
    let hash = body.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |acc, byte| {
        (acc ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}
