use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::model::{AppSnapshot, BuildFormat, CampaignBonus, UploadGroups};

pub const DEFAULT_SERVER: &str = "https://wayofexile.com";
pub const MAX_LOG_ENTRIES: usize = 20;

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
        }
    }

    pub fn clear_credentials(&mut self) {
        self.install_id = None;
        self.token = None;
        self.linked = false;
        self.account_name = None;
        self.last_payload_hash = None;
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
    pub log: Vec<UploadLogEntry>,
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
    keys
}

pub fn build_payload(snapshot: &AppSnapshot, groups: &UploadGroups) -> UploadPayload {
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

    UploadPayload {
        schema_version: 1,
        app_version: crate::VERSION.to_owned(),
        groups: enabled_group_keys(groups),
        character: UploadCharacter {
            name: run.character_name.clone(),
            class: run.character_class.clone(),
            level: run.level,
            patch: run.patch.clone(),
            area_id: run.area_id.clone(),
            area_name: run.area_name.clone(),
        },
        sessions: groups.sessions.then_some(UploadSessions {
            session_secs: run.session_secs,
            load_secs: run.load_secs,
        }),
        areas: groups.areas.then(|| UploadAreas {
            visited_areas: run.visited_areas.clone(),
            map_runs: run
                .map_runs
                .iter()
                .map(|entry| UploadMapRun {
                    area_id: entry.area_id.clone(),
                    area_name: entry.area_name.clone(),
                    area_level: entry.area_level,
                    tier: entry.tier,
                    started_ts: entry.started_ts.clone(),
                    secs: entry.secs,
                    deaths: entry.deaths,
                    portals: entry.portals,
                    active: entry.active,
                })
                .collect(),
            maps_completed: run.maps_completed,
            map_avg_secs: run.map_avg_secs,
        }),
        levels: groups.levels.then(|| UploadLevels {
            level_times: run
                .level_times
                .iter()
                .map(|entry| UploadLevelTime {
                    level: entry.level,
                    secs: entry.secs,
                    deaths: entry.deaths,
                    done: entry.done,
                })
                .collect(),
            xp_per_hour: run.xp_per_hour,
        }),
        deaths: groups.deaths.then_some(UploadDeaths { deaths: run.deaths }),
        rewards: groups.rewards.then(|| UploadRewards {
            rewards_earned: run.rewards_earned.clone(),
            campaign_bonuses: run.campaign_bonuses.clone(),
        }),
        build,
    }
}

pub fn payload_hash(body: &str) -> String {
    let hash = body.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |acc, byte| {
        (acc ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}
