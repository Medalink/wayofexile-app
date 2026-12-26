use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Deserializer, Serialize};

fn double_option<'de, D, T>(deserializer: D) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UploadGroups {
    pub sessions: bool,
    pub areas: bool,
    pub levels: bool,
    pub deaths: bool,
    pub rewards: bool,
    pub builds: bool,
    pub gear: bool,
}

impl Default for UploadGroups {
    fn default() -> Self {
        Self {
            sessions: true,
            areas: true,
            levels: true,
            deaths: true,
            rewards: true,
            builds: false,
            gear: false,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UploadConfig {
    pub enabled: bool,
    pub server: String,
    pub groups: UploadGroups,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub game_dir: Option<String>,
    pub docs_dir: Option<String>,
    pub pob_dir: Option<String>,
    pub pob_runtime_dir: Option<String>,
    pub data_dir: String,
    pub watch: bool,
    pub clipboard_grade: bool,
    pub auto_select_build: bool,
    pub track: Option<String>,
    pub upload: UploadConfig,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            game_dir: None,
            docs_dir: None,
            pob_dir: None,
            pob_runtime_dir: None,
            data_dir: String::new(),
            watch: true,
            clipboard_grade: true,
            auto_select_build: true,
            track: None,
            upload: UploadConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    #[serde(default, deserialize_with = "double_option")]
    pub game_dir: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub docs_dir: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub pob_dir: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub pob_runtime_dir: Option<Option<String>>,
    pub watch: Option<bool>,
    pub clipboard_grade: Option<bool>,
    pub auto_select_build: Option<bool>,
    #[serde(default, deserialize_with = "double_option")]
    pub track: Option<Option<String>>,
    pub upload: Option<UploadConfig>,
}

impl Settings {
    pub fn apply(&mut self, patch: SettingsPatch) {
        if let Some(value) = patch.game_dir {
            self.game_dir = value.filter(|text| !text.trim().is_empty());
        }
        if let Some(value) = patch.docs_dir {
            self.docs_dir = value.filter(|text| !text.trim().is_empty());
        }
        if let Some(value) = patch.pob_dir {
            self.pob_dir = value.filter(|text| !text.trim().is_empty());
        }
        if let Some(value) = patch.pob_runtime_dir {
            self.pob_runtime_dir = value.filter(|text| !text.trim().is_empty());
        }
        if let Some(value) = patch.watch {
            self.watch = value;
        }
        if let Some(value) = patch.clipboard_grade {
            self.clipboard_grade = value;
        }
        if let Some(value) = patch.auto_select_build {
            self.auto_select_build = value;
        }
        if let Some(value) = patch.track {
            self.track = value.filter(|text| matches!(text.as_str(), "beta" | "release"));
        }
        if let Some(value) = patch.upload {
            self.upload = value;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthInfo {
    pub client_log_found: bool,
    pub client_log_path: Option<String>,
    pub dialogue_to_chat_on: bool,
    pub config_ini_found: bool,
    #[serde(default)]
    pub config_filter_id: Option<String>,
    #[serde(default)]
    pub local_filters: Vec<String>,
    pub build_count: u32,
    pub pob_count: u32,
    pub art_pack_count: u32,
    pub watching: bool,
    pub last_read_ts_ms: i64,
    #[serde(default)]
    pub hotkey_errors: BTreeMap<String, String>,
    #[serde(default)]
    pub xp_bar_reads: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opened_pages: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChatCommandKind {
    Kills,
    Deaths,
    Played,
    Remaining,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChatChannel {
    Party,
    Guild,
    Whisper,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub ts_ms: i64,
    pub ts: String,
    pub channel: ChatChannel,
    pub sender: String,
    #[serde(default)]
    pub guild_tag: Option<String>,
    pub text: String,
    pub outgoing: bool,
    #[serde(default)]
    pub links: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LogEventKind {
    SessionStart,
    PatchVersion {
        version: String,
    },
    AreaEntered {
        level: u8,
        area_id: String,
        seed: u64,
    },
    SceneChanged {
        name: String,
    },
    LoadingScreen {
        name: String,
        secs: f64,
    },
    BuildLoaded {
        file_name: String,
    },
    FilterLoaded {
        id: String,
        ok: bool,
    },
    WindowFocus {
        focused: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        closed: bool,
    },
    LevelUp {
        name: String,
        class: String,
        level: u8,
    },
    CharacterWhois {
        name: String,
        class: String,
        level: u8,
        league: String,
        area: Option<String>,
    },
    Death {
        name: String,
    },
    PassiveAllocated {
        id: String,
        name: String,
    },
    PassiveUnallocated {
        id: String,
        name: String,
    },
    PointsReceived {
        count: u32,
        points: String,
    },
    RewardReceived {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        bonus: String,
    },
    ChatCommandReply {
        command: ChatCommandKind,
        value: String,
    },
    NpcDialogue {
        speaker: String,
        snippet: String,
    },
    PlayerPresence {
        name: String,
        joined: bool,
    },
    ChatMessage {
        channel: ChatChannel,
        sender: String,
        #[serde(default)]
        guild_tag: Option<String>,
        text: String,
        outgoing: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEvent {
    pub ts_ms: i64,
    pub ts: String,
    pub kind: LogEventKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnmatchedLine {
    pub ts_ms: i64,
    pub ts: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum VettingEntry {
    Signal {
        key: String,
        ts_ms: i64,
        sample: Option<String>,
    },
    Unmatched {
        ts_ms: i64,
        ts: String,
        text: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LevelSource {
    Log,
    Manual,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LevelTime {
    pub level: u8,
    pub secs: u64,
    pub deaths: u32,
    #[serde(default)]
    pub xp_lost: u64,
    #[serde(default)]
    pub xp_lost_pct: u32,
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentLogLine {
    pub ts: String,
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CampaignBonusStatus {
    Earned,
    Missed,
    Upcoming,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CampaignBonus {
    pub stop_id: String,
    pub group: String,
    pub area_name: String,
    pub level: u8,
    pub reward: String,
    pub boss: Option<String>,
    pub status: CampaignBonusStatus,
    pub auto_detected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chosen: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AscensionTrial {
    pub stop_id: String,
    pub area_name: String,
    pub group: String,
    pub level: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartyMember {
    pub name: String,
    pub class: Option<String>,
    pub level: Option<u8>,
    pub deaths: u32,
    pub in_area: bool,
    pub last_seen_ts: String,
    #[serde(default)]
    pub guild_tag: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapRun {
    pub area_id: String,
    pub area_name: String,
    pub area_level: u8,
    pub tier: u8,
    pub started_ts: String,
    pub secs: u64,
    pub deaths: u32,
    #[serde(default)]
    pub xp_lost: u64,
    #[serde(default)]
    pub xp_lost_pct: u32,
    pub portals: u32,
    pub active: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AreaDeathSummary {
    pub area_name: String,
    pub deaths: u32,
    pub xp_lost: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ActSplit {
    pub name: String,
    pub secs: u64,
    pub deaths: u32,
    pub areas_visited: u32,
    pub areas_total: u32,
    pub active: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunStats {
    pub league: Option<String>,
    pub kills: Option<u64>,
    pub session_kills: Option<u64>,
    pub played_text: Option<String>,
    pub monsters_remaining: Option<u32>,
    pub session_count: u32,
    pub total_active_secs: u64,
    pub levels_gained_session: u32,
    pub session_combat_secs: u64,
    pub session_town_secs: u64,
    pub session_unfocused_secs: u64,
    pub load_count: u32,
    pub load_avg_secs: Option<f64>,
    pub load_max_secs: Option<f64>,
    pub load_max_area: Option<String>,
    pub death_xp_at_risk: u64,
    pub death_farming_secs_lost: Option<u64>,
    pub secs_since_last_death: Option<u64>,
    pub deadliest_area: Option<AreaDeathSummary>,
    pub session_maps_completed: u32,
    pub maps_per_hour: Option<f64>,
    pub map_fastest_secs: Option<u64>,
    pub map_slowest_secs: Option<u64>,
    pub map_avg_tier: Option<f64>,
    pub map_total_portals: u32,
    pub map_deathless_streak: u32,
    pub map_best_deathless_streak: u32,
    pub act_splits: Vec<ActSplit>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CharacterConfidence {
    Confirmed,
    Assumed,
    #[default]
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeathCause {
    Physical,
    Fire,
    Cold,
    Lightning,
    Chaos,
    Unsure,
}

impl DeathCause {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "physical" => Some(Self::Physical),
            "fire" => Some(Self::Fire),
            "cold" => Some(Self::Cold),
            "lightning" => Some(Self::Lightning),
            "chaos" => Some(Self::Chaos),
            "unsure" => Some(Self::Unsure),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Physical => "physical",
            Self::Fire => "fire",
            Self::Cold => "cold",
            Self::Lightning => "lightning",
            Self::Chaos => "chaos",
            Self::Unsure => "unsure",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeathEntry {
    pub ts_ms: i64,
    #[serde(default)]
    pub occurrence: u32,
    pub ts: String,
    pub level: Option<u8>,
    pub area_id: Option<String>,
    pub area_name: Option<String>,
    pub area_level: Option<u8>,
    pub secs_in_area: u64,
    pub secs_since_prev_death: Option<u64>,
    pub xp_lost: u64,
    pub xp_lost_pct: u32,
    pub cause: Option<DeathCause>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotOffer {
    pub path: String,
    pub saved_ts_ms: i64,
    pub level: u8,
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryAmounts {
    pub sessions: u32,
    pub seconds: u64,
    pub maps: u32,
    pub areas: usize,
    pub deaths: usize,
    pub passives: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExperienceReading {
    pub level: u8,
    pub percent: f64,
    pub ts_ms: i64,
    pub active_ms: i64,
    #[serde(default)]
    pub level_deaths: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunState {
    #[serde(skip)]
    pub(crate) xp_active_ms: i64,
    #[serde(skip)]
    pub(crate) xp_level_started_ms: Option<i64>,
    #[serde(default)]
    pub xp_rate_measured: bool,
    pub experience_reading: Option<ExperienceReading>,
    pub experience_age_secs: Option<u64>,
    #[serde(skip)]
    pub xp_level_deaths: u32,
    #[serde(skip)]
    pub death_in_current_area: bool,
    pub has_real_events: bool,
    #[serde(default)]
    pub detected_in_session: bool,
    #[serde(default)]
    pub character_confidence: CharacterConfidence,
    #[serde(default)]
    pub owner_reason: crate::session_owner::OwnerReason,
    #[serde(default)]
    pub game_closed: bool,
    #[serde(default)]
    pub atlas_uncertain: bool,
    #[serde(default)]
    pub unclear_history: HistoryAmounts,
    #[serde(default)]
    pub possible_history: HistoryAmounts,
    #[serde(default)]
    pub unclear_atlas_counts: BTreeMap<String, u32>,
    #[serde(default)]
    pub atlas_key: String,
    #[serde(default)]
    pub latest_session_ts_ms: i64,
    pub patch: Option<String>,
    pub character_name: Option<String>,
    pub character_class: Option<String>,
    pub level: Option<u8>,
    pub level_source: LevelSource,
    pub area_id: Option<String>,
    pub area_name: Option<String>,
    pub area_level: Option<u8>,
    pub area_part: Option<String>,
    pub area_art_key: Option<String>,
    pub visited_areas: Vec<String>,
    pub in_town: bool,
    pub game_focused: bool,
    pub xp_per_hour: Option<u64>,
    pub ttl_secs: Option<u64>,
    pub projected_xp_in_level: Option<u64>,
    pub xp_needed_in_level: Option<u64>,
    pub safe_range_min: Option<u8>,
    pub safe_range_max: Option<u8>,
    pub xp_penalty_pct: Option<u8>,
    pub session_secs: u64,
    pub area_secs: u64,
    pub load_secs: f64,
    pub deaths: Option<u32>,
    #[serde(default)]
    pub xp_lost_total: u64,
    #[serde(default)]
    pub xp_lost_pct_total: u32,
    #[serde(default)]
    pub xp_lost_session: u64,
    #[serde(default)]
    pub xp_lost_pct_session: u32,
    #[serde(default)]
    pub xp_lost_level: u64,
    #[serde(default)]
    pub xp_lost_pct_level: u32,
    #[serde(default)]
    pub death_xp_penalty_pct: u8,
    #[serde(default)]
    pub death_log: Vec<DeathEntry>,
    #[serde(default)]
    pub death_causes: BTreeMap<String, u32>,
    #[serde(default)]
    pub snapshot_offer: Option<SnapshotOffer>,
    pub level_times: Vec<LevelTime>,
    pub build_loaded_name: Option<String>,
    pub filter_loaded_id: Option<String>,
    pub filter_loaded_ok: Option<bool>,
    pub rewards_earned: Vec<String>,
    #[serde(default)]
    pub auto_atlas_counts: BTreeMap<String, u32>,
    #[serde(default)]
    pub campaign_bonuses: Vec<CampaignBonus>,
    #[serde(default)]
    pub ascension_trials: Vec<AscensionTrial>,
    #[serde(default)]
    pub map_runs: Vec<MapRun>,
    #[serde(default)]
    pub party: Vec<PartyMember>,
    #[serde(default)]
    pub chat_messages: Vec<ChatMessage>,
    #[serde(default)]
    pub maps_completed: u32,
    #[serde(default)]
    pub map_avg_secs: Option<u64>,
    #[serde(default)]
    pub stats: RunStats,
    pub allocated_passive_ids: Vec<String>,
    pub recent_log: Vec<RecentLogLine>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuildFormat {
    Build,
    Pob2,
    Maxroll,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildSummary {
    pub id: String,
    pub path: String,
    pub name: String,
    pub author: String,
    pub format: BuildFormat,
    pub ascendancy: String,
    pub skill_count: u32,
    pub item_count: u32,
    pub passive_count: u32,
    #[serde(default)]
    pub imported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepKind {
    Skill,
    Item,
    Passive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportGemRef {
    pub name: String,
    pub art_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacedStep {
    pub title: String,
    pub art_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildStep {
    pub id: String,
    pub kind: StepKind,
    pub label: String,
    pub level: u8,
    pub title: String,
    pub sub: String,
    pub art_key: Option<String>,
    pub supports: Vec<SupportGemRef>,
    pub mods: Vec<String>,
    pub passive_id: Option<String>,
    pub passive_graph_id: Option<u32>,
    pub auto_ticked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_tick_reason: Option<String>,
    #[serde(default)]
    pub replaces: Option<ReplacedStep>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorRegex {
    pub label: String,
    pub pattern: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LootFilterRef {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveBuild {
    pub id: String,
    pub name: String,
    pub author: String,
    pub format: BuildFormat,
    pub ascendancy: String,
    pub ascendancy_art_key: Option<String>,
    pub steps: Vec<BuildStep>,
    #[serde(default)]
    pub passive_graph_ids: Vec<u32>,
    #[serde(default)]
    pub passive_plan_cap: u8,
    #[serde(default)]
    pub passive_attributes: BTreeMap<u32, PassiveAttribute>,
    #[serde(default)]
    pub passive_weapon_sets: BTreeMap<u32, u8>,
    #[serde(default)]
    pub vendor_regexes: Vec<VendorRegex>,
    #[serde(default)]
    pub loot_filters: Vec<LootFilterRef>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PassiveAttribute {
    Strength,
    Dexterity,
    Intelligence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedGearItem {
    pub slot: String,
    pub name: String,
    pub base: String,
    pub item_class: String,
    pub rarity: ItemRarity,
    pub item_level: Option<u8>,
    pub mods: Vec<String>,
    pub grade_pct: Option<u8>,
    pub verdict: Option<ItemVerdict>,
    #[serde(default)]
    pub art_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_art_key: Option<String>,
    #[serde(default)]
    pub quality: Option<u8>,
    #[serde(default)]
    pub sockets: Option<String>,
    #[serde(default)]
    pub properties: Vec<String>,
    #[serde(default)]
    pub requirements: Vec<String>,
    #[serde(default)]
    pub enchant_mods: Vec<String>,
    #[serde(default)]
    pub implicit_mods: Vec<String>,
    #[serde(default)]
    pub explicit_mods: Vec<String>,
    #[serde(default)]
    pub corrupted: bool,
    #[serde(default)]
    pub guide_slot_target: Option<String>,
    #[serde(default)]
    pub matched_mods: Vec<ModMatch>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedSkillGroup {
    pub main_skill: String,
    pub level: Option<u8>,
    pub quality: Option<u8>,
    pub supports: Vec<String>,
    pub in_guide: bool,
    #[serde(default)]
    pub art_key: Option<String>,
    #[serde(default)]
    pub support_art_keys: Vec<Option<String>>,
    #[serde(default)]
    pub socket_group_index: Option<usize>,
    #[serde(default)]
    pub weapon_set: Option<u8>,
    #[serde(default)]
    pub matched_guide_supports: Vec<String>,
    #[serde(default)]
    pub missing_guide_supports: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedCharacter {
    pub url: String,
    pub league: String,
    pub account: String,
    pub character_name: String,
    pub class_name: String,
    pub ascendancy: String,
    pub level: u8,
    pub fetched_ts_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_url: Option<String>,
    #[serde(default)]
    pub passive_graph_ids: Vec<u32>,
    #[serde(default)]
    pub passive_weapon_sets: BTreeMap<u32, u8>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub passive_variant_overrides: BTreeMap<u32, u32>,
    #[serde(default)]
    pub equipped_items: Vec<LinkedGearItem>,
    #[serde(default)]
    pub equipped_skills: Vec<LinkedSkillGroup>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotOrigin {
    Code,
    Xml,
    Link,
    Refresh,
    AutoRefresh,
    LocalFile,
    BeforeHistory,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotHistoryCalc {
    pub options: PobCalcOptions,
    pub summary: PobCalcSummary,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotHistoryEntry {
    pub id: String,
    pub character: String,
    pub loaded_ts_ms: i64,
    pub origin: SnapshotOrigin,
    #[serde(default)]
    pub page_url: Option<String>,
    pub xml_hash: String,
    pub character_name: String,
    pub level: u8,
    pub class_name: String,
    pub ascendancy: String,
    pub league: String,
    #[serde(default)]
    pub calc: Option<SnapshotHistoryCalc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotNumbers {
    pub options: PobCalcOptions,
    pub runtime_version: String,
    pub main_socket_group: usize,
    pub weapon_set: u8,
    pub boss_mode: String,
    pub computed_ts_ms: i64,
    pub active_skill_name: String,
    pub dps_metric_label: String,
    pub full_dps: f64,
    pub combined_dps: f64,
    pub total_dps: f64,
    pub ehp: f64,
    pub life: f64,
    pub energy_shield: f64,
    pub mana: f64,
    pub spirit: f64,
    pub fire_res: f64,
    pub cold_res: f64,
    pub lightning_res: f64,
    pub chaos_res: f64,
    pub phys_max_hit: f64,
    pub fire_max_hit: f64,
    pub cold_max_hit: f64,
    pub lightning_max_hit: f64,
    pub chaos_max_hit: f64,
}

impl From<&SnapshotHistoryCalc> for SnapshotNumbers {
    fn from(calc: &SnapshotHistoryCalc) -> Self {
        let summary = &calc.summary;
        Self {
            options: calc.options.clone(),
            runtime_version: summary.runtime_version.clone(),
            main_socket_group: summary.main_socket_group,
            weapon_set: summary.weapon_set,
            boss_mode: summary.boss_mode.clone(),
            computed_ts_ms: summary.computed_ts_ms,
            active_skill_name: summary.active_skill_name.clone(),
            dps_metric_label: summary.dps_metric_label.clone(),
            full_dps: summary.full_dps,
            combined_dps: summary.combined_dps,
            total_dps: summary.total_dps,
            ehp: summary.ehp,
            life: summary.life,
            energy_shield: summary.energy_shield,
            mana: summary.mana,
            spirit: summary.spirit,
            fire_res: summary.fire_res,
            cold_res: summary.cold_res,
            lightning_res: summary.lightning_res,
            chaos_res: summary.chaos_res,
            phys_max_hit: summary.phys_max_hit,
            fire_max_hit: summary.fire_max_hit,
            cold_max_hit: summary.cold_max_hit,
            lightning_max_hit: summary.lightning_max_hit,
            chaos_max_hit: summary.chaos_max_hit,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotHistoryItem {
    pub id: String,
    pub character: String,
    pub loaded_ts_ms: i64,
    pub origin: SnapshotOrigin,
    pub page_url: Option<String>,
    pub xml_hash: String,
    pub character_name: String,
    pub level: u8,
    pub class_name: String,
    pub ascendancy: String,
    pub league: String,
    pub numbers: Option<SnapshotNumbers>,
    pub page: Option<PageLink>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotChangeStatus {
    First,
    Unavailable,
    Changed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NameChanges {
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GearChange {
    pub slot: String,
    pub before: Option<String>,
    pub after: Option<String>,
    pub new_mods: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_quality: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_quality: Option<u8>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub swapped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillStatChange {
    pub skill: String,
    pub before_levels: Vec<u8>,
    pub after_levels: Vec<u8>,
    pub before_qualities: Vec<u8>,
    pub after_qualities: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportChange {
    pub skill: String,
    pub support: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportChanges {
    pub added: Vec<SupportChange>,
    pub removed: Vec<SupportChange>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPassiveChanges {
    pub added: u32,
    pub removed: u32,
    #[serde(default)]
    pub attributes_changed: u32,
    #[serde(default)]
    pub weapon_set_changed: u32,
    pub notables: NameChanges,
    pub keystones: NameChanges,
    pub ascendancy: NameChanges,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotChangeSet {
    pub gear: Vec<GearChange>,
    pub skills: NameChanges,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skill_changes: Vec<SkillStatChange>,
    pub supports: SupportChanges,
    pub passives: SnapshotPassiveChanges,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotChanges {
    pub id: String,
    pub status: SnapshotChangeStatus,
    pub since_id: Option<String>,
    pub changes: Option<SnapshotChangeSet>,
}

impl From<&SnapshotHistoryEntry> for SnapshotHistoryItem {
    fn from(entry: &SnapshotHistoryEntry) -> Self {
        Self {
            page: entry.page_url.as_deref().and_then(crate::page_link::link),
            id: entry.id.clone(),
            character: entry.character.clone(),
            loaded_ts_ms: entry.loaded_ts_ms,
            origin: entry.origin,
            page_url: entry.page_url.clone(),
            xml_hash: entry.xml_hash.clone(),
            character_name: entry.character_name.clone(),
            level: entry.level,
            class_name: entry.class_name.clone(),
            ascendancy: entry.ascendancy.clone(),
            league: entry.league.clone(),
            numbers: entry.calc.as_ref().map(SnapshotNumbers::from),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageLink {
    pub url: String,
    pub host: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivePobXml {
    pub source: String,
    pub xml: String,
    pub char_key: String,
}

impl LinkedCharacter {
    pub fn page(&self) -> Option<&str> {
        [
            self.page_url.as_deref().unwrap_or_default(),
            self.url.as_str(),
        ]
        .into_iter()
        .map(str::trim)
        .find(|url| !url.is_empty())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FilterStrictness {
    Regular,
    SemiStrict,
    Strict,
    VeryStrict,
    UberStrict,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FilterFit {
    Aligned,
    TooStrict,
    TooLoose,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FilterBaseOutcome {
    Highlighted,
    Shown,
    Hidden,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LootFilterFile {
    pub id: String,
    pub file_name: String,
    pub display_name: String,
    pub is_online: bool,
    pub is_active: bool,
    pub author: Option<String>,
    pub version: Option<String>,
    pub last_updated: Option<String>,
    pub strictness: FilterStrictness,
    pub strictness_label: String,
    pub rule_count: u32,
    pub show_count: u32,
    pub hide_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LootFilterBaseCheck {
    pub slot: String,
    pub base: String,
    pub item_class: String,
    pub level: u8,
    pub outcome: FilterBaseOutcome,
    pub rule_line: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LootFilterReport {
    pub active_filter: Option<LootFilterFile>,
    pub installed: Vec<LootFilterFile>,
    pub current_level: u8,
    pub area_level: u8,
    pub recommended_strictness: String,
    pub strictness_fit: Option<FilterFit>,
    pub advice: String,
    pub base_checks: Vec<LootFilterBaseCheck>,
    pub hidden_count: u32,
    pub level_sync_block: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CharacterProfile {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected_in_journal_ms: Option<i64>,
    pub class_name: Option<String>,
    pub ascendancy: Option<String>,
    pub level: Option<u8>,
    pub area_name: Option<String>,
    pub last_seen_ms: i64,
    pub selected_build_id: Option<String>,
    pub ticked_step_ids: Vec<String>,
    pub atlas_counts: BTreeMap<String, u32>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub atlas_overrides: BTreeMap<String, u32>,
    pub manual_level_override: Option<u8>,
    pub manual_level_set_ms: Option<i64>,
}

impl CharacterProfile {
    pub(crate) fn has_saved_choices(&self) -> bool {
        self.selected_build_id.is_some()
            || !self.ticked_step_ids.is_empty()
            || self.atlas_counts.values().any(|&v| v > 0)
            || !self.atlas_overrides.is_empty()
            || self.manual_level_override.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterSummary {
    pub name: String,
    pub class_name: Option<String>,
    pub ascendancy: Option<String>,
    pub level: Option<u8>,
    pub area_name: Option<String>,
    pub last_seen_ms: i64,
    pub selected_build_id: Option<String>,
    pub has_poeninja_link: bool,
    #[serde(default)]
    pub snapshot_source: Option<String>,
    pub active: bool,
    pub detected_in_game: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FriendWebStats {
    pub slug: String,
    pub account_name: Option<String>,
    pub class_name: Option<String>,
    pub ascendancy: Option<String>,
    pub level: Option<u8>,
    pub patch: Option<String>,
    pub area_name: Option<String>,
    pub xp_per_hour: Option<u64>,
    pub deaths: Option<u32>,
    pub maps_completed: Option<u32>,
    pub map_avg_secs: Option<u64>,
    pub bonuses_earned: Option<u32>,
    pub bonuses_total: Option<u32>,
    pub build_name: Option<String>,
    pub build_source_url: Option<String>,
    pub shared_groups: Vec<String>,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FriendProfile {
    pub id: String,
    pub name: String,
    pub aliases: Vec<String>,
    pub note: Option<String>,
    pub guild_tag: Option<String>,
    pub web_slug: Option<String>,
    pub source_url: Option<String>,
    pub web_stats: Option<FriendWebStats>,
    pub linked_character: Option<LinkedCharacter>,
    pub pob_summary: Option<PobCalcSummary>,
    #[serde(default)]
    pub gear_from_web: bool,
    pub added_ts_ms: i64,
    pub last_synced_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GuildMemberSummary {
    pub member_id: Option<u64>,
    pub account_name: Option<String>,
    pub role: String,
    pub joined_at: Option<String>,
    pub character_name: Option<String>,
    pub character_slug: Option<String>,
    pub class_name: Option<String>,
    pub ascendancy: Option<String>,
    pub level: Option<u8>,
    pub area_name: Option<String>,
    pub maps_completed: Option<u32>,
    pub deaths: Option<u32>,
    pub build_name: Option<String>,
    pub dps: Option<f64>,
    pub dps_label: Option<String>,
    pub ehp: Option<f64>,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GuildSummary {
    pub slug: String,
    pub name: String,
    pub tag: Option<String>,
    pub description: Option<String>,
    pub role: Option<String>,
    pub remote: bool,
    pub member_count: u32,
    pub character_count: u32,
    pub invite_code: Option<String>,
    pub members: Vec<GuildMemberSummary>,
    pub synced_ts_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterPick {
    pub ts_ms: i64,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GateHolder {
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProgressState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices_from_gate: Option<GateHolder>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub experience: BTreeMap<String, Vec<ExperienceReading>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub experience_losses: BTreeMap<String, BTreeMap<String, (u64, u32)>>,
    #[serde(alias = "selectedBuildPath")]
    pub selected_build_id: Option<String>,
    pub pinned_character: Option<String>,
    pub selected_character_session_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub character_picks: Vec<CharacterPick>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub league_atlas: BTreeMap<String, BTreeMap<String, u32>>,
    #[serde(default)]
    pub waiting_for_character: bool,
    pub characters: BTreeMap<String, CharacterProfile>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub picked_characters: std::collections::BTreeSet<String>,
    pub hidden_characters: std::collections::BTreeSet<String>,
    pub ticked_step_ids: Vec<String>,
    #[serde(default)]
    pub unticked_steps: BTreeMap<String, BTreeMap<String, Vec<String>>>,
    pub claimed_bonuses: BTreeMap<String, BTreeMap<String, bool>>,
    pub atlas_counts: BTreeMap<String, u32>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub atlas_overrides: BTreeMap<String, u32>,
    pub manual_level_override: Option<u8>,
    pub manual_level_set_ms: Option<i64>,
    pub recent_keys: Vec<String>,
    pub custom_vendor_regexes: BTreeMap<String, String>,
    pub custom_loot_filters: BTreeMap<String, String>,
    pub poeninja_links: BTreeMap<String, String>,
    pub linked_characters: BTreeMap<String, LinkedCharacter>,
    pub manual_passive_nodes: BTreeMap<String, BTreeMap<u32, bool>>,
    #[serde(default)]
    pub friends: Vec<FriendProfile>,
    #[serde(default)]
    pub guilds: Vec<GuildSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetPlacement {
    pub enabled: bool,
    pub x: f64,
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_clicks: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_fit: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OverlayHotkeys {
    pub toggle_overlay: Option<String>,
    pub toggle_edit: Option<String>,
    pub copy_vendor: Option<String>,
    pub read_xp: Option<String>,
}

pub const OVERLAY_LAYOUT: u8 = 4;
const DESIGN_HEIGHT: f64 = 1440.0;
const FONT_SCALE_STEP: f64 = 5.0;
const FONT_SCALE_RANGE: (f64, f64) = (75.0, 150.0);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OverlayConfig {
    pub visible: bool,
    pub edit_mode: bool,
    pub opacity: u8,
    pub font_scale: u8,
    pub bg_color: String,
    pub text_color: String,
    pub accent_color: String,
    pub snap_grid: bool,
    pub vendor_town_only: bool,
    pub auto_copy_vendor_in_town: bool,
    pub auto_hide_unfocused: bool,
    pub show_death_card: bool,
    pub transient_item_toast: bool,
    pub upcoming_gem_count: u8,
    pub hotkeys: OverlayHotkeys,
    pub widgets: BTreeMap<String, WidgetPlacement>,
    #[serde(default)]
    pub layout: u8,
    #[serde(default)]
    pub fitted_height: Option<u32>,
    #[serde(default)]
    pub revision: u64,
}

impl OverlayConfig {
    pub(crate) fn apply_edits(&mut self, base: &Self, edited: Self) {
        macro_rules! update {
            ($($field:ident),+ $(,)?) => {
                $(if edited.$field != base.$field {
                    self.$field = edited.$field;
                })+
            };
        }
        update!(
            visible,
            edit_mode,
            opacity,
            font_scale,
            bg_color,
            text_color,
            accent_color,
            snap_grid,
            vendor_town_only,
            auto_copy_vendor_in_town,
            auto_hide_unfocused,
            show_death_card,
            transient_item_toast,
            upcoming_gem_count,
            hotkeys,
        );
        for (id, placement) in edited.widgets {
            let (Some(previous), Some(current)) =
                (base.widgets.get(&id), self.widgets.get_mut(&id))
            else {
                self.widgets.insert(id, placement);
                continue;
            };
            if placement.enabled != previous.enabled {
                current.enabled = placement.enabled;
            }
            if placement.ignore_clicks != previous.ignore_clicks {
                current.ignore_clicks = placement.ignore_clicks;
            }
            let geometry = |p: &WidgetPlacement| (p.x, p.y, p.width, p.auto_fit);
            if geometry(&placement) != geometry(previous) {
                (current.x, current.y, current.width, current.auto_fit) = geometry(&placement);
            }
        }
    }

    #[must_use]
    pub fn with_current_layout(mut self) -> Self {
        let defaults = Self::default().widgets;
        self.widgets.retain(|id, _| defaults.contains_key(id));
        let reset = self.layout < OVERLAY_LAYOUT;
        for (id, placement) in defaults {
            let saved = self.widgets.entry(id).or_insert_with(|| placement.clone());
            if reset {
                saved.x = placement.x;
                saved.y = placement.y;
                saved.width = placement.width;
                saved.auto_fit = placement.auto_fit;
            }
        }
        self.layout = OVERLAY_LAYOUT;
        self
    }

    pub fn needs_xprisk_migration(&self) -> bool {
        self.widgets
            .get("xprisk")
            .is_some_and(|widget| widget.auto_fit.is_none())
    }

    pub fn migrate_xprisk(&mut self, auto_fit: bool) -> bool {
        let Some(saved) = self.widgets.get_mut("xprisk") else {
            return false;
        };
        if saved.auto_fit.is_some() {
            return false;
        }
        if auto_fit {
            if let Some(default) = Self::default().widgets.remove("xprisk") {
                saved.x = default.x;
                saved.y = default.y;
            }
            saved.width = None;
            saved.auto_fit = Some(true);
        } else {
            saved.auto_fit = Some(false);
        }
        true
    }

    pub fn needs_screen_fit(&self) -> bool {
        self.visible && self.fitted_height.is_none()
    }

    pub fn fit_to_screen(&mut self, logical_height: f64) {
        if self.fitted_height.is_some() {
            return;
        }
        if self.font_scale == 100 {
            let scale = (logical_height / DESIGN_HEIGHT * 100.0 / FONT_SCALE_STEP).round()
                * FONT_SCALE_STEP;
            self.font_scale = scale.clamp(FONT_SCALE_RANGE.0, FONT_SCALE_RANGE.1) as u8;
        }
        self.fitted_height = Some(logical_height.round().max(1.0) as u32);
    }
}

const XP_BAR_JSON: &str = include_str!("../../../app/ui/xp-bar.json");

fn xprisk_default_y() -> f64 {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Bar {
        design_height: f64,
        center_from_bottom: f64,
        height: f64,
    }
    static Y: std::sync::OnceLock<f64> = std::sync::OnceLock::new();
    *Y.get_or_init(|| {
        serde_json::from_str::<Bar>(XP_BAR_JSON).map_or(100.0, |bar| {
            let top = 1.0 - (bar.center_from_bottom - bar.height / 2.0) / bar.design_height;
            (top * 100.0 * 100.0).round() / 100.0
        })
    })
}

impl Default for OverlayConfig {
    fn default() -> Self {
        let placements = [
            ("where", 1.0, 9.0, None),
            ("xp", 50.0, 94.5, None),
            ("xprisk", 50.0, xprisk_default_y(), None),
            ("donow", 1.0, 12.0, None),
            ("gems", 0.5, 74.0, None),
            ("gear", 99.5, 72.0, None),
            ("item", 0.5, 30.0, None),
            ("vendor", 88.5, 2.0, None),
            ("passive", 88.5, 8.5, None),
            ("bonus", 0.5, 14.0, None),
            ("trial", 0.5, 22.0, None),
        ];
        let widgets = placements
            .into_iter()
            .map(|(id, x, y, width)| {
                (
                    id.to_owned(),
                    WidgetPlacement {
                        enabled: !matches!(id, "where" | "donow"),
                        x,
                        y,
                        width,
                        ignore_clicks: None,
                        auto_fit: (id == "xprisk").then_some(true),
                    },
                )
            })
            .collect();
        Self {
            visible: false,
            edit_mode: false,
            opacity: 0,
            font_scale: 100,
            bg_color: "#0c0f15".to_owned(),
            text_color: "#f3f5f8".to_owned(),
            accent_color: "#00d4ff".to_owned(),
            snap_grid: true,
            vendor_town_only: true,
            auto_copy_vendor_in_town: false,
            auto_hide_unfocused: true,
            show_death_card: true,
            transient_item_toast: true,
            upcoming_gem_count: 4,
            hotkeys: OverlayHotkeys::default(),
            widgets,
            layout: OVERLAY_LAYOUT,
            fitted_height: None,
            revision: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ItemRarity {
    Normal,
    Magic,
    Rare,
    Unique,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ItemVerdict {
    Upgrade,
    Sidegrade,
    Keep,
    #[serde(rename = "Low match")]
    LowMatch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModMatch {
    pub target: String,
    pub actual: String,
    pub matched: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PobCalcOptions {
    pub skill_group: Option<usize>,
    pub weapon_set: Option<u8>,
    pub boss_mode: String,
}

impl PobCalcOptions {
    pub fn is_default(&self) -> bool {
        self.skill_group.is_none()
            && self.weapon_set.is_none()
            && crate::pob_calc::normalize_boss_mode(&self.boss_mode).is_empty()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PobSkillOption {
    pub index: usize,
    pub label: String,
    pub enabled: bool,
    #[serde(default)]
    pub calculated: bool,
    pub active: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PobTip {
    pub tone: String,
    pub title: String,
    pub detail: String,
    pub slot: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PobSkillDps {
    pub index: usize,
    pub name: String,
    pub label: String,
    pub enabled: bool,
    #[serde(default)]
    pub calculated: bool,
    pub active: bool,
    pub include_in_full_dps: bool,
    pub weapon_set: Option<u8>,
    pub level: Option<u8>,
    pub quality: Option<u8>,
    pub supports: Vec<String>,
    pub combined_dps: f64,
    pub hit_dps: f64,
    pub dot_dps: f64,
    pub minion_dps: f64,
    pub average_damage: f64,
    pub speed: f64,
    pub crit_chance: f64,
    pub hit_chance: f64,
    pub mana_cost: f64,
    pub dps_share_pct: f64,
    pub art_key: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PobCalcSummary {
    pub runtime_version: String,
    pub source: String,
    pub active_skill_name: String,
    pub main_socket_group: usize,
    pub skill_groups: Vec<PobSkillOption>,
    pub weapon_set: u8,
    pub weapon_set_count: u8,
    pub boss_mode: String,
    pub computed_ts_ms: i64,
    pub dps_metric_label: String,
    pub combined_dps: f64,
    pub total_dps: f64,
    pub total_gem_dps: f64,
    #[serde(default)]
    pub total_gem_dps_incomplete: bool,
    pub skills_dps: Vec<PobSkillDps>,
    pub hit_dps: f64,
    pub dot_dps: f64,
    pub full_dps: f64,
    pub average_damage: f64,
    pub speed: f64,
    pub crit_chance: f64,
    pub crit_multiplier: f64,
    pub hit_chance: f64,
    pub accuracy_hit_chance: f64,
    pub is_attack: bool,
    pub mana_cost: f64,
    pub minion_dps: f64,
    pub life: f64,
    pub energy_shield: f64,
    pub mana: f64,
    pub spirit: f64,
    pub spirit_unreserved: f64,
    pub armour: f64,
    pub evasion: f64,
    pub block_chance: f64,
    pub ehp: f64,
    pub phys_max_hit: f64,
    pub fire_max_hit: f64,
    pub cold_max_hit: f64,
    pub lightning_max_hit: f64,
    pub chaos_max_hit: f64,
    pub fire_res: f64,
    pub fire_res_over_cap: f64,
    pub fire_res_max: f64,
    pub missing_fire_res: f64,
    pub cold_res: f64,
    pub cold_res_over_cap: f64,
    pub cold_res_max: f64,
    pub missing_cold_res: f64,
    pub lightning_res: f64,
    pub lightning_res_over_cap: f64,
    pub lightning_res_max: f64,
    pub missing_lightning_res: f64,
    pub chaos_res: f64,
    pub chaos_res_over_cap: f64,
    pub chaos_res_max: f64,
    pub strength: f64,
    pub dexterity: f64,
    pub intelligence: f64,
    pub movement_speed_mod: f64,
    pub tips: Vec<PobTip>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PobItemImpact {
    pub slot: String,
    pub dps_metric_label: String,
    pub dps_delta: f64,
    pub dps_delta_pct: f64,
    pub ehp_delta: f64,
    pub ehp_delta_pct: f64,
    pub life_delta: f64,
    pub es_delta: f64,
    pub armour_delta: f64,
    pub evasion_delta: f64,
    pub spirit_delta: f64,
    pub fire_res_delta: f64,
    pub cold_res_delta: f64,
    pub lightning_res_delta: f64,
    pub chaos_res_delta: f64,
    pub str_delta: f64,
    pub dex_delta: f64,
    pub int_delta: f64,
    pub verdict: ItemVerdict,
    pub tips: Vec<String>,
}

impl Default for PobItemImpact {
    fn default() -> Self {
        Self {
            slot: String::new(),
            dps_metric_label: String::new(),
            dps_delta: 0.0,
            dps_delta_pct: 0.0,
            ehp_delta: 0.0,
            ehp_delta_pct: 0.0,
            life_delta: 0.0,
            es_delta: 0.0,
            armour_delta: 0.0,
            evasion_delta: 0.0,
            spirit_delta: 0.0,
            fire_res_delta: 0.0,
            cold_res_delta: 0.0,
            lightning_res_delta: 0.0,
            chaos_res_delta: 0.0,
            str_delta: 0.0,
            dex_delta: 0.0,
            int_delta: 0.0,
            verdict: ItemVerdict::Keep,
            tips: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PobEngineStatus {
    pub generation: u64,
    pub revision: u64,
    pub available: bool,
    pub runtime_dir: Option<String>,
    pub runtime_version: Option<String>,
    pub has_snapshot_xml: bool,
    pub source: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    pub calculating: bool,
    pub calc: Option<PobCalcSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemGrade {
    pub name: String,
    pub base: String,
    pub item_class: String,
    pub rarity: ItemRarity,
    pub item_level: Option<u8>,
    pub slot: String,
    pub score_pct: u8,
    pub verdict: ItemVerdict,
    pub matched_mods: Vec<ModMatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pob_impact: Option<PobItemImpact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pob_note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VettingSignal {
    pub key: String,
    pub label: String,
    pub count: u32,
    pub sample: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VettingReport {
    #[serde(default)]
    pub redacted: bool,
    pub patch: Option<String>,
    pub signals: Vec<VettingSignal>,
    pub unmatched_system_lines: Vec<UnmatchedLine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatus {
    pub version: String,
    pub is_dev: bool,
    pub track: String,
    pub checking: bool,
    pub installing: bool,
    pub offer_version: Option<String>,
    pub offer_notes: String,
    pub latest_feed_version: Option<String>,
    pub error: Option<String>,
}

impl UpdaterStatus {
    pub fn baseline(track: Option<&str>) -> Self {
        let version = crate::VERSION.to_owned();
        Self {
            is_dev: version == "0.0.0-dev",
            version,
            track: track.unwrap_or("beta").to_owned(),
            checking: false,
            installing: false,
            offer_version: None,
            offer_notes: String::new(),
            latest_feed_version: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPaths {
    pub game_dir: Option<PathBuf>,
    pub client_log: Option<PathBuf>,
    pub docs_dir: Option<PathBuf>,
    pub config_ini: Option<PathBuf>,
    pub pob_dir: Option<PathBuf>,
    pub pob_runtime_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GemGuide {
    pub from: u8,
    pub to: u8,
    pub skills: Vec<BuildStep>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GemProgression {
    pub from: u8,
    pub to: u8,
    pub previous: Option<GemGuide>,
    pub next: Option<GemGuide>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSize {
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassiveDelta {
    pub added: Vec<u32>,
    pub removed: Vec<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassiveChanges {
    pub added: Vec<u32>,
    pub removed: Vec<u32>,
    pub since_ts_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
    pub sequence: u64,
    pub character_candidates: Vec<String>,
    pub settings: Settings,
    pub health: HealthInfo,
    pub run: RunState,
    pub builds: Vec<BuildSummary>,
    pub active_build: Option<ActiveBuild>,
    #[serde(default)]
    pub gem_progression: Option<GemProgression>,
    pub progress: ProgressState,
    pub overlay: OverlayConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay_screen: Option<ScreenSize>,
    pub last_graded_item: Option<ItemGrade>,
    #[serde(default)]
    pub character_loaded: bool,
    #[serde(default)]
    pub active_character: Option<String>,
    #[serde(default)]
    pub characters: Vec<CharacterSummary>,
    #[serde(default)]
    pub linked_poeninja_url: Option<String>,
    #[serde(default)]
    pub linked_character: Option<LinkedCharacter>,
    #[serde(default)]
    pub snapshot_history_count: u32,
    #[serde(default)]
    pub character_page: Option<PageLink>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub friend_pages: BTreeMap<String, PageLink>,
    #[serde(default)]
    pub allocated_passive_graph_ids: Vec<u32>,
    #[serde(default)]
    pub allocated_passive_weapon_sets: BTreeMap<u32, u8>,
    #[serde(default)]
    pub passive_changes: PassiveChanges,
    #[serde(default)]
    pub manual_passive_count: u32,
    #[serde(default)]
    pub loot_filter: LootFilterReport,
    pub vetting: VettingReport,
    pub updater: UpdaterStatus,
}
